// Offline process/IPC fixture. No transport, storage SDK, service calls, or model.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
let helper, timer;
async function exit(code = 0) {
  clearTimeout(timer);
  if (helper && helper.exitCode === null) {
    const exited = once(helper, 'exit');
    helper.kill();
    await exited;
  }
  process.exit(code);
}
process.on('disconnect', () => exit());
process.on('message', (m) => {
  if (m.op === 'stop') return exit();
  if (m.op !== 'boot') return;
  const root = process.cwd();
  if (fs.existsSync(path.join(root, 'fixture-crash'))) return process.exit(1);
  helper = spawn(process.execPath, ['-e', 'setInterval(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(root, 'fixture-pids'), JSON.stringify([process.pid, helper.pid]));
  if (
    process.env.PLATFORM_KEY_SECRET ||
    process.env.LOCAL_CONTROL_TOKEN ||
    process.env.PLATFORM_SECRET ||
    process.env.NODE_OPTIONS
  )
    return exit(1);
  const state = (status, extra) => process.send({ type: 'state', status, alerts: [], ...extra });
  if (process.env.TENANT_WORKER_MODE === 'link')
    state(
      process.env.PAIRING_NUMBER ? 'pairing' : 'waiting_for_qr',
      process.env.PAIRING_NUMBER ? { code: 'ABCD1234' } : { qr: 'fake-device-link' }
    );
  else state('online', { last: '2026-01-02T03:04:05Z', alerts: ['outbox'], providers: { groq: ['active'] } });
});
