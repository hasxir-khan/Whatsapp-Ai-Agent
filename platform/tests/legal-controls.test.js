import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isolate } from './isolate.js';
const root = isolate();
const db = await import('../../src/utils/db.js');
after(() => {
  if (db.getDB()) db.saveDB(true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('cookie inventory covers actual writers and durations; new platform, worker or client setters require review', async () => {
  const { cookieHeaders, cookieLine, inventory, OP_SECONDS, CHOICE_SECONDS } = await import(
    '../legal/cookies.js'
  );
  process.env.PLATFORM_PUBLIC_URL = 'https://app.example.test';
  process.env.PLATFORM_SESSION_MINUTES = '23';
  const inv = inventory(true, 'G-FIXTURE');
  for (const [k, seconds] of [
    ['session', 1380],
    ['csrf', 1380],
    ['operator', OP_SECONDS],
    ['choice', CHOICE_SECONDS],
  ]) {
    const line = cookieLine(k, 'fixture');
    const name = line.split('=')[0];
    assert.equal(inv.find((r) => r.name === name).seconds, seconds);
    assert.ok(line.includes('Max-Age=' + seconds));
    assert.ok(cookieHeaders(line));
  }
  assert.throws(() => cookieHeaders('unlisted=fixture'), /unlisted_cookie_write/);
  assert.throws(() => cookieHeaders('_ga=tracking'), /unlisted_cookie_write/);
  const setters = [];
  for (const dir of ['platform', 'src', 'scripts'])
    for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.js')) continue;
      const file = path.relative('.', path.join(e.parentPath || e.path, e.name));
      if (/^platform\/(tests|data)\//.test(file)) continue;
      const src = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(
        src,
        /document\s*\.\s*cookie\s*=(?!=)|cookieStore\s*\.\s*(?:set|delete)\s*\(/,
        file,
      );
      for (const _ of src.matchAll(/['"]set-cookie['"]/gi)) setters.push(file);
    }
  // Three pre-existing worker admin/dashboard header sites; the control plane has ONE.
  assert.deepEqual(setters.sort(), [
    'platform/legal/cookies.js',
    'src/server.js',
    'src/server.js',
    'src/server.js',
  ]);
  for (const name of ['wa_admin', 'wa_admin_csrf', 'wa_dash']) assert.ok(inv.some((r) => r.name === name));
});

test('Consent Mode command ordering and exact networks, no ads or denied-state tag, GPC and expiration', () => {
  const read = (n) => fs.readFileSync(new URL('../public/marketing-' + n + '.js', import.meta.url), 'utf8');
  function run({ gpc = false, until = Date.now() + 100000 } = {}) {
    const loaded = [],
      origin = 'https://info.example.test',
      s = { id: 'G-FIXTURE', origin, regions: 'PK,AE', age: '15552000', until: String(until) };
    const ctx = {
      location: { origin },
      navigator: { globalPrivacyControl: gpc },
      document: {
        body: { dataset: s },
        getElementById: () => null,
        createElement: () => ({}),
        head: {
          appendChild: (node) =>
            loaded.push({ url: node.src, commands: Array.from(ctx.dataLayer, (c) => Array.from(c)) }),
        },
      },
    };
    ctx.window = ctx;
    ctx.parent = {};
    vm.createContext(ctx);
    vm.runInContext(read('mode'), ctx);
    assert.equal(loaded.length, 0);
    vm.runInContext(read('measurement'), ctx);
    return { ctx, loaded };
  }
  const { ctx, loaded } = run();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].url, 'https://www.googletagmanager.com/gtag/js?id=G-FIXTURE');
  const commands = loaded[0].commands;
  assert.deepEqual(
    commands.map((c) => [c[0], typeof c[1] === 'string' ? c[1] : 'time']),
    [
      ['consent', 'default'],
      ['consent', 'default'],
      ['consent', 'update'],
      ['js', 'time'],
      ['config', 'G-FIXTURE'],
    ],
  );
  const base = {
    analytics_storage: 'denied',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  };
  assert.deepEqual({ ...commands[0][2] }, base);
  assert.deepEqual(Array.from(commands[1][2].region), ['PK', 'AE']);
  assert.deepEqual({ ...commands[2][2] }, { ...base, analytics_storage: 'granted' });
  assert.equal(commands[4][2].allow_google_signals, false);
  assert.equal(commands[4][2].allow_ad_personalization_signals, false);
  ctx.stopMeasurement();
  assert.deepEqual({ ...ctx.dataLayer.at(-1)[2] }, base);
  assert.equal(ctx['ga-disable-G-FIXTURE'], true);
  assert.equal(run({ gpc: true }).loaded.length, 0);
  assert.equal(run({ until: Date.now() - 1 }).loaded.length, 0);
});

test('owner first-contact disclosure is localized, prepended after polishing and sent once, including concurrent and failed delivery; honesty is independent', async () => {
  const { config } = await import('../../src/config/env.js');
  const { firstNoticeLanguage, sendWithDisclosure } = await import(
    '../../src/services/firstReplyDisclosure.js'
  );
  const { honestBotAnswer } = await import('../../src/core/humanTouch.js');
  await db.initDB();
  config.owner.profile.bot ||= {};
  const sent = [],
    sock = {
      sendMessage: async (jid, payload) => {
        sent.push(payload);
        return { key: { id: 'fixture' } };
      },
    };
  const add = (n, text) =>
    db.upsertContact(n, { jid: n + '@s.whatsapp.net', firstNoticeLanguage: firstNoticeLanguage(text) });
  config.owner.profile.bot.firstReplyDisclosure = false;
  assert.equal(firstNoticeLanguage('hello'), null);
  add('101', 'hello');
  config.owner.profile.bot.firstReplyDisclosure = true;
  config.owner.profile.bot.firstReplyNote = { en: 'Ask for a person any time.' };
  await sendWithDisclosure(sock, '101@s.whatsapp.net', { text: 'Hi' });
  assert.equal(sent.pop().text, 'Hi');
  for (const [n, text, expected] of [
    ['102', 'hello there', /AI assistant/],
    ['103', 'aap kaise hain bhai', /Aap is business/],
    ['104', 'آپ کیسے ہیں', /اے آئی/],
  ]) {
    const c = add(n, text);
    await assert.rejects(
      sendWithDisclosure(
        {
          sendMessage: async () => {
            throw Error('fixture');
          },
        },
        c.jid,
        { text: 'demo' },
      ),
    );
    await Promise.all(['First', 'Second'].map((value) => sendWithDisclosure(sock, c.jid, { text: value })));
    assert.match(sent.at(-2).text, expected);
    if (n === '102') assert.match(sent.at(-2).text, /Ask for a person any time/);
    assert.equal(sent.at(-1).text, 'Second');
    assert.equal(db.getContact(n).ai_notice_language, null);
  }
  const audio = add('105', 'hello');
  const before = sent.length;
  await assert.rejects(sendWithDisclosure(sock, audio.jid, {audio:Buffer.from('fake')}), /first_notice_requires_text/);
  assert.equal(sent.length, before, 'never send an introduction followed by a second payload');
  const { sendHuman } = await import('../../src/core/humanizer.js');
  await sendHuman(sock, audio.jid, 'Our shop is open.', {voice:{payload:{audio:Buffer.from('fake')}}});
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1).text, /AI assistant[\s\S]+Our shop is open/);
  assert.ok(!sent.at(-1).audio);
  config.owner.profile.bot.firstReplyDisclosure = false;
  assert.match(honestBotAnswer('en'), /assistant|AI|bot/i);
});
