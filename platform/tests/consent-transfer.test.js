import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { backup, restoreScratch } from '../storage/backup.js';
import { isolate } from './isolate.js';
import { disposable } from './cluster.js';
import { createPostgres, OWNER } from '../storage/postgres.js';
import { copySqlite } from '../storage/copy.js';
import { migrations, statements } from '../storage/migrate.js';
const live = { skip: !process.env.PLATFORM_TEST_ADMIN_URL && 'Requires disposable local PostgreSQL' };

test(
  'v2 to v3 removes legacy raw IPs, adds private invoker-access tables without inventing old signatures',
  live,
  async () => {
    const root = isolate(),
      f = await disposable(),
      d = createPostgres({ role: OWNER, key: 'PLATFORM_MIGRATION_URL' });
    try {
      await d.transaction(async (tx) => {
        for (const m of migrations().slice(0, 2)) {
          for (const sql of statements(m.sql)) await tx.query(sql);
          await tx.query('INSERT INTO platform.schema_migrations(version,checksum) VALUES($1,$2)', [
            m.version,
            m.checksum,
          ]);
        }
      });
      const old = '192.0.2.1';
      await d.query(
        "INSERT INTO platform.accounts(id,email,email_norm,created_at) VALUES('old','old@example.invalid','old@example.invalid',now())",
      );
      await d.query(
        "INSERT INTO platform.consents(id,account_id,kind,version,accepted_at,ip) VALUES('old','old','terms','previous',now(),$1)",
        [old],
      );
      await d.query(
        "INSERT INTO platform.sessions(id,account_id,created_at,expires_at,ip) VALUES('s','old',now(),now(),$1)",
        [old],
      );
      await d.query("INSERT INTO platform.platform_audit(created_at,action,ip) VALUES(now(),'fixture',$1)", [
        old,
      ]);
      assert.equal((await f.migrate()).applied, 1);
      for (const t of ['consents', 'sessions', 'platform_audit'])
        assert.equal((await d.query('SELECT ip FROM platform.' + t)).rows[0].ip, null);
      assert.equal((await d.query('SELECT * FROM platform.legal_acceptances')).rowCount, 0);
    } finally {
      await d.close();
      await f.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'non-empty legal release, configuration, account and DPA evidence survive canonical copy, encrypted dump and scratch restore, source unchanged',
  live,
  async () => {
    const root = isolate(),
      f = await disposable();
    process.env.PLATFORM_DB = 'sqlite';
    const db = await import('../db.js');
    let d;
    try {
      await db.initPlatformDb();
      const store = await import('../legal/store.js'),
        accounts = await import('../accounts.js'),
        { beginProvisioning } = await import('../provisioning.js');
      const now = Date.now(),
        at = new Date(now).toISOString();
      store.editFacts({ COMPANY_NAME: 'Example fixture' }, store.checksum(store.publicFacts()));
      const release = { material: true, changelog: 'Fixture transfer test', effective_on: at.slice(0, 10) };
      store.publish({ ...release, digest: store.proposal(release).digest });
      db.run(
        "INSERT INTO accounts(id,email,email_norm,created_at) VALUES('a','fixture@example.invalid','fixture@example.invalid',?)",
        [at],
      );
      accounts.recordConsent('a', { now, displayed: { terms: 'v1', privacy: 'v1' } });
      assert.ok(
        beginProvisioning({
          accountId: 'a',
          name: 'Fixture',
          slug: 'sample',
          number: '447700900123',
          dpaAcceptance: { accepted: true, version: 'v1' },
        }).ok,
      );
      const doc = store.checksum(store.byVersion('v1').documents),
        receipts = db.all('SELECT * FROM legal_acceptances ORDER BY kind');
      const file = db.currentFile();
      db.closePlatformDb();
      const original = fs.readFileSync(file);
      process.env.PLATFORM_DB = 'postgres';
      await f.migrate();
      d = createPostgres({ key: 'PLATFORM_MIGRATION_URL', role: OWNER });
      const dry = await copySqlite({ db: d, file, dryRun: true }),
        copy = await copySqlite({ db: d, file });
      assert.deepEqual(dry.tables, copy.tables);
      for (const [k, n] of [
        ['legal_config', 1],
        ['legal_releases', 1],
        ['legal_acceptances', 3],
      ])
        assert.equal(copy.tables[k].count, n);
      assert.equal((await copySqlite({ db: d, file })).mode, 'already-identical');
      assert.deepEqual(original, fs.readFileSync(file));
      await db.initPlatformDb();
      assert.equal(store.checksum(store.byVersion('v1').documents), doc);
      assert.deepEqual(db.all('SELECT * FROM legal_acceptances ORDER BY kind'), receipts);
      assert.ok(accounts.consentStatus(accounts.getAccount('a')).ok);
      // Do not settle for an empty-table manifest. Open the restored database as
      // its restricted login and compare the actual facts, immutable snapshot,
      // and all three signed, scoped acceptances against the populated source.
      const scratch = 'platform_restore_' + randomBytes(8).toString('hex');
      await f.root.query(`CREATE DATABASE ${scratch} OWNER platform_migrator`);
      let check;
      try {
        await f.root.query(`REVOKE TEMPORARY, CREATE ON DATABASE ${scratch} FROM PUBLIC`);
        for (const [from, to] of [
          ['PLATFORM_MIGRATION_URL', 'PLATFORM_RESTORE_URL'],
          ['PLATFORM_DATABASE_URL', 'PLATFORM_RESTORE_APP_URL'],
        ]) {
          const url = new URL(f.env[from]);
          url.pathname = scratch;
          process.env[to] = url.href;
        }
        process.env.PLATFORM_BACKUP_KEY = randomBytes(32).toString('hex');
        const file = path.join(root, 'legal.dump.gcm');
        const out = await backup({ output: file, encrypted: true });
        assert.equal(out.encrypted, true);
        assert.equal(out.tables, 48);
        assert.ok(!fs.readFileSync(file).includes(Buffer.from(receipts[0].fingerprint)));
        assert.equal((await restoreScratch({ input: file })).tables, 48);
        check = createPostgres({ key: 'PLATFORM_RESTORE_APP_URL' });
        for (const table of ['legal_config', 'legal_releases', 'legal_acceptances']) {
          const sql = 'SELECT * FROM platform.' + table + ' ORDER BY 1';
          const liveRows = (await d.query(sql)).rows,
            restored = (await check.query(sql)).rows;
          assert.ok(liveRows.length > 0 && JSON.stringify(liveRows) === JSON.stringify(restored), table);
        }
      } finally {
        await check?.close();
        for (const k of ['PLATFORM_BACKUP_KEY', 'PLATFORM_RESTORE_URL', 'PLATFORM_RESTORE_APP_URL'])
          delete process.env[k];
        await f.root.query(`DROP DATABASE ${scratch} WITH (FORCE)`);
      }
    } finally {
      db.closePlatformDb();
      await d?.close();
      await f.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
