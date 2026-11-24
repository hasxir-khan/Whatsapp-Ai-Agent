import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_OWNER_NUMBER, normalizePhone } from '../../src/config/env.js';
import { layers, workerPreferences } from './settings.js';
import { Worker } from 'node:worker_threads';
import { acquireSessionLock, releaseSessionLock } from '../../src/services/instanceLock.js';
import { regularPath, need, exclusive } from './files.js';

export function localDatabase(l, env) {
  // No vault, provider credentials, process-wide env mutation, or writer in
  // the HTTP process. Resolve relative storage roots just as the worker would.
  const taskEnv = {
    LOCAL_CONTROL_WORKER: '1',
    TENANT: l.slug,
    CONFIG_DIR: l.config,
    SESSION_FOLDER: l.sessions,
    DATA_DIR: l.data,
  };
  for (const k of [
    'PATH',
    'SystemRoot',
    'HOME',
    'USERPROFILE',
    'DB_BACKUP_RETENTION_DAYS',
    'PRIVACY_RETENTION_DAYS',
    'GETMESSAGE_HOURS',
  ])
    if (env[k] !== undefined) taskEnv[k] = env[k];
  for (const k of ['DB_BACKUP_DIR', 'DB_BACKUP_OFFSITE_DIR'])
    if (env[k]) taskEnv[k] = path.resolve(l.root, env[k]);
  let cached;
  const seen = regularPath(path.join(l.home, 'db-seen'));
  function remember() {
    if (!fs.existsSync(seen))
      try {
        exclusive(seen, 'Database previously observed.\n');
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
  }
  function scan(request) {
    return new Promise((resolve, reject) => {
      const cloud = String(env.TRANSPORT).trim().toLowerCase() === 'cloud' && {
        phoneId: env.CLOUD_PHONE_ID,
        owner: normalizePhone(
          workerPreferences(layers(l).effective).MY_NUMBER ||
            env.MY_NUMBER ||
            env.OWNER_NUMBER ||
            DEFAULT_OWNER_NUMBER
        ),
      };
      const w = new Worker(new URL('./database-task.js', import.meta.url), {
        env: taskEnv,
        execArgv: [],
        workerData: { l, request, cloud },
        stdout: true,
        stderr: true,
      });
      w.stdout.resume();
      w.stderr.resume();
      w.once('message', resolve);
      w.once('error', reject);
      w.once('exit', () => reject(Error('Database inspection stopped.')));
    }).then((r) => {
      if (!r.changed && r.state !== 'new' && r.state !== 'blocked') remember();
      return r;
    });
  }
  return {
    inspect(force = false) {
      // Status polling shares a read-only scan. Explicit recheck and every
      // start always verify again. Never use a cached scan to mutate data.
      if (!cached || force) cached = scan();
      return cached;
    },
    invalidate() {
      cached = null;
    },
    remember,
    async recover(body) {
      need(
        body.confirm === (body.choice === 'fresh' ? 'START FRESH' : 'RESTORE'),
        'Type the displayed confirmation exactly.',
        409
      );
      regularPath(path.join(l.sessions, 'session.lock'));
      const lock = acquireSessionLock({ dir: regularPath(l.sessions) });
      need(lock.ok && !lock.skipped, 'Another worker owns the session. No database changes made.', 409);
      try {
        const r = await scan({ choice: body.choice, confirm: body.confirm, revision: body.revision });
        need(
          !r.changed && r.state === 'ready',
          'Recovery not completed. Recheck the verified choices, typed confirmation, paths and permissions.',
          409
        );
        return r;
      } finally {
        cached = null;
        releaseSessionLock({ dir: l.sessions });
      }
    },
  };
}
