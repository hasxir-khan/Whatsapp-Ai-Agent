// End-to-end worker ingress and sends. No WhatsApp account, provider or live files.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isolate } from './isolate.js';
const root = isolate();
Object.assign(process.env, {
  MY_NUMBER: '447700900999',
  VOICE_REPLY_MODE: 'off',
  NOTIFY_NEW_CHATS: 'false',
  DEBOUNCE_MS: '10',
  GROQ_API_KEY: '',
  GEMINI_API_KEY: '',
  OPENROUTER_API_KEY: '',
});
const db = await import('../../src/utils/db.js');
await db.initDB();
const { config } = await import('../../src/config/env.js');
const { handleIncoming, drainBatches } = await import('../../src/handlers/messageHandler.js');
const { flushOutbox, sendReliable } = await import('../../src/services/outbox.js');
const { CloudTransport } = await import('../../src/transport/cloud.js');
config.owner.profile.bot = { ...config.owner.profile.bot, firstReplyDisclosure: true };
config.owner.profile.features = { ownerDecisions: true, paymentReview: true, videoUnderstanding: true };
Object.assign((config.owner.profile.business ||= {}), {
  quietStart: '00:00',
  quietEnd: '00:00',
  timezone: 'UTC',
  languages: ['English'],
});
Object.assign(config.behavior, { notifyNewChats: false, deferQuietHours: false, debounceMs: 10 });
config.dryRun = false;
after(() => {
  db.saveDB(true);
  fs.rmSync(root, { recursive: true, force: true });
});
const jid = (n) => n + '@s.whatsapp.net';
const input = (s, n, fields) =>
  handleIncoming(s, { id: randomUUID(), chat: jid(n), number: n, kind: 'text', ...fields });
function socket() {
  const wire = [];
  return {
    kind: 'baileys',
    wire,
    offline: false,
    can: () => false,
    async sendMessage(to, p) {
      if (this.offline) throw Error('connection closed');
      wire.push({ to, ...p });
      return { key: { id: randomUUID() } };
    },
  };
}
const notice = /^You’re chatting with this business’s AI assistant\./;
test('inbound early reply survives a failed send and durable outbox replay; protected media never enters the queue', async () => {
  const s = socket(),
    n = '447700900321';
  s.offline = true;
  await input(s, n, { text: 'stop' }); // returns before the ordinary reply channel
  assert.equal(db.isOptedOut(n), true);
  assert.equal(s.wire.length, 0);
  const [queued] = db.dueOutbox();
  assert.equal(queued.jid, jid(n));
  assert.doesNotMatch(JSON.parse(queued.payload).text, notice);
  assert.ok(db.getContact(n).ai_notice_language);
  s.offline = false;
  assert.equal((await flushOutbox(s)).sent, 1);
  assert.match(s.wire[0].text, notice);
  assert.equal(db.getContact(n).ai_notice_language, null);
  const p = '447700900322',
    secret = 'fixture private caption ';
  s.offline = true;
  await input(s, p, { kind: 'video', caption: 'stop sending ' + secret });
  assert.equal(db.isOptedOut(p), true);
  assert.equal(db.dueOutbox().length, 0);
  assert.ok(db.getContact(p).ai_notice_language);
  s.offline = false;
  await input(s, p, { kind: 'video', caption: 'stop' });
  assert.match(s.wire.at(-1).text, notice);
  assert.equal(s.wire.at(-1).to, jid(p));
  assert.ok(!Buffer.from(db.getDB().export()).includes(Buffer.from(secret)));
});
test('claimed payment-proof batch introduces the AI in its own customer acknowledgement, not the owner card', async () => {
  const s = socket(),
    n = '447700900323';
  db.run(
    "INSERT INTO orders(chat,items,total,currency,status,created_at) VALUES(?,'[]',5000,'PKR','awaiting_payment',?)",
    [jid(n), new Date().toISOString()],
  );
  await input(s, n, { text: 'I paid Rs 5000 TID 44556677' });
  assert.equal(await drainBatches({ timeoutMs: 8000 }), true);
  assert.ok(db.get("SELECT 1 FROM events WHERE type='payment_proof_handled' AND number=?", [n]));
  const customer = s.wire.filter((x) => x.to === jid(n));
  assert.equal(customer.length, 1);
  assert.match(customer[0].text, notice);
  assert.ok(s.wire.filter((x) => x.to !== jid(n)).every((x) => !notice.test(x.text)));
});
test('closed Cloud window holds the undecorated whole reply; first actual delivery wins over the later replay', async () => {
  const n = '447700900324',
    to = jid(n),
    cloud = new CloudTransport({ template: null });
  const wire = [];
  let open = false;
  cloud.windowOpen = () => open;
  cloud.warn = async () => {};
  cloud.postMessage = async (num, msg) => {
    wire.push(msg);
    return { key: { id: randomUUID() } };
  };
  // An inbound synthetic contact while the bot is off leaves the notice pending.
  db.setSetting('bot_enabled', false);
  try {
    await input(cloud, n, { text: 'hello' });
  } finally {
    db.setSetting('bot_enabled', true);
  }
  assert.equal((await sendReliable(cloud, to, { text: 'Held reply' })).held, true);
  assert.equal(
    db.get("SELECT payload FROM outbox WHERE jid=? AND status='held'", [to]).payload,
    JSON.stringify({ text: 'Held reply' }),
  );
  assert.ok(db.getContact(n).ai_notice_language);
  assert.equal(wire.length, 0);
  open = true;
  db.releaseHeld(to);
  await sendReliable(cloud, to, { text: 'Here now' });
  assert.match(wire[0].text.body, notice);
  assert.equal((await flushOutbox(cloud)).sent, 1);
  assert.equal(wire[1].text.body, 'Held reply');
  assert.equal(db.getContact(n).ai_notice_language, null);
});
