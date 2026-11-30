// An actual tenant worker HTTP listener behind the authenticated platform
// router. All accounts, credentials, DB rows and prices created in temp dirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import path from 'node:path';
import { isolate } from './helpers.js';
const tmp = isolate('advisor-dashboard');
Object.assign(process.env, {
  PLATFORM_ENABLED: '1',
  PLATFORM_SECRET: randomUUID(),
  PLATFORM_KEY_SECRET: randomUUID(),
  PLATFORM_DIR: path.join(tmp, 'platform'),
  TENANTS_DIR: path.join(tmp, 'tenants'),
  CONFIG_DIR: path.join(tmp, 'config'),
  PLATFORM_PUBLIC_URL: '',
});
const pdb = await import('../platform/db.js'),
  plans = await import('../platform/plans.js'),
  { issueSession } = await import('../platform/session.js'),
  accounts = await import('../platform/accounts.js'),
  { handlePlatformRoute } = await import('../platform/routes.js');
const { getTenantSecret } = await import('../platform/provisioning.js'),
  { applySettings } = await import('../platform/settings.js'),
  { wizardState, saveStep, previewProfile } = await import('../platform/wizard.js'),
  { readTenantProfile } = await import('../src/services/adminPanel.js');
const { config } = await import('../src/config/env.js'),
  { startServer } = await import('../src/server.js'),
  db = await import('../src/utils/db.js');
const stamp = () => new Date().toISOString();
function account() {
  const id = randomUUID(),
    e = id + '@example.com';
  pdb.run('INSERT INTO accounts(id,email,email_norm,email_verified,created_at) VALUES(?,?,?,1,?)', [
    id,
    e,
    e,
    stamp(),
  ]);
  accounts.recordConsent(id);
  const s = issueSession(id);
  return { id, cookie: s.cookies.map((c) => c.split(';')[0]).join('; '), csrf: s.csrf };
}
async function api(user, url, body, csrf = true) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = body ? 'POST' : 'GET';
  req.headers = {
    host: 'unit.invalid',
    cookie: user.cookie,
    ...(csrf ? { 'x-platform-csrf': user.csrf } : {}),
  };
  req.socket = { remoteAddress: '203.0.113.55' };
  const res = {
    writeHead(status) {
      this.status = status;
      this.headersSent = true;
    },
    end(s) {
      this.raw = String(s);
    },
  };
  await handlePlatformRoute(req, res, new URL(url, 'http://unit.invalid'));
  return { status: res.status, body: JSON.parse(res.raw) };
}
test('worker and platform: owner/CSRF/entitlement gates, private catalog cost editor, real ask → draft, no charge or send', async (t) => {
  await pdb.initPlatformDb();
  plans.seedPlans();
  t.after(() => pdb.closePlatformDb());
  await db.initDB();
  const owner = account(),
    staff = account(),
    other = account();
  const create = await api(owner, '/api/platform/tenants', {
    name: 'Fixture shop',
    template: 'shop',
    number: '923000000001',
    city: 'Islamabad',
  });
  assert.equal(create.status, 201);
  const slug = create.body.slug,
    url = '/api/platform/tenants/' + slug + '/advisor';
  pdb.run('INSERT INTO memberships VALUES (?,?,?,?)', [staff.id, slug, 'staff', stamp()]);
  assert.equal((await api(staff, url, { op: 'ask', command: '.diagnose' })).status, 403);
  assert.equal((await api(other, url, { op: 'ask', command: '.diagnose' })).status, 404);
  assert.equal((await api(owner, url, { op: 'ask', command: '.diagnose' }, false)).status, 403);
  assert.equal(applySettings({ slug, accountId: owner.id, patch: { 'features.advisor': true } }).status, 403);
  assert.ok(plans.applyEntitlements(slug, 'growth').ok);
  assert.notEqual(readTenantProfile(slug).features.advisor, true);
  assert.ok(
    applySettings({
      slug,
      accountId: owner.id,
      patch: { 'features.advisor': true, 'advisor.minRecords': 1, 'advisor.dailyCalls': 0 },
    }).ok,
  );
  const save = (cost) =>
    saveStep(slug, owner.id, {
      step: 3,
      patch: { catalog: [{ name: 'Bag', price: '12.15', cost, currency: 'USD' }] },
    });
  assert.equal(save('0.001').ok, false);
  assert.equal(save('3.05').ok, true);
  assert.equal(wizardState(slug, owner.id).draft.catalog[0].cost, '3.05');
  assert.ok(!Object.hasOwn(wizardState(slug, staff.id).draft.catalog[0], 'cost'));
  const preview = previewProfile(slug, {
    catalog: [{ name: 'Preview', price: 20, currency: 'KWD', cost: '2.003' }],
  });
  assert.ok(preview.ok);
  assert.equal(preview.profile.catalog.items[0].cost, '2.003');
  assert.equal(readTenantProfile(slug).catalog.items[0].cost, '3.05'); // preview never writes
  const staffView = await api(staff, '/api/platform/tenants/' + slug);
  assert.equal(staffView.status, 200);
  assert.ok(!staffView.body.advisor);
  assert.ok(!JSON.stringify(staffView.body).includes('3.05'));
  config.owner.profile = readTenantProfile(slug);
  config.tenant.slug = slug;
  Object.assign(config.server, {
    enabled: true,
    port: 0,
    host: '127.0.0.1',
    token: getTenantSecret(slug, 'DASHBOARD_TOKEN'),
  });
  const server = startServer();
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  pdb.run('UPDATE tenants SET port=? WHERE slug=?', [port, slug]);
  const { windows } = await import('../src/advisor/metrics.js');
  db.run("INSERT INTO messages(number,role,created_at) VALUES('fixture','user',?)", [
    windows(new Date()).from,
  ]);
  const p = await api(owner, url, { op: 'ask', command: '.pricing Bag' });
  assert.equal(p.status, 200);
  assert.match(p.body.text, /USD 3.05/);
  const { id, n } = p.body.actions[0];
  const draft = await api(owner, url, { op: 'prepare', id, n });
  assert.equal(draft.status, 200);
  assert.match(draft.body.text, /nothing sent or changed/i);
  assert.equal(db.get('SELECT COUNT(*) n FROM orders').n, 0);
  assert.equal(db.get('SELECT COUNT(*) n FROM growth_sends').n, 0);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/advisor`, { method: 'POST' })).status, 401);
  const wrongWorker = await fetch(`http://127.0.0.1:${port}/api/advisor`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.server.token}`,
      'content-type': 'application/json',
      'x-advisor-tenant': 'different-shop',
    },
    body: '{}',
  });
  assert.equal(wrongWorker.status, 404);
  assert.ok(plans.applyEntitlements(slug, 'free').ok);
  assert.equal((await api(owner, url, { op: 'ask', command: '.diagnose' })).status, 403);
});
