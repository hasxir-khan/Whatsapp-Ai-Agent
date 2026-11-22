import pg from 'pg';
import { performance } from 'node:perf_hooks';
import { bounded, dbError, endpoint } from './config.js';

export const APP = 'platform_app',
  OWNER = 'platform_migrator';
export const WRITE_LOCK = 1866214401,
  MIGRATION_LOCK = 1866214402;
const numeric = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)))
    throw Error('unsafe_db_number');
  return n;
};
// The legacy domain expects ISO UTC strings and serialised JSON, not Dates
// or JS objects. Keep these parsers local to this adapter, never global.
const parsers = new Map([
  [20, numeric],
  [1700, numeric],
  [1184, (v) => new Date(v).toISOString()],
  [114, String],
  [3802, String],
]);
export function createPostgres({ key = 'PLATFORM_DATABASE_URL', role = APP, max, inspect = false } = {}) {
  const pool = new pg.Pool({
    ...endpoint(key, role),
    max: max ?? bounded('PLATFORM_DB_POOL_MAX', 3, 12),
    connectionTimeoutMillis: bounded('PLATFORM_DB_CONNECT_MS', 3000, 30000),
    idleTimeoutMillis: 10000,
    allowExitOnIdle: true,
    types: { getTypeParser: (oid, fmt) => parsers.get(oid) || pg.types.getTypeParser(oid, fmt) },
  });
  const statement = bounded('PLATFORM_DB_STATEMENT_MS', 10000, 10000),
    idle = bounded('PLATFORM_DB_IDLE_TX_MS', 15000, 15000);
  pool.on('error', () => {}); // idle clients are removed by pg-pool; no raw errors to stderr
  const checked = new WeakSet();
  async function acquire() {
    let c;
    try {
      c = await pool.connect();
      if (!checked.has(c)) {
        const {
          rows: [r],
        } =
          await c.query(`SELECT current_user AS name, rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,
          rolcanlogin AND NOT rolinherit AND rolconnlimit BETWEEN 1 AND 12 AND session_user=current_user
          AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=r.oid)
          AND NOT has_database_privilege(current_database(),'CREATE,TEMPORARY')
          AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE has_schema_privilege(oid,'CREATE'))
          AND current_setting('search_path')='pg_catalog, platform'
          AND (SELECT setting::integer BETWEEN 1 AND 10000 FROM pg_catalog.pg_settings WHERE name='statement_timeout')
          AND (SELECT setting::integer BETWEEN 1 AND 15000 FROM pg_catalog.pg_settings WHERE name='idle_in_transaction_session_timeout') AS restricted
          FROM pg_catalog.pg_roles r WHERE rolname=current_user`);
        if (
          !c.connection.stream.authorized ||
          r.name !== role ||
          r.rolsuper ||
          r.rolbypassrls ||
          r.rolcreatedb ||
          r.rolcreaterole ||
          r.rolreplication
        )
          throw Error('unsafe_role');
        if (role === APP && !inspect && !r.restricted) throw Error('unsafe_app_role');
        checked.add(c);
      }
      return c;
    } catch (e) {
      c?.release(true);
      throw dbError(e);
    }
  }
  async function execute(c, text, values = []) {
    try {
      return await c.query({ text, values });
    } catch (e) {
      throw dbError(e);
    }
  }
  async function query(text, values = []) {
    const c = await acquire();
    try {
      return await execute(c, text, values);
    } finally {
      c.release();
    }
  }
  async function begin({ readOnly = false, lock = false, repeatable = false } = {}) {
    const c = await acquire();
    try {
      await execute(
        c,
        `BEGIN${repeatable ? ' ISOLATION LEVEL REPEATABLE READ' : ''}${readOnly ? ' READ ONLY' : ''}`,
      );
      if (role === APP && (statement !== 10000 || idle !== 15000))
        await execute(
          c,
          "SELECT set_config('statement_timeout',$1,true),set_config('idle_in_transaction_session_timeout',$2,true)",
          [String(statement), String(idle)],
        );
      if (lock) await execute(c, 'SELECT pg_catalog.pg_advisory_xact_lock($1)', [WRITE_LOCK]);
    } catch (e) {
      c.release(true);
      throw e;
    }
    let closed = false;
    return {
      query: (sql, params) => {
        if (closed) throw Error('transaction_closed');
        return execute(c, sql, params);
      },
      tls: c.connection.stream.authorized === true,
      async finish(commit) {
        if (closed) return;
        closed = true;
        try {
          const result = await execute(c, commit ? 'COMMIT' : 'ROLLBACK');
          if (commit && result.command !== 'COMMIT') throw Error('transaction_aborted');
        } catch (e) {
          c.release(true);
          throw e;
        }
        c.release();
      },
    };
  }
  async function transaction(fn, options = {}) {
    const tx = await begin(options);
    try {
      const v = await fn(tx);
      await tx.finish(!options.rollback);
      return v;
    } catch (e) {
      await tx.finish(false);
      throw e;
    }
  }
  const stats = () => ({
    max: pool.options.max,
    open: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  });
  return {
    engine: 'postgres',
    query,
    begin,
    transaction,
    stats,
    close: () => pool.end(),
    async health() {
      const a = performance.now();
      try {
        await query('SELECT 1');
        return {
          ok: true,
          engine: 'postgres',
          latencyMs: +(performance.now() - a).toFixed(2),
          pool: stats(),
        };
      } catch {
        return { ok: false, engine: 'postgres', pool: stats() };
      }
    },
    async migrate() {
      if (role !== OWNER) throw Error('migration_identity_required');
      return (await import('./migrate.js')).migrate(this);
    },
  };
}
