// Native Node entry point; no PowerShell/Bash script, shell interpolation, or
// command-line password. Absolute module URLs work with Windows drive letters.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import '../src/config/env.js';
import { startControl } from '../platform/local/server.js';
import { controlLock, layoutFor, rollback, need, LocalError } from '../platform/local/files.js';
import { resetOwner } from '../platform/local/auth.js';

export async function main(args = process.argv.slice(2)) {
  const known = ['--next-port', '--terminal-qr', '--reset-password', '--rollback'];
  need(
    args.every((a) => known.includes(a)),
    'Unknown option. Use --next-port, --terminal-qr, --reset-password or --rollback.'
  );
  const reset = args.includes('--reset-password'),
    revert = args.includes('--rollback');
  if (reset || revert) {
    need(args.length === 1, 'Run one offline maintenance command at a time.');
    const l = layoutFor(),
      release = controlLock(l);
    try {
      if (reset) {
        resetOwner(l);
        console.log('Password reset locally. Relaunch on loopback and open the new private setup link.');
      } else {
        rollback(l);
        console.log(
          'Registration rolled back. Original profiles restored where needed. Sessions and data were not touched.'
        );
      }
    } finally {
      release();
    }
    return;
  }
  const tty = process.stderr.isTTY ? (s) => process.stderr.write(s + '\n') : null;
  const app = await startControl({
    nextPort: args.includes('--next-port'),
    log: (s) => console.log(s),
    terminalLink: tty && ((link) => tty('Private one-use sign-in (5 minutes; do not share):\n' + link)),
    terminalQR: args.includes('--terminal-qr') && tty,
  });
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await app.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])])
    process.once(signal, stop);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main().catch((e) => {
    console.error(
      e instanceof LocalError ? e.message : 'Local control could not start. Run npm run doctor -- local.'
    );
    process.exitCode = 1;
  });
