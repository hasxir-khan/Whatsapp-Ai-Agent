// Read-only: no DB init, session restore, provider probe, host env dump or mkdir.
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import os from 'node:os';
import path from 'node:path';
import { exposure, hasOwner } from './auth.js';
import { layoutFor, bytes, json, digest, registration, LocalError, sessionBusy } from './files.js';
import { localVault } from './keys.js';
import { readLock, pidAlive } from '../../src/services/instanceLock.js';
export function doctor(root = process.cwd(), env = process.env) {
  const ok = [],
    warnings = [],
    errors = [];
  let l;
  function check(fn) {
    try {
      fn();
    } catch (e) {
      errors.push(
        e instanceof LocalError ? e.message : 'Cannot verify local files. Check paths and permissions.'
      );
    }
  }
  check(() => {
    const n = exposure(env);
    (n.remote ? warnings : ok).push(
      n.remote ? 'Remote: firewall the internal port and verify HTTPS.' : 'Controller bind is loopback only.'
    );
  });
  check(() => {
    l = layoutFor(root, env);
  });
  if (l) {
    if (String(env.TRANSPORT || '').toLowerCase() !== 'cloud')
      try {
        require.resolve('@whiskeysockets/baileys');
      } catch {
        warnings.push(
          'Linked-device transport unavailable: install optional dependencies before using a real phone.'
        );
      }
    if (process.platform === 'win32')
      try {
        require('koffi');
      } catch {
        errors.push(
          'Windows Job Object support unavailable. Install optional dependencies before starting the worker.'
        );
      }
    check(() => {
      const r = registration(l);
      if (!r) {
        warnings.push('Installation not yet adopted.');
        return;
      }
      for (const v of Object.values(r.original))
        if (
          v.file &&
          (!/^adopt-[\w-]+\.json$/.test(v.file) ||
            digest(bytes(path.join(l.home, 'backups', v.file))) !== v.sha)
        ) {
          errors.push('Adoption backup missing or changed.');
          return;
        }
      ok.push('Adoption paths and original profile backups verified.');
    });
    check(() => {
      const master = path.join(l.home, 'master.key');
      if (
        !env.PLATFORM_KEY_SECRET &&
        !fs.existsSync(master) &&
        !fs.existsSync(path.join(l.home, 'provider-keys.json'))
      )
        warnings.push('Local master secret not initialized.');
      else {
        localVault(l, env, { create: false });
        ok.push('Master secret and stored envelopes checked.');
      }
      if (process.platform === 'win32')
        warnings.push('Inspect Windows ACLs; POSIX file modes do not enforce user-only access here.');
      else
        for (const f of [
          l.home,
          master,
          path.join(l.home, 'owner-password'),
          path.join(l.home, 'provider-keys.json'),
        ])
          if (fs.existsSync(f) && fs.statSync(f).mode & 0o077)
            errors.push('A private control file or directory permits group/other access.');
      if (!hasOwner(l)) warnings.push('Local owner password has not been created.');
    });
    check(() => {
      const ctrl = readLock(path.join(l.home, 'runtime')),
        worker = json(path.join(l.home, 'runtime', 'worker.json'));
      const owned =
        ctrl?.host === os.hostname() &&
        pidAlive(ctrl.pid) &&
        worker?.host === os.hostname() &&
        pidAlive(worker.pid);
      if (sessionBusy(l, owned ? worker.pid : null))
        errors.push(
          'Another or unrecognized worker owns the session. Stop it before starting this controller.'
        );
      else ok.push(owned ? 'One locally supervised worker.' : 'No competing session lock detected.');
      if (/^(?:0|off|no|false)$/i.test(env.SESSION_LOCK || '')) errors.push('SESSION_LOCK must be enabled.');
    });
  }
  return { ok, warnings, errors };
}
