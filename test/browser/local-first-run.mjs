// Optional Chromium replay of first run on an adopted, damaged fake installation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const repo = fileURLToPath(new URL('../../', import.meta.url)),
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa ui repair ')),
  owner = '1202555' + '0180';
Object.assign(process.env, { ENV_FILE: path.join(root, 'absent'), CONFIG_DIR: path.join(root, 'config') });
for (const n of ['config', 'data', 'sessions']) fs.mkdirSync(path.join(root, n));
for (const n of ['owner.example.json', 'countries.json'])
  fs.copyFileSync(path.join(repo, 'config', n), path.join(root, 'config', n));
fs.writeFileSync(path.join(root, 'data/assistant.db'), '');
fs.writeFileSync(
  path.join(root, 'sessions/creds.json'),
  JSON.stringify({ me: { id: owner + ':1@s.whatsapp.net' } })
);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core'),
  { startControl } = await import('../../platform/local/server.js');
let link, browser;
const app = await startControl({
  root,
  env: { PATH: process.env.PATH, MY_NUMBER: owner },
  port: 35742,
  nextPort: true,
  terminalLink: (s) => {
    link = s;
  },
  workerOptions: { worker: path.join(repo, 'test/fixtures/local-worker.mjs') },
});
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }),
    page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  let external = 0,
    errors = 0;
  page.on('pageerror', () => errors++);
  await ctx.route('**/*', (r) => {
    if (new URL(r.request().url()).origin !== app.origin) {
      external++;
      return r.abort();
    }
    return r.continue();
  });
  await page.goto(link);
  await page.getByLabel('Owner password').fill(randomUUID());
  await page.getByRole('button', { name: 'Create password' }).click();
  await page.getByRole('heading', { name: 'Database needs attention' }).waitFor();
  const start = page.getByRole('button', { name: 'Start answering' });
  assert.equal(await start.isDisabled(), true);
  assert.match(await page.locator('#db-reason').innerText(), /zero bytes/);
  await page.locator('#db-choice').selectOption('fresh');
  await page.getByLabel('Type START FRESH to confirm.').fill('START FRESH');
  await page.locator('#db-recover').click();
  await page.getByText('Database verified. Worker remains stopped.').waitFor();
  await start.click();
  await page.getByText('Review the reply policy checklist before starting.').waitFor();
  assert.ok(!app.supervisor.child);
  await page.getByLabel('I confirm the current reply policy: business.respond.mode = all').check();
  await start.click();
  await page.locator('#state').getByText('connected', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Stop worker', exact: true }).click();
  await page.locator('#state').getByText('stopped', { exact: true }).waitFor();
  assert.match(await page.locator('#exit-detail').innerText(), /Code 0/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(external + errors, 0);
  console.log(
    'PASS: Chromium first run, empty DB card, typed fresh, owner mode confirmation and last exit; no external requests.'
  );
} finally {
  await browser?.close();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
