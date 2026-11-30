import { billingTransaction } from '../db.js';
import { getAccount, recordConsent } from '../accounts.js';
import { tenantForAccount } from '../provisioning.js';
import { readSession } from '../session.js';
import { safeEqual } from '../../src/services/adminPanel.js';
import { clientIp, userAgent, readJsonBody, sendJson } from '../http.js';
import { recordAudit } from '../audit.js';
import { releaseStatus, saveReceipt } from './store.js';

export const hasReceiptCsrf = (req, who) =>
  !!who.csrf && safeEqual(req.headers['x-platform-csrf'] || '', who.csrf);
export const sameActiveSubject = (req, id) =>
  readSession(req).accountId === id && getAccount(id)?.status === 'active';

// The subject never comes from the form. Body reads yield: re-check identity,
// ownership and the effective version under the writer lock, not just at routing.
export async function acceptLegal(req, res, { who, slug = null }) {
  if (!hasReceiptCsrf(req, who)) return sendJson(res, 403, { error: 'csrf' });
  const parsed = await readJsonBody(req, { limit: 2048 });
  const form = parsed.body;
  const allowed = slug ? ['accepted', 'version'] : ['terms', 'privacy', 'versions'];
  if (
    !parsed.ok ||
    Object.keys(form).some((k) => !allowed.includes(k)) ||
    (slug ? form.accepted !== true : form.terms !== true || form.privacy !== true)
  )
    return sendJson(res, 400, { error: 'explicit_acceptance_required' });
  const id = who.accountId,
    client = { ip: clientIp(req), userAgent: userAgent(req) };
  const r = billingTransaction(() => {
    if (!sameActiveSubject(req, id)) return { ok: false, status: 401, error: 'unauthorised' };
    if (!slug) return recordConsent(id, { displayed: form.versions || {}, ...client });
    const role = tenantForAccount(id, slug)?.member_role;
    if (role !== 'owner')
      return { ok: false, status: role ? 403 : 404, error: role ? 'owner_only' : 'not_found' };
    const status = releaseStatus();
    if (!status.available) return { ok: false, status: 503, error: 'legal_unavailable' };
    if (form.version !== status.versions.dpa)
      return { ok: false, status: 409, error: 'review_current_versions' };
    saveReceipt({ accountId: id, slug, kind: 'dpa', status, now: Date.now(), ...client });
    recordAudit({ accountId: id, tenant: slug, action: 'dpa_accepted' });
    return { ok: true, version: form.version };
  });
  return sendJson(res, r.ok ? 200 : r.status, r);
}
