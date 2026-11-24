// File-only authoring boundary. No worker config, customer data, database or provider.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { detectInjection } from '../core/injection.js';

export const root = fileURLToPath(new URL('../../playbooks/', import.meta.url));
let check;
function validator() {
  const Ajv = createRequire(import.meta.url)('ajv');
  return new Ajv({ allErrors: true }).compile(
    JSON.parse(fs.readFileSync(path.join(root, 'schema.json'), 'utf8')),
  );
}
const placeholder = /\{\{([a-zA-Z.]+)\}\}/g;
export const ref = (b) => `${b.id}@${b.version}`;
export const promotions =
  /\b(?:guaranteed?|number one|best in|best ever|the best|fake testimonial|sab se behtareen|last chance|selling fast|limited time|only .* left|fake review|pakki guarantee|aakhri mauqa)\b|گارنٹی|سب سے بہترین|آخری موقع/i;
export function digest(b) {
  const { status, approval, reviewer, reviewedDigest, changelog, ...content } = b;
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}
export function errorsFor(b) {
  check ??= validator();
  if (!check(b)) return check.errors.map((e) => `${e.instancePath} ${e.message}`);
  const errors = [];
  if (!b.id.startsWith(b.industry + '-')) errors.push('id must start with industry');
  for (const [lang, s] of Object.entries(b.wording).concat(Object.entries(b.guidance))) {
    const literal = s.replace(placeholder, (m, k) => {
      if (!b.requiredFacts.includes(k)) errors.push(`${lang}: undeclared placeholder`);
      return '';
    });
    if (
      /[{}\p{N}\p{Sc}%٪]|https?:|[\w.+-]+@[\w.-]+|\b(?:pkr|usd|rs\.?|rupees?|rupay|dollars?|percent|free|half price)\b/iu.test(
        literal,
      ) ||
      /روپے|فیصد|مفت/.test(literal) ||
      promotions.test(literal) ||
      b.neverSay.some((x) => s.toLowerCase().includes(x.toLowerCase())) ||
      detectInjection(s).found
    )
      errors.push(`${lang}: unsafe claim, price, link or placeholder`);
    if ((lang === 'ur') !== /[\u0600-\u06ff]/u.test(literal)) errors.push(`${lang}: wrong script`);
  }
  if (
    b.status !== 'draft' &&
    (!b.reviewer?.trim() || b.reviewer.toLowerCase().trim() === b.author.toLowerCase().trim())
  )
    errors.push('independent reviewer required');
  if (b.status !== 'draft' && b.reviewedDigest !== digest(b))
    errors.push('review does not match this revision');
  if (b.status === 'approved' ? b.approval?.digest !== digest(b) : b.approval !== null)
    errors.push('approval does not match content/status');
  return errors;
}
export function readLibrary(dir = process.env.PLAYBOOKS_DIR || root) {
  const entries = [],
    seen = new Set();
  for (const folder of fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const f of fs
      .readdirSync(path.join(dir, folder.name))
      .filter((f) => f.endsWith('.json'))
      .sort()) {
      const file = path.join(dir, folder.name, f),
        b = JSON.parse(fs.readFileSync(file, 'utf8'));
      const errors = errorsFor(b);
      if (folder.name !== b.industry || seen.has(ref(b)))
        errors.push('directory mismatch or duplicate id/version');
      if (errors.length) throw Error(`${folder.name}/${f}: ${errors.join('; ')}`);
      seen.add(ref(b));
      entries.push({ file, book: b });
    }
  }
  if (!entries.length) throw Error('empty playbook library');
  return entries;
}
export function review(book, decision, reviewer, notes) {
  if (
    !['review', 'approve', 'reject'].includes(decision) ||
    !reviewer?.trim() ||
    !notes?.trim() ||
    reviewer.trim().toLowerCase() === book.author.trim().toLowerCase()
  )
    throw Error('Independent reviewer and decision notes required.');
  if (decision === 'approve' && (book.status !== 'reviewed' || book.reviewedDigest !== digest(book)))
    throw Error('Review this exact revision before approval.');
  if (book.status === 'approved' && decision !== 'reject') throw Error('Publish edits as a new version.');
  const status = { review: 'reviewed', approve: 'approved', reject: 'draft' }[decision];
  const { reviewedDigest, ...source } = book;
  const b = {
    ...source,
    ...(status === 'draft' ? {} : { reviewedDigest: digest(book) }),
    status,
    reviewer: reviewer.trim(),
    approval: status === 'approved' ? { digest: digest(book), notes: notes.trim() } : null,
    changelog: [
      ...book.changelog,
      `${new Date().toISOString().slice(0, 10)} ${decision} · ${reviewer.trim()}: ${notes.trim()}`,
    ],
  };
  const errors = errorsFor(b);
  if (errors.length) throw Error(errors.join('; '));
  return b;
}
