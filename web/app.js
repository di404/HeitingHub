import { Player } from './player.js';
import { Strip, master, resume, taper } from './mixer.js';
import { drawMeter, el, fader, meterCanvas, wheelStep } from './controls.js';

const $ = (selector) => document.querySelector(selector);
const native = window.webkit?.messageHandlers?.window;
if (!native) document.body.classList.add('web');
const FULL = 100;        // plays a room exactly as loud as it is sent
const MAX_VOLUME = 150;  // for rooms that are too quiet
const MUTE_CLICK_DELAY = 200; // Wait for a second press only when double-click zoom is enabled.
const SOLO_DOUBLE_CLICK = 500; // milliseconds
const UNSOLO_DELAY = 280;
const CHAT_LINES = 5;
const SC_MIN_DURATION = 10000;
const SC_AUTO_HIDE = 14000;
const SC_COMPACT_HIDE = 10000;

const ICONS = {
  speakerOff: '<path d="M2 2l12 12M8.5 5.5V2L6.7 3.5M4.7 5H1.5v6h3l4 3V8.8M11.5 5.5a4 4 0 0 1 .7 4.1"/>',
  headphones: '<path d="M2 10V8a6 6 0 0 1 12 0v2"/><rect x="2" y="8.5" width="3.5" height="5.5" rx="1.3"/><rect x="10.5" y="8.5" width="3.5" height="5.5" rx="1.3"/>',
  video: '<path d="M2 4.5h8v7H2zM10 7l4-2v6l-4-2"/>',
  focus: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  browser: '<path d="M6.5 3H3v10h10V9.5M9 3h4v4M13 3 7.5 8.5"/>',
  user: '<circle cx="8" cy="5.5" r="2.7"/><path d="M2.8 13.5c.5-2.7 2.5-4 5.2-4s4.7 1.3 5.2 4"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
};
const icon = (name, label) => {
  const holder = el('span', { className: 'icon' });
  if (label) {
    holder.setAttribute('role', 'img');
    holder.setAttribute('aria-label', label);
  }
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
  preferences: saved.preferences ?? {},
  volumes: saved.volumes ?? {}, // room id -> volume, for rooms moved off the default
  logins: saved.logins ?? {},   // room id -> true, for rooms watched with the login
  output: { volume: FULL, muted: false, ...saved.output },
  video: saved.video ?? true,
  danmu: saved.danmu ?? true,
  sidebar: saved.sidebar ?? true,
  side: saved.side ?? null, // share of the stage for small tiles, if the user chose one
  mixer: saved.mixer ?? true,
  consoleHeight: saved.consoleHeight ?? 214,
};

let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api('PUT', '/api/state', JSON.stringify(state)).catch((error) => toast(`设置没有保存成功：${error.message}`));
  }, 400);
}

// ---- Preferences ----

const settings = $('#settings');
const switches = settings.querySelectorAll('[role="switch"]');
const glowStrength = settings.querySelector('[name="glowStrength"]');
const preferences = state.preferences;
for (const input of switches) {
  preferences[input.name] ??= input.defaultChecked;
  input.checked = preferences[input.name];
}

glowStrength.value = preferences.glowStrength ?? glowStrength.defaultValue;
applyGlowStrength();

window.__hubShowSettings = () => settings.showModal();
$('#show-settings').onclick = window.__hubShowSettings;
settings.oninput = updatePreferences;
settings.querySelector('.reset').onclick = () => {
  settings.querySelector('form').reset();
  updatePreferences();
};

function applyGlowStrength() {
  const strength = glowStrength.valueAsNumber;
  preferences.glowStrength = strength;
  glowStrength.disabled = !preferences.soundGlow;
  $('#glow-value').textContent = strength + '%';
  $('#stage').style.setProperty('--glow-width', Math.max(2, Math.round(strength / 50)) + 'px');
}

function updatePreferences() {
  for (const input of switches) preferences[input.name] = input.checked;
  applyGlowStrength();
  for (const channel of channels.values()) {
    channel.updateSoundIcons();
    if (!preferences.soundGlow) {
      channel.glowOpacity = '0.00';
      channel.glow.style.opacity = '0';
    }
    if (!preferences.expandSuperChat && channel.scOpen && !channel.scManual) channel.collapseSuperChat();
  }
  syncLoop();
  save();
}

// ---- Channels ----

const channels = new Map(); // room id -> Channel, in the order they were opened
let pageVisible = !document.hidden;
let rafId = 0;
let lastFrame = 0;
let lastPaint = 0;
let lastChat = 0;
let pace = 1000 / 60; // smoothed milliseconds between frames
let halfRate = false;
let rooms = [];
let order = [];          // open channels as they are placed on the stage
let small = new Set();   // those beside the large ones; empty while all are equal
let group = new Set();   // large ones that a single one took the place of, to bring back together
let selected = null;
let drag = null;         // the tile being pressed or dragged

// A Channel is an open room: its tile, its strip and its stream.
class Channel {
  constructor(room) {
    this.id = room.id;
    this.volume = state.volumes[room.id] ?? FULL;
    this.muted = preferences.muteOnOpen;
    this.solo = false;
    this.audioOnly = !state.video;
    this.login = Boolean(state.logins[room.id]);
    this.strip = new Strip();
    this.lines = [];
    this.chatLimit = CHAT_LINES;
    this.scMap = new Map();
    this.scOpen = null;
    this.scManual = false;
    this.scHover = false;
    this.scCollapseTimer = 0;
    this.glowOpacity = '0.00';
    this.buildTile();
    this.buildStrip();
    this.update(room);
  }

  buildTile() {
    this.cover = el('div', { className: 'cover' });
    this.screen = el('div', { className: 'screen' });
    this.scPills = el('div', { className: 'sc-pills' });
    this.scPills.addEventListener('wheel', (event) => {
      if (this.scPills.scrollWidth <= this.scPills.clientWidth) return;
      event.preventDefault();
      event.stopPropagation();
      this.scPills.scrollLeft += Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    }, { passive: false });
    this.scPanel = el('div', { className: 'sc-panel' });
    this.scPanel.addEventListener('pointerenter', () => {
      this.scHover = true;
      clearTimeout(this.scCollapseTimer);
    });
    this.scPanel.addEventListener('pointerleave', () => {
      this.scHover = false;
      if (this.scOpen && !this.scManual && !this.audioOnly) this.scheduleCollapse(4000);
    });
    this.scDock = el('div', { className: 'sc-dock' }, this.scPills, this.scPanel);
    this.chat = el('div', { className: 'chat' });
    this.glow = el('div', { className: 'glow' });
    this.status = el('div', { className: 'status' });
    this.badge = el('div', { className: 'badge' });
    this.muteIcon = icon('speakerOff', '静音');
    this.soloIcon = icon('headphones', '独听');
    this.tileName = el('strong');
    this.tileTitle = el('span', { className: 'title' });
    this.online = el('span', { className: 'online' });
    this.videoButton = iconButton('video', '只听声音', () => { this.audioOnly = !this.audioOnly; this.sync(); });
    this.loginButton = iconButton('user', '', () => (this.login ? this.setLogin(false) : withLogin(() => this.setLogin(true))));
    this.tile = el('article', { className: 'tile' },
      this.cover, this.screen, this.scDock, this.chat, this.status, this.glow, this.badge,
      el('div', { className: 'sound-icons' }, this.muteIcon, this.soloIcon),
      el('div', { className: 'caption' },
        this.tileName, this.tileTitle, this.online,
        el('div', { className: 'tools' },
          this.loginButton,
          this.videoButton,
          iconButton('browser', '在浏览器打开', () => {
            if (native) api('POST', `/api/rooms/${this.id}/open`).catch((e) => toast(e.message));
            else window.open(`https://live.bilibili.com/${this.id}`, '_blank', 'noopener');
          }),
          iconButton('focus', '放大', () => focus(this)),
          iconButton('close', '关闭', () => closeRoom(this)))));
    this.tile.addEventListener('pointerdown', (event) => { select(this); press(this, event); });
    const ownsPress = (event) => drag?.channel === this && drag.pointerId === event.pointerId;
    this.tile.addEventListener('pointermove', (event) => { if (ownsPress(event)) moveDrag(event); });
    this.tile.addEventListener('pointerup', (event) => {
      if (!ownsPress(event)) return;
      const { moved, from, button, secondary, secondClick } = drag;
      endDrag(true);
      if (moved || event.button !== button || distanceFrom(from, event) >= DRAG_START) return;
      if (secondary) this.toggleSolo();
      else if (preferences.clickMute) this.clickPicture(secondClick, from);
    });
    this.tile.addEventListener('lostpointercapture', (event) => { if (ownsPress(event)) endDrag(false); });
    this.tile.addEventListener('dblclick', (event) => {
      if (!preferences.clickMute && preferences.doubleClickFocus && !event.target.closest('button, .sc-dock') && !this.dragged) focus(this);
    });
    this.tile.addEventListener('wheel', (event) => {
      if (!preferences.wheelVolume) return;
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
    this.flash();
    save();
  }

  clickPicture(secondClick, from) {
    if (!preferences.doubleClickFocus || order.length === 1) return this.toggleMute();
    if (secondClick) return focus(this);
    this.pendingClick = {
      from,
      timer: setTimeout(() => {
        this.pendingClick = null;
        this.toggleMute();
      }, MUTE_CLICK_DELAY),
    };
  }

  toggleMute() {
    this.muted = !this.muted;
    this.tune();
    if (this.muted) this.hideFlash();
    else this.flash();
  }

  toggleSolo() {
    this.solo = !this.solo;
    tuneAll();
    this.hideFlash();
  }

  hideFlash() {
    clearTimeout(this.unflash);
    this.badge.classList.remove('shown');
  }

  // flash shows the sound settings on the picture for a moment while the mixer,
  // which would show them, is folded away.
  flash() {
    if (state.mixer) return;
    this.badge.textContent = `音量 ${this.volume}`;
    this.badge.classList.add('shown');
    clearTimeout(this.unflash);
    this.unflash = setTimeout(() => this.badge.classList.remove('shown'), 1200);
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
    const again = performance.now() - this.soloClickedAt < SOLO_DOUBLE_CLICK;
    this.soloClickedAt = performance.now();
    clearTimeout(this.unsolo);
    if (again) this.soloOnly();
    else if (!this.solo) this.toggleSolo();
    else this.unsolo = setTimeout(() => { if (this.solo) this.toggleSolo(); }, UNSOLO_DELAY);
  }

  updateSoundIcons() {
    this.muteIcon.hidden = !this.muted || !preferences.showMuteIcon;
    this.soloIcon.hidden = !this.solo || !preferences.showSoloIcon;
  }

  // tune applies the settings to the sound and to the controls showing them.
  tune() {
    const solos = [...channels.values()].filter((channel) => channel.solo).length;
    const open = !this.muted && (solos === 0 || this.solo);
    const gain = taper(this.volume);
    this.strip.set(gain, open);
    this.audible = open && gain > 0.0005;
    this.fader.set(this.volume);
    this.readout.textContent = this.volume;
    this.readout.classList.toggle('boosted', this.volume > FULL);
    this.updateSoundIcons();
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
    const { audioOnly } = this;
    this.tile.classList.toggle('no-video', audioOnly);
    this.videoButton.classList.toggle('off', audioOnly);
    this.videoButton.title = audioOnly ? '显示画面' : '只听声音';
    this.videoButton.setAttribute('aria-label', this.videoButton.title);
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
    const next = this.next = new Player({ room: this.id, visible: pageVisible, ...this.want }, {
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
    if (!pageVisible || !state.danmu) return;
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
    while (this.chat.childElementCount > this.chatLimit) this.chat.firstElementChild.remove();
  }

  superChat({ id, name, price, text, color, duration, endTime }) {
    if (!state.danmu || !text) return;
    const key = id || Symbol();
    if (this.scMap.has(key)) return;
    const rawMs = duration > 0 ? duration * 1000 : (endTime ? endTime - Date.now() : 60000);
    if (rawMs <= 0) return;
    const durationMs = Math.max(SC_MIN_DURATION, rawMs);

    const pill = el('button', {
      className: 'sc-pill',
      type: 'button',
      title: name ? `${name}：${text}` : text,
      onclick: () => (this.scOpen === key ? this.collapseSuperChat() : this.showSuperChat(key, true)),
    },
    price ? el('span', { className: 'sc-price', textContent: `¥${price}` }) : '',
    name ? el('span', { className: 'sc-name', textContent: name }) : '',
    el('span', { className: 'sc-bar' }));
    if (color) pill.style.setProperty('--sc', color);
    pill.style.setProperty('--sc-ms', `${durationMs}ms`);

    const expiresAt = Date.now() + durationMs;
    const timer = setTimeout(() => this.removeSuperChat(key), durationMs);
    this.scMap.set(key, { key, name, price, text, color, durationMs, expiresAt, pill, timer });
    this.scPills.prepend(pill);

    if (preferences.expandSuperChat && !this.scHover) {
      this.showSuperChat(key, false);
    }
  }

  showSuperChat(key, manual) {
    const entry = this.scMap.get(key);
    if (!entry) return;
    const remaining = entry.expiresAt - Date.now();
    if (remaining <= 0) { this.removeSuperChat(key); return; }

    this.setActivePill(key);
    this.scOpen = key;
    this.scManual = manual;
    clearTimeout(this.scCollapseTimer);

    const head = el('div', { className: 'sc-head' });
    if (entry.name) head.append(el('strong', { textContent: entry.name }));
    if (entry.price) head.append(el('span', { className: 'sc-price', textContent: `¥${entry.price}` }));
    const card = el('div', {
      className: 'sc-card',
      onclick: () => this.collapseSuperChat(),
    },
    head,
    el('p', { className: 'sc-text', textContent: entry.text }),
    el('div', { className: 'sc-bar' }));
    if (entry.color) card.style.setProperty('--sc', entry.color);
    card.style.setProperty('--sc-ms', `${remaining}ms`);
    card.style.setProperty('--sc-from', (remaining / entry.durationMs).toFixed(4));
    this.scPanel.replaceChildren(card);

    if (!manual && (!this.audioOnly || this.tile.classList.contains('small'))) {
      const wait = (this.tile.classList.contains('compact') || this.tile.classList.contains('small')) ? SC_COMPACT_HIDE : SC_AUTO_HIDE;
      this.scheduleCollapse(Math.min(wait, remaining));
    }
  }

  scheduleCollapse(delay) {
    clearTimeout(this.scCollapseTimer);
    this.scCollapseTimer = setTimeout(() => {
      if (!this.scHover) this.collapseSuperChat();
    }, delay);
  }

  collapseSuperChat() {
    clearTimeout(this.scCollapseTimer);
    this.setActivePill(null);
    this.scOpen = null;
    this.scManual = false;
    this.scPanel.replaceChildren();
  }

  setActivePill(key) {
    if (this.scOpen !== null) this.scMap.get(this.scOpen)?.pill.classList.remove('active');
    if (key !== null) this.scMap.get(key)?.pill.classList.add('active');
  }

  removeSuperChat(key) {
    const entry = this.scMap.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.scMap.delete(key);
    entry.pill.remove();
    if (this.scOpen === key) this.collapseSuperChat();
  }

  deleteSuperChats(ids) {
    for (const id of ids ?? []) this.removeSuperChat(id);
  }

  clearSuperChats() {
    clearTimeout(this.scCollapseTimer);
    for (const entry of this.scMap.values()) {
      clearTimeout(entry.timer);
      entry.pill.remove();
    }
    this.scMap.clear();
    this.scOpen = null;
    this.scManual = false;
    this.scPanel.replaceChildren();
  }

  // ---- Leaving ----

  close() {
    clearTimeout(this.retry);
    clearTimeout(this.unsolo);
    clearTimeout(this.unflash);
    clearTimeout(this.pendingClick?.timer);
    this.clearSuperChats();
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
  order.push(channel);
  if (small.size) small.add(channel);
  channel.sync();
  select(channel);
  arrange();
  channel.row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (channel.login) keepLogin(channel);
}

function closeRoom(channel) {
  if (drag?.channel === channel) endDrag(false);
  channels.delete(channel.id);
  channel.close();
  order = order.filter((other) => other !== channel);
  small.delete(channel);
  group.delete(channel);
  if (group.size < 2) group.clear();
  if (small.size === order.length) enlarge(group);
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
  syncLoop();
}

function select(channel) {
  selected?.row.classList.remove('selected');
  selected?.tile.classList.remove('selected');
  selected = channel;
  selected?.row.classList.add('selected');
  selected?.tile.classList.add('selected');
}

// enlarge makes these the large ones, or all equal if there are none.
function enlarge(large) {
  large = new Set(large);
  small = new Set(large.size ? order.filter((channel) => !large.has(channel)) : []);
  group.clear();
}

// focus makes a channel the only large one, or undoes that if it already was.
// Several large ones trade places with a small one as a group, so focusing any
// of them, or undoing, brings them all back.
function focus(channel) {
  const large = order.filter((other) => !small.has(other));
  const alone = large.length === 1 && large[0] === channel;
  if (alone || group.has(channel)) {
    enlarge(group);
  } else {
    const replaced = !small.has(channel) ? [] : large.length > 1 ? large : group;
    const kept = new Set(replaced);
    enlarge([channel]);
    group = kept;
    // At the front they are side by side however many columns the side has.
    if (large.length > 1) order = [...order.filter((other) => group.has(other)), ...order.filter((other) => !group.has(other))];
  }
  layout();
}

function unfocus() {
  enlarge([]);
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

// arrangement works out where every tile goes. split is where the small tiles
// begin, if there are any.
function arrangement({ order, small }) {
  const stage = $('#stage');
  const box = { left: 0, top: 0, width: stage.clientWidth, height: stage.clientHeight };
  const places = new Map();
  const place = (group, area) => pack(group.length, area).forEach((spot, i) => places.set(group[i], spot));
  if (!small.size) {
    place(order, box);
    return { places, split: null };
  }
  const large = order.filter((channel) => !small.has(channel));
  const rest = order.filter((channel) => small.has(channel));
  // The small tiles only get the width their pictures can use, and the large
  // ones get what is left.
  const { size, rows } = fit(rest.length, { ...box, width: box.width * (state.side ?? SIDE) });
  const columns = Math.ceil(rest.length / rows);
  const width = Math.min(box.width - columns * (size + GAP), large.length * (box.height * RATIO + GAP) - GAP);
  place(large, { ...box, width });
  place(rest, { ...box, left: width + GAP, width: box.width - width - GAP });
  return { places, split: width };
}

function layout() {
  const stage = $('#stage');
  if (!order.length || !stage.clientWidth) return;
  const moving = drag?.active ? drag : null;
  if (moving) moving.view = preview(moving);
  const view = moving?.view ?? { order, small };
  const { places, split } = arrangement(view);
  for (const [channel, place] of places) {
    channel.tile.classList.toggle('focused', view.small.size > 0 && !view.small.has(channel));
    channel.tile.classList.toggle('grouped', group.has(channel));
    if (channel === moving?.channel) { setPlace(slot, place); continue; }
    setPlace(channel.tile, place);
    const isSmall = Math.min(place.width, place.height * RATIO) < 380;
    const isCompact = !isSmall && (place.width < 640 || place.height < 360);
    channel.tile.classList.toggle('small', isSmall);
    channel.tile.classList.toggle('compact', isCompact);
    channel.chatLimit = isCompact ? 3 : CHAT_LINES;
    while (channel.chat.childElementCount > channel.chatLimit) channel.chat.firstElementChild.remove();
  }
  stage.classList.toggle('single', order.length === 1);
  stage.classList.toggle('split', split !== null);
  if (split !== null) $('#split').style.left = `${split}px`;
}

function setPlace(node, place) {
  for (const [key, value] of Object.entries(place)) node.style[key] = `${value}px`;
}

// ---- Dragging tiles ----

// A tile dragged among the large ones joins them, and one dragged to the side
// leaves them. The others make room during the drag, and nothing is kept until
// the tile is dropped on the stage.

const DRAG_START = 6;    // pixels before a press becomes a drag
const DRAG_WIDTH = 260;
const EDGE = 0.1;        // share of the stage that starts a side column when there is none
const slot = el('div', { className: 'slot' });
$('#stage').append(slot);

const distanceFrom = (from, event) => Math.hypot(event.clientX - from.x, event.clientY - from.y);

function press(channel, event) {
  if (drag || !event.isPrimary || event.target.closest('button, .sc-dock')) return;
  const { button, pointerId, clientX: x, clientY: y } = event;
  const secondary = button === 2 || (button === 0 && event.ctrlKey);
  if (secondary ? !preferences.rightClickSolo : button !== 0) return;
  channel.dragged = false;
  const pending = channel.pendingClick;
  const secondClick = !secondary && pending && distanceFrom(pending.from, event) < DRAG_START;
  if (pending && !secondary) {
    clearTimeout(pending.timer);
    channel.pendingClick = null;
    if (!secondClick) channel.toggleMute();
  }
  channel.tile.setPointerCapture(pointerId);
  drag = { channel, pointerId, button, secondary, secondClick, from: { x, y }, moved: false, active: false };
}

function moveDrag(event) {
  const { channel, from } = drag;
  const { clientX, clientY } = event;
  const { tile } = channel;
  if (!drag.moved && distanceFrom(from, event) < DRAG_START) return;
  drag.moved = channel.dragged = true;
  if (drag.secondary || order.length < 2) return;
  const stage = $('#stage').getBoundingClientRect();
  drag.x = clientX - stage.left;
  drag.y = clientY - stage.top;
  if (!drag.active) {
    drag.active = true;
    // The tile shrinks around the point it is held by.
    const rect = tile.getBoundingClientRect();
    const width = Math.min(rect.width, DRAG_WIDTH);
    tile.style.transform = `translate(${(rect.left - from.x) / rect.width * 100}%, ${(rect.top - from.y) / rect.height * 100}%)`;
    tile.style.width = `${width}px`;
    tile.style.height = `${width / RATIO}px`;
    tile.classList.add('dragging', 'small');
    document.body.classList.add('moving');
  }
  tile.style.left = `${drag.x}px`;
  tile.style.top = `${drag.y}px`;
  layout();
}

function endDrag(keep) {
  const { channel: { tile }, active, view } = drag;
  drag = null;
  if (!active) return;
  if (keep) {
    // Choosing the large ones by hand replaces the group; reordering does not.
    if (order.some((channel) => small.has(channel) !== view.small.has(channel))) group.clear();
    ({ order, small } = view);
  }
  // Swap the transform for the same position, so the tile glides from there.
  const stage = $('#stage').getBoundingClientRect();
  const rect = tile.getBoundingClientRect();
  setPlace(tile, { left: rect.left - stage.left, top: rect.top - stage.top, width: rect.width, height: rect.height });
  tile.style.transform = '';
  tile.getBoundingClientRect();
  tile.classList.remove('dragging');
  document.body.classList.remove('moving');
  layout();
}

// preview is the order and the small tiles that dropping here would lead to.
function preview({ channel, x, y, view }) {
  const now = { order, small };
  const { clientWidth: width, clientHeight: height } = $('#stage');
  if (x < 0 || y < 0 || x > width || y > height) return now;
  const edge = arrangement(now).split ?? (view && arrangement(view).split) ?? width * (1 - EDGE);
  const aside = x > edge;
  const next = new Set(small);
  if (aside) next.add(channel);
  else next.delete(channel);
  // With no large tile left, all are equal again.
  if (next.size === order.length) return { order, small: new Set() };

  // Places depend only on how many tiles there are, so the one under the
  // pointer stays the same while the others move out of the way.
  const { places } = arrangement({ order, small: next });
  const group = order.filter((other) => next.has(other) === aside);
  const distance = ({ left, top, width, height }) => Math.hypot(
    Math.max(left - x, 0, x - left - width), Math.max(top - y, 0, y - top - height));
  const gaps = group.map((other) => distance(places.get(other)));
  const at = gaps.indexOf(Math.min(...gaps));
  if (group[at] === channel) return { order, small: next };
  const others = group.filter((other) => other !== channel);
  const moved = order.filter((other) => other !== channel);
  moved.splice(at < others.length ? moved.indexOf(others[at]) : moved.indexOf(others.at(-1)) + 1, 0, channel);
  return { order: moved, small: next };
}

new ResizeObserver(layout).observe($('#stage'));

const FOLD_BELOW = 100; // dragging the mixer smaller than this folds it away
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
  const before = state.consoleHeight;
  const from = event.clientY + (state.mixer ? before : 0);
  return (e) => {
    const height = from - e.clientY;
    state.mixer = height > FOLD_BELOW;
    // Folding keeps the height to come back to.
    setConsoleHeight(state.mixer ? height : before);
    applyToggles();
  };
});
$('#divider').addEventListener('dblclick', () => $('#show-mixer').click());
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
addEventListener('pointerdown', wakeUp);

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
  $('#show-mixer').classList.toggle('muted', muted);
  $('#show-mixer').style.setProperty('--level', `${volume / FULL * 100}%`);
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
  $('#show-mixer').setAttribute('aria-pressed', state.mixer);
  document.body.classList.toggle('no-mixer', !state.mixer);
  $('#show-rooms').setAttribute('aria-pressed', state.sidebar);
  document.body.classList.toggle('no-danmu', !state.danmu);
  document.body.classList.toggle('no-sidebar', !state.sidebar);
  syncLoop();
}
const toggle = (key, then) => () => {
  state[key] = !state[key];
  applyToggles();
  then();
  save();
};
$('#show-video').onclick = toggle('video', () => {
  for (const channel of channels.values()) {
    channel.audioOnly = !state.video;
    channel.sync();
  }
});
$('#show-danmu').onclick = toggle('danmu', () => {
  if (!state.danmu) for (const channel of channels.values()) channel.clearSuperChats();
  watchDanmu();
});
$('#show-mixer').onclick = toggle('mixer', layout);
// The button also works the total volume, so that the mixer can stay folded.
// It fills up to the volume for a moment, and otherwise looks like the others.
let settleOutput;
function showOutput() {
  $('#show-mixer').classList.add('adjusting');
  clearTimeout(settleOutput);
  settleOutput = setTimeout(() => $('#show-mixer').classList.remove('adjusting'), 1200);
}
$('#show-mixer').addEventListener('wheel', (event) => {
  event.preventDefault();
  const steps = wheelStep(event);
  if (!steps) return;
  masterFader.nudge(steps);
  showOutput();
}, { passive: false });
$('#show-mixer').addEventListener('contextmenu', () => {
  if (!preferences.rightClickMute) return;
  masterMute.click();
  showOutput();
});
$('#show-rooms').onclick = toggle('sidebar', layout);
applyToggles();

$('#topbar').addEventListener('mousedown', (event) => {
  if (event.button === 0 && !event.target.closest('button')) native?.postMessage(event.detail === 2 ? 'zoom' : 'drag');
});

// WebKit's own menu can pause a video or blow it up over the whole page. Only
// text fields need it, for pasting.
addEventListener('contextmenu', (event) => { if (!event.target.closest('input')) event.preventDefault(); });

// ---- Keyboard ----

addEventListener('keydown', (event) => {
  if (event.target.closest('input, dialog') || event.metaKey || event.ctrlKey || event.altKey || !channels.size) return;
  if (drag?.active) {
    if (event.key === 'Escape') endDrag(false);
    event.preventDefault();
    return;
  }
  const all = [...channels.values()];
  const step = (by) => {
    const at = all.indexOf(selected);
    select(all[at < 0 ? 0 : (at + by + all.length) % all.length]);
    selected.row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    selected.flash();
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
    c: () => $('#show-mixer').click(),
    Escape: unfocus,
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
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  events = new WebSocket(`${wsProto}//${location.host}/ws/events`);
  events.onopen = () => { watched = ''; watchDanmu(); };
  events.onclose = () => setTimeout(listen, 1000);
  events.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const channel = channels.get(message.room);
    if (message.type === 'danmu') channel?.say(message);
    else if (message.type === 'sc') channel?.superChat(message);
    else if (message.type === 'sc_delete') channel?.deleteSuperChats(message.ids);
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

// Meters and glows run at most 20 times a second, and pause completely when the
// window is hidden or no room is open, avoiding unnecessary GPU/WindowServer work.
const PAINT_INTERVAL = 50; // milliseconds
const CHAT_INTERVAL = 200; // milliseconds

function setVisible(visible) {
  visible = Boolean(visible);
  if (pageVisible === visible) return;
  pageVisible = visible;
  for (const channel of channels.values()) {
    channel.player?.setVisible(visible);
    channel.next?.setVisible(visible);
  }
  syncLoop();
}
window.__hubSetVisible = setVisible;
document.addEventListener('visibilitychange', () => setVisible(!document.hidden));

const showSoundGlow = () => preferences.soundGlow && channels.size > 1;

function syncLoop() {
  const shouldRun = pageVisible && channels.size > 0 && (state.mixer || showSoundGlow() || state.danmu);
  if (shouldRun && !rafId) {
    lastFrame = performance.now();
    lastPaint = 0;
    lastChat = 0;
    rafId = requestAnimationFrame(paint);
  } else if (!shouldRun && rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function paint(time) {
  rafId = 0;
  if (!pageVisible || !channels.size) return;
  rafId = requestAnimationFrame(paint);

  // A pause, as when the window was hidden, says nothing about the pace.
  const dt = time - lastFrame;
  if (dt > 0 && dt < 100) {
    pace += (Math.min(dt, 50) - pace) * 0.05;
    const isHalf = pace > 25;
    if (isHalf !== halfRate) {
      halfRate = isHalf;
      document.body.classList.toggle('half-rate', halfRate);
    }
  }
  lastFrame = time;

  if (time - lastPaint < PAINT_INTERVAL) return;
  lastPaint = time;

  const showMeters = state.mixer;
  const showGlow = showSoundGlow();
  const paintChat = time - lastChat >= CHAT_INTERVAL;
  if (paintChat) lastChat = time;

  for (const channel of channels.values()) {
    if (showMeters || showGlow) {
      const level = channel.strip.meter.read();
      if (showMeters) drawMeter(channel.canvas, channel.strip.meter, channel.audible);
      if (showGlow) {
        const glow = channel.audible ? Math.max(0, level - 0.30) / 0.70 : 0;
        const opacity = Math.min(1, glow * preferences.glowStrength / 100).toFixed(2);
        if (channel.glowOpacity !== opacity) {
          channel.glowOpacity = opacity;
          channel.glow.style.opacity = opacity;
        }
      }
    }
    if (paintChat) channel.paintChat();
  }
  if (showMeters) master.meters.forEach((meter, i) => { meter.read(); drawMeter(masterCanvases[i], meter, true); });
}
syncLoop();

// Outside the app window a browser only allows sound after a click.
resume();
addEventListener('pointerdown', resume, true);
addEventListener('touchend', resume, true);
addEventListener('click', resume, true);

window.hub = { channels, state }; // for the web inspector
