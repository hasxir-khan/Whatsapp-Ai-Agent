// Disposable *local* integration harness only. Never accept a project URL.
import pg from 'pg';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { endpoint } from '../storage/config.js';
import { createPostgres, OWNER } from '../storage/postgres.js';
const roleNames = ['platform_app', 'platform_migrator'];
export async function disposable() {
  const config = endpoint('PLATFORM_TEST_ADMIN_URL');
  if (
    !['localhost', '127.0.0.1', '::1'].includes(config.host) ||
    config.database !== 'postgres' ||
    config.user !== 'fixture_admin'
  )
    throw Error('isolated_local_fixture_required');
  const admin = new pg.Client(config);
  admin.on('error', () => {});
  await admin.connect();
  const database = 'fixture_' + randomBytes(10).toString('hex');
  // Shared fixture role credentials are derived in memory; never print/store a URI.
  const { createHmac } = await import('node:crypto');
  const secret = (r) => createHmac('sha256', config.password).update(r).digest('hex');
  await admin.query('BEGIN');
  try {
    await admin.query('SELECT pg_advisory_xact_lock(1866214403)');
    if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname='platform_app'")).rowCount) {
      await admin.query(
        'CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS',
      );
      await admin.query(fs.readFileSync(new URL('../storage/bootstrap.sql', import.meta.url), 'utf8'));
      for (const r of roleNames) await admin.query(`ALTER ROLE ${r} PASSWORD '${secret(r)}'`);
    }
    await admin.query('COMMIT');
  } catch (e) {
    await admin.query('ROLLBACK');
    await admin.end();
    throw Error('fixture_bootstrap_failed');
  }
  await admin.query(`CREATE DATABASE ${database}`);
  const root = new pg.Client({ ...config, database });
  await root.connect();
  root.on('error', () => {});
  await root.query(
    `REVOKE TEMPORARY,CREATE ON DATABASE ${database} FROM PUBLIC; GRANT CREATE ON DATABASE ${database} TO platform_migrator; REVOKE CREATE ON SCHEMA public FROM PUBLIC`,
  );
  const env = {
    PLATFORM_DB: 'postgres',
    PLATFORM_DB_TRUSTED_LOGINS: 'fixture_admin',
    PLATFORM_DB_MODE: 'direct',
  };
  for (const [i, r] of roleNames.entries()) {
    const u = new URL(process.env.PLATFORM_TEST_ADMIN_URL);
    u.username = r;
    u.password = secret(r);
    u.pathname = database;
    env[i ? 'PLATFORM_MIGRATION_URL' : 'PLATFORM_DATABASE_URL'] = u.href;
  }
  Object.assign(process.env, env);
  return {
    env,
    root,
    database,
    async migrate() {
      const d = createPostgres({ key: 'PLATFORM_MIGRATION_URL', role: OWNER });
      try {
        return await d.migrate();
      } finally {
        await d.close();
      }
    },
    async close() {
      await root.end();
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    },
  };
}
