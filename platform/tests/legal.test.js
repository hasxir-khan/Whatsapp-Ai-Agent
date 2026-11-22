// The same HTTP/domain contract runs on SQLite and the disposable PG cluster.
// No remote provider, tag, mailbox, tenant volume or payment account is used.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { isolate } from './isolate.js';
const root = isolate();
if (process.env.PLATFORM_DB === 'postgres') {
  const u = new URL(process.env.PLATFORM_DATABASE_URL);
  assert.ok(
    ['localhost', '127.0.0.1'].includes(u.hostname) && /^\/fixture_[a-f0-9]{20}$/.test(u.pathname),
    'isolated cluster required',
  );
} else process.env.PLATFORM_DB = 'sqlite';
Object.assign(process.env, {
  PLATFORM_DASHBOARD: '0',
  PLATFORM_BILLING: '0',
  PLATFORM_ANALYTICS: '0',
  PLATFORM_TERMS_VERSION: 'v1',
  PLATFORM_PRIVACY_VERSION: 'v1', // deliberately collide with the first publication
  PLATFORM_PUBLIC_URL: 'https://app.example.test',
  PLATFORM_OPERATOR_EMAIL: 'operator@example.invalid',
  PLATFORM_OPERATOR_TOKEN: randomUUID(),
  VOICE_REPLY_MODE: 'off',
  PLATFORM_DEV_SHOW_CODES: '1',
});
for (const k of Object.keys(process.env)) if (k.startsWith('PLATFORM_LEGAL_')) delete process.env[k];
delete process.env.PLATFORM_OPERATOR_TOTP_SECRET;
const db = await import('../db.js'),
  store = await import('../legal/store.js'),
  accounts = await import('../accounts.js');
const { titles, factKeys } = await import('../legal/templates.js'),
  { inventory } = await import('../legal/cookies.js');
const { createPlatformServer, shutdownPlatform } = await import('../index.js'),
  { issueSession } = await import('../session.js'),
  { PLATFORM_HEADERS } = await import('../http.js');
await db.initPlatformDb();
const server = createPlatformServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(async () => {
  await new Promise((r) => server.close(r));
  shutdownPlatform();
  db.closePlatformDb();
  fs.rmSync(root, { recursive: true, force: true });
});
const app = 'app.example.test',
  market = 'info.example.test',
  today = new Date().toISOString().slice(0, 10);
const req = (
  path,
  { host = app, headers = {}, data, method = data === undefined ? 'GET' : 'POST', cookie = '' } = {},
) =>
  new Promise((resolve, reject) => {
    const r = http.request(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        path,
        method,
        headers: {
          host,
          cookie,
          'user-agent': 'Legal-Fixture-Agent',
          ...(data === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (x) => (text += x));
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    r.on('error', reject);
    r.end(data === undefined ? undefined : JSON.stringify(data));
  });
const makeAccount = (prefix) => {
  const id = randomUUID(),
    email = prefix + '@example.invalid';
  db.run('INSERT INTO accounts(id,email,email_norm,email_verified,created_at) VALUES(?,?,?,1,?)', [
    id,
    email,
    email,
    new Date().toISOString(),
  ]);
  return { id, ...auth(id) };
};
const auth = (id) => {
  const s = issueSession(id);
  return { cookie: s.cookies.map((c) => c.split(';')[0]).join('; '), headers: { 'x-platform-csrf': s.csrf } };
};
const input = (changelog, material = true) => ({ effective_on: today, changelog, material });
const publish = (data) => store.publish({ ...data, digest: store.proposal(data).digest });
const setFacts = (patch) => store.editFacts(patch, store.checksum(store.publicFacts()));
const facts = Object.fromEntries(
  factKeys.map((k) => [
    k,
    k === 'CONTACT_EMAIL' || k === 'PRIVACY_CONTACT' ? 'contact@example.invalid' : 'Example fixture ' + k,
  ]),
);
const accepted = (v) => ({ terms: true, privacy: true, versions: { terms: v, privacy: v } });
let owner, staff, outsider, slug, permanent, opsCookie;

test('seven public static templates, real placeholders, English fallback, default CSP, links and cache revalidation', async () => {
  for (const k of Object.keys(titles)) {
    const r = await req('/platform/legal/' + k);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes(titles[k]));
    assert.doesNotMatch(r.text, /<script|Set-Cookie|googletagmanager|cookie-panel/i);
    assert.equal(r.headers['content-security-policy'], PLATFORM_HEADERS['Content-Security-Policy']);
    assert.equal(r.headers['set-cookie'], undefined);
    const cached = await req('/platform/legal/' + k, { headers: { 'if-none-match': r.headers.etag } });
    assert.equal(cached.status, 304);
    assert.equal(cached.text, '');
  }
  assert.match((await req('/platform/legal/ur/privacy')).text, /no reviewed Urdu translation/);
  assert.equal((await req('/platform/legal/terms/v999')).status, 404);
  const signup = await req('/platform/signup');
  assert.doesNotMatch(signup.text, /<input[^>]*\bchecked/);
  assert.match(signup.text, /id="terms" required data-version="template:v1"/);
  for (const page of [signup, await req('/platform/login')])
    for (const k of Object.keys(titles)) assert.ok(page.text.includes('href="/platform/legal/' + k + '"'));
  const { doctorDiagnostics } = await import('../diagnostics.js');
  const warnings = (await doctorDiagnostics()).legal.warnings;
  for (const m of [
    '[[COMPANY_NAME]]',
    '[[ADDRESS]]',
    '[[PRIVACY_CONTACT]]',
    '[[EFFECTIVE_DATE]]',
    'missing_privacy_contact',
  ])
    assert.ok(warnings.includes(m));
  if (db.dialect() === 'sqlite') {
    db.flush();
    const file = db.currentFile(),
      before = fs.readFileSync(file),
      stamp = fs.statSync(file).mtimeMs;
    const cli = spawnSync(process.execPath, ['scripts/doctor.js', 'platform'], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(cli.status, 0);
    assert.match(cli.stdout, /Legal publication: \[\[PRIVACY_CONTACT\]\]/);
    assert.ok(!cli.stdout.includes(process.env.PLATFORM_SECRET));
    assert.ok(before.equals(fs.readFileSync(file)));
    assert.equal(fs.statSync(file).mtimeMs, stamp);
  }
  process.env.NODE_ENV = 'production';
  try {
    assert.equal((await req('/platform/legal/privacy')).status, 503);
    assert.equal(
      (
        await req('/api/platform/signup', {
          data: { email: 'nobody@example.invalid', terms: true, privacy: true },
        })
      ).status,
      503,
    );
    assert.throws(() => publish(input('First publication')), /unresolved_placeholders/);
  } finally {
    process.env.NODE_ENV = 'test';
  }
});

test('operator cookie AND authenticator required, session-bound CSRF, optimistic preview, immutable release, production gate', async () => {
  owner = makeAccount('owner');
  staff = makeAccount('staff');
  outsider = makeAccount('outsider');
  const login = (code) =>
    req('/api/platform/operator/login', {
      headers: { 'x-operator-login': '1' },
      data: { credential: process.env.PLATFORM_OPERATOR_TOKEN, code },
    });
  process.env.PLATFORM_DASHBOARD = '1';
  assert.equal((await req('/platform/operator/legal', owner)).status, 401);
  const plain = await login();
  assert.equal(plain.status, 200);
  assert.equal(
    (await req('/platform/operator/legal', { cookie: plain.headers['set-cookie'][0].split(';')[0] })).status,
    403,
  );
  // Public RFC 6238 vector, current counter, never a real seed or login.
  process.env.PLATFORM_OPERATOR_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac('sha1', '12345678901234567890').update(counter).digest();
  const code = String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
  const ok = await login(code);
  assert.equal(ok.status, 200);
  const cookie = ok.headers['set-cookie'][0].split(';')[0];
  opsCookie = cookie;
  const panel = await req('/platform/operator/legal', { cookie });
  assert.equal(panel.status, 200);
  const csrf = panel.text.match(/data-csrf="([\w-]+)"/)[1];
  const api = (cmd, data, token = csrf) =>
    req('/api/platform/operator/legal/' + cmd, { data, cookie, headers: { 'x-operator-csrf': token } });
  const args = input('Initial fixture & review');
  assert.equal((await api('preview', args, 'wrong')).status, 403);
  assert.equal((await api('preview', { ...args, changelog: '' })).status, 400);
  assert.equal((await api('preview', { ...args, effective_on: '2024-02-31' })).status, 400);
  const old = (await api('preview', args)).json;
  assert.equal(old.diff.length, 7);
  assert.ok(old.unresolved.includes('[[JURISDICTION]]'));
  const base = store.checksum(store.publicFacts());
  assert.equal(
    (await api('facts', { facts: { COMPANY_NAME: '<script>alert(1)</script>' }, base })).status,
    400,
  );
  assert.equal(
    (await api('facts', { facts: { ...facts, COMPANY_NAME: 'Fixture & Partners' }, base })).status,
    200,
  );
  assert.equal((await api('publish', { ...args, digest: old.digest })).status, 409);
  const preview = (await api('preview', args)).json;
  assert.deepEqual(preview.unresolved, []);
  process.env.NODE_ENV = 'production';
  try {
    assert.equal((await api('publish', { ...args, digest: preview.digest })).status, 201);
  } finally {
    process.env.NODE_ENV = 'test';
    process.env.PLATFORM_DASHBOARD = '0';
  }
  permanent = await req('/platform/legal/terms/v1');
  assert.equal(permanent.status, 200);
  assert.match(permanent.text, /Fixture &amp; Partners/);
  assert.match(permanent.text, /Initial fixture &amp; review/);
  assert.throws(() => db.run("UPDATE legal_releases SET changelog='rewrite' WHERE revision=1"));
  assert.throws(() => db.run('DELETE FROM legal_releases WHERE revision=1'));
  if (db.dialect() === 'sqlite')
    assert.throws(
      () => db.run('INSERT OR REPLACE INTO legal_releases SELECT * FROM legal_releases WHERE revision=1'),
      /immutable/,
    );
  setFacts({ ADDRESS: '[[still pending]]' });
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => publish(input('Review address')), /unresolved_placeholders/);
  } finally {
    process.env.NODE_ENV = 'test';
    setFacts({ ADDRESS: facts.ADDRESS });
  }
  const future = { ...args, effective_on: '2099-01-01' };
  assert.equal(store.proposal(future).release.effective_on, '2099-01-01');
});

test('explicit version-pinned signup and tenant DPA; CSRF, subject substitution, historical receipts, staff and next-login review', async () => {
  const signup = '/api/platform/signup',
    route = '/api/platform/account/accept';
  const publishedForm = (await req('/platform/signup')).text;
  for (const kind of ['terms', 'privacy'])
    assert.ok(publishedForm.includes('href="/platform/legal/' + kind + '/v1"'));
  for (const data of [
    { terms: true },
    accepted('template:v1'),
    { ...accepted('v0') },
    { ...accepted('v1'), privacy: false },
  ])
    assert.equal((await req(signup, { data: { email: 'new@example.invalid', ...data } })).status, 400);
  assert.equal(
    (
      await req(signup, {
        headers: { origin: 'https://other.example.test' },
        data: { email: 'new@example.invalid', ...accepted('v1') },
      })
    ).status,
    403,
  );
  const fresh = await req(signup, { data: { email: 'new@example.invalid', ...accepted('v1') } });
  assert.equal(fresh.status, 200);
  const password = randomUUID(),
    email = 'new@example.invalid';
  assert.equal(
    (await req(signup + '/verify', { data: { email, password, code: fresh.json.devCode } })).status,
    200,
  );
  assert.equal(
    (await req(route, { ...owner, headers: { origin: 'https://' + app }, data: accepted('v1') })).status,
    403,
  );
  assert.equal(
    (await req(route, { ...owner, data: { ...accepted('v1'), accountId: outsider.id } })).status,
    400,
  );
  for (const a of [owner, staff, outsider])
    assert.equal((await req(route, { ...a, data: accepted('v1') })).status, 200);
  const fingerprints = db.all("SELECT DISTINCT fingerprint FROM legal_acceptances WHERE kind='terms'");
  assert.equal(fingerprints.length, 4);
  assert.ok(fingerprints.every((r) => /^[a-f\d]{64}$/.test(r.fingerprint)));
  const tenant = { name: 'Example Fixture', number: '447700900121', template: 'restaurant' };
  const create = (patch, session = owner) =>
    req('/api/platform/tenants', { ...session, data: { ...tenant, ...patch } });
  assert.equal((await create({})).status, 409);
  assert.equal((await create({ dpa: false, dpaVersion: 'v1' })).status, 409);
  assert.equal((await create({ dpa: true, dpaVersion: 'v0' })).status, 409);
  assert.equal(
    (await create({ dpa: true, dpaVersion: 'v1' }, { ...owner, headers: { origin: 'https://' + app } }))
      .status,
    403,
  );
  const made = await create({ dpa: true, dpaVersion: 'v1' });
  assert.equal(made.status, 201);
  slug = made.json.slug;
  const scoped = '/api/platform/tenants/' + slug + '/legal/dpa';
  db.run("INSERT INTO memberships(account_id,slug,role,created_at) VALUES(?,?,'staff',?)", [
    staff.id,
    slug,
    new Date().toISOString(),
  ]);
  // Assert on genuinely authenticated 200 HTML, not just a login redirect/404.
  Object.assign(process.env, {
    PLATFORM_ANALYTICS: '1',
    PLATFORM_MARKETING_ORIGIN: 'https://' + market,
    PLATFORM_GA_MEASUREMENT_ID: 'G-FIXTURE1',
    PLATFORM_BILLING: '1',
    PLATFORM_DASHBOARD: '1',
  });
  try {
    for (const [path, session] of [
      ['/platform/app', owner],
      ['/platform/reports/' + slug + '/overview', staff],
      ['/platform/billing/' + slug, owner],
      ['/platform/operator', { cookie: opsCookie }],
      ['/platform/operator/billing', { cookie: opsCookie }],
      ['/platform/operator/legal', { cookie: opsCookie }],
    ]) {
      const r = await req(path, session);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers['content-security-policy'], PLATFORM_HEADERS['Content-Security-Policy']);
      assert.doesNotMatch(
        r.text,
        /marketing-state|marketing-mode|google-analytics\.com|googletagmanager\.com|cookie-panel/,
      );
      for (const k of Object.keys(titles)) assert.ok(r.text.includes('href="/platform/legal/' + k + '"'));
    }
  } finally {
    Object.assign(process.env, { PLATFORM_ANALYTICS: '0', PLATFORM_BILLING: '0', PLATFORM_DASHBOARD: '0' });
    (await import('../billing/jobs.js')).stopBilling();
  }
  publish(input('Copy-only review', false));
  assert.equal((await req('/api/platform/me', owner)).status, 200);
  publish(input('Material change: new terms'));
  assert.equal((await req('/api/platform/me', owner)).status, 409);
  const relogin = await req('/api/platform/login', { data: { email, password } });
  assert.equal(relogin.status, 200);
  assert.match(
    (
      await req('/platform/app', {
        cookie: relogin.headers['set-cookie'].map((c) => c.split(';')[0]).join('; '),
      })
    ).text,
    /Review and accept/,
  );
  assert.match((await req('/platform/app', owner)).text, /data-tenant=/);
  assert.match((await req('/platform/app', staff)).text, /Your owner accepts/);
  assert.equal((await req('/api/platform/me', staff)).status, 200);
  Object.assign(process.env, { PLATFORM_DASHBOARD: '1', PLATFORM_BILLING: '1' });
  try {
    for (const path of ['/platform/reports/' + slug + '/overview', '/platform/billing/' + slug]) {
      const r = await req(path, staff);
      assert.equal(r.status, 200);
      assert.match(r.text, /legal documents<\/a> are available for review/);
      assert.doesNotMatch(r.text, /id="accept-dpa"/);
    }
  } finally {
    Object.assign(process.env, { PLATFORM_DASHBOARD: '0', PLATFORM_BILLING: '0' });
    (await import('../billing/jobs.js')).stopBilling();
  }
  assert.equal((await req(route, { ...owner, data: accepted('v2') })).status, 409);
  assert.equal((await req(route, { ...owner, data: accepted('v3') })).status, 200);
  const dpa = { accepted: true, version: 'v3' };
  for (const [session, status] of [
    [staff, 403],
    [outsider, 404],
    [{ ...owner, headers: { origin: 'https://' + app } }, 403],
  ])
    assert.equal((await req(scoped, { ...session, data: dpa })).status, status);
  assert.equal((await req(scoped, { ...owner, data: { ...dpa, slug: 'another-slug' } })).status, 400);
  assert.equal((await req(scoped, { ...owner, data: { ...dpa, version: 'v2' } })).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await req(scoped, { ...owner, data: dpa })).status, 200);
  assert.equal((await req('/api/platform/me', owner)).status, 200);
  const receipts = (await req('/api/platform/account/export', { ...owner, data: {} })).json.export
    .legal_acceptances;
  assert.equal(receipts.length, 6);
  assert.deepEqual(
    receipts.filter((r) => r.kind === 'dpa').map((r) => r.version),
    ['v1', 'v3'],
  );
  for (const table of ['consents', 'sessions', 'platform_audit'])
    assert.equal(db.get(`SELECT count(*) n FROM ${table} WHERE ip IS NOT NULL`).n, 0);
  assert.ok(!JSON.stringify(receipts).includes('Legal-Fixture-Agent'));
  assert.equal((await req('/platform/legal/terms/v1')).headers.etag, permanent.headers.etag);
});

test('claims come from live settings, not payment instructions; publication drift, cancellation, erasure and scheduled effect', async () => {
  const cat = await import('../billing/catalog.js');
  const { config } = await import('../../src/config/env.js');
  process.env.PLATFORM_BILLING = '1';
  cat.initCatalog();
  cat.publishPlan({ ...cat.latest('free'), trialDays: 11 });
  cat.configure({
    graceDays: 4,
    retentionDays: 21,
    deleteWaitDays: 5,
    proofDays: 12,
    methods: [{ method: 'Fixture Wallet', alias: 'Do not publish this alias' }],
  });
  process.env.DB_BACKUP_RETENTION_DAYS = '8';
  process.env.PRIVACY_RETENTION_DAYS = '10';
  process.env.PLATFORM_MAILER = 'http';
  config.tts.mode = 'match_voice';
  config.tts.providers = ['edge'];
  const d = store.draft(),
    copy = JSON.stringify(d.documents.en);
  for (const term of [
    'trial lasts 11 days',
    '4 days of grace',
    '21 days from effective cancellation',
    '5 more days',
    'current setting 12 days',
    'retention is 8 days',
    'without a plan limit is 10 days',
    'Fixture Wallet',
    'Microsoft Edge speech',
    'Example fixture EMAIL_PROVIDER',
  ])
    assert.ok(copy.includes(term), term);
  assert.ok(!copy.includes('Do not publish this alias'));
  assert.equal(copy.includes('Example fixture DATABASE_PROVIDER'), db.dialect() === 'postgres');
  assert.ok(!copy.includes('Groq speech'));
  for (const p of (await import('../models.js')).PROVIDERS) assert.ok(copy.includes(p.label));
  assert.deepEqual(d.claims.cookies, inventory());
  for (const c of inventory()) assert.ok(copy.includes(c.name));
  const warnings = store.legalDoctor().warnings;
  assert.ok(warnings.includes('document_settings_drift'));
  assert.ok(warnings.includes('subprocessors_out_of_date'));
  process.env.PLATFORM_BILLING = '0';
  process.env.PLATFORM_MAILER = 'file';
  const { setKeyHooks } = await import('../keys.js');
  setKeyHooks({ stopTenant: async () => ({ ok: true }) });
  assert.equal(
    (await req('/api/platform/account/delete', { ...owner, data: { confirm: 'DELETE' } })).status,
    200,
  );
  for (const t of ['legal_acceptances', 'consents'])
    assert.equal(db.get(`SELECT count(*) n FROM ${t} WHERE account_id=?`, [owner.id]).n, 0);
  assert.equal(db.get('SELECT count(*) n FROM platform_audit WHERE account_id=?', [owner.id]).n, 0);
  assert.ok(
    db.get(
      "SELECT count(*) n FROM platform_audit WHERE action='dpa_accepted' AND account_id IS NULL AND tenant IS NULL AND detail IS NULL",
    ).n > 0,
  );
  assert.equal((await req('/platform/legal/terms/v1')).text, permanent.text);
  const next = { ...input('Future revision'), effective_on: '2099-01-01' };
  publish(next);
  assert.equal(store.active().version, 'v3');
  assert.equal(store.active(Date.parse('2099-01-01')).version, 'v4');
});

test('marketing host is exclusive; invalid origins/IDs fail closed, GPC, expired/tampered cookies, CSP and no private tag', async () => {
  process.env.PLATFORM_ANALYTICS = '1';
  process.env.PLATFORM_MARKETING_ORIGIN = 'https://' + app;
  process.env.PLATFORM_GA_MEASUREMENT_ID = 'bad';
  const { marketingConfig } = await import('../legal/marketing-config.js');
  assert.equal(marketingConfig().enabled, false);
  assert.ok(store.legalDoctor().warnings.includes('separate_https_marketing_origin_required'));
  process.env.PLATFORM_MARKETING_ORIGIN = 'https://' + market;
  assert.ok(store.legalDoctor().warnings.includes('valid_measurement_id_required'));
  process.env.PLATFORM_GA_MEASUREMENT_ID = 'G-FIXTURE1';
  process.env.PLATFORM_CONSENT_REGIONS = 'PK,AE';
  assert.ok(marketingConfig().enabled);
  const prefix = '/platform/marketing',
    first = await req(prefix, { host: market });
  assert.equal(first.status, 200);
  assert.equal(first.headers['set-cookie'], undefined);
  assert.doesNotMatch(first.text, /googletagmanager\.com|google-analytics\.com/);
  assert.match(first.text, /aria-labelledby="cookie-title"/);
  const choice = (data, other = {}) =>
    req(prefix + '/choice', {
      host: market,
      data,
      headers: { origin: 'https://' + market, 'x-cookie-choice': '1', ...other },
    });
  assert.equal((await choice({ analytics: true }, { origin: 'https://' + app })).status, 403);
  assert.equal((await choice({ analytics: true }, { 'sec-gpc': '1' })).json.analytics, false);
  const grant = await choice({ analytics: true });
  const cookie = grant.headers['set-cookie'][0].split(';')[0];
  const frame = prefix + '/measurement';
  for (const c of ['', cookie + 'x', cookie.replace(/\d{13}/, '1000000000000')])
    assert.equal((await req(frame, { host: market, cookie: c })).status, 404);
  assert.equal((await req(frame, { host: market, cookie, headers: { 'sec-gpc': '1' } })).status, 404);
  const active = await req(frame, { host: market, cookie });
  assert.equal(active.status, 200);
  assert.match(
    active.headers['content-security-policy'],
    /script-src 'self' https:\/\/www\.googletagmanager\.com;/,
  );
  assert.doesNotMatch(active.headers['content-security-policy'], /\*/);
  const reject = await choice({ analytics: false });
  assert.equal(reject.json.analytics, false);
  assert.ok(
    reject.headers['set-cookie'].filter((c) => c.startsWith('_ga')).every((c) => c.includes('Max-Age=0')),
  );
  const effective = await req('/platform/legal/cookies');
  assert.equal(effective.headers['content-security-policy'], PLATFORM_HEADERS['Content-Security-Policy']);
  const fresh = store.draft();
  for (const c of inventory(true, marketingConfig().id))
    assert.ok(JSON.stringify(fresh.documents.en.cookies).includes(c.name));
  for (const path of [
    '/platform/login',
    '/platform/app',
    '/platform/billing/' + slug,
    '/platform/operator',
    '/api/platform/me',
    '/admin',
    '/health',
  ])
    assert.equal((await req(path, { host: market, cookie })).status, 404);
  for (const path of [prefix, frame, prefix + '/mode.js', prefix + '/consent.js', prefix + '/measurement.js'])
    assert.equal((await req(path, { cookie })).status, 404);
  for (const path of [
    '/platform/login',
    '/platform/app',
    '/platform/operator/legal',
    '/platform/billing/' + slug,
    '/platform/reports/' + slug + '/overview',
  ]) {
    const r = await req(path, staff);
    assert.equal(r.headers['content-security-policy'], PLATFORM_HEADERS['Content-Security-Policy']);
    assert.doesNotMatch(r.text, /marketing-state|googletagmanager\.com|google-analytics\.com|cookie-panel/);
  }
  process.env.PLATFORM_ANALYTICS = '0';
  assert.doesNotMatch((await req(prefix, { host: market })).text, /<script|cookie-panel/);
  assert.equal((await req(frame, { host: market, cookie })).status, 404);
});
