import { backend } from './config.js';
import { createPostgres, OWNER } from './postgres.js';
import { pgSql } from './sql.js';

// Common portable '?' parameter API. Native administrative tools use postgres.js
// directly with '$1' SQL. Both transaction callbacks may await tx.query().
export async function openAdapter({ migration = false, file } = {}) {
  if (backend() === 'postgres') {
    const d = createPostgres(migration ? { key: 'PLATFORM_MIGRATION_URL', role: OWNER } : {});
    const scoped = (c) => ({ query: (sql, p) => c.query(pgSql(sql), p) });
    return {
      engine: d.engine,
      ...scoped(d),
      transaction: (fn, opts) => d.transaction((tx) => fn(scoped(tx)), opts),
      health: d.health,
      migrate: () => d.migrate(),
      close: d.close,
    };
  }
  const s = await import('../db.js');
  await s.initPlatformDb({ file });
  return {
    engine: 'sqlite',
    query: (sql, p) => s.sqliteTransaction((tx) => tx.query(sql, p)),
    transaction: s.sqliteTransaction,
    migrate: () => s.ensurePlatformDb(),
    health: s.dbHealth,
    close: s.closePlatformDb,
  };
}
