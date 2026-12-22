import { Player } from './player.js';
import { Strip, master, resume, taper } from './mixer.js';
import { drawMeter, el, fader, meterCanvas, wheelStep } from './controls.js';

const $ = (selector) => document.querySelector(selector);
const FULL = 100;        // plays a room exactly as loud as it is sent
const MAX_VOLUME = 150;  // for rooms that are too quiet
const DOUBLE_CLICK = 500; // milliseconds
const UNSOLO_DELAY = 280;
const CHAT_LINES = 5;

const ICONS = {
  video: '<path d="M2 4.5h8v7H2zM10 7l4-2v6l-4-2"/>',
  focus: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  browser: '<path d="M6.5 3H3v10h10V9.5M9 3h4v4M13 3 7.5 8.5"/>',
  user: '<circle cx="8" cy="5.5" r="2.7"/><path d="M2.8 13.5c.5-2.7 2.5-4 5.2-4s4.7 1.3 5.2 4"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
};
const icon = (name) => {
  const holder = el('span', { className: 'icon' });
  holder.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;
  return holder;
};
const iconButton = (name, label, onclick) => {
  const button = el('button', { className: `icon-button ${name}`, title: label, onclick }, icon(name));
  button.setAttribute('aria-label', label);
  return button;
};
const secure = (url) => url.replace(/^http:/, 'https:');
const coverURL = (room, size) => room.cover && `${encodeURI(secure(room.cover))}@${size}_1c.webp`;

async function api(method, path, body) {
  const response = await fetch(path, { method, body });
  if (!response.ok) throw new Error((await response.text()).trim());
  return response.status === 204 ? null : response.json();
}

let toastTimer;
function toast(text) {
  $('#toast').textContent = text;
  $('#toast').classList.add('shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('shown'), 4000);
}

// ---- Saved state ----

const saved = await api('GET', '/api/state').catch(() => ({}));
const state = {
  volumes: saved.volumes ?? {}, // room id -> volume, for rooms moved off the default
  logins: saved.logins ?? {},   // room id -> true, for rooms watched with the login
  output: { volume: FULL, muted: false, ...saved.output },
  video: saved.video ?? true,
  danmu: saved.danmu ?? true,
  sidebar: saved.sidebar ?? true,
  side: saved.side ?? null, // share of the stage for small tiles, if the user chose one
  consoleHeight: saved.consoleHeight ?? 214,
};

let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api('PUT', '/api/state', JSON.stringify(state)).catch((error) => toast(`设置没有保存成功：${error.message}`));
  }, 400);
}

// ---- Channels ----

const channels = new Map(); // room id -> Channel, in the order they were opened
let rooms = [];
let focused = null;
let selected = null;

// A Channel is an open room: its tile, its strip and its stream.
class Channel {
  constructor(room) {
    this.id = room.id;
    this.volume = state.volumes[room.id] ?? FULL;
    this.muted = false;
    this.solo = false;
    this.audioOnly = false;
    this.login = Boolean(state.logins[room.id]);
    this.strip = new Strip();
    this.lines = [];
    this.buildTile();
    this.buildStrip();
    this.update(room);
  }

  buildTile() {
    this.cover = el('div', { className: 'cover' });
    this.screen = el('div', { className: 'screen' });
    this.chat = el('div', { className: 'chat' });
    this.glow = el('div', { className: 'glow' });
    this.status = el('div', { className: 'status' });
    this.tileName = el('strong');
    this.tileTitle = el('span', { className: 'title' });
    this.online = el('span', { className: 'online' });
    this.videoButton = iconButton('video', '只听声音', () => { this.audioOnly = !this.audioOnly; this.sync(); });
    this.loginButton = iconButton('user', '', () => (this.login ? this.setLogin(false) : withLogin(() => this.setLogin(true))));
    this.tile = el('article', { className: 'tile' },
      this.cover, this.screen, this.chat, this.status, this.glow,
      el('div', { className: 'caption' },
        this.tileName, this.tileTitle, this.online,
        el('div', { className: 'tools' },
          this.loginButton,
          this.videoButton,
          iconButton('browser', '在浏览器打开', () => api('POST', `/api/rooms/${this.id}/open`).catch((e) => toast(e.message))),
          iconButton('focus', '放大', () => focus(this)),
          iconButton('close', '关闭', () => closeRoom(this)))));
    this.tile.addEventListener('pointerdown', () => select(this));
    this.tile.addEventListener('dblclick', (event) => { if (!event.target.closest('button')) focus(this); });
    this.tile.addEventListener('wheel', (event) => {
      event.preventDefault();
      const steps = wheelStep(event);
      if (steps) this.setVolume(this.volume + steps * 2);
    }, { passive: false });
    $('#stage').append(this.tile);
  }

  buildStrip() {
    this.stripName = el('span', { className: 'name' });
    this.fader = fader({ label: '音量', reset: FULL, max: MAX_VOLUME, detent: FULL, change: (volume) => this.setVolume(volume) });
    this.canvas = meterCanvas();
    this.readout = el('output', { className: 'readout' });
    this.muteButton = el('button', { className: 'lamp mute', textContent: '静音', onclick: () => this.toggleMute() });
    this.soloButton = el('button', { className: 'lamp solo', textContent: '独听', title: '双击只听这一个', onclick: () => this.clickSolo() });
    this.row = el('section', { className: 'strip' },
      this.stripName,
      el('div', { className: 'throw' }, this.fader.node, this.canvas),
      this.readout,
      el('div', { className: 'lamps' }, this.muteButton, this.soloButton));
    this.row.addEventListener('pointerdown', () => select(this));
    this.row.addEventListener('pointerenter', () => this.tile.classList.add('pointed'));
    this.row.addEventListener('pointerleave', () => this.tile.classList.remove('pointed'));
    this.stripName.addEventListener('dblclick', () => focus(this));
    $('#strips').append(this.row);
  }

  update(room) {
    this.room = room;
    this.tileName.textContent = this.stripName.textContent = this.stripName.title = room.name;
    this.tileTitle.textContent = room.title;
    const url = coverURL(room, '640w_360h');
    if (this.coverShown !== url) {
      this.coverShown = url;
      this.cover.style.backgroundImage = url ? `url("${url}")` : '';
    }
    // The broadcast is back on. The list can lag behind the end of a
    // broadcast, so it is not believed right after one.
    if (this.endedAt && room.live && performance.now() - this.endedAt > 10000) this.connect();
  }

  // ---- Sound ----

  setVolume(volume) {
    this.volume = Math.min(MAX_VOLUME, Math.max(0, volume));
    if (this.volume === FULL) delete state.volumes[this.id];
    else state.volumes[this.id] = this.volume;
    this.tune();
    save();
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.muted) this.solo = false;
    tuneAll();
  }

  // Muting and soloing a room exclude each other.
  toggleSolo() {
    this.solo = !this.solo;
    if (this.solo) this.muted = false;
    tuneAll();
  }

  // soloOnly switches over from whatever was soloed before.
  soloOnly() {
    for (const channel of channels.values()) channel.solo = false;
    this.toggleSolo();
  }

  // clickSolo tells a click, which adds or removes this room, from a double
  // click, which leaves only this one. Removal waits a moment for the second
  // click, so that a double click never cuts the room it is meant to keep.
  clickSolo() {
    const again = performance.now() - this.soloClickedAt < DOUBLE_CLICK;
    this.soloClickedAt = performance.now();
    clearTimeout(this.unsolo);
    if (again) this.soloOnly();
    else if (!this.solo) this.toggleSolo();
    else this.unsolo = setTimeout(() => { if (this.solo) this.toggleSolo(); }, UNSOLO_DELAY);
  }

  // tune applies the settings to the sound and to the controls showing them.
  tune() {
    const solos = [...channels.values()].filter((channel) => channel.solo).length;
    const open = solos ? this.solo : !this.muted;
    const gain = open ? taper(this.volume) : 0;
    this.strip.set(gain);
    this.audible = gain > 0.0005;
    this.fader.set(this.volume);
    this.readout.textContent = this.volume;
    this.readout.classList.toggle('boosted', this.volume > FULL);
    this.muteButton.setAttribute('aria-pressed', this.muted);
    this.soloButton.setAttribute('aria-pressed', this.solo);
    this.soloButton.classList.toggle('shared', solos > 1);
    this.row.classList.toggle('silent', !this.audible);
  }

  // ---- Stream ----

  // setLogin chooses between the saved login and watching as a guest.
  setLogin(login) {
    if (channels.get(this.id) !== this) return;
    this.login = login;
    if (login) state.logins[this.id] = true;
    else delete state.logins[this.id];
    save();
    this.sync();
    watchDanmu();
  }

  // sync makes the stream match what the tile needs. A replacement plays
  // before the current stream is dropped, so switching leaves no silence.
  sync() {
    const audioOnly = this.audioOnly || !state.video;
    this.tile.classList.toggle('no-video', audioOnly);
    this.videoButton.hidden = !state.video;
    this.videoButton.classList.toggle('off', this.audioOnly);
    this.videoButton.title = this.audioOnly ? '显示画面' : '只听声音';
    this.loginButton.classList.toggle('on', this.login);
    this.loginButton.title = this.login ? '正在使用登录状态，点击改为匿名' : '使用登录状态观看';
    this.loginButton.setAttribute('aria-label', '使用登录状态观看');
    this.loginButton.setAttribute('aria-pressed', this.login);
    if (this.want?.audioOnly === audioOnly && this.want.login === this.login) return;
    this.want = { audioOnly, login: this.login };
    this.retryDelay = 1000;
    this.connect();
  }

  connect() {
    clearTimeout(this.retry);
    this.endedAt = 0;
    discard(this.next);
    const next = this.next = new Player({ room: this.id, ...this.want }, {
      ready: () => {
        this.drop();
        this.next = null;
        this.player = next;
        next.gate.open();
        next.element?.classList.add('live');
        this.retryDelay = 1000;
        this.setStatus('');
      },
      waiting: (waiting) => { if (this.player === next) this.setStatus(waiting ? '正在缓冲' : ''); },
      failed: () => {
        next.gate.close();
        if (this.player === next) { this.player = null; this.setStatus('正在重新连接'); }
        else if (this.next !== next) return;
        this.next = null;
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.connect(), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 15000);
      },
      // The room stays open and picks up again when the list shows it live.
      offline: () => {
        next.gate.close();
        if (this.player !== next) this.drop();
        this.player = this.next = null;
        this.endedAt = performance.now();
        this.setStatus('直播已结束');
      },
    });
    next.gate = this.strip.attach(next.output);
    if (next.element) this.screen.append(next.element);
    if (!this.player) this.setStatus('正在连接');
  }

  drop() {
    discard(this.player);
    this.player = null;
  }

  setStatus(text) {
    if (this.status.textContent !== text) this.status.textContent = text;
  }

  // ---- Danmaku ----

  say({ name, text, color, emotes, sticker }) {
    const line = el('p');
    if (name) line.append(el('b', { textContent: name }));
    if (sticker) line.append(el('img', { className: 'sticker', src: secure(sticker), alt: text }));
    else line.append(...withEmotes(text, emotes));
    if (color) line.style.color = `color-mix(in oklab, ${color} 45%, white)`;
    line.addEventListener('animationend', ({ animationName }) => { if (animationName === 'fade') line.remove(); });
    this.lines.push(line);
    if (this.lines.length > CHAT_LINES) this.lines.shift();
  }

  paintChat() {
    if (!this.lines.length) return;
    this.chat.append(...this.lines.splice(0));
    while (this.chat.childElementCount > CHAT_LINES) this.chat.firstElementChild.remove();
  }

  // ---- Leaving ----

  close() {
    clearTimeout(this.retry);
    clearTimeout(this.unsolo);
    discard(this.next);
    this.drop();
    this.strip.close();
    this.tile.remove();
    this.row.remove();
  }
}

// withEmotes splits text into strings and emote images.
function withEmotes(text, emotes) {
  if (!emotes) return [text];
  const parts = [];
  while (text) {
    let at = text.length, found = '';
    for (const code of Object.keys(emotes)) {
      const index = text.indexOf(code);
      if (index >= 0 && index < at) { at = index; found = code; }
    }
    if (at) parts.push(text.slice(0, at));
    if (!found) break;
    parts.push(el('img', { src: secure(emotes[found]), alt: found }));
    text = text.slice(at + found.length);
  }
  return parts;
}

function discard(player) {
  if (!player) return;
  player.handlers = { ready() {}, waiting() {}, failed() {}, offline() {} };
  player.gate.close();
  // Let the fade finish on sound that is still playing.
  setTimeout(() => player.close(), 100);
}

function openRoom(room) {
  const channel = new Channel(room);
  channels.set(room.id, channel);
  channel.sync();
  select(channel);
  arrange();
  channel.row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (channel.login) keepLogin(channel);
}

function closeRoom(channel) {
  channels.delete(channel.id);
  channel.close();
  if (focused === channel) focused = null;
  if (selected === channel) select(null);
  arrange();
}

// arrange follows a change in which rooms are open.
function arrange() {
  tuneAll();
  document.body.classList.toggle('picking', !channels.size);
  layout();
  watchDanmu();
  renderRooms();
}

function select(channel) {
  selected?.row.classList.remove('selected');
  selected = channel;
  selected?.row.classList.add('selected');
}

function focus(channel) {
  focused = focused === channel || channels.size < 2 ? null : channel;
  layout();
}

// ---- Layout ----

const GAP = 6;
const RATIO = 16 / 9;

const SIDE = 0.24; // the most of the stage the small tiles take beside a large one

// fit finds the row count that gives the largest picture in a box, and that
// picture's width.
function fit(count, box) {
  let best = { size: 0, rows: 1 };
  for (let rows = 1; rows <= count; rows++) {
    const width = (box.width - GAP * (Math.ceil(count / rows) - 1)) / Math.ceil(count / rows);
    const height = (box.height - GAP * (rows - 1)) / rows;
    const size = Math.min(width, height * RATIO);
    if (size > best.size) best = { size, rows };
  }
  return best;
}

// pack divides a box into rows of tiles.
function pack(count, box) {
  const { rows } = fit(count, box);
  const height = (box.height - GAP * (rows - 1)) / rows;
  const places = [];
  for (let row = 0; row < rows; row++) {
    const inRow = Math.floor(count / rows) + (row < count % rows ? 1 : 0);
    const width = (box.width - GAP * (inRow - 1)) / inRow;
    for (let column = 0; column < inRow; column++) {
      places.push({ left: box.left + column * (width + GAP), top: box.top + row * (height + GAP), width, height });
    }
  }
  return places;
}

function layout() {
  const stage = $('#stage');
  const box = { left: 0, top: 0, width: stage.clientWidth, height: stage.clientHeight };
  const tiles = [...channels.values()];
  if (!tiles.length || !box.width) return;
  if (tiles.length < 2) focused = null;
  const put = (channel, place) => {
    for (const [key, value] of Object.entries(place)) channel.tile.style[key] = `${value}px`;
    channel.tile.classList.toggle('small', Math.min(place.width, place.height * RATIO) < 380);
  };
  for (const channel of tiles) channel.tile.classList.toggle('focused', channel === focused);
  stage.classList.toggle('single', tiles.length === 1);
  stage.classList.toggle('split', Boolean(focused));
  if (focused) {
    const rest = tiles.filter((channel) => channel !== focused);
    // The small tiles only get the width their pictures can use, and the large
    // one gets what is left.
    const { size, rows } = fit(rest.length, { ...box, width: box.width * (state.side ?? SIDE) });
    const columns = Math.ceil(rest.length / rows);
    const width = Math.min(box.width - columns * (size + GAP), box.height * RATIO);
    put(focused, { ...box, width });
    $('#split').style.left = `${width}px`;
    const side = { ...box, left: width + GAP, width: box.width - width - GAP };
    pack(rest.length, side).forEach((place, i) => put(rest[i], place));
  } else {
    pack(tiles.length, box).forEach((place, i) => put(tiles[i], place));
  }
}
new ResizeObserver(layout).observe($('#stage'));

const setConsoleHeight = (height) => {
  state.consoleHeight = Math.round(Math.min(Math.max(height, 180), Math.min(440, innerHeight * 0.6)));
  $('#console').style.height = `${state.consoleHeight}px`;
};
setConsoleHeight(state.consoleHeight);

// draggable calls start() when a drag begins and what it returns on each move.
function draggable(handle, start) {
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing');
    const move = start(event);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', () => {
      handle.removeEventListener('pointermove', move);
      document.body.classList.remove('resizing');
      save();
    }, { once: true });
  });
}
draggable($('#divider'), (event) => {
  const from = event.clientY + state.consoleHeight;
  return (e) => setConsoleHeight(from - e.clientY);
});
draggable($('#split'), () => (e) => {
  const { right, width } = $('#stage').getBoundingClientRect();
  state.side = Math.min(0.6, Math.max(0.08, (right - e.clientX) / width));
  layout();
});
$('#split').addEventListener('dblclick', () => {
  state.side = null;
  layout();
  save();
});

// A plain mouse wheel scrolls the strips sideways. Faders keep it for volume.
$('#strips').addEventListener('wheel', (event) => {
  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY;
}, { passive: true });

// Captions leave the picture alone once the mouse has rested on it.
let idleTimer;
const wakeUp = () => {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add('idle'), 2500);
};
addEventListener('mousemove', wakeUp);
addEventListener('mousedown', wakeUp);

// ---- Master section ----

const masterFader = fader({
  label: '总音量', reset: FULL,
  change: (volume) => { state.output.volume = volume; tuneMaster(); save(); },
});
const masterReadout = el('output', { className: 'readout' });
const masterMute = el('button', {
  className: 'lamp mute', textContent: '静音',
  onclick: () => { state.output.muted = !state.output.muted; tuneMaster(); save(); },
});
const masterCanvases = [meterCanvas(), meterCanvas()];
$('#console').append(el('section', { className: 'strip', id: 'master' },
  el('span', { className: 'name', textContent: '总音量' }),
  el('div', { className: 'throw' }, masterFader.node, ...masterCanvases),
  masterReadout,
  el('div', { className: 'lamps' }, masterMute)));

function tuneMaster() {
  const { volume, muted } = state.output;
  master.set(muted ? 0 : taper(volume));
  masterFader.set(volume);
  masterReadout.textContent = volume;
  masterMute.setAttribute('aria-pressed', muted);
}
tuneMaster();

function tuneAll() {
  for (const channel of channels.values()) channel.tune();
}

// ---- Room list ----

// The same list fills the window while nothing is open and moves to the side
// afterwards. Entries are kept between updates so that they do not flicker.
const entries = new Map();

class Entry {
  constructor(id) {
    this.image = el('img', { alt: '', draggable: false });
    this.name = el('strong');
    this.title = el('span', { className: 'title' });
    this.pick = el('button', {
      className: 'pick',
      onclick: () => (channels.has(id) ? closeRoom(channels.get(id)) : openRoom(this.room)),
    }, el('span', { className: 'thumb' }, this.image, icon('check')), el('span', { className: 'words' }, this.name, this.title));
    this.trash = iconButton('trash', '从列表删除', () => {
      this.node.classList.add('confirming');
      setTimeout(() => this.node.classList.remove('confirming'), 4000);
    });
    this.node = el('div', { className: 'room' }, this.pick, this.trash, el('button', {
      className: 'confirm', textContent: '确认删除',
      onclick: () => api('DELETE', `/api/rooms/${id}`).catch((error) => toast(error.message)),
    }));
  }

  update(room) {
    this.room = room;
    const open = channels.has(room.id);
    this.name.textContent = room.name;
    this.title.textContent = this.pick.title = room.live ? room.title : '';
    const url = room.live ? coverURL(room, '480w_270h') : '';
    if (url && this.image.getAttribute('src') !== url) this.image.src = url;
    this.image.hidden = !url;
    this.pick.disabled = !room.live && !open;
    this.pick.setAttribute('aria-pressed', open);
    this.node.classList.toggle('open', open);
  }
}

function renderRooms() {
  for (const id of [...entries.keys()]) {
    if (!rooms.some((room) => room.id === id)) entries.delete(id);
  }
  const place = (box, wanted) => {
    const nodes = wanted.map((room) => {
      if (!entries.has(room.id)) entries.set(room.id, new Entry(room.id));
      const entry = entries.get(room.id);
      entry.update(room);
      return entry.node;
    });
    if (nodes.length !== box.children.length || nodes.some((node, i) => node !== box.children[i])) box.replaceChildren(...nodes);
  };
  const live = rooms.filter((room) => room.live), offline = rooms.filter((room) => !room.live);
  place($('#live-rooms'), live);
  place($('#offline-rooms'), offline);
  $('#offline-title').hidden = !offline.length;
  $('#notice').textContent = problem && !loaded ? `房间列表读取失败：${problem}`
    : !loaded ? '正在读取房间列表'
    : !rooms.length ? '房间列表是空的，先在上面添加直播间。'
    : !live.length ? '列表里现在没有人在直播。' : '';
}

$('#add-room').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api('POST', '/api/rooms', form.room.value.trim());
    form.reset();
  } catch (error) {
    toast(error.message);
  }
});

// ---- Login ----

// withLogin runs then() once there is a working login, asking for one if needed.
async function withLogin(then) {
  try {
    if (await api('GET', '/api/login') || await scanLogin()) then();
  } catch (error) {
    toast(`登录状态检查失败：${error.message}`);
  }
}

// keepLogin puts a room back to guest if the login it remembers has expired.
async function keepLogin(channel) {
  const valid = await api('GET', '/api/login').catch(() => true);
  if (valid || !channel.login) return;
  channel.setLogin(false);
  toast(`登录状态已经失效，${channel.room.name}改为匿名观看。`);
}

// scanLogin shows a QR code until it is confirmed or the dialog is closed.
async function scanLogin() {
  const dialog = $('#login');
  if (dialog.open) return false;
  $('#login-code').removeAttribute('src');
  $('#login-status').textContent = '正在获取二维码';
  dialog.showModal();
  try {
    let code;
    while (dialog.open) {
      if (!code) {
        code = await api('POST', '/api/login');
        $('#login-code').src = `data:image/png;base64,${code.image}`;
        $('#login-status').textContent = '用哔哩哔哩手机客户端扫码登录';
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (!dialog.open) break;
      const status = await api('POST', `/api/login/${encodeURIComponent(code.key)}`);
      if (status === 'confirmed') return true;
      if (status === 'scanned') $('#login-status').textContent = '已扫码，请在手机上确认';
      if (status === 'expired') code = null;
    }
    return false;
  } finally {
    dialog.close();
  }
}
$('#login-cancel').onclick = () => $('#login').close();

// ---- Top bar ----

function applyToggles() {
  $('#show-video').setAttribute('aria-pressed', state.video);
  $('#show-danmu').setAttribute('aria-pressed', state.danmu);
  $('#show-rooms').setAttribute('aria-pressed', state.sidebar);
  document.body.classList.toggle('no-danmu', !state.danmu);
  document.body.classList.toggle('no-sidebar', !state.sidebar);
}
const toggle = (key, then) => () => {
  state[key] = !state[key];
  applyToggles();
  then();
  save();
};
$('#show-video').onclick = toggle('video', () => { for (const channel of channels.values()) channel.sync(); });
$('#show-danmu').onclick = toggle('danmu', () => watchDanmu());
$('#show-rooms').onclick = toggle('sidebar', layout);
applyToggles();

const native = window.webkit?.messageHandlers?.window;
$('#topbar').addEventListener('mousedown', (event) => {
  if (event.button === 0 && !event.target.closest('button')) native?.postMessage(event.detail === 2 ? 'zoom' : 'drag');
});

// WebKit's own menu can pause a video or blow it up over the whole page. Only
// text fields need it, for pasting.
addEventListener('contextmenu', (event) => { if (!event.target.closest('input')) event.preventDefault(); });

// ---- Keyboard ----

addEventListener('keydown', (event) => {
  if (event.target.closest('input, dialog') || event.metaKey || event.ctrlKey || event.altKey || !channels.size) return;
  const all = [...channels.values()];
  const step = (by) => {
    const at = all.indexOf(selected);
    select(all[at < 0 ? 0 : (at + by + all.length) % all.length]);
    selected.row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const keys = {
    ArrowLeft: () => step(-1),
    ArrowRight: () => step(1),
    ArrowUp: () => selected?.setVolume(selected.volume + 5),
    ArrowDown: () => selected?.setVolume(selected.volume - 5),
    m: () => selected?.toggleMute(),
    s: () => (event.shiftKey ? selected?.soloOnly() : selected?.toggleSolo()),
    f: () => selected && focus(selected),
    0: () => masterMute.click(),
    Escape: () => focused && focus(focused),
  };
  const digit = /^[1-9]$/.test(event.key) && all[event.key - 1];
  const action = digit ? () => { select(digit); digit.toggleMute(); } : keys[event.key] ?? keys[event.key.toLowerCase()];
  if (!action) return;
  event.preventDefault();
  action();
});

// ---- Events from the server ----

let loaded = false;
let problem = '';
let events;
let watched = '';

function watchDanmu() {
  if (events?.readyState !== WebSocket.OPEN) return;
  const ids = JSON.stringify(state.danmu ? [...channels.values()].map(({ id, login }) => ({ room: id, login })) : []);
  if (ids === watched) return;
  watched = ids;
  events.send(ids);
}

function listen() {
  events = new WebSocket(`ws://${location.host}/ws/events`);
  events.onopen = () => { watched = ''; watchDanmu(); };
  events.onclose = () => setTimeout(listen, 1000);
  events.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const channel = channels.get(message.room);
    if (message.type === 'danmu') channel?.say(message);
    else if (message.type === 'online') { if (channel) channel.online.textContent = `${message.count} 人在看`; }
    else {
      problem = message.error;
      if (!problem) {
        loaded = true;
        rooms = message.rooms ?? [];
        for (const open of [...channels.values()]) {
          const room = rooms.find(({ id }) => id === open.id);
          if (room) open.update(room);
          else closeRoom(open);
        }
      }
      renderRooms();
    }
  };
}
renderRooms();
listen();

// Meters are drawn on every other frame: 30 times a second, or 15 in Low Power
// Mode, where the page only gets 30 frames and should save energy.
let lastFrame = performance.now();
let pace = 1000 / 60; // smoothed milliseconds between frames
let frame = 0;
function paint(time) {
  requestAnimationFrame(paint);
  // A pause, as when the window was hidden, says nothing about the pace.
  pace += (Math.min(time - lastFrame, 50) - pace) * 0.05;
  lastFrame = time;
  document.body.classList.toggle('half-rate', pace > 25);
  if (++frame % 2) return;
  for (const channel of channels.values()) {
    const level = channel.strip.meter.read();
    drawMeter(channel.canvas, channel.strip.meter, channel.audible);
    const glow = channel.audible ? Math.max(0, level - 0.35) / 0.65 * Math.min(1, channel.strip.gain * 1.6) : 0;
    channel.glow.style.opacity = glow.toFixed(2);
    if (frame % 12 === 0) channel.paintChat();
  }
  if (channels.size) master.meters.forEach((meter, i) => { meter.read(); drawMeter(masterCanvases[i], meter, true); });
}
requestAnimationFrame(paint);

// Outside the app window a browser only allows sound after a click.
resume();
addEventListener('pointerdown', resume, true);

window.hub = { channels, state }; // for the web inspector
