import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createPostgres } from './postgres.js';
import { platformDir } from '../env.js';
import { tables } from './sql.js';
import { migrations } from './migrate.js';
import { endpoint } from './config.js';

const acl = `FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='platform'`;
const api = ['anon', 'authenticated', 'service_role'];
export async function verifySecurity({ canary = false, short = false, key = 'PLATFORM_DATABASE_URL' } = {}) {
  const checks = [];
  const check = (name, ok, evidence) =>
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', ...(evidence !== undefined ? { evidence } : {}) });
  const manual = (name, evidence) => checks.push({ name, status: 'MANUAL', evidence });
  let db;
  try {
    db = createPostgres({ key, inspect: true });
    await db.transaction(
      async (tx) => {
        const rows = async (sql, p) => (await tx.query(sql, p)).rows,
          one = async (sql, p) => (await rows(sql, p))[0];
        const r =
          await one(`SELECT current_user='platform_app' AND session_user=current_user AND rolcanlogin AND NOT(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit) AND rolconnlimit BETWEEN 1 AND 12 AS ok,
        current_setting('transaction_read_only')='on' AS ro,current_setting('search_path') AS path,
        (SELECT setting::int FROM pg_settings WHERE name='statement_timeout') AS stmt,
        (SELECT setting::int FROM pg_settings WHERE name='idle_in_transaction_session_timeout') AS idle,
        NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS independent FROM pg_roles WHERE rolname=current_user`);
        check('read_only_inspection', r.ro);
        check('restricted_login', r.ok && r.independent);
        check(
          'fixed_path_timeouts',
          r.path === 'pg_catalog, platform' && r.stmt > 0 && r.stmt <= 10000 && r.idle > 0 && r.idle <= 15000,
        );
        check('verified_client_tls', tx.tls);
        const mode = process.env.PLATFORM_DB_MODE;
        const { ssl } = await one('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
        if (mode === 'direct') check('direct_server_tls', ssl);
        else manual('pooler_database_hop', 'Confirm database-hop TLS in project settings.');
        const priv =
          await one(`SELECT NOT has_database_privilege(current_database(),'CREATE,TEMPORARY') AND NOT EXISTS(SELECT 1 FROM pg_namespace WHERE has_schema_privilege(oid,'CREATE')) AS no_create,
         has_schema_privilege('platform','USAGE') AND NOT has_schema_privilege('platform','CREATE') AS schema,
         NOT pg_has_role('platform_migrator','MEMBER') AND current_user<>'platform_migrator' AS separate`);
        check('no_database_or_schema_create', priv.no_create && priv.schema);
        let distinct = priv.separate;
        // Runtime need not (and normally must not) have the migration secret.
        if (process.env.PLATFORM_MIGRATION_URL) {
          try {
            endpoint('PLATFORM_MIGRATION_URL', 'platform_migrator');
          } catch {
            distinct = false;
          }
        }
        const migrationRole =
          await one(`SELECT rolcanlogin AND rolinherit AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
          AND rolconnlimit BETWEEN 1 AND 3 AND pg_has_role(oid,'platform_app','USAGE')
          AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid AND roleid<>'platform_app'::regrole) AS ok
          FROM pg_roles r WHERE rolname='platform_migrator'`);
        check('separate_migration_identity', distinct && migrationRole?.ok === true);
        check(
          'schema_owned_by_migrator',
          (
            await one(
              "SELECT pg_get_userbyid(nspowner)='platform_migrator' AS ok FROM pg_namespace WHERE nspname='platform'",
            )
          ).ok,
        );
        const ts =
          await rows(`SELECT relname AS name,relrowsecurity AND relforcerowsecurity AS rls,pg_get_userbyid(relowner)='platform_migrator' AS owner,
        NOT has_table_privilege(c.oid,'TRUNCATE,TRIGGER,REFERENCES') AS limited ${acl} AND relkind IN ('r','p')`);
        const expected = [...tables, 'db_canary', 'schema_migrations'];
        check(
          'all_tables_forced_rls_and_separate_owner',
          ts.length === expected.length &&
            expected.every((n) => ts.some((t) => t.name === n)) &&
            ts.every((t) => t.rls && t.owner && t.limited),
          { tables: ts.length },
        );
        if (short) return;
        const roles = await rows('SELECT rolname FROM pg_roles WHERE rolname=ANY($1)', [api]);
        check('api_roles_present', roles.length === api.length);
        for (const { rolname } of roles) {
          const p = await one(
            `SELECT NOT has_schema_privilege($1,'platform','USAGE,CREATE') AND NOT EXISTS(SELECT 1 ${acl} AND CASE WHEN relkind='S' THEN has_sequence_privilege($1,c.oid,'USAGE,SELECT,UPDATE') WHEN relkind IN ('r','p','v','m') THEN has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR has_any_column_privilege($1,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') ELSE false END) AND NOT has_table_privilege($1,'platform.db_canary','SELECT,INSERT,UPDATE,DELETE') AND NOT EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace='platform'::regnamespace AND has_function_privilege($1,oid,'EXECUTE')) AS denied`,
            [rolname],
          );
          check('no_access_' + rolname, p.denied);
        }
        const policies = await rows(
          "SELECT tablename,roles::text AS roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='platform'",
        );
        check(
          'only_app_policies',
          policies.length === ts.length &&
            policies.every((p) => p.roles === '{platform_app}' && p.cmd === 'ALL') &&
            ts.every((t) => policies.some((p) => p.tablename === t.name)),
        );
        const views = await rows(
          `SELECT reloptions,pg_get_userbyid(relowner)='platform_migrator' AS owner ${acl} AND relkind='v'`,
        );
        check(
          'invoker_views',
          views.length === 2 &&
            views.every((v) => v.owner && v.reloptions?.includes('security_invoker=true')),
        );
        // Compare effective DML on each table to the reviewed grants, not just
        // access to the sentinel. In particular the migration ledger is read-only.
        const ddl = migrations().map(m => m.sql).join('\n');
        const grants = new Map(
          [...ddl.matchAll(/^GRANT ([A-Z, ]+) ON TABLE platform\.(\w+) TO platform_app;/gm)].map((m) => [
            m[2],
            m[1].split(', '),
          ]),
        );
        const effective = await rows(
          `SELECT relname AS name,ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p WHERE has_table_privilege(c.oid,p)) AS privileges ${acl} AND relkind IN ('r','p','v')`,
        );
        check(
          'minimal_table_privileges',
          effective.every((t) => t.privileges.slice().sort().join() === grants.get(t.name)?.sort().join()),
        );
        // Table-level ACLs do not include a grant made on just one column.
        const columnOnly = await one(`SELECT NOT EXISTS(SELECT 1 ${acl} AND relkind IN ('r','p','v') AND
          EXISTS(SELECT 1 FROM unnest(ARRAY['SELECT','UPDATE','INSERT','REFERENCES']) p WHERE has_any_column_privilege(c.oid,p) AND NOT has_table_privilege(c.oid,p))) AS ok`);
        check('no_extra_column_privileges', columnOnly.ok);
        const sequences = await one(`SELECT NOT EXISTS(SELECT 1 ${acl} AND relkind='S' AND
          (NOT has_sequence_privilege(c.oid,'USAGE') OR has_sequence_privilege(c.oid,'SELECT,UPDATE') OR relowner<>'platform_migrator'::regrole)) AS ok`);
        check('usage_only_sequences', sequences.ok);
        const defaults = await one(
          `SELECT NOT EXISTS(SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a WHERE d.defaclrole='platform_migrator'::regrole AND d.defaclnamespace IN (0,'platform'::regnamespace) AND (a.grantee=0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname=ANY($1)))) AND EXISTS(SELECT 1 FROM pg_default_acl WHERE defaclrole='platform_migrator'::regrole AND defaclnamespace=0 AND defaclobjtype='f') AS ok`,
          [api],
        );
        check('private_default_privileges', defaults.ok);
        const trusted = (process.env.PLATFORM_DB_TRUSTED_LOGINS || '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        const extra = await one(
          `SELECT count(*) AS n FROM pg_roles r WHERE rolcanlogin AND rolname NOT IN ('platform_app','platform_migrator') AND NOT (rolname=ANY($1)) AND (rolsuper OR rolreplication OR rolcreatedb OR rolcreaterole OR rolbypassrls OR pg_has_role(oid,'platform_app','MEMBER') OR pg_has_role(oid,'platform_migrator','MEMBER') OR pg_has_role(oid,'pg_read_all_data','MEMBER') OR pg_has_role(oid,'pg_write_all_data','MEMBER') OR has_schema_privilege(oid,'platform','USAGE,CREATE') OR EXISTS(SELECT 1 FROM pg_roles p WHERE (p.rolsuper OR p.rolcreaterole OR p.rolbypassrls OR p.rolname IN ('pg_execute_server_program','pg_write_server_files','pg_read_server_files')) AND pg_has_role(r.oid,p.oid,'MEMBER')))`,
          [trusted],
        );
        check('no_unreviewed_dangerous_logins', extra.n === 0, { unexpected: extra.n });
        const exposed = (await one("SELECT current_setting('pgrst.db_schemas',true) AS schemas")).schemas;
        if (exposed)
          check(
            'api_setting_excludes_platform',
            !exposed
              .split(',')
              .map((s) => s.trim().replaceAll('"', ''))
              .includes('platform'),
          );
        manual('dashboard_api_exposure', 'Confirm platform is absent from API → Exposed schemas.');
        const unnamed = await one(
          "SELECT $1::integer AS n, NOT EXISTS(SELECT 1 FROM pg_prepared_statements WHERE name<>'') AS clear",
          [1],
        );
        check('unnamed_parameter_query', unnamed.n === 1 && unnamed.clear);
        check('declared_endpoint_mode', ['direct', 'session', 'transaction'].includes(mode));
        if (mode !== 'direct')
          manual('pooler_mode', 'Confirm endpoint and role.project-ref in Connect; a port is not proof.');
      },
      { readOnly: true, repeatable: true },
    );
    if (canary && !short && !checks.some((c) => c.status === 'FAIL')) {
      const id = randomUUID();
      await db.transaction(
        async (tx) => {
          await tx.query("SELECT set_config('platform.probe',$1,true)", [id]);
          await tx.query('INSERT INTO platform.db_canary VALUES($1)', [id]);
          await tx.query("SELECT set_config('platform.probe',$1,true)", [randomUUID()]);
          check(
            'canary_isolated',
            (await tx.query('SELECT id FROM platform.db_canary WHERE id=$1', [id])).rowCount === 0,
          );
          await tx.query("SELECT set_config('platform.probe',$1,true)", [id]);
          check(
            'canary_delete',
            (await tx.query('DELETE FROM platform.db_canary WHERE id=$1', [id])).rowCount === 1,
          );
        },
        { rollback: true },
      );
    }
  } catch {
    check('connection_or_probe', false, 'Check credentials, TLS, migrations and role configuration offline.');
  } finally {
    await db?.close();
  }
  return { ok: !checks.some((c) => c.status === 'FAIL'), at: new Date().toISOString(), checks };
}
const stampPath = () => path.join(platformDir(), 'db-verification.json');
function target() {
  const c = endpoint('PLATFORM_DATABASE_URL');
  return createHash('sha256')
    .update(JSON.stringify([c.host, c.port, c.database, c.user]))
    .digest('hex');
}
export function saveVerification(result) {
  fs.mkdirSync(platformDir(), { recursive: true, mode: 0o700 });
  const tmp = stampPath() + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({ target: target(), ok: result.ok, at: result.at }), {
    mode: 0o600,
    flag: 'wx',
  });
  fs.renameSync(tmp, stampPath());
}
export function lastVerification() {
  try {
    const r = JSON.parse(fs.readFileSync(stampPath(), 'utf8'));
    if (r.target !== target() || typeof r.ok !== 'boolean' || !Number.isFinite(Date.parse(r.at))) return null;
    return {
      status: r.ok ? 'PASS' : 'FAIL',
      ageSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(r.at)) / 1000)),
    };
  } catch {
    return null;
  }
}
