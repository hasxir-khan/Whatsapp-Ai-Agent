import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { syncDir, publish, physical, existingDirectory } from '../src/utils/dbFiles.js';
import { databaseFailure, databaseReason } from '../src/utils/dbErrors.js';

const repo = path.resolve(import.meta.dirname, '..');
const preload = path.join(repo, 'test', 'fixtures', 'windows-storage.cjs');
const fault = (code) => Object.assign(Error('private-fixture-canary'), { code });
function platform(t, value) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
}
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker fixture # '));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const env = {
    ...Object.fromEntries(
      ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]])
    ),
    HOME: root,
    ENV_FILE: path.join(root, 'absent.env'),
    CONFIG_DIR: root,
    SESSION_FOLDER: path.join(root, 'sessions'),
    DATA_DIR: path.join(root, 'new data'),
    TMP_DIR: path.join(root, 'tmp'),
    TENANT: 'fake-storage',
    DRY_RUN: '1',
    TRANSPORT: 'baileys',
    MY_NUMBER: '12025550127',
    ENABLE_WEB: 'false',
  };
  const run = (args, extra) => {
    const r = spawnSync(process.execPath, args, {
      cwd: root,
      env: { ...env, ...extra },
      encoding: 'utf8',
      input: '/quit\n',
      timeout: 45000,
    });
    assert.ifError(r.error);
    return { code: r.status, output: r.stdout + r.stderr };
  };
  return { root, env, run };
}

test('only unsupported directory open/fsync errors are optional; close every opened handle', (t) => {
  platform(t, 'linux'); // explicitly exercise the POSIX branch even on a Windows host
  let operation,
    code,
    closed = 0;
  t.mock.method(fs, 'openSync', () => {
    if (operation === 'open') throw fault(code);
    return 42;
  });
  t.mock.method(fs, 'fsyncSync', () => {
    if (operation === 'fsync') throw fault(code);
  });
  t.mock.method(fs, 'closeSync', (fd) => {
    assert.equal(fd, 42);
    closed++;
    if (operation === 'close') throw fault(code);
  });
  for (operation of ['open', 'fsync', 'close']) {
    for (code of ['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EIO', 'EACCES', 'ENOSPC']) {
      const before = closed;
      if (operation !== 'close' && ['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(code))
        syncDir('fixture');
      else assert.throws(() => syncDir('fixture'), { code, operation: operation + ' directory' });
      assert.equal(closed - before, operation === 'open' ? 0 : 1);
    }
  }
});

test('standalone Win32 never opens a directory to sync; every file fsync and atomic rename stays mandatory', (t) => {
  const { root } = sandbox(t),
    file = path.join(root, 'live');
  fs.writeFileSync(file, 'old');
  platform(t, 'win32');
  const open = fs.openSync,
    flush = fs.fsyncSync,
    rename = fs.renameSync;
  t.mock.method(fs, 'fchmodSync', () => {
    throw fault('ENOSYS');
  });
  let failOn,
    code,
    events = [];
  t.mock.method(fs, 'openSync', (p, ...args) => {
    assert.notEqual(p, root);
    return open(p, ...args);
  });
  t.mock.method(fs, 'fsyncSync', (fd) => {
    assert.ok(fs.fstatSync(fd).isFile());
    events.push('fsync file');
    if (failOn === 'fsync file') throw fault(code);
    flush(fd);
  });
  t.mock.method(fs, 'renameSync', (a, b) => {
    events.push('rename');
    if (failOn === 'rename') throw fault(code);
    rename(a, b);
  });
  syncDir(root);
  for (failOn of ['fsync file', 'rename'])
    for (code of ['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EIO', 'ENOSPC', 'EBUSY']) {
      events = [];
      assert.throws(() => publish(file, 'new'), { code, operation: failOn });
      assert.deepEqual(events, failOn === 'rename' ? ['fsync file', 'rename'] : ['fsync file']);
      assert.equal(fs.readFileSync(file, 'utf8'), 'old');
      assert.deepEqual(fs.readdirSync(root), ['live']);
    }
  failOn = '';
  events = [];
  publish(file, 'new');
  assert.deepEqual(events, ['fsync file', 'rename']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
});

test('a locked partial does not replace the original rename error with a cleanup error', (t) => {
  const { root } = sandbox(t),
    file = path.join(root, 'live');
  fs.writeFileSync(file, 'old');
  t.mock.method(fs, 'renameSync', () => {
    throw fault('EBUSY');
  });
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (p, ...args) => {
    if (p.startsWith(file + '.partial-')) throw fault('EPERM');
    return rm(p, ...args);
  });
  assert.throws(() => publish(file, 'new'), { code: 'EBUSY', operation: 'rename' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
});

test('unavailable share or volume root is a bounded error, not recursive stack exhaustion', (t) => {
  const dir = path.parse(process.cwd()).root;
  t.mock.method(fs, 'statSync', () => undefined);
  t.mock.method(fs, 'lstatSync', () => undefined);
  for (const fn of [existingDirectory, physical]) assert.throws(() => fn(dir), { code: 'ENOENT' });
});

test('standalone dry worker starts and reopens the verified image; simulator opens its own file', (t) => {
  const { run, env } = sandbox(t);
  for (const [entry, expected] of [
    ['src/index.js', 'New memory created'],
    ['src/index.js', 'Verified memory loaded'],
    ['scripts/simulate.js', 'New memory created'],
  ]) {
    const r = run(['--require', preload, path.join(repo, entry), '--mock']);
    assert.equal(r.code, 0, entry);
    assert.ok(r.output.includes(expected), expected);
  }
  for (const name of ['assistant', 'simulator'])
    assert.ok(fs.statSync(path.join(env.DATA_DIR, name + '.db')).size > 0);
});

test('canned demo gets past database creation with directory EPERM, without using the operator demo folder', async (t) => {
  const { root, env } = sandbox(t);
  // demo deliberately derives its data path from its own module directory.
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const dir of ['src', 'node_modules'])
    fs.symlinkSync(
      path.join(repo, dir),
      path.join(root, dir),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  fs.copyFileSync(path.join(repo, 'scripts', 'demo.js'), path.join(root, 'scripts', 'demo.js'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ['--require', preload, 'scripts/demo.js'], {
    cwd: root,
    env: { ...env, DEMO_HOST: '127.0.0.1', DEMO_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const done = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (s) => {
    output = (output + s).slice(-4096);
    if (output.includes('Demo is up')) child.kill();
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
  try {
    await done;
  } finally {
    clearTimeout(timeout);
  }
  assert.match(output, /Demo is up — no API key/);
  assert.ok(fs.statSync(path.join(root, 'demo', 'data', 'assistant.db')).size > 0);
});

test('standalone initDB terminal diagnostic includes a safe operation, real code and specific action', (t) => {
  const { run } = sandbox(t);
  const r = run(['--require', preload, path.join(repo, 'src/index.js')], { FIXTURE_FILE_ERROR: '1' });
  assert.equal(r.code, 1);
  assert.match(r.output, /checkpoint failed: fsync file \(ENOSPC\).*Free space/);
  assert.doesNotMatch(r.output, /private-fixture-canary/);
  assert.equal(
    databaseReason({ phase: 'checkpoint', operation: 'fsync file', code: 'CANARY-PRIVATE' }),
    null
  );
  assert.equal(databaseReason({ phase: 'checkpoint', operation: 'CANARY-PRIVATE', code: 'EIO' }), null);
  for (const [code, action] of [
    ['EACCES', /permissions|access/i],
    ['EBUSY', /holding/i],
    ['EROFS', /writable/],
    ['EIO', /storage device/],
  ]) {
    assert.match(
      databaseFailure(Object.assign(fault(code), { syscall: 'rename' }), 'checkpoint').message,
      action
    );
  }
});

test('initial checkpoint failure is not cached as a successful init; a later explicit start reopens', (t) => {
  const { run } = sandbox(t);
  const dbURL = new URL('../src/utils/db.js', import.meta.url).href;
  const r = run([
    '--input-type=module',
    '-e',
    `import fs from 'node:fs';import {initDB,dbFile} from ${JSON.stringify(dbURL)};
    const sync=fs.fsyncSync; fs.fsyncSync=fd=>{if(fs.fstatSync(fd).isFile())throw Object.assign(Error('private-fixture-canary'),{code:'EIO'});return sync(fd)};
    for(let i=0;i<2;i++){try{await initDB();process.exit(2)}catch(err){if(err.code!=='EIO')process.exit(3)}}
    fs.fsyncSync=sync;await initDB();if(!fs.existsSync(dbFile()))process.exit(4);`,
  ]);
  assert.equal(r.code, 0);
});

test('checkpoint log tails reconstruct the operation and code without copying private text', async () => {
  const { captureTail } = await import('../platform/local/worker-log.js');
  const stream = Readable.from([
    Buffer.from('Database checkpoint failed: rename (EBUSY). private-fixture-canary\n'),
  ]);
  const lines = captureTail(stream);
  await once(stream, 'end');
  assert.deepEqual(lines, [databaseReason({ phase: 'checkpoint', operation: 'rename', code: 'EBUSY' })]);
  assert.ok(!lines[0].includes('canary'));
});

test('doctor checks existing volume space on first run; cannot-create is distinct from a corrupt DB', (t) => {
  const { root, run, env } = sandbox(t),
    args = [path.join(repo, 'scripts/doctor.js'), 'memory'];
  const first = run(args);
  assert.equal(first.code, 0);
  assert.match(first.output, /\d+ bytes \(\d+% free\)/);
  assert.equal(fs.existsSync(env.DATA_DIR), false);
  const notDir = path.join(root, 'not a folder');
  fs.writeFileSync(notDir, 'private-fixture-canary');
  const bad = run(args, { DATA_DIR: path.join(notDir, 'data') });
  assert.equal(bad.code, 1);
  assert.match(bad.output, /Cannot create or open the database[^\n]*ENOTDIR/);
  assert.doesNotMatch(bad.output, /private-fixture-canary|failed its read-only check/);
});

test('platform SQLite flush uses a writable file handle and still refuses a failed commit', async (t) => {
  const { root } = sandbox(t);
  const db = await import('../platform/db.js');
  const file = path.join(root, 'platform.db');
  await db.initPlatformDb({ file });
  t.after(() => db.closePlatformDb());
  const open = fs.openSync,
    sync = fs.fsyncSync,
    handles = new Map();
  let faulted = false,
    synced = 0;
  t.mock.method(fs, 'openSync', (p, flags, ...rest) => {
    const fd = open(p, flags, ...rest);
    if (p === file + '.tmp') handles.set(fd, flags);
    return fd;
  });
  t.mock.method(fs, 'fsyncSync', (fd) => {
    if (handles.has(fd)) {
      if (handles.get(fd) === 'r' || faulted) throw fault('EPERM');
      synced++;
    }
    sync(fd);
  });
  db.billingTransaction(() => {});
  assert.equal(synced, 1);
  faulted = true;
  assert.throws(() => db.billingTransaction(() => {}), /billing_storage_unavailable/);
});

test('Windows doctor uses native volume fallback and create rights, not POSIX modes or a probe file', (t) => {
  const { root, env, run } = sandbox(t),
    hook = path.join(root, 'volume.cjs');
  fs.writeFileSync(
    hook,
    `Object.defineProperty(process,'platform',{value:'win32'});
    const fs=require('node:fs'), M=require('node:module'), load=M._load;
    fs.statfsSync=()=>{throw Error('unavailable')};
    M._load=function(name,...a){if(name!=='koffi')return load.call(this,name,...a);return {load:()=>({func:sig=>{
      if(sig.includes('GetDiskFreeSpaceExW'))return (p,avail,total)=>{avail.writeBigUInt64LE(30n);total.writeBigUInt64LE(100n);return 1};
      if(sig.includes('CreateFileW'))return (p,rights,share,_,disposition)=>rights===4&&share===7&&disposition===3&&!process.env.DENY_CREATE?17:-1;
      if(sig.includes('CloseHandle'))return h=>Number(h)===17?1:0;
      if(sig.includes('GetLastError'))return ()=>5;
      throw Error('unexpected call');
    }})}}; M.syncBuiltinESMExports();`
  );
  const args = ['--require', hook, path.join(repo, 'scripts/doctor.js'), 'memory'];
  const good = run(args);
  assert.equal(good.code, 0);
  assert.match(good.output, /30 bytes \(30% free\)/);
  assert.match(good.output, /NTFS.*ACLs/);
  assert.doesNotMatch(good.output, /free space unavailable/);
  const bad = run(args, { DENY_CREATE: '1' });
  assert.equal(bad.code, 1);
  assert.match(bad.output, /Cannot create or open the database[^\n]*check directory access \(EACCES\)/);
  assert.equal(fs.existsSync(env.DATA_DIR), false);
});
