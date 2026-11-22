import { deliverBilling } from '../billing/jobs.js';
import { parentPort } from 'node:worker_threads';
import { initPlatformDb, closePlatformDb } from '../db.js';
import { reviewPayment } from '../billing/payments.js';
import { beginProvisioning } from '../provisioning.js';
import { addKey, replaceKey, revokeKey } from '../keys.js';
import { claimTrial, verifyOtp } from '../accounts.js';
import { record } from '../usage.js';
import { refreshMeter } from '../reportStore.js';
await initPlatformDb();
parentPort.postMessage('ready');
parentPort.on('message', async ({ op, args }) => {
  if (op === 'stop') {
    closePlatformDb();
    parentPort.close();
    return;
  }
  try {
    if (op === 'deliverFixture') {
      let n = 0;
      await deliverBilling(args[0], async () => {
        n++;
        return { ok: true };
      });
      parentPort.postMessage({ ok: true, n });
      return;
    }
    const r = {
      reviewPayment,
      claimTrial,
      verifyOtp,
      record,
      refreshMeter,
      beginProvisioning,
      addKey,
      replaceKey,
      revokeKey,
    }[op](...args);
    parentPort.postMessage({
      ok: r?.ok !== false,
      reason: r?.error ?? r?.reason,
      state: r?.state,
      trial: r?.trialing,
      duplicate: r?.duplicate,
      n: typeof r === 'number' ? r : null,
    });
  } catch (e) {
    parentPort.postMessage({ ok: false, code: /^[a-z_]+$/.test(e.message) ? e.message : 'refused' });
  }
});
