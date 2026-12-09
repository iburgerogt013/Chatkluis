// Chatkluis – de motor: account, contacten, gesprekken, groepen en bezorging.
//
// Principes
//  * Alle gesprekken staan alleen op je eigen apparaten (IndexedDB).
//  * Elk apparaat heeft een brievenbus op een doorgeefluik. Een bericht wordt op
//    het apparaat van de afzender versleuteld voor de ontvanger (sealTo) en
//    ondertekend met de sleutel van de afzender. Het doorgeefluik bewaart alleen
//    die versleutelde envelop tot hij is opgehaald.
//  * Een bericht gaat naar ALLE apparaten van alle deelnemers, ook naar je eigen
//    andere apparaten. Zo blijven al je apparaten vanzelf bij.
//
// Gebeurtenissen (versleuteld, ondertekend):
//   msg      – chatbericht                       rcpt    – ontvangstbevestiging
//   intro    – "ik heb je uitnodiging aangenomen" profile – profiel/apparaten gewijzigd
//   group    – groep aangemaakt/gewijzigd         read    – (eigen) gesprek gelezen
//   contact  – (eigen) contact toegevoegd          invite  – (eigen) uitnodiging gemaakt

import { createClock, formatHlc } from './hlc.js';
import {
  generateAccountKeys, importSignKey, importEncKey, accountIdOf, sealTo, openSealed,
  sign, verify, randomId, randomBytes, b64url, fromB64url, utf8, fromUtf8, sha256, concatBytes,
  deriveKey, encryptJson, decryptJson, sasFromBytes, safetyEmojis,
} from './crypto.js';
import { MailboxClient, postTo, boxOf } from './mailbox.js';

export const MAX_TEXT = 4000;
const INVITE_DAYS = 14;
const PAIR_CHUNK = 150 * 1024;
const RETRY_MS = [2000, 5000, 15000, 30000, 60000, 300000];

export const groupChatId = (gid) => `g:${gid}`;
const isGroupChat = (id) => id.startsWith('g:');

function deviceInfo(d) {
  return { id: d.id, name: d.name, platform: d.platform, relay: d.relay, box: d.box };
}

function validProfile(p) {
  return p && typeof p.id === 'string' && p.sign?.x && p.enc?.x && Array.isArray(p.devices)
    && p.devices.every((d) => typeof d.relay === 'string' && typeof d.box === 'string');
}

export class Engine extends EventTarget {
  constructor(backend, { now = () => Date.now() } = {}) {
    super();
    this.backend = backend;
    this.now = now;
    this.account = null;
    this.device = null;
    this.people = new Map();
    this.chats = new Map();
    this.groups = new Map();
    this.invites = new Map();
    this.seen = new Set();
    this.openChat = null; // gesprek dat nu op het scherm staat (telt niet als ongelezen)
    this._pulling = null;
    this._pullAgain = false;
    this._flushing = null;
    this._skipped = new Set();
  }

  static async open(backend, opts) {
    const e = new Engine(backend, opts);
    await e._load();
    return e;
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async _load() {
    const b = this.backend;
    this.clock = createClock('x', (await b.get('meta', 'clock')) || undefined, this.now);
    this.device = (await b.get('meta', 'device')) || null;
    const acct = await b.get('meta', 'account');
    if (acct) await this._setAccount(acct);
    for (const p of await b.all('people')) this.people.set(p.id, p);
    for (const c of await b.all('chats')) this.chats.set(c.id, c);
    for (const g of await b.all('groups')) this.groups.set(g.id, g);
    for (const i of await b.all('invites')) this.invites.set(i.token, i);
    for (const s of await b.all('seen')) this.seen.add(s.id);
  }

  async _setAccount(acct) {
    this.account = acct;
    this.signKey = await importSignKey(acct.keys.sign.priv);
    this.encKey = await importEncKey(acct.keys.enc.priv);
    this.clock = createClock(this.device?.id || 'x', this.clock.state(), this.now);
  }

  get hasAccount() {
    return !!this.account;
  }

  get me() {
    return this.account?.id;
  }

  profile() {
    const a = this.account;
    return { id: a.id, name: a.name, sign: a.keys.sign.pub, enc: a.keys.enc.pub, devices: a.devices, rev: a.rev };
  }

  async _saveAccount() {
    await this.backend.put('meta', this.account, 'account');
  }

  async _saveClock() {
    await this.backend.put('meta', this.clock.state(), 'clock');
  }

  _tick() {
    const t = this.clock.tick();
    this._saveClock();
    return t;
  }

  // ===================================================================
  // Account en apparaat
  // ===================================================================

  async _newDevice({ relay, deviceName, platform }) {
    const token = randomId(24);
    const device = { id: randomId(8), name: deviceName || 'Mijn apparaat', platform: platform || 'web', relay, token, box: await boxOf(token) };
    this.device = device;
    await this.backend.put('meta', device, 'device');
    this.clock = createClock(device.id, this.clock.state(), this.now);
    return device;
  }

  async createAccount({ name, relay, deviceName, platform }) {
    if (this.account) throw new Error('Er is al een account op dit apparaat.');
    await this._newDevice({ relay, deviceName, platform });
    const keys = await generateAccountKeys();
    const id = await accountIdOf(keys.sign.pub, keys.enc.pub);
    await this._setAccount({ id, name: name.trim(), keys, devices: [deviceInfo(this.device)], rev: this._tick(), createdAt: this.now() });
    await this._saveAccount();
    this._emit('change', { what: 'account' });
    return this.profile();
  }

  async renameMe(name) {
    this.account.name = name.trim();
    this.account.rev = this._tick();
    await this._saveAccount();
    await this._broadcastProfile();
    this._emit('change', { what: 'account' });
  }

  async renameDevice(id, name) {
    this.account.devices = this.account.devices.map((d) => (d.id === id ? { ...d, name: name.trim() } : d));
    if (id === this.device.id) {
      this.device.name = name.trim();
      await this.backend.put('meta', this.device, 'device');
    }
    this.account.rev = this._tick();
    await this._saveAccount();
    await this._broadcastProfile();
    this._emit('change', { what: 'account' });
  }

  /** Ander doorgeefluik voor dit apparaat: nieuwe brievenbus, iedereen krijgt het nieuwe adres. */
  async changeRelay(relay) {
    const old = this.mailbox;
    const oldDevice = { ...this.device };
    const token = randomId(24);
    this.device = { ...this.device, relay, token, box: await boxOf(token) };
    await this.backend.put('meta', this.device, 'device');
    this.account.devices = this.account.devices.map((d) => (d.id === this.device.id ? deviceInfo(this.device) : d));
    this.account.rev = this._tick();
    await this._saveAccount();
    await this._broadcastProfile();
    if (old) {
      // Laatste post uit de oude brievenbus halen en hem dan opheffen.
      await this.pull().catch(() => {});
      old.stop();
      await new MailboxClient(oldDevice).destroy();
      this.start();
    }
    this._emit('change', { what: 'account' });
  }

  async removeDevice(id) {
    if (id === this.device.id) throw new Error('Je kunt dit apparaat hier niet verwijderen.');
    this.account.devices = this.account.devices.filter((d) => d.id !== id);
    this.account.rev = this._tick();
    await this._saveAccount();
    await this._broadcastProfile();
    this._emit('change', { what: 'account' });
  }

  /** Alle accounts die mijn profiel moeten kennen: contacten, groepsgenoten en ikzelf. */
  _audience() {
    const ids = new Set([this.me]);
    for (const p of this.people.values()) if (p.isContact) ids.add(p.id);
    for (const g of this.groups.values()) if (g.members.includes(this.me)) g.members.forEach((m) => ids.add(m));
    return [...ids];
  }

  async _broadcastProfile() {
    await this.emitEvent({ type: 'profile', profile: this.profile() }, this._audience());
  }

  // ===================================================================
  // Versturen
  // ===================================================================

  _profileOf(id) {
    return id === this.me ? this.profile() : this.people.get(id);
  }

  /**
   * Onderteken, versleutel per ontvanger-account en zet in de uitgaande post voor
   * elk apparaat van die accounts (behalve dit apparaat zelf).
   */
  async emitEvent(event, recipients) {
    const e = { id: randomId(12), ts: this.now(), ...event, from: this.me };
    const body = JSON.stringify(e);
    const sig = await sign(this.signKey, body);
    const plain = utf8(JSON.stringify({ e: body, sig }));
    let targets = 0;
    for (const accountId of new Set(recipients)) {
      const prof = this._profileOf(accountId);
      if (!prof) continue;
      const devices = prof.devices.filter((d) => !(accountId === this.me && d.id === this.device.id));
      if (!devices.length) continue;
      const data = JSON.stringify({ k: 'acct', s: await sealTo(prof.enc, plain) });
      for (const d of devices) {
        await this.backend.add('outbox', {
          target: { relay: d.relay, box: d.box }, data, eventId: e.id, type: e.type, account: accountId,
          tries: 0, nextAt: 0,
        });
        targets++;
      }
    }
    this.flushOutbox();
    return { event: e, targets };
  }

  /** Probeer alle uitgaande post te bezorgen. */
  flushOutbox() {
    if (this._flushing) {
      this._flushAgain = true;
      return this._flushing;
    }
    this._flushing = (async () => {
      do {
        this._flushAgain = false;
        const items = (await this.backend.all('outbox')).filter((i) => i.nextAt <= this.now());
        const touched = new Set();
        for (const item of items) {
          try {
            await postTo(item.target, item.data);
            await this.backend.del('outbox', item.key);
            if (item.type === 'msg') touched.add(item.eventId);
          } catch (err) {
            const tries = item.tries + 1;
            await this.backend.put('outbox', { ...item, tries, nextAt: this.now() + RETRY_MS[Math.min(tries - 1, RETRY_MS.length - 1)], error: err.message });
          }
        }
        if (touched.size) await this._updateSent(touched);
      } while (this._flushAgain);
    })().finally(() => {
      this._flushing = null;
      // Kwam er een verzoek binnen net nadat de lus klaar was? Dan nog een ronde.
      if (this._flushAgain) this.flushOutbox();
    });
    return this._flushing;
  }

  async _updateSent(eventIds) {
    const pending = new Set((await this.backend.all('outbox')).map((i) => i.eventId));
    for (const id of eventIds) {
      if (pending.has(id)) continue;
      const m = await this.backend.get('messages', id);
      if (m && m.status === 'pending') {
        m.status = 'sent';
        await this.backend.put('messages', m);
        this._emit('change', { what: 'messages', chat: m.chat, id: m.id });
      }
    }
  }

  async pendingCount() {
    return (await this.backend.all('outbox')).length;
  }

  // ===================================================================
  // Ontvangen
  // ===================================================================

  start() {
    if (!this.device) return;
    this.mailbox?.stop();
    this.mailbox = new MailboxClient(this.device);
    this.mailbox.addEventListener('status', (e) => this._emit('status', e.detail));
    this.mailbox.listen(() => this.pull());
    this._retryTimer = setInterval(() => this.flushOutbox(), 15000);
    this.pull();
    this.flushOutbox();
  }

  stop() {
    this.mailbox?.stop();
    clearInterval(this._retryTimer);
  }

  /** Nieuwe post ophalen en verwerken. */
  pull() {
    if (this._pulling) {
      this._pullAgain = true;
      return this._pulling;
    }
    this._pulling = (async () => {
      const client = this.mailbox || new MailboxClient(this.device);
      do {
        this._pullAgain = false;
        let after = 0;
        for (;;) {
          const { messages, more } = await client.list(after);
          const done = [];
          for (const m of messages) {
            after = Math.max(after, m.seq);
            if (await this.receive(m.data, { at: m.at })) done.push(m.id);
          }
          await client.ack(done);
          if (!more) break;
        }
      } while (this._pullAgain);
    })().catch((err) => {
      this._emit('error', { message: err.message });
    }).finally(() => {
      this._pulling = null;
      // Melding van nieuwe post net nadat de lus klaar was? Niet laten liggen.
      if (this._pullAgain) this.pull();
    });
    return this._pulling;
  }

  /**
   * Verwerk één envelop. Geeft true als hij klaar is (mag worden opgeruimd),
   * false als hij later opnieuw moet worden geprobeerd.
   */
  async receive(data, { at = this.now() } = {}) {
    let env;
    try {
      env = JSON.parse(data);
    } catch {
      return true; // onleesbaar: weg ermee
    }
    if (env.k === 'pair') return this._onPairEnvelope(env);
    if (env.k !== 'acct' || !this.account) return !this.account ? false : true;
    let inner;
    try {
      inner = JSON.parse(fromUtf8(await openSealed(this.encKey, env.s)));
    } catch {
      return true; // niet voor ons
    }
    let e;
    try {
      e = JSON.parse(inner.e);
    } catch {
      return true;
    }
    if (this.seen.has(e.id)) return true;

    // Wie is de afzender, en klopt de handtekening?
    let signer = e.from === this.me ? this.account.keys.sign.pub : this.people.get(e.from)?.sign;
    if (!signer && e.type === 'intro' && validProfile(e.profile) && e.profile.id === e.from) {
      if (await accountIdOf(e.profile.sign, e.profile.enc) === e.from) signer = e.profile.sign;
    }
    if (!signer && e.type === 'group') {
      const p = e.group?.profiles?.[e.from];
      if (validProfile(p) && await accountIdOf(p.sign, p.enc) === e.from) signer = p.sign;
    }
    if (!signer) {
      // Afzender (nog) onbekend, bijv. een groepsbericht dat eerder binnenkomt dan
      // de groep zelf: later opnieuw proberen. Na een dag is het geen vertraging
      // meer maar een vreemde: dan weggooien.
      return this.now() - at > 86400000;
    }
    if (!await verify(signer, inner.e, inner.sig)) return true;

    try {
      await this._handle(e);
    } catch (err) {
      this._emit('error', { message: `Bericht kon niet worden verwerkt: ${err.message}` });
    }
    this.seen.add(e.id);
    await this.backend.put('seen', { id: e.id, at: this.now() });
    return true;
  }

  async _handle(e) {
    const self = e.from === this.me;
    switch (e.type) {
      case 'msg': return this._onMsg(e, self);
      case 'rcpt': return this._onReceipt(e);
      case 'intro': return this._onIntro(e);
      case 'profile': return this._onProfile(e);
      case 'group': return this._onGroup(e);
      case 'read': return self && this._onRead(e);
      case 'contact': return self && this._onContact(e);
      case 'invite': return self && this._onInvite(e);
      default:
    }
  }

  // ===================================================================
  // Personen en uitnodigingen
  // ===================================================================

  async _putPerson(p, { contact = false } = {}) {
    if (p.id === this.me) return null;
    const old = this.people.get(p.id);
    if (old && (old.sign.x !== p.sign.x || old.enc.x !== p.enc.x)) return old; // sleutels nooit stilletjes wisselen
    const keepNewer = old && old.rev && p.rev && old.rev > p.rev;
    const person = {
      ...(old || {}),
      ...(keepNewer ? {} : { name: p.name, sign: p.sign, enc: p.enc, devices: p.devices, rev: p.rev }),
      id: p.id,
      isContact: !!(old?.isContact || contact),
      addedAt: old?.addedAt || this.now(),
      verified: old?.verified || false,
    };
    this.people.set(person.id, person);
    await this.backend.put('people', person);
    this._emit('change', { what: 'people', id: person.id });
    return person;
  }

  /** Uitnodigingslink maken. Wie hem opent kan met jou chatten. */
  async createInvite(baseUrl) {
    const invite = { token: randomId(16), createdAt: this.now(), expiresAt: this.now() + INVITE_DAYS * 86400000, usedBy: null };
    this.invites.set(invite.token, invite);
    await this.backend.put('invites', invite);
    await this.emitEvent({ type: 'invite', invite }, [this.me]);
    const code = b64url(utf8(JSON.stringify({ v: 1, p: this.profile(), t: invite.token })));
    return { invite, code, link: `${baseUrl}#c=${code}` };
  }

  static parseInvite(text) {
    const m = String(text || '').match(/(?:#c=|^)([A-Za-z0-9_-]{40,})\s*$/);
    if (!m) throw new Error('Dit is geen geldige Chatkluis-uitnodiging.');
    let data;
    try {
      data = JSON.parse(fromUtf8(fromB64url(m[1])));
    } catch {
      throw new Error('Deze uitnodiging is onvolledig of beschadigd. Vraag om een nieuwe link.');
    }
    if (data.v !== 1 || !validProfile(data.p) || !data.t) throw new Error('Dit is geen geldige Chatkluis-uitnodiging.');
    return { profile: data.p, token: data.t };
  }

  async acceptInvite(text) {
    const { profile, token } = Engine.parseInvite(text);
    if (await accountIdOf(profile.sign, profile.enc) !== profile.id) throw new Error('Deze uitnodiging is vervalst.');
    if (profile.id === this.me) throw new Error('Dit is je eigen uitnodiging. Stuur hem naar iemand anders.');
    const person = await this._putPerson(profile, { contact: true });
    await this._ensureChat(person.id);
    await this.emitEvent({ type: 'intro', token, profile: this.profile() }, [person.id]);
    await this.emitEvent({ type: 'contact', person: profile }, [this.me]);
    return person;
  }

  async _onIntro(e) {
    const inv = this.invites.get(e.token);
    if (!inv || inv.expiresAt < this.now()) return; // onbekende of verlopen uitnodiging: negeren
    if (inv.usedBy && inv.usedBy !== e.from) return; // al door iemand anders gebruikt
    inv.usedBy = e.from;
    await this.backend.put('invites', inv);
    const person = await this._putPerson(e.profile, { contact: true });
    await this._ensureChat(person.id);
    this._emit('contact-added', { person });
  }

  async _onContact(e) {
    if (!validProfile(e.person)) return;
    const person = await this._putPerson(e.person, { contact: true });
    if (person) await this._ensureChat(person.id);
  }

  async _onInvite(e) {
    if (!e.invite?.token || this.invites.has(e.invite.token)) return;
    this.invites.set(e.invite.token, e.invite);
    await this.backend.put('invites', e.invite);
  }

  async _onProfile(e) {
    const p = e.profile;
    if (!validProfile(p) || p.id !== e.from) return;
    if (e.from === this.me) {
      if (p.rev > this.account.rev) {
        this.account.name = p.name;
        this.account.devices = p.devices;
        this.account.rev = p.rev;
        await this._saveAccount();
        this._emit('change', { what: 'account' });
      }
      return;
    }
    await this._putPerson(p);
    // Groepen bijwerken met het nieuwe profiel (bijv. extra apparaat).
    for (const g of this.groups.values()) {
      if (g.members.includes(p.id) && g.profiles?.[p.id]) {
        g.profiles[p.id] = p;
        await this.backend.put('groups', g);
      }
    }
  }

  async setVerified(id, verified) {
    const p = this.people.get(id);
    if (!p) return;
    p.verified = verified;
    await this.backend.put('people', p);
    this._emit('change', { what: 'people', id });
  }

  safetyWith(id) {
    return safetyEmojis(this.me, id);
  }

  contacts() {
    return [...this.people.values()].filter((p) => p.isContact).sort((a, b) => a.name.localeCompare(b.name));
  }

  // ===================================================================
  // Gesprekken en berichten
  // ===================================================================

  async _ensureChat(id) {
    let c = this.chats.get(id);
    if (c) return c;
    c = { id, kind: isGroupChat(id) ? 'group' : 'direct', lastText: '', lastAt: 0, lastFrom: null, unread: 0, createdAt: this.now() };
    this.chats.set(id, c);
    await this.backend.put('chats', c);
    this._emit('change', { what: 'chats', chat: id });
    return c;
  }

  chatTitle(chat) {
    if (chat.kind === 'group') return this.groups.get(chat.id.slice(2))?.name || 'Groep';
    return this.people.get(chat.id)?.name || 'Onbekend';
  }

  chatList() {
    return [...this.chats.values()]
      .filter((c) => !c.hidden)
      .sort((a, b) => (b.lastAt || b.createdAt) - (a.lastAt || a.createdAt));
  }

  /** Deelnemers (account-ids) van een gesprek, inclusief mezelf. */
  participants(chatId) {
    if (isGroupChat(chatId)) {
      const g = this.groups.get(chatId.slice(2));
      return g ? [...g.members] : [this.me];
    }
    return [this.me, chatId];
  }

  async messages(chatId) {
    const list = await this.backend.allWhere('messages', 'chat', chatId);
    return list.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  }

  async sendMessage(chatId, text) {
    const body = String(text || '').trim();
    if (!body) return null;
    if (body.length > MAX_TEXT) throw new Error(`Een bericht mag maximaal ${MAX_TEXT} tekens zijn.`);
    if (isGroupChat(chatId)) {
      const g = this.groups.get(chatId.slice(2));
      if (!g || !g.members.includes(this.me)) throw new Error('Je bent geen lid meer van deze groep.');
    }
    const id = randomId(12);
    const ts = this.now();
    const msg = { id, chat: chatId, from: this.me, text: body, ts, status: 'pending', deliveredTo: [] };
    await this.backend.put('messages', msg);
    await this._touchChat(chatId, msg);
    const others = this.participants(chatId).filter((p) => p !== this.me);
    const event = { type: 'msg', id, ts, text: body, chat: isGroupChat(chatId) ? { group: chatId.slice(2) } : { to: chatId } };
    // Het bericht gaat naar alle anderen én naar mijn eigen andere apparaten.
    const { targets } = await this.emitEvent(event, [...others, this.me]);
    if (!targets) {
      msg.status = 'sent';
      await this.backend.put('messages', msg);
    }
    this._emit('change', { what: 'messages', chat: chatId, id });
    return msg;
  }

  async _touchChat(chatId, msg, { unread = false } = {}) {
    const c = await this._ensureChat(chatId);
    if (msg.ts >= (c.lastAt || 0)) {
      c.lastText = msg.text;
      c.lastAt = msg.ts;
      c.lastFrom = msg.from;
    }
    if (unread && this.openChat !== chatId) c.unread = (c.unread || 0) + 1;
    c.hidden = false;
    await this.backend.put('chats', c);
    this._emit('change', { what: 'chats', chat: chatId });
  }

  async _onMsg(e, self) {
    if (typeof e.text !== 'string' || e.text.length > MAX_TEXT) return;
    let chatId;
    if (e.chat?.group) {
      chatId = groupChatId(e.chat.group);
      const g = this.groups.get(e.chat.group);
      if (g && !g.members.includes(e.from) && !self) return; // geen lid
    } else {
      chatId = self ? e.chat?.to : e.from;
      if (!chatId) return;
      if (!self && !this.people.get(e.from)?.isContact) {
        // Iemand die (nog) geen contact is: wel bewaren, maar als "onbekend" gemarkeerd.
      }
    }
    if (await this.backend.get('messages', e.id)) return;
    const msg = { id: e.id, chat: chatId, from: e.from, text: e.text, ts: e.ts, status: self ? 'sent' : 'received', deliveredTo: [] };
    await this.backend.put('messages', msg);
    await this._touchChat(chatId, msg, { unread: !self });
    this._emit('change', { what: 'messages', chat: chatId, id: msg.id });
    if (!self) {
      this._emit('incoming', { message: msg, chat: this.chats.get(chatId) });
      await this.emitEvent({ type: 'rcpt', ids: [e.id], chat: chatId === e.from ? null : chatId }, [e.from]);
    }
  }

  async _onReceipt(e) {
    for (const id of e.ids || []) {
      const m = await this.backend.get('messages', id);
      if (!m || m.from !== this.me) continue;
      if (!m.deliveredTo.includes(e.from)) m.deliveredTo.push(e.from);
      const others = this.participants(m.chat).filter((p) => p !== this.me);
      if (others.every((o) => m.deliveredTo.includes(o))) m.status = 'delivered';
      else if (m.status === 'pending') m.status = 'sent';
      await this.backend.put('messages', m);
      this._emit('change', { what: 'messages', chat: m.chat, id: m.id });
    }
  }

  async markRead(chatId) {
    const c = this.chats.get(chatId);
    if (!c || !c.unread) return;
    c.unread = 0;
    c.readAt = this.now();
    await this.backend.put('chats', c);
    this._emit('change', { what: 'chats', chat: chatId });
    await this.emitEvent({ type: 'read', chat: chatId, at: c.readAt }, [this.me]);
  }

  async _onRead(e) {
    const c = this.chats.get(e.chat);
    if (!c || (c.readAt || 0) >= e.at) return;
    c.unread = 0;
    c.readAt = e.at;
    await this.backend.put('chats', c);
    this._emit('change', { what: 'chats', chat: e.chat });
  }

  unreadTotal() {
    let n = 0;
    for (const c of this.chats.values()) n += c.unread || 0;
    return n;
  }

  // ===================================================================
  // Groepen
  // ===================================================================

  async _publishGroup(g, extraRecipients = []) {
    g.rev = this._tick();
    g.by = this.me;
    g.profiles = Object.fromEntries(g.members.map((id) => [id, this._profileOf(id)]).filter(([, p]) => p));
    for (const [id, p] of Object.entries(g.profiles)) g.profiles[id] = { id: p.id, name: p.name, sign: p.sign, enc: p.enc, devices: p.devices, rev: p.rev };
    this.groups.set(g.id, g);
    await this.backend.put('groups', g);
    await this._ensureChat(groupChatId(g.id));
    await this.emitEvent({ type: 'group', group: g }, [...new Set([...g.members, ...extraRecipients, this.me])]);
    this._emit('change', { what: 'chats', chat: groupChatId(g.id) });
    return g;
  }

  async createGroup(name, memberIds) {
    const members = [this.me, ...memberIds.filter((id) => this.people.has(id) && id !== this.me)];
    if (members.length < 2) throw new Error('Kies minstens één contact voor de groep.');
    return this._publishGroup({ id: randomId(10), name: name.trim() || 'Groep', members, createdAt: this.now() });
  }

  async renameGroup(gid, name) {
    const g = this.groups.get(gid);
    if (!g) return null;
    return this._publishGroup({ ...g, name: name.trim() || g.name });
  }

  async addToGroup(gid, ids) {
    const g = this.groups.get(gid);
    if (!g) return null;
    return this._publishGroup({ ...g, members: [...new Set([...g.members, ...ids.filter((id) => this.people.has(id))])] });
  }

  async leaveGroup(gid) {
    const g = this.groups.get(gid);
    if (!g) return null;
    const old = g.members;
    return this._publishGroup({ ...g, members: g.members.filter((m) => m !== this.me) }, old);
  }

  async _onGroup(e) {
    const g = e.group;
    if (!g?.id || !Array.isArray(g.members) || typeof g.name !== 'string') return;
    const old = this.groups.get(g.id);
    if (old && old.rev && g.rev && old.rev >= g.rev) return;
    // Alleen leden (of iemand die zichzelf eruit haalt) mogen de groep wijzigen.
    const wasMember = old ? old.members.includes(e.from) : g.members.includes(e.from);
    if (!wasMember) return;
    for (const [id, p] of Object.entries(g.profiles || {})) {
      if (id === this.me || !validProfile(p) || p.id !== id) continue;
      if (await accountIdOf(p.sign, p.enc) !== id) continue;
      await this._putPerson(p);
    }
    this.groups.set(g.id, g);
    await this.backend.put('groups', g);
    await this._ensureChat(groupChatId(g.id));
    this._emit('change', { what: 'chats', chat: groupChatId(g.id) });
  }

  group(gid) {
    return this.groups.get(gid);
  }

  // ===================================================================
  // Eigen apparaat koppelen (via een tijdelijke brievenbus)
  // ===================================================================
  //
  //  Bestaand apparaat A: startPairing() -> code (QR/tekst) met tijdelijk adres + geheim
  //  Nieuw apparaat B:   joinWithCode()  -> stuurt zijn eigen brievenbusadres naar A
  //  Beide tonen 4 controleplaatjes. Na bevestiging op A stuurt A het account
  //  (sleutels, contacten, groepen, gesprekken) versleuteld naar B.

  async startPairing() {
    const secret = randomBytes(16);
    const token = randomId(24);
    const tmp = { relay: this.device.relay, token, box: await boxOf(token) };
    const key = await deriveKey(secret, 'pair');
    const code = `CK1${b64url(utf8(JSON.stringify({ r: tmp.relay, b: tmp.box, s: b64url(secret) })))}`;
    const client = new MailboxClient(tmp);
    const session = new EventTarget();
    session.code = code;
    let handled = false;
    const check = async () => {
      if (handled) return;
      const { messages } = await client.list(0).catch(() => ({ messages: [] }));
      for (const m of messages) {
        let req;
        try {
          const env = JSON.parse(m.data);
          req = await decryptJson(key, fromB64url(env.d));
        } catch {
          continue;
        }
        if (req.type !== 'join' || !req.device?.box) continue;
        handled = true;
        client.stop();
        const sas = sasFromBytes(await sha256(concatBytes(secret, utf8(req.device.box))));
        session.request = req.device;
        session.approve = () => this._sendBundle(req.device, key).finally(() => client.destroy());
        session.reject = () => client.destroy();
        session.dispatchEvent(new CustomEvent('request', { detail: { device: req.device, sas } }));
        return;
      }
    };
    client.listen(check, { pollMs: 3000 });
    check();
    session.cancel = () => {
      client.stop();
      client.destroy();
    };
    session.poll = check;
    return session;
  }

  async _sendBundle(dev, key) {
    const info = { id: dev.id, name: dev.name || 'Nieuw apparaat', platform: dev.platform, relay: dev.relay, box: dev.box };
    this.account.devices = [...this.account.devices.filter((d) => d.id !== info.id), info];
    this.account.rev = this._tick();
    await this._saveAccount();
    const bundle = {
      account: this.account,
      people: [...this.people.values()],
      chats: [...this.chats.values()],
      groups: [...this.groups.values()],
      invites: [...this.invites.values()],
      messages: await this.backend.all('messages'),
      clock: this.clock.state(),
    };
    const text = JSON.stringify(bundle);
    const total = Math.max(1, Math.ceil(text.length / PAIR_CHUNK));
    const pairId = randomId(6);
    for (let i = 0; i < total; i++) {
      const part = { type: 'bundle', pairId, i, total, data: text.slice(i * PAIR_CHUNK, (i + 1) * PAIR_CHUNK) };
      await postTo(info, JSON.stringify({ k: 'pair', d: b64url(await encryptJson(key, part)) }));
    }
    // Iedereen laten weten dat ik een apparaat erbij heb.
    await this._broadcastProfile();
    this._emit('change', { what: 'account' });
  }

  static parsePairCode(text) {
    const m = String(text || '').match(/CK1([A-Za-z0-9_-]{20,})/);
    if (!m) throw new Error('Dit is geen geldige koppelcode.');
    try {
      const d = JSON.parse(fromUtf8(fromB64url(m[1])));
      return { relay: d.r, box: d.b, secret: fromB64url(d.s) };
    } catch {
      throw new Error('Deze koppelcode is onvolledig. Kopieer of scan hem opnieuw.');
    }
  }

  /** Op het NIEUWE apparaat: meld je aan bij je bestaande account. */
  async joinWithCode(text, { deviceName, platform } = {}) {
    if (this.account) throw new Error('Dit apparaat heeft al een account.');
    const { relay, box, secret } = Engine.parsePairCode(text);
    const device = this.device?.relay === relay ? this.device : await this._newDevice({ relay, deviceName, platform });
    this._pairKey = await deriveKey(secret, 'pair');
    this._pairParts = new Map();
    this._pairConfirmed = false;
    await postTo({ relay, box }, JSON.stringify({
      k: 'pair', d: b64url(await encryptJson(this._pairKey, { type: 'join', device: deviceInfo(device) })),
    }));
    const sas = sasFromBytes(await sha256(concatBytes(secret, utf8(device.box))));
    return { sas };
  }

  /** Op het nieuwe apparaat: de gebruiker heeft de plaatjes bevestigd. */
  async confirmJoin() {
    this._pairConfirmed = true;
    await this._tryInstallBundle();
  }

  async _onPairEnvelope(env) {
    if (!this._pairKey) return true;
    let part;
    try {
      part = await decryptJson(this._pairKey, fromB64url(env.d));
    } catch {
      return true;
    }
    if (part.type !== 'bundle') return true;
    this._pairParts.set(part.i, part);
    this._pairTotal = part.total;
    await this._tryInstallBundle();
    return true;
  }

  async _tryInstallBundle() {
    if (!this._pairConfirmed || !this._pairTotal || this._pairParts.size < this._pairTotal || this.account) return;
    const text = [...this._pairParts.values()].sort((a, b) => a.i - b.i).map((p) => p.data).join('');
    const bundle = JSON.parse(text);
    const b = this.backend;
    for (const p of bundle.people) {
      this.people.set(p.id, p);
      await b.put('people', p);
    }
    for (const c of bundle.chats) {
      this.chats.set(c.id, c);
      await b.put('chats', c);
    }
    for (const g of bundle.groups) {
      this.groups.set(g.id, g);
      await b.put('groups', g);
    }
    for (const i of bundle.invites) {
      this.invites.set(i.token, i);
      await b.put('invites', i);
    }
    for (const m of bundle.messages) await b.put('messages', m);
    this.clock.observe(formatHlc(bundle.clock.pt, bundle.clock.c, 'x'));
    await this._setAccount(bundle.account);
    await this._saveAccount();
    this._pairKey = null;
    this._emit('paired', {});
    if (this.mailbox) this.pull(); // post die bewaard bleef tot het account er was
    this._emit('change', { what: 'account' });
  }

  // ===================================================================
  // Overig
  // ===================================================================

  async hideChat(chatId) {
    const c = this.chats.get(chatId);
    if (!c) return;
    c.hidden = true;
    await this.backend.put('chats', c);
    this._emit('change', { what: 'chats', chat: chatId });
  }

  async wipe() {
    this.stop();
    if (this.mailbox) await this.mailbox.destroy();
    await this.backend.clearAll();
  }
}
