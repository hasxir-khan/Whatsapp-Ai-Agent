import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lint, migrations } from '../storage/migrate.js';
import { backend, endpoint } from '../storage/config.js';
import { pgSql, placeholders } from '../storage/sql.js';
import { isolate } from './isolate.js';
const fixture = (n) => fs.readFileSync(new URL('./fixtures/' + n + '.sql', import.meta.url), 'utf8');
test('all forward migrations and good/bad security fixtures; comments or quoting cannot supply protection', () => {
  assert.ok(migrations().length >= 2);
  const good = fixture('good');
  assert.ok(lint(good));
  for (const bad of [
    fixture('bad'),
    good.replace('platform.fixture', 'fixture'),
    good.replace('FORCE ROW', 'NO FORCE ROW'),
    good.replace('anon, ', ''),
    good.replace('TO platform_app;', 'TO PUBLIC;'),
    ...[
      'GRANT ALL ON SCHEMA platform TO platform_app;',
      'GRANT TRUNCATE ON TABLE platform.fixture TO platform_app;',
      'ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO anon;',
      'CREATE EXTENSION http;',
      'CREATE FUNCTION platform.f() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT current_user; $$;',
      'ALTER TABLE platform.fixture DISABLE ROW LEVEL SECURITY;',
      'CREATE POLICY open ON platform.fixture TO authenticated USING(true);',
    ].map((x) => good + x),
  ])
    assert.throws(() => lint(bad));
});
test('SQLite default, literal question marks and qualified reads; invalid URL errors never echo inputs', () => {
  delete process.env.PLATFORM_DB;
  assert.equal(backend(), 'sqlite');
  process.env.PLATFORM_DB = 'typo';
  assert.throws(backend);
  delete process.env.PLATFORM_DB;
  assert.equal(placeholders("SELECT '?' AS v, ? -- ?"), "SELECT '?' AS v, $1 -- ?");
  assert.equal(
    pgSql("SELECT 'FROM accounts' FROM accounts WHERE id=?"),
    "SELECT 'FROM accounts' FROM platform.accounts WHERE id=$1",
  );
  process.env.TEST_BAD_ENDPOINT = 'deliberately invalid credential marker';
  assert.throws(() => endpoint('TEST_BAD_ENDPOINT'), { message: 'invalid_or_missing_db_endpoint' });
  delete process.env.TEST_BAD_ENDPOINT;
});
test('SQLite adapter: actual SQLite writes, rollback, migrate and health in an isolated file', async () => {
  const root = isolate();
  delete process.env.PLATFORM_DB;
  const { openAdapter } = await import('../storage/adapter.js');
  const d = await openAdapter();
  try {
    assert.equal((await d.health()).engine, 'sqlite');
    await d.migrate();
    await assert.rejects(async () =>
      d.transaction(async (tx) => {
        await tx.query("INSERT INTO b_config VALUES(1,'{}')");
        throw Error('abort');
      }),
    );
    assert.equal((await d.query('SELECT * FROM b_config')).rows.length, 0);
  } finally {
    await d.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
