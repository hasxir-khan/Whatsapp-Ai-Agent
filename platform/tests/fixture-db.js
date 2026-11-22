// Cross-engine setup for the *test fixture*, not a runtime fallback. Some tests
// deliberately take a table offline to prove dashboards never consult it. Only
// these exact DBA fixture operations run under the migration login.
import * as db from '../db.js';
import { spawnSync } from 'node:child_process';
export * from '../db.js';
const renames = new Map(
  ['unavailable_replay_ledger', 'unavailable_raw_ledger'].flatMap((t) => [
    [`ALTER TABLE usage_events RENAME TO ${t}`, `ALTER TABLE platform.usage_events RENAME TO ${t}`],
    [`ALTER TABLE ${t} RENAME TO usage_events`, `ALTER TABLE platform.${t} RENAME TO usage_events`],
  ]),
);
let previousVersion = false;
function fixtureDdl(query) {
  const code = `import {endpoint} from './platform/storage/config.js';import {createPostgres,OWNER} from './platform/storage/postgres.js';
    const cfg=endpoint('PLATFORM_MIGRATION_URL',OWNER);if(!/^fixture_[a-f0-9]{20}$/.test(cfg.database)||!['localhost','127.0.0.1'].includes(cfg.host))throw Error('fixture_only');
    const d=createPostgres({key:'PLATFORM_MIGRATION_URL',role:OWNER});try {${query === null ? 'await d.migrate()' : 'await d.query(' + JSON.stringify(query) + ')'}}finally{await d.close();}`;
  if (spawnSync(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' }).status !== 0)
    throw Error('fixture_ddl_failed');
}
export async function initPlatformDb(opts) {
  if (previousVersion) {
    fixtureDdl(null);
    previousVersion = false;
  }
  return db.initPlatformDb(opts);
}
export function run(sql, params) {
  if (renames.has(sql)) {
    fixtureDdl(renames.get(sql));
    return true;
  }
  // Reconstruct the *fixture* at v1. Reopening applies the real forward v2
  // migration with the separate DBA client, before the app client connects.
  if (sql === 'ALTER TABLE b_delivery DROP COLUMN attempts') {
    fixtureDdl(
      'DROP TABLE platform.legal_acceptances,platform.legal_config,platform.legal_releases; ALTER TABLE platform.b_delivery DROP COLUMN attempts; DELETE FROM platform.schema_migrations WHERE version>=2',
    );
    previousVersion = true;
    return true;
  }
  // This deployment-doctor fixture uses literal 'then' and omits the account
  // in SQLite. Provide a real timestamp and the required PG parent row.
  if (
    sql ===
    "INSERT INTO tenants(slug,account_id,name,created_at,updated_at) VALUES(?,'account','Fixture','then','then')"
  ) {
    const at = new Date().toISOString();
    db.run(
      "INSERT INTO accounts(id,email,email_norm,created_at) VALUES('account','fixture@example.invalid','fixture@example.invalid',?)",
      [at],
    );
    return db.run(
      "INSERT INTO tenants(slug,account_id,name,created_at,updated_at) VALUES(?,'account','Fixture',?,?)",
      [...params, at, at],
    );
  }
  if (sql === 'INSERT OR REPLACE INTO r_state VALUES(?,?,?,?)')
    sql =
      'INSERT INTO r_state VALUES(?,?,?,?) ON CONFLICT(slug) DO UPDATE SET zone=excluded.zone,at=excluded.at,current=excluded.current';
  return db.run(sql, params);
}
export function get(sql, params) {
  return db.get(
    sql === 'SELECT day,SUM(tokens) n FROM r_usage WHERE slug=? AND hour=-1' ? sql + ' GROUP BY day' : sql,
    params,
  );
}
export const ensureOpen = () => ({ prepare: (sql) => ({ run: (params) => run(sql, params), free() {} }) });

// These three mixed business/privacy cases also inspect SQLite's file bytes.
// Their PG counterpart inspects *all real logical row values*, never heap pages.
// This is a test artifact in the fake fixture's private tmp dir, not a runtime DB.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tables } from '../storage/sql.js';
export function currentFile() {
  if (!process.env.PLATFORM_TEST_LOGICAL_IMAGE) return db.currentFile();
  const dir = path.resolve(process.env.PLATFORM_DIR);
  if (!dir.startsWith(os.tmpdir() + path.sep)) throw Error('temporary_fixture_required');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const file = path.join(dir, 'pg-logical-fixture.json');
  const image = Object.fromEntries(
    [...tables, 'schema_migrations', 'db_canary'].map((t) => [
      t,
      db
        .all(`SELECT * FROM platform.${t}`)
        .map((r) => JSON.stringify(r))
        .sort(),
    ]),
  );
  fs.writeFileSync(file, JSON.stringify(image), { mode: 0o600 });
  return file;
}
