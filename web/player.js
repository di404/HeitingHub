// Plays one stream from the local server. Sound is decoded here and goes to
// the mixer, because WebKit keeps the sound of Media Source video to itself.
// The picture is a silent video element that follows the sound's clock.

import { createFeed, now } from './mixer.js';

const KEEP_BEHIND = 8;      // seconds of played video kept in memory
const SILENT_AFTER = 4000;  // how long to wait for sound before doing without

const VIDEO_DATA = 1, AUDIO_DATA = 2;

export class Player {
  // handlers: ready(), waiting(isWaiting), failed(), offline()
  constructor({ room, audioOnly, login }, handlers) {
    this.handlers = handlers;
    this.audioOnly = audioOnly;
    this.started = false;
    this.closed = false;
    this.opened = performance.now();

    this.feed = createFeed();
    this.output = this.feed.node;
    this.clock = null;
    this.feed.node.port.onmessage = ({ data }) => this.follow(data);
    if (!audioOnly) this.picture = new Picture((error) => this.fail(error));

    const query = new URLSearchParams({ room, audio: audioOnly ? 1 : 0, login: login ? 1 : 0 });
    this.socket = new WebSocket(`ws://${location.host}/ws/stream?${query}`);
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
        this.feed.node.port.postMessage({ time: sound.timestamp / 1e6, rate: sound.sampleRate, left, right });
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
    if (this.decoder?.state !== 'configured') return;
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
    if (!this.started && (this.audioOnly ? this.heard : moving)) {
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
    this.socket.close();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.feed.close();
    this.picture?.close();
  }
}

// Picture feeds fragmented MP4 to a muted video element.
class Picture {
  constructor(fail) {
    this.fail = fail;
    this.queue = [];
    this.element = document.createElement('video');
    this.element.muted = true;
    this.element.playsInline = true;
    this.element.disableRemotePlayback = true;
    this.element.addEventListener('error', () => this.fail(this.element.error));
    this.media = new MediaSource();
    this.media.addEventListener('sourceopen', () => {
      URL.revokeObjectURL(this.element.src);
      this.pump();
    }, { once: true });
    this.element.src = URL.createObjectURL(this.media);
  }

  // push takes a MIME type, which describes the data after it, or data.
  push(item) {
    this.queue.push(item);
    this.pump();
  }

  pump() {
    if (this.closed || this.media.readyState !== 'open' || this.buffer?.updating) return;
    try {
      while (typeof this.queue[0] === 'string') {
        const mime = this.queue.shift();
        if (this.buffer) this.buffer.changeType(mime);
        else {
          this.buffer = this.media.addSourceBuffer(mime);
          this.buffer.addEventListener('updateend', () => this.pump());
        }
      }
      if (!this.queue.length) return;
      this.buffer.appendBuffer(this.queue[0]);
      this.queue.shift();
    } catch (error) {
      if (error.name === 'QuotaExceededError' && this.trim(1)) return;
      this.fail(error);
    }
  }

  trim(keep) {
    const { buffered, currentTime } = this.element;
    if (this.buffer.updating || !buffered.length || currentTime - keep <= buffered.start(0)) return false;
    this.buffer.remove(0, currentTime - keep);
    return true;
  }

  // maintain steers towards target, the time being heard, and reports whether
  // the picture is up. With free set there is no sound to follow, so it just
  // stays near the live edge.
  maintain(target, free) {
    const { element } = this;
    const ranges = element.buffered;
    if (!ranges.length) return false;
    const last = ranges.length - 1;
    if (target === null) {
      if (!free) return element.readyState > 2;
      const edge = ranges.end(last);
      const off = edge - element.currentTime;
      target = off > 5 || element.currentTime < ranges.start(last) ? Math.max(ranges.start(last), edge - 1.5) : element.currentTime;
    }
    let within = false;
    for (let i = 0; i <= last; i++) within ||= target >= ranges.start(i) && target < ranges.end(i);
    if (!within) return element.readyState > 2;

    if (element.paused) element.play().catch(() => {});
    const drift = element.currentTime - target;
    if (Math.abs(drift) > 0.5) {
      if (!element.seeking) element.currentTime = target + 0.05;
      this.setRate(1);
    } else if (Math.abs(drift) > 0.08) this.setRate(drift > 0 ? 0.94 : 1.06);
    else if (Math.abs(drift) < 0.025 || (drift > 0) !== (element.playbackRate < 1)) this.setRate(1);

    if (element.currentTime - ranges.start(0) > KEEP_BEHIND * 2) this.trim(KEEP_BEHIND);
    return element.readyState > 2 && !element.seeking;
  }

  setRate(rate) {
    if (this.element.playbackRate !== rate) this.element.playbackRate = rate;
  }

  close() {
    this.closed = true;
    this.queue.length = 0;
    this.element.pause();
    this.element.removeAttribute('src');
    this.element.load();
    this.element.remove();
  }
}
