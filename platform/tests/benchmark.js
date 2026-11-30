import { spawnSync } from 'node:child_process';
import { disposable } from './cluster.js';
function bench(env) {
  const r = spawnSync(process.execPath, ['platform/bench/fleet.mjs'], {
    env,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    timeout: 900000,
  });
  for (const line of r.stdout.split('\n')) {
    try {
      const v = JSON.parse(line);
      if (v.node || v.page || v.writerProbe) console.log(JSON.stringify(v));
    } catch {}
  }
  if (r.status !== 0) throw Error('fleet_benchmark_failed');
}
const engines = process.argv.slice(2);
if (!engines.length || engines.includes('sqlite')) {
  console.log('SQLite:');
  bench({ ...process.env, PLATFORM_DB: 'sqlite', PLATFORM_DATABASE_URL: '' });
}
if (!engines.length || engines.includes('postgres')) {
  if (!process.env.PLATFORM_TEST_ADMIN_URL)
    console.log('SKIP PostgreSQL benchmark: no disposable local PG configured');
  else {
    const f = await disposable();
    try {
      await f.migrate();
      console.log('PostgreSQL:');
      bench({ ...process.env });
    } finally {
      await f.close();
    }
  }
}
