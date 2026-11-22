import initSqlJs from 'sql.js';
import { looksLikeNumber } from './privacy.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tables } from './sql.js';
import { migrations } from './migrate.js';
import { MIGRATION_LOCK, WRITE_LOCK } from './postgres.js';
import { cleanCard, cleanCurrent, masked } from '../../src/services/reportContract.js';
import { draftMetadata } from '../draftMetadata.js';
const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw Error('unexpected_identifier');
  return '"' + s + '"';
};
const hash = (s) => createHash('sha256').update(s).digest('hex');
const canonical = (v) =>
  v && typeof v === 'object'
    ? Array.isArray(v)
      ? v.map(canonical)
      : Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical(v[k])]),
        )
    : v;
const sorted = (v) => JSON.stringify(canonical(v));
const forbiddenKey =
  /^(?:text|body|content|prompt|message(?:_?(?:text|content|body))?|transcript|conversation_text|raw_prompt|phone(?:_number)?|whatsapp_number)$/i;
function inspect(v) {
  if (typeof v === 'string') return looksLikeNumber(v);
  if (!v || typeof v !== 'object') return false;
  return Object.entries(v).some(([k, x]) => forbiddenKey.test(k) || inspect(x));
}
function values(table, cols, r) {
  if (['consents','sessions','platform_audit'].includes(table) && r.ip != null) throw Error('privacy_review_required:'+table);
  if (table === 'legal_acceptances' && !/^[a-f0-9]{64}$/.test(r.fingerprint)) throw Error('privacy_review_required:legal_acceptances');
  const vals = cols.map((c) => {
    let v = r[c.name];
    if (v == null) return null;
    if (c.type === 'jsonb') {
      v = JSON.parse(v);
      if (
        inspect(v) ||
        (table === 'wizard_drafts' && sorted(draftMetadata(v)) !== sorted(v)) ||
        (table === 'r_cards' && sorted(cleanCard(r.kind, v)) !== sorted(v)) ||
        (table === 'r_state' && sorted(cleanCurrent(v)) !== sorted(v))
      )
        throw Error('privacy_review_required:' + table);
    }
    if (c.type === 'timestamp with time zone') {
      if (table === 'operator_guard' && typeof v === 'number') v = new Date(v).toISOString();
      if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(v)) throw Error('invalid_utc_timestamp:' + table);
      v = new Date(v).toISOString();
    }
    return v;
  });
  if (
    (['trial_numbers', 'tenants'].includes(table) &&
      r.number != null &&
      !/^n:[0-9a-f]{64}$/.test(r.number)) ||
    (table === 'usage_events' && r.conversation != null && !/^id-[a-p]{16}$/.test(r.conversation)) ||
    (['r_people', 'r_meter'].includes(table) && !masked(r.who)) ||
    (table === 'r_cards' && r.contact && !masked(r.contact)) ||
    (table === 'settings_undo' && r.before !== 'tenant-backup') ||
    (table === 'tenant_keys' &&
      !(r.status === 'revoked' && r.secret === '') &&
      !/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/.test(r.secret))
  )
    throw Error('privacy_review_required:' + table);
  for (const name of table === 'platform_audit'
    ? ['detail']
    : table === 'compatibility_runs'
      ? ['detail']
      : table === 'usage_events'
        ? ['event_uid', 'provider', 'model', 'agent', 'error_category']
        : []) {
    const v = r[name];
    if (!v) continue;
    // A digits-only label is valid JSON *and* a string in the source column.
    // Do not lose the privacy check by first coercing it to a numeric counter.
    if (looksLikeNumber(v) || (table === 'usage_events' && /\s/.test(v)))
      throw Error('privacy_review_required:' + table);
    let x = v;
    try {
      x = JSON.parse(v);
    } catch {}
    if (inspect(x)) throw Error('privacy_review_required:' + table);
  }
  return vals;
}
export async function columns(tx) {
  const result = {};
  for (const { name, col, type, identity } of (
    await tx.query(
      `SELECT table_name AS name,column_name AS col,data_type AS type,is_identity='YES' AS identity FROM information_schema.columns WHERE table_schema='platform' ORDER BY table_name,ordinal_position`,
    )
  ).rows)
    (result[name] ??= []).push({ name: col, type, identity });
  return result;
}
function summary(hashes) {
  hashes.sort();
  return { count: hashes.length, sha256: hash(hashes.join('\n')), sample: hashes[0] ?? null };
}
export async function pgManifest(tx, names, cols) {
  const out = {};
  for (const t of names) {
    const hashes = [];
    await tx.query(`DECLARE scan_rows NO SCROLL CURSOR FOR SELECT * FROM platform.${ident(t)}`);
    try {
      for (;;) {
        const { rows } = await tx.query('FETCH 512 FROM scan_rows');
        for (const r of rows) hashes.push(hash(sorted(values(t, cols[t], r))));
        if (rows.length < 512) break;
      }
    } finally {
      await tx.query('CLOSE scan_rows');
    }
    out[t] = summary(hashes);
  }
  return out;
}
const sqliteRows = (db, s) => {
  const st = db.prepare(s),
    rows = [];
  try {
    while (st.step()) rows.push(st.getAsObject());
    return rows;
  } finally {
    st.free();
  }
};
// SQLite did not enforce all the target constraints. Diagnose missing parents
// and duplicate natural keys *even on dry-run*, without returning offending IDs.
async function preflight(image, tx) {
  const parents = (
    await tx.query(`SELECT c.relname AS child,p.relname AS parent, a.attname AS col,b.attname AS ref
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_class p ON p.oid=k.confrelid
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.conkey[1]
    JOIN pg_attribute b ON b.attrelid=p.oid AND b.attnum=k.confkey[1]
    WHERE k.contype='f' AND c.relnamespace='platform'::regnamespace AND cardinality(k.conkey)=1`)
  ).rows;
  for (const f of parents) {
    if (!tables.includes(f.child) || !tables.includes(f.parent)) throw Error('unsupported_foreign_key');
    if (
      sqliteRows(
        image,
        `SELECT 1 FROM ${ident(f.child)} c WHERE c.${ident(f.col)} IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ${ident(f.parent)} p WHERE p.${ident(f.ref)}=c.${ident(f.col)}) LIMIT 1`,
      ).length
    )
      throw Error('foreign_key_mismatch:' + f.child);
  }
  const uniques = (
    await tx.query(
      `SELECT c.relname AS name,array_agg(a.attname::text ORDER BY key.ord) AS cols FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY key(num,ord) JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=key.num WHERE i.indisunique AND c.relnamespace='platform'::regnamespace AND i.indpred IS NULL AND i.indexprs IS NULL GROUP BY c.relname,i.indexrelid`,
    )
  ).rows;
  for (const { name, cols } of uniques) {
    if (!tables.includes(name) || cols.includes('insertion_order')) continue;
    if (
      sqliteRows(
        image,
        `SELECT 1 FROM ${ident(name)} WHERE ${cols.map((c) => ident(c) + ' IS NOT NULL').join(' AND ')} GROUP BY ${cols.map(ident).join(',')} HAVING count(*)>1 LIMIT 1`,
      ).length
    )
      throw Error('unique_key_mismatch:' + name);
  }
}
export async function copySqlite({ file, db, dryRun = false }) {
  // Never call initPlatformDb: no SQLite upgrade, timer, VACUUM, or save.
  const engine = await initSqlJs(),
    image = new engine.Database(fs.readFileSync(file));
  try {
    image.run('PRAGMA query_only=ON');
    const names = sqliteRows(
      image,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).map((r) => r.name);
    if (
      sorted(names.sort()) !== sorted([...tables].sort()) ||
      sqliteRows(image, 'PRAGMA user_version')[0].user_version !== 2 ||
      sqliteRows(image, 'PRAGMA integrity_check')[0].integrity_check !== 'ok'
    )
      throw Error('unsupported_sqlite_image');
    const salt = sqliteRows(image, 'SELECT id,salt FROM number_identity_salt'),
      version = sqliteRows(image, 'SELECT version FROM report_schema');
    if (
      salt.length !== 1 ||
      salt[0].id !== 1 ||
      !/^[0-9a-f]{64}$/.test(salt[0].salt) ||
      version.length !== 1 ||
      version[0].version !== 1
    )
      throw Error('unsupported_sqlite_image');
    return await db.transaction(
      async (tx) => {
        if (!dryRun) {
          await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
          await tx.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
          await tx.query(
            `LOCK TABLE ${tables.map((t) => 'platform.' + ident(t)).join(',')} IN SHARE ROW EXCLUSIVE MODE`,
          );
        }
        const version = (
          await tx.query('SELECT version,checksum FROM platform.schema_migrations ORDER BY version')
        ).rows;
        if (sorted(version) !== sorted(migrations().map(({ version, checksum }) => ({ version, checksum }))))
          throw Error('migration_history_mismatch');
        const cols = await columns(tx);
        if (
          sorted(Object.keys(cols).sort()) !==
          sorted([...tables, 'b_confirmed', 'b_card', 'db_canary', 'schema_migrations'].sort())
        )
          throw Error('target_schema_mismatch');
        await preflight(image, tx);
        const dest = await pgManifest(tx, tables, cols),
          empty = Object.values(dest).every((t) => !t.count);
        const expected = {},
          seq = [];
        for (const t of tables) {
          const cs = cols[t],
            src = sqliteRows(image, `PRAGMA table_info(${ident(t)})`).map((c) => c.name);
          if (
            sorted(src.sort()) !==
            sorted(
              cs
                .map((c) => c.name)
                .filter((c) => c !== 'insertion_order')
                .sort(),
            )
          )
            throw Error('column_mismatch:' + t);
          const st = image.prepare(
              `SELECT *${cs.some((c) => c.name === 'insertion_order') ? ',rowid AS insertion_order' : ''} FROM ${ident(t)}`,
            ),
            hashes = [];
          let max = 0;
          const id = cs.findIndex((c) => c.identity);
          try {
            let done = false;
            while (!done) {
              const chunk = [];
              for (let j = 0; j < 200; j++) {
                if (!st.step()) {
                  done = true;
                  break;
                }
                const vals = values(t, cs, st.getAsObject());
                hashes.push(hash(sorted(vals)));
                if (id >= 0) max = Math.max(max, vals[id]);
                chunk.push(
                  vals.map((v, i) => (v !== null && cs[i].type === 'jsonb' ? JSON.stringify(v) : v)),
                );
              }
              if (!dryRun && empty && chunk.length)
                await tx.query(
                  `INSERT INTO platform.${ident(t)} (${cs.map((c) => ident(c.name)).join(',')}) VALUES ` +
                    chunk
                      .map((v, i) => '(' + v.map((_, j) => '$' + (i * cs.length + j + 1)).join(',') + ')')
                      .join(','),
                  chunk.flat(),
                );
            }
          } finally {
            st.free();
          }
          expected[t] = summary(hashes);
          if (id >= 0) {
            let high = max;
            if (cs[id].name !== 'insertion_order') {
              const st = image.prepare('SELECT seq FROM sqlite_sequence WHERE name=?');
              try {
                st.bind([t]);
                if (st.step()) high = Math.max(max, st.getAsObject().seq);
              } finally {
                st.free();
              }
            }
            seq.push([t, cs[id].name, high + 1]);
          }
        }
        // Validate all deferred FK events before transactional identity DDL.
        if (!dryRun && empty) await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
        const actual = dryRun || !empty ? dest : await pgManifest(tx, tables, cols);
        if (!(dryRun && empty))
          for (const t of tables)
            if (sorted(expected[t]) !== sorted(actual[t])) throw Error('copy_checksum_mismatch:' + t);
        if (!dryRun && empty)
          for (const [t, c, n] of seq) {
            if (!Number.isSafeInteger(n) || n < 1) throw Error('invalid_identity');
            await tx.query(`ALTER TABLE platform.${ident(t)} ALTER COLUMN ${ident(c)} RESTART WITH ${n}`);
          }
        if (!empty)
          for (const [t, c, n] of seq) {
            // Identity sequences are created by our schema, using default names
            // and increment 1. Never advance a divergent, nonempty destination.
            const state = (
              await tx.query(`SELECT last_value,is_called FROM platform.${ident(t + '_' + c + '_seq')}`)
            ).rows[0];
            if (state.last_value + Number(state.is_called) !== n) throw Error('identity_mismatch:' + t);
          }
        return { mode: dryRun ? 'dry-run' : empty ? 'copied' : 'already-identical', tables: expected };
      },
      { readOnly: dryRun, repeatable: dryRun },
    );
  } finally {
    image.close();
  }
}
