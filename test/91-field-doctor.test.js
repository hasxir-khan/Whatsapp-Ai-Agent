import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { isolate } from '../platform/tests/isolate.js';
const root = isolate(),
  profileFile = path.join(process.env.CONFIG_DIR, 'owner.json');
const num = '447700900281',
  owner = '447700900282';
Object.assign(process.env, {
  PLATFORM_ENABLED: '0',
  MY_NUMBER: owner,
  MY_NAME: 'Fixture Owner',
  GROQ_API_KEY: 'test-fixture',
  VOICE_REPLY_MODE: 'match_voice',
  TTS_PROVIDERS: 'groq',
});
const profile = {
  features: { cloudApi: true },
  business: { name: 'Field Fixture Bakery', languages: ['en', 'ur'] },
  owner: {
    team: [
      { number: num, name: 'Operator', role: 'sales' },
      { number: '+' + num, name: 'Operator', role: 'sales' },
      { number: '447700900283', name: 'Operator', role: 'sales' },
    ],
  },
};
fs.writeFileSync(profileFile, '\ufeff' + JSON.stringify(profile));
const { config } = await import('../src/config/env.js');
const db = await import('../src/utils/db.js');
await db.initDB();
const { readConfigJson } = await import('../src/config/json.js');
const { synthesize, ttsBreaker, probeSpeech } = await import('../src/services/tts.js');
const { ttsReason } = await import('../src/services/ttsFailure.js');
const { classifyWorkers } = await import('../src/services/workerProcesses.js');
const { accuracySection, accuracyReport } = await import('../src/services/accuracy.js');
const orig = global.fetch;
after(() => {
  global.fetch = orig;
  db.saveDB();
  fs.rmSync(root, { recursive: true, force: true });
});
const run = (args, env = {}) =>
  spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 12000, env: { ...process.env, ...env } });

test('3: BOM profiles, overrides and tenant manifest load; invalid JSON fails doctor at exact CRLF line/column without source text', () => {
  assert.equal(config.owner.profile.business.name, 'Field Fixture Bakery');
  const local = path.join(process.env.CONFIG_DIR, 'owner.local.json');
  fs.writeFileSync(local, '\ufeff{"business":{"name":"Local bakery"}}');
  const cli = run([
    '--input-type=module',
    '-e',
    `import {config} from './src/config/env.js';process.exitCode=Number(config.owner.profile.business.name!=='Local bakery')`,
  ]);
  assert.equal(cli.status, 0);
  const tenants = path.join(root, 'manifests');
  fs.mkdirSync(path.join(tenants, 'synthetic'), { recursive: true });
  const tenant = path.join(tenants, 'synthetic', 'tenant.json');
  fs.writeFileSync(tenant, '\ufeff{"slug":"synthetic"}');
  assert.equal(readConfigJson(tenant).slug, 'synthetic');
  const listed = run(['scripts/tenant.js', 'list'], { TENANTS_DIR: tenants });
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, /synthetic/);
  assert.equal(readConfigJson(path.join(root, 'absent'), { optional: true }), null);
  fs.writeFileSync(local, '\ufeff{\r\n"private-fixture-marker": 0,\r\n"business": ,\r\n}');
  try {
    const d = run(['scripts/doctor.js', 'business']);
    assert.equal(d.status, 1);
    assert.match(d.stderr, /owner\.local\.json: invalid JSON at line 3, column 13/);
    assert.match(d.stderr, /trailing comma/);
    assert.doesNotMatch(d.stdout + d.stderr, /private-fixture-marker|No business block/);
  } finally {
    fs.unlinkSync(local);
  }
});

test('2: real Groq adapter classifies bounded error bodies, including terms vs auth, and never reflects input', async () => {
  const cases = [
    [403, 'model_terms_required', 'model_terms'],
    [401, 'invalid_api_key', 'handshake_auth'],
    [429, 'rate_limit', 'quota'],
    [400, 'invalid_voice', 'unsupported_voice'],
    [400, 'invalid timestamp expired', 'clock_skew'],
    [503, 'service_unavailable', 'network'],
  ];
  for (const [status, code, reason] of cases) {
    global.fetch = async () =>
      Response.json({ error: { code, message: 'private-fixture-marker' } }, { status });
    await assert.rejects(
      probeSpeech('groq', 'en', 'Fixture phrase'),
      (e) => e.code === reason && !e.message.includes('private-fixture-marker'),
    );
  }
  assert.equal(ttsReason(Error('socket ECONNRESET private-fixture-marker')), 'network');
  assert.equal(ttsReason(Error('private-fixture-marker')), 'provider_error');
  assert.equal(ttsReason(Error('rejected WebSocket handshake')), 'handshake_auth');
  const { edgeRejection } = await import('../src/services/edgeTts.js');
  const now = Date.now();
  assert.equal(edgeRejection(403, new Date(now - 10 * 60000).toUTCString(), now), 'clock_skew');
  assert.equal(edgeRejection(403, undefined, now), 'handshake_auth');
  assert.equal(edgeRejection(503, undefined, now), 'network');
});

test('2: streak resets on success, read-only doctor sees persisted breaker, synthesis resumes after cooldown', async (t) => {
  const opts = { langInfo: { code: 'en' }, notify: async () => {} };
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return Response.json({ error: { code: 'model_terms_required' } }, { status: 400 });
  };
  await synthesize('Test phrase.', opts);
  await synthesize('Test phrase.', opts);
  assert.equal(ttsBreaker().failures, 2);
  const failed = global.fetch;
  const success = async () => new Response(Buffer.concat([Buffer.from('RIFF0000WAVE'), Buffer.alloc(1400)]));
  global.fetch = success;
  assert.ok(await synthesize('Test phrase.', opts));
  assert.equal(ttsBreaker().failures, 0);
  global.fetch = failed;
  for (let i = 0; i < 4; i++) assert.equal(await synthesize('Test phrase.', opts), null);
  assert.equal(calls, 5);
  const d = run(['scripts/doctor.js', 'media']);
  assert.match(d.stdout, /TTS breaker OPEN.*model_terms/);
  assert.doesNotMatch(d.stdout, /private-fixture-marker/);
  t.mock.timers.enable({ apis: ['Date'], now: ttsBreaker().until + 1 });
  let resumed = 0;
  global.fetch = () => {
    resumed++;
    return success();
  };
  assert.equal((await synthesize('Another test phrase.', opts))?.provider, 'groq');
  assert.equal(resumed, 1);
  assert.equal(ttsBreaker().failures, 0);
  assert.deepEqual(db.getSetting('tts_breaker'), {});
});

test('2: voice:test runs the provider × allowed-language matrix, reports failures, never prints credentials or audio', async () => {
  const { voiceTest } = await import('../scripts/voice-test.js');
  const calls = [],
    lines = [];
  const saved = config.tts.providers;
  try {
    config.tts.providers = ['groq', 'edge'];
    const ok = await voiceTest({
      print: (s) => lines.push(s),
      probe: async (p, c, t) => {
        calls.push([p, c, t]);
        if (p === 'groq' && c === 'ur')
          throw Object.assign(Error('private-fixture-marker'), { code: 'unsupported_voice' });
      },
    });
    assert.equal(ok, false);
    assert.equal(calls.length, 4);
    assert.match(calls[2][2], /سلام/);
    assert.equal(lines.filter((l) => l.includes('PASS')).length, 3);
    assert.ok(lines.includes('groq ur: FAIL (unsupported_voice)'));
  } finally {
    config.tts.providers = saved;
  }
  const replay = path.join(root, 'probe.cjs');
  fs.writeFileSync(
    replay,
    "global.fetch=async()=>new Response(Buffer.concat([Buffer.from('RIFF0000WAVE'),Buffer.alloc(1500)]));",
  );
  const cli = run(['--require', replay, 'scripts/voice-test.js']);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /groq en: PASS/);
  assert.match(cli.stdout, /groq ur: FAIL \(unsupported_voice\)/);
  assert.doesNotMatch(cli.stdout + cli.stderr, /test-fixture/);
});

test('4: two actual Node processes with overlapped session acquisition have exactly one winner', async () => {
  const dir = path.join(root, 'race');
  fs.mkdirSync(dir);
  const source = `import fs from 'node:fs';const {acquireSessionLock}=await import('./src/services/instanceLock.js');const write=fs.writeFileSync,dir=process.env.SESSION_FOLDER;let first=true;fs.writeFileSync=(p,...args)=>{if(first && String(p).endsWith('session.lock')){first=false;write(dir+'/ready'+process.pid,'');const until=Date.now()+8000;while(fs.readdirSync(dir).filter(f=>f.startsWith('ready')).length<2){if(Date.now()>until)throw Error('fixture_barrier');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);}}return write(p,...args);};const r=acquireSessionLock();console.log(r.ok?'winner':'refused');if(r.ok)setTimeout(()=>{},500);`;
  const outputs = await Promise.all(
    [0, 1].map(async () => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', source], {
        env: { ...process.env, SESSION_FOLDER: dir },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let output = '';
      c.stdout.on('data', (s) => (output += s));
      const [code] = await once(c, 'exit');
      assert.equal(code, 0);
      return output.trim();
    }),
  );
  assert.deepEqual(outputs.sort(), ['refused', 'winner']);
  const lock = await import('../src/services/instanceLock.js');
  fs.writeFileSync(
    lock.lockPath(dir),
    JSON.stringify({ pid: process.pid, host: 'fixture-other-host', startedAt: '2000-01-01T00:00:00Z' }),
  );
  assert.equal(lock.acquireSessionLock({ dir }).ok, false);
  assert.equal(lock.releaseSessionLock({ dir }), false);
});
test('4: occupied port aborts before Cloud connect, even for a link-only worker; npm parent is not another worker', async () => {
  const port = net.createServer();
  port.listen(0, '127.0.0.1');
  await once(port, 'listening');
  try {
    const p = run(['src/index.js'], {
      TRANSPORT: 'cloud',
      TENANT_WORKER_MODE: 'link',
      DRY_RUN: '0',
      ENABLE_WEB: '1',
      PORT: String(port.address().port),
      HOST: '127.0.0.1',
      DATA_DIR: path.join(root, 'second-db'),
      CLOUD_VERIFY_TOKEN: 'test-only',
      CLOUD_TOKEN: 'test-only',
      CLOUD_PHONE_ID: '1234',
      CLOUD_APP_SECRET: 'test-only',
    });
    assert.equal(p.status, 1);
    assert.match(p.stderr, /EADDRINUSE/);
    assert.doesNotMatch(p.stdout, /Cloud API ready/);
  } finally {
    port.close();
  }
  const row = (ProcessId, CommandLine) => ({ Name: 'node.exe', ProcessId, CommandLine });
  assert.deepEqual(
    classifyWorkers([
      row(3, 'node "C:\\Program Files\\npm\\bin\\npm-cli.js" start'),
      row(4, 'node "C:\\Test Bakery\\src\\index.js"'),
      row(5, 'node scripts/start.js'),
      row(6, 'node scripts/doctor.js'),
    ]),
    { npm: [3], workers: [4, 5] },
  );
});

test('8: duplicate team entry and staff/customer overlap warned in dashboard and doctor without full phone numbers in warnings', () => {
  db.upsertContact(num, { jid: num + '@s.whatsapp.net', increment_messages: true });
  db.upsertContact(owner, { jid: owner + '@s.whatsapp.net', increment_messages: true });
  db.saveDB();
  const r = accuracyReport(),
    d = run(['scripts/doctor.js', 'team']);
  for (const output of [accuracySection(r), d.stdout]) {
    assert.match(output, /Duplicate team number/);
    assert.match(output, /share a name/);
    assert.match(output, /Owner number ending .*also a customer/);
    assert.match(output, /Team number ending .*also a customer/);
    assert.doesNotMatch(output, new RegExp(num));
  }
});
