// Exercise the real mounted worker dispatch, including the pre-platform handlers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isolate } from './isolate.js';
const root = isolate(),
  app = 'app.example.test',
  market = 'info.example.test';
Object.assign(process.env, {
  PLATFORM_DB: 'sqlite',
  PLATFORM_ANALYTICS: '1',
  PLATFORM_PUBLIC_URL: 'https://' + app,
  PLATFORM_MARKETING_ORIGIN: 'https://' + market,
  PLATFORM_GA_MEASUREMENT_ID: 'G-FIXTURE',
  DASHBOARD_TOKEN: randomUUID(),
});
const { config } = await import('../../src/config/env.js');
const { startServer } = await import('../../src/server.js');
const { handlePlatformRoute, marketingRoute } = await import('../index.js');
const db = await import('../db.js');
Object.assign(config.server, { host: '127.0.0.1', port: 0, enabled: true });
const server = startServer({ handleRoute: handlePlatformRoute, publicRoute: marketingRoute });
await once(server, 'listening');
after(async () => {
  await new Promise((r) => server.close(r));
  db.closePlatformDb();
  fs.rmSync(root, { recursive: true, force: true });
});
function req(host, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ hostname: '127.0.0.1', port: server.address().port, headers: { host }, path }, (r) => {
        let body = '';
        r.on('data', (x) => (body += x));
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
      })
      .on('error', reject);
  });
}
test('marketing vhost is reserved before token exchange, webhooks, link-only and private routes; app/worker guards stay intact', async () => {
  const token = '?token=' + process.env.DASHBOARD_TOKEN;
  for (const path of [
    '/health',
    '/qr.png' + token,
    '/api/status',
    '/webhook/demo',
    '/admin',
    '/platform/app',
    '/api/platform/me',
  ]) {
    const r = await req(market, path);
    assert.equal(r.status, 404, path);
    assert.equal(r.body, 'Not found');
    assert.ok(!r.headers['set-cookie']);
  }
  assert.match((await req(market, '/' + token)).body, /Your cookie choices/);
  assert.ok(!(await req(market, '/' + token)).headers['set-cookie']);
  assert.equal((await req(app, '/qr.png' + token)).status, 302);
  assert.equal((await req(app, '/api/status')).status, 401);
  assert.match((await req(app, '/webhook/demo')).body, /Cloud transport/);
  assert.match((await req(app, '/platform/legal/aup')).body, /Acceptable Use Policy/);
  process.env.TENANT_WORKER_MODE = 'link';
  try {
    assert.equal((await req(market, '/platform/app')).status, 404);
    assert.equal((await req(app, '/platform/app')).status, 403);
  } finally {
    delete process.env.TENANT_WORKER_MODE;
  }
});
