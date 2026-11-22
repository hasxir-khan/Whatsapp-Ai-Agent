// Optional release check. Real Chromium, two loopback TLS virtual hosts, real
// HTTP choices/cookies and CSP. Only the Google script response is a local stub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolate } from './isolate.js';
const root = isolate();
process.env.PLATFORM_DB = 'sqlite';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const { createPlatformServer } = await import('../index.js');
const db = await import('../db.js');
const key = path.join(root, 'key'),
  crt = path.join(root, 'cert');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=info.example.test',
    '-keyout',
    key,
    '-out',
    crt,
  ],
  { stdio: 'ignore' },
);
const server = https.createServer(
  { key: fs.readFileSync(key), cert: fs.readFileSync(crt) },
  createPlatformServer().listeners('request')[0],
);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port,
  marketing = `https://info.example.test:${port}`,
  app = `https://app.example.test:${port}`;
Object.assign(process.env, {
  PLATFORM_ANALYTICS: '1',
  PLATFORM_GA_MEASUREMENT_ID: 'G-FIXTURE1',
  PLATFORM_CONSENT_REGIONS: 'PK,AE',
  PLATFORM_MARKETING_ORIGIN: marketing,
  PLATFORM_PUBLIC_URL: app,
});
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN || undefined,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-proxy-server',
      '--host-resolver-rules=MAP info.example.test 127.0.0.1, MAP app.example.test 127.0.0.1',
    ],
  });
  const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    }),
    external = [],
    tag = [],
    errors = [];
  await context.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if ([marketing, app].includes(u.origin)) return route.continue();
    if (
      u.origin === 'https://www.googletagmanager.com' &&
      u.pathname === '/gtag/js' &&
      u.search === '?id=G-FIXTURE1'
    ) {
      tag.push('local stub');
      return route.fulfill({
        contentType: 'text/javascript',
        body: "window.testQueue=Array.from(dataLayer, c=>Array.from(c)); document.cookie='_ga=stub; Secure; Path=/; SameSite=Strict'; document.cookie='_ga_FIXTURE1=stub; Secure; Path=/; SameSite=Strict';",
      });
    }
    external.push(u.origin);
    return route.abort();
  });
  const p = await context.newPage();
  p.setDefaultTimeout(7000);
  p.on('pageerror', (e) => errors.push(e.name));
  const url = marketing + '/platform/marketing';
  await p.goto(url);
  const region = p.getByRole('region', { name: 'Your cookie choices' }),
    reject = p.getByRole('button', { name: 'Reject optional analytics' }),
    accept = p.getByRole('button', { name: 'Accept optional analytics' }),
    link = p.getByRole('link', { name: 'Cookie settings' });
  assert.ok(await region.isVisible());
  assert.equal(await p.getByLabel(/Analytics: measure/).isChecked(), false);
  assert.ok(await p.getByLabel('Necessary (always on)').isDisabled());
  const style = (b) =>
    b.evaluate((e) => {
      const s = getComputedStyle(e);
      return [s.color, s.backgroundColor, s.fontWeight, s.fontSize, s.padding];
    });
  assert.deepEqual(await style(reject), await style(accept));
  assert.equal(tag.length, 0);
  assert.deepEqual(await p.evaluate(() => Array.from(dataLayer, (c) => c[1])), ['default', 'default']);
  await reject.focus();
  await p.keyboard.press('Enter');
  await p.getByText('Optional analytics off.', { exact: true }).waitFor();
  await region.waitFor({ state: 'hidden' });
  assert.equal(await link.evaluate((e) => e === document.activeElement), true);
  assert.equal(tag.length, 0);
  await p.reload();
  assert.ok(!(await region.isVisible()));
  await link.focus();
  await p.keyboard.press('Enter');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'cookie-title');
  const choicePath = url + '/choice';
  const unavailable = (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  await context.route(choicePath, unavailable);
  await accept.press('Enter');
  await p.getByRole('status').filter({ hasText: 'Could not save your choice' }).waitFor();
  assert.equal(tag.length, 0);
  assert.equal(await p.locator('iframe').count(), 0);
  await context.unroute(choicePath, unavailable);
  await p.getByLabel(/Analytics: measure/).focus();
  await p.keyboard.press('Space');
  await p.getByRole('button', { name: 'Save my choices' }).press('Enter');
  await p.getByRole('status').filter({ hasText: 'Analytics enabled.' }).waitFor();
  await p.waitForFunction(() => document.querySelector('iframe')?.contentWindow.testQueue);
  assert.equal(tag.length, 1);
  const queue = await p.evaluate(() => document.querySelector('iframe').contentWindow.testQueue);
  assert.deepEqual(
    queue.slice(0, 3).map((c) => c[1]),
    ['default', 'default', 'update'],
  );
  assert.deepEqual(queue[1][2].region, ['PK', 'AE']);
  assert.ok(Object.values(queue[0][2]).every((x) => x === 'denied'));
  assert.deepEqual(queue[2][2], { ...queue[0][2], analytics_storage: 'granted' });
  const granted = (await context.cookies(marketing)).find((c) => c.name === '__Host-wa_cookie_choice');
  assert.ok(granted && granted.secure);
  assert.ok((await context.cookies(marketing)).some((c) => c.name === '_ga'));
  const q = await context.newPage();
  await q.goto(url);
  await q.waitForFunction(() => document.querySelector('iframe')?.contentWindow.testQueue);
  assert.equal(tag.length, 2);
  // Even an offline withdrawal stops BOTH live frames. A reload must not use
  // the still-signed old grant while the first-party save endpoint is down.
  await context.route(choicePath, unavailable);
  await link.click();
  await reject.press('Enter');
  await p.getByRole('status').filter({ hasText: 'Could not save your choice' }).waitFor();
  await q.waitForFunction(() => !document.querySelector('iframe'));
  await p.reload();
  await p.getByRole('status').filter({ hasText: 'Could not save your choice' }).waitFor();
  assert.equal(await p.locator('iframe').count(), 0);
  assert.equal(tag.length, 2);
  await context.unroute(choicePath, unavailable);
  await link.click();
  await reject.press('Enter');
  await region.waitFor({ state: 'hidden' });
  await q.waitForFunction(() => !document.querySelector('iframe'));
  assert.ok(!(await context.cookies(marketing)).some((c) => c.name.startsWith('_ga')));
  await p.reload();
  assert.equal(tag.length, 2);
  // Restore only the synthetic saved grant and override it with standard GPC.
  await context.addCookies([granted]);
  await context.setExtraHTTPHeaders({ 'Sec-GPC': '1' });
  await p.goto(url);
  assert.ok(await accept.isDisabled());
  assert.ok(await p.getByLabel(/Analytics: measure/).isDisabled());
  assert.equal(tag.length, 2);
  for (const path of [
    '/platform/login',
    '/platform/signup',
    '/platform/app',
    '/platform/legal/cookies',
    '/platform/operator/legal',
    '/platform/billing/sample',
  ]) {
    await p.goto(app + path);
    assert.equal(await p.locator('#marketing-state, iframe').count(), 0);
  }
  assert.ok(!(await context.cookies(app)).some((c) => c.name === granted.name));
  assert.equal(tag.length, 2);
  // A valid but short-lived synthetic grant exercises both the in-page expiry
  // timer AND server verification on reload. The browser cookie itself has not
  // expired; it must be cleared based on the signed deadline.
  await context.setExtraHTTPHeaders({});
  const value = 'y.' + (Date.now() + 3500),
    sig = createHmac('sha256', process.env.PLATFORM_SECRET)
      .update('marketing-v1\0' + marketing + '|G-FIXTURE1\0' + value)
      .digest('hex');
  await context.addCookies([{ ...granted, value: value + '.' + sig }]);
  await p.goto(url);
  await p.waitForFunction(() => document.querySelector('iframe')?.contentWindow.testQueue);
  await region.waitFor({ state: 'visible' });
  assert.equal(await p.locator('iframe').count(), 0);
  assert.equal(tag.length, 3);
  assert.ok(
    !(await context.cookies(marketing)).some((c) => c.name === granted.name || c.name.startsWith('_ga')),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(
    'PASS: real Chromium keyboard, labels, equal choices, persisted rejection, Basic-mode order, failed save, withdrawal across tabs, GPC, signed expiry, host isolation. Three stub tag loads; zero external network.',
  );
  await context.close();
} finally {
  await browser?.close();
  await new Promise((r) => server.close(r));
  db.closePlatformDb();
  fs.rmSync(root, { recursive: true, force: true });
}
