// One bounded RPC over the already-contained child's private IPC channel.
// Do not serialize stop/recovery behind model latency or start a database writer.
import { randomUUID } from 'node:crypto';
const pending = new WeakSet();
export async function localAdvisor(sup, body) {
  const child = sup.child;
  if (!child?.connected || !sup.advisor || sup.pending || sup.desired?.mode !== 'run')
    return { status: 409, error: 'worker_offline' };
  if (pending.has(child)) return { status: 429, error: 'advisor_busy' };
  pending.add(child);
  try {
    return await new Promise((resolve) => {
      const id = randomUUID(),
        lost = () => finish({ status: 503, error: 'worker_offline' });
      const receive = (m) => {
        if (m?.type === 'advisor-result' && m.id === id) {
          if (sup.child !== child || sup.desired?.mode !== 'run' || sup.pending) lost();
          else finish(m.result);
        }
      };
      const timer = setTimeout(lost, 12000);
      function finish(result) {
        clearTimeout(timer);
        child.off('message', receive);
        child.off('exit', lost);
        child.off('disconnect', lost);
        resolve(result);
      }
      child.on('message', receive);
      child.once('exit', lost);
      child.once('disconnect', lost);
      try {
        child.send({ op: 'advisor', id, body }, (e) => {
          if (e) lost();
        });
      } catch {
        lost();
      }
    });
  } finally {
    pending.delete(child);
  }
}
