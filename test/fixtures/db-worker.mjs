// Process boundaries are real; transport, paths and rows are disposable.
import fs from 'node:fs';
import path from 'node:path';
import * as db from '../../src/utils/db.js';
import { safetyState } from '../../src/utils/tenantStore.js';
import { takeSnapshot } from '../../src/services/dbBackup.js';

const [mode, arg] = process.argv.slice(2), file = path.join(process.env.DATA_DIR, arg || 'assistant.db');
const number = '12025550181';
const emit = data => console.log('RESULT:' + JSON.stringify(data));
try {
  await db.initDB({ file, readOnly: mode === 'read' });
  if (mode === 'seed') db.saveMessage(number, 'user', 'synthetic');
  if (mode === 'backup') emit(await takeSnapshot({ force: true }));
  if (mode === 'boundaries') {
    db.saveMessage(number, 'user', 'synthetic');
    db.rememberIncoming('synthetic-id', number, 'text', 'synthetic');
    db.enqueueOutbox(number, { text: 'synthetic' });
    db.savePending(number, { text: 'synthetic' }, new Date().toISOString());
    process.kill(process.pid, 'SIGKILL');
  }
  if (mode === 'partial' || mode === 'afterRename') {
    const open = fs.openSync, write = fs.writeFileSync, rename = fs.renameSync;
    let fd;
    fs.openSync = (f, ...rest) => {
      const n = open(f, ...rest);
      if (String(f).startsWith(file + '.partial-')) fd = n;
      return n;
    };
    fs.writeFileSync = (f, bytes, ...rest) => {
      if (mode === 'partial' && f === fd) {
        write(f, bytes.subarray(0, 4096));
        process.kill(process.pid, 'SIGKILL');
      }
      return write(f, bytes, ...rest);
    };
    fs.renameSync = (a, b) => {
      rename(a, b);
      if (mode === 'afterRename' && b === file) process.kill(process.pid, 'SIGKILL');
    };
    db.saveMessage(number, 'user', 'synthetic');
  }
  if (mode === 'batch') {
    const original = fs.renameSync, originalOpen = fs.openSync, originalSync = fs.fsyncSync;
    const fds = new Map(), events = [];
    fs.openSync = (f,...args) => { const fd = originalOpen(f,...args); fds.set(fd,String(f)); return fd; };
    fs.fsyncSync = fd => { const f = fds.get(fd); if (f === path.dirname(file)) events.push('sync dir');
      if (f?.startsWith(file + '.partial-')) events.push('sync live temp'); return originalSync(fd); };
    fs.renameSync = (a,b) => { if (b === file) events.push('publish live'); return original(a,b); };
    for (let i=0;i<100;i++) db.run('INSERT INTO messages(number,role,content) VALUES(?,?,?)',[number,'user','synthetic']);
    const writes = events.length;
    await new Promise(r=>setTimeout(r, 15_100));
    emit({writes, events});
  }
  if (mode === 'ENOSPC') {
    const sync = fs.fsyncSync;
    fs.fsyncSync = () => { throw Object.assign(Error('fake full disk'), { code: 'ENOSPC' }); };
    let refused = false;
    try { db.saveMessage(number, 'user', 'synthetic'); } catch { refused = true; }
    fs.fsyncSync = sync;
    db.saveDB(); // dirty bit survived the error
    emit({ refused });
  }
  if (mode === 'normalExit' || ['SIGINT', 'SIGTERM'].includes(mode)) {
    db.run('INSERT INTO messages(number,role,content) VALUES(?,?,?)', [number, 'user', 'synthetic']);
    if (mode !== 'normalExit') {
      setInterval(() => {}, 1000); // successful shutdown must actually terminate
      process.kill(process.pid, mode);
    }
  } else if (['read','open','seed'].includes(mode)) {
    emit({ rows: db.countMessages(number), queued: db.dueOutbox().length, seen: !!db.recallIncoming('synthetic-id'), pending: !!db.getPending(number),
      source: safetyState(file).integrity?.source, suppressed: db.isOptedOut('12025550182') && !!db.getContact('12025550182')?.is_blocked });
  }
} catch (err) { emit({ error: err.code || 'failed' }); process.exitCode = 1; }
