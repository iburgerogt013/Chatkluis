// Brievenbussen op het doorgeefluik.
//
// Elk apparaat heeft een eigen brievenbus. Het adres (box) is de SHA-256 van een
// geheim token. Iedereen die het adres kent kan er een (versleuteld) bericht in
// stoppen; alleen het apparaat met het token kan lezen en opruimen.

import { sha256, utf8, b64url } from './crypto.js';

export async function boxOf(token) {
  return b64url(await sha256(utf8(token)));
}

const clean = (url) => String(url || '').trim().replace(/\/+$/, '');

/** Bezorg een bericht in de brievenbus van een (ander) apparaat. */
export async function postTo({ relay, box }, data) {
  const res = await fetch(`${clean(relay)}/v1/boxes/${box}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data }),
  });
  if (!res.ok) {
    const err = new Error(`Bezorgen mislukt (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/** Controleer of een doorgeefluik bereikbaar is en brievenbussen kent. */
export async function checkRelay(url) {
  let res;
  try {
    res = await fetch(`${clean(url)}/v1/health`, { cache: 'no-store' });
  } catch {
    throw new Error('Het doorgeefluik is niet bereikbaar. Klopt het adres, en begint het met https://?');
  }
  if (!res.ok) throw new Error(`Het doorgeefluik antwoordt met fout ${res.status}.`);
  const info = await res.json().catch(() => ({}));
  if (!info.features?.includes('boxes')) {
    throw new Error('Dit doorgeefluik is te oud voor Chatkluis: vervang server.js op je server door de nieuwe versie (zie Hulp).');
  }
  return info;
}

export class MailboxClient extends EventTarget {
  constructor({ relay, token, box }) {
    super();
    this.relay = clean(relay);
    this.token = token;
    this.box = box;
    this.es = null;
    this.timer = null;
    this.connected = false;
  }

  _headers() {
    return { authorization: `Bearer ${this.token}` };
  }

  async list(after = 0) {
    const res = await fetch(`${this.relay}/v1/boxes/${this.box}/messages?after=${after}&limit=200`, { headers: this._headers(), cache: 'no-store' });
    if (!res.ok) throw new Error(`Ophalen mislukt (${res.status})`);
    return res.json();
  }

  async ack(ids) {
    if (!ids.length) return;
    const res = await fetch(`${this.relay}/v1/boxes/${this.box}/ack`, {
      method: 'POST',
      headers: { ...this._headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    if (!res.ok) throw new Error(`Opruimen mislukt (${res.status})`);
  }

  async destroy() {
    await fetch(`${this.relay}/v1/boxes/${this.box}`, { method: 'DELETE', headers: this._headers() }).catch(() => {});
  }

  _status(connected) {
    if (this.connected === connected) return;
    this.connected = connected;
    this.dispatchEvent(new CustomEvent('status', { detail: { connected } }));
  }

  /**
   * Luister naar nieuwe post. onNudge wordt aangeroepen als er (mogelijk) iets is.
   * Gebruikt live meldingen (EventSource) en daarnaast elke 30 s een controle.
   */
  listen(onNudge, { pollMs = 30000 } = {}) {
    this.stop();
    if (typeof EventSource !== 'undefined') {
      const es = new EventSource(`${this.relay}/v1/boxes/${this.box}/events?token=${encodeURIComponent(this.token)}`);
      this.es = es;
      es.onopen = () => this._status(true);
      es.onerror = () => this._status(false);
      es.onmessage = () => onNudge();
    }
    this.timer = setInterval(onNudge, pollMs);
  }

  stop() {
    this.es?.close();
    this.es = null;
    clearInterval(this.timer);
    this.timer = null;
    this._status(false);
  }
}
