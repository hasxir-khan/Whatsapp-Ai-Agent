import { safeEqual } from '../../src/services/adminPanel.js';
import { operatorAuthorised, operatorSession } from '../operatorAuth.js';
import { sendHtml, sendJson, readJsonBody } from '../http.js';
import { page, esc } from '../views.js';
import { publicFacts, editFacts, checksum, proposal, publish, need, legalDoctor } from './store.js';
export async function legalOperator(req, res, pathname) {
  const session = operatorAuthorised(req, res);
  if (!session) return;
  if (!session.mfa) return sendJson(res, 403, { error: 'operator_totp_required' });
  try {
    if (pathname === '/platform/operator/legal' && req.method === 'GET') {
      const facts = publicFacts(),
        doctor = legalDoctor();
      return sendHtml(
        res,
        200,
        page({
          title: 'Legal publications',
          body: `<main class="wrap"><a href="/platform/operator">Operations</a><h1>Legal publications</h1><p>Templates, not legal advice. All fields below are PUBLIC. Never paste keys, account details or customer content. Have counsel review the complete release.</p><p>Effective version: ${esc(doctor.version || 'None')}.</p><ul>${doctor.warnings.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><form method="post" id="legal-facts" data-base="${checksum(facts)}" data-csrf="${esc(session.csrf)}"><h2>Public facts</h2>${Object.entries(
            facts,
          )
            .map(
              ([k, v]) =>
                `<label>${k}<input name="${k}" maxlength="420" value="${esc(v.startsWith('[[') ? '' : v)}" placeholder="[[${k}]]"></label>`,
            )
            .join(
              '',
            )}<button>Save draft facts</button></form><form method="post" id="publication"><h2>Preview a release</h2><label>Effective date (UTC)<input name="effective_on" type="date" required></label><label>Changelog (required)<textarea name="changelog" maxlength="420" required></textarea></label><label><input name="material" type="checkbox" checked> Material change: require fresh acceptance</label><button>Compare with previous version</button></form><section aria-labelledby="diff-title"><h2 id="diff-title">Release diff</h2><pre id="diff"></pre></section><button disabled id="publish">Publish reviewed version</button><p id="legal-notice" role="status"></p></main>`,
          script: '<script defer src="/platform/legal-operator.js"></script>',
        }),
      );
    }
    need(req.method === 'POST', 'method_not_allowed', 405);
    need(safeEqual(req.headers['x-operator-csrf'] || '', session.csrf), 'csrf', 403);
    const b = await readJsonBody(req, { limit: 16000 });
    need(b.ok, 'invalid_body');
    need(operatorSession(req) === session, 'operator_auth_required', 401);
    const cmd = pathname.replace('/api/platform/operator/legal/', '');
    if (cmd === 'facts') return sendJson(res, 200, editFacts(b.body.facts, b.body.base));
    if (cmd === 'preview') {
      const p = proposal(b.body);
      return sendJson(res, 200, {
        version: p.release.version,
        digest: p.digest,
        diff: p.diff,
        unresolved: p.unresolved,
      });
    }
    if (cmd === 'publish') return sendJson(res, 201, publish(b.body));
    need(false, 'not_found', 404);
  } catch (e) {
    return sendJson(res, e.legalStatus || 500, {
      error: e.legalStatus ? e.message : 'legal_operation_unavailable',
    });
  }
}
