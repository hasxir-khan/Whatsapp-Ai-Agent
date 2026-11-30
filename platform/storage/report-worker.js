import { parentPort } from 'node:worker_threads';
import { initPlatformDb } from '../db.js';
import { importReports, reconcileTenant } from '../reportStore.js';
await initPlatformDb();
let queue = Promise.resolve();
parentPort.on('message', ({ id, op, args }) => {
  queue = queue.then(async () => {
    try {
      const fn = op === 'import' ? importReports : op === 'reconcile' ? reconcileTenant : null;
      if (!fn) throw Error();
      const result = await fn(...args);
      parentPort.postMessage({ id, ok: true, result });
    } catch {
      parentPort.postMessage({ id, ok: false });
    }
  });
});
