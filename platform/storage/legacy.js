import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
// Bridge only the existing synchronous domain functions. New async clients use
// createPostgres directly. There are no promises leaking into sync callbacks.
export function legacyConnection({ readOnly = false } = {}) {
  const { port1, port2 } = new MessageChannel(),
    signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL('./legacy-worker.js', import.meta.url), {
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => k === 'PLATFORM_DATABASE_URL' || k.startsWith('PLATFORM_DB_'),
      ),
    ),
    workerData: { port: port2, signal },
    transferList: [port2],
    execArgv: [],
  });
  worker.on('error', () => {});
  worker.unref();
  port1.unref();
  let dead = false;
  function invoke(op, extra = {}) {
    if (dead) throw Error('platform_db_closed');
    Atomics.store(signal, 0, 0);
    port1.postMessage({ op, ...extra });
    if (Atomics.wait(signal, 0, 0, 45000) === 'timed-out') {
      stop();
      throw Error('platform_db_timeout');
    }
    const msg = receiveMessageOnPort(port1)?.message;
    if (!msg || msg.error) throw Error(msg?.error || 'platform_db_unavailable');
    return msg.value;
  }
  function stop() {
    dead = true;
    port1.close();
    worker.terminate();
  }
  try {
    invoke('open', { readOnly });
  } catch (e) {
    stop();
    throw e;
  }
  return {
    invoke,
    close() {
      try {
        invoke('close');
      } finally {
        stop();
      }
    },
  };
}
