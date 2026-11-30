// Real Chromium → local owner session → real contained DRY_RUN worker → Brain.
// Seed the disposable worker DB before boot; never open it from the controller.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repo = fileURLToPath(new URL('../../', import.meta.url)),
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'advisor ui '));
const env = {
  PATH: process.env.PATH,
  HOME: root,
  DRY_RUN: '1',
  ENABLE_WEB: 'false',
  TENANT: 'advisor-ui-fixture',
  MY_NUMBER: '1202555' + '0133',
  ENV_FILE: path.join(root, 'absent'),
  CONFIG_DIR: path.join(root, 'config'),
  DATA_DIR: path.join(root, 'data'),
};
fs.mkdirSync(env.CONFIG_DIR);
for (const name of ['countries.json', 'owner.example.json'])
  fs.copyFileSync(path.join(repo, 'config', name), path.join(env.CONFIG_DIR, name));
fs.writeFileSync(
  path.join(env.CONFIG_DIR, 'owner.json'),
  JSON.stringify({
    features: { advisor: true, playbooks: false },
    advisor: { minRecords: 1, dailyCalls: 0, language: 'en' },
    business: { type: 'shop', currency: 'USD', timezone: 'UTC' },
    catalog: { items: [{ name: 'Sample bag', price: 20, cost: 12 }] },
  }),
);
const seed = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const d=await import(${JSON.stringify(new URL('../../src/utils/db.js', import.meta.url).href)}),m=await import(${JSON.stringify(new URL('../../src/advisor/metrics.js', import.meta.url).href)});await d.initDB();d.run("INSERT INTO messages(number,role,created_at) VALUES('fixture','user',?)",[m.windows(new Date()).from]);d.saveDB(true);process.exit(0);`,
  ],
  { cwd: root, env },
);
assert.equal(seed.status, 0);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core'),
  { startControl } = await import('../../platform/local/server.js');
let link, browser;
const app = await startControl({
  root,
  env,
  port: 35744,
  nextPort: true,
  terminalLink: (s) => {
    link = s;
  },
});
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let external = 0,
    errors = 0;
  await ctx.route('**/*', (r) => {
    if (new URL(r.request().url()).origin !== app.origin) {
      external++;
      return r.abort();
    }
    return r.continue();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', () => errors++);
  await page.goto(link);
  await page.getByLabel('Owner password').fill(randomUUID());
  await page.getByRole('button', { name: 'Create password' }).click();
  await page.getByRole('button', { name: 'Start answering' }).click();
  const panel = page.locator('#local-advisor');
  await panel.getByRole('heading', { name: 'Business advisor' }).waitFor();
  await panel.locator('input').fill('.pricing Sample bag');
  await panel.getByRole('button', { name: 'Get suggestions' }).click();
  await panel
    .getByText(/gross margin 40%/)
    .first()
    .waitFor();
  await panel
    .getByRole('button', { name: /Prepare draft/ })
    .first()
    .click();
  await panel.getByText(/nothing sent or changed/).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(external + errors, 0);
  await page.getByRole('button', { name: 'Stop worker', exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
  console.log('PASS: owner UI → contained dry worker → margin → numbered draft; no external requests.');
} finally {
  await browser?.close();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
