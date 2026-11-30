import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
export function isolate() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-storage-'));
  for (const [k, dir] of Object.entries({
    PLATFORM_DIR: 'platform',
    TENANTS_DIR: 'tenants',
    DATA_DIR: 'data',
    CONFIG_DIR: 'config',
    TMP_DIR: 'tmp',
    SESSION_FOLDER: 'session',
  })) {
    process.env[k] = path.join(root, dir);
    fs.mkdirSync(process.env[k], { mode: 0o700 });
  }
  Object.assign(process.env, {
    ENV_FILE: path.join(root, 'absent.env'),
    PLATFORM_ENABLED: '1',
    PLATFORM_SECRET: randomUUID(),
    PLATFORM_KEY_SECRET: randomUUID(),
    PLATFORM_PUBLIC_URL: '',
    PLATFORM_MAILER: 'file',
    NODE_ENV: 'test',
  });
  return root;
}
