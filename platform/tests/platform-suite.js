import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { disposable } from './cluster.js';
// File-format upgrades, chmod/whole-image inspection and forced filesystem
// faults belong to SQLite. PG substitutes live ACL, import and restore tests.
const nativeOnly = [
  'the platform database is 0600',
  'upgrade a populated pre-BYOK SQLite',
  'v2 upgrade: durable blind lookup',
  'journal, direct sink, old replay',
];
const files = fs
  .readdirSync('test')
  .filter((s) => /^(62|70|72|73|74|75|76|77|80|81|82|83|84|86|99)-.*\.test\.js$/.test(s));
files.push('legal.test.js');
const testPath = file => file==='legal.test.js'?'platform/tests/'+file:'test/'+file;
// No database values, assertion diffs, env dumps or driver messages in reports.
export function runChild(args, env) {
  const r = spawnSync(process.execPath, args, {
    env,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 360000,
  });
  const output = (r.stdout || '') + '\n' + (r.stderr || '');
  for (const line of output.split('\n'))
    if (
      /^(?:not ok |# (?:tests|pass|fail|skipped) \d+$)|^\s*(?:error: '(?:platform_db_[a-zA-Z0-9]+|immutable)'|(?:TestContext\.|at ).*\.test\.js:\d+:\d+\)?$)/.test(
        line,
      ) &&
      !/(?:postgres(?:ql)?:\/\/|password\s*[:=])/i.test(line)
    )
      console.log(line);
  return r.status === 0;
}
if (!process.env.PLATFORM_TEST_ADMIN_URL) {
  console.log('SKIP real PostgreSQL platform suite: PLATFORM_TEST_ADMIN_URL not configured');
  if (process.env.CI) process.exitCode = 1;
} else
  for (const file of files.filter((n) => !process.argv[2] || new RegExp(process.argv[2]).test(n))) {
    const f = await disposable();
    try {
      await f.migrate();
      const env = { ...process.env };
      delete env.PLATFORM_TEST_ADMIN_URL;
      if (!/^(75|76|83)-/.test(file)) delete env.PLATFORM_MIGRATION_URL;
      if (/^(72|73|74|76|86)-/.test(file)) env.PLATFORM_TEST_LOGICAL_IMAGE = '1';
      const body = fs.readFileSync(testPath(file), 'utf8');
      for (const n of nativeOnly.filter((n) => body.includes(n)))
        console.log('SQLite-specific case (native PG counterparts in platform/tests):', n);
      console.log('PostgreSQL:', file);
      const pattern = nativeOnly.join('|');
      if (
        !runChild(
          [
            '--import',
            './platform/tests/fixture-order.js',
            '--test',
            '--test-reporter=tap',
            '--test-skip-pattern=' + pattern,
            testPath(file),
          ],
          env,
        )
      )
        process.exitCode = 1;
    } finally {
      await f.close();
    }
  }
