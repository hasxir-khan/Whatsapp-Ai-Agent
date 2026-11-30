// Never use caller data, keys or mounts. Reproducible units, not a host SLA.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-db-bench-'));
Object.assign(process.env, { DATA_DIR:path.join(root,'data'), ENV_FILE:path.join(root,'absent'), CONFIG_DIR:root,
  TENANT:'synthetic', TENANT_DASHBOARD:'0', TENANT_BILLING:'0', DB_BACKUP_DIR:path.join(root,'backups'), DB_BACKUP_OFFSITE_DIR:'', DB_BACKUP_RETENTION_DAYS:'14' });
try {
  const db = await import('../src/utils/db.js'); await db.initDB();
  const { takeSnapshot } = await import('../src/services/dbBackup.js');
  let inserted=0;
  for (const rows of [0,1000,10000]) {
    for (;inserted<rows;inserted++) db.run('INSERT INTO messages(number,role,content,created_at) VALUES(?,?,?,?)',
      ['12025550110','user','synthetic '.repeat(25),new Date().toISOString()]);
    const times=[];
    for (let i=0;i<7;i++) { const start=performance.now(); db.saveDB(true); times.push(performance.now()-start); }
    const start=performance.now();
    if (!(await takeSnapshot({force:true})).ok) throw new Error('Benchmark snapshot failed');
    console.log(JSON.stringify({rows, liveBytes:fs.statSync(db.dbFile()).size, medianCheckpointMs:+times.sort((a,b)=>a-b)[3].toFixed(2), verifiedSnapshotMs:+(performance.now()-start).toFixed(2)}));
  }
} finally { fs.rmSync(root,{recursive:true,force:true}); }
