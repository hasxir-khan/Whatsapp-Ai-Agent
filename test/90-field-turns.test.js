// On-wire regressions. Production router, SQL, batching, media parser and send
// path; only WhatsApp, STT, vision, LLM and TTS providers are fixtures.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import PDFDocument from 'pdfkit';
import { isolate } from '../platform/tests/isolate.js';
const root = isolate();
Object.assign(process.env, {
  PLATFORM_ENABLED: '0',
  MY_NUMBER: '447700900900',
  GROQ_API_KEY: 'test-fixture',
  GEMINI_API_KEY: 'test-fixture',
  VOICE_REPLY_MODE: 'off',
  MIN_DELAY_MS: '1',
  MAX_DELAY_MS: '5',
  DEBOUNCE_MS: '1',
  NOTIFY_NEW_CHATS: 'false',
  DEFER_QUIET_HOURS: 'false',
});
const { config } = await import('../src/config/env.js');
const db = await import('../src/utils/db.js');
await db.initDB();
const { handleIncoming, drainBatches } = await import('../src/handlers/messageHandler.js');
const { handleMediaTurn } = await import('../src/handlers/mediaTurn.js');
const { createReplyChannel } = await import('../src/core/replyChannel.js');
const { sendHuman, polish, splitIntoBubbles } = await import('../src/core/humanizer.js');
const { trimReply } = await import('../src/core/brevity.js');
const { __setFetch } = await import('../src/core/llm.js');
const { guardReply } = await import('../src/core/replyGuard.js');
const { hasFfmpeg } = await import('../src/services/ffmpeg.js');
const { ttsBreaker } = await import('../src/services/tts.js');
const { sendReliable, flushOutbox } = await import('../src/services/outbox.js');
const { accuracyReport, accuracySection } = await import('../src/services/accuracy.js');
const { DOCUMENT_BYTES } = await import('../src/services/documentLimits.js');
const original = globalThis.fetch;
let seq = 0,
  modelCalls = 0,
  answer = 'Which cake would you like to order?';
const id = () => `synthetic-${++seq}`;
const jid = (n) => n + '@s.whatsapp.net';
function socket() {
  const sent = [];
  return {
    sent,
    can: () => false,
    async sendMessage(to, p) {
      const m = { to, p, key: { id: id() } };
      sent.push(m);
      return m;
    },
  };
}
const incoming = (sock, n, body, opts) =>
  handleIncoming(sock, { number: n, chat: jid(n), id: id(), kind: 'text', ...body }, opts);
const texts = (sock, n) => sock.sent.filter((m) => m.to === jid(n) && m.p.text).map((m) => m.p.text);
const turn = async (sock, n, body) => {
  await incoming(sock, n, body);
  assert.ok(await drainBatches());
};
beforeEach(() => {
  for (const t of ['events', 'settings', 'contacts', 'messages', 'outbox', 'growth_optouts'])
    db.run(`DELETE FROM ${t}`);
  config.owner.profile.business = {
    name: 'Fixture Bakery',
    type: 'bakery',
    country: 'PK',
    languages: ['en', 'ur'],
    voice: { voiceByLanguage: { en: 'en-US-AriaNeural', ur: 'ur-PK-UzmaNeural' } },
  };
  config.owner.profile.features = {};
  config.owner.profile.catalog = { items: [{ name: 'Birthday cake' }] };
  config.owner.profile.owner.team = [];
  config.tts.mode = 'off';
  config.tts.providers = ['groq'];
  modelCalls = 0;
  answer = 'Which cake would you like to order?';
  globalThis.fetch = async () => {
    throw Error('unrecorded provider');
  };
  __setFetch(async () => {
    modelCalls++;
    return Response.json({ choices: [{ message: { content: answer } }] });
  });
});
after(() => {
  globalThis.fetch = original;
  __setFetch(original);
  db.saveDB();
  fs.rmSync(root, { recursive: true, force: true });
});

for (const enhanced of [false, true])
  test(
    `1: detector goldens, two-note confirmation and three-word English reset (policy ${enhanced})`,
    { skip: !hasFfmpeg() && 'STT requires ffmpeg' },
    async () => {
      config.owner.profile.features.voiceLanguagePolicy = enhanced;
      const n = enhanced ? '447700900111' : '447700900110',
        sock = socket();
      const audio = fs.readFileSync(new URL('./fixtures/media/clear-urdu.ogg', import.meta.url));
      sock.getMedia = async () => ({ buffer: audio, mimetype: 'audio/ogg' });
      let speech = { language: 'ur', text: 'مجھے کیک کے بارے میں بتا سکتے ہیں؟', duration: 4 };
      globalThis.fetch = async (url) => {
        assert.match(String(url), /transcriptions/);
        return Response.json(speech);
      };
      const voice = () => turn(sock, n, { kind: 'voice', seconds: 5 });
      answer = 'کیا آپ کو کیک چاہیے؟';
      await voice();
      assert.equal(db.getContact(n).language, null, 'first note is not sticky');
      await voice();
      assert.equal(db.getContact(n).language, 'ur');
      for (const bad of JSON.parse(fs.readFileSync(new URL('./fixtures/field-voice.json', import.meta.url)))) {
        const start = texts(sock, n).length,
          before = modelCalls;
        speech = bad;
        await voice();
        const batch = texts(sock, n).slice(start);
        assert.equal(batch.length, 1, bad.language);
        assert.match(batch[0], /لکھ.*اردو|اردو.*لکھ/);
        assert.equal(modelCalls, before, 'no answer guessed');
        assert.equal(db.getContact(n).language, 'ur');
      }
      answer = 'What would you like?';
      await turn(sock, n, { text: 'What is available' });
      assert.equal(db.getContact(n).language, 'en');
      const before = texts(sock, n).length;
      speech = { language: 'hi', text: 'no no no no', duration: 5, language_probability: 0.1 };
      await voice();
      assert.deepEqual(texts(sock, n).slice(before), [
        'Could you type that or say it again in English or Urdu?',
      ]);
      // A first-turn disclosure follows the selected business language too, not the
      // unsupported acoustic label, not the default English text notice.
      const newcomer = n + '0';
      config.owner.profile.business.languages = ['ur', 'en'];
      const bot = config.owner.profile.bot;
      const beforeNotice = bot.firstReplyDisclosure;
      try {
        bot.firstReplyDisclosure = true;
        speech = { language: 'ar', text: 'مرحبا أنا أريد هذا المنتج من فضلك', duration: 5 };
        await turn(sock, newcomer, { kind: 'voice', seconds: 5 });
        const [actual] = texts(sock, newcomer);
        assert.match(actual, /^آپ اس کاروبار/);
        assert.match(actual, /لکھ/);
        assert.equal(db.getContact(newcomer).language, null);
      } finally {
        bot.firstReplyDisclosure = beforeNotice;
      }
    },
  );

test(
  '2: three exhausted voice turns open one ten-minute breaker; every customer still gets text',
  { skip: !hasFfmpeg() && 'PTT requires ffmpeg' },
  async () => {
    const n = '447700900122',
      sock = socket(),
      contact = db.upsertContact(n, { jid: jid(n), language: 'en' });
    sock.getMedia = async () => ({ buffer: Buffer.alloc(8) });
    config.tts.mode = 'match_voice';
    config.owner.profile.features.voiceLanguagePolicy = true;
    let calls = 0;
    for (let i = 0; i < 4; i++) {
      const channel = createReplyChannel({ chat: n, batch: id(), jid: jid(n), transport: sock, sendHuman });
      await handleMediaTurn(
        {
          sock,
          jid: jid(n),
          number: n,
          contact,
          ctx: { receivedAt: Date.now() },
          items: [{ incoming: { kind: 'voice', seconds: 6 } }],
          channel,
          noteSent() {},
        },
        {
          listen: async () => ({ text: 'When does the shop open today?', language: 'en', duration: 6 }),
          reply: async () => ({ text: 'Are you asking about the shop hours?', provider: 'groq' }),
          tts: {
            groq: async () => {
              calls++;
              throw Error('ECONNRESET private-fixture-marker');
            },
          },
        },
      );
    }
    assert.equal(calls, 3);
    assert.equal(texts(sock, n).length, 4);
    assert.equal(texts(sock, config.owner.number).length, 1);
    const b = ttsBreaker();
    assert.ok(b.open && b.until - Date.now() > 590000 && b.until - Date.now() <= 600000);
    assert.equal(b.reason, 'network');
    assert.equal(ttsBreaker(b.until).open, false);
    assert.doesNotMatch(JSON.stringify(db.all('SELECT detail FROM events')), /private-fixture-marker/);
  },
);

test('5/6: a repeated model sentence is one wire sentence; an unconfigured commitment becomes an owner question', async () => {
  const plain = 'We have birthday cakes.',
    repeated = `${plain} ${plain}`;
  assert.equal(trimReply(repeated).text, plain);
  assert.deepEqual(splitIntoBubbles(polish(plain)), [plain]);
  const sock = socket(),
    n = '447700900133';
  answer = repeated;
  await turn(sock, n, { text: 'Please tell me about your bakery.' });
  assert.ok(modelCalls > 0);
  assert.deepEqual(texts(sock, n), [plain]);
  config.owner.profile.business.delivery = 'Delivery in the town centre.';
  answer = 'We can look into expanding our delivery area.';
  const before = texts(sock, n).length;
  await turn(sock, n, { text: 'I live outside the town centre.' });
  assert.deepEqual(texts(sock, n).slice(before), ['Would you like me to ask the owner?']);
  assert.equal(guardReply({ text: 'We offer free delivery.' }).ok, false);
  config.owner.profile.policies = { delivery: 'We offer free delivery.' };
  assert.equal(guardReply({ text: 'We offer free delivery.' }).ok, true);
});
async function book(pages = 100, subject = 'Astronomy chapter') {
  const pdf = new PDFDocument({ autoFirstPage: false }),
    chunks = [];
  pdf.on('data', (c) => chunks.push(c));
  const end = once(pdf, 'end');
  for (let i = 0; i < pages; i++) pdf.addPage().text(subject + ' ' + (i + 1));
  pdf.end();
  await end;
  return Buffer.concat(chunks);
}
test('7: 23 MiB / 100 pages, compact 100 pages and dog photo redirect before summary, with bounded reads', async () => {
  const sock = socket(),
    n = '447700900144',
    small = await book();
  let file = small;
  const pivot = small.lastIndexOf('startxref');
  const big = Buffer.concat([
    small.subarray(0, pivot),
    Buffer.alloc(23 * 1024 * 1024 - small.length, 32),
    small.subarray(pivot),
  ]);
  sock.getMedia = async (_incoming, opts) => {
    assert.equal(opts.maxBytes, DOCUMENT_BYTES);
    return { buffer: file, mimetype: 'application/pdf' };
  };
  for (const bytes of [big, small]) {
    file = bytes;
    await turn(sock, n, { kind: 'document', fileName: 'fixture.pdf' });
  }
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(64, 64),
    g = canvas.getContext('2d');
  g.fillStyle = '#eee';
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = 'tan';
  g.beginPath();
  g.arc(32, 32, 21, 0, 7);
  g.fill();
  for (const x of [13, 51]) {
    g.fillStyle = '#754';
    g.beginPath();
    g.ellipse(x, 28, 7, 14, 0, 0, 7);
    g.fill();
  }
  for (const [x, y, r] of [
    [24, 27, 2],
    [40, 27, 2],
    [32, 38, 4],
  ]) {
    g.fillStyle = 'black';
    g.beginPath();
    g.arc(x, y, r, 0, 7);
    g.fill();
  }
  const dog = canvas.toBuffer('image/png');
  sock.getMedia = async () => ({ buffer: dog, mimetype: 'image/png' });
  let saw = 0;
  globalThis.fetch = async (url, req) => {
    assert.match(String(url), /generateContent/);
    assert.ok(req.body.includes(dog.toString('base64')));
    saw++;
    return Response.json({
      candidates: [{ content: { parts: [{ text: 'A brown dog looking at the camera.' }] } }],
    });
  };
  await turn(sock, n, { kind: 'image' });
  assert.equal(saw, 1);
  assert.equal(modelCalls, 0);
  assert.equal(texts(sock, n).length, 3);
  assert.ok(texts(sock, n).every((t) => t.length < 130 && /Fixture Bakery/.test(t)));
  const decisions = db
    .all("SELECT detail FROM events WHERE type='media_scope' ORDER BY id")
    .map((r) => JSON.parse(r.detail).decision);
  assert.deepEqual(decisions, ['byte_limit', 'page_limit', 'unrelated']);
  const { mediaInScope } = await import('../src/core/scope.js');
  assert.equal(mediaInScope('A dog.', 'Can you put this on my birthday cake?'), true);
  const { ingestFile } = await import('../src/services/knowledge.js');
  const ownerFile = root + '/reading.pdf';
  fs.writeFileSync(ownerFile, big);
  await assert.rejects(ingestFile(ownerFile), /byte_limit/);
  fs.writeFileSync(ownerFile, small);
  await assert.rejects(ingestFile(ownerFile), /page_limit/);
  assert.equal(db.get("SELECT 1 FROM knowledge WHERE source='file:reading.pdf'"), null);
  sock.getMedia = async () => ({ buffer: file, mimetype: 'application/pdf' });
  file = await book(1);
  await turn(sock, n, { kind: 'document', fileName: 'cake-order.pdf', caption:'Birthday cake order', text:'Birthday cake order' });
  assert.match(texts(sock, n).at(-1), /Fixture Bakery/);
  assert.equal(modelCalls, 0, 'an unrelated one-page file is not summarized either');
  file = await book(1, 'Birthday cake order');
  await turn(sock, n, { kind: 'document', fileName: 'order.pdf' });
  assert.equal(db.countEvents('document_read', '2000'), 1);
  assert.ok(modelCalls > 0, 'small, relevant orders still reach the document reader');
});

test('8: separate actual ingress, accepted replies, manual replies and pause transitions; no count for holds or replays', async () => {
  const sock = socket(),
    n = '447700900155';
  const stop = { id: id(), text: 'stop' };
  await incoming(sock, n, stop);
  await incoming(sock, n, stop);
  const first = sock.sent[0];
  await incoming(sock, n, { id: first.key.id, text: first.p.text, fromMe: true });
  assert.equal(db.countEvents('handoff', '2000'), 0);
  for (const text of ['I can help.', 'What size?']) await incoming(sock, n, { text, fromMe: true });
  await incoming(sock, n, { text: 'A large cake please.' });
  const held = { sendMessage: async () => ({ held: true, queued: true }) };
  await sendReliable(held, jid('447700900154'), { text: 'held' });
  await sendReliable(
    {
      sendMessage: async () => {
        throw Error('network offline');
      },
    },
    jid('447700900154'),
    { text: 'retry' },
  );
  const r = () => accuracyReport({ days: 1 });
  assert.deepEqual(
    [r().traffic.inbound, r().traffic.outbound, r().traffic.manual, r().traffic.paused],
    [1, 1, 2, 0], // the protected inbound never enters traffic or memory
  );
  await flushOutbox(sock);
  assert.equal(r().traffic.outbound, 2);
  assert.deepEqual(r().handoffReasons, { manual_owner_reply: 1 });
  assert.match(accuracySection(r()), /manual owner reply: 1/);
});
test('8: one regular reply and six early STOP acknowledgements count as seven, with no echo hand-offs', async () => {
  const sock = socket();
  await turn(sock, '447700900311', { text: 'Please tell me about your bakery.' });
  for (let i = 0; i < 6; i++) {
    const n = String(447700900312 + i);
    await incoming(sock, n, { text: 'stop' });
    const out = sock.sent.at(-1);
    await incoming(sock, n, { text: out.p.text, fromMe: true, id: out.key.id });
  }
  assert.equal(sock.sent.filter((m) => m.to !== config.owner.jid && m.p.text).length, 7);
  assert.equal(db.countEvents('traffic_in', '2000'), 7);
  assert.equal(db.countEvents('traffic_out', '2000'), 7);
  assert.equal(db.countEvents('handoff', '2000'), 0);
  assert.equal(db.countEvents('reply_sent', '2000'), 1);
});

test('8: Cloud counts the accepted message kind, not a hold, a missing provider ID or a second wrapper call', async () => {
  const { CloudTransport } = await import('../src/transport/cloud.js');
  const n = '447700900177',
    to = jid(n),
    wire = [];
  const cloud = new CloudTransport({
    phoneId: 'fictional',
    token: 'fixture',
    template: null,
    fetchImpl: async (_url, opts) => {
      const msg = JSON.parse(opts.body);
      wire.push(msg.type);
      return Response.json({ messages: [{ id: msg.text?.body === 'no id' ? null : id() }] });
    },
  });
  cloud.warn = async () => {};
  cloud.windowOpen = () => false;
  const counts = () =>
    db
      .all("SELECT detail FROM events WHERE type='traffic_out' AND number=? ORDER BY id", [n])
      .map((r) => JSON.parse(r.detail).kind);
  assert.ok((await sendReliable(cloud, to, { text: 'on hold' })).held);
  assert.deepEqual(counts(), []);
  cloud.template = { name: 'fixture', language: 'en_US' };
  await sendReliable(cloud, to, { text: 'outside window' });
  cloud.windowOpen = () => true;
  db.releaseHeld(to);
  await flushOutbox(cloud);
  await sendReliable(cloud, to, { text: 'no id' });
  assert.deepEqual(wire, ['template', 'text', 'text']);
  assert.deepEqual(counts(), ['template', 'text']);
});
test('9: test mode is self-only, bounded, expires, and never treats command acknowledgements or customer replies as manual takeover', async () => {
  const sock = socket(),
    owner = config.owner.number,
    team = '447700900166',
    other = '447700900167',
    now = new Date();
  config.owner.profile.owner.team = [{ number: team, role: 'sales' }];
  for (const [n, fromMe] of [
    [owner, true],
    [team, false],
  ]) {
    await incoming(sock, n, { text: '.testmode 2', fromMe }, { now });
    assert.match(texts(sock, n).at(-1), /2 minutes/);
    await incoming(sock, n, { id: sock.sent.at(-1).key.id, text: 'echo', fromMe: true }, { now });
    await incoming(sock, n, { text: 'stop', fromMe }, { now });
    assert.equal(db.isOptedOut(n), true);
    await incoming(sock, n, { text: 'start', fromMe }, { now: new Date(+now + 120001) });
    assert.equal(db.isOptedOut(n), true);
    assert.equal(db.countEvents('handoff', '2000'), 0);
  }
  const { testActive, testCommand } = await import('../src/services/customerTest.js');
  assert.equal(testCommand(other, '.testmode 120'), null);
  assert.equal(testActive(other), false);
  await incoming(sock, team, { text: '.testmode 999' });
  assert.equal(testActive(team), false);
  const before = db.getContact(team).message_count;
  await incoming(sock, team, { text: '.testmode 1', fromMe: true });
  assert.equal(testActive(team), false);
  assert.equal(db.getContact(team).message_count, before);
  await incoming(sock, owner, { text: '.testmode 1', fromMe: true });
  await incoming(sock, owner, { text: '.testmode off', fromMe: true });
  assert.equal(testActive(owner), false);
});
