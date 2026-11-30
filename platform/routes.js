import { cookieHeaders } from './legal/cookies.js';
import { marketingRoute } from './legal/marketing.js';
import { legalPublic, reviewPage } from './legal/pages.js';
import { legalOperator } from './legal/operator.js';
import { acceptLegal, hasReceiptCsrf, sameActiveSubject } from './legal/accept.js';
import { releaseStatus } from './legal/store.js';
// platform/routes.js
// The control plane's HTTP surface. One function, one router, no framework.
//
// Order of every request:
//   1. is the platform switched on? (no → not ours, the server 404s)
//   2. is it configured? (enabled but no PLATFORM_SECRET → 503 page, never open)
//   3. which route? (public pages and sign-in endpoints first)
//   4. who is this? (signed cookie → account; 401 JSON for the API)
//   5. may they mutate? (double-submit CSRF for cookie sessions)
//   6. do they own this tenant? (`tenantForAccount` — the only ACL door)
//
// Every refusal is the same shape, and none of them leak whether an account or
// tenant exists.

import { operatorLogin } from './operatorAuth.js';
import { reportRoute, operatorRoute } from './reportRoutes.js';
import { customerRoute, billingOperator } from './billing/routes.js';
import { startBilling, bootstrapBilling } from './billing/jobs.js';
import { billingBanner } from './billing/leases.js';
import { warnLimit, entitlementsFor } from './billing/subscriptions.js';
import { catalog } from './billing/catalog.js';
import { billingEnabled, dashboardEnabled } from './env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { platformEnabled, platformMisconfigured, platformPublicUrl } from './env.js';
import { ensurePlatformDb, get, all, run, dbHealth, dialect } from './db.js';
import { rateLimit, safeEqual, tenantImportBudget } from '../src/services/adminPanel.js';
import {
  PLATFORM_HEADERS, isPlatformPath, sendJson, sendHtml, sendText, redirect, readJsonBody, readRawBody, clientIp, userAgent,
} from './http.js';
import { diagnostics } from './diagnostics.js';
import * as views from './views.js';
import * as accounts from './accounts.js';
import session from './session.js';
import { seedPlans, listPlans, assignPlan, expireTrials, planForTenant } from './plans.js';
import { provisionTenant, retryProvisioning, tenantForAccount, tenantsForAccount, destroyTenant } from './provisioning.js';
import { wizardState, saveStep, addDocument, sandboxChat, goLive } from './wizard.js';
import { linkStatus, qrFor, requestPairingCode, pairingCode, disconnect } from './connect.js';
import { summary as usageSummary, ingestJournal } from './usage.js';
import { notificationsFor, markNotificationsRead, recentAudit, recordAudit } from './audit.js';
import { claimTrial, exportAccount, exportTokenValid, scrubAccount, getAccount } from './accounts.js';
import * as keys from './keys.js';
import { readSettings, applySettings, undoSettings } from './settings.js';
import {
  onboardingState, checklist, connectionCard, pauseTenant,
} from './onboarding.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');

const TYPES = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const AUTH_PAGES = new Set(['/platform/login', '/platform/signup', '/platform/verify', '/platform/reset']);

let lastExpiryCheck = 0;
let readiness = null;

/** Trial expiry runs at most once a minute per process; it is also runnable by cron. */
async function maybeExpireTrials(now = Date.now()) {
  if (now - lastExpiryCheck < 60000) return null;
  lastExpiryCheck = now;
  try {
    const result = await expireTrials({ now });
    return result;
  } catch {
    return null;
  }
}

function accountPayload(account) {
  const consent = accounts.consentStatus(account);
  return {
    id: account.id,
    email: account.email,
    role: account.role,
    created_at: account.created_at,
    email_verified: !!account.email_verified,
    consent: { ...consent.versions, ...consent },
  };
}

function tenantPayload(row) {
  return {
    slug: row.slug,
    name: row.name,
    status: row.status,
    plan_id: row.plan_id,
    link_status: row.link_status,
    provision_step: row.provision_step,
    provision_error: row.provision_error,
    trial_ends_at: row.trial_ends_at,
    created_at: row.created_at,
    role: row.member_role || 'owner',
  };
}

function serveStatic(res, file) {
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(PUBLIC) + path.sep)) return sendText(res, 404, 'Not found');
  let body;
  try {
    body = fs.readFileSync(resolved);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  const type = TYPES[path.extname(resolved)] || 'application/octet-stream';
  res.writeHead(200, {
    ...PLATFORM_HEADERS,
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
  return true;
}

/** 401 for the API, a redirect for a page. */
function unauthenticated(res, wantsJson) {
  if (wantsJson) return sendJson(res, 401, { error: 'unauthorised' });
  return redirect(res, '/platform/login');
}

/**
 * Main entry point, called by src/server.js (and by platform/index.js when the
 * platform runs as its own app).
 * @returns {Promise<boolean>} true when this request belonged to the platform
 */
export async function handlePlatformRoute(req, res, url) {
  if (!platformEnabled()) return false;
  if (await marketingRoute(req, res, url)) return true;
  if (!isPlatformPath(url?.pathname)) return false; // not ours: the server answers 404

  const billingPage = /^\/platform\/billing\/([a-z0-9-]{2,40})$/.exec(url.pathname);
  const opsBilling = /^\/(?:api\/)?platform\/operator\/billing(?:\/|$)/.test(url.pathname);
  if (
    (billingPage ||
      opsBilling ||
      /^\/platform\/billing(?:[.-]|$)/.test(url.pathname) ||
      /^\/api\/platform\/tenants\/[^/]+\/billing(?:\/|$)/.test(url.pathname)) &&
    !billingEnabled()
  )
    return (sendJson(res, 404, { error: 'not_found' }), true);
  const html = /^\/platform\/reports\/([a-z0-9-]{2,40})\/([a-z]+)$/.exec(url.pathname);
  const operator = ['/platform/operator', '/api/platform/operator'].includes(url.pathname);
  if ((html || operator || /\/reports(?:\/|\.(?:js|css)$)/.test(url.pathname)) && !dashboardEnabled())
    return (sendJson(res, 404, { error: 'not_found' }), true);
  const pathname = billingPage ? `/api/platform/tenants/${billingPage[1]}/billing` : html ? `/api/platform/tenants/${html[1]}/reports/${html[2]}` : url.pathname;
  const isApi = pathname.startsWith('/api/platform');
  const method = String(req.method || 'GET').toUpperCase();
  const ip = clientIp(req);

  if (pathname === '/api/health' && method === 'GET') {
    if (platformMisconfigured()) return sendJson(res, 503, diagnostics()), true;
    try {
      await ensurePlatformDb();
      if (!readiness || Date.now() - readiness.at > 15000)
        readiness = { at: Date.now(), value: { ...diagnostics(all), database: dbHealth() } };
      if (!readiness.value.database.ok) readiness.value.ok = false;
    } catch {
      return sendJson(res, 503, { ok: false, errors: ['database_unavailable'] }), true;
    }
    return sendJson(res, readiness.value.ok ? 200 : 503, readiness.value), true;
  }
  if (platformMisconfigured()) {
    if (isApi) return sendJson(res, 503, { error: 'platform_not_configured' }), true;
    return sendHtml(res, 503, views.misconfiguredPage()), true;
  }

  await ensurePlatformDb();
  if (pathname === '/platform/legal' || pathname.startsWith('/platform/legal/')) {
    legalPublic(req, res, pathname);
    return true;
  }
  if (pathname === '/platform/operator/legal' || /^\/api\/platform\/operator\/legal(?:\/|$)/.test(pathname)) {
    await legalOperator(req, res, pathname);
    return true;
  }
  seedPlans();

  if (billingEnabled()) {
    bootstrapBilling();
    startBilling();
  }
  if (url.pathname === '/api/platform/operator/login') {
    if (dashboardEnabled() || billingEnabled() || process.env.PLATFORM_OPERATOR_TOTP_SECRET)
      await operatorLogin(req, res);
    else sendJson(res, 404, { error: 'not_found' });
    return true;
  }
  if (opsBilling) {
    await billingOperator(req, res, url);
    return true;
  }
  if (operator) {
    operatorRoute(req, res, url);
    return true;
  }

  // ── public pages ─────────────────────────────────────────
  if (!isApi) {
    if (pathname === '/platform' || pathname === '/platform/') {
      const who = session.readSession(req);
      return redirect(res, who.ok ? '/platform/app' : '/platform/login'), true;
    }
    if (AUTH_PAGES.has(pathname)) {
      const who = session.readSession(req);
      if (who.ok) return (redirect(res, '/platform/app'), true);
      if (pathname === '/platform/login') return (sendHtml(res, 200, views.loginPage()), true);
      if (pathname === '/platform/signup') {
        const current = releaseStatus();
        if (!current.available) return sendText(res,503,'Registration is unavailable until the legal documents are published.'), true;
        return sendHtml(res,200,views.signupPage(current.versions)), true;
      }
      if (pathname === '/platform/verify') {
        return sendHtml(res, 200, views.verifyPage({ email: String(url.searchParams.get('email') || '') })), true;
      }
      return sendHtml(res, 200, views.resetPage()), true;
    }
    if (['/platform/app', '/platform/app/', '/platform/review'].includes(pathname)) {
      const who = session.readSession(req);
      if (!who.ok) return (redirect(res, '/platform/login'), true);
      const consent = accounts.consentStatus(getAccount(who.accountId));
      if (!consent.available) return (sendText(res, 503, 'Legal publication unavailable'), true);
      if (!consent.ok || pathname === '/platform/review')
        return (sendHtml(res, 200, reviewPage(consent)), true);
      return (sendHtml(res, 200, views.appPage(consent.staffNotice)), true);
    }
    if (pathname.startsWith('/platform/') && TYPES[path.extname(pathname)]) {
      const name = path.basename(pathname);
      if (
        [
          'legal-review.js',
          'legal-operator.js',
          'app.js',
          'controls.js',
          'advisor-panel.js',
          'catalog-editor.js',
          'app.css',
          'auth.js',
          'reports.js',
          'reports.css',
          ...(billingEnabled() ? ['billing.js', 'billing.css', 'billing-money.js'] : []),
        ].includes(name)
      )
        return (serveStatic(res, path.join(PUBLIC, name)), true);
    }
    return sendHtml(res, 404, views.notFoundPage()), true;
  }

  // ── API ──────────────────────────────────────────────────
  maybeExpireTrials();

  // Unauthenticated endpoints. Rate limited by the accounts module itself.
  if (method === 'POST' && pathname === '/api/platform/signup') {
    const body = await readJsonBody(req);
    if (!body.ok) return (sendJson(res, body.status || 400, { error: body.error }), true);
    if (
      req.headers?.['sec-fetch-site'] === 'cross-site' ||
      !/^application\/json\b/i.test(req.headers?.['content-type'] || '') ||
      (req.headers.origin && req.headers.origin !== (platformPublicUrl() || new URL(url).origin))
    )
      return (sendJson(res, 403, { error: 'origin_required' }), true);
    if ('accountId' in body.body || 'slug' in body.body)
      return (sendJson(res, 400, { error: 'invalid_subject' }), true);
    const result = await accounts.signupStart({
      displayed: body.body.versions,
      userAgent: userAgent(req),
      email: body.body.email,
      terms: body.body.terms === true,
      privacy: body.body.privacy === true,
      ip,
    });
    return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
  }

  if (method === 'POST' && pathname === '/api/platform/signup/verify') {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
    const result = accounts.signupVerify({
      email: body.body.email,
      code: body.body.code,
      password: body.body.password,
      ip,
    });
    if (!result.ok) return sendJson(res, result.status || 400, result), true;
    const issued = session.issueSession(result.account.id);
    return (
      sendJson(
        res,
        200,
        { ok: true, account: accountPayload(result.account) },
        cookieHeaders(issued.cookies),
      ),
      true
    );
  }

  if (method === 'POST' && pathname === '/api/platform/login') {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
    const result = accounts.login({ email: body.body.email, password: body.body.password, ip });
    if (!result.ok) {
      recordAudit({ action: 'login_failed', ok: false });
      return (sendJson(res, result.status || 401, result), true);
    }
    const issued = session.issueSession(result.account.id);
    recordAudit({ action: 'login', accountId: result.account.id, ip });
    return (
      sendJson(
        res,
        200,
        { ok: true, account: accountPayload(result.account) },
        cookieHeaders(issued.cookies),
      ),
      true
    );
  }

  if (method === 'POST' && pathname === '/api/platform/password/forgot') {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
    const result = await accounts.passwordResetStart({ email: body.body.email, ip });
    return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
  }

  if (method === 'POST' && pathname === '/api/platform/password/reset') {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
    const result = accounts.passwordResetComplete({
      email: body.body.email,
      code: body.body.code,
      password: body.body.password,
    });
    if (result.ok) recordAudit({ action: 'password_reset', accountId: result.account.id, ip });
    return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
  }

  // Everything below needs a session.
  const who = session.readSession(req);
  if (!who.ok) return unauthenticated(res, !html&&!billingPage), true;
  const account = getAccount(who.accountId);
  if (!account || account.status !== 'active') {
    return (sendJson(res, 401, { error: 'unauthorised' }, cookieHeaders(session.clearCookies())), true);
  }
  const consent = accounts.consentStatus(account);
  const dpaRoute = /^\/api\/platform\/tenants\/[a-z0-9-]{2,40}\/legal\/dpa$/.test(pathname);
  if (
    !consent.ok &&
    !dpaRoute &&
    ![
      '/api/platform/logout',
      '/api/platform/account/accept',
      '/api/platform/account/export',
      '/api/platform/account/delete',
    ].includes(pathname)
  ) {
    if (html || billingPage) return (redirect(res, '/platform/review'), true);
    return (
      sendJson(res, 409, {
        error: 'consent_required',
        missing: consent.missing,
        dpaMissing: consent.dpaMissing,
        versions: consent.versions,
      }),
      true
    );
  }

  const general = rateLimit(`platform-api:${account.id}`, { max: 300, windowMs: 60000 });
  if (!general.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: general.retryAfter }), true;

  if (method !== 'GET' && method !== 'HEAD') {
    // Header token or same-origin; both are checked by the shared rule.
    if (!session.mutationAllowed(req, who, null)) {
      return sendJson(res, 403, { error: 'csrf' }), true;
    }
  }

  if (pathname === '/api/platform/account/accept' && method === 'POST') {
    await acceptLegal(req, res, { who });
    return true;
  }
  // ── account-level routes ─────────────────────────────────
  if (pathname === '/api/platform/me' && method === 'GET') {
    return (
      sendJson(res, 200, {
        account: accountPayload(account),
        tenants: tenantsForAccount(account.id).map(tenantPayload),
        plans: (billingEnabled()
          ? catalog().map((p) => ({ ...p, id: p.plan, trial_days: p.trialDays }))
          : listPlans()
        ).map((p) => ({ id: p.id, name: p.name, limits: p.limits })),
        templates: (await import('../src/services/templates.js')).listTemplates(),
        notifications: notificationsFor(account.id),
        consent: accounts.consentStatus(account),
      }),
      true
    );
  }

  if (pathname === '/api/platform/plans' && method === 'GET') {
    return (
      sendJson(res, 200, {
        plans: (billingEnabled()
          ? catalog().map((p) => ({ ...p, id: p.plan, trial_days: p.trialDays }))
          : listPlans()
        ).map((p) => ({ id: p.id, name: p.name, limits: p.limits, features: p.features, trial_days: p.trial_days })),
      }),
      true
    );
  }

  if (pathname === '/api/platform/logout' && method === 'POST') {
    session.revokeSession(who.sessionId);
    recordAudit({ action: 'logout', accountId: account.id, ip });
    return (sendJson(res, 200, { ok: true }, cookieHeaders(session.clearCookies())), true);
  }

  if (pathname === '/api/platform/account/export' && method === 'POST') {
    if ((dashboardEnabled()||billingEnabled()) && (!who.csrf || !safeEqual(req.headers['x-platform-csrf'] || '', who.csrf)))
      return (sendJson(res, 403, { error: 'csrf' }), true);
    if (!rateLimit(`account-export:${account.id}`, { max: 4, windowMs: 3600000 }).ok)
      return (sendJson(res, 429, { error: 'export_limit' }), true);
    const result = exportAccount(account.id);
    if (!result.ok) return sendJson(res, 404, result), true;
    recordAudit({ action: 'account_exported', accountId: account.id, ip });
    return sendJson(res, 200, result), true;
  }

  if (pathname === '/api/platform/account/delete' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
    if (billingEnabled() && (!who.csrf || !safeEqual(req.headers['x-platform-csrf'] || '', who.csrf)))
      return (sendJson(res, 403, { error: 'csrf' }), true);
    if (body.body.confirm !== 'DELETE') {
      return sendJson(res, 400, { error: 'confirm_required', message: 'Send {"confirm":"DELETE"} to delete.' }), true;
    }
    const fresh = getAccount(account.id);
    if (!exportTokenValid(fresh)) {
      return sendJson(res, 409, {
        error: 'export_first',
        message: 'Export your data first — deletion removes the assistant folders too.',
      }), true;
    }
    for (const tenant of tenantsForAccount(account.id).filter((t) => t.account_id === account.id)) {
      const deleted = await destroyTenant(tenant.slug, { accountId: account.id, ip });
      if (!deleted.ok) return sendJson(res, 503, deleted), true;
    }
    scrubAccount(account.id);
    recordAudit({ action: 'account_deleted' });
    return (sendJson(res, 200, { ok: true, deleted: true }, cookieHeaders(session.clearCookies())), true);
  }

  if (pathname === '/api/platform/notifications/read' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
    return sendJson(res, 200, markNotificationsRead(account.id, { ids: body.body.ids || null })), true;
  }

  if (pathname === '/api/platform/audit' && method === 'GET') {
    return sendJson(res, 200, { audit: recentAudit({ accountId: account.id, limit: 50 }) }), true;
  }

  if (pathname === '/api/platform/tenants' && method === 'POST') {
    const limited = rateLimit(`platform-create:${account.id}`, { max: 5, windowMs: 60 * 60000 });
    if (!limited.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: limited.retryAfter }), true;
    const body = await readJsonBody(req);
    if (!body.ok) return (sendJson(res, body.status || 400, { error: body.error }), true);
    const legal = releaseStatus(),
      hasDpa = 'dpa' in body.body;
    if ((legal.published || hasDpa) && !hasReceiptCsrf(req, who))
      return (sendJson(res, 403, { error: 'csrf' }), true);
    if (!sameActiveSubject(req, account.id) || 'accountId' in body.body || 'slug' in body.body)
      return (sendJson(res, 403, { error: 'invalid_subject' }), true);
    if (
      (legal.published || hasDpa) &&
      (body.body.dpa !== true || body.body.dpaVersion !== legal.versions.dpa)
    )
      return (sendJson(res, 409, { error: 'dpa_acceptance_required', version: legal.versions.dpa }), true);
    const { name, number, template = null, city = '', languages = null, hours = '' } = body.body;
    if (!String(name || '').trim()) return sendJson(res, 400, { error: 'name_required' }), true;

    const result = await provisionTenant({
      enforceLegacyLimit: true,
      dpaAcceptance: hasDpa
        ? { accepted: body.body.dpa, version: body.body.dpaVersion, ip, userAgent: userAgent(req) }
        : null,
      accountId: account.id,
      name: String(name).trim().slice(0, 120),
      number,
      template,
      city,
      languages,
      hours,
      ip,
    });
    if (!result.ok) return sendJson(res, result.status || (result.error === 'number_in_use' ? 409 : 400), result), true;

    // Postgres claims the trial in the final provisioning transaction. Keep the
    // legacy standalone SQLite provisioner unchanged: its HTTP route claims here.
    const trialing = billingEnabled()
      ? entitlementsFor(result.slug)?.state === 'trialing'
      : dialect() === 'postgres'
        ? !!result.tenant.trial_ends_at
        : claimTrial({ accountId: account.id, number }).trialing;
    if (!billingEnabled() && !trialing)
      run('UPDATE tenants SET trial_ends_at=NULL WHERE slug=?', [result.slug]);
    recordAudit({ action: 'tenant_created', accountId: account.id, tenant: result.slug, ip, detail: { trial: trialing } });
    const created = tenantsForAccount(account.id).find((t) => t.slug === result.slug);
    return sendJson(res, 201, {
      ok: true,
      slug: result.slug,
      tenant: created ? tenantPayload(created) : null,
      // Secrets are returned exactly once, at creation.
      secrets: result.secrets || [],
    }), true;
  }

  // ── per-tenant routes ────────────────────────────────────
  const tenantMatch = pathname.match(/^\/api\/platform\/tenants\/([a-z0-9-]{2,40})(\/.*)?$/);
  if (tenantMatch) {
    const slug = tenantMatch[1];
    const rest = tenantMatch[2] || '';
    const membership = tenantForAccount(account.id, slug);
    if (!membership) return sendJson(res, 404, { error: 'not_found' }), true;
    const owner = membership.member_role === 'owner';
    if (rest === '/legal/dpa' && method === 'POST') {
      if (!owner) return (sendJson(res, 403, { error: 'owner_only' }), true);
      await acceptLegal(req, res, { who, slug });
      return true;
    }
    if (rest === '/billing' || rest.startsWith('/billing/')) {
      await customerRoute(req, res, { slug, rest, html: billingPage, staffNotice: consent.staffNotice });
      return true;
    }
    if (rest.startsWith('/reports/')) {
      await reportRoute(req, res, url, {
        slug,
        rest,
        owner,
        html,
        accountId: account.id,
        who,
        ip,
        staffNotice: consent.staffNotice,
      });
      return true;
    }
    if (!owner && method !== 'GET') return (sendJson(res, 403, { error: 'owner_only' }), true);
    // A queued request can outlive a role change or tenant deletion. Check
    // again inside the per-worker lock, immediately before the mutation.
    const applyOwnerChange = (change) => keys.applyToWorker(slug, () => {
      const current = tenantForAccount(account.id, slug);
      if (!current) return { ok: false, status: 404, error: 'not_found' };
      if (current.member_role !== 'owner') return { ok: false, status: 403, error: 'owner_only' };
      return change();
    });

    if (rest === '' && method === 'GET') {
      const state = wizardState(slug, account.id);
      if (!state.ok) return sendJson(res, state.status || 404, state), true;
      try {
        if (!dashboardEnabled()) await ingestJournal({ slug });
      } catch {
        /* no journal is normal */
      }
      return (
        sendJson(res, 200, {
          ...state,
          ...(billingEnabled() ? { billing: true, billingBanner: billingBanner(entitlementsFor(slug)) } : {}),
          reports: dashboardEnabled(),
          ...onboardingState(slug),
          usage: usageSummary(slug),
          plans: (billingEnabled()
            ? catalog().map((p) => ({ ...p, id: p.plan, trial_days: p.trialDays }))
            : listPlans()
          ).map((p) => ({ id: p.id, name: p.name, limits: p.limits })),
          entitlements: { plan: planForTenant(slug)?.plan },
        }),
        true
      );
    }

    if (rest === '/advisor' && method === 'POST') {
      if (!who.csrf || !safeEqual(req.headers['x-platform-csrf'] || '', who.csrf))
        return (sendJson(res, 403, { error: 'csrf' }), true);
      if (!rateLimit(`advisor:${account.id}:${slug}`, { max: 30, windowMs: 60000 }).ok)
        return (sendJson(res, 429, { error: 'rate_limit' }), true);
      const body = await readJsonBody(req, { limit: 4096 });
      if (!body.ok) return (sendJson(res, body.status || 400, { error: 'bad_json' }), true);
      const stillOwner = () => session.readSession(req).accountId === account.id &&
        tenantForAccount(account.id, slug)?.member_role === 'owner';
      if (!stillOwner()) return (sendJson(res, 403, { error: 'owner_only' }), true);
      const { workerAdvisor } = await import('./advisor.js');
      const result = await workerAdvisor(slug, body.body);
      if (!stillOwner()) return (sendJson(res, 403, { error: 'owner_only' }), true);
      return (sendJson(res, result.status, result), true);
    }
    // Payments review, read-only. In mounted mode the bot writes a small
    // counts-only snapshot into the tenant's data folder; in hosted mode there
    // is no shared filesystem, so the answer says so instead of pretending.
    if (rest === '/payments' && method === 'GET') {
      if (!owner) return (sendJson(res, 403, { error: 'owner_only' }), true);
      if (dashboardEnabled()) {
        const r = get('SELECT current FROM r_state WHERE slug=?', [slug]);
        return (
          sendJson(res, 200, { ok: true, available: !!r, summary: r ? JSON.parse(r.current).payments : null }),
          true
        );
      }
      const { readPaymentsSnapshot } = await import('../src/services/paymentReview.js');
      const root = process.env.TENANTS_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tenants');
      const dir = path.join(root, slug, 'data');
      const snapshot = readPaymentsSnapshot(dir);
      return sendJson(res, 200, {
        ok: true,
        slug,
        available: Boolean(snapshot),
        summary: snapshot,
        hint: snapshot ? null : 'Payments review lives in the bot. The platform reads a counts-only snapshot when it shares the filesystem (mounted mode).',
      }), true;
    }

    if (rest === '/provision' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return (sendJson(res, 400, { error: 'bad_json' }), true);
      const result = await retryProvisioning(slug, { accountId: account.id, ip, number: body.body.number });
      return sendJson(res, result.ok ? 200 : 400, result), true;
    }

    const wizardMatch = rest.match(/^\/wizard\/(\d+)$/);
    if (wizardMatch && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const save = () => saveStep(slug, account.id, { step: wizardMatch[1], patch: body.body.patch || {} });
      const result = Number(wizardMatch[1]) <= 5 && Object.keys(body.body.patch || {}).length
        ? await applyOwnerChange(save) : save();
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/documents' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const limitedUpload = rateLimit(`platform-upload:${account.id}:${slug}`, { max: 20, windowMs: 60 * 60000 });
      if (!limitedUpload.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: limitedUpload.retryAfter }), true;
      const raw = await readRawBody(req, { limit: tenantImportBudget(slug).bytes });
      if (!raw.ok) return sendJson(res, raw.status || 400, { error: raw.error }), true;
      const name = String(req.headers['x-file-name'] || 'document.pdf').slice(0, 120);
      const result = await addDocument(slug, account.id, { name, buffer: raw.buffer });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/test-chat' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const limitedChat = rateLimit(`platform-testchat:${account.id}:${slug}`, { max: 30, windowMs: 60 * 60000 });
      if (!limitedChat.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: limitedChat.retryAfter }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await sandboxChat(slug, account.id, { text: body.body.text });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/go-live' && method === 'POST') {
      // The checklist is the gate: a half-configured assistant must never start
      // answering real customers because a button was pressed.
      const result = await goLive(slug, account.id, { ip });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/onboarding' && method === 'GET') {
      const result = onboardingState(slug, account.id);
      return sendJson(res, result.ok ? 200 : result.status || 404, result), true;
    }

    if (rest === '/checklist' && method === 'GET') {
      return sendJson(res, 200, checklist(slug)), true;
    }

    if (rest === '/connection' && method === 'GET') {
      const result = connectionCard(slug);
      return sendJson(res, result.ok ? 200 : 404, result), true;
    }

    if (rest === '/pause' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await pauseTenant(slug, account.id, { reason: body.body.reason || 'owner', ip });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/resume' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const result = await goLive(slug, account.id, { resume: true, ip });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    // ── keys ────────────────────────────────────────────────
    if (rest === '/keys' && method === 'GET') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      return sendJson(res, 200, keys.keyScreen(slug)), true;
    }

    if (rest === '/keys' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const limitedKeys = rateLimit(`platform-key-add:${account.id}:${slug}`, { max: 10, windowMs: 60 * 60000 });
      if (!limitedKeys.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: limitedKeys.retryAfter }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => keys.addKey({
        slug,
        accountId: account.id,
        provider: body.body.provider,
        key: body.body.key,
        ip,
      }));
      return sendJson(res, result.ok ? 201 : result.status || 400, result), true;
    }

    if (rest === '/keys/test' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await keys.testKey({
        slug, accountId: account.id, provider: body.body.provider, key: body.body.key,
      });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/keys/source' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => keys.setKeySource(slug, body.body.source, { accountId: account.id, ip }));
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    const keyRoute = rest.match(/^\/keys\/([A-Za-z0-9_-]{4,40})\/(test|revoke|rotate)$/);
    if (keyRoute && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const [, keyId, action] = keyRoute;
      if (action === 'test') {
        const result = await keys.testKey({ slug, accountId: account.id, keyId });
        return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
      }
      if (action === 'revoke') {
        const result = await applyOwnerChange(() => keys.revokeKey({ slug, keyId, accountId: account.id, ip }));
        return sendJson(res, result.ok ? 200 : result.status || 404, result), true;
      }
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => keys.replaceKey({ slug, keyId, key: body.body.key, accountId: account.id, ip }));
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/model' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => keys.setModel({
        slug,
        provider: body.body.provider,
        model: body.body.model,
        override: body.body.override === true,
        accountId: account.id,
        ip,
      }));
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/compatibility' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const limitedCompat = rateLimit(`platform-compat:${account.id}:${slug}`, { max: 3, windowMs: 60 * 60000 });
      if (!limitedCompat.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: limitedCompat.retryAfter }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      let result = await keys.runCompatibility({
        slug,
        accountId: account.id,
        consent: body.body.consent === true,
        provider: body.body.provider || null,
        model: body.body.model || null,
        ip,
      });
      if (result.ok && result.blocked) result = await keys.applyToWorker(slug, () => result);
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    // ── settings ────────────────────────────────────────────
    if (rest === '/settings' && method === 'GET') {
      if (!owner) return (sendJson(res, 403, { error: 'owner_only' }), true);
      return sendJson(res, 200, readSettings(slug)), true;
    }

    if (rest === '/settings' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const limitedSettings = rateLimit(`platform-settings:${account.id}:${slug}`, { max: 60, windowMs: 10 * 60000 });
      if (!limitedSettings.ok) return sendJson(res, 429, { error: 'too_many_requests', retryAfter: limitedSettings.retryAfter }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => applySettings({
        slug, accountId: account.id, patch: body.body.patch || {}, ip,
      }));
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/settings/undo' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => undoSettings({ slug, accountId: account.id, token: body.body.token || null, ip }));
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/connect/start' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      if (!rateLimit(`platform-link:${slug}`, { max: 5, windowMs: 60000 }).ok) return sendJson(res, 429, { error: 'too_many_requests' }), true;
      const result = await keys.withWorker(slug, async () => {
        const t = tenantForAccount(account.id, slug);
        if (t?.member_role !== 'owner' || t.status !== 'provisioned') return { ok: false, error: 'not_ready' };
        return keys.deliverKeysAtStart(slug, { start: true, linkOnly: true });
      });
      return sendJson(res, result.ok ? 200 : 409, result), true;
    }

    if (rest === '/status' && method === 'GET') {
      const result = await linkStatus(slug);
      return sendJson(res, result.ok ? 200 : 404, result), true;
    }

    if (rest === '/qr' && method === 'GET') {
      const result = await qrFor(slug, { accountId: account.id, ip });
      return sendJson(res, result.ok ? 200 : result.status || 404, result, { 'Cache-Control': 'no-store, private' }), true;
    }

    if (rest === '/pairing' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await requestPairingCode(slug, { accountId: account.id, number: body.body.number || null, ip });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/pairing/code' && method === 'GET') {
      const result = await pairingCode(slug, { accountId: account.id });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/disconnect' && method === 'POST') {
      const result = await disconnect(slug, { accountId: account.id, ip });
      return sendJson(res, result.ok ? 200 : result.status || 400, result), true;
    }

    if (rest === '/plan' && method === 'POST') {
      if (billingEnabled()) return (sendJson(res, 403, { error: 'billing_operator_required' }), true);
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      if (account.role !== 'admin') {
        return sendJson(res, 403, {
          error: 'admin_only',
          message: 'Plans are assigned by the platform owner. Contact support to change yours.',
        }), true;
      }
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      const result = await applyOwnerChange(() => assignPlan({ slug, planId: body.body.planId, accountId: account.id, ip }));
      return sendJson(res, result.ok ? 200 : 400, result), true;
    }

    if (rest === '/members' && method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner_only' }), true;
      const body = await readJsonBody(req);
      if (!body.ok) return sendJson(res, body.status || 400, { error: body.error }), true;
      if (
        billingEnabled() &&
        (!session.readSession(req).ok || tenantForAccount(account.id, slug)?.member_role !== 'owner')
      )
        return (sendJson(res, 403, { error: 'owner_only' }), true);
      const target = accounts.findByEmail(body.body.email);
      const role = body.body.role === 'owner' ? 'owner' : 'staff';
      if (!target || target.status !== 'active') {
        return sendJson(res, 404, {
          error: 'no_account',
          message: 'That person needs a platform account first — then you can give them view access.',
        }), true;
      }
      // Adding the same person twice used to reach the database and come back as
      // a UNIQUE-constraint 500; and there was no way to change a role at all.
      // One row per person, written once and updated after that.
      const existingMember = get('SELECT role FROM memberships WHERE account_id = ? AND slug = ?', [target.id, slug]);
      if (billingEnabled() && !existingMember) {
        const e = entitlementsFor(slug),
          used = get('SELECT count(*) n FROM memberships WHERE slug=?', [slug]).n - 1;
        if (!e?.canRun || used >= e.limits.team_members) {
          warnLimit(slug, 'team_members');
          return (sendJson(res, 409, { error: 'team_plan_limit' }), true);
        }
      }
      const before = existingMember?.role || null;
      if (before === role) {
        return sendJson(res, 200, { ok: true, role, changed: false }), true;
      }
      if (before === 'owner' && role !== 'owner') {
        // An assistant with no owner is an assistant nobody can manage.
        const owners = all('SELECT account_id FROM memberships WHERE slug = ? AND role = ?', [slug, 'owner']);
        if (owners.filter((row) => row.account_id !== target.id).length === 0) {
          return sendJson(res, 409, {
            error: 'last_owner',
            message: 'Add another owner before changing this one — somebody has to be able to manage the assistant.',
          }), true;
        }
      }
      if (existingMember) {
        run('UPDATE memberships SET role = ? WHERE account_id = ? AND slug = ?', [role, target.id, slug]);
      } else {
        run(
          'INSERT INTO memberships (account_id, slug, role, created_at) VALUES (?, ?, ?, ?)',
          [target.id, slug, role, new Date().toISOString()],
        );
      }
      recordAudit({
        action: existingMember ? 'member_role_changed' : 'member_added',
        accountId: account.id,
        tenant: slug,
        ip,
        detail: { role, before },
      });
      return sendJson(res, 200, { ok: true, role, changed: true, before }), true;
    }

    if (rest === '/usage' && method === 'GET') {
      return sendJson(res, 200, { usage: usageSummary(slug), plan: planForTenant(slug)?.plan || null }), true;
    }

    return sendJson(res, 404, { error: 'not_found' }), true;
  }

  return sendJson(res, 404, { error: 'not_found' }), true;
}

/** Cloud API webhook URL for a tenant slug (also used by the UI). */
export function webhookUrlFor(slug) {
  const base = platformPublicUrl();
  return base ? `${base}/webhook/${slug}` : null;
}

export default { handlePlatformRoute, webhookUrlFor };