// Deliberately untrusted worker output. The parent must not echo *any* part.
import fs from 'node:fs';
process.once('message', () => {
  const privateLine = fs.readFileSync('private-canary', 'utf8');
  process.stdout.write('chat: ' + privateLine + '\n' + privateLine.repeat(4000) + '\n');
  process.stderr.write('EPERM: ' + privateLine + '\n' + privateLine, () => {
    if (fs.existsSync('signal-worker')) process.kill(process.pid, 'SIGTERM');
    else process.exit(17);
  });
});
