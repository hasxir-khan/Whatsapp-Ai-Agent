// Synthetic ingress and actual customer-facing sends, not logical reply counts.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import JSZip from 'jszip';
import { isolate } from '../platform/tests/isolate.js';
const dir = isolate(),
  owner = '447700900992';
Object.assign(process.env, {
  PLATFORM_ENABLED: '0',
  MY_NUMBER: owner,
  HANDOFF_MINUTES: '45',
  GROQ_API_KEY: 'fixture',
  VOICE_REPLY_MODE: 'off',
  REPLY_TIMING: 'true',
  REPLY_TARGET_MIN_MS: '1',
  REPLY_TARGET_MAX_MS: '5',
  TYPING_MIN_MS: '1',
  TYPING_MAX_MS: '5',
  HOLDING_AFTER_MS: '25',
  DEBOUNCE_MS: '1',
  NOTIFY_NEW_CHATS: 'false',
  DEFER_QUIET_HOURS: 'false',
});
const { config } = await import('../src/config/env.js');
const db = await import('../src/utils/db.js');
await db.initDB();
const { handleIncoming, drainBatches, flushDuePending } = await import('../src/handlers/messageHandler.js');
const { handleOwnerCommand } = await import('../src/handlers/ownerCommands.js');
const { accuracyReport, accuracySection } = await import('../src/services/accuracy.js');
const { __setFetch } = await import('../src/core/llm.js');
const { respondPolicy, responseDenial, responseState, outboundDenial, recordManual } = await import(
  '../src/services/respond.js'
);
const { withReplyTurn, wireTransport } = await import('../src/services/replyDelivery.js');
const { sendReliable, flushOutbox } = await import('../src/services/outbox.js');
const { inboxReply, inboxRelease, inboxThread, inboxChats } = await import('../src/services/liveInbox.js');
const { BaileysTransport } = await import('../src/transport/baileys.js');
const { CloudTransport } = await import('../src/transport/cloud.js');
const { extractText } = await import('../src/services/documents.js');
const { ingestUrl, ingestText } = await import('../src/services/knowledge.js');
const { DOCUMENT_BYTES } = await import('../src/services/documentLimits.js');
const jid = (n) => `${n}@s.whatsapp.net`;
const sock = () => ({
  wire: [],
  downloads: 0,
  can: () => false,
  async sendMessage(to, p) {
    const key = { id: randomUUID() };
    this.wire.push({ to, p, key });
    return { key };
  },
  async getMedia() {
    this.downloads++;
    throw Error('no fixture audio');
  },
});
const input = (s, n, fields, now) =>
  handleIncoming(s, { number: n, chat: jid(n), kind: 'text', id: randomUUID(), ...fields }, { now });
const model = (text) => Response.json({ choices: [{ message: { content: text } }] });
const start = new Date('2026-11-17T12:00:00Z');
const later = (minutes, from = start) => new Date(+from + minutes * 60000);
const allEvents = (type, n) => db.all('SELECT * FROM events WHERE type=? AND number=?', [type, n]);
const src = globalThis.fetch;
let modelCalls;
beforeEach(() => {
  db.run('DELETE FROM events'); // each dashboard assertion sees only this scenario
  modelCalls = 0;
  __setFetch(async () => {
    modelCalls++;
    return model('Which cake would you like?');
  });
  globalThis.fetch = src;
  config.owner.profile.business = { name: 'Fixture Bakery', type: 'bakery', languages: ['en'] };
  config.owner.profile.features = {};
  config.owner.profile.owner = { team: [], friends: [] };
});
after(() => {
  globalThis.fetch = src;
  __setFetch(src);
  db.saveDB(true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('7: flowing text, DOCX page metadata/breaks and expanded XML all have limits, including a tenant with tighter owner imports', async () => {
  config.owner.profile.business.knowledgeImport = { maxPages: 8, maxMiB: 4 };
  const zip = async (body, pages) => {
    const z = new JSZip();
    z.file(
      'word/document.xml',
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    );
    if (pages) z.file('docProps/app.xml', `<Properties><Pages>${pages}</Pages></Properties>`);
    return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  };
  const cake = '<w:p><w:r><w:t>Birthday cake order</w:t></w:r></w:p>';
  for (const b of [await zip(cake, 9), await zip(cake + '<w:br w:type="page"/>'.repeat(8))])
    await assert.rejects(extractText(b, { fileName: 'order.docx' }), /page_limit/);
  assert.match(await extractText(await zip(cake, 1), { fileName: 'order.docx' }), /Birthday cake order/);
  const expanded = await zip(' '.repeat(DOCUMENT_BYTES) + cake);
  assert.ok(expanded.length < DOCUMENT_BYTES);
  await assert.rejects(extractText(expanded, { fileName: 'order.docx' }), /byte_limit/);
  for (const text of ['f'.repeat(24001), Array(9).fill('x').join('\f'), Array(481).fill('a').join('\n')]) {
    await assert.rejects(extractText(Buffer.from(text), { fileName: 'book.txt' }), /page_limit/);
    assert.throws(() => ingestText(text), /page_limit/);
  }
  // False Content-Length and a never-ending web source: cancel on the first
  // over-budget chunk, before decoding text, storing knowledge or calling AI.
  let cancelled = false,
    reads = 0;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        pull(c) {
          reads++;
          c.enqueue(Buffer.alloc(65536));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { 'content-length': '1', 'content-type': 'text/html' } },
    );
  await assert.rejects(ingestUrl('https://fixture.invalid/book'), /byte_limit/);
  assert.ok(cancelled && reads <= 67);
  globalThis.fetch = async () =>
    new Response(await zip(cake, 10), {
      headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    });
  await assert.rejects(ingestUrl('https://fixture.invalid/order.docx'), /page_limit/);
  assert.equal(db.get("SELECT 1 FROM knowledge WHERE source LIKE 'url:https://fixture.invalid/%'"), null);
});

test('7: an incidental product word does not turn a story into an order; a receipt and an actual cake brief stay in scope', async () => {
  const { documentInScope, mediaInScope } = await import('../src/core/scope.js');
  assert.equal(documentInScope('The children ate cake and looked out at the stars.'), false);
  assert.equal(documentInScope('Chapter One: How the bakery filled its first order.'), false);
  assert.equal(documentInScope('Project brief: geology of the moon'), false);
  assert.equal(documentInScope('Order: one birthday cake for twelve guests'), true);
  assert.equal(documentInScope('Payment receipt: total paid 2500 PKR'), true);
  assert.equal(documentInScope('Transfer complete. Paid Rs 2500. TID 123456.'), true);
  assert.equal(mediaInScope('A dog in the park.', 'Fixture Bakery!'), false);
  assert.equal(mediaInScope('A dog in the park.', 'Could you put this on my cake?'), true);
});

test('10: synthetic linked-device owner send → 50 minutes → voice is silent before download, receipts, traffic, memory and model; expires at 24h', async () => {
  const s = sock(),
    n = '447700900401';
  await input(s, n, { fromMe: true, text: 'I will answer myself' }, start);
  const ownerTurns = db.countMessages(n);
  assert.equal(db.getContact(n).last_manual_at, start.toISOString());
  assert.equal(responseState(n, later(50)).pausedUntil, later(1440).toISOString());
  await input(s, n, { kind: 'voice', seconds: 4 }, later(50));
  await input(s, n, { text: 'stop' }, later(1439));
  assert.ok(await drainBatches());
  assert.equal(s.downloads, 0);
  assert.equal(s.wire.length, 0);
  assert.equal(modelCalls, 0);
  assert.equal(db.countMessages(n), ownerTurns);
  assert.equal(allEvents('traffic_in', n).length, 0);
  // Verify the marker from disk in a fresh process, not just this worker's RAM.
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {initDB} from './src/utils/db.js';import {responseDenial} from './src/services/respond.js';await initDB({readOnly:true});console.log(responseDenial('${n}', ${+later(50)}));`,
    ],
    { encoding: 'utf8', timeout: 12000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /recent_owner/);
  await input(s, n, { text: 'stop' }, later(1440));
  assert.equal(s.wire.length, 1);
  assert.equal(db.isOptedOut(n), true);
});

// The private owner views must agree at the same instant, including when a
// timer expires without a new message and when there is no finite release.
async function checkViews(n, now, expectedReason, until) {
  const { chatResponseStatus } = await import('../src/server.js');
  const state = responseState(n, now);
  assert.equal(state.reason, expectedReason);
  assert.equal(state.pausedUntil, until?.toISOString() ?? null);
  assert.equal(outboundDenial(jid(n), { now, customer: true }), state.denial);
  for (const row of [
    inboxChats({ now }).find((r) => r.number === n),
    inboxThread(n, { now }).contact,
    chatResponseStatus(now).find((r) => r.number === n),
  ]) {
    assert.equal(row.pauseNote, state.pauseNote);
    assert.equal(row.paused, !!state.denial);
    assert.equal(row.pausedUntil, state.pausedUntil);
  }
  const view = sock();
  await handleOwnerCommand(view, jid(owner), `.contact ${n}`, owner, { now });
  assert.ok(view.wire[0].p.caption.includes(state.pauseNote));
  assert.deepEqual(JSON.parse(view.wire[0].p.document).contact.response, state);
  return state;
}

test('customer writes first → owner answers → quiet at +44, answers at +45; evidence survives history pruning', async () => {
  const n = '447700900510',
    s = sock();
  await input(s, n, { text: 'Hello, can I order a cake?' }, later(-10));
  await drainBatches();
  assert.equal(s.wire.filter((m) => m.to === jid(n)).length, 1);
  assert.equal(db.getContact(n).first_turn, 'user');
  assert.equal(db.getContact(n).first_turn_at, later(-10).toISOString());
  db.run('DELETE FROM messages WHERE number=?', [n]); // data minimisation must not reclassify the chat
  await input(s, n, { fromMe: true, text: 'Let me check for you.' }, start);
  await input(s, n, { kind: 'voice', seconds: 4 }, later(44));
  assert.equal(s.downloads, 0);
  assert.equal(s.wire.filter((m) => m.to === jid(n)).length, 1);
  assert.match(
    (await checkViews(n, later(44), 'known customer', later(45))).pauseNote,
    /Release now: .resume/,
  );
  await input(s, n, { text: '?' }, later(45));
  assert.ok(await drainBatches());
  assert.equal(s.wire.filter((m) => m.to === jid(n)).length, 2);
  await checkViews(n, later(50), 'known customer', null);
});

test('a customer’s delayed manual echo retires held work but keeps a fresh post-handoff turn', async () => {
  const n = '447700900518';
  db.upsertContact(n, { jid: jid(n) });
  db.saveMessage(n, 'user', 'Synthetic initial request', 'text', null, later(-5));
  for (const m of [-1, 20, 49])
    db.run("INSERT INTO outbox(jid, status,created_at) VALUES (?,'held',?)", [
      jid(n),
      later(m).toISOString(),
    ]);
  db.savePending(n, { jid: jid(n), text: 'old' }, later(60).toISOString());
  db.run('UPDATE pending SET created_at=? WHERE number=?', [later(-1).toISOString(), n]);
  recordManual(n, jid(n), start, later(50));
  assert.equal(responseDenial(n, later(50)), null);
  assert.equal(db.getPending(n), null);
  assert.deepEqual(db.all('SELECT created_at FROM outbox WHERE jid=?', [jid(n)]), [
    { created_at: later(49).toISOString() },
  ]);
});

test('owner-first → +50 voice: no download/model/send → .customer → next inbound answered; .personal restores long protection', async () => {
  const n = '447700900511',
    s = sock();
  // Neither an address-book row, a label, nor an expired short pause is an inbound.
  db.upsertContact(n, { jid: jid(n), category: 'client' });
  const cmd = (text, now) => handleOwnerCommand(s, jid(owner), text, owner, { now });
  await input(s, n, { fromMe: true, text: 'I will handle this.' }, start);
  db.setContactPaused(n, later(45).toISOString());
  await input(s, n, { kind: 'voice', seconds: 3 }, later(50));
  await drainBatches();
  assert.deepEqual([s.downloads, modelCalls, s.wire.length], [0, 0, 0]);
  assert.match(
    (await checkViews(n, later(50), 'owner-first unknown', later(1440))).pauseNote,
    /mark .customer/,
  );
  assert.equal(inboxRelease(n, { now: later(50) }).paused, true);
  assert.match((await cmd(`.customer ${n}`, later(50))).reply, /No active chat pause/);
  await input(s, n, { text: '?' }, later(51));
  assert.ok(await drainBatches());
  assert.equal(s.wire.filter((m) => m.to === jid(n)).length, 1);
  const again = later(52);
  await cmd(`.personal ${n}`, again);
  await checkViews(n, again, 'marked personal', later(1440, again));
  assert.match((await cmd(`.resume ${n}`, again)).reply, /personal protection/);
  await input(s, n, { text: '?' }, later(1439, again));
  assert.equal(s.wire.filter((m) => m.to === jid(n)).length, 1);
  assert.equal(responseDenial(n, later(1440, again)), null);
});

test('business records and allowlisted tests use the configured short timer; personal marks and hard rosters have distinct effects', async () => {
  const s = sock(),
    b = config.owner.profile.business,
    old = config.behavior.handoffMinutes;
  config.behavior.handoffMinutes = 90;
  try {
    const fixtures = [
      ['INSERT INTO leads(number) VALUES (?)', (n) => n],
      ['INSERT INTO orders(chat) VALUES (?)', jid],
      ['INSERT INTO bookings(chat) VALUES (?)', (n) => n],
      ["INSERT INTO decision_requests(type,contact) VALUES ('payment',?)", (n) => n],
      ['INSERT INTO payment_proofs(contact) VALUES (?)', (n) => n],
    ];
    for (const [i, [sql, id]] of fixtures.entries()) {
      const n = String(447700900520 + i);
      recordManual(n, jid(n), start);
      db.run(sql, [id(n)]);
      await checkViews(n, later(89), 'known customer', later(90));
      assert.equal(responseDenial(n, later(90)), null);
      assert.equal(inboxRelease(n, { now: later(20) }).paused, false);
      recordManual(n, jid(n), later(21));
      assert.equal(responseState(n, later(22)).pausedUntil, later(111).toISOString());
    }
    const n = '447700900525';
    recordManual(n, jid(n), start);
    b.respond = { ownerFirstUnknown: 'handoff' };
    await checkViews(n, later(89), 'owner-first unknown', later(90));
    b.respond = { mode: 'all', allowlist: [n] };
    await checkViews(n, later(89), 'allowlisted', later(90));
    config.owner.profile.owner.friends = [n];
    b.respond = { mode: 'all' };
    await checkViews(n, later(90), 'listed friend', later(1440));
    for (const [rule, reason] of [
      [{ mode: 'not_friends', allowlist: [n] }, 'friend'],
      [{ mode: 'allowlist' }, 'not_allowlisted'],
    ]) {
      b.respond = rule;
      for (const mark of ['customer', 'personal']) {
        const r = await handleOwnerCommand(s, jid(owner), `.${mark} ${n}`, owner, { now: start });
        assert.match(r.reply, /No automatic release/);
        await checkViews(n, later(1441), reason, null);
        await input(s, n, { kind: 'voice' }, later(1441));
        await input(s, n, { text: 'stop' }, later(1441));
      }
    }
    assert.deepEqual([s.wire.length, s.downloads, modelCalls], [0, 0, 0]);
    const teammate = '447700900526';
    config.owner.profile.owner.team = [{ number: teammate, role: 'admin' }];
    for (const mark of ['personal', 'customer'])
      assert.match(
        (await handleOwnerCommand(s, jid(teammate), `.${mark} ${n}`, teammate)).reply,
        /owner-only/,
      );
    const { setPath } = await import('../src/services/profile.js');
    assert.throws(() => setPath('business.respond.ownerFirstUnknown', 'sometimes'), /protect or handoff/);
    b.respond = { ownerFirstUnknown: 'sometimes' };
    assert.equal(responseDenial(n, later(2000)), 'unknown_contact_or_policy');
  } finally {
    config.behavior.handoffMinutes = old;
  }
});

test('10: strict roster modes, normalized local/device/alternate numbers; no lease handover or early control acknowledgement for a protected phone', async () => {
  const s = sock(),
    n = '923001234577',
    other = '447700900403';
  config.owner.profile.owner.friends = [{ number: '0300-1234577' }];
  const b = config.owner.profile.business;
  b.respond = { mode: 'not_friends' };
  const msg = {
    key: { id: randomUUID(), remoteJid: '7712345678@lid', remoteJidAlt: `${n}:5@s.whatsapp.net` },
    message: { conversation: 'stop' },
  };
  await handleIncoming(s, msg);
  await input(s, '0300-1234577', { kind: 'image' });
  assert.equal(db.getContact(n), null);
  assert.equal(db.isOptedOut(n), false);
  await input(s, other, { text: 'stop' });
  assert.equal(s.wire.length, 1);
  b.respond = { mode: 'allowlist', allowlist: ['+92 (300) 123-4577'] };
  await input(s, other, { text: 'start' });
  assert.equal(s.wire.length, 1);
  await handleIncoming(s, { ...msg, key: { ...msg.key, id: randomUUID() } });
  assert.equal(s.wire.length, 2);
  assert.equal(db.isOptedOut(n), true);
  b.respond = { mode: 'allowlist', allowlist: [] };
  const billing = {
    slug: 'guard',
    at: start.toISOString(),
    expires: later(120).toISOString(),
    until: later(120).toISOString(),
    canRun: false,
    pausedReply: true,
  };
  fs.writeFileSync(path.join(process.env.DATA_DIR, 'billing-lease.json'), JSON.stringify(billing));
  Object.assign(process.env, { TENANT: 'guard', TENANT_BILLING: '1', TENANT_METER_KEY: 'fixture' });
  try {
    await input(s, n, { text: '?' }, later(10));
    await input(s, n, { fromMe: true, text: 'Private phrase not for learning.' }, later(11));
    assert.equal(db.getContact(n).last_manual_at, later(11).toISOString());
    assert.ok(!db.getMessages(n, 30).some((m) => m.content.includes('not for learning')));
    assert.equal(s.wire.length, 2);
    assert.equal(s.downloads, 0);
    assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name='billing_counts'"), null);
  } finally {
    delete process.env.TENANT_BILLING;
    delete process.env.TENANT;
    delete process.env.TENANT_METER_KEY;
  }
  for (const rule of [
    { mode: 'friends' },
    { allowlist: '*' },
    { allowlist: ['no' + n] },
    { ownerSilenceHours: -1 },
  ]) {
    b.respond = rule;
    assert.ok(respondPolicy().errors.length);
    assert.ok(responseDenial(n));
  }
});

test('10: live inbox and its echo count as one human turn; custom silence survives release and cancels due or in-flight sends', async () => {
  const n = '447700900405',
    s = sock();
  s.can = () => true;
  const now = new Date();
  db.upsertContact(n, { jid: jid(n) });
  config.owner.profile.features.liveInbox = true;
  config.owner.profile.business.respond = { mode: 'all', ownerSilenceHours: 2 };
  await sendReliable(
    {
      sendMessage: async () => {
        throw Error('socket closed');
      },
    },
    jid(n),
    { text: 'old queued answer' },
  );
  const done = await inboxReply({ number: n, text: 'Human here.', transport: s, now, pause: false });
  assert.equal(done.ok, true);
  await input(s, n, { fromMe: true, text: 'Human here.', id: s.wire[0].key.id }, now);
  inboxRelease(n);
  assert.equal(responseDenial(n, later(119, now)), 'recent_owner');
  assert.equal(responseDenial(n, later(120, now)), null);
  assert.equal(db.getMessages(n).filter((m) => m.role === 'owner').length, 1);
  db.savePending(
    n,
    { jid: jid(n), kind: 'text', text: 'old quiet-hours turn' },
    later(-5, now).toISOString(),
  );
  await flushDuePending(s);
  await flushOutbox(s);
  await drainBatches();
  assert.equal(db.dueOutbox().length, 0);
  assert.equal(s.wire.length, 1);
  assert.equal(modelCalls, 0);
  const n2 = '447700900406';
  let entered, finish;
  const started = new Promise((r) => {
    entered = r;
  });
  const draft = new Promise((r) => {
    finish = r;
  });
  __setFetch(async () => {
    entered();
    await draft;
    return model('Which cake would you like?');
  });
  await input(s, n2, { text: '?' });
  await started;
  await input(s, n2, { fromMe: true, text: 'Taking over now.' });
  finish();
  assert.ok(await drainBatches());
  assert.equal(s.wire.filter((m) => m.to === jid(n2)).length, 0);
});

test('10: .contact shows scoped data privately, .forget <number> erases in one owner action with the optional privacy flag off', async () => {
  const n = '447700900407',
    other = '447700900408',
    teammate = '447700900409',
    s = sock();
  config.owner.profile.owner.team = [{ number: teammate, name: 'Helper', role: 'admin' }];
  for (const who of [n, other]) db.upsertContact(who, { jid: jid(who) });
  db.saveMessage(n, 'user', 'Synthetic birthday order');
  db.saveMessage(other, 'user', 'Separate private order');
  for (const cmd of ['contact', 'forget']) {
    assert.match((await handleOwnerCommand(s, jid(teammate), `.${cmd} ${n}`, teammate)).reply, /owner-only/);
    assert.match((await handleOwnerCommand(s, jid(n), `.${cmd} ${n}`, owner)).reply, /Message yourself/);
  }
  assert.equal(s.wire.length, 0);
  const cmd = (text) => handleOwnerCommand(s, jid(owner), text, owner);
  await cmd(`.contact ${n}`);
  assert.equal(s.wire.length, 1);
  assert.equal(s.wire[0].to, jid(owner));
  assert.match(s.wire[0].p.document.toString(), /Synthetic birthday order/);
  assert.doesNotMatch(s.wire[0].p.document.toString(), /Separate private/);
  assert.match(s.wire[0].p.caption, new RegExp(`\\.forget ${n}`));
  assert.match((await cmd(`.forget bad${n}`)).reply, /Nothing was deleted/);
  assert.match((await cmd(`.forget ${owner}`)).reply, /own number/);
  assert.match((await cmd(`.forget ${n}`)).reply, /Forgot/);
  assert.equal(db.isForgotten(n), true);
  await cmd(`.customer ${n}`);
  assert.ok(!inboxChats().some((row) => row.number === n));
  const { chatResponseStatus } = await import('../src/server.js');
  assert.ok(!chatResponseStatus().some((row) => row.number === n));
  assert.equal(db.countMessages(n), 0);
  assert.equal(db.countMessages(other), 1);
  await input(s, n, { kind: 'voice' });
  assert.equal(s.downloads, 0);
  assert.equal(s.wire.length, 1);
});

test('11: one slow ? with a doubled model question → one physical reply, one sentence, one blocked extra on the dashboard', async () => {
  const n = '447700900410',
    s = sock();
  const f = 'Which cake would you like to order?';
  __setFetch(async () => {
    await new Promise((r) => setTimeout(r, 90));
    return model(`${f} ${f}`);
  });
  const incoming = { text: '?', id: randomUUID() };
  await Promise.all([input(s, n, incoming), input(s, n, incoming)]);
  assert.ok(await drainBatches());
  assert.deepEqual(
    s.wire.map((m) => [m.to, m.p.text]),
    [[jid(n), f]],
  );
  assert.deepEqual(
    allEvents('duplicate_reply_blocked', n).map((e) => JSON.parse(e.detail).reason),
    ['slow_holding'],
  );
  const report = accuracyReport({ days: 1 });
  assert.equal(report.metrics.find((m) => m.key === 'doubleRepliesBlocked').count, 1);
  assert.equal(
    report.weekly.reduce((n, w) => n + w.doubleRepliesBlocked, 0),
    1,
  );
  assert.match(accuracySection(report), /Second replies blocked before sending<\/td><td>1<\/td>/);
});

test('11: parallel and interleaved attempts below say() cannot spend a turn twice, including native sockets and Cloud posts', async () => {
  for (const [i, kind] of ['raw', 'baileys', 'cloud'].entries()) {
    const n = String(447700900420 + i),
      s = sock();
    let t;
    if (kind === 'raw') t = wireTransport(s);
    else if (kind === 'baileys') t = BaileysTransport.wrap(s);
    else {
      t = new CloudTransport({ token: 'fixture', phoneId: 'fixture' });
      t.windowOpen = () => true;
      t.graph = async (_p, { body }) => {
        s.wire.push({ to: body.to, p: body });
        return { messages: [{ id: randomUUID() }] };
      };
    }
    const turn = (id, f) => withReplyTurn({ number: n, jid: jid(n), ids: [id] }, f);
    const send = (text) => t.sendMessage(jid(n), { text });
    const [a, b] = await Promise.all([turn('A', () => send('first')), turn('A', () => send('racing'))]);
    assert.ok(a.key?.id && b.blocked);
    await turn('B', () => send('separate question'));
    assert.ok((await turn('A', () => send('stale retry'))).blocked);
    await turn('A', () => t.sendMessage(jid(owner), { text: 'Operator notice' }));
    assert.equal(s.wire.length, 3);
    assert.equal(allEvents('duplicate_reply_blocked', n).length, 2);
  }
});

test('10: doctor compares the actual linked device / signed Cloud display phone, not pairing config or the Graph phone-id', async () => {
  const { markSessionConnected } = await import('../src/utils/sessionBackup.js');
  const file = path.join(process.env.CONFIG_DIR, 'owner.json');
  const write = (mode) =>
    fs.writeFileSync(file, JSON.stringify({ business: { name: 'Fixture Bakery', respond: { mode } } }));
  const doctor = (env = {}) =>
    spawnSync(process.execPath, ['scripts/doctor.js', 'business'], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 15000,
    });
  const warning = /connected WhatsApp number is also the owner number/;
  write('all');
  markSessionConnected(undefined, { user: `${owner}:7@s.whatsapp.net` });
  const diagnostics = doctor().stdout;
  assert.match(diagnostics, warning);
  assert.match(diagnostics, /known customers and allowlisted tests get a 45-minute hand-off/);
  assert.match(diagnostics, /listed friends.*24 hours/);
  assert.match(diagnostics, /unknown you message first gets the same personal protection/);
  write('not_friends');
  assert.doesNotMatch(doctor().stdout, warning);
  write('all');
  markSessionConnected(undefined, { user: '447700900431:3@s.whatsapp.net' });
  assert.doesNotMatch(doctor({ PAIRING_NUMBER: owner }).stdout, warning);
  const phoneId = '1000001234567';
  const cloud = new CloudTransport({ phoneId, appSecret: 'fixture' });
  const rawBody = JSON.stringify({
    entry: [
      { changes: [{ value: { metadata: { phone_number_id: phoneId, display_phone_number: '+' + owner } } }] },
    ],
  });
  const signature = 'sha256=' + createHmac('sha256', 'fixture').update(rawBody).digest('hex');
  assert.equal((await cloud.handleWebhook({ rawBody, signature })).status, 200);
  db.saveDB(true);
  assert.match(doctor({ TRANSPORT: 'cloud', CLOUD_PHONE_ID: phoneId }).stdout, warning);
  assert.doesNotMatch(doctor({ TRANSPORT: 'cloud', CLOUD_PHONE_ID: owner }).stdout, warning);
  write('typo');
  const bad = doctor();
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /business.respond.mode must be/);
});

test('10: older linked-device manual sends and signed Cloud app echoes protect their actual recipient, not an echo or delivery receipt', async () => {
  const { noteManualBacklog } = await import('../src/transport/baileys.js');
  const [n, other] = ['447700900432', '447700900433'];
  const stamp = Math.floor(+start / 1000);
  const m = {
    key: { id: 'manual', fromMe: true, remoteJid: jid(n) },
    messageTimestamp: stamp,
    message: { conversation: 'Personal fixture' },
  };
  noteManualBacklog(m, 'append', +later(50));
  assert.equal(db.getContact(n).last_manual_at, start.toISOString());
  assert.equal(db.countMessages(n), 0);
  const native = BaileysTransport.wrap(sock());
  const sent = await native.sendMessage(jid(other), { audio: Buffer.from('fixture') });
  const { knownWireId } = await import('../src/services/traffic.js');
  assert.equal(knownWireId(other, sent.key.id), true);
  noteManualBacklog(
    { ...m, key: { ...m.key, remoteJid: jid(other), id: sent.key.id } },
    'append',
    +later(50),
  );
  assert.equal(db.getContact(other), null);

  const cloud = new CloudTransport({ appSecret: 'fixture', phoneId: 'biz', now: () => +later(50) });
  const post = async (change) => {
    const rawBody = JSON.stringify({ entry: [{ changes: [change] }] });
    const signature = 'sha256=' + createHmac('sha256', 'fixture').update(rawBody).digest('hex');
    assert.equal((await cloud.handleWebhook({ rawBody, signature })).status, 200);
  };
  const echo = (phoneId, id = 'app-manual') => ({
    field: 'smb_message_echoes',
    value: {
      metadata: { phone_number_id: phoneId },
      message_echoes: [{ id, to: other, timestamp: stamp, type: 'text', text: { body: 'Private phrase' } }],
    },
  });
  await post(echo('another-tenant'));
  assert.equal(db.getContact(other), null);
  db.cloudTrack({ waId: 'api-out', number: other, kind: 'text' });
  await post(echo('biz', 'api-out'));
  assert.equal(db.getContact(other), null);
  await post(echo('biz'));
  await post(echo('biz'));
  assert.equal(db.getContact(other).last_manual_at, start.toISOString());
  assert.equal(db.countMessages(other), 0);
  assert.equal(
    cloud.parseWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { from: other, id: 'voice', type: 'audio', audio: { voice: true, id: 'no-download' } },
                ],
              },
            },
          ],
        },
      ],
    }).messages.length,
    0,
  );
  assert.equal(cloud.windowOpen(other), false);
});

test('11: one reservation across a held Cloud row, concurrent retry and lost acknowledgement; no queued fallback after uncertain delivery', async () => {
  const n = '447700900434',
    to = jid(n),
    wire = [];
  const cloud = new CloudTransport({ token: 'fixture', phoneId: 'fixture' });
  let open = false;
  cloud.windowOpen = () => open;
  cloud.warn = async () => {};
  cloud.graph = async (_p, { body }) => {
    wire.push(body);
    return { messages: [{ id: randomUUID() }] };
  };
  const turn = (id, f) => withReplyTurn({ number: n, jid: to, ids: [id] }, f);
  const same = { text: 'Can I take your order? Can I take your order?' };
  assert.ok((await turn('A', () => sendReliable(cloud, to, same))).held);
  assert.ok((await turn('A', () => sendReliable(cloud, to, { text: 'should not follow' }))).blocked);
  assert.equal(wire.length, 0);
  db.releaseHeld(to);
  open = true;
  await Promise.all([flushOutbox(cloud), flushOutbox(cloud)]);
  assert.deepEqual(
    wire.map((x) => x.text.body),
    ['Can I take your order?'],
  );
  const raw = {
    sendMessage: async (_jid, p) => {
      wire.push(p);
      throw Error('acknowledgement lost');
    },
  };
  await assert.rejects(
    turn('B', () => sendReliable(raw, to, { audio: Buffer.from('test') })),
    /uncertain/,
  );
  assert.ok((await turn('B', () => sendReliable(raw, to, { text: 'not a second message' }))).blocked);
  assert.equal(wire.length, 2);
  assert.equal(
    db.get("SELECT COUNT(*) AS n FROM outbox WHERE jid=? AND status IN ('pending','held')", [to]).n,
    0,
  );
  assert.equal(allEvents('customer_reply_uncertain', n).length, 1);
});

test('11: a requested invoice is one disclosed PDF with a readable caption, or one disclosed text when the transport cannot send files', async () => {
  const prior = config.owner.profile.bot.firstReplyDisclosure;
  config.owner.profile.bot.firstReplyDisclosure = true;
  config.owner.profile.features = { closerAgent: true, pdfInvoices: true };
  try {
    for (const [i, doc] of [true, false].entries()) {
      const n = String(447700900440 + i),
        s = sock();
      s.can = (name) => name === 'document' && doc;
      await input(s, n, { text: 'Please send me the invoice.' });
      assert.ok(await drainBatches());
      const wire = s.wire.filter((m) => m.to === jid(n));
      assert.equal(wire.length, 1);
      const payload = wire[0].p,
        text = doc ? payload.caption : payload.text;
      assert.match(text, /AI assistant/);
      assert.ok(text.split('\n\n').length >= 2, 'the answer is in the same message as the notice');
      if (doc) assert.equal(payload.document.subarray(0, 5).toString(), '%PDF-');
      else assert.equal(payload.document, undefined);
    }
  } finally {
    config.owner.profile.bot.firstReplyDisclosure = prior;
  }
});

test('upgrading existing history uses the first real speaker or echo; neither an empty contact nor a pause proves customer status', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMP_DIR, 'upgrade-'));
  const env = { ...process.env, DATA_DIR: dir, CONFIG_DIR: path.join(dir, 'config') };
  fs.mkdirSync(env.CONFIG_DIR);
  fs.writeFileSync(path.join(env.CONFIG_DIR, 'owner.json'), '{}');
  const worker = (body) => {
    const res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import * as d from './src/utils/db.js'; await d.initDB(); ${body}`],
      { env, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim().split('\n').at(-1);
  };
  try {
    worker(`for(const col of ['first_turn','first_turn_at','reply_mark','reply_mark_at','released_manual_at']) d.run('ALTER TABLE contacts DROP COLUMN '+col);
      for(const n of ['447700900541','447700900542','447700900543','447700900544']) d.run('INSERT INTO contacts(number, last_manual_at) VALUES (?,?)',[n,'2026-11-17T12:00:00.000Z']);
      for(const [n,r,t] of [['447700900541','user','11:00'],['447700900541','owner','12:00'],['447700900542','owner','10:00'],['447700900542','user','11:00'],['447700900542','owner','12:00'],['447700900543','user','12:01']])
        d.run('INSERT INTO messages(number,role,created_at) VALUES (?,?,?)',[n,r,'2026-11-17T'+t+':00.000Z']);
      d.run("UPDATE contacts SET bot_paused_until='2026-11-17T12:45:00.000Z' WHERE number='447700900544'"); d.saveDB(true);`);
    const policy = JSON.parse(
      worker(
        `import {responseState} from './src/services/respond.js'; console.log(JSON.stringify(['447700900541','447700900542','447700900543','447700900544'].map(n=>responseState(n,Date.parse('2026-11-17T12:50Z')).reason)));`,
      ),
    );
    assert.deepEqual(policy, [
      'known customer',
      'owner-first unknown',
      'owner-first unknown',
      'owner-first unknown',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
