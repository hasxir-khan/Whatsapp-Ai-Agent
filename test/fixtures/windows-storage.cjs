// Inject only into disposable worker/doctor subprocesses. No real key, login,
// profile or volume is required. The regular-file handles remain real.
const fs = require('node:fs');
const originalOpen = fs.openSync;
fs.openSync = (file, ...args) => {
  if (typeof file === 'string' && fs.statSync(file, { throwIfNoEntry: false })?.isDirectory())
    throw Object.assign(Error('private-fixture-canary'), { code: 'EPERM' });
  return originalOpen(file, ...args);
};
if (process.env.FIXTURE_FILE_ERROR) {
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isFile()) throw Object.assign(Error('private-fixture-canary'), { code: 'ENOSPC' });
    return sync(fd);
  };
}
