import { get } from './db.js';
import { billingEnabled } from './env.js';
import { planForTenant } from './plans.js';
import { getTenantSecret } from './provisioning.js';
// Resolve the destination from the authenticated membership, never from browser
// input. A stopped/detached worker is unavailable, not a second SQLite writer.
function entitled(slug) {
  const plan = planForTenant(slug)?.plan;
  return plan?.features?.includes('advisor') && (!billingEnabled() || plan.canRun === true);
}
export async function workerAdvisor(slug, body) {
  if (!entitled(slug)) return { status: 403, error: 'not_entitled' };
  const port = Number(get('SELECT port FROM tenants WHERE slug=?', [slug])?.port),
    token = getTenantSecret(slug, 'DASHBOARD_TOKEN');
  if (Number.isInteger(port) && port > 0 && port <= 65535 && token)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/advisor`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-advisor-tenant': slug,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      if ([200, 400, 404, 409, 429].includes(r.status)) {
        const data = await r.json();
        if (!entitled(slug)) return { status: 403, error: 'not_entitled' };
        return { status: r.status, text: data.text, actions: data.actions, error: data.error };
      }
    } catch {
      /* never forward provider or network error bodies */
    }
  return { status: 503, error: 'worker_offline' };
}
