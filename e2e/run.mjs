// End-to-end test: drie gescheiden browsers via de echte interface en het echte doorgeefluik.
//   Ilse (laptop) nodigt Bram (telefoon) uit, ze chatten, Bram stuurt iets terwijl Ilse
//   offline is, Ilse koppelt haar eigen telefoon en maakt een groep.
//
// Gebruik: npm run e2e        SCREENSHOTS=1 npm run e2e  -> docs/screenshots

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8000 + Math.floor(Math.random() * 900);
const URL = `http://localhost:${PORT}/`;
const SHOTS = process.env.SCREENSHOTS ? path.join(ROOT, 'docs', 'screenshots') : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const step = (s) => console.log(`\n▶ ${s}`);
const ok = (s) => console.log(`  ✓ ${s}`);

const server = spawn(process.execPath, [path.join(ROOT, 'server/server.js'), '--port', String(PORT), '--data', mkdtempSync(path.join(tmpdir(), 'ck-e2e-'))], { stdio: 'pipe' });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch();
let ilseCtx;
const errors = [];

async function open(name, opts, url = URL) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  await page.goto(url);
  return { ctx, page };
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

async function createAccount(page, name) {
  await page.click('#sNew');
  await page.fill('#sForm [name="name"]', name);
  if (!(await page.inputValue('#sForm [name="relay"]'))) await page.fill('#sForm [name="relay"]', URL);
  await page.click('#sGo');
  await page.waitForSelector('#app:not([hidden])');
}

const messagesIn = (page) => page.$$eval('#messages .msg .bubble', (els) => els.map((e) => e.textContent.replace(/^.*?: /, '').trim()));

try {
  step('Ilse maakt een account op haar laptop');
  // Persistente browser, zodat Ilse de app kan sluiten en later terugkomen.
  ilseCtx = await chromium.launchPersistentContext(mkdtempSync(path.join(tmpdir(), 'ck-ilse-')), { viewport: { width: 1280, height: 820 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  let ilse = ilseCtx.pages()[0] || await ilseCtx.newPage();
  const watch = (p) => p.on('pageerror', (e) => errors.push(`Ilse: ${e.message}`));
  watch(ilse);
  await ilse.goto(URL);
  await shot(ilse, 'welkom');
  await createAccount(ilse, 'Ilse');
  ok('account gemaakt');

  step('Ilse nodigt Bram uit');
  await ilse.click('#newChat');
  await ilse.click('#dlg [data-act="invite"]');
  await ilse.waitForSelector('#iLink');
  const link = (await ilse.textContent('#iLink')).trim();
  await shot(ilse, 'uitnodigen');
  await ilse.click('#dlg [data-close]');
  ok(`uitnodigingslink van ${link.length} tekens`);

  step('Bram opent de link op zijn telefoon, maakt een account en accepteert');
  const { page: bram } = await open('Bram', { ...devices['Pixel 7'] }, link);
  await bram.waitForSelector('.setup-card .banner');
  assert.match(await bram.textContent('.setup-card .banner'), /Ilse nodigt je uit/);
  await createAccount(bram, 'Bram');
  await bram.waitForSelector('#dlg-ask[open]');
  await bram.click('#dlg-ask button[value="ok"]');
  await bram.waitForSelector('#chat:not([hidden])');
  ok('Bram heeft Ilse als contact; gesprek staat open');

  step('Chatten');
  await bram.fill('#msgInput', 'Hoi Ilse! Werkt het?');
  await bram.press('#msgInput', 'Enter');
  await ilse.waitForSelector('.chat-item', { timeout: 10000 });
  await ilse.click('.chat-item');
  await ilse.waitForFunction(() => document.querySelectorAll('#messages .msg').length === 1, null, { timeout: 10000 });
  await ilse.fill('#msgInput', 'Ja! Versleuteld en alleen op onze apparaten 🔒');
  await ilse.press('#msgInput', 'Enter');
  await bram.waitForFunction(() => document.querySelectorAll('#messages .msg').length === 2, null, { timeout: 10000 });
  assert.deepEqual(await messagesIn(bram), ['Hoi Ilse! Werkt het?', 'Ja! Versleuteld en alleen op onze apparaten 🔒']);
  await bram.waitForSelector('#messages .msg.me .st-delivered', { timeout: 10000 });
  await shot(bram, 'telefoon-gesprek');
  ok('berichten komen live aan, Bram ziet ✓✓ (ontvangen)');

  step('Bram stuurt iets terwijl Ilse de app dicht heeft');
  await ilse.close();
  await bram.fill('#msgInput', 'Bericht terwijl je weg was');
  await bram.press('#msgInput', 'Enter');
  await bram.waitForSelector('#messages .msg.me:last-child .st-sent', { timeout: 10000 });
  ok('Bram ziet ✓ (staat klaar op het doorgeefluik)');
  ilse = await ilseCtx.newPage();
  watch(ilse);
  await ilse.goto(URL);
  await ilse.waitForSelector('.chat-item .ci-unread', { timeout: 10000 });
  await ilse.click('.chat-item');
  await ilse.waitForFunction(() => [...document.querySelectorAll('#messages .bubble')].some((b) => b.textContent.includes('terwijl je weg was')), null, { timeout: 10000 });
  await bram.waitForSelector('#messages .msg.me:last-child .st-delivered', { timeout: 10000 });
  ok('Ilse opent de app: het bericht komt binnen (met ongelezen-teller); Bram ziet nu ✓✓');

  step('Uitnodigingslink openen terwijl de app al open staat');
  await ilse.click('#newChat');
  await ilse.click('#dlg [data-act="invite"]');
  await ilse.waitForSelector('#iLink');
  const link2 = (await ilse.textContent('#iLink')).trim();
  await ilse.click('#dlg [data-close]');
  await bram.evaluate((l) => { location.href = l; }, link2);
  await bram.waitForTimeout(500);
  assert.equal(await bram.$('#dlg-ask[open]'), null, 'geen vraag: Ilse is al contact');
  ok('al bekend contact: gesprek opent direct');

  step('Ilse koppelt haar eigen telefoon');
  await ilse.evaluate(() => { location.hash = '#/apparaten'; });
  await ilse.click('#devicesContent [data-act="pair"]');
  await ilse.waitForSelector('#dlg textarea.code-text', { state: 'attached' });
  const code = await ilse.inputValue('#dlg textarea.code-text');
  await shot(ilse, 'apparaat-toevoegen');
  const { page: ilsePhone } = await open('Ilse telefoon', { ...devices['Pixel 7'] });
  await ilsePhone.click('#sJoin');
  await ilsePhone.fill('#sPaste [name="code"]', code);
  await ilsePhone.click('#sPaste button.btn-primary');
  await ilsePhone.waitForSelector('.sas');
  await ilse.waitForSelector('#dlg .sas', { timeout: 15000 });
  assert.equal(await ilse.getAttribute('#dlg .sas', 'aria-label'), await ilsePhone.getAttribute('.sas', 'aria-label'));
  await shot(ilsePhone, 'telefoon-koppelen');
  await ilse.click('#pYes');
  await ilsePhone.click('#sYes');
  await ilsePhone.waitForSelector('#app:not([hidden])', { timeout: 15000 });
  await ilsePhone.waitForSelector('.chat-item');
  await ilsePhone.click('.chat-item');
  await ilsePhone.waitForFunction(() => document.querySelectorAll('#messages .msg').length >= 1);
  ok('telefoon gekoppeld na controleplaatjes; geschiedenis is meegekomen');
  await ilse.click('#dlg [data-close]').catch(() => {});

  step('Bericht van Bram komt op beide apparaten van Ilse; wat Ilse op de telefoon stuurt staat ook op de laptop');
  await bram.waitForTimeout(800); // Bram ontvangt eerst het nieuwe profiel van Ilse (extra apparaat)
  await bram.fill('#msgInput', 'Naar al je apparaten');
  await bram.press('#msgInput', 'Enter');
  await ilsePhone.waitForFunction(() => [...document.querySelectorAll('#messages .bubble')].some((b) => b.textContent.includes('Naar al je apparaten')), null, { timeout: 10000 });
  await ilsePhone.fill('#msgInput', 'Gestuurd vanaf mijn telefoon');
  await ilsePhone.press('#msgInput', 'Enter');
  await ilse.evaluate(() => { location.hash = '#/gesprekken'; });
  await ilse.click('.chat-item');
  await ilse.waitForFunction(() => [...document.querySelectorAll('#messages .bubble')].some((b) => b.textContent.includes('Gestuurd vanaf mijn telefoon')), null, { timeout: 10000 });
  await bram.waitForFunction(() => [...document.querySelectorAll('#messages .bubble')].some((b) => b.textContent.includes('Gestuurd vanaf mijn telefoon')), null, { timeout: 10000 });
  ok('alle apparaten zijn bij');

  globalThis.__debug = async () => JSON.stringify({
    bram: await bram.evaluate(async () => ({ box: await (async () => { const M = await import('/js/core/mailbox.js'); const c = new M.MailboxClient(window.__ck.device); const l = await c.list(0); const out = []; for (const m of l.messages) { let r; try { r = await window.__ck.receive(m.data, { at: m.at }); } catch (e) { r = 'ERR ' + e.message; } out.push(r); } return { n: l.messages.length, results: out, connected: window.__ck.mailbox?.connected, pulling: !!window.__ck._pulling }; })(), msgs2: (await window.__ck.backend.all('messages')).filter((m) => m.chat.startsWith('g:')).map((m) => m.text), msgs: (await window.__ck.backend.all('messages')).map((m) => [m.chat.slice(0, 6), m.text.slice(0, 20)]), dom: [...document.querySelectorAll('#messages .bubble')].map((b) => b.textContent.slice(0, 30)), openChat: window.__ck.openChat, hash: location.hash, chats: window.__ck.chatList().map((c) => window.__ck.chatTitle(c)), groups: [...window.__ck.groups.values()].map((g) => g.name), outbox: await window.__ck.pendingCount() })),
    ilse: await ilse.evaluate(async () => ({ hash: location.hash, groups: [...window.__ck.groups.values()].map((g) => [g.name, g.members.length]), outbox: (await window.__ck.backend.all('outbox')).map((o) => [o.type, o.error]) })),
  }, null, 1);
  step('Groep maken');
  if (process.env.DEBUG) {
    ilse.on('console', (m) => console.log('[ilse]', m.text()));
    await ilse.evaluate(() => { const o = window.__ck.createGroup.bind(window.__ck); window.__ck.createGroup = (...a) => { console.log('createGroup ' + new Error().stack.split('\n').slice(2, 5).join(' | ')); return o(...a); }; });
  }
  await ilse.click('#newChat');
  await ilse.click('#dlg [data-act="new-group"]');
  await ilse.fill('#gForm [name="name"]', 'Buurtteam');
  await ilse.check('#gForm input[name="m"]');
  await ilse.click('#gForm button.btn-primary');
  await ilse.waitForFunction(() => document.querySelector('#chatTitle').textContent === 'Buurtteam');
  assert.equal(await ilse.evaluate(() => window.__ck.groups.size), 1, 'precies één groep aangemaakt');
  await ilse.fill('#msgInput', 'Welkom in de groep!');
  await ilse.press('#msgInput', 'Enter');
  await bram.evaluate(() => { location.hash = '#/gesprekken'; });
  await bram.waitForFunction(() => [...document.querySelectorAll('.chat-item .ci-title')].some((t) => t.textContent === 'Buurtteam'), null, { timeout: 10000 });
  await bram.click('.chat-item:has-text("Buurtteam")');
  await bram.waitForFunction(() => [...document.querySelectorAll('#messages .bubble')].some((b) => b.textContent.includes('Welkom in de groep')), null, { timeout: 10000 });
  await bram.fill('#msgInput', 'Leuk! 🎉');
  await bram.press('#msgInput', 'Enter');
  await ilse.waitForFunction(() => [...document.querySelectorAll('#messages .bubble')].some((b) => b.textContent.includes('Leuk!')), null, { timeout: 10000 });
  await ilse.waitForSelector('#messages .msg.me .st-delivered', { timeout: 10000 });
  await shot(ilse, 'laptop-groep');
  await bram.evaluate(() => { location.hash = '#/gesprekken'; });
  await bram.waitForTimeout(300);
  await shot(bram, 'telefoon-gesprekken');
  ok('groepsbericht heen en terug, ✓✓ als iedereen het heeft');

  step('Controleplaatjes en toegankelijkheid');
  await bram.click('.chat-item:has-text("Ilse")');
  await bram.click('#chatInfo');
  await bram.waitForSelector('#dlg .sas');
  await shot(bram, 'telefoon-controleplaatjes');
  await bram.click('#cVerify');
  await bram.waitForFunction(() => document.querySelector('#chatSub').textContent.includes('Geverifieerd'));
  assert.equal(await bram.getAttribute('#messages', 'role'), 'log');
  ok('contact geverifieerd; berichtenlijst is een live-regio voor schermlezers');

  const overflow = await bram.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  assert.ok(overflow, 'niets valt buiten het telefoonscherm');

  assert.deepEqual(errors, [], `fouten in de pagina:\n${errors.join('\n')}`);
  console.log('\nAlles geslaagd ✔');
} catch (e) {
  console.error('\n✗ MISLUKT:', e.message.split('\n')[0]);
  console.error((e.stack || '').split('\n').filter((l) => l.includes('run.mjs')).join('\n'));
  if (process.env.DEBUG && globalThis.__debug) console.error(await globalThis.__debug().catch((x) => x.message));
  if (errors.length) console.error(errors.join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
  await ilseCtx?.close().catch(() => {});
  server.kill();
}
