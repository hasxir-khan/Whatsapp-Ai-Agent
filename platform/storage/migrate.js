import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { MIGRATION_LOCK, OWNER } from './postgres.js';

// Split SQL statements without treating comments or a quoted function body as
// outer SQL. Unknown DDL is rejected until explicitly reviewed and allowlisted.
export function statements(sql) {
  const token =
    /(?:--[^\n]*|\/\*[\s\S]*?\*\/)|(?:'(?:''|[^'])*'|"(?:""|[^"])*"|(\$(?:[a-z_]\w*)?\$)[\s\S]*?\1)|;|[^;'"$\/-]+|[-/$]/giy;
  const out = [];
  let buf = '',
    m;
  while (token.lastIndex < sql.length) {
    m = token.exec(sql);
    if (!m) throw Error('invalid_sql_token');
    const s = m[0];
    if (s === ';') {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    } else buf += s.startsWith('--') || s.startsWith('/*') ? ' ' : s;
  }
  if (buf.trim()) throw Error('unterminated_sql');
  return out;
}
export function lint(sql) {
  const ss = statements(sql).map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase());
  for (const [i, s] of ss.entries()) {
    const table = /^create table platform\.([a-z_][a-z0-9_]*)\s*\(/.exec(s);
    if (table) {
      const t = `platform.${table[1]}`;
      if (
        ss[i + 1] !== `alter table ${t} enable row level security` ||
        ss[i + 2] !== `alter table ${t} force row level security` ||
        ss[i + 3] !== `revoke all on table ${t} from public, anon, authenticated, service_role`
      )
        throw Error('missing_table_protection:' + table[1]);
      continue;
    }
    if (
      /^alter table /.test(s) &&
      !/^alter table platform\.\w+ (?:enable row level security|force row level security|add column \w+ (?:integer|text|timestamptz|bigint|jsonb)(?: not null default \d+)?|add foreign key \(\w+\) references platform\.\w+ \(\w+\) +deferrable initially deferred)$/.test(
        s,
      )
    )
      throw Error('unsafe_alter_table');
    // Exact, one-way legacy privacy cleanup; no general DML escape in the DDL lint.
    if (/^update platform\.(consents|sessions|platform_audit) set ip=null where ip is not null$/.test(s)) continue;
    if (/^grant /.test(s)) {
      if (
        !/^grant (?:(?:select|insert|update|delete)(?:, (?:select|insert|update|delete))* on table platform\.\w+|usage on (?:schema platform|all sequences in schema platform)) to platform_app$/.test(
          s,
        )
      )
        throw Error('forbidden_grant');
      continue;
    }
    if (
      /^alter default privileges /.test(s) &&
      !/^alter default privileges for role platform_migrator (?:in schema platform )?revoke all on (tables|sequences|functions) from public, anon, authenticated, service_role$/.test(
        s,
      )
    )
      throw Error('unsafe_defaults');
    if (/^create function /.test(s)) {
      if (
        !/^create function platform\.\w+\(\) returns trigger language plpgsql security invoker set search_path = pg_catalog, platform as \$\$/.test(
          s,
        ) ||
        /security definer|execute format\(/.test(s)
      )
        throw Error('unsafe_function');
      continue;
    }
    if (/^create extension /.test(s)) throw Error('extension_not_allowlisted'); // empty allowlist
    if (
      !/^(?:create schema platform authorization platform_migrator$|revoke all on |alter default privileges |alter table platform\.\w+ (?:enable row level security$|force row level security$|add (?:column |foreign key ))|create policy \w+ on platform\.\w+ to platform_app using \(|create (?:unique )?index \w+ on platform\.\w+\s*\(|create view platform\.\w+ with \(security_invoker=true\) as select |create trigger \w+ before update or delete on platform\.\w+ for each row execute function platform\.\w+\(\)$)/.test(
        s,
      )
    )
      throw Error('unsupported_or_unsafe_ddl');
  }
  return true;
}
export function migrations() {
  const dir = new URL('./migrations/', import.meta.url);
  return fs
    .readdirSync(dir)
    .sort()
    .map((name, i) => {
      if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(name) || +name.slice(0, 3) !== i + 1)
        throw Error('invalid_migration_order');
      const sql = fs.readFileSync(new URL(name, dir), 'utf8');
      lint(sql);
      return { version: i + 1, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    });
}
export async function migrate(db) {
  const files = migrations();
  return db.transaction(async (tx) => {
    const {
      rows: [r],
    } = await tx.query('SELECT current_user AS role, pg_catalog.pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    if (r.role !== OWNER) throw Error('migration_identity_required');
    const exists = (await tx.query("SELECT to_regclass('platform.schema_migrations') IS NOT NULL AS ok"))
      .rows[0].ok;
    const applied = exists
      ? (await tx.query('SELECT version,checksum FROM platform.schema_migrations ORDER BY version')).rows
      : [];
    if (applied.some((r, i) => r.version !== i + 1 || files[i]?.checksum !== r.checksum))
      throw Error('migration_history_mismatch');
    for (const m of files.slice(applied.length)) {
      for (const s of statements(m.sql)) await tx.query(s);
      await tx.query('INSERT INTO platform.schema_migrations(version,checksum) VALUES($1,$2)', [
        m.version,
        m.checksum,
      ]);
    }
    return { version: files.length, applied: files.length - applied.length };
  });
}
