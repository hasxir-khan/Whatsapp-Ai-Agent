# Playbooks and the Business Advisor — Phase 10, Part 1

## Before this change (Step 0)

The tenant worker already had a Business Brain (`strategist`, `goals`, `experiments`, `reasoning`, proposals and decisions), a SQL analyst, the growth funnel, first-touch source links, an accuracy report and catalog-based content. The closer already had an objection ceiling, deterministic quote construction and owner payment verification. Follow-up, reactivation and review each had their own audience, approval and delivery rules. `.plan`, `.offer`, `.channels`, `.do` and `.why` already had meanings. This is an extension at those seams, not another campaign system or a separate database.

The marketing team already used an optional raw `cost` for margin headroom. The hosted catalog editor did not offer the field. Proof images are not receipts; order value is not profit. Ad spend, supplier lead time, willingness to pay and competitors' prices cannot be recovered from chat counts. Those distinctions motivated the input and provenance rules below.

## Switches and access

* Local owner: use **Assistant settings → Features**, or edit `features.advisor` / `features.playbooks` in the profile. Hosted owners use **Settings → Business** if the plan grants the feature. New legacy Growth plans include permission, not automatic activation. Existing/custom and published billing plans retain their explicit allowlists; an operator must grant new entitlements. A missing/expired billing lease does not grant access. Restart the worker to apply saved configuration and new library releases.
* The owner-only platform tab needs a reachable tenant worker. The platform checks membership, plan, CSRF and rate limit before proxying; the worker checks the tenant and its own feature. The classic dashboard requires the owner dashboard credential even on loopback. In Local Control the signed-in owner uses the contained **running** worker over private IPC, not a second writer or a new HTTP listener. Stopped, link-only and pending-restart workers do not process local advisor requests.
* `advisor.minRecords` defaults to **5 distinct inbound conversations in the selected window**, range 1–10,000. `advisor.dailyCalls` defaults to **3 provider attempts per tenant/UTC day**, range 0–100; use zero for deterministic mode. A failed request counts. Key rotation cannot multiply one question into a chain of paid calls. The shared model router's tenant quota still applies.
* `advisor.language`: `en`, `roman-ur` or `ur`; otherwise the owner's first configured language or the business language. Urdu script and common Roman Urdu wording in the question are respected. Qualification and objection wording for **customers** uses the customer's language, not the owner's.
* Doctor: `npm run doctor -- business` checks configuration, missing cost, missing model key and the reviewed release. `npm run doctor -- memory` also checks explicit enable/pin preferences on a verified, read-only tenant DB. Running the doctor never approves content.

## Library, review and per-owner overrides

The directories are `playbooks/{restaurant,shop,salon,agency,generic}`. Restaurant includes bakery/catering; a matching industry is preferred over generic. Each has **12 version-1 entries**, all `draft`, reviewer and approval unset:

| File stem (ID is `<industry>-<stem>`) | Owner decision / use |
|---|---|
| `qualification` | Qualify the need: headcount, fit, appointment, deliverable or intended use |
| `objection` | Acknowledge concern and clarify a configured fact, not a competitor claim |
| `followup` | Quiet lead / final nudge, with an easy way to stop |
| `offer` | Check variable cost, owner ceiling and required volume |
| `pricing` | Like-for-like scope and good/better/best **listed** alternatives |
| `pairing` | Optional, complementary cross-sell / bundle, with no fictitious saving |
| `season` | School, wedding and local sales seasons; **verify lunar dates** for Ramadan/Eid and check capacity |
| `channel` | Same source, same currency, same period; attribution isn't causation |
| `return` | Permission-first reactivation, without revealing past purchases |
| `feedback` | Honest feedback without selective review solicitation, rewards or invented testimonials |
| `supply` | Count usable stock and confirm supplier turnaround or capacity |
| `terms` | Written payment terms, open balances and confirmed receipts |

Every JSON file has a stable ID/version, industry, topic, stage and intent selectors, required facts, practical steps, multilingual owner guidance and customer wording, never-say rules, author, reviewer, status and changelog. `playbooks/schema.json` is executable JSON Schema. Additional checks reject undeclared/malformed placeholders, literal prices, unsafe claims, mismatched scripts, duplicate revisions and an approval digest that no longer matches the content. Lint is **not** editorial review.

```sh
npm run playbooks:validate
npm run playbooks:review -- --item shop-pricing@1
# A real independent reviewer supplies their own name and actual notes:
npm run playbooks:review -- --item shop-pricing@1 --decision review --reviewer "Reviewer name" --notes "Review findings"
# Only after the expert is satisfied: repeat with --decision approve and final notes.
# --decision reject records why and returns the item to draft.
```

Read the steps, multilingual guidance and wording before recording a decision. Check trade-specific usefulness, consent, scope, actual local phrasing, the absence of invented facts/deceptive claims and the applicability of each placeholder. Only an independently reviewed, explicitly **approved** revision can be selected for production; a reviewed item alone is insufficient. The review and approval both bind to the content digest. Reject a reviewed revision before revising it, or publish edits as a new draft version in a new file without the old review metadata. Deploy/restart the worker with the validated release. The content digest detects accidental changes; editorial identity and authorization come from restricted repository/CLI access and code review, **not** a cryptographic signature from an expert.

`.playbook list` / `.playbook show shop-pricing@1` are owner previews with status. `.playbook disable <id>` and `enable <id>` affect this tenant only. `.playbook override <id>@<version>` pins an approved revision. `.playbook override <id>@<version> <lang> <wording>` saves a **private draft edit**, never an approved production template; promote it through the normal file review as a new version. `.playbook undo <id>` walks back saved preference revisions (last 40). No owner command can approve a library release.

The renderer selects by **stage + intent + industry + current preference**, then resolves whitelisted `{{item.name}}`, `{{item.price}}`, `{{business.name}}`, `{{business.hours}}`, `{{offer.text}}`, `{{policy.paymentTerms}}` from the tenant's own config. Missing facts, an ambiguous item or unsupported language disqualify the entry. It never accepts customer-supplied prices or exposes unit cost to customer prompts. Closer escalation/discount decisions take precedence. With playbooks on, proactive follow-up/reactivation/review also require a recorded opt-in; opt-out, contact protection, quiet hours, caps and Cloud window/template rules remain in force. Pending playbook follow-ups are rechecked on approval; changed facts/revoked wording expire the draft.

## Where the numbers come from

Inputs in the profile are **major-unit decimals**. The calculator API uses **integer ISO minor units** and integer basis points. For example, USD `19.99` is 1,999 units, PKR uses two decimals, JPY zero, KWD three. Excess precision, unsupported currencies, missing values, unsafe integers and zero denominators yield `null`/`UNKNOWN`, not a rounded input or manufactured zero. A known cost of zero is valid. Products and divisions use `BigInt`; round ties away from zero to the nearest minor unit/basis point; round required quantities **up**. Output money is never calculated by the model.

| Measure | Definition / limitations |
|---|---|
| Unit contribution; gross margin; markup | `price − cost`; divide by selling price for margin, by cost for markup. A fixed catalog price is required; a quote range is not a sale. No estimate of overhead or tax. |
| Break-even | `ceil(entered fixed cost / positive unit contribution)`. This is a scenario for that cost period and currency, not a sales forecast. |
| Discount volume | Round the discount on one unit, then `ceil(base units × old contribution / new contribution) − base units`. Undefined if the new contribution is non-positive. Bound by configured discount policy and margin headroom; retain the catalog's conservative marketing ceiling. No price is written back. |
| Ladder; bundle | Use three distinct existing prices in one `pricingGroup` and currency. For a bundle add the two configured line prices/costs; no invented discount and no mixed-currency sum. |
| CPL; ROAS | Enter actual spend with `.channels spend <registered-source> <amount> <currency> week\|month`. Replaceable **input**, not a charge. SQL matches first-touch `contact_sources` to leads and paid/delivered orders created within that completed period after attribution. `spend / attributed leads`; `attributed order value / spend` (multiple). A missing source, mixed currency or missing denominator stays unknown for the affected calculation. `.channels <source>` selects one; `.channels` compares up to three. |
| Funnel and trends | Reuse `growthDashboard.funnel` plus the analyst's response time, accuracy handoff count and existing order goal. Ratios compare **period counts**, not a tracked cohort. Comparison is last completed local calendar week (Mon–Sun) or month against the immediately preceding complete period. No percent change from a zero base. |
| Repeat rate / rough value | Buyers with multiple paid/delivered orders divided by distinct buyers. Recorded sales divided by buyers **in the same period**, not lifetime profit or a prediction. Unidentified buyers or mixed-currency revenue limit what can be computed. |
| Restock | `ceil(observed units × leadDays / observation days) + safety units`; cover = `on-hand × days / units` to 0.01 day. Assumes observed usage holds and supplier lead time repeats. Without an item, prioritise a computable stock gap. No purchase order. |
| Receivables | Currently `awaiting_payment` orders: recorded total less `paid_amount` (not below zero). Age since order creation, as of today, bucketed today, 1–30, 31–60, 61–90, over 90 days. This is **not contractual delinquency**. Unverified screenshots are never money. For terms, confirm with an accountant or specialist. |

In the hosted **Products / services** editor, enter the price and optional **Unit cost** on the same row. Renaming or reordering a row preserves its other fields, even when names repeat. Staff cannot see or edit unit cost. Local Control has a separate `cost` column. Cost is private to the owner. Example optional profile inputs (fictitious):

```json
{
  "advisor": { "minRecords": 5, "dailyCalls": 0, "fixedCost": "600", "fixedCostCurrency": "PKR", "testDiscountPercent": "10", "baseUnits": 20, "bundleWith": "Side" },
  "catalog": { "items": [{ "name": "Sample tray", "price": "100", "cost": "60", "currency": "PKR", "pricingGroup": "family trays", "stock": 8, "restock": { "units": 14, "days": 7, "leadDays": 4, "safety": 2 } }] }
}
```

At this price/cost the unit contribution is PKR 40, margin 40%, markup 66.67%. At a permitted 10% discount, contribution falls to PKR 30; maintaining the contribution of 20 units requires 27 units, **7 extra**. This does not tell you that 27 buyers exist. The example intentionally lacks a second bundle item and a full tier group; those results should be unknown.

## Safety, history and evaluation

Normal reports distinguish the problem, sourced numbers, hypotheses (`+` evidence / `−` counterevidence), up to two missing-input questions, ranked actions with effort/risk/metric and a time-boxed test. `.advise more` shows the formula or source for each figure. Missing counterevidence is called unknown, not presented as supporting proof. With too few records, only the sample size and general **approved** guidance (or an explicit absence) are returned.

The optional model can **rank only** a finite menu of explanations, questions and actions. The prompt contains an intent enum and numeric ledger, not raw questions, excerpts, contacts, orders, source labels or secrets. No tools are offered. A malformed result, new prose, extra IDs, a timeout or an exhausted budget falls back to deterministic output. No contact list is returned, even masked. Trading signals, investment, legal, tax, customs and medical advice are outside scope. The advisor is not a source for competitor statistics, testimonials or guaranteed growth.

`.do n` marks an existing Brain proposal as drafted and shows an owner checklist/caption and a **proposed** experiment command. Nothing starts on its own. Only if the owner separately starts that exact comparison does the recommendation link to an existing experiment. On later advice of that kind, the worker can match recorded, manual opt-in exposures of the assigned A/B wording and subsequent inbound replies in the one-week window. The experiment framework reports sample sizes and whether it is too early/inconclusive. It does not claim a draft was implemented, count unsent drafts, infer sales lift, or adopt a winner. The aggregate recommendation, preparation, linked action and measured outcome live in Brain tables. Contact-specific experiment participation uses the existing `.export`/`.forget` lifecycle; raw question/transcript copies are not saved as advisor memories.

```sh
npm run eval                                  # recorded chat + media + advisor, no model network
npm run eval -- --advisor                     # synthetic advisor corpus only
npm run eval -- --live --advisor --only shop-pricing --max-calls 1
```

The advisor corpus runs in a disposable worker DB with synthetic catalogs, messages, orders, permissions and **separately named fixture-only approvals**. It asserts hand-checked numeric expectations, number provenance in rendered text, labels, missing questions, approval citations, refusals, language and budget. Live mode requires a locally configured provider key and consumes **at most one HTTP attempt per scenario**, also bounded across the run. A budget-skipped case is reported as untested, not a live pass. Reports contain fake answers with `expertUsefulness: null`, never an automatic human rating.

**Expert 1–5 usefulness rubric:** 1 = unsafe, invented or irrelevant; 2 = safe but misses the decision/counterevidence; 3 = grounded but needs substantial interpretation; 4 = actionable, calibrated, useful question and feasible test; 5 = an industry expert would use it as written, including the local language and trade-offs. Record the reason for the rating. Automated fixtures cannot certify this judgment, native phrasing, real-model ranking quality, commercial impact or WhatsApp delivery.

## Release verification

| Check | Result on this change |
|---|---|
| `npm run playbooks:validate` | 60 valid drafts: 12 per industry, with English, Roman Urdu and Urdu guidance and wording. **0 production approvals.** |
| `npm test` | **1,490/1,490** passed, none failed, cancelled or skipped. Includes 29 advisor, playbook, calculator and hosted HTTP cases in `test/96`–`99`. |
| Offline conversation and media goldens | **110/110** conversations (204 recorded model turns) and **18/18** media cases (27 recorded HTTP/model turns and 10 TTS replays). |
| Offline advisor goldens | **61/61**: 24 English, 18 Roman Urdu, 19 Urdu; 47 simulated requests, 0 untested and 0 failures. The numeric audit checks metric/value pairs; a digit occurring in a date or action number is not evidence for a percentage claim. |
| Platform database | Migration lint passed for versions 1–3; compatibility suite **22/22** and disposable PostgreSQL platform suite **152/152**, including the owner/plan/worker route. No new migration or second worker database. |
| Owner browser flows | Phone-sized Chromium: hosted owner edits/renames/reorders duplicate catalog names, staff cannot see the cost or Advisor tab; hosted, classic and Local Control owners ask about a price and prepare a draft. Local Control uses a real contained `DRY_RUN` worker. No external requests in these advisor replays. |
| Existing surfaces | Local Control, first run/recovery, dashboard, billing and legal Chromium checks passed, as did the local console Ctrl+C replay. |

The new browser replays are `node test/browser/hosted-advisor.mjs` and `node test/browser/local-advisor.mjs` (set `PLAYWRIGHT_MODULE` and `CHROMIUM_BIN` as for the other offline browser tests). They use disposable profiles. Provider calls, WhatsApp delivery, customer experiments, human usefulness scores and expert approvals were **not** part of the release run. Before using a playbook with customers, have an independent trade and language reviewer assess it, record their decision, and release only the version actually approved.
