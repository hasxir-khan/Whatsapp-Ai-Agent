// Phone-sized, same-origin browser replay. Real hosted editor, worker HTTP
// handler and SQLite fixture. No model provider, messaging transport or billing.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { serve, db, slug, owner, staff, tenant } from '../fixtures/dashboard.js';
import { config } from '../../src/config/env.js';
import { readTenantProfile, writeTenantProfile } from '../../src/services/adminPanel.js';
import { windows } from '../../src/advisor/metrics.js';
import { startServer } from '../../src/server.js';
import { sessionCookieHeader } from '../../src/services/webAuth.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const items = [
  { id: 'small', name: 'Bowl', price: '26.00', currency: 'USD', cost: '11.87', stock: 4 },
  { id: 'large', name: 'Bowl', from: '42.00', currency: 'USD', cost: '13.73', keywords: ['deep'] },
];
const base = {
  business: { name: 'Sample shop', type: 'shop', currency: 'USD' },
  features: { advisor: true, catalog: true, businessProfile: true },
  advisor: { minRecords: 1, dailyCalls: 0 },
  catalog: { items },
};
assert.ok(writeTenantProfile(slug, base).ok);
db.run("UPDATE tenants SET status='provisioned' WHERE slug=?", [slug]);
db.run('INSERT INTO tenant_secrets VALUES(?,?,?,?)', [
  slug,
  'DASHBOARD_TOKEN',
  process.env.DASHBOARD_TOKEN,
  new Date().toISOString(),
]);
Object.assign(config.server, {
  enabled: true,
  port: 0,
  host: '127.0.0.1',
  token: process.env.DASHBOARD_TOKEN,
});
config.tenant.slug = slug;
config.owner.profile = readTenantProfile(slug);
const server = startServer();
await once(server, 'listening');
const port = server.address().port,
  worker = 'http://127.0.0.1:' + port;
db.run('UPDATE tenants SET port=? WHERE slug=?', [port, slug]);
tenant.run("INSERT INTO messages(number,role,created_at) VALUES('sample','user',?)", [
  windows(new Date()).from,
]);
const { http, origin } = await serve();
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const errors = [],
    external = [];
  const as = async (cookies, host) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    await ctx.addCookies(
      cookies.map((v) => {
        const [name, value] = v.split(';')[0].split('=');
        return { name, value, url: host };
      }),
    );
    await ctx.route('**/*', (r) => {
      if (new URL(r.request().url()).origin !== host) {
        external.push('outside origin');
        return r.abort();
      }
      return r.continue();
    });
    const p = await ctx.newPage();
    p.setDefaultTimeout(10000);
    p.on('pageerror', (e) => errors.push(e.message));
    return p;
  };
  const p = await as(owner.cookies, origin);
  await p.goto(origin + '/platform/app');
  const catalogTab = (page) => page.getByRole('button', { name: '3. What you sell' });
  await catalogTab(p).click();
  const row = p.locator('#wizard-catalog fieldset').first();
  await row.getByLabel('Item name').fill('Snack bowl');
  await row.getByLabel('Unit cost', { exact: false }).fill('14.85');
  await p.locator('#wizard-catalog fieldset').nth(1).getByRole('button', { name: 'Move up' }).click();
  await p.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await p.getByText(/^Saved\./).waitFor();
  const saved = readTenantProfile(slug);
  assert.deepEqual(saved.catalog.items, [items[1], { ...items[0], name: 'Snack bowl', cost: '14.85' }]);
  config.owner.profile = saved; // equivalent to loading the saved config on worker restart
  const advisor = (page) => page.getByRole('tab', { name: 'Advisor', exact: true });
  const prepare = async (page) => {
    await page.getByLabel('Advisor question or command').fill('.pricing Snack bowl');
    await page.getByRole('button', { name: 'Get suggestions' }).click();
    await page
      .getByText(/unit cost USD 14.85/)
      .first()
      .waitFor();
    await page
      .getByRole('button', { name: /Prepare draft:/ })
      .first()
      .click();
    await page
      .getByText(/nothing sent or changed/)
      .first()
      .waitFor();
  };
  await advisor(p).click();
  await prepare(p);
  const staffPage = await as(staff.cookies, origin);
  await staffPage.goto(origin + '/platform/app');
  await catalogTab(staffPage).click();
  assert.equal(await advisor(staffPage).count(), 0);
  assert.equal(await staffPage.getByLabel(/unit cost/i).count(), 0);
  const state = await staffPage.evaluate(
    async (s) => (await fetch('/api/platform/tenants/' + s)).json(),
    slug,
  );
  assert.ok(!state.canEdit && !state.advisor && state.draft.catalog.every((i) => !('cost' in i)));
  const classic = await as([sessionCookieHeader(config.server.token)], worker);
  await classic.goto(worker + '/');
  await prepare(classic);
  assert.equal(tenant.get('SELECT COUNT(*) n FROM growth_sends').n, 0);
  assert.equal(tenant.get('SELECT COUNT(*) n FROM orders').n, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(
    'PASS: duplicate-name edit/rename/reorder retains private cost, stock and range; staff redacted; hosted and classic owner ask → draft; no external requests.',
  );
} finally {
  await browser?.close();
  await Promise.all([server, http].map((s) => new Promise((r) => s.close(r))));
  db.closePlatformDb();
}
