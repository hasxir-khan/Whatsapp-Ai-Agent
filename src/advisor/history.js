// Use the Brain's proposal ids and decision trail. Numbered actions are a
// snapshot, not a fresh ranking at button-click time. All payloads are business
// aggregates/menu keys; no questions, chat bodies, phone numbers or recipients.
import * as db from '../utils/db.js';
import { config } from '../config/env.js';
import { featureOn } from '../services/profile.js';
import { recordDecision } from '../services/reasoning.js';
import {
  experimentResult,
  getExperiment,
  recordSend,
  recordOutcome,
  variantFor,
} from '../services/experiments.js';
import { tr } from './copy.js';
const tenant = () => config.tenant?.slug || null;
const activeKey = 'advisor.current';
export const active = () => featureOn('advisor') && Array.isArray(db.getSetting(activeKey));
export function clearAdvisorSelection() {
  if (Array.isArray(db.getSetting(activeKey))) db.setSetting(activeKey, false);
}
export function remember(plan, { now = new Date() } = {}) {
  const ids = [];
  db.run("UPDATE brain_proposals SET status='stale' WHERE tenant IS ? AND status='proposed'", [tenant()]);
  for (const a of plan.actions || []) {
    const payload = {
      key: a.key,
      intent: plan.intent,
      lang: plan.lang,
      draft: a.draft,
      metric: a.metric,
      book: plan.book?.ref || null,
    };
    db.run(
      "INSERT INTO brain_proposals(tenant,kind,title,detail,payload,status,created_at) VALUES(?,'advisor',?,?,?,'proposed',?)",
      [tenant(), a.title, a.why, JSON.stringify(payload), now.toISOString()],
    );
    const id = db.get('SELECT last_insert_rowid() AS id').id;
    ids.push(id);
    a.id = id;
    recordDecision({
      kind: 'advisor',
      action: 'recommended:' + a.key,
      rationale: a.why,
      payload: { proposalId: id, metric: a.metric, book: payload.book },
      now,
    });
  }
  db.setSetting(activeKey, ids);
  db.setSetting('advisor.detail', plan.details || plan.text);
}
export function advisorAction(n, { prepare = false, expectedId = null, now = new Date() } = {}) {
  const ids = active() && db.getSetting(activeKey),
    id = ids && ids[n - 1];
  const row =
    Number.isSafeInteger(n) &&
    id &&
    db.get(
      "SELECT * FROM brain_proposals WHERE id=? AND tenant IS ? AND kind='advisor' AND status IN ('proposed','drafted')",
      [id, tenant()],
    );
  if (!row || (expectedId !== null && expectedId !== id))
    return { ok: false, text: 'No current advisor action at that number. Refresh the suggestions.' };
  const p = JSON.parse(row.payload),
    t = (k) => tr(p.lang, k);
  if (!prepare)
    return { ok: true, text: `ESTIMATE · ${row.title}\n${row.detail}\nESTIMATE · ${t('proposed')} .do ${n}` };
  if (row.status !== 'drafted') {
    db.run("UPDATE brain_proposals SET status='drafted',decided_at=? WHERE id=?", [now.toISOString(), id]);
    recordDecision({
      kind: 'advisor',
      action: 'prepared:' + p.key,
      rationale: t('proposed'),
      payload: { proposalId: id },
      outcome: 'drafted',
      now,
    });
  }
  db.setSetting('advisor.prepared', id);
  return {
    ok: true,
    text: `ESTIMATE · ${t('proposed')}\n${p.draft}\nESTIMATE · ${t('experiment')}\n.experiment new followup "${t('vA')}" | "${t('vB')}"`,
  };
}
// Link ONLY the exact preview the owner subsequently chose to start. Merely
// reading advice or preparing a draft never creates an experiment or a send.
export function linkExperiment(e, now) {
  if (!active() || !e) return;
  const id = db.getSetting('advisor.prepared');
  if (!db.getSetting(activeKey).includes(id)) return;
  const row =
    id &&
    db.get(
      "SELECT payload FROM brain_proposals WHERE tenant IS ? AND id=? AND kind='advisor' AND status='drafted'",
      [tenant(), id],
    );
  if (!row) return;
  const p = JSON.parse(row.payload);
  if (e.kind !== 'followup' || e.variant_a !== tr(p.lang, 'vA') || e.variant_b !== tr(p.lang, 'vB')) return;
  db.setSetting('advisor.prepared', false);
  db.setSetting('advisor.experiment.' + p.intent, { id: e.id, proposalId: id });
  recordDecision({
    kind: 'advisor',
    action: 'experiment_started',
    rationale: 'Owner started the prepared comparison.',
    payload: { proposalId: id, experimentId: e.id },
    outcome: 'started',
    now,
  });
}
export function recall(intent, now, { measure = true } = {}) {
  const link = db.getSetting('advisor.experiment.' + intent);
  if (!link) return null;
  const experiment = getExperiment(link.id);
  if (!experiment) return null;
  if (!measure || experiment.status !== 'running') return link.last || null;
  // Passive measurement only. Match a real, manually sent variant and a later
  // inbound message. Never manufacture exposures for a prepared/unsent draft.
  const end = new Date(Math.min(+now, Date.parse(experiment.created_at) + 7 * 86400000)).toISOString();
  const exposures = db.all(
    `SELECT m.number,min(m.created_at) at,CASE WHEN m.content=? THEN 'a' ELSE 'b' END arm
    FROM messages m WHERE m.role='owner' AND m.content IN (?,?) AND m.created_at>=? AND m.created_at<?
    AND (SELECT e.type FROM events e WHERE e.type IN ('growth_optin','growth_optout')
         AND e.number=m.number AND e.created_at<=m.created_at ORDER BY e.created_at DESC,e.id DESC LIMIT 1)='growth_optin'
    GROUP BY m.number,arm`,
    [experiment.variant_a, experiment.variant_a, experiment.variant_b, experiment.created_at, end],
  );
  for (const x of exposures) {
    if (db.isOptedOut(x.number) || variantFor(x.number, link.id) !== x.arm) continue;
    recordSend({ experimentId: link.id, number: x.number, variant: x.arm, now: new Date(x.at) });
    if (
      db.get(
        "SELECT 1 FROM messages WHERE number=? AND role='user' AND created_at>? AND created_at<? LIMIT 1",
        [x.number, x.at, end],
      )
    )
      recordOutcome({ experimentId: link.id, number: x.number, outcome: 'replied' });
  }
  const r = experimentResult(link.id);
  if (!r.ok) return null;
  const { a, b } = r.arms;
  // Absence of observations is NOT an outcome. Repeated readings are idempotent.
  if (!a.sent && !b.sent) return null;
  const result = { a: [a.replied, a.sent], b: [b.replied, b.sent], verdict: r.verdict };
  if (JSON.stringify(result) !== JSON.stringify(link.last)) {
    recordDecision({
      kind: 'advisor',
      action: 'measured',
      rationale: 'Observed replies / sends by arm; not a sales forecast.',
      payload: { proposalId: link.proposalId, experimentId: link.id, ...result },
      outcome: r.verdict,
      now,
    });
    db.setSetting('advisor.experiment.' + intent, { ...link, last: result });
  }
  return result;
}
