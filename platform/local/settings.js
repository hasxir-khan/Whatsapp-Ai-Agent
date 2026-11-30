// One field catalogue for read, write and browser forms. No arbitrary dotted
// writes, dotenv editor, or export of the raw effective environment.
import path from 'node:path';
import { DEFAULT_OWNER_NUMBER, deepMerge, normalizePhone } from '../../src/config/env.js';
import {
  validateProfile,
  FEATURE_KEYS,
  FEATURE_ALIASES,
  FEATURE_DEFAULT_ON,
  FEATURE_LABELS,
} from '../../src/services/profile.js';
import { validateAgent, MAX_AGENTS } from '../../src/services/agents.js';
import { SCOPES, OFF_TOPIC_MODES, DEFAULTS as conversation } from '../../src/services/conversation.js';
import { DEFAULT_TIMING } from '../../src/core/timing.js';
import { validateIntakeFields } from '../settings.js';
import { bytes, digest, encoded, json, need, saveProfile } from './files.js';

const fields = [];
const add = (group, path, type, extra = {}) => fields.push({ group, path, type, ...extra });
const many = (group, prefix, type, names) => names.split(' ').forEach((k) => add(group, prefix + k, type));
const rows = (group, path, columns) => add(group, path, 'rows', { columns: columns.split(' ') });
many(
  'Business',
  'business.',
  'text',
  'name type city address hours closed delivery about bookingService reviewLink'
);
add('Business', 'business.languages', 'list');
add('Business', 'advisor.minRecords', 'number', {min:1,max:10000,def:5});
add('Business', 'advisor.dailyCalls', 'number', {min:0,max:100,def:3});
many(
  'Business',
  'business.',
  'json',
  'review referral analyst policies offers content invoice crm orderMessages orderReminders emergency'
);
add('Owner', 'worker.MY_NUMBER', 'phone', { label: 'Owner WhatsApp number', def: DEFAULT_OWNER_NUMBER });
many(
  'Owner',
  'owner.',
  'text',
  'name preferredName brand role location timezone email website github linkedin availability responsePromise bio'
);
many('Owner', 'owner.', 'list', 'languages skills process escalateTopics doNotSay');
many('Owner', 'owner.', 'json', 'payment policies');
add('Owner', 'owner.maxDiscountPercent', 'number', { min: 0, max: 100 });
rows('Owner', 'owner.portfolio', 'name desc stack:list result');
add('Replies & people', 'business.respond.mode', 'enum', {
  options: ['all', 'not_friends', 'allowlist'],
  def: 'all',
});
add('Replies & people', 'business.respond.allowlist', 'list');
add('Replies & people', 'business.respond.ownerFirstUnknown', 'enum', {
  options: ['protect', 'handoff'],
  def: 'protect',
});
add('Replies & people', 'business.respond.ownerSilenceHours', 'number', { min: 0.01, max: 8760, def: 24 });
rows('Replies & people', 'owner.friends', 'name number');
rows('Replies & people', 'owner.team', 'name number role permissions:list');
rows('Replies & people', 'business.decisions.team.members', 'name number roles:list hours');
add('Replies & people', 'business.decisions.chains', 'json');
add('Replies & people', 'business.decisions.enabledTypes', 'list');
add('Replies & people', 'business.decisions.reminderMinutes', 'json');
many('Replies & people', 'business.decisions.', 'number', 'expectedResponseMinutes maxRemindersPerDay');
many('Replies & people', 'escalation.', 'text', 'when number whatsapp email');
add('Replies & people', 'escalation.topics', 'list');
rows(
  'Catalog & FAQs',
  'catalog.items',
  'id name kind price:num cost min:num max:num currency stock:num duration:num days description keywords:list includes:list'
);
rows('Catalog & FAQs', 'owner.services', 'id name min:num max:num days keywords:list includes:list');
rows('Catalog & FAQs', 'owner.addons', 'id name min:num max:num monthly:bool keywords:list');
for (const p of ['faqs', 'owner.faqs']) rows('Catalog & FAQs', p, 'q a');
many('Catalog & FAQs', '', 'json', 'currency policies goals');
for (const p of [
  'account',
  'accountTail',
  'accountName',
  'bank.name',
  'bank.title',
  'bank.number',
  'jazzcash.title',
  'jazzcash.number',
  'easypaisa.title',
  'easypaisa.number',
  'stripeLink',
])
  add('Payments', 'business.payment.' + p, 'text');
add('Payments', 'business.decisions.anonymiseOnForget', 'bool');
add('Payments', 'business.payment.cod', 'bool');
add('Payments', 'business.payment.rejectReasons', 'json');
many('Payments', 'business.decisions.proofs.', 'number', 'retentionDays maxPerDay');
rows('Intake & imports', 'business.intake.fields', 'id label ask type choices:list askIf:json sensitive:bool');
add('Intake & imports', 'business.intake.required', 'list');
add('Intake & imports', 'business.knowledgeImport.maxMiB', 'number', { min: 1, max: 64, def: 16 });
add('Intake & imports', 'business.knowledgeImport.maxPages', 'number', { min: 1, max: 256, def: 64 });
add('Voice & video', 'worker.VOICE_REPLY_MODE', 'enum', {
  options: ['off', 'match_voice', 'on_request', 'always'],
  def: 'match_voice',
});
add('Voice & video', 'business.voice.textScript', 'enum', { options: ['urdu', 'roman-ur'], def: 'urdu' });
add('Voice & video', 'bot.voice.enabled', 'bool', { def: true });
for (const p of ['bot.voice.voiceByLanguage', 'business.voice.voiceByLanguage'])
  add('Voice & video', p, 'json');
add('Voice & video', 'business.video.ownerThumbnail', 'bool');
for (const [k, v] of Object.entries(conversation)) {
  if (k === 'handover')
    for (const [key, val] of Object.entries(v))
      add(
        'Conversation',
        'business.conversation.handover.' + key,
        Array.isArray(val) ? 'list' : typeof val === 'boolean' ? 'bool' : 'number',
        { def: val }
      );
  else if (k === 'scope' || k === 'offTopic')
    add('Conversation', 'business.conversation.' + k, 'enum', {
      options: k === 'scope' ? SCOPES : OFF_TOPIC_MODES,
      def: v,
    });
  else
    add(
      'Conversation',
      'business.conversation.' + k,
      Array.isArray(v) ? 'list' : typeof v === 'boolean' ? 'bool' : typeof v === 'number' ? 'number' : 'text',
      { def: v }
    );
}
add('Conversation', 'bot.firstReplyDisclosure', 'bool', { def: false });
for (const lang of ['en', 'ur', 'roman-ur', 'ar']) add('Conversation', 'bot.firstReplyNote.' + lang, 'text');
many('Conversation', 'bot.', 'text', 'name persona disclosure formality firstPerson');
many('Conversation', 'bot.', 'bool', 'pretendHuman');
many('Conversation', 'tone.', 'text', 'style address emoji');
add('Conversation', 'tone.avoid', 'list');
add('Conversation', 'tone.humanTouch', 'bool');
add('Conversation', 'tone.maxSentences', 'number');
for (const [k, v] of Object.entries(DEFAULT_TIMING))
  add('Timing', 'business.tone.replyTiming.' + k, typeof v === 'boolean' ? 'bool' : 'number', { def: v });
rows(
  'Agents',
  'agents',
  'id name role persona instructions languages:list tools:list knowledge:list routing:list escalate:list never:list hours handoff enabled:bool default:bool'
);
for (const k of FEATURE_KEYS.filter((k) => !Object.hasOwn(FEATURE_ALIASES, k)))
  add('Features', 'features.' + k, 'bool', { def: FEATURE_DEFAULT_ON.has(k), help: FEATURE_LABELS[k] });
for (const p of ['brain', 'marketing']) add('Advanced', p, 'json');
// Only non-secret behavior preferences belong here. Paths, provider tokens,
// identity of the database and executable/host settings are never form fields.
const envFields = {
  REPLY_LANGUAGE_MODE: ['enum', ['mirror', 'owner', 'english']],
  HANDOFF_MINUTES: ['number', 45],
  QUIET_HOURS: ['text', ''],
  DEFER_QUIET_HOURS: ['bool', false],
  READ_RECEIPTS: ['bool', true],
  ESCALATE_TO_OWNER: ['bool', true],
  NOTIFY_NEW_CHATS: ['bool', true],
  STT_ENABLED: ['bool', true],
  STT_LANGUAGE: ['text', ''],
  TTS_VOICE: ['text', ''],
  TTS_GREET_VOICE: ['bool', false],
  LLM_PROVIDERS: ['list', ['groq', 'gemini', 'openrouter']],
  GROQ_MODELS: ['list', []],
  GEMINI_MODELS: ['list', []],
  OPENROUTER_MODELS: ['list', []],
  HISTORY_TURNS: ['number', 16],
  FOLLOWUP_HOURS: ['number', 20],
  TTS_MAX_SECONDS: ['number', 20],
  CALLS_ENABLED: ['bool', true],
  DAILY_REPORT: ['bool', true],
};
for (const [k, [type, value]] of Object.entries(envFields))
  add(
    'Worker preferences',
    'worker.' + k,
    type,
    type === 'enum' ? { options: value, def: value[0] } : { def: value }
  );
export const FIELDS = fields;
const byPath = new Map(fields.map((f) => [f.path, f]));
const mirrors = {
  'owner.name': 'MY_NAME',
  'owner.brand': 'MY_BRAND',
  'owner.location': 'MY_LOCATION',
  'owner.timezone': 'MY_TIMEZONE',
  'owner.bio': 'MY_BIO',
  'bot.persona': 'MY_PERSONALITY',
  'bot.pretendHuman': 'PRETEND_HUMAN',
};
for (const [k, e] of Object.entries({
  enabled: 'REPLY_TIMING',
  debounceMs: 'DEBOUNCE_MS',
  readMinMs: 'READ_DELAY_MIN_MS',
  readMaxMs: 'READ_DELAY_MAX_MS',
  typingMinMs: 'TYPING_MIN_MS',
  typingMaxMs: 'TYPING_MAX_MS',
  targetMinMs: 'REPLY_TARGET_MIN_MS',
  targetMaxMs: 'REPLY_TARGET_MAX_MS',
  refreshMs: 'TYPING_REFRESH_MS',
  hardCapMs: 'TYPING_HARD_CAP_MS',
  holdingAfterMs: 'HOLDING_AFTER_MS',
  goOnline: 'TYPING_GO_ONLINE',
  fix: 'TYPING_FIX',
  maxSentences: 'REPLY_MAX_SENTENCES',
}))
  mirrors['business.tone.replyTiming.' + k] = e;
const envName = (p) => (p.startsWith('worker.') ? p.slice(7) : mirrors[p]);
export const workerPreferences = (p) =>
  Object.fromEntries(
    [...new Set(fields.map((f) => envName(f.path)).filter(Boolean))]
      .filter((k) => Object.hasOwn(p?._localControl || {}, k))
      .map((k) => [k, String(p._localControl[k])])
  );
const object = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
function safe(o, depth = 0) {
  need(depth < 24, 'Setting is nested too deeply.');
  if (o && typeof o === 'object')
    for (const [k, v] of Object.entries(o)) {
      need(!['__proto__', 'prototype', 'constructor'].includes(k), 'Invalid setting key.');
      safe(v, depth + 1);
    }
}
const loc = (o, p) => p.split('.').reduce((v, k) => v?.[k], o);
function set(o, p, v) {
  const keys = p.split('.'),
    last = keys.pop();
  for (const k of keys) {
    if (!object(o[k])) o[k] = {};
    o = o[k];
  }
  o[last] = v;
}
export function layers(l) {
  const names = ['owner.json', 'owner.local.json'];
  const raw = names.map((n) => bytes(path.join(l.config, n)));
  const parts = [
    json(path.join(l.root, 'config', 'owner.example.json'), {}),
    ...names.map((n) => json(path.join(l.config, n), {})),
  ];
  for (const p of parts) {
    need(object(p), 'Expected an owner profile object.');
    safe(p);
  }
  const index = raw[1] ? 1 : 0;
  return {
    parts,
    raw: raw[index],
    target: names[index],
    base: parts[index + 1],
    effective: parts.reduce(deepMerge),
    rev: digest(encoded(parts.map((v) => digest(encoded(v))))),
  };
}
function readValue(p, id) {
  if (id === 'catalog.items' && Array.isArray(p.catalog)) return p.catalog;
  return (
    loc(p, id) ??
    (id.startsWith('business.intake.')
      ? loc(p, id.slice(9))
      : id.startsWith('business.tone.replyTiming.')
        ? loc(p, id.slice(9))
        : undefined)
  );
}
function convert(v, type) {
  if (type === 'list')
    return Array.isArray(v)
      ? v
      : String(v)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  if (type === 'bool') return /^(1|yes|true|on)$/i.test(String(v));
  if (type === 'number') return Number(v);
  return v;
}
export function readSettings(l, env) {
  const { effective: p, parts, rev, target } = layers(l),
    prefs = workerPreferences(p);
  return {
    rev,
    target,
    fields: fields.map((f) => {
      const e = envName(f.path),
        override = e && (prefs[e] ?? env[e] ?? (e === 'MY_NUMBER' ? env.OWNER_NUMBER : undefined));
      const value =
        override !== undefined && override !== '' ? convert(override, f.type) : readValue(p, f.path);
      const source =
        override !== undefined && override !== ''
          ? Object.hasOwn(prefs, e)
            ? 'Local preference'
            : 'Environment'
          : readValue(parts[2], f.path) !== undefined
            ? 'owner.local.json'
            : readValue(parts[1], f.path) !== undefined
              ? 'owner.json'
              : 'Default';
      return {
        ...f,
        value: value ?? f.def ?? { bool: false, list: [], rows: [], json: {}, number: null }[f.type] ?? '',
        source,
      };
    }),
  };
}
function checked(f, v) {
  safe(v);
  if (f.path === 'business.decisions.expectedResponseMinutes' && v === null) return null;
  const fail = () => need(false, `Invalid value for ${f.path}.`);
  if (f.type === 'phone') {
    if (typeof v !== 'string' || !/^\+?[\d ()-]+$/.test(v) || !/^[1-9]\d{7,14}$/.test(normalizePhone(v)))
      fail();
    return normalizePhone(v);
  }
  if (f.type === 'enum' && !f.options.includes(v)) fail();
  if (
    (f.type === 'text' && typeof v !== 'string') ||
    (f.type === 'bool' && typeof v !== 'boolean') ||
    (f.type === 'number' && (!Number.isFinite(v) || v < (f.min ?? 0) || v > (f.max ?? 1e7)))
  )
    fail();
  if (f.type === 'list' && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))) fail();
  if (
    f.type === 'json' &&
    (['business.offers', 'business.decisions.reminderMinutes'].includes(f.path)
      ? !Array.isArray(v)
      : !object(v))
  )
    fail();
  if (
    f.type === 'rows' &&
    (!Array.isArray(v) ||
      v.length > 2000 ||
      v.some((x) => !object(x) && !(f.path === 'owner.friends' && typeof x === 'string')))
  )
    fail();
  if (f.path === 'owner.team')
    for (const m of v)
      if (
        !/^[1-9]\d{7,14}$/.test(normalizePhone(m.number)) ||
        !['admin', 'manager', 'sales', 'support'].includes(m.role) ||
        (m.permissions && !Array.isArray(m.permissions))
      )
        fail();
  if (f.path === 'agents') {
    if (
      v.length > MAX_AGENTS ||
      new Set(v.map((a) => a.id)).size !== v.length ||
      v.some((a) => validateAgent(a).errors.length)
    )
      fail();
  }
  if (f.path === 'business.intake.fields')
    need(!validateIntakeFields(v).length, 'Invalid intake question, type, choices or condition.');
  return v;
}
export function applySettings(l, env, { rev, patch }) {
  const data = layers(l);
  need(rev === data.rev, 'Settings changed. Reload before saving.', 409);
  need(object(patch) && Object.keys(patch).length, 'Choose a setting to change.');
  for (const [id, input] of Object.entries(patch)) {
    const f = byPath.get(id);
    need(f, 'Unknown or operator-only setting.');
    const v = checked(f, input),
      e = envName(id);
    if (e) set(data.base, '_localControl.' + e, v);
    if (!id.startsWith('worker.'))
      set(data.base, id === 'catalog.items' && Array.isArray(data.effective.catalog) ? 'catalog' : id, v);
  }
  const p = data.parts.reduce(deepMerge),
    owner = normalizePhone(
      workerPreferences(p).MY_NUMBER || env.MY_NUMBER || env.OWNER_NUMBER || DEFAULT_OWNER_NUMBER
    );
  for (const [lo, hi] of [
    ['targetMinMs', 'targetMaxMs'],
    ['readMinMs', 'readMaxMs'],
    ['typingMinMs', 'typingMaxMs'],
  ]) {
    const prefix = 'business.tone.replyTiming.';
    if (!(prefix + lo in patch || prefix + hi in patch)) continue;
    const val = (k) =>
      Number(
        workerPreferences(p)[mirrors[prefix + k]] ??
          env[mirrors[prefix + k]] ??
          readValue(p, prefix + k) ??
          DEFAULT_TIMING[k]
      );
    need(val(lo) <= val(hi) && val(hi) <= 60000, 'Timing bounds must be 0–60000 ms, minimum first.');
  }
  const result = validateProfile(p, { owner });
  need(!result.errors.length, result.errors.slice(0, 4).join('; '));
  saveProfile(l, data.target, encoded(data.base), data.raw);
  return {
    restartRequired: true,
    warnings: result.warnings.filter((v) => !v.startsWith('unknown feature flag')).slice(0, 4),
  };
}
