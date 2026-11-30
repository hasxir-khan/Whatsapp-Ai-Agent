import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { marketingConfig } from './marketing-config.js';
import { CHOICE_SECONDS, cookieLine, cookieName, cookieHeaders, clearMeasurement } from './cookies.js';
import { ensurePlatformDb } from '../db.js';
import { active, checksum, draft, placeholders, production } from './store.js';
import { platformSecret } from '../env.js';
import { cookies } from '../session.js';
import { page, esc, legalFooter } from '../views.js';
import { readJsonBody, sendHtml, sendText, sendJson } from '../http.js';

const prefix = '/platform/marketing';
const assets = {
  '/mode.js': 'marketing-mode.js',
  '/consent.js': 'marketing-consent.js',
  '/measurement.js': 'marketing-measurement.js',
};
const sign = (value, origin) =>
  createHmac('sha256', platformSecret()).update(`marketing-v1\0${origin}\0${value}`).digest('hex');
function saved(req, origin) {
  const raw = cookies(req)[cookieName('choice', true)] || '',
    m = /^([yn])\.(\d{13})\.([a-f0-9]{64})$/.exec(raw);
  if (
    !m ||
    +m[2] <= Date.now() ||
    +m[2] > Date.now() + CHOICE_SECONDS * 1000 ||
    !timingSafeEqual(Buffer.from(m[3]), Buffer.from(sign(`${m[1]}.${m[2]}`, origin)))
  )
    return null;
  return { analytics: m[1] === 'y', until: +m[2] };
}
const headline =
  '<h1>Business assistants</h1><p>Manage assistant plans, accounts and settings on the separate customer platform.</p>';
export async function marketingRoute(req, res, url) {
  const m = marketingConfig();
  if (
    !m.origin ||
    m.origin === m.app ||
    new URL(m.origin).hostname === (m.app && new URL(m.app).hostname) ||
    req.headers.host?.toLowerCase() !== m.host
  )
    return false;
  // Never dispatch a private platform/worker route on this hostname. Ignore
  // forwarded host information. Configure a dedicated TLS virtual host too.
  const route =
    url.pathname === prefix || url.pathname === prefix + '/' || url.pathname === '/'
      ? ''
      : url.pathname.startsWith(prefix + '/')
        ? url.pathname.slice(prefix.length)
        : null;
  const fail = () => sendText(res, 404, 'Not found');
  if (route === null || (!m.enabled && route !== '')) {
    fail();
    return true;
  }
  let enabled = m.enabled && !!platformSecret();
  // Changing settings cannot turn on a tracker ahead of its reviewed public
  // inventory. Refuse measurement, not access to the public marketing page.
  if (enabled && production()) {
    try {
      await ensurePlatformDb();
      const r = active(),
        d = draft();
      enabled =
        !!r &&
        !placeholders([r.documents, r.changelog]).length &&
        ['cookies', 'subprocessors'].every(
          (k) => checksum(r.documents.en[k]) === checksum(d.documents.en[k]),
        );
    } catch {
      enabled = false;
    }
  }
  const gpc = req.headers['sec-gpc'] === '1',
    scope = m.origin + '|' + m.id,
    known = enabled ? saved(req, scope) : null,
    jar = cookies(req);

  if (!route && req.method === 'GET') {
    const cleanup = [];
    if (!enabled || gpc || !known?.analytics) {
      if (Object.keys(jar).some((k) => /^_ga(?:_[A-Z0-9]{4,20})?$/.test(k)))
        cleanup.push(...clearMeasurement(null, jar));
      if ((!enabled || (gpc && known?.analytics) || !known) && jar[cookieName('choice', true)])
        cleanup.push(cookieLine('choice', '', { secure: true, clear: true }));
    }
    const body = `<main class="wrap">${headline}<a href="${esc(m.app || '')}/platform/legal">Legal documents</a>${enabled ? `<section id="cookie-panel" role="region" aria-labelledby="cookie-title" ${known && !gpc ? 'hidden' : ''}><h2 id="cookie-title" tabindex="-1">Your cookie choices</h2><p>No advertising. Analytics is optional.</p><fieldset><legend>Categories</legend><label><input type="checkbox" checked disabled> Necessary (always on)</label><label><input id="analytics-choice" type="checkbox" ${known?.analytics && !gpc ? 'checked' : ''}> Analytics: measure marketing visits</label></fieldset><button id="allow" type="button">Accept optional analytics</button> <button id="deny" type="button">Reject optional analytics</button> <button id="save-choice" type="button">Save my choices</button></section><p id="cookie-status" role="status" aria-live="polite"></p><div id="marketing-state" data-origin="${esc(m.origin)}" data-regions="${esc(m.regions.join(','))}" data-choice="${known?.analytics ? 'yes' : known ? 'no' : ''}" data-until="${known?.until || 0}" data-gpc="${gpc ? 'yes' : 'no'}" data-ttl="${CHOICE_SECONDS}"></div>` : ''}</main>${m.app ? legalFooter(m.app, enabled) : ''}`;
    sendHtml(
      res,
      200,
      page({
        title: 'Business assistants',
        body,
        footer: false,
        script: enabled
          ? `<script defer src="${prefix}/mode.js"></script><script defer src="${prefix}/consent.js"></script>`
          : '',
      }),
      cleanup.length ? cookieHeaders(cleanup) : {},
    );
    return true;
  }
  if (!enabled) {
    fail();
    return true;
  }
  if (Object.hasOwn(assets, route) && req.method === 'GET') {
    sendText(res, 200, fs.readFileSync(new URL('../public/' + assets[route], import.meta.url), 'utf8'), {
      'Content-Type': 'application/javascript; charset=utf-8',
    });
    return true;
  }
  if (route === '/choice' && req.method === 'POST') {
    if (
      req.headers.origin !== m.origin ||
      req.headers['x-cookie-choice'] !== '1' ||
      !/^application\/json\b/.test(req.headers['content-type'] || '')
    ) {
      sendJson(res, 403, { error: 'origin_required' });
      return true;
    }
    const b = await readJsonBody(req, { limit: 512 });
    if (typeof b.body?.analytics !== 'boolean') {
      sendJson(res, 400, { error: 'choice_required' });
      return true;
    }
    const analytics = !gpc && b.body.analytics,
      until = Date.now() + CHOICE_SECONDS * 1000,
      value = `${analytics ? 'y' : 'n'}.${until}`;
    sendJson(
      res,
      200,
      { analytics, until },
      cookieHeaders([
        cookieLine('choice', `${value}.${sign(value, scope)}`, { secure: true }),
        ...(analytics ? [] : clearMeasurement(m.id, jar)),
      ]),
    );
    return true;
  }
  if (route === '/measurement' && req.method === 'GET' && known?.analytics && !gpc) {
    // Only this disposable measurement frame has network privileges. Removing
    // the frame destroys its tag execution context. Never import it into the app.
    const csp =
      "default-src 'none'; script-src 'self' https://www.googletagmanager.com; connect-src https://www.google-analytics.com https://region1.google-analytics.com; img-src https://www.google-analytics.com; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
    sendHtml(
      res,
      200,
      `<!doctype html><html lang="en"><title>Consented measurement</title><body data-id="${esc(m.id)}" data-origin="${esc(m.origin)}" data-regions="${esc(m.regions.join(','))}" data-age="${CHOICE_SECONDS}" data-until="${known.until}"><script src="${prefix}/mode.js"></script><script src="${prefix}/measurement.js"></script></body></html>`,
      { 'Content-Security-Policy': csp, 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' },
    );
    return true;
  }
  fail();
  return true;
}
