import { posixModes } from './posix.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
const repo = fileURLToPath(new URL('../', import.meta.url));
const suite = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-local fixture '));
after(() => fs.rmSync(suite, { recursive: true, force: true }));
Object.assign(process.env, {
  ENV_FILE: path.join(suite, '.env'),
  CONFIG_DIR: path.join(suite, 'config'),
  DATA_DIR: path.join(suite, 'data'),
  SESSION_FOLDER: path.join(suite, 'sessions'),
  PLATFORM_ENABLED: '0',
});
const F = await import('../platform/local/files.js'),
  S = await import('../platform/local/settings.js');
const { localAuth, exposure, hasOwner, resetOwner, TICKET_MS } = await import('../platform/local/auth.js');
const { localVault } = await import('../platform/local/keys.js'),
  { workerEnv } = await import('../platform/local/worker-env.js');
const { startControl, busyCommand } = await import('../platform/local/server.js'),
  { doctor } = await import('../platform/local/doctor.js');
const { pidAlive } = await import('../src/services/instanceLock.js');
const fixture = fileURLToPath(new URL('./fixtures/local-worker.mjs', import.meta.url));
const phone = '92300' + '0000042',
  password = 'offline ' + randomUUID();
function install(extra = {}) {
  const root = fs.mkdtempSync(path.join(suite, 'Local café ')),
    env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: suite,
      MY_NUMBER: phone,
      DRY_RUN: '1',
      ...extra,
    };
  fs.mkdirSync(path.join(root, 'config'));
  for (const file of ['owner.example.json', 'countries.json'])
    fs.copyFileSync(path.join(repo, 'config', file), path.join(root, 'config', file));
  const l = F.layoutFor(root, env);
  return { root, env, l };
}
const opt = (l, env, patch) => ({ rev: S.readSettings(l, env).rev, patch });
const text = (f) => fs.readFileSync(f, 'utf8');
const exists = fs.existsSync;
async function until(fn) {
  const end = Date.now() + 7000;
  while (Date.now() < end) {
    if (await fn()) return;
    await wait(35);
  }
  throw Error('Expected fixture transition did not happen.');
}
async function available() {
  const s = http.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise((ok) => s.close(ok));
  return port;
}
async function app(opts = {}) {
  const x = install(),
    logs = [];
  let ticket;
  const port = await available();
  const s = await startControl({
    ...x,
    port,
    log: (v) => logs.push(v),
    terminalLink: (link) => {
      ticket = new URLSearchParams(new URL(link).hash.slice(1)).get('login');
    },
    workerOptions: { worker: fixture, delay: 50, maxRetries: 2 },
    ...opts,
  });
  let cookie = '',
    csrf = '';
  const req = async (op, body, headers = {}) => {
    const r = await fetch(s.origin + '/api/platform/local/' + op, {
      method: body ? 'POST' : 'GET',
      headers: {
        cookie,
        origin: s.origin,
        'content-type': 'application/json',
        'x-platform-csrf': csrf,
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json(), set: r.headers.get('set-cookie') };
  };
  const login = async () => {
    let r = await req('exchange', { ticket });
    assert.equal(r.status, 200);
    cookie = r.set.split(';')[0];
    csrf = (await req('me')).body.csrf;
    r = await req('password', { password });
    assert.equal(r.status, 200);
    cookie = r.set.split(';')[0];
    csrf = (await req('me')).body.csrf;
  };
  return {
    ...x,
    ...s,
    ticket,
    logs,
    req,
    login,
    setCookie: (c) => {
      cookie = c;
    },
  };
}
test('adoption pins the installation identity and preserves exact bytes, paths, sessions, data and dotenv across repeated starts', () => {
  const { root, l, env } = install({
    CONFIG_DIR: 'shop configs',
    ENV_FILE: 'env folder/bot.env',
    SESSION_FOLDER: 'phone login',
    DATA_DIR: 'customer data',
    TMP_DIR: 'media work',
    TENANT: 'original-install',
  });
  [l.config, l.sessions, l.data, path.dirname(l.envFile)].forEach((p) => fs.mkdirSync(p, { recursive: true }));
  const profile = path.join(l.config, 'owner.json'),
    before = '\ufeff{\r\n "business":{"city":"اصل"},"future":{"keep":3}\r\n}\r\n';
  fs.writeFileSync(profile, before);
  const files = [l.envFile, path.join(l.sessions, 'creds.json'), path.join(l.data, 'assistant.db')];
  files.forEach((p, i) => fs.writeFileSync(p, 'unchanged fixture ' + i));
  const mtimes = [profile, ...files].map((p) => fs.statSync(p).mtimeMs);
  const release = F.controlLock(l);
  try {
    const r = F.adopt(l);
    assert.equal(r.layout.slug, 'original-install');
    assert.match(r.original['owner.json'].file, /^adopt-\d{4}-/);
    assert.equal(text(path.join(l.home, 'backups', r.original['owner.json'].file)), before);
    F.adopt(l);
    assert.equal(fs.readdirSync(path.join(l.home, 'backups')).length, 1);
    assert.deepEqual(
      [profile, ...files].map((p) => fs.statSync(p).mtimeMs),
      mtimes
    );
    assert.throws(() => F.registration({ ...l, data: path.join(root, 'other') }), /paths changed/);
    S.applySettings(l, env, opt(l, env, { 'business.city': 'Market', 'owner.languages': ['Urdu', 'English'] }));
    assert.equal(F.json(profile).future.keep, 3);
    F.rollback(l);
    assert.equal(text(profile), before);
    assert.ok(!F.registration(l));
    files.forEach((p, i) => assert.equal(text(p), 'unchanged fixture ' + i));
    assert.ok(!exists(path.join(root, 'tenants')));
  } finally {
    release();
  }
});
test('all catalogue fields persist and round-trip through the same effective profile and worker environment; undo is byte-exact and stale forms fail', () => {
  const { l, env } = install({ MY_NAME: 'legacy env owner', VOICE_REPLY_MODE: 'off' });
  F.adopt(l);
  const profile = path.join(l.config, 'owner.json'),
    local = path.join(l.config, 'owner.local.json');
  fs.writeFileSync(profile, '{"future":{"keep":true}}');
  const before = '\ufeff{"owner":{"languages":["Urdu"]},"futureLocal":7}\n';
  fs.writeFileSync(local, before);
  const { fields, rev, target } = S.readSettings(l, env);
  assert.equal(target, 'owner.local.json');
  const patch = Object.fromEntries(fields.map((f) => [f.path, structuredClone(f.value)]));
  Object.assign(patch, {
    'business.city': 'ٹیسٹ شہر',
    'owner.name': 'UI name',
    'owner.languages': ['Urdu', 'English'],
    'business.languages': ['English'],
    'business.respond.mode': 'allowlist',
    'business.respond.allowlist': [phone],
    'business.respond.ownerFirstUnknown': 'protect',
    'owner.friends': [{ name: 'Fixture', number: phone }],
    'owner.team': [
      { name: 'Fictional', number: '92300' + '0000013', role: 'support', permissions: ['quotes'] },
    ],
    'catalog.items': [{ id: 'mock-sku', name: 'Fixture item', price: 25, stock: 0, unit: 'one' }],
    'worker.MY_NUMBER': '92300' + '0000018',
    'worker.VOICE_REPLY_MODE': 'on_request',
    'worker.GROQ_MODELS': ['fixture-model'],
    'business.decisions.expectedResponseMinutes': 20,
    'business.decisions.enabledTypes': ['payment'],
    'business.intake.fields': [
      { id: 'need', label: 'Need', ask: 'What do you need?', type: 'text', sensitive: true },
    ],
    'business.intake.required': ['need'],
    agents: [
      {
        id: 'desk',
        name: 'Front desk',
        role: 'support',
        enabled: true,
        languages: ['English'],
        routing: ['arrival'],
        tools: [],
        knowledge: ['guide'],
        instructions: 'Explain arrival times.',
      },
    ],
    'features.multiAgent': true,
    'business.decisions.proofs.maxPerDay': 3,
  });
  for (const f of fields) if (f.type === 'number' && patch[f.path] === null) patch[f.path] = 2;
  const initial = { ...patch };
  S.applySettings(l, env, { rev, patch });
  const read = S.readSettings(l, env);
  assert.equal(new Set(fields.map((f) => f.path)).size, fields.length);
  for (const f of read.fields) assert.deepEqual(f.value, initial[f.path], f.path);
  assert.equal(F.json(local).futureLocal, 7);
  assert.equal(F.json(profile).future.keep, true);
  const out = workerEnv(l, env, localVault(l, env));
  assert.equal(out.MY_NUMBER, patch['worker.MY_NUMBER']);
  assert.equal(out.MY_NAME, 'UI name');
  assert.equal(out.VOICE_REPLY_MODE, 'on_request');
  assert.equal(out.GROQ_MODELS, 'fixture-model');
  assert.throws(() => S.applySettings(l, env, { rev, patch }), /Reload/);
  const saved = text(local);
  assert.throws(() =>
    S.applySettings(
      l,
      env,
      opt(l, env, { 'business.city': 'must not save', 'business.respond.mode': 'invalid' })
    )
  );
  assert.equal(text(local), saved);
  assert.throws(() => S.applySettings(l, env, opt(l, env, { 'worker.NODE_OPTIONS': 'denied' })));
  F.undo(l);
  assert.equal(text(local), before);
  assert.equal(S.readSettings(l, env).fields.find((f) => f.path === 'owner.name').value, env.MY_NAME);
});
test('rollback/undo refuse outside edits, duplicate locks, overlapping paths and junctions; fresh adoption does not create a profile', () => {
  const { l, env, root } = install();
  F.adopt(l);
  const f = path.join(l.config, 'owner.json');
  assert.ok(!exists(f));
  S.applySettings(l, env, opt(l, env, { 'business.name': 'Shop' }));
  fs.writeFileSync(f, '{"newer":"external"}');
  assert.throws(() => F.undo(l), /outside/);
  assert.throws(() => F.rollback(l), /Unrecognized/);
  assert.equal(F.json(f).newer, 'external');
  const release = F.controlLock(l);
  try {
    assert.throws(() => F.controlLock(l), /controller/);
  } finally {
    release();
  }
  assert.throws(() => F.layoutFor(root, { SESSION_FOLDER: 'data' }), /distinct/);
  assert.throws(() => F.layoutFor(root, { SESSION_FOLDER: '.' }), /distinct/);
  const other = path.join(root, 'other-dir');
  fs.mkdirSync(other);
  const j = path.join(root, 'redirect');
  fs.symlinkSync(other, j, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => F.layoutFor(root, { DATA_DIR: j }), /junction/);
  const x = install();
  F.adopt(x.l);
  S.applySettings(x.l, x.env, opt(x.l, x.env, { 'business.hours': 'noon' }));
  F.rollback(x.l);
  assert.ok(!exists(path.join(x.l.config, 'owner.json')));
});
test('BYOK uses the matching master + provider AAD, revoke does not resurrect aliases, doctor is read-only, exports omit secrets', async (ctx) => {
  const { l, env } = install({
    GROQ_API_KEY: 'gsk_' + randomUUID(),
    GOOGLE_API_KEY: randomUUID(),
    GROQ_API_KEY_2: randomUUID(),
    LOCAL_CONTROL_TOKEN: randomUUID(),
    PLATFORM_SECRET: randomUUID(),
  });
  assert.ok(doctor(l.root, env).warnings.length);
  assert.ok(!exists(l.home));
  F.adopt(l);
  let v = localVault(l, env);
  const key = 'gsk_' + randomUUID();
  v.change({ action: 'store', provider: 'groq', key });
  assert.equal(v.status(env).groq, 'Encrypted local key');
  const file = path.join(l.home, 'provider-keys.json'),
    master = path.join(l.home, 'master.key'),
    records = F.json(file);
  assert.match(records.groq, /^v1\./);
  assert.ok(!text(file).includes(key));
  assert.ok(!exists(l.envFile));
  await posixModes(ctx, () => {
    for (const p of [file, master]) assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  });
  v = localVault(l, env);
  let out = workerEnv(l, env, v);
  assert.ok(out.GROQ_API_KEY === key && out.GROQ_API_KEY_2 === '');
  assert.ok(
    out.GOOGLE_API_KEY === env.GOOGLE_API_KEY &&
      !out.PLATFORM_KEY_SECRET &&
      !out.LOCAL_CONTROL_TOKEN &&
      !out.PLATFORM_SECRET
  );
  const mb = text(master);
  assert.throws(() => localVault(l, { ...env, PLATFORM_KEY_SECRET: randomUUID() }), /cannot be opened/);
  F.atomic(file, F.encoded({ gemini: records.groq }));
  assert.throws(() => v.delivery(env), /cannot be opened/);
  F.atomic(file, F.encoded(records));
  v.change({ provider: 'groq', action: 'disable' });
  out = workerEnv(l, env, v);
  assert.ok(!out.GROQ_API_KEY && !out.GROQ_API_KEY_2);
  v.change({ provider: 'groq', action: 'environment' });
  assert.ok(v.delivery(env).GROQ_API_KEY === env.GROQ_API_KEY);
  v.change({ provider: 'gemini', action: 'disable' });
  assert.ok(!v.delivery(env).GOOGLE_API_KEY);
  assert.ok(!JSON.stringify(doctor(l.root, env)).includes(mb));
  const b = await import('../scripts/backup.js');
  fs.writeFileSync(l.envFile, 'LOCAL_CONTROL_TOKEN=' + env.LOCAL_CONTROL_TOKEN);
  const bundle = b.buildBundle({ dir: l.root, withKeys: true });
  assert.ok(
    !Object.hasOwn(bundle.files, '.env') && !Object.keys(bundle.files).some((k) => k.includes('.local-control'))
  );
  fs.unlinkSync(master);
  assert.throws(() => localVault(l, env), /Restore/);
  assert.ok(!exists(master));
});
test('five-minute capability is single-use, session is HttpOnly, owner creation and password reset need local access', () => {
  const { l } = install();
  F.adopt(l);
  let now = 1000;
  const a = localAuth(l, { now: () => now });
  const expired = a.ticket();
  now += TICKET_MS;
  assert.throws(() => a.exchange(expired), /expired/);
  const fresh = a.ticket(),
    cookie = a.exchange(fresh);
  assert.match(cookie, /HttpOnly.*SameSite=Strict/);
  assert.throws(() => a.exchange(fresh), /already used/);
  const req = { headers: { cookie: cookie.split(';')[0] } };
  const limited = a.read(req);
  assert.ok(limited.limited);
  assert.throws(() => a.create(limited, 'short'));
  a.create(limited, password);
  assert.ok(hasOwner(l));
  assert.ok(!a.read(req));
  assert.throws(() => a.login({ password: 'wrong' }));
  assert.ok(a.login({ password }));
  resetOwner(l);
  assert.ok(!hasOwner(l));
  assert.throws(() => a.login({ password }));
});
test('HTTP setup/link exchange, owner-only control, strict origin + CSRF, masked status, real fake-child lifecycle, no tree left behind', async () => {
  const x = await app();
  try {
    assert.equal((await x.req('settings')).status, 401);
    const page = await fetch(x.origin + '/platform/app');
    assert.ok(page.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.match(await page.text(), /Local control/);
    assert.equal(
      (await x.req('exchange', { ticket: x.ticket }, { origin: 'https://other.invalid' })).status,
      403
    );
    await x.login();
    assert.equal((await x.req('exchange', { ticket: x.ticket })).status, 401);
    assert.equal((await x.req('start', {}, { 'x-platform-csrf': '' })).status, 403);
    assert.equal((await x.req('qr', {})).status, 200);
    await until(() => x.supervisor.state === 'waiting for QR');
    assert.ok((await x.req('link')).body.qr.startsWith('data:image/png;base64,'));
    let status = (await x.req('status')).body;
    assert.ok(!status.qr && !status.code && status.lastMessageAt === null);
    assert.equal((await x.req('pair', { number: phone })).status, 200);
    await until(() => x.supervisor.state === 'waiting for pairing code');
    assert.equal((await x.req('link')).body.code, 'ABCD1234');
    await x.req('start', {});
    await until(() => x.supervisor.state === 'connected');
    status = (await x.req('status')).body;
    assert.equal(status.lastMessageAt, '2026-01-02T03:04:05.000Z');
    assert.deepEqual(status.alerts, ['outbox']);
    assert.deepEqual(status.providerHealth.groq, ['active']);
    assert.equal(status.mode, 'run');
    const pids = F.json(path.join(x.root, 'fixture-pids'));
    await x.req('restart', {});
    await until(() => x.supervisor.state === 'connected');
    assert.ok(pids.every((pid) => !pidAlive(pid)));
    const again = F.json(path.join(x.root, 'fixture-pids'));
    await x.req('stop', {});
    assert.ok(again.every((pid) => !pidAlive(pid)));
    assert.equal(x.supervisor.state, 'stopped');
    fs.mkdirSync(x.l.sessions);
    fs.writeFileSync(path.join(x.l.sessions, 'creds.json'), 'fake');
    fs.writeFileSync(path.join(x.l.sessions, 'unrelated.json'), 'keep');
    assert.equal((await x.req('disconnect', {})).status, 400);
    assert.ok(exists(path.join(x.l.sessions, 'creds.json')));
    assert.equal((await x.req('disconnect', { confirm: 'UNLINK' })).status, 200);
    assert.ok(!exists(path.join(x.l.sessions, 'creds.json')));
    assert.equal(text(path.join(x.l.sessions, 'unrelated.json')), 'keep');
    // A contended existing login is never killed, cleared, or adopted.
    fs.writeFileSync(
      path.join(x.l.sessions, 'session.lock'),
      JSON.stringify({ pid: process.pid, host: os.hostname() })
    );
    assert.equal((await x.req('start', {})).status, 409);
    assert.ok(doctor(x.root, x.env).errors.some((e) => e.includes('worker')));
    const logs = x.logs.join('\n');
    assert.match(logs, /Local control: http:\/\/127\.0\.0\.1:/);
    assert.match(logs, /Worker: stopped/);
    for (const privateValue of [
      x.ticket,
      password,
      phone,
      'ABCD1234',
      'fake-device-link',
      text(path.join(x.l.home, 'master.key')),
    ])
      assert.ok(!logs.includes(privateValue));
  } finally {
    await x.close();
  }
});
test('busy port diagnostic, optional next port, bounded retries and shutdown cancellation', async () => {
  const x = install(),
    blocker = http.createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  const port = blocker.address().port;
  try {
    await assert.rejects(startControl({ ...x, port }), (e) => e.message.includes(busyCommand(port)));
    assert.ok(!F.registration(x.l));
    const logs = [];
    const s = await startControl({
      ...x,
      port,
      nextPort: true,
      log: (s) => logs.push(s),
      workerOptions: { worker: fixture, delay: 30, maxRetries: 2 },
    });
    try {
      assert.notEqual(new URL(s.origin).port, String(port));
      fs.writeFileSync(path.join(x.root, 'fixture-crash'), '');
      await s.supervisor.serial(() => s.supervisor.start());
      await until(() => s.supervisor.retries === 2 && !s.supervisor.desired && !s.supervisor.child);
      assert.equal(s.supervisor.state, 'stopped');
      assert.equal(logs.filter((x) => x === 'Worker: starting').length, 3);
    } finally {
      await s.close();
    }
  } finally {
    await new Promise((ok) => blocker.close(ok));
  }
});
test('off-by-default dispatch and production/remote guard rails; redirected launcher never prints a ticket or account details', async () => {
  const { useLocalControl } = await import('../platform/local/mode.js');
  assert.ok(useLocalControl({ PLATFORM_ENABLED: '1' }));
  assert.ok(!useLocalControl({ PLATFORM_SECRET: randomUUID() }));
  assert.ok(!useLocalControl({ TENANT_WORKER_MODE: 'link', PLATFORM_MODE: 'local' }));
  assert.ok(exposure({}).loopback);
  assert.throws(() => exposure({ PLATFORM_HOST: '0.0.0.0' }), /strong/);
  assert.throws(() => exposure({ PLATFORM_HOST: '0.0.0.0', LOCAL_CONTROL_TOKEN: randomUUID() }), /https/);
  assert.throws(() => exposure({ NODE_ENV: 'production', PLATFORM_DEV_SHOW_CODES: '1' }), /SHOW_CODES/);
  assert.ok(
    exposure({
      PLATFORM_HOST: '0.0.0.0',
      LOCAL_CONTROL_TOKEN: randomUUID(),
      PLATFORM_PUBLIC_URL: 'https://control.invalid',
    }).remote
  );
  const x = install(),
    argv = [path.join(repo, 'src', 'index.js')],
    port = await available();
  const env = { ...x.env, ENV_FILE: x.l.envFile, PLATFORM_ENABLED: '1', PLATFORM_PORT: String(port) };
  const proc = spawn(process.execPath, argv, { cwd: x.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  proc.stdout.on('data', (s) => {
    output += s;
  });
  proc.stderr.on('data', (s) => {
    output += s;
  });
  try {
    await until(() => output.includes('No interactive terminal'));
    assert.ok(!output.includes('#login=') && !output.includes(phone));
    assert.ok(!exists(x.l.data) && !exists(x.l.sessions));
  } finally {
    const end = once(proc, 'exit');
    proc.kill();
    await end;
  }
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'doctor.js'), 'local'], {
    cwd: x.root,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Adoption paths/);
  const classic = install(),
    classicEnv = { ...classic.env, ENABLE_WEB: 'false', ENV_FILE: classic.l.envFile, PLATFORM_ENABLED: '0' };
  const classicProc = spawn(process.execPath, argv, {
    cwd: classic.root,
    env: classicEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let raw = '';
  classicProc.stdout.on('data', (s) => {
    raw += s;
  });
  classicProc.stderr.resume();
  try {
    await until(() => raw.includes('DRY RUN'));
    assert.ok(!exists(classic.l.home));
    assert.ok(exists(path.join(classic.l.data, 'assistant.db')));
  } finally {
    const end = once(classicProc, 'exit');
    classicProc.kill();
    await end;
  }
});
test('actual controller termination releases the whole fake process tree, not just its direct child', async () => {
  const x = install(),
    port = await available();
  const parent = spawn(process.execPath, [path.join(repo, 'test/fixtures/local-parent.mjs')], {
    cwd: x.root,
    env: { ...x.env, ENV_FILE: x.l.envFile, PLATFORM_PORT: String(port) },
    stdio: 'ignore',
  });
  const exited = once(parent, 'exit');
  try {
    const file = path.join(x.root, 'fixture-pids');
    await until(() => exists(file));
    const pids = F.json(file);
    parent.kill('SIGKILL');
    await exited;
    const running = (pid) => {
      if (!pidAlive(pid)) return false; // Linux container PID 1 may retain an already dead zombie.
      if (process.platform === 'linux') {
        try {
          return !/\) Z /.test(text(`/proc/${pid}/stat`));
        } catch {
          return false;
        }
      }
      return true;
    };
    await until(() => pids.every((p) => !running(p)));
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) {
      parent.kill();
      await exited;
    }
  }
});
test('actual worker config sees local edits, legacy layers, and revoked aliases without reloading control secrets from default dotenv', () => {
  const x = install(),
    { l, env } = x;
  fs.writeFileSync(l.envFile, `PLATFORM_SECRET=${randomUUID()}\nGROQ_API_KEY=${randomUUID()}\n`);
  F.adopt(l);
  const v = localVault(l, env);
  v.change({ provider: 'groq', action: 'disable' });
  S.applySettings(
    l,
    env,
    opt(l, env, {
      'business.languages': ['Urdu'],
      'owner.languages': ['English'],
      'business.respond.mode': 'allowlist',
      'business.respond.allowlist': [phone],
      'owner.name': 'Local fixture',
      'bot.persona': 'helpful',
      'worker.MY_NUMBER': phone,
      'worker.VOICE_REPLY_MODE': 'off',
      'catalog.items': [{ id: 'test-sku', name: 'Fake item', price: 99 }],
      'features.multiAgent': true,
    })
  );
  const href = new URL('../src/config/env.js', import.meta.url).href;
  const proc = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {config} from ${JSON.stringify(href)};const p=config.owner.profile;console.log(JSON.stringify({tenant:config.tenant.slug,owner:config.owner.name,languages:p.owner.languages,business:p.business.languages,respond:p.business.respond.mode,catalog:p.catalog.items[0].id,voice:config.tts.mode,number:config.owner.number===process.env.MY_NUMBER,noSecrets:!process.env.PLATFORM_SECRET&&!config.keys.groq,agents:p.features.multiAgent}))`,
    ],
    { cwd: x.root, env: workerEnv(l, env, v), encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(proc.status, 0);
  assert.deepEqual(JSON.parse(proc.stdout), {
    tenant: 'default',
    owner: 'Local fixture',
    languages: ['English'],
    business: ['Urdu'],
    respond: 'allowlist',
    catalog: 'test-sku',
    voice: 'off',
    number: true,
    noSecrets: true,
    agents: true,
  });
});
test('Windows drive, absolute dotenv override, backslash and space resolve without shell quoting', () => {
  const win = path.win32,
    x = F.resolvedLayout(
      'C:\\Work space\\Clinic',
      {
        CONFIG_DIR: 'settings\\my config',
        ENV_FILE: 'D:\\Secrets folder\\business.env',
        SESSION_FOLDER: '.\\links\\phone',
        TENANT: 'original',
      },
      win
    );
  assert.equal(x.config, 'C:\\Work space\\Clinic\\settings\\my config');
  assert.equal(x.envFile, 'D:\\Secrets folder\\business.env');
  assert.equal(x.sessions, 'C:\\Work space\\Clinic\\links\\phone');
  assert.equal(x.slug, 'original');
  const share = String.raw`\\fixture-host\private share\Shop`;
  const unc = F.resolvedLayout(share, { DATA_DIR: 'tenant data', ENV_FILE: String.raw`D:\Local settings\shop.env` }, win);
  assert.equal(unc.data, win.join(share, 'tenant data'));
  assert.equal(unc.envFile, String.raw`D:\Local settings\shop.env`);
});
test('explicit remote mode requires token AND password, refuses ticket exchange, sets secure cookie and rejects noncanonical host', async () => {
  const x = install(),
    port = await available(),
    token = randomUUID(),
    env = {
      ...x.env,
      NODE_ENV: 'production',
      PLATFORM_PUBLIC_URL: 'https://control.example.invalid',
      LOCAL_CONTROL_TOKEN: token,
    };
  await assert.rejects(startControl({ ...x, env, port }), /Create the owner on loopback/);
  F.adopt(x.l);
  const a = localAuth(x.l),
    cookie = a.exchange(a.ticket());
  a.create(a.read({ headers: { cookie: cookie.split(';')[0] } }), password);
  const logs = [];
  const app = await startControl({
    ...x,
    env,
    port,
    terminalLink: () => assert.fail('remote ticket'),
    log: (s) => logs.push(s),
  });
  const call = (op, body, host = 'control.example.invalid') =>
    new Promise((ok, fail) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/platform/local/' + op,
          method: 'POST',
          headers: { host, origin: env.PLATFORM_PUBLIC_URL, 'content-type': 'application/json' },
        },
        (resp) => {
          resp.resume();
          resp.on('end', () => ok(resp));
        }
      );
      r.on('error', fail);
      r.end(JSON.stringify(body));
    });
  try {
    assert.equal((await call('login', { password, token }, 'wrong.invalid')).statusCode, 403);
    assert.equal((await call('login', { password })).statusCode, 401);
    assert.equal((await call('login', { password: 'wrong', token })).statusCode, 401);
    assert.equal((await call('exchange', { ticket: 'fixture' })).statusCode, 401);
    const r = await call('login', { password, token });
    assert.equal(r.statusCode, 200);
    assert.match(r.headers['set-cookie'][0], /^__Host-.*; HttpOnly; SameSite=Strict;.*; Secure$/);
    assert.ok(logs.some((s) => s.includes('HTTPS')) && !logs.join('').includes(token));
  } finally {
    await app.close();
  }
});
