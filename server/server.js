#!/usr/bin/env node
// Kluis-doorgeefluik (voor Chatkluis én Notitiekluis) – kleine server zonder afhankelijkheden.
//
//  1. Serveert de app (map ../app) zodat je hem lokaal of op je eigen server kunt draaien.
//  2. /v1/rooms/…  (Notitiekluis) geeft kortstondig versleutelde verbindingsberichten door.
//  3. /v1/boxes/…  (Chatkluis) brievenbussen: bewaart versleutelde berichten tijdelijk
//     totdat het apparaat waarvoor ze bestemd zijn ze heeft opgehaald, en wist ze dan.
//     De server kan de berichten niet lezen: ze zijn op het apparaat van de afzender
//     versleuteld met de sleutel van de ontvanger.
//
// Gebruik:   node server/server.js [--port 8080] [--no-static] [--host 0.0.0.0] [--data ./data]

import http from 'node:http';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const PORT = Number(process.env.PORT || arg('port', 8080));
const HOST = process.env.HOST || arg('host', '0.0.0.0');
const STATIC = !args.includes('--no-static');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');

const DATA_DIR = path.resolve(process.env.DATA_DIR || arg('data', path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data')));
const MAX_BODY = 32 * 1024;
const MSG_MAX = 256 * 1024; // één versleuteld bericht
const BOX_MAX_MSGS = 5000;
const BOX_MAX_BYTES = 50 * 1024 * 1024;
const MAX_BOXES = 20000;
const TTL_MS = 30 * 24 * 3600 * 1000; // niet opgehaalde berichten worden na 30 dagen gewist
const MAX_PEERS_PER_ROOM = 32;
const MAX_ROOMS = 10000;
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

/** room -> Map(peer -> response) */
const rooms = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
}

function json(res, status, obj) {
  cors(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new Error('te groot'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function handleEvents(req, res, room, url) {
  const peer = url.searchParams.get('peer') || '';
  if (!ID_RE.test(room) || !ID_RE.test(peer)) return json(res, 400, { error: 'ongeldig' });
  if (!rooms.has(room) && rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'vol' });
  const peers = rooms.get(room) || new Map();
  if (!peers.has(peer) && peers.size >= MAX_PEERS_PER_ROOM) return json(res, 503, { error: 'kamer vol' });
  rooms.set(room, peers);
  peers.get(peer)?.end();
  cors(res);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  peers.set(peer, res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    if (peers.get(peer) === res) peers.delete(peer);
    if (!peers.size) rooms.delete(room);
  });
}

async function handleSend(req, res, room) {
  if (!ID_RE.test(room)) return json(res, 400, { error: 'ongeldig' });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'ongeldig' });
  }
  const { from, to, data } = body || {};
  if (!ID_RE.test(from || '') || typeof data !== 'string' || (to && !ID_RE.test(to))) {
    return json(res, 400, { error: 'ongeldig' });
  }
  const peers = rooms.get(room);
  let delivered = 0;
  if (peers) {
    for (const [id, stream] of peers) {
      if (id === from || (to && id !== to)) continue;
      sse(stream, { from, data });
      delivered++;
    }
  }
  return json(res, 200, { delivered });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, `.${rel}`);
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Niet gevonden');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ===================================================================
// Brievenbussen (Chatkluis)
// ===================================================================
//
// Een brievenbus hoort bij één apparaat. Het adres (box) is de SHA-256 van een
// geheim token dat alleen dat apparaat kent: iedereen die het adres kent kan er
// iets in stoppen, maar alleen het apparaat zelf kan lezen en wissen.

/** box -> { seq, bytes, touched, msgs: [{ id, seq, at, data }] } */
const boxes = new Map();
/** box -> Set(response) voor live meldingen */
const boxListeners = new Map();

const boxOf = (token) => createHash('sha256').update(String(token)).digest('base64url');

function boxAuth(req, url, box) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
  return !!token && token.length >= 16 && boxOf(token) === box;
}

let saveTimer = null;
function saveBoxes() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = path.join(DATA_DIR, 'boxes.json.tmp');
      fs.writeFileSync(tmp, JSON.stringify([...boxes.entries()]));
      fs.renameSync(tmp, path.join(DATA_DIR, 'boxes.json'));
    } catch (e) {
      console.error('Opslaan van brievenbussen mislukt:', e.message);
    }
  }, 1000);
}

function loadBoxes() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'boxes.json'), 'utf8'));
    for (const [k, v] of list) boxes.set(k, v);
    console.log(`${boxes.size} brievenbussen geladen uit ${DATA_DIR}`);
  } catch { /* nog geen opslag */ }
}

function sweepBoxes() {
  const cutoff = Date.now() - TTL_MS;
  let changed = false;
  for (const [k, b] of boxes) {
    const before = b.msgs.length;
    b.msgs = b.msgs.filter((m) => m.at >= cutoff);
    if (b.msgs.length !== before) {
      b.bytes = b.msgs.reduce((n, m) => n + m.data.length, 0);
      changed = true;
    }
    if (!b.msgs.length && b.touched < cutoff && !boxListeners.get(k)?.size) {
      boxes.delete(k);
      changed = true;
    }
  }
  if (changed) saveBoxes();
}

function notifyBox(box, seq) {
  for (const res of boxListeners.get(box) || []) sse(res, { seq });
}

async function boxPost(req, res, box) {
  let body;
  try {
    body = JSON.parse(await readBody(req, MSG_MAX + 1024));
  } catch {
    return json(res, 413, { error: 'te groot of ongeldig' });
  }
  if (typeof body?.data !== 'string' || !body.data || body.data.length > MSG_MAX) return json(res, 400, { error: 'ongeldig' });
  let b = boxes.get(box);
  if (!b) {
    if (boxes.size >= MAX_BOXES) return json(res, 507, { error: 'vol' });
    b = { seq: 0, bytes: 0, touched: Date.now(), msgs: [] };
    boxes.set(box, b);
  }
  if (b.msgs.length >= BOX_MAX_MSGS || b.bytes + body.data.length > BOX_MAX_BYTES) return json(res, 507, { error: 'brievenbus vol' });
  const msg = { id: randomUUID(), seq: ++b.seq, at: Date.now(), data: body.data };
  b.msgs.push(msg);
  b.bytes += msg.data.length;
  b.touched = msg.at;
  saveBoxes();
  notifyBox(box, msg.seq);
  return json(res, 201, { id: msg.id, seq: msg.seq });
}

function boxList(req, res, box, url) {
  if (!boxAuth(req, url, box)) return json(res, 403, { error: 'geen toegang' });
  const b = boxes.get(box);
  const after = Number(url.searchParams.get('after') || 0);
  const limit = Math.min(Number(url.searchParams.get('limit') || 200), 500);
  const all = b ? b.msgs.filter((m) => m.seq > after) : [];
  if (b) b.touched = Date.now();
  return json(res, 200, { messages: all.slice(0, limit), more: all.length > limit, seq: b?.seq || 0 });
}

async function boxAck(req, res, box, url) {
  if (!boxAuth(req, url, box)) return json(res, 403, { error: 'geen toegang' });
  let body;
  try {
    body = JSON.parse(await readBody(req, 256 * 1024));
  } catch {
    return json(res, 400, { error: 'ongeldig' });
  }
  const ids = new Set(Array.isArray(body?.ids) ? body.ids : []);
  const b = boxes.get(box);
  let removed = 0;
  if (b && ids.size) {
    const keep = b.msgs.filter((m) => !ids.has(m.id));
    removed = b.msgs.length - keep.length;
    b.msgs = keep;
    b.bytes = keep.reduce((n, m) => n + m.data.length, 0);
    b.touched = Date.now();
    if (removed) saveBoxes();
  }
  return json(res, 200, { removed });
}

function boxDelete(req, res, box, url) {
  if (!boxAuth(req, url, box)) return json(res, 403, { error: 'geen toegang' });
  boxes.delete(box);
  saveBoxes();
  return json(res, 200, { ok: true });
}

function boxEvents(req, res, box, url) {
  if (!boxAuth(req, url, box)) return json(res, 403, { error: 'geen toegang' });
  cors(res);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const set = boxListeners.get(box) || new Set();
  set.add(res);
  boxListeners.set(box, set);
  sse(res, { seq: boxes.get(box)?.seq || 0 });
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    set.delete(res);
    if (!set.size) boxListeners.delete(box);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const m = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/(events|send)$/);
  const bm = url.pathname.match(/^\/v1\/boxes\/([A-Za-z0-9_-]{43})(?:\/(messages|ack|events))?$/);
  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === '/v1/health') {
    return json(res, 200, { ok: true, app: 'kluis-relay', features: ['rooms', 'boxes'], rooms: rooms.size, boxes: boxes.size });
  }
  if (m && m[2] === 'events' && req.method === 'GET') return handleEvents(req, res, m[1], url);
  if (m && m[2] === 'send' && req.method === 'POST') return handleSend(req, res, m[1]);
  if (bm) {
    const [, box, part] = bm;
    if (part === 'messages' && req.method === 'POST') return boxPost(req, res, box);
    if (part === 'messages' && req.method === 'GET') return boxList(req, res, box, url);
    if (part === 'ack' && req.method === 'POST') return boxAck(req, res, box, url);
    if (part === 'events' && req.method === 'GET') return boxEvents(req, res, box, url);
    if (!part && req.method === 'DELETE') return boxDelete(req, res, box, url);
    return json(res, 405, { error: 'niet toegestaan' });
  }
  if (STATIC && (req.method === 'GET' || req.method === 'HEAD')) return serveStatic(req, res, url);
  res.writeHead(404).end();
});

loadBoxes();
setInterval(sweepBoxes, 3600 * 1000).unref();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearTimeout(saveTimer);
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'boxes.json'), JSON.stringify([...boxes.entries()]));
    } catch { /* */ }
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  console.log(`Kluis-doorgeefluik draait op http://localhost:${PORT}${STATIC ? '' : ' (alleen doorgeefluik)'}`);
  console.log(`Gezondheid: http://localhost:${PORT}/v1/health · opslag: ${DATA_DIR}`);
});
