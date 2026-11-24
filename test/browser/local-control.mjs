// Optional acceptance, no real business/phone/provider and no external requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-local-browser ')),
  repo = fileURLToPath(new URL('../../', import.meta.url));
Object.assign(process.env, {
  ENV_FILE: path.join(root, '.env'),
  CONFIG_DIR: path.join(root, 'config'),
  DATA_DIR: path.join(root, 'data'),
  TMP_DIR: path.join(root, 'tmp'),
  SESSION_FOLDER: path.join(root, 'sessions'),
});
fs.mkdirSync(path.join(root, 'config'));
fs.copyFileSync(
  path.join(repo, 'config', 'owner.example.json'),
  path.join(root, 'config', 'owner.example.json')
);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core'),
  { startControl } = await import('../../platform/local/server.js');
let link, browser;
const app = await startControl({
  root,
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  port: 34771,
  nextPort: true,
  terminalLink: (l) => {
    link = l;
  },
  workerOptions: { worker: path.join(repo, 'test/fixtures/local-worker.mjs') },
});
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let external = 0,
    errors = 0;
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin !== app.origin) {
      external++;
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', () => errors++);
  page.on('dialog', (d) => d.accept());
  await page.goto(link);
  await page.getByRole('heading', { name: 'Create your local owner password' }).waitFor();
  assert.ok(!page.url().includes('#login='));
  const pw = 'offline ' + randomUUID();
  await page.getByLabel('Owner password').fill(pw);
  await page.getByRole('button', { name: 'Create password' }).click();
  const button = (t) => page.getByRole('button', { name: t, exact: true });
  await page.getByRole('heading', { name: 'Assistant control' }).waitFor();
  await page.getByLabel('Find a setting').fill('business.city');
  await page.locator('[data-field="business.city"]').fill('Fixture 市');
  await button('Save changes').click();
  await page.getByText(/Saved with a backup/).waitFor();
  await page.reload();
  await page.getByLabel('Find a setting').fill('business.city');
  assert.equal(await page.locator('[data-field="business.city"]').inputValue(), 'Fixture 市');
  await button('Undo last save').click();
  await page.getByText(/Save undone/).waitFor();
  const key = 'gsk_' + randomUUID();
  await page.getByLabel('Groq replacement key').fill(key);
  await button('Save encrypted key').first().click();
  await page.getByText('Encrypted local key', { exact: true }).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes(key));
  await button('Show QR').click();
  await page.locator('#qr:visible').waitFor();
  await page.getByLabel('Device number with country code').fill('92300' + '0000001');
  await button('Request pairing code').click();
  await page.getByText('Pairing code: ABCD1234').waitFor();
  await button('Start answering').click();
  await page.locator('#state').getByText('connected', { exact: true }).waitFor();
  await button('Stop worker').click();
  await page.locator('#state').getByText('stopped', { exact: true }).waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false);
  await button('Sign out').click();
  await page.getByLabel('Owner password').fill(pw);
  await button('Sign in').click();
  await page.getByRole('heading', { name: 'Assistant control' }).waitFor();
  assert.equal(external, 0);
  assert.equal(errors, 0);
  console.log(
    'Local Chromium: private setup, password login, settings/undo, encrypted key, QR/pair, start/stop; no external requests or phone-width overflow.'
  );
} finally {
  await browser?.close();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
