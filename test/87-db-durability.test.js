import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./fixtures/db-worker.mjs', import.meta.url));
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-db-interrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data'), file = path.join(data, 'assistant.db');
  const env = { ...process.env, TENANT: 'fake-db', DATA_DIR: data, ENV_FILE: path.join(root, 'absent'), CONFIG_DIR: root,
    TMP_DIR: path.join(root, 'tmp'), DB_BACKUP_DIR: path.join(root, 'backup'), DB_BACKUP_OFFSITE_DIR: '' };
  const invoke = (mode, ...args) => {
    const r = spawnSync(process.execPath, [worker, mode, ...args], { env, encoding: 'utf8', timeout: 45000 });
    assert.ifError(r.error);
    const result = r.stdout.split('\n').find(l => l.startsWith('RESULT:'));
    return { status: r.status, signal: r.signal, result: result && JSON.parse(result.slice(7)) };
  };
  const ok = (mode, ...args) => { const r = invoke(mode, ...args); assert.equal(r.status, 0); return r.result; };
  return { data, file, env, invoke, ok };
}

test('a killed publisher exposes the old or new complete image, not its partial file', t => {
  const { file, data, ok, invoke } = sandbox(t);
  ok('seed');
  assert.equal(invoke('partial').signal, 'SIGKILL');
  assert.equal(ok('open').rows, 1);
  assert.ok(!fs.readdirSync(data).some(f => f.includes('.partial-')));
  assert.equal(invoke('afterRename').signal, 'SIGKILL');
  assert.equal(ok('open').rows, 2);
  assert.equal(fs.statSync(file + '.prev').mode & 0o777, 0o600);
  assert.equal(ok('read', 'assistant.db.prev').rows, 1);
});

test('acknowledged message, seen cache, pending reply and outbox survive SIGKILL', t => {
  const { invoke, ok } = sandbox(t);
  assert.equal(invoke('boundaries').signal, 'SIGKILL');
  const r = ok('open');
  assert.equal(r.rows, 1); assert.equal(r.seen, true); assert.equal(r.queued, 1); assert.equal(r.pending, true);
});

test('ordinary writes coalesce, and the timer syncs the live temp before rename and its parent afterwards', t => {
  const { ok } = sandbox(t);
  const {writes, events} = ok('batch'); assert.equal(writes,0);
  assert.deepEqual(events.slice(-3), ['sync live temp','publish live','sync dir']);
  assert.equal(events.filter(x=>x==='publish live').length,1);
  assert.equal(ok('read').rows,100);
});

test('permissions, fsync failure, dirty retry, explicit target and both termination signals', t => {
  const { file, data, ok } = sandbox(t);
  ok('seed', 'simulator.db');
  assert.ok(!fs.existsSync(file));
  assert.equal(ok('ENOSPC').refused, true);
  ok('SIGINT'); ok('SIGTERM');
  assert.equal(ok('read').rows, 3);
  fs.chmodSync(data, 0o755); fs.chmodSync(file, 0o644); fs.chmodSync(file+'.prev', 0o644);
  ok('open');
  assert.equal(fs.statSync(data).mode & 0o777, 0o700);
  for (const n of fs.readdirSync(data)) assert.equal(fs.statSync(path.join(data, n)).mode & 0o777, 0o600);
});

for (const bad of ['corrupt', 'truncated', 'empty']) test(`${bad} live file is preserved byte-for-byte; prefer verified previous`, t => {
  const { data, file, ok } = sandbox(t);
  ok('seed'); ok('seed');
  const before = fs.readFileSync(file), broken = bad === 'corrupt' ? Buffer.from('synthetic-corruption') : before.subarray(0, bad === 'empty' ? 0 : before.length - 1);
  fs.writeFileSync(file, broken);
  const r = ok('open'); assert.equal(r.source, 'previous'); assert.equal(r.rows, 1);
  const q = fs.readdirSync(data).filter(n => n.includes('.quarantine-'));
  assert.equal(q.length, 1);
  assert.ok(fs.readFileSync(path.join(data, q[0])).equals(broken));
  assert.equal(fs.statSync(path.join(data, q[0])).mode & 0o777, 0o600);
  assert.equal(ok('open').rows, 1);
});

test('a valid live database repairs an unusable previous image at boot', t => {
  const { file, ok } = sandbox(t); ok('seed'); fs.truncateSync(file+'.prev',31);
  assert.equal(ok('open').rows,1); assert.equal(ok('read','assistant.db.prev').rows,1);
});

test('neither the first refusal nor a restart after quarantine creates an empty database', t => {
  const { data, file, invoke } = sandbox(t);
  fs.mkdirSync(data); fs.writeFileSync(file, Buffer.alloc(0));
  for (let i=0; i<2; i++) {
    assert.equal(invoke('open').result.error, 'DB_RECOVERY_REQUIRED');
    assert.ok(!fs.existsSync(file));
  }
});

test('skip invalid previous and newest damaged snapshot, then recover from newest verified tenant backup', t => {
  const { env, file, ok } = sandbox(t);
  ok('seed'); const first = ok('backup'); assert.equal(first.ok, true);
  ok('seed'); const newest = ok('backup');
  const [dir] = fs.readdirSync(env.DB_BACKUP_DIR);
  fs.truncateSync(path.join(env.DB_BACKUP_DIR, dir, newest.name), 4096);
  fs.truncateSync(file); fs.truncateSync(file + '.prev');
  const r = ok('open'); assert.equal(r.source, 'backup'); assert.equal(r.rows, 1);
});

test('doctor memory inspects a live or broken image without writing, recovering or echoing data', t => {
  const { data, file, env, ok } = sandbox(t); ok('seed');
  const run = () => spawnSync(process.execPath, ['scripts/doctor.js','memory'], { env, encoding: 'utf8' });
  const stat = () => fs.readdirSync(data).map(n => [n, fs.statSync(path.join(data,n)).mtimeMs]);
  const before = stat(); const good = run(); assert.equal(good.status, 0); assert.deepEqual(stat(), before);
  for (const key of ['daily growth','db_integrity','db_backup','db_restore','critical']) assert.ok(good.stdout.includes(key));
  fs.writeFileSync(file, 'synthetic-do-not-log'); const after = stat(); const bad = run();
  assert.notEqual(bad.status, 0); assert.deepEqual(stat(), after);
  assert.ok(!(bad.stdout + bad.stderr).includes('synthetic-do-not-log'));
});
