import '../src/config/env.js';
import { layoutFor, LocalError, sessionBusy } from '../platform/local/files.js';
import { command } from '../platform/local/processes.js';
try {
  const [op] = process.argv.slice(2);
  if (!['procs', 'stop'].includes(op)) throw Error();
  const l = layoutFor(),
    result = await command(l, op);
  if (!result) {
    console.log('No managed controller registered for this install. No process was signalled.');
    if (sessionBusy(l))
      console.log(
        'An unverified session lock exists. Check the original console; it is not a managed worker.'
      );
  } else if (op === 'stop')
    console.log('This installation’s controller and worker stopped. Its npm wrapper exits with the script.');
  else
    console.log(
      `This installation only:\nnpm wrapper PID: ${result.wrapper ?? 'none verified'} (not a worker)\nController PID: ${result.controller}\nWorker PID: ${result.worker ?? 'not running'}`
    );
} catch (e) {
  console.error(
    e instanceof LocalError ? e.message : 'Cannot verify this installation. No process was signalled by PID.'
  );
  process.exitCode = 1;
}
