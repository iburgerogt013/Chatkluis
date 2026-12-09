// Chatkluis – interface.

import { Engine, groupChatId, MAX_TEXT } from './core/engine.js';
import { IdbBackend } from './core/store.js';
import { checkRelay } from './core/mailbox.js';
import {
  $, $$, esc, announce, toast, ask, openDialog, timeAgo, fullDate, copyText, platformInfo, PLATFORM_LABEL,
} from './ui/dom.js';
import { icon } from './ui/icons.js';
import { loadSettings, saveSettings, applySettings } from './ui/settings.js';
import { qrSvg, startScanner, scanImageFile } from './ui/qr.js';

// Adres van de webversie: in de Android-app (die op https://localhost draait)
// verwijzen uitnodigingslinks hierheen.
const SITE = 'https://iburgerogt013.github.io/chatkluis/';

const VIEWS = { gesprekken: 'Gesprekken', contacten: 'Contacten', apparaten: 'Apparaten en verbinding', instellingen: 'Instellingen', hulp: 'Hulp' };
const AV_COLORS = ['#2457a6', '#1f6f5c', '#8a3fa8', '#b0451f', '#2f6f8f', '#6b5a1e', '#a12a5e', '#3d6b24'];

const state = { view: null, chatId: null, rendered: new Map(), lastDay: null, netConnected: false };
let engine;

export function fillIcons(root = document) {
  for (const el of $$('[data-icon]', root)) if (!el.firstElementChild) el.innerHTML = icon(el.dataset.icon);
}

const native = () => !!window.Capacitor || !/^https?:$/.test(location.protocol);
const baseUrl = () => (native() ? SITE : `${location.origin}${location.pathname}`);

function hashCode(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function avatar(id, name, { group = false } = {}) {
  const initials = (name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return `<span class="avatar" aria-hidden="true" style="--av:${AV_COLORS[hashCode(id) % AV_COLORS.length]}">${group ? icon('group') : esc(initials)}</span>`;
}

function linkify(text) {
  return esc(text).replace(/(^|\s)(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
}

const timeFmt = (ts) => new Date(ts).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
function shortWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return timeFmt(ts);
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'gisteren';
  return d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' });
}
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return 'Vandaag';
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Gisteren';
  return d.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });
}

const nameOf = (id) => (id === engine.me ? 'Jij' : engine.people.get(id)?.name || 'Onbekend');

// ====================================================================
// Opstarten
// ====================================================================

async function boot() {
  applySettings();
  fillIcons();
  try {
    engine = await Engine.open(await IdbBackend.open());
  } catch (err) {
    document.body.innerHTML = `<div class="view-page"><h1>Chatkluis kan niet starten</h1><p>De browser staat lokale opslag niet toe (bijvoorbeeld in privé-modus). ${esc(err.message)}</p></div>`;
    return;
  }
  window.__ck = engine;
  const m = location.hash.match(/#c=([A-Za-z0-9_-]+)/);
  if (m) {
    sessionStorage.setItem('ck-invite', m[1]);
    history.replaceState(null, '', `${location.pathname}#/gesprekken`);
  }
  if (engine.hasAccount) startApp();
  else showSetup();
  if ('serviceWorker' in navigator && !window.Capacitor && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

function startApp() {
  $('#setup').hidden = true;
  $('#setup').innerHTML = '';
  $('#app').hidden = false;
  if (!startApp.wired) {
    wireStatic();
    wireEngine();
    window.addEventListener('hashchange', route);
    startApp.wired = true;
  }
  engine.start();
  if (!location.hash || location.hash === '#') history.replaceState(null, '', `${location.pathname}#/gesprekken`);
  route();
  updateNet();
  const pending = sessionStorage.getItem('ck-invite');
  if (pending) {
    sessionStorage.removeItem('ck-invite');
    handleInvite(pending);
  }
}

// ====================================================================
// Eerste start
// ====================================================================

function pendingInviter() {
  const code = sessionStorage.getItem('ck-invite');
  if (!code) return null;
  try {
    return Engine.parseInvite(code).profile;
  } catch {
    return null;
  }
}

function showSetup(step = 'welcome') {
  $('#app').hidden = true;
  const root = $('#setup');
  root.hidden = false;
  const inviter = pendingInviter();
  const pi = platformInfo();
  const logo = '<div class="setup-logo"><img src="icons/icon.svg" alt="" width="40" height="40"> Chatkluis</div>';

  if (step === 'welcome') {
    root.innerHTML = `<div class="setup-card">${logo}
      <h1>Welkom bij Chatkluis</h1>
      ${inviter ? `<div class="banner banner-info"><p><strong>${esc(inviter.name)}</strong> nodigt je uit om te chatten. Maak eerst je account aan; daarna staat ${esc(inviter.name)} direct in je contacten.</p></div>` : ''}
      <ul class="steps">
        <li><span><strong>Je gesprekken staan alleen op je eigen apparaten.</strong> Geen account bij een bedrijf, geen cloud.</span></li>
        <li><span>Berichten worden op jouw apparaat versleuteld en gaan via een <strong>doorgeefluik</strong> (bijvoorbeeld je eigen Synology). Dat bewaart ze alleen tot ze zijn opgehaald, en kan ze niet lezen.</span></li>
        <li><span>Gebruik je meerdere apparaten? Dan staan je gesprekken op allemaal.</span></li>
      </ul>
      <div class="dialog-actions">
        <button type="button" class="btn" id="sJoin">${icon('devices')} Ik gebruik Chatkluis al op een ander apparaat</button>
        <button type="button" class="btn btn-primary" id="sNew">Nieuw account maken</button>
      </div></div>`;
    root.querySelector('#sNew').onclick = () => showSetup('create');
    root.querySelector('#sJoin').onclick = () => showSetup('join');
  } else if (step === 'create') {
    const suggested = localStorage.getItem('ck-last-relay') || inviter?.devices?.[0]?.relay || '';
    root.innerHTML = `<div class="setup-card">${logo}
      <h1>Je account</h1>
      <form id="sForm">
        <label class="field"><span>Je naam</span><input type="text" name="name" required maxlength="60" autocomplete="name"><small>Zo zien anderen je.</small></label>
        <label class="field"><span>Naam van dit apparaat</span><input type="text" name="device" value="${esc(pi.name)}" maxlength="60"></label>
        <label class="field"><span>Adres van het doorgeefluik</span>
          <input type="url" name="relay" required inputmode="url" placeholder="https://jouwnaam.synology.me:8443" value="${esc(suggested)}" spellcheck="false" autocomplete="off">
          <small>${inviter && suggested === inviter.devices?.[0]?.relay ? `Dit is het doorgeefluik van ${esc(inviter.name)}. Dat mag je gewoon gebruiken.` : 'Het adres van je eigen doorgeefluik (bijvoorbeeld je Synology), of dat van iemand die je vertrouwt.'}</small></label>
        <p class="field-error" id="sErr" role="alert"></p>
        <div class="dialog-actions">
          <button type="button" class="btn" id="sBack">Terug</button>
          <button class="btn btn-primary" id="sGo">Account maken</button>
        </div>
      </form></div>`;
    const form = root.querySelector('#sForm');
    form.name.focus();
    root.querySelector('#sBack').onclick = () => showSetup('welcome');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const err = root.querySelector('#sErr');
      const btn = root.querySelector('#sGo');
      err.textContent = '';
      btn.disabled = true;
      btn.textContent = 'Bezig…';
      const relay = form.relay.value.trim().replace(/\/+$/, '');
      try {
        await checkRelay(relay);
        await engine.createAccount({ name: form.name.value, relay, deviceName: form.device.value.trim() || pi.name, platform: pi.platform });
        localStorage.setItem('ck-last-relay', relay);
        startApp();
        announce('Account gemaakt. Welkom!');
      } catch (ex) {
        err.textContent = ex.message;
        btn.disabled = false;
        btn.textContent = 'Account maken';
      }
    };
  } else if (step === 'join') {
    root.innerHTML = `<div class="setup-card">${logo}
      <h1>Koppelen aan je account</h1>
      <ol class="steps"><li><span>Open Chatkluis op je <strong>andere</strong> apparaat → <strong>Apparaten</strong> → <strong>Apparaat toevoegen</strong>.</span></li>
        <li><span>Scan de code die daar verschijnt, of plak hem hieronder.</span></li></ol>
      <div class="scanner"><video id="sVideo" aria-label="Camerabeeld"></video></div>
      <p class="scan-status" id="sStatus" role="status">Camera starten…</p>
      <p class="btn-row" style="justify-content:center"><label class="btn" tabindex="0" role="button" id="sImgLabel">${icon('image')} Foto kiezen<input type="file" accept="image/*" id="sImg" hidden></label></p>
      <form id="sPaste"><label class="field"><span>Of plak de koppelcode</span><textarea name="code" rows="3" class="code-text" required spellcheck="false" placeholder="CK1…"></textarea></label>
        <label class="field"><span>Naam van dit apparaat</span><input type="text" name="device" value="${esc(pi.name)}" maxlength="60"></label>
        <div class="dialog-actions"><button type="button" class="btn" id="sBack">Terug</button><button class="btn btn-primary">Koppelen</button></div></form></div>`;
    let stop = null;
    let done = false;
    const go = (code) => {
      if (done) return;
      done = true;
      stop?.();
      joinFlow(code, root.querySelector('#sPaste').device.value.trim() || pi.name);
    };
    startScanner(root.querySelector('#sVideo'), (t) => { if (/CK1/.test(t)) go(t); })
      .then((s) => { stop = s; root.querySelector('#sStatus').textContent = 'Richt de camera op de code.'; })
      .catch(() => { root.querySelector('.scanner').hidden = true; root.querySelector('#sStatus').textContent = 'Geen camera beschikbaar. Kies een foto of plak de code.'; });
    root.querySelector('#sImg').onchange = async (e) => {
      const t = e.target.files[0] && await scanImageFile(e.target.files[0]).catch(() => null);
      if (t) go(t);
      else root.querySelector('#sStatus').textContent = 'Geen code gevonden op deze foto.';
    };
    root.querySelector('#sImgLabel').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); root.querySelector('#sImg').click(); } };
    root.querySelector('#sPaste').onsubmit = (e) => { e.preventDefault(); go(e.target.code.value); };
    root.querySelector('#sBack').onclick = () => { stop?.(); showSetup('welcome'); };
  }
  fillIcons(root);
}

async function joinFlow(code, deviceName) {
  const root = $('#setup');
  const pi = platformInfo();
  root.innerHTML = '<div class="setup-card"><h1>Verbinden…</h1><p class="waiting"><span class="spinner"></span> Even geduld…</p></div>';
  let sas;
  try {
    ({ sas } = await engine.joinWithCode(code, { deviceName, platform: pi.platform }));
  } catch (err) {
    root.innerHTML = `<div class="setup-card"><h1>Dat lukte niet</h1><p>${esc(err.message)}</p><button class="btn btn-primary" id="sRetry">Opnieuw</button></div>`;
    root.querySelector('#sRetry').onclick = () => showSetup('join');
    return;
  }
  engine.start();
  const words = sas.map((x) => x.word).join(', ');
  root.innerHTML = `<div class="setup-card"><h1>Zie je op beide schermen dezelfde plaatjes?</h1>
    <ul class="sas" aria-label="Controleplaatjes: ${esc(words)}">${sas.map((x) => `<li><span class="e" aria-hidden="true">${x.emoji}</span><span class="w">${esc(x.word)}</span></li>`).join('')}</ul>
    <p>Bevestig op <strong>beide</strong> apparaten. Daarna komen je gesprekken en contacten naar dit apparaat.</p>
    <div class="dialog-actions"><button class="btn" id="sNo">Nee, anders</button><button class="btn btn-primary" id="sYes">${icon('check')} Ja, ze zijn hetzelfde</button></div></div>`;
  announce(`Controleer de plaatjes: ${words}`);
  root.querySelector('#sNo').onclick = async () => { await engine.wipe(); location.reload(); };
  root.querySelector('#sYes').onclick = async () => {
    root.querySelector('.dialog-actions').innerHTML = '<p class="waiting" role="status"><span class="spinner"></span> Wachten op je andere apparaat…</p>';
    engine.addEventListener('paired', () => { startApp(); toast('Gekoppeld! Je gesprekken staan nu ook op dit apparaat.'); }, { once: true });
    await engine.confirmJoin();
    engine.pull();
  };
}

// ====================================================================
// Navigatie
// ====================================================================

function route() {
  // Uitnodigingslink geopend terwijl de app al open stond.
  const inv = location.hash.match(/#c=([A-Za-z0-9_-]+)/);
  if (inv) {
    history.replaceState(null, '', `${location.pathname}#/gesprekken`);
    handleInvite(inv[1]);
  }
  const [, view = 'gesprekken', ...rest] = (location.hash || '#/gesprekken').split('/');
  const v = VIEWS[view] ? view : 'gesprekken';
  const changed = v !== state.view;
  state.view = v;
  for (const sec of $$('.view')) sec.hidden = sec.id !== `view-${v}`;
  for (const a of $$('.nav a')) {
    if (a.dataset.view === v) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('#app').dataset.view = v;
  if (v === 'gesprekken') {
    renderChatList();
    const id = rest.length ? decodeURIComponent(rest.join('/')) : null;
    if (id) openChat(id);
    else closeChat();
  } else {
    closeChat(false);
    renderView(v);
    if (changed) {
      const h = $(`#view-${v} .view-title`);
      h?.setAttribute('tabindex', '-1');
      h?.focus({ preventScroll: true });
    }
  }
  updateTitle();
}

function go(hash) {
  if (location.hash !== hash) history.pushState(null, '', hash);
  route();
}

function renderView(v) {
  if (v === 'contacten') renderContacts();
  if (v === 'apparaten') renderDevices();
  if (v === 'instellingen') renderSettings();
  if (v === 'hulp') renderHelp();
}

function updateTitle() {
  const n = engine.unreadTotal();
  const chat = state.chatId && engine.chats.get(state.chatId);
  document.title = `${n ? `(${n}) ` : ''}${chat ? `${engine.chatTitle(chat)} – ` : ''}Chatkluis`;
  const b = $('#navUnread');
  b.hidden = !n;
  b.textContent = n;
  b.setAttribute('aria-label', `${n} ongelezen`);
}

let queued = false;
function refresh() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    updateTitle();
    if (state.view === 'gesprekken') {
      renderChatList();
      if (state.chatId) renderChatHead();
    } else if (!document.activeElement?.closest?.('.view-page input, .view-page textarea')) {
      renderView(state.view);
    }
  });
}

// ====================================================================
// Verbinding (bovenin)
// ====================================================================

async function updateNet() {
  const pending = await engine.pendingCount();
  const b = $('#netBadge');
  let st = 'ok';
  let text = 'Verbonden';
  if (!state.netConnected) {
    st = 'warn';
    text = navigator.onLine === false ? 'Offline' : 'Niet verbonden';
  }
  if (pending) text += ` · ${pending} wacht`;
  b.dataset.state = st;
  $('#netText').textContent = text;
  $('#netIcon').innerHTML = icon(st === 'ok' ? 'wifi' : 'alert');
  b.setAttribute('aria-label', `${text}${pending ? ' om verstuurd te worden' : ''}. Open Apparaten en verbinding.`);
}

// ====================================================================
// Gesprekkenlijst
// ====================================================================

function renderChatList() {
  const list = $('#chatList');
  const chats = engine.chatList();
  const focusedId = document.activeElement?.closest?.('.chat-item')?.dataset.id;
  list.innerHTML = chats.map((c) => {
    const title = engine.chatTitle(c);
    const last = c.lastText ? `${c.lastFrom === engine.me ? 'Jij: ' : c.kind === 'group' && c.lastFrom ? `${nameOf(c.lastFrom)}: ` : ''}${c.lastText}` : (c.kind === 'group' ? 'Nieuwe groep' : 'Nog geen berichten');
    return `<li><a class="chat-item" href="#/gesprekken/${encodeURIComponent(c.id)}" data-id="${esc(c.id)}" ${c.id === state.chatId ? 'aria-current="true"' : ''}>
      ${avatar(c.id, title, { group: c.kind === 'group' })}
      <span class="ci-title">${esc(title)}</span>
      <span class="ci-time">${esc(shortWhen(c.lastAt))}</span>
      <span class="ci-last">${esc(last.slice(0, 120))}</span>
      ${c.unread ? `<span class="ci-unread" aria-label="${c.unread} ongelezen">${c.unread}</span>` : '<span></span>'}
    </a></li>`;
  }).join('');
  const empty = $('#chatsEmpty');
  empty.hidden = chats.length > 0;
  if (!chats.length) {
    empty.innerHTML = `<div class="art" aria-hidden="true">💬</div><h2>Nog geen gesprekken</h2>
      <p>Nodig iemand uit met een link. Zodra die persoon hem opent, kunnen jullie chatten.</p>
      <p class="btn-row" style="justify-content:center"><button type="button" class="btn btn-primary" data-act="invite">${icon('userPlus')} Iemand uitnodigen</button></p>`;
  }
  if (focusedId) $(`.chat-item[data-id="${CSS.escape(focusedId)}"]`)?.focus();
}

// ====================================================================
// Het gesprek
// ====================================================================

async function openChat(id) {
  if (!engine.chats.has(id)) {
    if (engine.people.has(id)) await engine._ensureChat(id);
    else return go('#/gesprekken');
  }
  const switching = state.chatId !== id;
  state.chatId = id;
  engine.openChat = id;
  $('#view-gesprekken').classList.add('has-chat');
  $('#app').classList.add('chat-open');
  $('#chatPaneEmpty').hidden = true;
  $('#chat').hidden = false;
  renderChatHead();
  if (switching) {
    await renderMessages();
    $('#msgInput').value = '';
    autosize();
    if (!$('#msgInput').disabled) $('#msgInput').focus({ preventScroll: true });
  }
  engine.markRead(id);
  for (const a of $$('.chat-item')) {
    if (a.dataset.id === id) a.setAttribute('aria-current', 'true');
    else a.removeAttribute('aria-current');
  }
  updateTitle();
}

function closeChat(focusList = true) {
  const prev = state.chatId;
  state.chatId = null;
  engine.openChat = null;
  $('#view-gesprekken').classList.remove('has-chat');
  $('#app').classList.remove('chat-open');
  $('#chatPaneEmpty').hidden = false;
  $('#chat').hidden = true;
  if (prev && focusList && state.view === 'gesprekken') $(`.chat-item[data-id="${CSS.escape(prev)}"]`)?.focus();
}

function renderChatHead() {
  const c = engine.chats.get(state.chatId);
  if (!c) return;
  const title = engine.chatTitle(c);
  $('#chatTitle').textContent = title;
  $('#chatAvatar').outerHTML = avatar(c.id, title, { group: c.kind === 'group' }).replace('class="avatar"', 'class="avatar" id="chatAvatar"');
  let sub = '';
  let canWrite = true;
  if (c.kind === 'group') {
    const g = engine.group(c.id.slice(2));
    const members = g?.members || [];
    canWrite = members.includes(engine.me);
    sub = canWrite ? `${members.length} leden: ${members.map(nameOf).join(', ')}` : 'Je bent geen lid meer van deze groep';
  } else {
    const p = engine.people.get(c.id);
    sub = p?.verified ? '✓ Geverifieerd' : 'Tik op ⓘ om de controleplaatjes te vergelijken';
  }
  $('#chatSub').textContent = sub;
  $('#msgInput').disabled = !canWrite;
  $('#sendBtn').disabled = !canWrite;
  $('#composerNote').hidden = canWrite;
  $('#composerNote').textContent = canWrite ? '' : 'Je bent geen lid meer van deze groep. Je kunt de berichten nog wel lezen.';
}

function statusHtml(m) {
  if (m.from !== engine.me) return '';
  const map = {
    pending: ['clock', 'Wordt verstuurd', 'st-pending'],
    sent: ['check', 'Verstuurd', 'st-sent'],
    delivered: ['checks', 'Ontvangen', 'st-delivered'],
  };
  const [ic, label, cls] = map[m.status] || map.pending;
  return `<span class="${cls}" title="${label}">${icon(ic)}<span class="sr-only">${label}</span></span>`;
}

function messageHtml(m, chat) {
  const me = m.from === engine.me;
  const who = !me && chat.kind === 'group' ? `<span class="who" aria-hidden="true">${esc(nameOf(m.from))}</span>` : '';
  return `${who}<div class="bubble"><span class="sr-only">${esc(me ? 'Jij' : nameOf(m.from))} om ${timeFmt(m.ts)}: </span>${linkify(m.text)}</div>
    <span class="meta"><time datetime="${new Date(m.ts).toISOString()}" title="${esc(fullDate(m.ts))}" aria-hidden="true">${timeFmt(m.ts)}</time>${statusHtml(m)}</span>`;
}

async function renderMessages() {
  const box = $('#messages');
  const chatId = state.chatId;
  const chat = engine.chats.get(chatId);
  state.rendering = chatId;
  const list = await engine.messages(chatId);
  if (state.chatId !== chatId) return;
  state.rendered = new Map();
  state.lastDay = null;
  // Eerst opbouwen zonder live-melding, zodat een schermlezer niet alles voorleest.
  box.setAttribute('aria-live', 'off');
  box.innerHTML = '';
  for (const m of list) appendMessage(m, chat);
  if (!list.length) {
    box.innerHTML = `<p class="day">${chat.kind === 'group' ? 'Nieuwe groep. Zeg hallo!' : 'Nog geen berichten. Zeg hallo!'}</p>`;
  }
  state.rendering = null;
  // Berichten die binnenkwamen terwijl we aan het opbouwen waren, alsnog tonen.
  for (const m of await engine.messages(chatId)) {
    if (state.chatId === chatId && !state.rendered.has(m.id)) await onMessageChange(chatId, m.id);
  }
  box.scrollTop = box.scrollHeight;
  setTimeout(() => box.setAttribute('aria-live', 'polite'), 300);
}

function appendMessage(m, chat) {
  const box = $('#messages');
  const day = new Date(m.ts).toDateString();
  if (day !== state.lastDay) {
    state.lastDay = day;
    const d = document.createElement('p');
    d.className = 'day';
    d.textContent = dayLabel(m.ts);
    box.append(d);
  }
  const el = document.createElement('div');
  el.className = `msg${m.from === engine.me ? ' me' : ''}`;
  el.dataset.id = m.id;
  el.innerHTML = messageHtml(m, chat);
  box.append(el);
  state.rendered.set(m.id, el);
}

async function onMessageChange(chatId, id) {
  if (chatId !== state.chatId || state.rendering === chatId) return;
  const chat = engine.chats.get(chatId);
  const m = id && await engine.backend.get('messages', id);
  if (!m) return;
  const el = state.rendered.get(m.id);
  if (el) {
    el.querySelector('.meta').innerHTML = `<time datetime="${new Date(m.ts).toISOString()}" aria-hidden="true">${timeFmt(m.ts)}</time>${statusHtml(m)}`;
    return;
  }
  const box = $('#messages');
  if (box.querySelector('.day') && !state.rendered.size) box.innerHTML = '';
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  appendMessage(m, chat);
  if (atBottom || m.from === engine.me) box.scrollTop = box.scrollHeight;
  if (!document.hidden) engine.markRead(chatId);
}

function autosize() {
  const ta = $('#msgInput');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight + 2, window.innerHeight * 0.4)}px`;
}

async function send() {
  const ta = $('#msgInput');
  const text = ta.value.trim();
  if (!text || !state.chatId) return;
  if (text.length > MAX_TEXT) {
    toast(`Een bericht mag maximaal ${MAX_TEXT} tekens zijn.`);
    return;
  }
  ta.value = '';
  autosize();
  try {
    await engine.sendMessage(state.chatId, text);
  } catch (err) {
    ta.value = text;
    toast(err.message);
  }
  ta.focus();
}

// ====================================================================
// Dialogen
// ====================================================================

function dialog(html, { onClose } = {}) {
  const dlg = $('#dlg');
  if (dlg.open) dlg.close();
  dlg.innerHTML = `<div class="dialog-body"><button type="button" class="btn btn-quiet dialog-close" data-close aria-label="Sluiten">${icon('x')}</button>${html}</div>`;
  fillIcons(dlg);
  dlg.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  if (onClose) dlg.addEventListener('close', onClose, { once: true });
  openDialog(dlg);
  const h = dlg.querySelector('h2');
  if (h) {
    h.setAttribute('tabindex', '-1');
    h.focus();
  }
  return dlg;
}

function newChatDialog() {
  const contacts = engine.contacts();
  const dlg = dialog(`<h2>Nieuw gesprek</h2>
    <div class="choice-grid">
      <button type="button" class="choice" data-act="invite"><span class="ci">${icon('userPlus')}</span><strong>Iemand uitnodigen</strong><span>Stuur een link via WhatsApp, sms of mail.</span></button>
      <button type="button" class="choice" data-act="new-group"><span class="ci">${icon('group')}</span><strong>Nieuwe groep</strong><span>Chat met meerdere contacten tegelijk.</span></button>
    </div>
    ${contacts.length ? `<h3>Of kies een contact</h3><ul class="pick-list">${contacts.map((p) => `<li><button type="button" class="btn btn-quiet btn-block" style="justify-content:flex-start" data-open="${esc(p.id)}">${avatar(p.id, p.name)} ${esc(p.name)}</button></li>`).join('')}</ul>` : ''}
    <p><button type="button" class="btn btn-small btn-quiet" data-act="open-invite">${icon('link')} Ik heb een uitnodigingslink gekregen</button></p>`);
  dlg.querySelectorAll('[data-open]').forEach((b) => {
    b.onclick = () => {
      dlg.close();
      go(`#/gesprekken/${encodeURIComponent(b.dataset.open)}`);
    };
  });
}

async function inviteDialog() {
  const { link } = await engine.createInvite(baseUrl());
  const dlg = dialog(`<h2>Iemand uitnodigen</h2>
    <p>Stuur deze link naar de persoon met wie je wilt chatten, bijvoorbeeld via WhatsApp, sms of mail. Zodra hij of zij de link opent in Chatkluis, staan jullie bij elkaars contacten.</p>
    <div class="link-box" id="iLink">${esc(link)}</div>
    <p class="btn-row" style="margin-top:.8rem">
      ${navigator.share ? `<button type="button" class="btn btn-primary" id="iShare">${icon('share')} Delen</button>` : ''}
      <button type="button" class="btn ${navigator.share ? '' : 'btn-primary'}" id="iCopy">${icon('copy')} Link kopiëren</button>
      <button type="button" class="btn" id="iQr" aria-expanded="false">${icon('qr')} QR-code tonen</button></p>
    <div id="iQrBox" hidden><div class="qr-box" style="margin:0 auto">${qrSvg(link, { label: 'QR-code met de uitnodiging' })}</div></div>
    <p class="hint">De link werkt voor <strong>één persoon</strong> en is 14 dagen geldig. Wil je zeker weten dat niemand meeleest? Vergelijk daarna samen de controleplaatjes (ⓘ in het gesprek).</p>`);
  dlg.querySelector('#iShare')?.addEventListener('click', () => navigator.share({ title: 'Chat met mij in Chatkluis', text: `${engine.account.name} nodigt je uit om te chatten in Chatkluis:`, url: link }).catch(() => {}));
  dlg.querySelector('#iCopy').onclick = async () => { if (await copyText(link)) toast('Link gekopieerd.'); };
  dlg.querySelector('#iQr').onclick = (e) => {
    const box = dlg.querySelector('#iQrBox');
    box.hidden = !box.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!box.hidden));
  };
}

async function openInviteDialog() {
  const text = await ask({ title: 'Uitnodiging openen', text: 'Plak de uitnodigingslink die je hebt gekregen.', ok: 'Openen', input: { label: 'Uitnodigingslink', autocomplete: 'off' } });
  if (text) handleInvite(text);
}

async function handleInvite(code) {
  let profile;
  try {
    ({ profile } = Engine.parseInvite(code));
  } catch (err) {
    toast(err.message);
    return;
  }
  if (profile.id === engine.me) {
    toast('Dit is je eigen uitnodiging. Stuur hem naar iemand anders.');
    return;
  }
  if (engine.people.get(profile.id)?.isContact) {
    go(`#/gesprekken/${encodeURIComponent(profile.id)}`);
    return;
  }
  const ok = await ask({ title: `Chatten met ${profile.name}?`, text: `<strong>${esc(profile.name)}</strong> heeft je uitgenodigd. Als je accepteert, staan jullie bij elkaars contacten.`, ok: 'Accepteren' });
  if (!ok) return;
  try {
    const person = await engine.acceptInvite(code);
    toast(`${person.name} staat nu in je contacten.`);
    go(`#/gesprekken/${encodeURIComponent(person.id)}`);
  } catch (err) {
    toast(err.message);
  }
}

function groupDialog(gid = null) {
  const g = gid && engine.group(gid);
  const contacts = engine.contacts().filter((p) => !g || !g.members.includes(p.id));
  if (!contacts.length) {
    toast(g ? 'Al je contacten zitten al in deze groep.' : 'Nodig eerst iemand uit; daarna kun je een groep maken.');
    return;
  }
  const dlg = dialog(`<h2>${g ? 'Leden toevoegen' : 'Nieuwe groep'}</h2>
    <form id="gForm">
      ${g ? '' : '<label class="field"><span>Naam van de groep</span><input type="text" name="name" required maxlength="60" placeholder="Bijvoorbeeld: Familie"></label>'}
      <fieldset><legend>Kies contacten</legend><ul class="pick-list">${contacts.map((p) => `<li><label><input type="checkbox" name="m" value="${esc(p.id)}"> ${avatar(p.id, p.name)} ${esc(p.name)}</label></li>`).join('')}</ul></fieldset>
      <p class="field-error" id="gErr" role="alert"></p>
      <div class="dialog-actions"><button type="button" class="btn" data-close>Annuleren</button><button class="btn btn-primary">${g ? 'Toevoegen' : 'Groep maken'}</button></div>
    </form>`);
  fillIcons(dlg);
  dlg.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  dlg.querySelector('#gForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button.btn-primary');
    if (btn.disabled) return;
    const ids = [...e.target.querySelectorAll('input[name="m"]:checked')].map((i) => i.value);
    if (!ids.length) {
      dlg.querySelector('#gErr').textContent = 'Kies minstens één contact.';
      return;
    }
    btn.disabled = true;
    if (g) {
      await engine.addToGroup(gid, ids);
      dlg.close();
      toast('Leden toegevoegd.');
    } else {
      const ng = await engine.createGroup(e.target.name.value, ids);
      dlg.close();
      go(`#/gesprekken/${encodeURIComponent(groupChatId(ng.id))}`);
      toast(`Groep “${ng.name}” gemaakt.`);
    }
  };
}

async function chatInfoDialog() {
  const c = engine.chats.get(state.chatId);
  if (!c) return;
  if (c.kind === 'group') {
    const gid = c.id.slice(2);
    const g = engine.group(gid);
    const member = g?.members.includes(engine.me);
    const dlg = dialog(`<h2>${esc(g?.name || 'Groep')}</h2>
      ${member ? `<form id="rForm" class="btn-row" style="align-items:flex-end"><label class="field" style="flex:1;margin:0"><span>Naam</span><input type="text" name="name" value="${esc(g.name)}" maxlength="60" required></label><button class="btn">Opslaan</button></form>` : '<p class="muted">Je bent geen lid meer van deze groep.</p>'}
      <h3 style="margin-top:1rem">Leden (${g?.members.length || 0})</h3>
      <div>${(g?.members || []).map((id) => `<div class="person-row">${avatar(id, nameOf(id))}<div class="grow"><div class="name">${esc(nameOf(id))}${id === engine.me ? ' <span class="badge">jij</span>' : ''}</div></div></div>`).join('')}</div>
      ${member ? `<div class="dialog-actions"><button type="button" class="btn btn-danger" id="gLeave">Groep verlaten</button><button type="button" class="btn btn-primary" id="gAdd">${icon('userPlus')} Leden toevoegen</button></div>` : ''}`);
    dlg.querySelector('#rForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await engine.renameGroup(gid, e.target.name.value);
      toast('Naam opgeslagen.');
    });
    dlg.querySelector('#gAdd')?.addEventListener('click', () => groupDialog(gid));
    dlg.querySelector('#gLeave')?.addEventListener('click', async () => {
      if (!await ask({ title: 'Groep verlaten?', text: 'Je krijgt geen nieuwe berichten meer uit deze groep. De berichten die je al hebt blijven staan.', ok: 'Verlaten', danger: true })) return;
      await engine.leaveGroup(gid);
      toast('Je hebt de groep verlaten.');
    });
    return;
  }
  const p = engine.people.get(c.id);
  if (!p) return;
  const safety = await engine.safetyWith(p.id);
  const words = safety.map((x) => x.word).join(', ');
  const dlg = dialog(`<h2>${esc(p.name)}</h2>
    <p class="muted">${p.devices.length === 1 ? 'Gebruikt Chatkluis op 1 apparaat.' : `Gebruikt Chatkluis op ${p.devices.length} apparaten.`} ${p.verified ? '<span class="badge ok">✓ Geverifieerd</span>' : ''}</p>
    <h3>Controleplaatjes</h3>
    <ul class="sas" style="grid-template-columns:repeat(3,minmax(0,1fr))" aria-label="Controleplaatjes: ${esc(words)}">${safety.map((x) => `<li><span class="e" aria-hidden="true">${x.emoji}</span><span class="w">${esc(x.word)}</span></li>`).join('')}</ul>
    <p>Vergelijk deze plaatjes met ${esc(p.name)}, bijvoorbeeld als jullie elkaar zien of bellen. Ziet ${esc(p.name)} dezelfde plaatjes bij jouw naam? Dan weet je zeker dat niemand meeleest.</p>
    <div class="dialog-actions">
      <button type="button" class="btn" id="cHide">Gesprek verbergen</button>
      <button type="button" class="btn btn-primary" id="cVerify">${p.verified ? 'Verificatie intrekken' : `${icon('check')} Ze zijn gelijk: geverifieerd`}</button>
    </div>`);
  dlg.querySelector('#cVerify').onclick = async () => {
    await engine.setVerified(p.id, !p.verified);
    dlg.close();
    toast(p.verified ? `${p.name} is geverifieerd.` : 'Verificatie ingetrokken.');
  };
  dlg.querySelector('#cHide').onclick = async () => {
    await engine.hideChat(c.id);
    dlg.close();
    go('#/gesprekken');
    toast('Gesprek verborgen. Het komt terug bij een nieuw bericht.');
  };
}

function pairDialog() {
  let session;
  const dlg = dialog('<h2>Apparaat toevoegen</h2><p class="waiting"><span class="spinner"></span> Code maken…</p>', {
    onClose: () => { if (session && !session.done) session.cancel(); },
  });
  engine.startPairing().then((s) => {
    session = s;
    const body = dlg.querySelector('.dialog-body');
    body.innerHTML = `<button type="button" class="btn btn-quiet dialog-close" data-close aria-label="Sluiten">${icon('x')}</button>
      <h2 tabindex="-1">Scan deze code met je nieuwe apparaat</h2>
      <div class="qr-wrap"><div class="qr-box">${qrSvg(s.code, { label: 'Koppelcode' })}</div>
        <div><ol class="steps"><li><span>Open Chatkluis op het nieuwe apparaat.</span></li>
          <li><span>Kies <strong>Ik gebruik Chatkluis al op een ander apparaat</strong>.</span></li>
          <li><span>Scan deze code (of plak de tekstcode).</span></li></ol>
          <p class="waiting" role="status"><span class="spinner"></span> Wachten op het nieuwe apparaat…</p></div></div>
      <details class="card"><summary>Tekstcode</summary><textarea class="code-text" readonly rows="3">${esc(s.code)}</textarea>
        <p><button type="button" class="btn btn-small" id="pCopy">${icon('copy')} Kopiëren</button></p></details>`;
    body.querySelector('[data-close]').onclick = () => dlg.close();
    body.querySelector('#pCopy').onclick = async () => { if (await copyText(s.code)) toast('Code gekopieerd.'); };
    s.addEventListener('request', (e) => {
      const { device, sas } = e.detail;
      const words = sas.map((x) => x.word).join(', ');
      body.innerHTML = `<h2 tabindex="-1">Zie je op beide schermen dezelfde plaatjes?</h2>
        <p>Nieuw apparaat: <strong>${esc(device.name || 'Onbekend')}</strong></p>
        <ul class="sas" aria-label="Controleplaatjes: ${esc(words)}">${sas.map((x) => `<li><span class="e" aria-hidden="true">${x.emoji}</span><span class="w">${esc(x.word)}</span></li>`).join('')}</ul>
        <p class="hint">Als je bevestigt, krijgt dit apparaat al je gesprekken en contacten. Doe dit alleen met je eigen apparaat.</p>
        <div class="dialog-actions"><button type="button" class="btn" id="pNo">Nee, anders</button><button type="button" class="btn btn-primary" id="pYes">${icon('check')} Ja, ze zijn hetzelfde</button></div>`;
      body.querySelector('h2').focus();
      announce(`Controleer de plaatjes: ${words}`);
      body.querySelector('#pNo').onclick = () => { s.reject(); s.done = true; dlg.close(); toast('Koppelen afgebroken.'); };
      body.querySelector('#pYes').onclick = async () => {
        body.querySelector('.dialog-actions').innerHTML = '<p class="waiting" role="status"><span class="spinner"></span> Gegevens versleuteld versturen…</p>';
        try {
          await s.approve();
          s.done = true;
          body.innerHTML = `<div class="big-status"><div class="bs-icon pop">${icon('check')}</div><h2 tabindex="-1">Klaar!</h2>
            <p>Bevestig nu ook op <strong>${esc(device.name || 'het nieuwe apparaat')}</strong>. Daarna staan je gesprekken daar ook.</p></div>
            <div class="dialog-actions"><button type="button" class="btn btn-primary" data-close>Sluiten</button></div>`;
          body.querySelector('[data-close]').onclick = () => dlg.close();
          body.querySelector('h2').focus();
        } catch (err) {
          body.innerHTML = `<h2 tabindex="-1">Dat lukte niet</h2><p>${esc(err.message)}</p>`;
        }
      };
    });
  }).catch((err) => {
    dlg.querySelector('.dialog-body').innerHTML = `<h2>Dat lukte niet</h2><p>${esc(err.message)}</p>`;
  });
}

// ====================================================================
// Pagina's
// ====================================================================

function renderContacts() {
  const contacts = engine.contacts();
  $('#contactsContent').innerHTML = `
    <p class="btn-row"><button type="button" class="btn btn-primary" data-act="invite">${icon('userPlus')} Iemand uitnodigen</button>
      <button type="button" class="btn" data-act="open-invite">${icon('link')} Uitnodiging openen</button>
      <button type="button" class="btn" data-act="new-group">${icon('group')} Nieuwe groep</button></p>
    ${contacts.length ? `<div class="card">${contacts.map((p) => `<div class="person-row">${avatar(p.id, p.name)}
      <div class="grow"><div class="name">${esc(p.name)} ${p.verified ? '<span class="badge ok">✓ Geverifieerd</span>' : ''}</div>
      <div class="muted" style="font-size:.88rem">${p.devices.length} ${p.devices.length === 1 ? 'apparaat' : 'apparaten'} · sinds ${esc(timeAgo(p.addedAt))}</div></div>
      <a class="btn btn-small" href="#/gesprekken/${encodeURIComponent(p.id)}">${icon('chat')} Bericht</a></div>`).join('')}</div>`
    : '<div class="empty"><div class="art" aria-hidden="true">👋</div><h2>Nog geen contacten</h2><p>Nodig iemand uit met een link.</p></div>'}`;
}

async function renderDevices() {
  const a = engine.account;
  const pending = await engine.pendingCount();
  $('#devicesContent').innerHTML = `
    <section class="card" aria-labelledby="d-net">
      <h2 id="d-net">Doorgeefluik</h2>
      <p><strong>${esc(engine.device.relay)}</strong><br>
        <span class="status-pill ${state.netConnected ? 'online' : 'gone'}">${state.netConnected ? 'Verbonden' : 'Niet verbonden'}</span>
        ${pending ? `<span class="badge">${pending} ${pending === 1 ? 'bericht wacht' : 'berichten wachten'} op verzending</span>` : ''}</p>
      <p class="hint">Je berichten gaan versleuteld via dit doorgeefluik. Het bewaart ze alleen tot ze zijn opgehaald (maximaal 30 dagen) en kan ze niet lezen. Wijzigen kan bij Instellingen.</p>
    </section>
    <h2 class="section-title">Jouw apparaten (${a.devices.length})</h2>
    <p class="hint">Je gesprekken staan op al deze apparaten. Raak je er één kwijt, dan staan ze nog op de andere.</p>
    <ul class="device-list">${a.devices.map((d) => {
      const self = d.id === engine.device.id;
      return `<li class="device"><span class="device-icon">${icon(['android', 'ios'].includes(d.platform) ? 'phone' : 'laptop')}</span>
        <span class="device-name">${esc(d.name)} ${self ? '<span class="status-pill self">Dit apparaat</span>' : ''}</span>
        <span class="device-sub">${esc(PLATFORM_LABEL[d.platform] || d.platform || '')}</span>
        <span class="device-actions"><button type="button" class="btn btn-small" data-act="rename-device" data-id="${esc(d.id)}">${icon('pencil')} Naam wijzigen</button>
        ${self ? '' : `<button type="button" class="btn btn-small" data-act="remove-device" data-id="${esc(d.id)}">${icon('x')} Kwijt of weg? Verwijderen</button>`}</span></li>`;
    }).join('')}</ul>
    <p class="btn-row" style="margin-top:1rem"><button type="button" class="btn btn-primary" data-act="pair">${icon('qr')} Apparaat toevoegen</button></p>`;
}

function renderSettings() {
  const s = loadSettings();
  const radio = (name, value, label) => `<label class="radio-card"><input type="radio" name="${name}" value="${value}" ${s[name] === value ? 'checked' : ''}>${label}</label>`;
  const sw = (id, label, hint, checked) => `<label class="switch"><span class="switch-text"><span>${label}</span>${hint ? `<small>${hint}</small>` : ''}</span><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}></label>`;
  $('#settingsContent').innerHTML = `
    <section class="card" aria-labelledby="set-me">
      <h2 id="set-me">Jij</h2>
      <form id="meForm"><label class="field"><span>Je naam</span><input type="text" name="name" value="${esc(engine.account.name)}" maxlength="60" required><small>Je contacten zien deze naam.</small></label>
        <button class="btn btn-small">Opslaan</button></form>
    </section>
    <section class="card" aria-labelledby="set-relay">
      <h2 id="set-relay">Doorgeefluik van dit apparaat</h2>
      <form id="relayForm"><label class="field"><span>Adres</span><input type="url" name="relay" value="${esc(engine.device.relay)}" inputmode="url" spellcheck="false" required>
        <small>Na wijzigen krijgen al je contacten automatisch het nieuwe adres.</small></label>
        <button class="btn btn-small">Opslaan</button></form>
    </section>
    <section class="card" aria-labelledby="set-notify">
      <h2 id="set-notify">Meldingen</h2>
      ${'Notification' in window && !window.Capacitor
    ? sw('setNotify', 'Melding bij een nieuw bericht', 'Alleen als Chatkluis open staat op de achtergrond (bijvoorbeeld in een ander tabblad).', s.notify && Notification.permission === 'granted')
    : '<p class="hint">Chatkluis haalt nieuwe berichten op zolang de app open is. Open de app om je berichten te zien.</p>'}
    </section>
    <section class="card" aria-labelledby="set-view">
      <h2 id="set-view">Weergave en toegankelijkheid</h2>
      <fieldset><legend>Kleuren</legend><div class="radio-row">
        ${radio('theme', 'system', 'Zoals het apparaat')}${radio('theme', 'light', 'Licht')}${radio('theme', 'dark', 'Donker')}${radio('theme', 'contrast', 'Hoog contrast')}
      </div></fieldset>
      <label class="field"><span>Tekstgrootte: <output id="fontOut">${s.fontScale}%</output></span>
        <input type="range" id="fontScale" min="80" max="200" step="10" value="${s.fontScale}"></label>
      ${sw('setWide', 'Ruime regelafstand', '', s.spacing === 'wide')}
      ${sw('setReadable', 'Extra leesbare letters', 'Duidelijker lettertype met meer ruimte. Prettig bij dyslexie.', s.readable)}
      ${sw('setMotion', 'Minder beweging', '', s.motion === 'reduce')}
      ${sw('setBig', 'Grotere knoppen', '', s.bigTargets)}
    </section>
    <section class="card" aria-labelledby="set-danger">
      <h2 id="set-danger">Dit apparaat wissen</h2>
      <p>Wist alle gesprekken en sleutels van <strong>dit</strong> apparaat. Je andere apparaten houden alles. Verwijder het daarna ook bij Apparaten op een ander apparaat.</p>
      <button type="button" class="btn btn-danger" data-act="wipe">Dit apparaat wissen</button>
    </section>
    <p class="nav-mobile-help"><a href="#/hulp">${icon('help')} Hulp en uitleg</a></p>`;
  $('#meForm').onsubmit = async (e) => {
    e.preventDefault();
    await engine.renameMe(e.target.name.value);
    toast('Naam opgeslagen.');
  };
  $('#relayForm').onsubmit = async (e) => {
    e.preventDefault();
    const url = e.target.relay.value.trim().replace(/\/+$/, '');
    if (url === engine.device.relay) return;
    try {
      await checkRelay(url);
      await engine.changeRelay(url);
      localStorage.setItem('ck-last-relay', url);
      toast('Doorgeefluik gewijzigd. Je contacten krijgen het nieuwe adres.');
    } catch (err) {
      toast(err.message);
    }
  };
}

function renderHelp() {
  $('#helpContent').innerHTML = `
    <section class="card"><h2>Hoe werkt Chatkluis?</h2>
      <ol class="steps">
        <li><span>Je gesprekken staan <strong>alleen op je eigen apparaten</strong>.</span></li>
        <li><span>Als je een bericht stuurt, versleutelt jouw apparaat het voor elke ontvanger apart. Daarna gaat het naar het <strong>doorgeefluik</strong> van de ontvanger.</span></li>
        <li><span>Het doorgeefluik bewaart het versleutelde bericht tot het apparaat van de ontvanger het ophaalt, en wist het dan. Het kan de inhoud niet lezen.</span></li>
      </ol>
      <p><strong>Vinkjes:</strong> ${icon('clock')} wordt verstuurd · ${icon('check')} staat klaar bij de ontvanger · ${icon('checks')} ontvangen (bij een groep: door iedereen).</p>
    </section>
    <section class="card"><h2>Iemand toevoegen</h2>
      <p>Ga naar <a href="#/contacten">Contacten</a> → <strong>Iemand uitnodigen</strong> en stuur de link. Zodra de ander de link opent, kunnen jullie chatten. Wil je 100% zeker zijn dat niemand meeleest? Vergelijk de controleplaatjes (ⓘ in het gesprek), bijvoorbeeld als jullie elkaar zien of bellen.</p>
    </section>
    <section class="card"><h2>Je eigen doorgeefluik (bijv. Synology)</h2>
      <p>Chatkluis gebruikt dezelfde server als Notitiekluis, maar heeft de nieuwste versie nodig (met "brievenbussen"). Vervang <code>server.js</code> op je Synology door de versie uit de Chatkluis-repository en start de container opnieuw. Notitiekluis blijft gewoon werken.</p>
      <p>Geef de container een map <code>data</code> om berichten tijdelijk in te bewaren (zie README). Gebruik HTTPS.</p>
    </section>
    <section class="card"><h2>Goed om te weten</h2>
      <ul>
        <li>Berichten komen binnen zolang de app open is. Open de app en alles wat voor je klaarstaat komt direct binnen.</li>
        <li>Niet opgehaalde berichten worden na 30 dagen van het doorgeefluik gewist.</li>
        <li>Een apparaat kwijt? Verwijder het bij <a href="#/apparaten">Apparaten</a>. Het krijgt dan geen nieuwe berichten meer. Wat er al op stond kun je niet op afstand wissen, dus gebruik een schermvergrendeling.</li>
      </ul>
    </section>
    <section class="card"><h2>Sneltoetsen</h2>
      <table class="keys-table"><tbody>
        <tr><th scope="row"><kbd>Alt</kbd> + <kbd>N</kbd></th><td>Nieuw gesprek</td></tr>
        <tr><th scope="row"><kbd>Enter</kbd></th><td>Bericht versturen (<kbd>Shift</kbd> + <kbd>Enter</kbd> voor een nieuwe regel)</td></tr>
        <tr><th scope="row"><kbd>Esc</kbd></th><td>Terug naar de gesprekken</td></tr>
        <tr><th scope="row"><kbd>Alt</kbd> + <kbd>1</kbd> … <kbd>5</kbd></th><td>Naar Gesprekken, Contacten, Apparaten, Instellingen, Hulp</td></tr>
      </tbody></table></section>`;
}

// ====================================================================
// Gebeurtenissen
// ====================================================================

function wireEngine() {
  engine.addEventListener('change', (e) => {
    const { what, chat, id } = e.detail;
    if (what === 'messages') onMessageChange(chat, id);
    refresh();
    updateNet();
  });
  engine.addEventListener('status', (e) => {
    state.netConnected = e.detail.connected;
    updateNet();
    if (state.view === 'apparaten') renderDevices();
  });
  engine.addEventListener('incoming', (e) => {
    const { message, chat } = e.detail;
    const title = engine.chatTitle(chat);
    const who = chat.kind === 'group' ? `${nameOf(message.from)}: ` : '';
    if (document.hidden && loadSettings().notify && 'Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body: `${who}${message.text}`.slice(0, 140), tag: chat.id, icon: 'icons/icon-192.png' });
        n.onclick = () => { window.focus(); go(`#/gesprekken/${encodeURIComponent(chat.id)}`); };
      } catch { /* niet ondersteund */ }
    } else if (state.chatId !== chat.id) {
      toast(`${title}: ${who}${message.text}`.slice(0, 120), { action: 'Openen', onAction: () => go(`#/gesprekken/${encodeURIComponent(chat.id)}`) });
    }
  });
  engine.addEventListener('contact-added', (e) => toast(`${e.detail.person.name} heeft je uitnodiging geaccepteerd.`));
  engine.addEventListener('error', (e) => console.warn('Chatkluis:', e.detail.message));
  window.addEventListener('online', () => { engine.flushOutbox(); engine.pull(); updateNet(); });
  window.addEventListener('offline', updateNet);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      engine.pull();
      engine.flushOutbox();
      if (state.chatId) engine.markRead(state.chatId);
    }
  });
}

function wireStatic() {
  $('#newChat').onclick = newChatDialog;
  $('#fab').onclick = newChatDialog;
  $('#chatBack').onclick = () => go('#/gesprekken');
  $('#chatInfo').onclick = chatInfoDialog;
  $('#composer').onsubmit = (e) => {
    e.preventDefault();
    send();
  };
  const ta = $('#msgInput');
  ta.addEventListener('input', autosize);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    const id = b.dataset.id;
    if ($('#dlg').open && ['invite', 'new-group', 'open-invite'].includes(act)) $('#dlg').close();
    switch (act) {
      case 'invite': return inviteDialog();
      case 'new-group': return groupDialog();
      case 'open-invite': return openInviteDialog();
      case 'pair': return pairDialog();
      case 'rename-device': {
        const d = engine.account.devices.find((x) => x.id === id);
        const name = await ask({ title: 'Naam wijzigen', ok: 'Opslaan', input: { label: 'Naam van het apparaat', value: d?.name } });
        if (name?.trim()) await engine.renameDevice(id, name);
        return renderDevices();
      }
      case 'remove-device': {
        const d = engine.account.devices.find((x) => x.id === id);
        const ok = await ask({ title: `“${d.name}” verwijderen?`, text: 'Doe dit als het apparaat kwijt, gestolen of weggegeven is. Het krijgt daarna geen nieuwe berichten meer. Wat er al op staat kun je niet op afstand wissen.', ok: 'Verwijderen', danger: true });
        if (ok) {
          await engine.removeDevice(id);
          toast(`${d.name} is verwijderd.`);
          renderDevices();
        }
        return;
      }
      case 'wipe': {
        const word = await ask({ title: 'Dit apparaat wissen?', text: 'Alle gesprekken en sleutels op dit apparaat worden gewist. Typ <strong>WISSEN</strong> om te bevestigen.', ok: 'Wissen', danger: true, input: { label: 'Typ WISSEN', autocomplete: 'off' } });
        if (word?.trim().toUpperCase() !== 'WISSEN') return;
        await engine.wipe();
        localStorage.removeItem('chatkluis-settings');
        location.replace(location.pathname);
        return;
      }
      default:
    }
  });

  // Instellingen
  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (!t.closest('#settingsContent')) return;
    if (t.id === 'setNotify') {
      if (t.checked) {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          t.checked = false;
          toast('Meldingen zijn niet toegestaan in deze browser.');
        }
      }
      saveSettings({ notify: t.checked });
      return;
    }
    const map = {
      setWide: () => ({ spacing: t.checked ? 'wide' : 'normal' }),
      setReadable: () => ({ readable: t.checked }),
      setMotion: () => ({ motion: t.checked ? 'reduce' : 'system' }),
      setBig: () => ({ bigTargets: t.checked }),
    };
    if (t.name === 'theme') saveSettings({ theme: t.value });
    else if (map[t.id]) saveSettings(map[t.id]());
    announce('Instelling opgeslagen');
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'fontScale') {
      const v = Number(e.target.value);
      saveSettings({ fontScale: v });
      $('#fontOut').textContent = `${v}%`;
    }
  });

  // Sneltoetsen
  document.addEventListener('keydown', (e) => {
    if ($$('dialog[open]').length) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.code === 'KeyN') { e.preventDefault(); newChatDialog(); return; }
      const n = Number(e.code.replace('Digit', ''));
      if (n >= 1 && n <= 5) { e.preventDefault(); go(`#/${Object.keys(VIEWS)[n - 1]}`); return; }
    }
    if (e.key === 'Escape' && state.chatId) {
      e.preventDefault();
      go('#/gesprekken');
    }
  });
}

boot();
