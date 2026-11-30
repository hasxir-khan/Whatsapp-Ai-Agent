import { featureOn, business, policies, offers } from '../services/profile.js';
import { getSetting, setSetting } from '../utils/db.js';
import { findItem, ownerCatalog, safeName } from '../advisor/catalog.js';
import { formatMinor } from '../advisor/math.js';
import { detectInjection } from '../core/injection.js';
import { readLibrary, ref, promotions, errorsFor } from './library.js';

export function industryFor(type = business().type) {
  const s = String(type || '').toLowerCase();
  if (/restaurant|bakery|cafe|catering|food/.test(s)) return 'restaurant';
  if (/salon|barber|beauty|spa\b/.test(s)) return 'salon';
  if (/agency|studio|freelanc|consultancy/.test(s)) return 'agency';
  if (/shop|store|retail|boutique|commerce/.test(s)) return 'shop';
  return 'generic';
}
let cache;
// Reviewed artifacts are deployed with code, not hot-loaded from customer input.
function library() {
  return (cache ??= readLibrary().map((e) => e.book));
}
const key = (id) => 'playbook.preference.' + id;
function preferences(id) {
  return getSetting(key(id), []);
}
function selected(b) {
  const p = preferences(b.id).at(-1);
  return p?.enabled !== false && (!p?.version || b.version === p.version);
}
function facts(item) {
  const offer = offers()[0];
  return {
    'item.name': item?.name,
    'item.price': item?.price != null ? formatMinor(item.price, item.currency) : null,
    'business.name': business().name,
    'business.hours': business().hours,
    'offer.text': typeof offer === 'string' ? offer : offer?.text,
    'policy.paymentTerms': policies().paymentTerms,
  };
}
export function eligiblePlaybook({
  stage,
  intent,
  itemHint = '',
  lang = 'en',
  industry = industryFor(),
} = {}) {
  if (!featureOn('playbooks')) return null;
  try {
    const candidates = library()
      .filter(
        (b) =>
          b.status === 'approved' &&
          [industry, 'generic'].includes(b.industry) &&
          b.appliesWhen.stages.includes(stage) &&
          b.appliesWhen.intents.includes(intent) &&
          selected(b),
      )
      .sort(
        (a, b) =>
          Number(b.industry === industry) - Number(a.industry === industry) ||
          b.version - a.version ||
          a.id.localeCompare(b.id),
      );
    if (!candidates.length) return null;
    const values = facts(findItem(itemHint));
    for (const book of candidates) {
      if (
        !book.wording[lang] ||
        book.requiredFacts.some(
          (k) =>
            !values[k] ||
            (k !== 'item.price' && !safeName(values[k])) ||
            promotions.test(values[k]) ||
            detectInjection(values[k]).found,
        )
      )
        continue;
      const text = book.wording[lang].replace(/\{\{([a-zA-Z.]+)\}\}/g, (_, k) => values[k]);
      if (book.neverSay.some((s) => text.toLowerCase().includes(s.toLowerCase()))) continue;
      return {
        id: book.id,
        version: book.version,
        ref: ref(book),
        text,
        guidance: book.guidance[lang].replace(/\{\{([a-zA-Z.]+)\}\}/g, (_, k) => values[k]),
      };
    }
  } catch {
    /* missing/invalid release or preferences: no customer wording */
  }
  return null;
}
export function mentionedItem(text) {
  const hits = ownerCatalog().filter((i) => String(text).toLowerCase().includes(i.name.toLowerCase()));
  return hits.length === 1 ? hits[0].name : '';
}
// Accessible only from the verified owner command. Pins select a WHOLE reviewed
// revision: no per-tenant template edits that silently inherit an old approval.
export function ownerLibrary(args = []) {
  if (!featureOn('playbooks')) return 'Playbooks are off.';
  const [op = 'list', target = ''] = args,
    [id, v] = target.split('@');
  const books = library().filter((b) => [industryFor(), 'generic'].includes(b.industry));
  if (op === 'list')
    return books
      .map((b) => `${ref(b)} [${b.status}]${!selected(b) ? ' · disabled/unselected' : ''}`)
      .join('\n');
  const book = books
    .filter((b) => b.id === id && (!v || b.version === Number(v)))
    .sort((a, b) => b.version - a.version)[0];
  if (!book) return 'Unknown playbook or version. Use .playbook list.';
  const history = preferences(id),
    last = history.at(-1) || { enabled: true, version: null };
  if (op === 'show')
    return [
      `${ref(book)} [${book.status.toUpperCase()}] · owner preview`,
      ...book.steps,
      ...Object.values(book.wording),
      ...book.neverSay,
      ...(last.edit
        ? [
            `Private override DRAFT, based on ${id}@${last.edit.base}: ${last.edit.lang} · ${last.edit.wording}`,
          ]
        : []),
    ].join('\n');
  if (op === 'override' && args.length > 2) {
    const [, , lang, ...words] = args,
      wording = words.join(' ');
    if (
      !v ||
      !Object.hasOwn(book.wording, lang) ||
      !wording ||
      errorsFor({
        ...book,
        status: 'draft',
        approval: null,
        reviewer: null,
        wording: { ...book.wording, [lang]: wording },
      }).length
    )
      return 'Invalid override. Use approved placeholders only.';
    history.push({ ...last, edit: { base: book.version, lang, wording } });
    setSetting(key(id), history.slice(-40));
    return (
      'Private override DRAFT recorded. Nothing published. Submit a new library version for independent review or use .playbook undo ' +
      id +
      '.'
    );
  }
  if (op === 'override' && (!v || book.status !== 'approved'))
    return 'An override must pin an approved id@version.';
  if (op === 'undo') {
    if (!history.length) return 'No override to undo.';
    history.pop();
  } else if (['enable', 'disable', 'override'].includes(op))
    history.push(
      op === 'override' ? { ...last, version: book.version } : { ...last, enabled: op === 'enable' },
    );
  else return 'Use list, show, enable, disable, override id@version, or undo id.';
  setSetting(key(id), JSON.stringify(history.slice(-40)));
  return `${id}: ${history.at(-1)?.enabled === false ? 'disabled' : 'enabled'} · ${history.at(-1)?.version || 'latest approved'}. Drafts never go to customers.`;
}
// Used by read-only doctor after the tenant DB has passed its integrity check.
export function preferenceWarnings() {
  try {
    const all = library(),
      ids = [...new Set(all.map((b) => b.id))];
    return ids
      .filter((id) => {
        const p = preferences(id).at(-1);
        return (
          p &&
          p.enabled &&
          !all.some((b) => b.id === id && b.status === 'approved' && (!p.version || b.version === p.version))
        );
      })
      .map((id) => `Playbook ${id}: enabled/pinned revision not approved; blocked in production.`);
  } catch {
    return ['Playbook release or preferences unreadable; production selection fails closed.'];
  }
}
