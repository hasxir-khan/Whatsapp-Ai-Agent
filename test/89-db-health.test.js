import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolate, fakeSock } from './helpers.js';

const root = isolate('db-health'), data = path.join(root,'data');
Object.assign(process.env, { DATA_DIR:data, CONFIG_DIR:root, DB_BACKUP_DIR:path.join(root,'snapshots'), BACKUP_DIR:path.join(root,'bundles'), ENV_FILE:path.join(root,'absent') });
fs.writeFileSync(path.join(root,'owner.json'),JSON.stringify({owner:{number:process.env.MY_NUMBER,name:'Test'},features:{healthAlerts:true}}));
fs.mkdirSync(process.env.BACKUP_DIR); fs.writeFileSync(path.join(process.env.BACKUP_DIR,'recent.json.gz'),'invalid');
const db = await import('../src/utils/db.js'); await db.initDB();
const file = db.dbFile(); const { safetyState, recordSafety } = await import('../src/utils/tenantStore.js');
const { runHealthCheck, databaseChecks, setStatfs, notifyDatabaseRecovery } = await import('../src/services/health.js');
const { takeSnapshot } = await import('../src/services/dbBackup.js');
const { restoreTest } = await import('../scripts/db-restore-test.js');
const { registerTransport, clearTransports } = await import('../src/transport/index.js');
const { handleOwnerCommand } = await import('../src/handlers/ownerCommands.js');
const { config } = await import('../src/config/env.js');
const owner = () => { const sock = fakeSock(); registerTransport({ slug:'default',kind:'baileys',status:'online',sock,isConnected:()=>true }); return sock; };
const hour = 3_600_000;
after(() => { db.saveDB(); fs.rmSync(root,{recursive:true,force:true}); });

test('more than 48h since verified snapshot and low disk: one alert each across concurrent polls and cooldown', async () => {
  const now = new Date(), then = new Date(+now-49*hour);
  assert.equal((await takeSnapshot({now:then, force:true})).ok,true);
  assert.equal(databaseChecks(new Date(+then+48*hour)).find(c=>c.key==='db_backup').ok,true);
  setStatfs(()=>({ bsize:4096,blocks:100,bavail:3 }));
  clearTransports(); await runHealthCheck(now); // not delivered, must retry
  const sock = owner(); await Promise.all([runHealthCheck(now),runHealthCheck(now)]);
  await runHealthCheck(new Date(+now + hour));
  for (const key of ['db_backup','disk']) assert.equal(db.findOpenIncident(key).notify_count,1);
  assert.equal(sock.sent.length,2);
  const checks = databaseChecks(now);
  assert.match(checks.find(c=>c.key==='disk').detail,/12288 bytes .*3% free.*10%.*5%/);
  assert.match(checks.find(c=>c.key==='db_backup').detail,/49h ago; verified/);
  setStatfs(()=>({ bsize:4096,blocks:100,bavail:80 }));
  assert.equal((await takeSnapshot({now,force:true})).ok,true);
  const cleared = await runHealthCheck(now); assert.ok(cleared.resolved.some(c=>c.key==='disk')); assert.ok(cleared.resolved.some(c=>c.key==='db_backup'));
  setStatfs(()=>({ bsize:4096,blocks:100,bavail:8 })); await runHealthCheck(now);
  assert.equal(db.findOpenIncident('disk').notify_count,1); // a distinct incident
});

test('recovery notice records successful channels independently of corrupt DB, retries owner, never repeats',async t => {
  const at = new Date().toISOString(); clearTransports();
  const q = file+'.quarantine-fake'; fs.writeFileSync(q,'private-canary',{mode:0o600});
  recordSafety(file,{recovery:{id:'fake-incident',at,source:'previous',quarantined:true}});
  process.env.ALERT_WEBHOOK_URL='https://test.invalid/alert';
  const posts=[]; t.mock.method(globalThis,'fetch',async (_url,options)=>{posts.push(options.body);return {ok:true,status:200};});
  await notifyDatabaseRecovery(); await notifyDatabaseRecovery();
  assert.equal(posts.length,1); assert.ok(!safetyState(file).recovery.ownerSent);
  const sock=owner(); await Promise.all([notifyDatabaseRecovery(),notifyDatabaseRecovery()]); await notifyDatabaseRecovery();
  assert.equal(posts.length,1); assert.equal(sock.sent.length,1); assert.equal(safetyState(file).recovery.ownerSent,true);
  assert.match(sock.sent[0].payload.text,/integrity.*quarantined.*previous/i);
  assert.ok(!JSON.stringify([...posts,...sock.sent]).includes('private-canary'));
  assert.equal(databaseChecks().find(c=>c.key==='db_quarantine').ok,false);
  delete process.env.ALERT_WEBHOOK_URL; fs.unlinkSync(q);
});

test('growth and integrity, verified backup, drill result and thresholds are visible in both commands',async () => {
  for(let i=0;i<80;i++) db.run('INSERT INTO messages(number,role,content) VALUES(?,?,?)',['12025550199','user','synthetic'.repeat(100)]);
  db.saveDB(); assert.match(databaseChecks().find(c=>c.key==='db_size').detail,/daily growth [1-9]\d* bytes/);
  assert.equal((await restoreTest()).result,'passed');
  for (const cmd of ['.health','.status']) {
    const r = await handleOwnerCommand(fakeSock(),config.owner.jid,cmd,config.owner.number);
    for (const re of [/daily growth/,/db_integrity: passed at/,/48h/,/db_restore: passed at/,/critical ≤5%/]) assert.match(r.reply,re);
  }
});
