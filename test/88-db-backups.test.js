import { posixModes } from './posix.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import initSqlJs from 'sql.js';
import { isolate } from './helpers.js';

const root = isolate('db-snapshots'), data = path.join(root, 'data'), file = path.join(data, 'assistant.db');
Object.assign(process.env, { DATA_DIR: data, DB_BACKUP_DIR: path.join(root,'local'), DB_BACKUP_OFFSITE_DIR: path.join(root,'offsite'), TENANT:'fake-db', ENV_FILE:path.join(root,'absent') });
fs.mkdirSync(process.env.DB_BACKUP_OFFSITE_DIR);
const db = await import('../src/utils/db.js'); await db.initDB();
const { takeSnapshot } = await import('../src/services/dbBackup.js');
const { snapshots, pruneSnapshots, snapshotDir, verifySnapshot } = await import('../src/utils/dbSnapshots.js');
const { openImage, namespace, DAY, scalar } = await import('../src/utils/dbImages.js');
const { safetyState, restoreRecord } = await import('../src/utils/tenantStore.js');
const { forgetContact, exportContact } = await import('../src/services/privacy.js');
const { restoreTest } = await import('../scripts/db-restore-test.js');
const SQL = await initSqlJs();
const phone = '12025550182', other = '12025550183';
const now = new Date();
after(() => { db.saveDB(); fs.rmSync(root, { recursive:true, force:true }); });

// Pause after taking an immutable image while the real writer accepts changes.
function pauseRead(t) {
  let captured, resume;
  const ready = new Promise(r => { captured=r; }), gate = new Promise(r => { resume=r; });
  const read = fs.promises.readFile.bind(fs.promises);
  t.mock.method(fs.promises,'readFile',async (...args) => {
    const bytes = await read(...args);
    if (args[0] === file) { captured(); await gate; }
    return bytes;
  });
  return { ready, resume };
}

test('snapshot includes dirty rows at capture, not later writes; daily is idempotent; both copies verified/private', async t => {
  const { ready, resume } = pauseRead(t);
  const insert = () => db.run('INSERT INTO messages(number,role,content) VALUES(?,?,?)',[other,'user','synthetic']);
  insert(); const started = takeSnapshot({ now }); await ready;
  for (let i=0;i<20;i++) insert(); db.saveDB(); resume();
  assert.equal((await started).ok, true); assert.equal(db.countMessages(other), 21);
  for (const mirror of [false,true]) {
    const [record] = snapshots(file,{ mirror });
    const { db: copy } = verifySnapshot(SQL,record,namespace(file));
    assert.equal(scalar(copy,'SELECT COUNT(*) FROM messages'),1); copy.close();
    await posixModes(t, () => {
      assert.equal(fs.statSync(record.file).mode & 0o777, 0o600);
      for (const d of [snapshotDir(file,{mirror}),path.dirname(snapshotDir(file,{mirror}))]) assert.equal(fs.statSync(d).mode & 0o777,0o700);
    });
  }
  assert.equal((await takeSnapshot({now})).skipped,true);
});

test('forget during a backup rejects the obsolete candidate; new backups and exports honour expiry and erasure', async t => {
  const marker = 'synthetic-erasure-canary', expired = 'synthetic-expired-canary', auth = 'synthetic-confirmation-canary';
  fs.writeFileSync(path.join(data,'.env'),'synthetic-env-canary');
  db.upsertContact(phone,{name:marker,notes:marker}); db.saveMessage(phone,'user',marker);
  db.run('INSERT INTO tool_confirmations(token,chat,summary) VALUES(?,?,?)',[auth,other,'synthetic']);
  db.logEvent('test',phone,marker);
  db.run('INSERT INTO agent_events(chat,detail) VALUES(?,?)',[phone,marker]);
  db.run('INSERT INTO tool_confirmations(token,chat,summary) VALUES(?,?,?)',['synthetic-token',phone,marker]);
  db.cloudWindowTouch(phone);
  db.run('INSERT INTO messages(number,role,content,meta,created_at) VALUES(?,?,?,?,?)',[other,'user',expired,expired,'2000-01-01']);
  const old = new Date(+now - 36 * 3_600_000).toISOString();
  db.run('INSERT INTO outbound_messages(id,chat,body,created_at,expires_at) VALUES(?,?,?,?,?)',
    ['expired-retry',`${other}@s.whatsapp.net`,JSON.stringify({conversation:expired}),old,new Date(+now+DAY).toISOString()]);
  db.setSetting('demo_api_key','synthetic-key-canary');
  process.env.PRIVACY_RETENTION_DAYS='1';
  assert.ok(!exportContact(other).text.includes(expired));
  const ownerExport = db.writeExport();
  await posixModes(t, () => {
    assert.equal(fs.statSync(ownerExport).mode & 0o777,0o600);
    assert.equal(fs.statSync(path.dirname(ownerExport)).mode & 0o777,0o700);
  });
  const { ready, resume } = pauseRead(t);
  const started = takeSnapshot({now, force:true}); await ready;
  assert.equal(forgetContact(phone).ok,true); resume(); assert.equal((await started).ok,false);
  t.mock.restoreAll();
  assert.ok(!fs.existsSync(ownerExport)); assert.ok(!fs.readFileSync(file).includes(marker));
  assert.ok(!fs.readFileSync(file+'.prev').includes(marker));
  assert.equal(exportContact(phone).reason,'forgotten'); assert.ok(!JSON.stringify(db.exportAll()).includes(phone));
  assert.ok(db.getContact(phone).is_blocked && db.isOptedOut(phone));
  const preForget = snapshots(file)[0]; // not expired, but ineligible
  assert.throws(() => verifySnapshot(SQL,preForget,namespace(file),safetyState(file).floor));
  const safeTime = new Date(+now+1000); assert.equal((await takeSnapshot({now:safeTime})).ok,true);
  const { buildBundle, restoreArchive } = await import('../scripts/backup.js');
  const bundle = buildBundle({dir:root, slug:process.env.TENANT});
  for (const bytes of [Buffer.from(bundle.files['data/assistant.db'],'base64'), ...[false,true].map(mirror=>fs.readFileSync(snapshots(file,{mirror})[0].file))]) {
    for (const needle of [phone, marker, expired, auth, 'synthetic-env-canary','synthetic-key-canary']) assert.ok(!bytes.includes(needle));
  }
  const staleBundle = {...bundle, files:{'data/assistant.db':fs.readFileSync(preForget.file).toString('base64')}};
  assert.throws(()=>restoreArchive(staleBundle,{dir:root}));
  const scratch = path.join(root,'scrubbed-restore');
  assert.equal((await restoreTest({scratch})).result,'passed');
  const child = spawnSync(process.execPath,['test/fixtures/db-worker.mjs','read'],{ env:{...process.env,DATA_DIR:scratch},encoding:'utf8' });
  assert.equal(child.status,0); assert.ok(child.stdout.includes('"suppressed":true'));
});

test('off-volume erasure fence rejects a pre-forget restore even after loss of the data directory', async () => {
  const lost = path.join(root,'lost-volume','assistant.db'); fs.mkdirSync(path.dirname(lost), {mode:0o700});
  const [newest] = snapshots(file,{mirror:true});
  fs.renameSync(newest.file,newest.file+'.held');
  try { assert.equal((await restoreTest({file:lost,mirror:true})).result,'failed'); }
  finally { fs.renameSync(newest.file+'.held',newest.file); }
  assert.equal((await restoreTest({file:lost,mirror:true})).result,'passed');
});

test('scratch drill restores newest, checks row counts, fails closed on bad checksum and never overwrites live', async (ctx) => {
  const original = fs.readFileSync(file), [r] = snapshots(file);
  const scratch = path.join(root,'scratch');
  const drill = (...args) => spawnSync(process.execPath,['scripts/db-restore-test.js',...args],{env:process.env,encoding:'utf8'});
  const good = drill('--offsite','--scratch',scratch);
  assert.equal(good.status,0); assert.match(good.stdout,/PASS:.*contacts=\d+ messages=\d+ leads=\d+/);
  await posixModes(ctx, () => {
    assert.equal(fs.statSync(scratch).mode & 0o777,0o700);
    assert.equal(fs.statSync(path.join(scratch,'assistant.db')).mode & 0o777,0o600);
  });
  assert.equal(drill('--scratch',scratch).status,1); // already exists
  assert.equal((await restoreTest({scratch:path.join(data,'nested')})).result,'failed');
  const bytes = fs.readFileSync(r.file); fs.truncateSync(r.file,4096);
  assert.equal(drill().status,1); fs.writeFileSync(r.file,bytes);
  assert.equal(JSON.parse(fs.readFileSync(restoreRecord(file))).result,'failed');
  assert.ok(original.equals(fs.readFileSync(file)));
  assert.equal((await restoreTest({now:new Date(+now+15*DAY)})).result,'failed'); // expired even if pruning was offline
  const copy = openImage(SQL,fs.readFileSync(path.join(scratch,'assistant.db'))); copy.close();
});

test('prune by embedded timestamp at 14 days, not mtime; leave adjacent tenants and unmanaged files alone', async () => {
  const local = snapshotDir(file), offsite = snapshotDir(file,{mirror:true});
  const [r] = snapshots(file), cutoff = new Date(+now - 14 * DAY);
  const old = `${cutoff.toISOString().replace(/:/g,'-')}-${r.digest}.sqlite`;
  const near = old.replace(cutoff.toISOString().slice(0,10),new Date(+cutoff+DAY).toISOString().slice(0,10));
  const stranger = path.join(path.dirname(local),'different-tenant'); fs.mkdirSync(stranger);
  for (const d of [local,offsite,stranger]) for (const n of [old,near,'unmanaged.txt']) fs.writeFileSync(path.join(d,n),'fixture');
  for (const mirror of [false,true]) assert.equal(pruneSnapshots(file,now,{mirror}),1);
  for (const d of [local,offsite]) { assert.ok(!fs.existsSync(path.join(d,old))); assert.ok(fs.existsSync(path.join(d,near))); assert.ok(fs.existsSync(path.join(d,'unmanaged.txt'))); }
  assert.ok(fs.existsSync(path.join(stranger,old)));
});

test('cannot place backups inside data (including via symlink); a missing off-host mount is not a successful mirror', async () => {
  const local = process.env.DB_BACKUP_DIR, offsite = process.env.DB_BACKUP_OFFSITE_DIR;
  const alias = path.join(root,'alias'); fs.symlinkSync(data,alias,process.platform === 'win32' ? 'junction' : 'dir');
  try {
    for (const dir of [path.join(data,'backups'),path.join(alias,'backups')]) {
      process.env.DB_BACKUP_DIR=dir; assert.equal((await takeSnapshot({force:true})).ok,false);
    }
    process.env.DB_BACKUP_DIR=local; process.env.DB_BACKUP_OFFSITE_DIR=path.join(root,'absent-mount');
    assert.equal((await takeSnapshot({force:true})).mirror,'failed');
    assert.equal(safetyState(file).attempt.mirror,'failed'); assert.ok(!fs.existsSync(process.env.DB_BACKUP_OFFSITE_DIR));
  } finally { process.env.DB_BACKUP_DIR=local; process.env.DB_BACKUP_OFFSITE_DIR=offsite; }
});
