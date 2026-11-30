// I/O side of the legacy synchronous domain boundary. One pinned transaction,
// not BEGIN/COMMIT on pool.query; no session SETs or named prepared statements.
import { workerData } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { createPostgres } from './postgres.js';
import { migrations } from './migrate.js';
import { pgSql } from './sql.js';
const { port, signal } = workerData;
let db;
let tx = null,
  last = null;
async function cmd({ op, sql, params, rows, readOnly }) {
  const q = (s, p) => (tx || db).query(s, p);
  if (op === 'open') {
    db = createPostgres();
    const m = migrations();
    const log = (await q('SELECT version,checksum FROM platform.schema_migrations ORDER BY version')).rows;
    if (
      log.length !== m.length ||
      log.some((r, i) => r.version !== m[i].version || r.checksum !== m[i].checksum)
    )
      throw Error('schema_not_current');
    if (!readOnly)
      await db.transaction(async (t) => {
        const r = (
          await t.query(
            'SELECT EXISTS(SELECT 1 FROM platform.number_identity_salt WHERE id=1) AS salt, EXISTS(SELECT 1 FROM platform.accounts) OR EXISTS(SELECT 1 FROM platform.usage_events) AS used',
          )
        ).rows[0];
        if (!r.salt && r.used) throw Error('schema_not_current');
        await t.query('INSERT INTO platform.report_schema VALUES(1) ON CONFLICT DO NOTHING');
        await t.query('INSERT INTO platform.number_identity_salt VALUES(1,$1) ON CONFLICT DO NOTHING', [
          randomBytes(32).toString('hex'),
        ]);
      });
    return true;
  }
  if (op === 'begin') {
    if (tx) throw Error('nested_transaction');
    tx = await db.begin({ readOnly, lock: !readOnly, repeatable: readOnly });
    return true;
  }
  if (op === 'commit' || op === 'rollback') {
    try {
      await tx.finish(op === 'commit');
    } finally {
      tx = null;
    }
    return true;
  }
  if (op === 'close') {
    if (tx) await tx.finish(false);
    await db.close();
    return true;
  }
  if (op === 'last') return last;
  if (op === 'health') return db.health();
  let text = pgSql(sql);
  if (op === 'batch') {
    // Multi-values INSERTs cut report imports from one network trip per fact
    // to one per bounded chunk. No query pipelining, including on Supavisor.
    const m = /^(INSERT INTO [\w.]+(?:\s*\([^)]*\))? VALUES\s*)(\([^()]*\))(.*)$/is.exec(text);
    if (m) {
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        await q(
          m[1] +
            chunk.map((r, j) => m[2].replace(/\$(\d+)/g, (_, n) => '$' + (+n + j * r.length))).join(',') +
            m[3],
          chunk.flat(),
        );
      }
    } else for (const row of rows) await q(text, row);
    return true;
  }
  if (op === 'run') {
    const id =
      /^\s*insert into platform\.(usage_events|platform_audit|platform_notifications|b_event|b_transition)\b/i.test(
        text,
      );
    let r;
    try {
      r = await q(text + (id ? ' RETURNING id' : ''), params);
    } catch (e) {
      if (e.code === '42501' && /^\s*(?:update|delete from) platform\.b_plan\b/i.test(text))
        throw Error('immutable');
      throw e;
    }
    if (id) last = r.rows[0]?.id ?? null;
    return r.rowCount;
  }
  return (await q(text, params)).rows;
}
port.on('message', async (request) => {
  let response;
  try {
    response = { value: await cmd(request) };
  } catch (e) {
    response = {
      error: /^(?:platform_db_(?:[A-Z0-9]{5}|unavailable)|immutable|schema_not_current)$/.test(e.message)
        ? e.message
        : 'platform_db_unavailable',
    };
  }
  port.postMessage(response);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
