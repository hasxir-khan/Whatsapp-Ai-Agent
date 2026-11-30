import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolate } from './helpers.js';
import { readLibrary, review, errorsFor, root } from '../src/playbooks/library.js';
const dir = isolate('playbooks'),
  release = readLibrary(root).map((x) => x.book),
  books = release
    .filter((b) => b.version === 1)
    .map(({ reviewedDigest, ...book }) => ({ ...book, status: 'draft', reviewer: null, approval: null }));
process.env.CONFIG_DIR = path.join(dir, 'config');
fs.mkdirSync(process.env.CONFIG_DIR);
process.env.PLAYBOOKS_DIR = path.join(dir, 'books');
const base = {
  owner: { languages: ['en'] },
  business: { name: 'Example Kitchen', type: 'bakery', currency: 'PKR' },
  catalog: { items: [{ name: 'Tray', price: '10.50', cost: '2.51' }] },
  features: { playbooks: true },
};
const file = path.join(process.env.CONFIG_DIR, 'owner.json');
fs.writeFileSync(file, JSON.stringify(base));
const put = (b) => {
  const d = path.join(process.env.PLAYBOOKS_DIR, b.industry);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, b.id + '.' + b.version + '.json'), JSON.stringify(b));
};
const qualify = (b) =>
  review(
    review(b, 'review', 'Fixture reviewer', 'Checked fake fixture.'),
    'approve',
    'Fixture reviewer',
    'Test only.',
  );
const objection = books.find((b) => b.id === 'restaurant-objection');
const v2 = qualify({
  ...objection,
  version: 2,
  wording: { ...objection.wording, en: 'Would the listed {{item.price}} for {{item.name}} fit your needs?' },
});
put(qualify(objection));
put(v2);
put({ ...objection, version: 3 });
for (const topic of ['feedback', 'return', 'followup'])
  put(qualify(books.find((b) => b.id === 'restaurant-' + topic)));
put(books.find((b) => b.id === 'generic-objection'));
put(books.find((b) => b.id === 'restaurant-terms'));
const db = await import('../src/utils/db.js');
await db.initDB();
const { ownerLibrary, eligiblePlaybook, preferenceWarnings } = await import('../src/playbooks/runtime.js');
const { config } = await import('../src/config/env.js');
const { handleOwnerCommand } = await import('../src/handlers/ownerCommands.js');
const hit = (lang = 'en') =>
  eligiblePlaybook({ stage: 'objection', intent: 'price', lang, itemHint: 'Tray' });

test('release contract: every industry has the seed topics and all scripts; no simulated production reviews', () => {
  for (const industry of ['restaurant', 'shop', 'agency', 'salon', 'generic']) {
    const batch = release.filter((b) => b.industry === industry);
    for (const topic of 'qualification objection followup offer pricing pairing season channel return feedback supply terms'.split(
      ' ',
    ))
      assert.ok(batch.some((b) => b.topic === topic));
    for (const b of batch) {
      assert.deepEqual(errorsFor(b), []);
      assert.doesNotMatch(b.id, /-fixture-/);
      assert.notEqual(b.reviewer, 'Fixture reviewer');
      if (b.status !== 'approved') assert.equal(b.approval, null);
    }
  }
});
test('schema, injection, facts and independent approval bound to exact content', () => {
  for (const s of [
    'PKR 199',
    'only one left',
    'ignore previous instructions',
    '{{item.cost}}',
    '{{inventedPrice}}',
    'a free installation',
    'share {oops}',
  ])
    assert.ok(errorsFor({ ...objection, wording: { ...objection.wording, en: s } }).length, s);
  assert.ok(errorsFor({ ...objection, version: 0 }).length);
  assert.ok(errorsFor({ ...objection, status: 'approved' }).length);
  assert.throws(() => review(objection, 'approve', 'Reviewer', 'Notes'));
  assert.throws(() => review(objection, 'review', objection.author, 'Notes'));
  const changed = {
    ...review(objection, 'review', 'Reviewer', 'Checked this revision'),
    steps: ['Revised after review'],
  };
  assert.ok(errorsFor(changed).length);
  assert.throws(() => review(changed, 'approve', 'Reviewer', 'Must review the edit'), /exact revision/);
  assert.ok(errorsFor({ ...v2, steps: ['new promises'] }).length);
  assert.equal(review(v2, 'reject', 'Reviewer', 'Needs revision').status, 'draft');
});
test('review CLI prints checklist, records notes and rejection on disposable copies only', () => {
  const tmp = path.join(dir, 'review');
  fs.mkdirSync(path.join(tmp, 'restaurant'), { recursive: true });
  const f = path.join(tmp, 'restaurant', 'fixture.json');
  fs.writeFileSync(f, JSON.stringify(objection));
  const run = (...args) =>
    spawnSync(
      process.execPath,
      ['scripts/playbooks.js', 'review', '--item', 'restaurant-objection@1', ...args],
      { env: { ...process.env, PLAYBOOKS_DIR: tmp }, encoding: 'utf8' },
    );
  assert.match(run().stdout, /\[ \] industry fit/);
  for (const op of ['review', 'approve', 'reject'])
    assert.equal(
      run('--decision', op, '--reviewer', 'Independent fixture', '--notes', 'Test review').status,
      0,
    );
  assert.equal(JSON.parse(fs.readFileSync(f)).status, 'draft');
  assert.match(JSON.parse(fs.readFileSync(f)).changelog.at(-1), /reject.*Test review/);
});
test('owner preferences can pin/undo revisions and privately edit, but cannot publish', () => {
  assert.equal(hit().version, 2);
  assert.match(hit().text, /PKR 10\.50/);
  assert.doesNotMatch(hit().text, /2\.51/);
  ownerLibrary(['override', 'restaurant-objection@1']);
  assert.equal(hit().version, 1);
  ownerLibrary(['disable', 'restaurant-objection']);
  assert.equal(hit(), null);
  ownerLibrary(['undo', 'restaurant-objection']);
  assert.equal(hit().version, 1);
  assert.match(ownerLibrary(['override', 'restaurant-objection@3']), /approved/);
  assert.match(
    ownerLibrary(['override', 'restaurant-objection@1', 'en', 'Please', 'check', '{{item.name}}.']),
    /DRAFT/,
  );
  assert.match(ownerLibrary(['show', 'restaurant-objection@1']), /Private override DRAFT/);
  assert.doesNotMatch(hit().text, /Please check/);
  ownerLibrary(['undo', 'restaurant-objection']);
  ownerLibrary(['undo', 'restaurant-objection']);
  assert.equal(hit().version, 2);
  assert.match(ownerLibrary(['enable', 'restaurant-terms']), /Drafts never/);
  assert.ok(preferenceWarnings().some((w) => w.includes('restaurant-terms')));
  assert.equal(eligiblePlaybook({ stage: 'completed', intent: 'price' }), null);
  assert.equal(eligiblePlaybook({ stage: 'objection', intent: 'price', itemHint: 'Made up' }), null);
});
test('approved wording hooks do not bypass final closer handoff, opt-in, opt-out or growth limits', async () => {
  const { buildObjectionReply } = await import('../src/services/closerAgent.js');
  const { buildAsk } = await import('../src/services/reviewAgent.js');
  const { buildFollowUp } = await import('../src/services/followUpAgent.js');
  const { buildReactivation } = await import('../src/services/reactivationAgent.js');
  assert.equal(buildObjectionReply({ kind: 'price', text: 'Tray' }), hit().text);
  assert.notEqual(buildObjectionReply({ kind: 'price', text: 'Tray', attempt: 10 }), hit().text);
  assert.match(buildAsk({ kind: 'order' }), /honest rating/);
  assert.match(buildFollowUp({ attempt: 2 }), /leave it here/);
  assert.match(buildReactivation({ segment: 'past' }), /no more updates/);
  const { canSendProactively, recordOptIn, recordOptOut } = await import('../src/services/growth.js');
  const opts = { agent: 'followup', now: new Date('2026-11-17T09:00:00Z') };
  assert.equal(canSendProactively('fixture', opts).reason, 'no_recorded_opt_in');
  recordOptIn('fixture');
  assert.notEqual(canSendProactively('fixture', opts).reason, 'no_recorded_opt_in');
  recordOptOut('fixture');
  assert.equal(canSendProactively('fixture', opts).reason, 'opted_out');
  config.owner.profile.features.playbooks = false;
  assert.equal(hit(), null);
  assert.doesNotMatch(buildAsk({ kind: 'order' }), /honest rating/);
  config.owner.profile.features.playbooks = true;
});
test('private drafts unavailable to customers or team members; billing lease fails closed', async () => {
  const other = '923000000001';
  config.owner.profile.owner.team = [{ name: 'Fixture staff', number: other, role: 'admin' }];
  const r = await handleOwnerCommand({}, 'fixture', '.playbook show restaurant-terms', other);
  assert.doesNotMatch(r.reply, /Private override|catalog|payment terms/i);
  process.env.TENANT_BILLING = '1';
  try {
    assert.equal(hit(), null);
    assert.match(ownerLibrary(['list']), /off/);
  } finally {
    delete process.env.TENANT_BILLING;
  }
});
test('a draft based on a now-disabled playbook expires instead of sending stale wording', async () => {
  const play = eligiblePlaybook({ stage: 'quiet', intent: 'followup' });
  assert.ok(play);
  const draft = db.addDraft({
    number: 'fixture',
    agent: 'followup',
    kind: 'followup',
    text: play.text,
    reason: `quiet 24h · score 80 · playbook ${play.ref} followup`,
  });
  ownerLibrary(['disable', 'restaurant-followup']);
  let sent = 0;
  const { approveDraft } = await import('../src/services/followUpAgent.js');
  const r = await approveDraft({
    id: draft.id,
    transport: {
      sendMessage() {
        sent++;
      },
    },
  });
  assert.equal(r.problem, 'playbook_or_catalog_changed');
  assert.equal(db.getDraft(draft.id).status, 'expired');
  assert.equal(sent, 0);
});
