// Hardware-style controls: faders and LED meters.

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

// control wires dragging, the wheel, arrow keys and double-click-to-reset.
// track() measures the control as a drag begins, and position(event, start)
// turns a pointer position into a value.
function control(node, { label, min, max, step, reset, track, position, render, change }) {
  let value = reset;
  const set = (next, notify = true) => {
    value = clamp(Math.round(next), min, max);
    node.setAttribute('aria-valuenow', value);
    render(value);
    if (notify) change(value);
  };
  const nudge = (steps) => set(value + steps * step);
  node.tabIndex = 0;
  node.setAttribute('role', 'slider');
  node.setAttribute('aria-label', label);
  node.setAttribute('aria-valuemin', min);
  node.setAttribute('aria-valuemax', max);
  node.setAttribute('aria-orientation', 'vertical');

  node.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    node.setPointerCapture(event.pointerId);
    const start = { y: event.clientY, value, ...track() };
    const move = (e) => set(position(e, start));
    if (!event.target.closest('.cap')) move(event);
    else start.grabbed = true;
    node.addEventListener('pointermove', move);
    const end = () => node.removeEventListener('pointermove', move);
    node.addEventListener('pointerup', end, { once: true });
    node.addEventListener('pointercancel', end, { once: true });
  });
  node.addEventListener('dblclick', () => set(reset));
  node.addEventListener('wheel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    nudge(wheelStep(event));
  }, { passive: false });
  node.addEventListener('keydown', (event) => {
    const direction = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    nudge(direction);
  });
  return { node, set: (next) => set(next, false), nudge };
}

// wheelStep counts whole steps, gathering a trackpad's many small deltas.
let gathered = 0;
export function wheelStep(event) {
  gathered += event.deltaMode ? -event.deltaY * 16 : -event.deltaY;
  const steps = Math.trunc(gathered / 12);
  gathered -= steps * 12;
  return clamp(steps, -4, 4);
}

const CAP = 26; // length of the fader cap along its track

// detent is a value the cap settles on when dragged close to it.
export function fader({ label, reset, change, min = 0, max = 100, detent }) {
  const carriage = el('div', { className: 'carriage' }, el('div', { className: 'cap' }));
  const node = el('div', { className: 'fader' }, el('div', { className: 'groove' }), carriage);
  const range = max - min;
  node.style.setProperty('--ticks', range / 10);
  if (detent !== undefined) {
    node.classList.add('marked');
    node.style.setProperty('--mark', (detent - min) / range);
  }
  return control(node, {
    label, reset, change, min, max, step: 2,
    track() {
      const { bottom, height } = node.getBoundingClientRect();
      return { bottom, travel: height - CAP };
    },
    position(event, start) {
      const value = start.grabbed
        ? start.value + (start.y - event.clientY) / start.travel * range
        : min + (start.bottom - event.clientY - CAP / 2) / start.travel * range;
      return Math.abs(value - detent) < range * 0.025 ? detent : value;
    },
    render(value) { carriage.style.transform = `translateY(${(min - value) / range * 100}%)`; },
  });
}

const SEGMENT = 4;
const LIT = ['#35d07f', '#e8b93c', '#ff4f3f'];
const DIM = '#5d5d63';
const OFF = '#212124';

// Sizes are observed, since measuring on every frame would force a layout.
const sizes = new WeakMap();
const drawn = new WeakMap();
const observer = new ResizeObserver((entries) => {
  for (const { target, contentRect: { width, height } } of entries) {
    target.width = Math.round(width * devicePixelRatio);
    target.height = Math.round(height * devicePixelRatio);
    sizes.set(target, { width, height });
    drawn.delete(target);
  }
});

export function meterCanvas() {
  const canvas = el('canvas', { className: 'meter' });
  observer.observe(canvas);
  return canvas;
}

// drawMeter paints a column of LED segments. Colours mark level; grey marks a
// signal that is present but not being heard.
export function drawMeter(canvas, meter, audible) {
  const { width, height } = sizes.get(canvas) ?? {};
  if (!width || !height) return;
  const count = Math.floor(height / SEGMENT);
  const lit = Math.round(meter.level * count);
  const peak = Math.round(meter.peak * count) - 1;
  const prev = drawn.get(canvas);
  if (prev && prev.lit === lit && prev.peak === peak && prev.audible === audible && prev.count === count) return;
  drawn.set(canvas, { lit, peak, audible, count });

  const g = canvas.getContext('2d');
  g.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  g.clearRect(0, 0, width, height);
  for (let i = 0; i < count; i++) {
    const share = i / count;
    const on = i < lit || (i === peak && peak > 0);
    g.fillStyle = !on ? OFF : !audible ? DIM : LIT[share > 0.92 ? 2 : share > 0.76 ? 1 : 0];
    g.fillRect(0, height - (i + 1) * SEGMENT + 1, width, SEGMENT - 1);
  }
}
