import { Worker } from 'node:worker_threads';
let worker,
  serial = 0;
const pending = new Map();
// File reads, validation, and the synchronous legacy importer run on their own
// thread. PG readers remain available while a changed 90-day snapshot commits.
export function dispatchReports(op, ...args) {
  if (!worker) {
    const env = { ...process.env, PLATFORM_DB_POOL_MAX: '1' };
    for (const k of [
      'PLATFORM_MIGRATION_URL',
      'PLATFORM_BACKUP_KEY',
      'PLATFORM_RESTORE_URL',
      'PLATFORM_RESTORE_APP_URL',
      'PLATFORM_TEST_ADMIN_URL',
    ])
      delete env[k];
    const w = new Worker(new URL('./report-worker.js', import.meta.url), { env, execArgv: [] });
    worker = w;
    const lost = () => {
      if (worker !== w) return;
      worker = null;
      for (const p of pending.values()) p.reject(Error('report_worker_unavailable'));
      pending.clear();
    };
    w.on('exit', lost);
    w.on('error', lost);
    w.on('message', ({ id, ok, result }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) p.resolve(result);
      else p.reject(Error('report_import_deferred'));
      if (!pending.size) w.unref();
    });
  }
  const id = ++serial;
  worker.ref();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args });
  });
}
export function stopReportWorker() {
  if (worker) worker.terminate();
}
