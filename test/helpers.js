import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../app/js/core/engine.js';
import { MemoryBackend } from '../app/js/core/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Start een echt doorgeefluik op een vrije poort. */
export async function startRelay() {
  const port = 9000 + Math.floor(Math.random() * 900);
  const data = mkdtempSync(path.join(tmpdir(), 'kluis-'));
  const proc = spawn(process.execPath, [path.join(ROOT, 'server/server.js'), '--port', String(port), '--no-static', '--data', data], { stdio: 'pipe' });
  await new Promise((r) => proc.stdout.once('data', r));
  return { url: `http://localhost:${port}`, stop: () => proc.kill(), data };
}

export async function person(relay, name, deviceName = `${name} telefoon`) {
  const e = await Engine.open(new MemoryBackend());
  await e.createAccount({ name, relay, deviceName, platform: 'test' });
  return e;
}

/** Laat alle post bezorgen en ophalen totdat alles stil is. */
export async function settle(...engines) {
  for (let round = 0; round < 6; round++) {
    await Promise.all(engines.map((e) => e.flushOutbox()));
    await Promise.all(engines.map((e) => e.pull()));
  }
  await Promise.all(engines.map((e) => e.flushOutbox()));
}

export async function connect(a, b) {
  const { link } = await a.createInvite('https://voorbeeld.nl/');
  await b.acceptInvite(link);
  await settle(a, b);
}

export const texts = async (e, chat) => (await e.messages(chat)).map((m) => m.text);
