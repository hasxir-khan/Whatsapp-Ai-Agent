import test from 'node:test';
import { posixModes } from '../../test/posix.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { disposable } from './cluster.js';
import { isolate } from './isolate.js';
import { createPostgres, OWNER } from '../storage/postgres.js';
const live = process.env.PLATFORM_TEST_ADMIN_URL
  ? false
  : 'No isolated PostgreSQL configured (set PLATFORM_TEST_ADMIN_URL)';
const integration = (name, fn) =>
  test(name, { skip: live }, async ctx => {
    const root = isolate(),
      f = await disposable();
    try {
      await fn(f, root, ctx);
    } finally {
      await (await import('../db.js')).closePlatformDb();
      await f.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
const owner = () => createPostgres({ key: 'PLATFORM_MIGRATION_URL', role: OWNER });
function cli(cmd, args, env = process.env) {
  const p = spawnSync(process.execPath, ['platform/scripts/database.js', cmd, ...args], {
    env,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 4e6,
  });
  const out = p.stdout + p.stderr;
  for (const k of [
    'PLATFORM_DATABASE_URL',
    'PLATFORM_MIGRATION_URL',
    'PLATFORM_TEST_ADMIN_URL',
    'PLATFORM_RESTORE_URL',
  ])
    if (env[k]) {
      const u = new URL(env[k]);
      assert.ok(
        !out.includes(u.href) && !out.includes(decodeURIComponent(u.password)),
        'secret-free diagnostic',
      );
    }
  if (p.status !== 0)
    throw Error(
      /^(?:[a-z_]+(?::[a-z_]+)?|platform_db_[0-9A-Z]{5})$/.test(out.trim()) ? out.trim() : 'cli_failed',
    );
  return JSON.parse(p.stdout);
}
integration(
  'concurrent fresh migrations, repeat, tampered history refused; real read-only RLS/ACL checks and negative configurations',
  async (f) => {
    const wins = await Promise.all([f.migrate(), f.migrate()]);
    assert.deepEqual(wins.map((r) => r.applied).sort(), [0, 3]);
    assert.equal((await f.migrate()).applied, 0);
    const before = (
      await f.root.query('SELECT version,checksum FROM platform.schema_migrations ORDER BY version')
    ).rows;
    const verdict = cli('verify', []);
    assert.equal(verdict.ok, true);
    assert.ok(!verdict.checks.some((c) => c.name === 'canary_delete'));
    assert.ok(
      cli('verify', ['--canary']).checks.some((c) => c.name === 'canary_delete' && c.status === 'PASS'),
    );
    assert.equal((await f.root.query('SELECT * FROM platform.db_canary')).rowCount, 0);
    for (const role of ['anon', 'authenticated', 'service_role', 'platform_app']) {
      await f.root.query(`SET ROLE ${role}`);
      try {
        for (const sql of role === 'platform_app'
          ? [
              'TRUNCATE platform.db_canary',
              'CREATE TABLE platform.blocked(i int)',
              'INSERT INTO platform.db_canary VALUES(gen_random_uuid())',
              'UPDATE platform.schema_migrations SET version=2',
            ]
          : ['SELECT * FROM platform.db_canary', 'DELETE FROM platform.db_canary'])
          await assert.rejects(f.root.query(sql), { code: '42501' });
      } finally {
        await f.root.query('RESET ROLE');
      }
    }
    const { verifySecurity } = await import('../storage/security.js');
    for (const [breakIt, fix, code] of [
      [
        'ALTER TABLE platform.accounts NO FORCE ROW LEVEL SECURITY',
        'ALTER TABLE platform.accounts FORCE ROW LEVEL SECURITY',
        'all_tables_forced_rls_and_separate_owner',
      ],
      [
        'GRANT SELECT ON platform.db_canary TO anon',
        'REVOKE SELECT ON platform.db_canary FROM anon',
        'no_access_anon',
      ],
      [
        'GRANT TRUNCATE ON platform.sessions TO platform_app',
        'REVOKE TRUNCATE ON platform.sessions FROM platform_app',
        'minimal_table_privileges',
      ],
      [
        'GRANT UPDATE(spec) ON platform.b_plan TO platform_app',
        'REVOKE UPDATE(spec) ON platform.b_plan FROM platform_app',
        'no_extra_column_privileges',
      ],
      [
        'GRANT UPDATE ON SEQUENCE platform.platform_audit_id_seq TO platform_app',
        'REVOKE UPDATE ON SEQUENCE platform.platform_audit_id_seq FROM platform_app',
        'usage_only_sequences',
      ],
    ]) {
      await f.root.query(breakIt);
      assert.ok((await verifySecurity()).checks.some((c) => c.name === code && c.status === 'FAIL'));
      await f.root.query(fix);
    }
    const badRole = 'fixture_login_' + randomBytes(6).toString('hex');
    await f.root.query(`CREATE ROLE ${badRole} LOGIN CREATEROLE`);
    try {
      assert.ok(
        (await verifySecurity()).checks.some(
          (c) => c.name === 'no_unreviewed_dangerous_logins' && c.status === 'FAIL',
        ),
      );
    } finally {
      await f.root.query(`DROP ROLE ${badRole}`);
    }
    await f.root.query(
      `ALTER ROLE platform_app IN DATABASE ${f.database} SET pgrst.db_schemas='public, platform'`,
    );
    assert.ok(
      (await verifySecurity()).checks.some(
        (c) => c.name === 'api_setting_excludes_platform' && c.status === 'FAIL',
      ),
    );
    await f.root.query(`ALTER ROLE platform_app IN DATABASE ${f.database} RESET pgrst.db_schemas`);
    assert.ok(
      (await verifySecurity()).checks.some(
        (c) => c.name === 'dashboard_api_exposure' && c.status === 'MANUAL',
      ),
    );
    assert.deepEqual(
      (await f.root.query('SELECT version,checksum FROM platform.schema_migrations ORDER BY version')).rows,
      before,
    );
    await f.root.query("UPDATE platform.schema_migrations SET checksum='drift' WHERE version=1");
    await assert.rejects(f.migrate(), /migration_history_mismatch/);
  },
);
integration(
  'bounded pool exhaustion times out cleanly and recovers; migration and app identities are not interchangeable',
  async (f) => {
    await f.migrate();
    process.env.PLATFORM_DB_CONNECT_MS = '100';
    const d = createPostgres({ max: 1 });
    try {
      const held = await d.begin({ readOnly: true });
      const pending = d.health();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(d.stats().waiting, 1);
      assert.equal((await pending).ok, false);
      await held.finish(false);
      assert.equal((await d.health()).ok, true);
      await assert.rejects(d.migrate(), /migration_identity_required/);
      const ca = process.env.PLATFORM_DB_CA_FILE;
      delete process.env.PLATFORM_DB_CA_FILE;
      const badTls = createPostgres();
      try {
        assert.equal((await badTls.health()).ok, false);
      } finally {
        await badTls.close();
        process.env.PLATFORM_DB_CA_FILE = ca;
      }
      const env = { ...process.env, PLATFORM_DATABASE_URL: process.env.PLATFORM_MIGRATION_URL };
      assert.throws(() => cli('verify', [], env));
    } finally {
      delete process.env.PLATFORM_DB_CONNECT_MS;
      await d.close();
    }
  },
);
integration(
  'verified dry-run and transactional import, ID high-water, exact retry, mismatch, no raw texts/numbers, encrypted restore and no-write rollback',
  async (f, root, ctx) => {
    process.env.PLATFORM_DB = 'sqlite';
    const s = await import('../db.js');
    await s.initPlatformDb();
    const plans = await import('../plans.js');
    plans.seedPlans();
    const at = new Date().toISOString();
    s.run('INSERT INTO accounts(id,email,email_norm,created_at) VALUES(?,?,?,?)', [
      'a',
      'demo@example.invalid',
      'demo@example.invalid',
      at,
    ]);
    s.run(
      "INSERT INTO tenants(slug,name,account_id,created_at,updated_at) VALUES('demo','Fixture','a',?,?)",
      [at, at],
    );
    const { issueSession, readSession } = await import('../session.js');
    const cookie = issueSession('a')
      .cookies.map((v) => v.split(';')[0])
      .join('; ');
    const cat = await import('../billing/catalog.js'),
      sub = await import('../billing/subscriptions.js'),
      pay = await import('../billing/payments.js');
    sub.openSubscription('demo');
    cat.configure({ methods: [{ method: 'Demo', alias: 'Fixture' }] });
    const offer = cat.publishPlan({
      plan: 'paid',
      name: 'Fixture',
      rank: 1,
      currency: 'USD',
      offers: { 1: 250 },
      features: [],
      limits: cat.trialLimits,
    });
    const invoice = pay.checkout('demo', { months: 1, requestId: randomUUID(), version: offer.version }),
      pid = randomUUID();
    s.run(
      "INSERT INTO b_review(id,invoice,state,currency,at,provider) VALUES(?,?,'review','USD',?,'manual')",
      [pid, invoice.id, at],
    );
    pay.reviewPayment('demo', pid, 'accept', { amount: 250, currency: 'USD' });
    const { importReports } = await import('../reportStore.js');
    importReports('demo', [
      JSON.stringify({
        v: 1,
        at,
        day: at.slice(0, 10),
        zone: 'UTC',
        current: { currency: 'USD' },
        people: [],
        facts: [],
        cards: [{ kind: 'leads', at, contact: 'id-' + 'a'.repeat(16) }],
      }),
    ]);
    const smoke = () => {
      assert.equal(readSession({ headers: { cookie } }).accountId, 'a');
      assert.equal(pay.invoice('demo', invoice.id).due, 0);
      assert.equal(sub.entitlementsFor('demo').plan, 'paid');
      assert.equal(s.get('SELECT COUNT(*) n FROM r_cards').n, 1);
    };
    s.run("INSERT INTO platform_audit(id,created_at,action) VALUES(112,?,'removed')", [at]);
    s.run('DELETE FROM platform_audit WHERE id=112');
    const { encryptValue } = await import('../crypto.js');
    const marker = 'fixture-only-' + randomUUID();
    s.run(
      "INSERT INTO tenant_keys(id,slug,provider,slot,fingerprint,secret,created_at) VALUES('k','demo','groq',1,'1234',?,?)",
      [encryptValue(marker, { aad: 'demo:k:1' }), at],
    );
    const file = s.currentFile();
    s.closePlatformDb();
    const original = fs.readFileSync(file);
    process.env.PLATFORM_DB = 'postgres';
    await f.migrate();
    const opts = ['--from', 'sqlite', '--to', 'postgres', '--sqlite-file', file];
    const dry = cli('migrate', [...opts, '--dry-run']);
    assert.equal(dry.mode, 'dry-run');
    assert.equal((await f.root.query('SELECT * FROM platform.accounts')).rowCount, 0);
    const logged = cli('migrate', opts);
    assert.equal(logged.mode, 'copied');
    assert.equal(Object.keys(logged.tables).length, 46);
    assert.deepEqual(logged.tables, dry.tables);
    assert.equal(cli('migrate', opts).mode, 'already-identical');
    assert.deepEqual(fs.readFileSync(file), original);
    assert.equal(
      (await f.root.query('SELECT last_value,is_called FROM platform.platform_audit_id_seq')).rows[0]
        .last_value,
      '113',
    );
    await f.root.query('ALTER TABLE platform.platform_audit ALTER COLUMN id RESTART WITH 1');
    assert.throws(() => cli('migrate', opts), /identity_mismatch/);
    await f.root.query('ALTER TABLE platform.platform_audit ALTER COLUMN id RESTART WITH 113');
    await f.root.query("UPDATE platform.tenants SET name='changed' WHERE slug='demo'");
    assert.throws(() => cli('migrate', opts), /copy_checksum_mismatch/);
    assert.equal((await f.root.query('SELECT name FROM platform.tenants')).rows[0].name, 'changed');
    await f.root.query("UPDATE platform.tenants SET name='Fixture'");
    await s.initPlatformDb();
    const { decryptValue } = await import('../crypto.js');
    assert.ok(decryptValue(s.get('SELECT secret FROM tenant_keys').secret, { aad: 'demo:k:1' }).ok);
    smoke();
    assert.equal(s.currentFile(), null);
    s.closePlatformDb();
    const { restoreScratch } = await import('../storage/backup.js');
    process.env.PLATFORM_BACKUP_KEY = randomBytes(32).toString('hex');
    const output = path.join(root, 'safe.dump.gcm');
    assert.equal(cli('backup', ['--output', output, '--encrypt']).tables, 48);
    await posixModes(ctx, () => assert.equal(fs.statSync(output).mode & 0o777, 0o600));
    assert.ok(!fs.readFileSync(output).includes(marker));
    const scratch = 'platform_restore_' + randomBytes(8).toString('hex');
    await f.root.query(`CREATE DATABASE ${scratch} OWNER platform_migrator`);
    try {
      await f.root.query(`REVOKE TEMPORARY, CREATE ON DATABASE ${scratch} FROM PUBLIC`);
      for (const [from, to] of [
        ['PLATFORM_MIGRATION_URL', 'PLATFORM_RESTORE_URL'],
        ['PLATFORM_DATABASE_URL', 'PLATFORM_RESTORE_APP_URL'],
      ]) {
        const u = new URL(process.env[from]);
        u.pathname = scratch;
        process.env[to] = u.href;
      }
      const damaged = output + '.damaged',
        data = fs.readFileSync(output);
      data[data.length - 1] ^= 1;
      fs.writeFileSync(damaged, data, { mode: 0o600 });
      fs.copyFileSync(output + '.manifest.json', damaged + '.manifest.json');
      await assert.rejects(restoreScratch({ input: damaged }), /backup_authentication_failed/);
      assert.equal(cli('backup', ['--restore-scratch', output]).ok, true);
      await assert.rejects(restoreScratch({ input: output }), /empty_scratch/);
    } finally {
      await f.root.query(`DROP DATABASE ${scratch} WITH (FORCE)`);
      delete process.env.PLATFORM_RESTORE_URL;
      delete process.env.PLATFORM_RESTORE_APP_URL;
      delete process.env.PLATFORM_BACKUP_KEY;
    }
    process.env.PLATFORM_DB = 'sqlite';
    assert.deepEqual(fs.readFileSync(file), original);
    await s.initPlatformDb({ file });
    smoke();
    assert.equal(s.get('SELECT name FROM tenants').name, 'Fixture');
    assert.ok(decryptValue(s.get('SELECT secret FROM tenant_keys').secret, { aad: 'demo:k:1' }).ok);
  },
);
integration(
  'independent app connections: duplicate/partial confirmation, reversal, unique trials and replayed meter cursor',
  async (f) => {
    await f.migrate();
    process.env.PLATFORM_BILLING = '1';
    process.env.PLATFORM_DASHBOARD = '1';
    const s = await import('../db.js');
    await s.initPlatformDb();
    const { seedPlans } = await import('../plans.js');
    seedPlans();
    const cat = await import('../billing/catalog.js'),
      sub = await import('../billing/subscriptions.js'),
      pay = await import('../billing/payments.js');
    const at = new Date().toISOString(),
      slug = 'demo';
    for (const id of ['owner', 'second', 'third'])
      s.run('INSERT INTO accounts(id,email,email_norm,created_at) VALUES(?,?,?,?)', [
        id,
        id + '@example.invalid',
        id + '@example.invalid',
        at,
      ]);
    s.run(
      "INSERT INTO tenants(slug,account_id,name,status,created_at,updated_at) VALUES(?,'owner','Demo','provisioned',?,?)",
      [slug, at, at],
    );
    sub.openSubscription(slug);
    cat.configure({ methods: [{ method: 'Fixture', alias: 'Demo', tail: '0000' }] });
    const v = cat.publishPlan({
      plan: 'paid',
      name: 'Fixture',
      rank: 1,
      currency: 'USD',
      offers: { 1: 100 },
      features: [],
      limits: cat.trialLimits,
    });
    const invoice = pay.checkout(slug, { months: 1, requestId: randomUUID(), version: v.version });
    const p = [randomUUID(), randomUUID()];
    for (const id of p)
      s.run(
        "INSERT INTO b_review(id,invoice,state,currency,at,provider) VALUES(?,?,'review','USD',?,'manual')",
        [id, invoice.id, at],
      );
    const workers = Array.from(
      { length: 2 },
      () => new Worker(new URL('./pg-race-worker.js', import.meta.url), { execArgv: [] }),
    );
    try {
      await Promise.all(workers.map((w) => once(w, 'message')));
      const race = (...calls) =>
        Promise.all(
          calls.map(([op, ...args], i) => {
            const w = workers[i],
              res = once(w, 'message');
            w.postMessage({ op, args });
            return res.then(([r]) => r);
          }),
        );
      const accept = (id, n) => ['reviewPayment', slug, id, 'accept', { amount: n, currency: 'USD' }];
      assert.ok((await race(accept(p[0], 40), accept(p[0], 40))).every((r) => r.ok));
      assert.equal(pay.invoice(slug, invoice.id).due, 60);
      const second = await race(accept(p[1], 60), accept(p[1], 60));
      assert.ok(second.every((r) => r.ok));
      assert.equal(pay.invoice(slug, invoice.id).due, 0);
      assert.equal(s.get("SELECT count(*) n FROM b_event WHERE op='term'").n, 1);
      const reverse = [
        'reviewPayment',
        slug,
        p[1],
        'reverse',
        { reason: 'bank_reversal', explanation: 'Fixture correction.' },
      ];
      await race(reverse, reverse);
      assert.equal(s.get('SELECT count(*) n FROM b_reversal').n, 1);
      assert.equal(pay.invoice(slug, invoice.id).due, 60);
      assert.equal(s.get('SELECT count(*) n FROM b_event WHERE undo IS NOT NULL').n, 1);
      const i2 = pay.checkout(slug, { months: 1, requestId: randomUUID(), version: v.version });
      const pair = [randomUUID(), randomUUID()];
      for (const id of pair)
        s.run(
          "INSERT INTO b_review(id,invoice,state,currency,at,provider) VALUES(?,?,'review','USD',?,'manual')",
          [id, i2.id, at],
        );
      assert.ok((await race(accept(pair[0], 50), accept(pair[1], 50))).every((r) => r.ok));
      assert.equal(pay.invoice(slug, i2.id).due, 0);
      // Two actual dispatchers, recording senders only. No external mail or PDFs.
      s.run('DELETE FROM b_delivery');
      sub.queue(sub.subscription(slug).sid, 'limit_numbers', 'fixture');
      const delivery = ['deliverFixture', Date.now()];
      assert.equal(
        (await race(delivery, delivery)).reduce((n, r) => n + r.n, 0),
        1,
      );
      assert.equal(s.get("SELECT count(*) n FROM b_delivery WHERE state='sent' AND attempts=1").n, 1);
      const trial = (accountId, number) => ['claimTrial', { accountId, number }];
      assert.equal(
        (await race(trial('second', '12025550101'), trial('second', '12025550102'))).filter((r) => r.trial)
          .length,
        1,
      );
      assert.equal(
        (await race(trial('third', '12025550103'), trial('owner', '12025550103'))).filter((r) => r.trial)
          .length,
        1,
      );
      const reserve = (suffix) => [
        'beginProvisioning',
        { accountId: 'third', slug: 'reserve-' + suffix, name: 'Fixture', number: '1202555010' + suffix },
      ];
      const admission = await race(reserve('4'), reserve('5'));
      assert.equal(admission.filter((r) => r.ok).length, 1);
      assert.equal(admission.filter((r) => r.reason === 'plan_limit').length, 1);
      const { createOtp } = await import('../accounts.js');
      const otp = { email: 'owner@example.invalid', purpose: 'reset', accountId: 'owner' };
      const ticket = createOtp(otp);
      assert.ok(ticket.ok);
      const consume = ['verifyOtp', { ...otp, code: ticket.code }];
      assert.equal((await race(consume, consume)).filter((r) => r.ok).length, 1);
      const keyArgs = { slug, provider: 'groq', key: 'gsk_' + 'fake-' + randomUUID() };
      const add = ['addKey', keyArgs];
      assert.equal((await race(add, add)).filter((r) => r.ok).length, 1);
      const keyId = s.get('SELECT id FROM tenant_keys WHERE slug=?', [slug]).id;
      await race(
        ['replaceKey', { slug, keyId, key: 'gsk_' + 'fake-' + randomUUID() }],
        ['revokeKey', { slug, keyId }],
      );
      const erased = s.get('SELECT status,secret FROM tenant_keys WHERE id=?', [keyId]);
      assert.ok(erased.status === 'revoked' && erased.secret === '');
      const ev = ['record', { tenant: slug, uid: 'fixture-replay', totalTokens: 12 }];
      await race(ev, ev);
      const meter = ['refreshMeter', slug];
      await race(meter, meter);
      assert.equal(s.get('SELECT count(*) n FROM usage_events').n, 1);
      assert.equal(s.get('SELECT sum(tokens) n FROM r_usage WHERE hour=-1').n, 12);
    } finally {
      await Promise.all(
        workers.map((w) => {
          const p = once(w, 'exit');
          w.postMessage({ op: 'stop' });
          return p;
        }),
      );
      delete process.env.PLATFORM_BILLING;
      delete process.env.PLATFORM_DASHBOARD;
    }
  },
);
integration(
  'no bot content or phone columns/values; unsafe legacy JSON rolls back the whole copy; shared async adapter and doctor are read-only',
  async (f, root) => {
    const { openAdapter } = await import('../storage/adapter.js'),
      { copySqlite } = await import('../storage/copy.js'),
      { doctorDiagnostics } = await import('../diagnostics.js');
    const s = await import('../db.js');
    const at = new Date().toISOString(),
      phone = '12025550198',
      text = 'UNSTORED_CHAT_FIXTURE';
    process.env.PLATFORM_DB = 'sqlite';
    await s.initPlatformDb();
    s.run(
      "INSERT INTO accounts(id,email,email_norm,created_at) VALUES('a','a@example.invalid','a@example.invalid',?)",
      [at],
    );
    s.run("INSERT INTO tenants(slug,name,account_id,created_at,updated_at) VALUES('demo','Demo','a',?,?)", [
      at,
      at,
    ]);
    s.run("INSERT INTO r_cards VALUES('demo','leads',?,?,?,'','','',1,?)", [
      at.slice(0, 10),
      at,
      'id-' + 'a'.repeat(16),
      JSON.stringify({ content: text, phone }),
    ]);
    const file = s.currentFile();
    s.closePlatformDb();
    process.env.PLATFORM_DB = 'postgres';
    await f.migrate();
    const d = owner();
    try {
      // Mutate copies of our own synthetic image, never the source or a real volume.
      const SQL = await (await import('sql.js')).default();
      for (const [sql, reason] of [
        ["UPDATE tenants SET account_id='missing'", /foreign_key_mismatch:tenants/],
        [
          "INSERT INTO usage_events(tenant,event_uid,created_at,day,month,kind) VALUES('demo','repeat','2025-01-01T00:00:00Z','2025-01-01','2025-01','llm'),('demo','repeat','2025-01-01T00:00:00Z','2025-01-01','2025-01','llm')",
          /unique_key_mismatch:usage_events/,
        ],
        [
          "INSERT INTO usage_events(tenant,model,created_at,day,month,kind) VALUES('demo','12025550198','2025-01-01T00:00:00Z','2025-01-01','2025-01','chat')",
          /privacy_review_required:usage_events/,
        ],
      ]) {
        const bad = path.join(root, 'invalid-source.db'),
          image = new SQL.Database(fs.readFileSync(file));
        try {
          image.run(sql);
          fs.writeFileSync(bad, image.export(), { mode: 0o600 });
        } finally {
          image.close();
        }
        for (const dryRun of [true, false])
          await assert.rejects(copySqlite({ file: bad, db: d, dryRun }), reason);
        assert.equal((await d.query('SELECT 1 FROM platform.accounts')).rowCount, 0);
      }
      await assert.rejects(copySqlite({ file, db: d }), /privacy_review_required:r_cards/);
      assert.equal((await d.query('SELECT * FROM platform.accounts')).rowCount, 0);
    } finally {
      await d.close();
    }
    await s.initPlatformDb();
    const adapter = await openAdapter();
    try {
      assert.equal((await adapter.query('SELECT ?::integer AS n', [42])).rows[0].n, 42);
      await assert.rejects(
        adapter.transaction(async (tx) => {
          await tx.query("INSERT INTO b_config VALUES(1,'{}')");
          throw Error('abort');
        }),
        /abort/,
      );
      assert.equal((await adapter.query('SELECT * FROM b_config')).rowCount, 0);
      await assert.rejects(
        adapter.transaction((tx) => tx.query("INSERT INTO b_config VALUES(2,'{}')"), { readOnly: true }),
        /25006/,
      );
      await assert.rejects(
        adapter.transaction(async (tx) => {
          try {
            await tx.query('SELECT absent FROM b_config');
          } catch {}
        }),
        /transaction_aborted/,
      );
      const dbcols = (
        await f.root.query(
          "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='platform'",
        )
      ).rows;
      assert.ok(
        dbcols.every(
          (r) =>
            !['messages', 'contacts', 'whatsapp_sessions', 'facts'].includes(r.table_name) &&
            !['message_content', 'transcript', 'phone', 'chat_text', 'phone_number'].includes(r.column_name),
        ),
      );
      s.run(
        "INSERT INTO accounts(id,email,email_norm,created_at) VALUES('a','a@example.invalid','a@example.invalid',?)",
        [at],
      );
      s.run(
        "INSERT INTO tenants(slug,name,account_id,created_at,updated_at) VALUES('demo','Example','a',?,?)",
        [at, at],
      );
      const { recordAudit } = await import('../audit.js'),
        { record } = await import('../usage.js');
      recordAudit({ action: 'test', detail: { content: text, number: phone } });
      record({ tenant: 'demo', uid: phone, conversation: phone, agent: 'fake chat prose', model: phone });
      const raw = JSON.stringify([
        s.all('SELECT * FROM usage_events'),
        s.all('SELECT * FROM platform_audit'),
      ]);
      assert.ok(!raw.includes(phone) && !raw.includes(text) && !raw.includes('fake chat prose'));
      const creds = await import('../crypto.js');
      s.run(
        "INSERT INTO tenant_keys(id,slug,provider,slot,fingerprint,secret,created_at) VALUES('key','demo','groq',1,'1234',?,?)",
        [creds.encryptValue(text, { aad: 'demo:key:1' }), at],
      );
      s.run("UPDATE tenants SET key_source='platform'");
      const key = process.env.PLATFORM_KEY_SECRET;
      process.env.PLATFORM_KEY_SECRET = randomUUID();
      try {
        const result = await doctorDiagnostics();
        assert.ok(
          result.errors.includes('cannot_decrypt') && result.errors.includes('platform_keys_unavailable'),
        );
        assert.ok(!JSON.stringify(result).includes(text));
      } finally {
        process.env.PLATFORM_KEY_SECRET = key;
      }
      const doc = cli('doctor', []);
      assert.equal(doc.ok, true);
      assert.equal(doc.engine, 'postgres');
      assert.ok(doc.pool.max > 0);
      assert.ok(doc.security.checks.every((c) => c.name !== 'canary_delete'));
    } finally {
      await adapter.close();
    }
  },
);
