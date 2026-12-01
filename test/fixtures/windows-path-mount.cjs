// Offline Linux path replay for npm test / npm run eval (Node 22). Mount a
// drive and a UNC share on the host filesystem at the URL-to-path boundary.
// Do NOT replace process.platform globally: jobs, signals and ACLs need the
// real OS. Use a checkout with spaces/# too, so raw .pathname cannot work.
const { syncBuiltinESMExports } = require('node:module');
const url = require('node:url'),
  path = require('node:path'),
  fs = require('node:fs');
const nativePath = url.fileURLToPath,
  sync = fs.fsyncSync;
if (process.platform !== 'win32') {
  url.fileURLToPath = (input, options) => {
    const u = new URL(input);
    if (options?.windows !== undefined || u.protocol !== 'file:' || u.host) return nativePath(input, options);
    const unc = u.pathname.includes('/fixtures/');
    const mount = unc ? '\\\\fixture\\volume' : 'W:\\';
    const mounted = new URL((unc ? 'file://fixture/volume' : 'file:///W:') + u.pathname);
    const win = nativePath(mounted, { windows: true });
    // Only translate the mount and separators for Linux I/O *after* Node has
    // decoded the real drive/host/share and escaped path components.
    return (
      '/' +
      path.win32.relative(mount, win).split('\\').join('/') +
      (win.endsWith('\\') && win !== mount ? '/' : '')
    );
  };
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory())
      throw Object.assign(Error('fixture directory fsync unsupported'), { code: 'EPERM' });
    return sync(fd);
  };
  syncBuiltinESMExports();
}
