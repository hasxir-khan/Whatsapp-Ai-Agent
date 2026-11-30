import { createHash, createHmac, randomUUID } from 'node:crypto';
import { all, run, billingTransaction as durable } from '../db.js';
import { billingEnabled, CONSENT, platformSecret, trialDays } from '../env.js';
import { defaults } from '../billing/catalog.js';
import { PLAN_SEEDS } from '../schema.js';
import { activeMailer } from '../mailer.js';
import { PROVIDERS } from '../models.js';
import { retentionDays as messageDays, outboundWindowHours } from '../../src/utils/dbPolicy.js';
import { retention } from '../../src/utils/dbSnapshots.js';
import { config } from '../../src/config/env.js';
import { recordAudit } from '../audit.js';
import { inventory } from './cookies.js';
import { marketingConfig } from './marketing-config.js';
import { factKeys, marker, locales, titles } from './templates.js';

const canonical = (v) =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical(v[k])]),
        )
      : v;
export const checksum = (v) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(v)))
    .digest('hex');
const day = (now) => new Date(now).toISOString().slice(0, 10);
export const production = () => process.env.NODE_ENV?.toLowerCase() === 'production';
export function placeholders(value) {
  const found = new Set();
  function visit(v) {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/\[\[[^\[\]]*\]\]/g)) found.add(m[0]);
    } else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  }
  visit(value);
  return [...found].sort();
}
export function need(ok, code, status = 400) {
  if (!ok) throw Object.assign(new Error(code), { legalStatus: status });
}
// These fields are PUBLIC. Refuse markup, URLs/connection strings, tokens,
// multiline dumps and unknown keys instead of trying to redact a secret later.
const containsCredential = (v) =>
  Object.entries(process.env).some(
    ([k, s]) =>
      /(?:_TOKEN|_SECRET|_PASSWORD|_API_KEY(?:_\d+)?|DATABASE_URL)$/.test(k) &&
      s?.length >= 8 &&
      v.toLowerCase().includes(s.toLowerCase()),
  );
const publicText = (v) =>
  typeof v === 'string' &&
  v.length <= 420 &&
  !containsCredential(v) &&
  !/[<>\x00-\x1f\x7f]|:\/\/|(?:bearer\s|-----BEGIN |\b(?:sk[-_]|gsk_|AIza|eyJ)[\w.-]{8,})|[\w+/=-]{60,}/i.test(
    v,
  );
function validFact(k, v) {
  return (
    publicText(v) &&
    (!['CONTACT_EMAIL', 'PRIVACY_CONTACT'].includes(k) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))
  );
}
export function publicFacts(q = all) {
  const stored = JSON.parse(q('SELECT facts FROM legal_config WHERE id=1')[0]?.facts || '{}');
  return Object.fromEntries(
    factKeys.map((k) => {
      const v = stored[k] ?? process.env['PLATFORM_LEGAL_' + k];
      return [k, v && validFact(k, v) && v.trim() ? v.trim() : marker(k)];
    }),
  );
}
export function editFacts(input, base) {
  need(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).every((k) => factKeys.includes(k)),
    'invalid_public_facts',
  );
  const patch = {};
  for (const [k, v] of Object.entries(input)) {
    need(v === '' || validFact(k, v), 'invalid_public_fact');
    patch[k] = v.trim();
  }
  return durable(() => {
    const old = publicFacts();
    need(base === checksum(old), 'draft_changed', 409);
    const stored = JSON.parse(all('SELECT facts FROM legal_config WHERE id=1')[0]?.facts || '{}');
    run('INSERT INTO legal_config(id,facts) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET facts=excluded.facts', [
      JSON.stringify({ ...stored, ...patch }),
    ]);
    recordAudit({ action: 'legal_facts_edited' });
    return { ok: true };
  });
}
export function settingsClaims(f, q = all) {
  const cfg = { ...defaults, ...JSON.parse(q('SELECT value FROM b_config WHERE id=1')[0]?.value || '{}') };
  const plan = JSON.parse(
    q("SELECT spec FROM b_plan WHERE plan='free' ORDER BY revision DESC LIMIT 1")[0]?.spec || '{}',
  );
  const legacy =
    q("SELECT trial_days FROM plans WHERE id='free'")[0]?.trial_days ??
    PLAN_SEEDS.find((p) => p.id === 'free').trial_days;
  const bill = billingEnabled(),
    m = marketingConfig(),
    email = activeMailer().mode;
  const processors = [
    ['Hosting', `${f.HOSTING_PROVIDER} — hosts the service and its storage.`],
    [
      'WhatsApp / Meta',
      'Messaging platform used to exchange business messages. The linked-device client and the official Cloud API are different transports. Check the terms and data roles for the transport in use.',
    ],
  ];
  if (email !== 'file')
    processors.push(['Email delivery', `${f.EMAIL_PROVIDER} — account, security and transactional mail.`]);
  else processors.push(['Email delivery', 'Local file outbox; no external delivery by this adapter.']);
  if (process.env.PLATFORM_DB === 'postgres')
    processors.push(['Platform database', `${f.DATABASE_PROVIDER} — PostgreSQL control-plane records.`]);
  else
    processors.push([
      'Platform database',
      'SQLite in installation storage; no separate managed platform database configured.',
    ]);
  for (const p of PROVIDERS)
    processors.push([
      p.label,
      'Conditional BYOK inference recipient, only if chosen by the customer; provider terms apply.',
    ]);
  if (config.tts.mode !== 'off')
    for (const id of new Set(config.tts.providers))
      if (['edge', 'groq'].includes(id))
        processors.push([
          id === 'edge' ? 'Microsoft Edge speech' : 'Groq speech',
          'Conditional speech synthesis when enabled for the assistant.',
        ]);
  if (m.enabled)
    processors.push([
      'Google Analytics',
      'Optional marketing measurement, only with analytics consent; not a customer dashboard integration.',
    ]);
  return {
    billing: bill,
    trial: bill ? (plan.trialDays ?? Math.min(90, Math.floor(trialDays()))) : Number(legacy) || trialDays(),
    grace: cfg.graceDays,
    retention: cfg.retentionDays,
    wait: cfg.deleteWaitDays,
    proof: cfg.proofDays,
    backupDays: retention(),
    messageDays: messageDays(null),
    retryHours: outboundWindowHours(),
    taxBps: cfg.taxBps,
    retainAccounting: cfg.retainAccounting,
    methods: cfg.methods.map((m) => (publicText(m.method) ? m.method : marker('PAYMENT_METHOD_LABEL'))),
    analytics: m.enabled,
    cookies: inventory(m.enabled, m.id),
    processors,
  };
}
const hydrate = (r) =>
  r ? { ...r, documents: JSON.parse(r.documents), claims: JSON.parse(r.claims) } : null;
export const active = (now = Date.now(), q = all) =>
  hydrate(
    q('SELECT * FROM legal_releases WHERE effective_on<=? ORDER BY revision DESC LIMIT 1', [day(now)])[0],
  );
export const byVersion = (v) => hydrate(all('SELECT * FROM legal_releases WHERE version=?', [v])[0]);
const latest = (q = all) => hydrate(q('SELECT * FROM legal_releases ORDER BY revision DESC LIMIT 1')[0]);
export function draft(q = all) {
  const facts = publicFacts(q),
    claims = settingsClaims(facts, q);
  return {
    facts,
    claims,
    documents: Object.fromEntries(
      Object.entries(locales).map(([locale, build]) => [locale, build(facts, claims)]),
    ),
  };
}
export function proposal(input, now = Date.now()) {
  const { effective_on, changelog, material } = input;
  need(
    /^\d{4}-\d\d-\d\d$/.test(effective_on) &&
      Number.isFinite(Date.parse(effective_on)) &&
      day(effective_on) === effective_on &&
      effective_on >= day(now),
    'effective_date_today_or_later',
  );
  need(publicText(changelog) && changelog.trim().length >= 5, 'changelog_required');
  need(typeof material === 'boolean', 'material_decision_required');
  const prev = latest(),
    { claims, documents } = draft(),
    revision = (prev?.revision || 0) + 1,
    version = 'v' + revision;
  need(!prev || effective_on >= prev.effective_on, 'effective_dates_must_be_ordered');
  const release = {
    revision,
    version,
    effective_on,
    changelog: changelog.trim(),
    material_version: material || !prev ? version : prev.material_version,
    claims,
    documents,
  };
  const diff = Object.keys(titles).flatMap((k) => {
    const before = prev?.documents.en[k] || [],
      after = documents.en[k];
    return checksum(before) === checksum(after) ? [] : [{ document: k, before, after }];
  });
  return { release, diff, digest: checksum(release), unresolved: placeholders(release) };
}
export function publish(input, now = Date.now()) {
  return durable(() => {
    const p = proposal(input, now),
      r = p.release;
    need(input.digest === p.digest, 'preview_changed', 409);
    need(!production() || !p.unresolved.length, 'unresolved_placeholders', 409);
    run(
      'INSERT INTO legal_releases(revision,version,effective_on,published_at,changelog,material_version,claims,documents) VALUES(?,?,?,?,?,?,?,?)',
      [
        r.revision,
        r.version,
        r.effective_on,
        new Date(now).toISOString(),
        r.changelog,
        r.material_version,
        JSON.stringify(r.claims),
        JSON.stringify(r.documents),
      ],
    );
    recordAudit({ action: 'legal_release_published', detail: { version: r.version } });
    return { ok: true, version: r.version };
  });
}
export function legalDoctor(q = all, now = Date.now()) {
  const d = draft(q),
    current = active(now, q),
    scheduled = q('SELECT documents,changelog FROM legal_releases WHERE effective_on>?', [day(now)]),
    warnings = placeholders([
      d.documents,
      current?.documents,
      current?.changelog,
      ...scheduled.map((r) => [JSON.parse(r.documents), r.changelog]),
    ]);
  if (!current) warnings.push('[[EFFECTIVE_DATE]]', 'no_effective_publication');
  else if (now - Date.parse(current.published_at) > 180 * 86400000) warnings.push('subprocessor_review_due');
  if (d.facts.PRIVACY_CONTACT === marker('PRIVACY_CONTACT')) warnings.push('missing_privacy_contact');
  if (current && checksum(current.claims) !== checksum(d.claims)) {
    warnings.push('document_settings_drift');
    for (const k of Object.keys(d.claims))
      if (checksum(current.claims[k] ?? null) !== checksum(d.claims[k])) warnings.push('review_setting:' + k);
  }
  if (current && checksum(current.documents.en.subprocessors) !== checksum(d.documents.en.subprocessors))
    warnings.push('subprocessors_out_of_date');
  if (marketingConfig().problem) warnings.push(marketingConfig().problem);
  return { version: current?.version || null, warnings };
}
export function releaseStatus(now = Date.now()) {
  const r = active(now);
  if (!r)
    return {
      available: !production(),
      published: false,
      versions: {
        terms: 'template:' + CONSENT.terms,
        privacy: 'template:' + CONSENT.privacy,
        dpa: 'template:draft',
      },
      material: null,
    };
  return {
    available: !production() || !placeholders([r.documents, r.changelog]).length,
    published: true,
    versions: { terms: r.version, privacy: r.version, dpa: r.version },
    material: r.material_version,
  };
}
export function receiptFingerprint(accountId, { ip = '', userAgent = '' } = {}) {
  need(platformSecret(), 'platform_not_configured', 503);
  return createHmac('sha256', platformSecret())
    .update(
      JSON.stringify([
        'legal-receipt-v1',
        accountId,
        String(ip || '').slice(0, 64),
        String(userAgent || '').slice(0, 200),
      ]),
    )
    .digest('hex');
}
// Caller owns the writer transaction. Do not update history on a replay.
export function saveReceipt({ accountId, slug = '', kind, status, now, ip, userAgent, displayed = true }) {
  // A development/legacy version named 'v1' can never stand in for published v1.
  const version = status.published || displayed ? status.versions[kind] : 'legacy:' + CONSENT[kind];
  run(
    'INSERT INTO legal_acceptances(id,account_id,slug,kind,version,material_version,accepted_at,fingerprint) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,slug,kind,version) DO NOTHING',
    [
      randomUUID(),
      accountId,
      slug,
      kind,
      version,
      status.material || version,
      new Date(now).toISOString(),
      receiptFingerprint(accountId, { ip, userAgent }),
    ],
  );
}
