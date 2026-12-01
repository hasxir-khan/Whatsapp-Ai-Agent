import { noUnixSignal } from './posix.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import initSqlJs from 'sql.js';
const repo = fileURLToPath(new URL('../', import.meta.url)),
  suite = fs.mkdtempSync(path.join(os.tmpdir(), 'wa first run '));
after(() => fs.rmSync(suite, { recursive: true, force: true }));
process.env.ENV_FILE = path.join(suite, 'fake.env');
process.env.SESSION_FOLDER = path.join(suite, 'sessions');
process.env.DATA_DIR = path.join(suite, 'data');
process.env.CONFIG_DIR = path.join(suite, 'config');
const { layoutFor, adopt } = await import('../platform/local/files.js'),
  { startControl } = await import('../platform/local/server.js');
const { localDatabase } = await import('../platform/local/database.js'),
  { startChecklist } = await import('../platform/local/start-checklist.js');
const { blankDatabase } = await import('../src/utils/db.js'),
  { hash, namespace, backupBytes, scalar, openImage, GENERATION, setInternal } = await import(
    '../src/utils/dbImages.js'
  );
const { recordExit } = await import('../platform/local/worker-log.js');
const SQL = await initSqlJs(),
  phone = '1202555' + '0160',
  canary = 'fiction-' + randomUUID();
function install(extra = {}) {
  const root = fs.mkdtempSync(path.join(suite, 'shop ')),
    env = {
      PATH: process.env.PATH,
      HOME: suite,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      TENANT: 'first-run-fixture',
      MY_NUMBER: phone,
      DRY_RUN: '1',
      ENV_FILE: path.join(root, 'empty.env'),
      ...extra,
    };
  fs.mkdirSync(root + '/config');
  for (const n of ['owner.example.json', 'countries.json'])
    fs.copyFileSync(path.join(repo, 'config', n), path.join(root, 'config', n));
  const l = layoutFor(root, env);
  return { root, l, env, file: path.join(l.data, 'assistant.db') };
}
async function controller(x, options = {}) {
  const portServer = net.createServer().listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise((ok) => portServer.close(ok));
  let ticket, csrf, cookie;
  const lines = [];
  const app = await startControl({
    ...x,
    port,
    nextPort: true,
    log: (s) => lines.push(s),
    terminalLink: (url) => {
      ticket = new URLSearchParams(new URL(url).hash.slice(1)).get('login');
    },
    workerOptions: { worker: path.join(repo, 'test/fixtures/local-worker.mjs'), ...options },
  });
  const call = async (op, body) => {
    const r = await fetch(app.origin + '/api/platform/local/' + op, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin: app.origin,
        'content-type': 'application/json',
        cookie: cookie || '',
        'x-platform-csrf': csrf || '',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return { code: r.status, data: await r.json() };
  };
  const login = async () => {
    assert.equal((await call('exchange', { ticket })).code, 200);
    csrf = (await call('me')).data.csrf;
    assert.equal((await call('password', { password: randomUUID() })).code, 200);
    csrf = (await call('me')).data.csrf;
  };
  return { ...app, call, login, lines };
}
async function until(f) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    if (await f()) return;
    await pause(30);
  }
  throw Error('Expected transition did not happen');
}
function image(x, { snapshot = false, tenant = namespace(x.file, x.l.slug), floor } = {}) {
  const db = blankDatabase(SQL);
  try {
    db.run("INSERT INTO messages(number,role,content,created_at) VALUES(?,'user',?,'2000-01-01')", [
      phone,
      canary,
    ]);
    if (floor) setInternal(db, GENERATION, floor);
    return snapshot
      ? backupBytes(db, tenant, { now: new Date(), days: 0, retryHours: 48 }, x.l.slug)
      : Buffer.from(db.export());
  } finally {
    db.close();
  }
}
function snapshot(x, bytes, { days = 0, root = x.l.data + '-backups', digest = hash(bytes) } = {}) {
  const dir = path.join(root, namespace(x.file, x.l.slug));
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const f = path.join(
    dir,
    new Date(Date.now() - days * 86400000).toISOString().replaceAll(':', '-') + '-' + digest + '.sqlite'
  );
  fs.writeFileSync(f, bytes, { mode: 0o600 });
  return f;
}
const read = (f) => fs.readFileSync(f, 'utf8');
const doc = (x, section, args = [], e = {}) =>
  spawnSync(
    process.execPath,
    [...args, path.join(repo, 'scripts/doctor.js'), ...(section ? [section] : [])],
    { cwd: x.root, env: { ...x.env, ...e }, encoding: 'utf8', timeout: 15000 }
  );

for (const kind of ['missing', 'empty', 'corrupt'])
  for (const copy of ['none', 'previous', 'backup'])
    test(`adopted ${kind} DB / ${copy}: inspect only, require owner choice, preserve original`, async () => {
      const x = install({ PRIVACY_RETENTION_DAYS: '7' });
      fs.mkdirSync(x.l.data);
      fs.writeFileSync(
        x.file + '.safety.json',
        JSON.stringify({ tenant: namespace(x.file, x.l.slug), initializedAt: new Date().toISOString() })
      );
      const raw = kind === 'empty' ? '' : canary;
      if (kind !== 'missing') fs.writeFileSync(x.file, raw);
      const bytes = image(x, { snapshot: copy === 'backup' }),
        source = copy === 'previous' ? x.file + '.prev' : copy === 'backup' ? snapshot(x, bytes) : null;
      if (copy === 'previous') fs.writeFileSync(source, bytes);
      const app = await controller(x);
      try {
        const db = localDatabase(x.l, x.env),
          v = await db.inspect();
        assert.equal(v.state, kind);
        assert.equal(v.choices.length, source ? 1 : 0);
        await assert.rejects(
          app.supervisor.serial(() => app.supervisor.start()),
          /Database needs attention/
        );
        assert.ok(!app.supervisor.child && !app.supervisor.desired);
        assert.equal(app.supervisor.retries, 0);
        const choice = v.choices[0]?.id || 'fresh',
          request = { choice, revision: v.revision };
        await assert.rejects(db.recover({ ...request, confirm: 'yes' }));
        if (kind === 'missing') assert.ok(!fs.existsSync(x.file));
        else assert.equal(read(x.file), raw);
        assert.ok(!fs.readdirSync(x.l.data).some((n) => n.includes('quarantine')));
        await db.recover({ ...request, confirm: source ? 'RESTORE' : 'START FRESH' });
        assert.ok(!app.supervisor.child);
        const restored = openImage(SQL, fs.readFileSync(x.file));
        try {
          assert.equal(scalar(restored, 'SELECT count(*) FROM messages'), source ? 1 : 0);
          if (source) assert.equal(scalar(restored, 'SELECT content FROM messages'), '[purged]');
        } finally {
          restored.close();
        }
        if (source) assert.deepEqual(fs.readFileSync(source), bytes);
        const q = fs.readdirSync(x.l.data).filter((n) => n.includes('.quarantine-'));
        assert.equal(q.length, kind === 'missing' ? 0 : 1);
        if (q.length) assert.equal(read(path.join(x.l.data, q[0])), raw);
        assert.equal((await db.inspect(true)).state, 'ready');
        assert.ok(!JSON.stringify(v).includes(canary));
      } finally {
        await app.close();
      }
    });
test('new vs loss of whole volume; CSRF/owner-only recovery, stale view and session-lock refusal', async () => {
  const x = install(),
    app = await controller(x);
  try {
    assert.equal((await app.call('db-recover', { choice: 'fresh' })).code, 401);
    await app.login();
    const status = async () => (await app.call('status')).data;
    assert.equal((await status()).database.state, 'new');
    assert.match((await status()).checklist.session, /No session.*QR/);
    assert.ok(!fs.existsSync(x.l.sessions));
    fs.mkdirSync(x.l.data);
    fs.writeFileSync(x.file, image(x));
    await app.call('db-check', {});
    assert.equal((await status()).database.state, 'ready');
    fs.unlinkSync(x.file);
    const { data: d } = await app.call('db-check', {});
    assert.equal(d.state, 'missing');
    const body = { choice: 'fresh', confirm: 'START FRESH', revision: d.revision };
    fs.writeFileSync(x.file, canary);
    assert.equal((await app.call('db-recover', body)).code, 409);
    assert.equal(read(x.file), canary);
    fs.mkdirSync(x.l.sessions, { recursive: true });
    const lock = path.join(x.l.sessions, 'session.lock');
    fs.writeFileSync(lock, JSON.stringify({ host: os.hostname(), pid: process.pid }));
    assert.equal((await app.call('db-recover', body)).code, 409);
    fs.unlinkSync(lock);
    body.revision = (await app.call('db-check', {})).data.revision;
    assert.equal((await app.call('db-recover', body)).code, 200);
    assert.equal((await status()).running, false);
  } finally {
    await app.close();
  }
});
test('offer retained, correct-tenant and privacy-eligible images only; reject tamper and path injection at commit', async () => {
  const x = install({ DB_BACKUP_RETENTION_DAYS: '1' });
  adopt(x.l);
  fs.mkdirSync(x.l.data);
  fs.writeFileSync(x.file, '');
  const floor = randomUUID();
  fs.writeFileSync(x.file + '.safety.json', JSON.stringify({ floor }));
  fs.writeFileSync(x.file + '.prev', image(x));
  snapshot(x, image(x, { snapshot: true }));
  snapshot(x, image(x, { snapshot: true, floor, tenant: 'other' }));
  const good = image(x, { snapshot: true, floor });
  snapshot(x, good, { days: 2 });
  snapshot(x, good, { digest: 'a'.repeat(64) });
  const file = snapshot(x, good);
  const db = localDatabase(x.l, x.env),
    v = await db.inspect();
  assert.equal(v.choices.length, 1);
  assert.equal(v.fresh, false);
  const request = { revision: v.revision, confirm: 'RESTORE' };
  await assert.rejects(db.recover({ ...request, choice: '../../other.db' }));
  await assert.rejects(db.recover({ ...request, choice: 'fresh', confirm: 'START FRESH' }));
  fs.writeFileSync(file, 'broken');
  await assert.rejects(db.recover({ ...request, choice: v.choices[0].id }));
  assert.equal(read(x.file), '');
  fs.writeFileSync(x.file + '.safety.json', JSON.stringify({ tenant: 'other' }));
  assert.equal((await db.inspect(true)).state, 'blocked');
});
test('local worker rechecks under its own lock and never repairs a corrupt DB during the preflight-to-fork race', () => {
  const x = install();
  adopt(x.l);
  fs.mkdirSync(x.l.data);
  fs.writeFileSync(x.file, canary);
  fs.writeFileSync(x.file + '.prev', image(x));
  const r = spawnSync(process.execPath, [path.join(repo, 'test/fixtures/db-worker.mjs'), 'open'], {
    cwd: x.root,
    env: { ...x.env, DATA_DIR: x.l.data, SESSION_FOLDER: x.l.sessions, LOCAL_CONTROL_WORKER: '1' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /DB_RECOVERY_REQUIRED/);
  assert.equal(read(x.file), canary);
  assert.deepEqual(fs.readdirSync(x.l.data).sort(), ['assistant.db', 'assistant.db.prev']);
});
test('real initDB failure reaches the terminal, private worker log and signed-in UI status without retry', async () => {
  const x = install(), worker = path.join(x.root, 'faulty-volume.mjs');
  const preload = new URL('./fixtures/windows-storage.cjs', import.meta.url).href;
  const entry = new URL('../platform/local/worker.js', import.meta.url).href;
  fs.writeFileSync(worker, `process.env.FIXTURE_FILE_ERROR='1';await import(${JSON.stringify(preload)});await import(${JSON.stringify(entry)});`);
  const app = await controller(x, { worker, delay:10 });
  try {
    await app.login();
    await app.supervisor.serial(() => app.supervisor.start());
    await until(() => !app.supervisor.child && !app.supervisor.desired);
    const { data, code } = await app.call('status');
    assert.equal(code,200); assert.equal(data.retries,0); assert.equal(data.state,'stopped');
    const log = read(path.join(x.l.home, 'worker.log')).trim().split('\n');
    assert.equal(log.length,1);
    const reason = JSON.parse(log[0]).cause;
    assert.match(reason,/checkpoint failed: fsync file \(ENOSPC\).*Free space/);
    assert.equal(data.lastExit.cause,reason); assert.ok(app.lines.some(line => line.includes(reason)));
    for (const text of [log[0], JSON.stringify(data.lastExit), app.lines.join(' ')])
      assert.ok(!text.includes('private-fixture-canary'));
  } finally { await app.close(); }
});
test('exit, signal, private bounded log tail, rotation and explicit exhaustion survive retry state changes', async t => {
  const x = install();
  fs.writeFileSync(path.join(x.root, 'private-canary'), canary);
  const app = await controller(x, {
    worker: path.join(repo, 'test/fixtures/local-fail.mjs'),
    delay: 30,
    maxRetries: 1,
  });
  try {
    await app.supervisor.serial(() => app.supervisor.start());
    await until(() => !app.supervisor.child && !app.supervisor.desired);
    const v = app.supervisor.snapshot(),
      file = path.join(x.root, v.logPath);
    assert.equal(v.state, 'retries exhausted');
    assert.equal(v.lastExit.code, 17);
    assert.equal(v.lastExit.signal, null);
    const raw = read(file),
      records = raw.trim().split('\n').map(JSON.parse);
    assert.equal(records.length, 2);
    assert.ok(
      records.every(
        (r) =>
          r.stderr.includes('Operation not permitted. Check Windows permissions and file locks.') &&
          r.stdout.includes('[private output omitted]')
      )
    );
    assert.ok(![raw, JSON.stringify(v), app.lines.join(' ')].some((s) => s.includes(canary)));
    assert.equal(
      app.lines.filter((s) => s.startsWith('Worker: stopped') && s.includes('Exit code 17')).length,
      2
    );
    assert.ok(app.lines.some((s) => s.includes('Retry 1/1') && s.includes('Exit code 17')));
    assert.ok(app.lines.some((s) => s.includes('Retries exhausted')));
    recordExit(x.l.home, records[0], 32);
    assert.ok(fs.existsSync(file + '.1'));
    await t.test('POSIX signal is reported', { skip: noUnixSignal }, async () => {
      fs.writeFileSync(path.join(x.root, 'signal-worker'), '');
      await app.supervisor.serial(() => app.supervisor.start());
      await until(() => !app.supervisor.desired);
      assert.equal(app.supervisor.snapshot().lastExit.signal, 'SIGTERM');
    });
  } finally {
    await app.close();
  }
});
test('same-owner legacy credentials (no marker), confirmed mode, restart/key/retry gates; LID is not a phone and pairing request is not identity', async () => {
  const x = install();
  fs.mkdirSync(x.l.data);
  fs.writeFileSync(x.file, image(x));
  fs.mkdirSync(x.l.sessions);
  const creds = path.join(x.l.sessions, 'creds.json');
  fs.writeFileSync(creds, JSON.stringify({ me: { id: phone + ':8@s.whatsapp.net' } }));
  const app = await controller(x);
  try {
    await app.login();
    const { checklist: c } = (await app.call('status')).data;
    assert.equal(c.identity, 'owner');
    assert.equal(c.confirmation, true);
    assert.ok(!JSON.stringify(c).includes(phone));
    assert.equal((await app.call('start', {})).code, 409);
    assert.equal((await app.call('restart', { confirmMode: 'allowlist' })).code, 409);
    assert.equal((await app.call('qr', {})).code, 200);
    await until(() => app.supervisor.state === 'waiting for QR');
    assert.equal((await app.call('start', {})).code, 409);
    assert.ok(!app.supervisor.child);
    assert.equal((await app.call('start', { confirmMode: 'all' })).code, 200);
    await until(() => app.supervisor.state === 'connected');
    const { rev } = (await app.call('settings')).data;
    assert.equal(
      (await app.call('settings', { rev, patch: { 'business.respond.mode': 'allowlist' } })).code,
      200
    );
    assert.equal((await app.call('key', { action: 'disable', provider: 'groq' })).code, 409);
    assert.ok(!app.supervisor.child);
    assert.equal((await app.call('start', { confirmMode: 'allowlist' })).code, 200);
    await app.call('stop', {});
    fs.writeFileSync(creds, JSON.stringify({ me: { id: phone + '@lid' } }));
    assert.equal(startChecklist(x.l, x.env).identity, 'unknown');
    fs.writeFileSync(creds, JSON.stringify({ me: { id: '1202555' + '0173@s.whatsapp.net' } }));
    assert.equal(startChecklist(x.l, { ...x.env, PAIRING_NUMBER: phone }).confirmation, false);
  } finally {
    await app.close();
  }
});
test('doctor separates absence, lost live, zero bytes, unreadable; recognized feature flags; local publication is one nonblocking line', () => {
  const x = install({ PLATFORM_ENABLED: '1' });
  const dry = (section) => doc(x, section).stdout;
  assert.match(dry('memory'), /missing; no previous state/);
  fs.mkdirSync(x.l.data);
  fs.writeFileSync(x.file + '.safety.json', '{}');
  fs.writeFileSync(
    path.join(x.l.config, 'owner.json'),
    JSON.stringify({ features: { orderTracking: true, crm: true } })
  );
  let out = dry();
  assert.match(out, /Live database is missing; previous/);
  assert.doesNotMatch(out, /No database yet|Live database failed|Unknown flags .*orderTracking/);
  assert.equal((out.match(/Legal publication/g) || []).length, 1);
  fs.writeFileSync(x.file, '');
  out = dry('local');
  assert.match(out, /zero bytes/);
  assert.doesNotMatch(out, /No database yet|Live database failed/);
  fs.writeFileSync(x.file, canary);
  out = dry('memory');
  assert.match(out, /failed its read-only check/);
  assert.ok(!out.includes(canary));
});
test('mocked catalog: both named models, second page, unavailable/partial/absent; generation 503 and 429 retry later without auth advice', () => {
  const x = install({
      GROQ_API_KEY: 'fiction-a',
      GEMINI_API_KEY: 'fiction-b',
      GEMINI_MODELS: 'test-chat',
      GEMINI_VISION_MODELS: 'test-chat',
      GROQ_MODELS: 'llama-3.3-70b-versatile',
      EMBED_MODEL: 'text-embedding-004',
    }),
    hook = path.join(x.root, 'provider.cjs');
  fs.writeFileSync(
    hook,
    `global.fetch=async input=>{const u=new URL(input), s=process.env.SCENE, page=u.searchParams.has('pageToken'), gen=u.pathname.includes('generateContent');if(gen)return new Response('',{status:Number(s)||200});if(s==='failed'||(page&&s==='partial'))return new Response('',{status:503});if(u.hostname.includes('groq'))return Response.json({data:s==='absent'?[]:[{id:'llama-3.3-70b-versatile'}]});return Response.json(page?{models:s==='absent'?[]:[{name:'models/text-embedding-004'}]}:{models:[{name:'models/test-chat'}],nextPageToken:'two'});}`
  );
  for (const scene of ['listed', 'partial', 'failed', 'absent', '429', '503']) {
    const g = doc(x, ['429', '503'].includes(scene) ? 'gemini' : 'models', ['--require', hook], {
        SCENE: scene,
      }),
      s = g.stdout;
    assert.equal(g.status, 0);
    for (const m of ['text-embedding-004', 'llama-3.3-70b-versatile'])
      assert.equal(s.includes('unknown model ' + m), scene === 'absent');
    if (['partial', 'failed'].includes(scene)) assert.match(s, /names not verified/);
    if (['429', '503'].includes(scene)) {
      assert.match(s, /Retry/i);
      assert.doesNotMatch(s, /check key permissions|Blocking issues:/);
    }
  }
  const win = path.join(x.root, 'windows.cjs');
  fs.writeFileSync(win, `Object.defineProperty(process,'platform',{value:'win32'});`);
  const s = doc(x, 'runtime', ['--require', win]).stdout;
  assert.match(s, /Suggestions:[\s\S]+WSL/);
  assert.doesNotMatch(s, /⚠️[^\n]*WSL/);
});
test('simulated Windows file API: private file flush + write-through rename, fail closed on ACL or commit failure', () => {
  const x = install(),
    hook = path.join(x.root, 'native.cjs');
  // No native claim: replay the constraints of Win32 stat bits and directory
  // handles. The real native call / filesystem / ACL still need a laptop.
  fs.writeFileSync(
    hook,
    `Object.defineProperty(process,'platform',{value:'win32'});
    const fs=require('node:fs'), Module=require('node:module'), cp=require('node:child_process');
    const load=Module._load, open=fs.openSync, flush=fs.fsyncSync; let flushed=false;
    fs.openSync=(p,...a)=>{if(fs.statSync(p,{throwIfNoEntry:false})?.isDirectory())throw Object.assign(Error('no directory handle'),{code:'EPERM'});return open(p,...a)};
    fs.fsyncSync=fd=>{flush(fd);flushed=true};
    Module._load=function(name,...a){if(name!=='koffi')return load.call(this,name,...a);return {load:dll=>({func:sig=>{
      if(sig.includes('GetLastError'))return ()=>32;
      return (from,to,flags)=>{if(!flushed||flags!==9||!sig.includes('MoveFileExW')||dll!=='kernel32.dll')throw Error('invalid publish');if(process.env.REJECT_MOVE)return 0;fs.renameSync(from,to);return 1}
    }})}};
    cp.spawnSync=(exe,args,o)=>({status:exe==='powershell.exe'&&o.env.WA_CHECK_PATH&&args.at(-1).includes('GetAccessRules')&&!process.env.REJECT_ACL?0:1});
    Module.syncBuiltinESMExports();`
  );
  const io = new URL('../src/utils/dbFiles.js', import.meta.url).href,
    win = new URL('../src/utils/windowsDbFiles.js', import.meta.url).href;
  const code = `import fs from 'node:fs';import {publish} from ${JSON.stringify(io)};import{privateSnapshot}from ${JSON.stringify(win)};publish('file','committed');process.exitCode=privateSnapshot('file',{isFile:()=>true,mode:0o666})?0:2;`;
  const run = (e) =>
    spawnSync(process.execPath, ['--require', hook, '--input-type=module', '-e', code], {
      cwd: x.root,
      env: { ...x.env, LOCAL_CONTROL_WORKER: '1', ...e },
      encoding: 'utf8',
    });
  assert.equal(run({}).status, 0);
  assert.equal(read(path.join(x.root, 'file')), 'committed');
  assert.equal(run({ REJECT_ACL: '1' }).status, 2);
  assert.equal(run({ LOCAL_CONTROL_WORKER: '' }).status, 0);
  assert.equal(run({ LOCAL_CONTROL_WORKER: '', REJECT_ACL:'1' }).status, 2);
  fs.writeFileSync(path.join(x.root, 'file'), 'original');
  const locked = run({ REJECT_MOVE: '1' });
  assert.notEqual(locked.status, 0); assert.match(locked.stderr,/EBUSY/);
  assert.equal(read(path.join(x.root, 'file')), 'original');
});
test('Cloud phone ID is not a phone number: only matching stored webhook evidence identifies the owner', async () => {
  const x = install({ TRANSPORT: 'cloud', CLOUD_PHONE_ID: 'fixture-id' });
  adopt(x.l);
  fs.mkdirSync(x.l.data);
  const db = blankDatabase(SQL);
  try {
    db.run('INSERT INTO settings(key,value) VALUES(?,?)', [
      'cloud_connected_phone',
      JSON.stringify({ phoneId: 'fixture-id', number: phone }),
    ]);
    fs.writeFileSync(x.file, db.export());
  } finally {
    db.close();
  }
  for (const env of [x.env, { ...x.env, CLOUD_PHONE_ID: 'other' }]) {
    const d = await localDatabase(x.l, env).inspect();
    const c = startChecklist(x.l, env, d);
    assert.equal(c.identity, env.CLOUD_PHONE_ID === 'fixture-id' ? 'owner' : 'unknown');
    assert.ok(c.confirmation);
    assert.ok(!JSON.stringify(d).includes(phone));
  }
});
test('late open as owner is refused before the real Baileys adapter handles a message, call or retry-store read', async () => {
  const { EventEmitter } = await import('node:events'),
    { BaileysTransport } = await import('../src/transport/baileys.js'),
    { config } = await import('../src/config/env.js');
  const x = install(),
    dir = config.paths.sessions,
    ev = new EventEmitter(),
    seen = [];
  let ended = false,
    delivered = 0,
    opts;
  const sock = {
    ev,
    user: { id: config.owner.number + ':9@s.whatsapp.net' },
    end() {
      ended = true;
    },
    sendMessage() {
      assert.fail('wire send');
    },
  };
  const oldSend = process.send,
    oldLocal = process.env.LOCAL_CONTROL_WORKER;
  config.paths.sessions = x.l.sessions;
  process.env.LOCAL_CONTROL_WORKER = '1';
  process.send = (m) => {
    seen.push(m.code);
  };
  try {
    const transport = new BaileysTransport();
    transport.onMessage(() => delivered++);
    await transport.connect({
      load: async () => ({
        useMultiFileAuthState: async () => ({
          state: { creds: { registered: true }, keys: {} },
          saveCreds: () => {},
        }),
        fetchLatestBaileysVersion: async () => ({ version: [1, 0, 0] }),
        Browsers: { ubuntu: () => [] },
        makeCacheableSignalKeyStore: () => ({}),
        default: (o) => {
          opts = o;
          return sock;
        },
      }),
    });
    await ev.listeners('messages.upsert')[0]({ type: 'notify', messages: [{}] });
    await ev.listeners('connection.update')[0]({ connection: 'open' });
    await assert.rejects(transport.send('fixture', { text: 'no' }), /local_account_not_confirmed/);
    assert.ok(ended);
    assert.deepEqual(seen, ['OWNER_CONFIRM_REQUIRED']);
    assert.equal(delivered, 0);
    assert.equal(ev.listenerCount('call'), 0);
    assert.equal(opts.getMessage({}), undefined);
  } finally {
    config.paths.sessions = dir;
    if (oldLocal === undefined) delete process.env.LOCAL_CONTROL_WORKER;
    else process.env.LOCAL_CONTROL_WORKER = oldLocal;
    if (oldSend) process.send = oldSend;
    else delete process.send;
  }
});
