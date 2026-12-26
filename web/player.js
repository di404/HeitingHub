// Plays one stream from the local server. Sound is decoded here and goes to
// the mixer, because WebKit keeps the sound of Media Source video to itself.
// The picture is a silent video element that follows the sound's clock.

import { createFeed, now } from './mixer.js';

const KEEP_BEHIND = 6;       // seconds of played video kept in memory
const TRIM_TRIGGER = 10;     // trim once buffered history grows past this
const MAX_BUFFER_SPAN = 30;  // hard cap on buffered span even if playback stalls
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const ROTATE_AFTER_MS = 15 * 60 * 1000;
const ROTATE_AFTER_BYTES = 128 * 1024 * 1024;
const ROTATE_TIMEOUT_MS = 15000;
const HIDE_SUSPEND_MS = 5000;
const SILENT_AFTER = 4000;   // how long to wait for sound before doing without
const MAX_AUDIO_QUEUE = 120;

const VIDEO_DATA = 1, AUDIO_DATA = 2;

export class Player {
  // handlers: ready(), waiting(isWaiting), failed(), offline()
  constructor({ room, audioOnly, login, visible = true }, handlers) {
    this.handlers = handlers;
    this.audioOnly = audioOnly;
    this.started = false;
    this.closed = false;
    this.opened = performance.now();

    this.feed = createFeed();
    this.output = this.feed.node;
    this.clock = null;
    this.feed.node.port.onmessage = ({ data }) => this.follow(data);
    if (!audioOnly) this.picture = new Picture((error) => this.fail(error), visible);

    const query = new URLSearchParams({ room, audio: audioOnly ? 1 : 0, login: login ? 1 : 0 });
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.socket = new WebSocket(`${wsProto}//${location.host}/ws/stream?${query}`);
    this.socket.binaryType = 'arraybuffer';
    this.socket.onmessage = ({ data }) => this.receive(data);
    this.socket.onclose = ({ reason }) => {
      if (this.closed) return;
      if (reason === 'offline') { this.close(); handlers.offline(); }
      else this.fail(new Error('连接断开'));
    };
    this.timer = setInterval(() => this.maintain(), 200);
  }

  get element() { return this.picture?.element; }

  setVisible(visible) {
    if (!this.closed) this.picture?.setVisible(visible);
  }

  receive(data) {
    if (this.closed) return;
    if (typeof data === 'string') {
      const { video, audio } = JSON.parse(data);
      if (video) this.picture?.push(video);
      if (audio) this.configureAudio(audio);
      return;
    }
    const kind = new Uint8Array(data, 0, 1)[0];
    if (kind === VIDEO_DATA) this.picture?.push(new Uint8Array(data, 1));
    else if (kind === AUDIO_DATA) this.decode(data);
  }

  // ---- Sound ----

  configureAudio({ codec, rate, channels, config }) {
    this.frameLength = 1024 / rate * 1e6;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = new AudioDecoder({
      output: (sound) => {
        if (this.closed) return sound.close();
        const plane = (planeIndex) => {
          const samples = new Float32Array(sound.numberOfFrames);
          sound.copyTo(samples, { planeIndex, format: 'f32-planar' });
          return samples;
        };
        const left = plane(0);
        const right = sound.numberOfChannels > 1 ? plane(1) : left;
        const transfer = right === left ? [left.buffer] : [left.buffer, right.buffer];
        this.feed.node.port.postMessage({ time: sound.timestamp / 1e6, rate: sound.sampleRate, left, right }, transfer);
        sound.close();
      },
      error: (error) => this.fail(error),
    });
    this.decoder.configure({
      codec, sampleRate: rate, numberOfChannels: channels,
      description: Uint8Array.from(atob(config), (c) => c.charCodeAt(0)),
    });
  }

  decode(data) {
    if (this.decoder?.state !== 'configured' || this.decoder.decodeQueueSize > MAX_AUDIO_QUEUE) return;
    const view = new DataView(data);
    let timestamp = view.getFloat64(1) * 1e6;
    for (let at = 9; at < data.byteLength;) {
      const size = view.getUint32(at);
      this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: new Uint8Array(data, at + 4, size) }));
      timestamp += this.frameLength;
      at += 4 + size;
    }
  }

  follow({ playing, time, at }) {
    if (this.closed) return;
    this.clock = playing ? { time, at } : null;
    if (playing) this.heard = true;
    if (this.started && this.heard) this.handlers.waiting(!playing);
  }

  // ---- Keeping the picture with the sound ----

  maintain() {
    if (this.closed) return;
    const silent = !this.heard && performance.now() - this.opened > SILENT_AFTER;
    const target = this.clock && this.clock.time + now() - this.clock.at;
    const moving = this.picture?.maintain(target, silent);
    const ready = this.audioOnly || this.picture?.suspended ? this.heard : moving;
    if (!this.started && ready) {
      this.started = true;
      this.handlers.ready();
    }
  }

  fail(error) {
    if (this.closed) return;
    console.warn('player', error);
    this.close();
    this.handlers.failed();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.socket.onmessage = this.socket.onclose = null;
    this.socket.close();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
    this.feed.close();
    this.picture?.close();
    this.picture = null;
  }
}

// Picture owns a container that hosts one active MediaSurface, rotates it
// periodically so WebKit reclaims native MSE/GPU memory, and suspends it while
// the window is completely hidden.
class Picture {
  constructor(fail, visible = true) {
    this.fail = fail;
    this.closed = false;
    this.visible = visible;
    this.suspended = !visible;
    this.initMime = null;
    this.initSegment = null;
    this.expectInit = false;
    this.suspendTimer = null;
    this.rotateStartedAt = 0;

    this.element = document.createElement('div');
    this.element.className = 'picture';
    this.surface = this.suspended ? null : this.createSurface(true);
    this.nextSurface = null;
  }

  createSurface(active) {
    const surface = new MediaSurface((error) => {
      if (this.closed) return;
      if (surface === this.nextSurface) {
        this.abortRotation();
        return;
      }
      if (surface === this.surface) this.fail(error);
    });
    if (active) surface.video.classList.add('active');
    this.element.append(surface.video);
    return surface;
  }

  setVisible(visible) {
    if (this.closed || this.visible === visible) return;
    this.visible = visible;
    clearTimeout(this.suspendTimer);
    this.suspendTimer = null;
    if (!visible) {
      this.suspendTimer = setTimeout(() => {
        this.suspendTimer = null;
        if (!this.closed && !this.visible) this.suspend();
      }, HIDE_SUSPEND_MS);
      return;
    }
    if (this.suspended) this.resume();
  }

  suspend() {
    this.suspended = true;
    this.abortRotation();
    this.surface?.close();
    this.surface = null;
  }

  resume() {
    if (!this.suspended || this.closed) return;
    this.suspended = false;
    if (!this.initMime || !this.initSegment) return;
    this.surface = this.createSurface(true);
    this.surface.push(this.initMime);
    this.surface.push(this.initSegment);
  }

  // push takes a MIME type, which describes the data after it, or data.
  push(item) {
    if (this.closed) return;
    if (typeof item === 'string') {
      this.initMime = item;
      this.initSegment = null;
      this.expectInit = true;
      if (this.suspended) return;
      this.abortRotation();
      if (!this.surface) this.surface = this.createSurface(true);
      this.surface.push(item);
      return;
    }
    if (this.expectInit) {
      this.initSegment = item.slice();
      this.expectInit = false;
      if (this.suspended) return;
      if (!this.surface && this.initMime) {
        this.surface = this.createSurface(true);
        this.surface.push(this.initMime);
      }
      this.surface?.push(this.initSegment);
      return;
    }
    if (this.suspended) return;
    this.surface?.push(item);
    this.nextSurface?.push(item);
  }

  startRotation() {
    if (this.closed || this.suspended || this.nextSurface || !this.initMime || !this.initSegment) return;
    this.rotateStartedAt = performance.now();
    this.nextSurface = this.createSurface(false);
    this.nextSurface.push(this.initMime);
    this.nextSurface.push(this.initSegment);
  }

  abortRotation() {
    if (!this.nextSurface) return;
    this.nextSurface.close();
    this.nextSurface = null;
    this.rotateStartedAt = 0;
  }

  commitRotation() {
    const old = this.surface;
    const next = this.nextSurface;
    this.surface = next;
    this.nextSurface = null;
    this.rotateStartedAt = 0;
    next.video.classList.add('active');
    old?.close();
  }

  maintain(target, free) {
    if (this.closed || this.suspended) return false;
    const moving = this.surface ? this.surface.maintain(target, free) : false;

    if (this.nextSurface) {
      const nextMoving = this.nextSurface.maintain(target, free);
      if (nextMoving) {
        this.commitRotation();
        return true;
      }
      if (performance.now() - this.rotateStartedAt > ROTATE_TIMEOUT_MS) {
        this.abortRotation();
        if (this.surface) {
          this.surface.openedAt = performance.now();
          this.surface.appendedBytes = 0;
        }
      }
    } else if (this.surface?.shouldRotate()) {
      this.startRotation();
    }

    return moving;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.suspendTimer);
    this.suspendTimer = null;
    this.abortRotation();
    this.surface?.close();
    this.surface = null;
    this.initSegment = null;
    this.element.remove();
  }
}

// MediaSurface feeds fragmented MP4 to one muted video element via MediaSource.
class MediaSurface {
  constructor(fail) {
    this.fail = fail;
    this.closed = false;
    this.queue = [];
    this.queueBytes = 0;
    this.appendedBytes = 0;
    this.openedAt = performance.now();
    this.buffer = null;

    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.disableRemotePlayback = true;
    this.onError = () => { if (!this.closed) this.fail(this.video.error); };
    this.video.addEventListener('error', this.onError);

    const MediaSourceClass = window.MediaSource || window.ManagedMediaSource;
    this.media = new MediaSourceClass();
    this.onSourceOpen = () => {
      this.revokeURL();
      this.pump();
    };
    this.onUpdateEnd = () => this.pump();
    this.media.addEventListener('sourceopen', this.onSourceOpen, { once: true });
    this.objectURL = URL.createObjectURL(this.media);
    this.video.src = this.objectURL;
  }

  revokeURL() {
    if (!this.objectURL) return;
    URL.revokeObjectURL(this.objectURL);
    this.objectURL = null;
  }

  shouldRotate() {
    return performance.now() - this.openedAt >= ROTATE_AFTER_MS || this.appendedBytes >= ROTATE_AFTER_BYTES;
  }

  push(item) {
    if (this.closed) return;
    if (typeof item !== 'string') {
      this.queueBytes += item.byteLength;
      if (this.queueBytes > MAX_QUEUE_BYTES) {
        this.fail(new Error('视频缓冲队列积压'));
        return;
      }
    }
    this.queue.push(item);
    this.pump();
  }

  pump() {
    if (this.closed || !this.media || this.media.readyState !== 'open' || this.buffer?.updating) return;
    try {
      while (typeof this.queue[0] === 'string') {
        const mime = this.queue.shift();
        if (this.buffer) this.buffer.changeType(mime);
        else {
          this.buffer = this.media.addSourceBuffer(mime);
          this.buffer.addEventListener('updateend', this.onUpdateEnd);
        }
      }
      if (this.buffer && this.maybeTrim()) return;
      if (!this.queue.length || !this.buffer) return;
      const chunk = this.queue[0];
      this.buffer.appendBuffer(chunk);
      this.queue.shift();
      this.queueBytes -= chunk.byteLength;
      this.appendedBytes += chunk.byteLength;
    } catch (error) {
      if (error.name === 'QuotaExceededError' && this.forceTrim()) return;
      this.fail(error);
    }
  }

  maybeTrim() {
    const ranges = this.video.buffered;
    if (!ranges.length || this.buffer.updating) return false;
    const start = ranges.start(0);
    const end = ranges.end(ranges.length - 1);
    const current = this.video.currentTime;
    let removeEnd = 0;
    if (current - start > TRIM_TRIGGER) removeEnd = current - KEEP_BEHIND;
    if (end - start > MAX_BUFFER_SPAN) removeEnd = Math.max(removeEnd, end - TRIM_TRIGGER);
    if (removeEnd <= start + 0.5) return false;
    this.buffer.remove(0, removeEnd);
    return true;
  }

  forceTrim() {
    const ranges = this.video.buffered;
    if (!this.buffer || this.buffer.updating || !ranges.length) return false;
    const start = ranges.start(0);
    const end = ranges.end(ranges.length - 1);
    const current = this.video.currentTime;
    let removeEnd = current - 1;
    if (removeEnd <= start + 0.1) removeEnd = start + (end - start) * 0.5;
    if (removeEnd <= start + 0.1) return false;
    this.buffer.remove(0, removeEnd);
    return true;
  }

  // maintain steers towards target, the time being heard, and reports whether
  // the picture is up. With free set there is no sound to follow, so it just
  // stays near the live edge.
  maintain(target, free) {
    if (this.closed) return false;
    const { video } = this;
    const ranges = video.buffered;
    if (!ranges.length) return false;
    const last = ranges.length - 1;
    if (target === null) {
      if (!free) return video.readyState > 2;
      const edge = ranges.end(last);
      const off = edge - video.currentTime;
      target = off > 5 || video.currentTime < ranges.start(last) ? Math.max(ranges.start(last), edge - 1.5) : video.currentTime;
    }
    let within = false;
    for (let i = 0; i <= last; i++) within ||= target >= ranges.start(i) && target < ranges.end(i);
    if (!within) {
      this.pump();
      return video.readyState > 2;
    }

    if (video.paused) video.play().catch(() => {});
    const drift = video.currentTime - target;
    if (Math.abs(drift) > 0.5) {
      if (!video.seeking) video.currentTime = target + 0.05;
      this.setRate(1);
    } else if (Math.abs(drift) > 0.08) this.setRate(drift > 0 ? 0.94 : 1.06);
    else if (Math.abs(drift) < 0.025 || (drift > 0) !== (video.playbackRate < 1)) this.setRate(1);

    this.pump();
    return video.readyState > 2 && !video.seeking;
  }

  setRate(rate) {
    if (this.video.playbackRate !== rate) this.video.playbackRate = rate;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.queueBytes = 0;
    this.revokeURL();
    if (this.buffer) {
      this.buffer.removeEventListener('updateend', this.onUpdateEnd);
      try {
        if (this.media?.readyState === 'open') {
          if (!this.buffer.updating) this.buffer.abort();
          this.media.removeSourceBuffer(this.buffer);
        }
      } catch {}
      this.buffer = null;
    }
    if (this.media) {
      this.media.removeEventListener('sourceopen', this.onSourceOpen);
      try {
        if (this.media.readyState === 'open') this.media.endOfStream();
      } catch {}
      this.media = null;
    }
    this.video.removeEventListener('error', this.onError);
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.video.remove();
    this.video = null;
  }
}
