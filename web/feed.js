// Plays decoded sound at a steady distance behind the live edge and reports
// the position it has reached, which the picture follows.

const DELAY = 1.5;       // seconds kept between playback and the live edge
const DELAY_STEP = 0.75; // added each time the sound runs dry
const DELAY_LIMIT = 4.5;
const SLACK = 3.5;       // falling this much further behind jumps forward
const CAPACITY = 15;
const REPORT = 0.1;
const FADE = 0.008;      // softens every start, stop and jump

const TAPS = 16;
const PHASES = 256;

// sincTable holds one windowed-sinc filter per fractional position.
function sincTable(cutoff) {
  const table = new Float32Array((PHASES + 1) * TAPS);
  for (let phase = 0; phase <= PHASES; phase++) {
    let sum = 0;
    for (let tap = 0; tap < TAPS; tap++) {
      const x = tap - (TAPS / 2 - 1) - phase / PHASES;
      const window = 0.42 + 0.5 * Math.cos(2 * Math.PI * x / TAPS) + 0.08 * Math.cos(4 * Math.PI * x / TAPS);
      const angle = Math.PI * x * cutoff;
      sum += table[phase * TAPS + tap] = window * (angle === 0 ? 1 : Math.sin(angle) / angle);
    }
    for (let tap = 0; tap < TAPS; tap++) table[phase * TAPS + tap] /= sum;
  }
  return table;
}

registerProcessor('feed', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rate = 0;
    this.playing = false;
    this.level = 0;
    this.sinceReport = 0;
    this.delay = DELAY;
    this.port.onmessage = ({ data }) => (data ? this.push(data) : this.stop());
  }

  stop() { this.stopped = true; }

  reset(rate) {
    if (rate !== this.rate) this.table = rate === sampleRate ? null : sincTable(0.95 * Math.min(1, sampleRate / rate));
    this.rate = rate;
    this.size = Math.ceil(rate * CAPACITY);
    this.left = new Float32Array(this.size);
    this.right = new Float32Array(this.size);
    this.read = TAPS; // fractional; starting late keeps the filter in bounds
    this.write = TAPS;
    this.end = null;  // media time at the write position
    this.playing = false;
    this.begun = false;
  }

  // buffered leaves out the samples the filter needs ahead of the position.
  get buffered() { return (this.write - this.read - TAPS / 2) / this.rate; }
  get time() { return this.end - (this.write - this.read) / this.rate; }

  push({ time, rate, left, right }) {
    if (rate !== this.rate) this.reset(rate);
    if (this.end !== null) {
      const gap = time - this.end;
      // A short hole becomes silence; anything else starts a new timeline.
      if (gap > 0.02 && gap < 2) this.append(null, null, Math.round(gap * rate));
      else if (Math.abs(gap) > 0.02) this.reset(rate);
    }
    this.append(left, right, left.length);
    this.end = time + left.length / rate;
  }

  append(left, right, count) {
    for (let i = 0; i < count; i++) {
      const at = (this.write + i) % this.size;
      this.left[at] = left ? left[i] : 0;
      this.right[at] = right ? right[i] : 0;
    }
    this.write += count;
    this.read = Math.max(this.read, this.write - this.size + TAPS);
  }

  sample(data) {
    const base = Math.floor(this.read);
    if (!this.table) return data[base % this.size];
    const position = (this.read - base) * PHASES;
    const phase = Math.floor(position), mix = position - phase;
    const row = phase * TAPS;
    let sum = 0;
    for (let tap = 0; tap < TAPS; tap++) {
      const weight = this.table[row + tap] * (1 - mix) + this.table[row + TAPS + tap] * mix;
      sum += weight * data[(base + tap - (TAPS / 2 - 1)) % this.size];
    }
    return sum;
  }

  toEdge() { this.read = Math.max(this.read, Math.floor(this.write - this.delay * this.rate - TAPS / 2)); }

  process(_, [output]) {
    if (this.stopped) return false;
    const [left, right] = output;
    const frames = left.length;
    if (this.rate) {
      if (!this.playing && this.buffered >= this.delay) {
        if (!this.begun) this.toEdge();
        this.playing = this.begun = true;
      }
      const jump = this.playing && this.buffered > this.delay + SLACK;
      const step = this.rate / sampleRate;
      const ramp = 1 / (FADE * sampleRate);
      for (let i = 0; i < frames && this.playing; i++) {
        const ahead = this.buffered;
        const fading = jump || ahead < FADE * 2;
        this.level = fading ? Math.max(0, this.level - ramp) : Math.min(1, this.level + ramp);
        left[i] = this.sample(this.left) * this.level;
        right[i] = this.sample(this.right) * this.level;
        this.read += step;
        if (this.level > 0) continue;
        if (jump) { this.toEdge(); break; }
        if (ahead < FADE) {
          this.playing = false;
          this.delay = Math.min(this.delay + DELAY_STEP, DELAY_LIMIT);
        }
      }
    }
    this.sinceReport += frames / sampleRate;
    if (this.sinceReport >= REPORT) {
      this.sinceReport = 0;
      this.port.postMessage({ playing: this.playing, time: this.end === null ? 0 : this.time, at: currentTime });
    }
    return true;
  }
});
