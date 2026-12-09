import test from 'node:test';
import assert from 'node:assert/strict';
import { startRelay, person, settle, connect, texts } from './helpers.js';
import { Engine, groupChatId } from '../app/js/core/engine.js';
import { MemoryBackend } from '../app/js/core/store.js';

let relay;
test.before(async () => { relay = await startRelay(); });
test.after(() => relay.stop());

test('uitnodigen en 1-op-1 chatten, met bezorgbevestiging', async () => {
  const ilse = await person(relay.url, 'Ilse');
  const bram = await person(relay.url, 'Bram');
  await connect(ilse, bram);
  assert.equal(ilse.people.get(bram.me)?.isContact, true, 'Ilse kent Bram');
  assert.equal(bram.people.get(ilse.me)?.isContact, true, 'Bram kent Ilse');

  const m = await bram.sendMessage(ilse.me, 'Hoi Ilse!');
  assert.equal(m.status, 'pending');
  await settle(ilse, bram);
  assert.deepEqual(await texts(ilse, bram.me), ['Hoi Ilse!']);
  assert.equal(ilse.chats.get(bram.me).unread, 1);
  const sent = (await bram.messages(ilse.me))[0];
  assert.equal(sent.status, 'delivered', 'Bram ziet ✓✓');
  await ilse.sendMessage(bram.me, 'Hoi Bram 👋');
  await settle(ilse, bram);
  assert.deepEqual(await texts(bram, ilse.me), ['Hoi Ilse!', 'Hoi Bram 👋']);
});

test('offline: bericht wacht op het doorgeefluik tot de ontvanger het ophaalt', async () => {
  const a = await person(relay.url, 'A');
  const b = await person(relay.url, 'B');
  await connect(a, b);
  await a.sendMessage(b.me, 'terwijl jij offline was');
  await a.flushOutbox(); // B haalt nog niets op
  const sent = (await a.messages(b.me))[0];
  assert.equal(sent.status, 'sent', '✓ = in de brievenbus van B');
  assert.deepEqual(await texts(b, a.me), []);
  await b.pull(); // B komt online
  assert.deepEqual(await texts(b, a.me), ['terwijl jij offline was']);
  // Na ophalen is het van het doorgeefluik verwijderd
  const { MailboxClient } = await import('../app/js/core/mailbox.js');
  const left = await new MailboxClient(b.device).list(0);
  assert.equal(left.messages.length, 0);
});

test('het doorgeefluik kan niets lezen en vreemden worden genegeerd', async () => {
  const a = await person(relay.url, 'A');
  const b = await person(relay.url, 'B');
  const eve = await person(relay.url, 'Eve');
  await connect(a, b);
  await a.sendMessage(b.me, 'geheim plan');
  await a.flushOutbox();
  const { readFileSync } = await import('node:fs');
  await new Promise((r) => setTimeout(r, 1300)); // opslag wordt na 1 s weggeschreven
  const disk = readFileSync(`${relay.data}/boxes.json`, 'utf8');
  assert.ok(!disk.includes('geheim plan'), 'geen leesbare tekst op de server');
  // Eve kent het adres van B's brievenbus en stuurt iets: B negeert het (geen contact, geen uitnodiging)
  eve.people.set(b.me, { ...b.profile(), isContact: true });
  await eve.sendMessage(b.me, 'spam');
  await settle(a, b, eve);
  assert.deepEqual(await texts(b, a.me), ['geheim plan']);
  assert.equal(b.chats.has(eve.me), false);
});

test('groepen: aanmaken, chatten met leden die elkaar niet kennen, verlaten', async () => {
  const ilse = await person(relay.url, 'Ilse');
  const bram = await person(relay.url, 'Bram');
  const sara = await person(relay.url, 'Sara');
  await connect(ilse, bram);
  await connect(ilse, sara);
  const g = await ilse.createGroup('Buurtteam', [bram.me, sara.me]);
  await settle(ilse, bram, sara);
  const chat = groupChatId(g.id);
  assert.equal(bram.group(g.id).name, 'Buurtteam');
  await sara.sendMessage(chat, 'Wie neemt koffie mee?'); // Sara kent Bram niet als contact
  await settle(ilse, bram, sara);
  assert.deepEqual(await texts(bram, chat), ['Wie neemt koffie mee?']);
  assert.deepEqual(await texts(ilse, chat), ['Wie neemt koffie mee?']);
  assert.equal((await sara.messages(chat))[0].status, 'delivered', 'pas ✓✓ als iedereen het heeft');
  await bram.leaveGroup(g.id);
  await settle(ilse, bram, sara);
  assert.deepEqual(ilse.group(g.id).members.sort(), [ilse.me, sara.me].sort());
  await assert.rejects(bram.sendMessage(chat, 'nog iets?'), /geen lid/);
  await ilse.renameGroup(g.id, 'Buurtteam Oost');
  await settle(ilse, bram, sara);
  assert.equal(sara.group(g.id).name, 'Buurtteam Oost');
});

test('eigen tweede apparaat koppelen: krijgt alles, en blijft daarna bij', async () => {
  const phone = await person(relay.url, 'Ilse', 'Telefoon');
  const bram = await person(relay.url, 'Bram');
  await connect(phone, bram);
  await bram.sendMessage(phone.me, 'eerste bericht');
  await settle(phone, bram);

  const laptop = await Engine.open(new MemoryBackend());
  const session = await phone.startPairing();
  const requested = new Promise((r) => session.addEventListener('request', (e) => r(e.detail), { once: true }));
  const { sas } = await laptop.joinWithCode(session.code, { deviceName: 'Laptop', platform: 'test' });
  await session.poll();
  const req = await requested;
  assert.deepEqual(req.sas, sas, 'beide schermen tonen dezelfde plaatjes');
  await session.approve();
  await laptop.confirmJoin();
  await laptop.pull();
  assert.equal(laptop.me, phone.me, 'zelfde account');
  assert.deepEqual(await texts(laptop, bram.me), ['eerste bericht'], 'geschiedenis is meegekomen');
  await settle(phone, bram, laptop);
  assert.equal(bram.people.get(phone.me).devices.length, 2, 'Bram weet van het nieuwe apparaat');

  await bram.sendMessage(phone.me, 'naar al je apparaten');
  await settle(phone, bram, laptop);
  assert.deepEqual(await texts(laptop, bram.me), ['eerste bericht', 'naar al je apparaten']);
  await laptop.sendMessage(bram.me, 'vanaf de laptop');
  await settle(phone, bram, laptop);
  assert.deepEqual(await texts(phone, bram.me), ['eerste bericht', 'naar al je apparaten', 'vanaf de laptop'], 'telefoon ziet ook wat de laptop stuurde');
  await phone.markRead(bram.me);
  await settle(phone, laptop);
  assert.equal(laptop.chats.get(bram.me).unread, 0, 'gelezen op de telefoon = gelezen op de laptop');

  // Laptop kwijt: verwijderen, daarna krijgt hij niets meer
  await phone.removeDevice(laptop.device.id);
  await settle(phone, bram, laptop);
  await bram.sendMessage(phone.me, 'na verwijderen');
  await settle(phone, bram, laptop);
  assert.ok(!(await texts(laptop, bram.me)).includes('na verwijderen'));
  assert.ok((await texts(phone, bram.me)).includes('na verwijderen'));
});

test('uitnodiging is maar één keer bruikbaar en niet je eigen', async () => {
  const a = await person(relay.url, 'A');
  const b = await person(relay.url, 'B');
  const c = await person(relay.url, 'C');
  const { link } = await a.createInvite('https://voorbeeld.nl/');
  await assert.rejects(a.acceptInvite(link), /eigen uitnodiging/);
  await b.acceptInvite(link);
  await settle(a, b);
  await c.acceptInvite(link);
  await settle(a, c);
  assert.equal(a.people.get(b.me)?.isContact, true);
  assert.equal(a.people.get(c.me)?.isContact ?? false, false, 'tweede gebruik wordt genegeerd');
  assert.throws(() => Engine.parseInvite('https://x/#c=kapot'), /geldige|onvolledig/);
});

test('melding van nieuwe post tijdens het afronden van een ophaalronde gaat niet verloren', async () => {
  const a = await person(relay.url, 'A');
  const b = await person(relay.url, 'B');
  await connect(a, b);
  // Nagebootst: B is bezig met ophalen; precies als de ronde klaar is komt er een melding.
  const { MailboxClient } = await import('../app/js/core/mailbox.js');
  const realList = MailboxClient.prototype.list;
  let calls = 0;
  MailboxClient.prototype.list = async function list(after) {
    const r = await realList.call(this, after);
    calls++;
    if (calls === 1) {
      // Terwijl B's eerste ronde loopt, stuurt A iets en komt de melding "te laat" binnen.
      await a.sendMessage(b.me, 'net op tijd?');
      await a.flushOutbox();
      setTimeout(() => b.pull(), 0);
    }
    return r;
  };
  try {
    await b.pull();
    await new Promise((r) => setTimeout(r, 300));
    await (b._pulling || Promise.resolve());
  } finally {
    MailboxClient.prototype.list = realList;
  }
  assert.ok((await b.messages(a.me)).some((m) => m.text === 'net op tijd?'));
});
