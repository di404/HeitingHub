// The audio graph: every channel runs through its fader into a shared
// master fader and limiter.

const context = new AudioContext({ latencyHint: 'playback' });
await context.audioWorklet.addModule('feed.js');
export const now = () => context.currentTime;
export const resume = () => context.state === 'running' ? undefined : context.resume();

// Faders follow the same cubic law as HeitingTUI, close to how loudness is
// perceived. 100 leaves the sound as it is and 150 makes it 3.4 times as strong.
export const taper = (volume) => (volume / 100) ** 3;

class Meter {
  constructor(node, channel) {
    this.analyser = new AnalyserNode(context, { fftSize: 1024 });
    if (channel === undefined) node.connect(this.analyser);
    else node.connect(this.analyser, channel);
    this.samples = new Float32Array(this.analyser.fftSize);
    this.level = 0;
    this.peak = 0;
    this.peakAge = 0;
  }

  // read returns the level from 0 to 1 over a 54 dB range, falling smoothly.
  read() {
    this.analyser.getFloatTimeDomainData(this.samples);
    let top = 0;
    for (const sample of this.samples) top = Math.max(top, Math.abs(sample));
    const now = top > 0.002 ? Math.min(1, 1 + 20 * Math.log10(top) / 54) : 0;
    this.level = Math.max(now, this.level - 0.035);
    if (this.level >= this.peak) { this.peak = this.level; this.peakAge = 0; }
    else if (++this.peakAge > 25) this.peak = Math.max(0, this.peak - 0.02);
    return this.level;
  }
}

const masterGain = new GainNode(context);
const limiter = new DynamicsCompressorNode(context, {
  threshold: -6, knee: 6, ratio: 20, attack: 0.003, release: 0.2,
});
const splitter = new ChannelSplitterNode(context, { numberOfOutputs: 2 });
masterGain.connect(limiter).connect(context.destination);
limiter.connect(splitter);

export const master = {
  meters: [new Meter(splitter, 0), new Meter(splitter, 1)],
  set(gain) { glide(masterGain.gain, gain); },
};

// glide avoids the clicks of an abrupt change.
function glide(param, value) {
  param.setTargetAtTime(value, context.currentTime, 0.015);
}

// createFeed makes the source a player pushes its decoded sound into.
export function createFeed() {
  const node = new AudioWorkletNode(context, 'feed', { numberOfInputs: 0, outputChannelCount: [2] });
  return {
    node,
    close() {
      node.port.onmessage = null;
      node.port.postMessage(null);
    },
  };
}

// The meter sits after the fader, so channels can be balanced by eye, and before
// the mute, so a muted channel still shows how loud it would be.
export class Strip {
  constructor() {
    this.input = new GainNode(context);
    this.fader = new GainNode(context, { gain: 0 });
    this.mute = new GainNode(context, { gain: 0 });
    this.input.connect(this.fader).connect(this.mute).connect(masterGain);
    this.meter = new Meter(this.fader);
  }

  // attach adds a player's sound, silent until opened. A closed one fades out
  // before it is disconnected.
  attach(node) {
    const gate = new GainNode(context, { gain: 0 });
    node.connect(gate).connect(this.input);
    return {
      open() { glide(gate.gain, 1); },
      close() {
        glide(gate.gain, 0);
        setTimeout(() => { node.disconnect(); gate.disconnect(); }, 100);
      },
    };
  }

  set(gain, open) {
    glide(this.fader.gain, gain);
    glide(this.mute.gain, open ? 1 : 0);
  }

  close() {
    for (const node of [this.input, this.fader, this.mute, this.meter.analyser]) node.disconnect();
  }
}
