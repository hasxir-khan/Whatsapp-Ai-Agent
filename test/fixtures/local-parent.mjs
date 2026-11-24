// This fixture is deliberately killed by the test. No credentials, model or
// transport, only a real parent/worker/helper tree inside a disposable install.
import { fileURLToPath } from 'node:url';
import { startControl } from '../../platform/local/server.js';
const app = await startControl({
  port: Number(process.env.PLATFORM_PORT),
  workerOptions: { worker: fileURLToPath(new URL('./local-worker.mjs', import.meta.url)) },
});
process.once('SIGINT', async () => {
  await app.close();
  process.exit(0);
});
await app.supervisor.serial(() => app.supervisor.start());
