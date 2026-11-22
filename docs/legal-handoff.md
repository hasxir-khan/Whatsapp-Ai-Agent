# Legal pages, consent and cookies — release handoff

**Implemented, not published.** Start at `/platform/legal` for the public pages and `/platform/operator/legal` to prepare a release. No company facts have been filled in, no production database was migrated, and no live analytics property, mailbox or customer account was used. The [operator guide and lawyer review checklist](../README.md#legal-pages-consent-and-cookies) are part of this change.

### Acceptance evidence

| Check | Result on fake data |
|---|---|
| `npm test` (SQLite/default) | **1,392 passed**, zero failures or skips. Includes all 1,380 original cases and 12 new checks. |
| `platform:test-postgres` | **150 passed** in 15 files on disposable TLS PostgreSQL 16. The four pre-existing SQLite file-format cases run on SQLite rather than on PostgreSQL. |
| `platform:lint-db` / `platform:test-db` | Migrations **1, 2, 3** linted; **22 passed** with no skips. Includes populated v2→v3 privacy cleanup, 46-table canonical copy/retry, nonempty immutable legal documents and receipts, role/RLS checks and a 48-table encrypted restore into an empty private database. The restricted scratch login read back identical facts, document snapshots and all three populated receipts. |
| `npm run eval` | **110/110** scenarios, zero warnings, 212 recorded model turns; **18/18** media cases, 27 recorded HTTP/model turns and 10 TTS replays. No provider traffic. |
| Offline Chromium, real HTTPS cookies and keyboard | Separate fake app and marketing hosts. Default-denied queue, equal choices, focus/labels, rejection across reload, granular grant, failed saves and withdrawal across two tabs, GA-cookie cleanup, GPC, signed expiry and host isolation. Three **stubbed** tag loads under valid grants; zero external network requests. Not a live Google test. |

The same legal HTTP tests ran on both backends. They exercise actual owner, staff, outsider and MFA operator sessions, strict CSRF, stale versions/previews, rejected subject substitution, scheduled and material releases, idempotent scoped DPA receipts, export/erasure and immutable historical pages. With analytics enabled in the fixture, authenticated app, report, billing and operator pages still returned the original CSP and no measurement code. The mounted HTTP server reserved the marketing host before token exchange, webhooks and private worker dispatch. Worker tests used actual inbound, claimed payment-proof, protected-media and held/replayed Cloud paths without contacting WhatsApp. The SQLite CLI doctor reported the unresolved facts without changing file bytes or mtime. No original `test/` files changed. The only changes to existing test assertions were the three authorized inventory counts: **2→3 migrations, 43→46 copy tables, 45→48 backup tables**.

### Facts still needed

| Area | Unresolved template fields |
|---|---|
| Entity and requests | `[[COMPANY_NAME]]` · `[[ADDRESS]]` · `[[CONTACT_EMAIL]]` · `[[PRIVACY_CONTACT]]` |
| Contract and billing | `[[GOVERNING_LAW]]` · `[[JURISDICTION]]` · `[[LIABILITY_CAP]]` · `[[REFUND_RULES]]` · `[[TAX_WORDING]]` |
| Operations and data processing | `[[INCIDENT_NOTICE]]` · `[[BACKUP_AGEING]]` · `[[PROCESSING_LOCATIONS]]` · `[[TRANSFER_SAFEGUARDS]]` · `[[SUBPROCESSOR_NOTICE]]` |
| Recipients | `[[HOSTING_PROVIDER]]` · `[[EMAIL_PROVIDER]]` (external mail only) · `[[DATABASE_PROVIDER]]` (PostgreSQL only) |
| Publication / configuration | `[[EFFECTIVE_DATE]]` until scheduled; `[[PAYMENT_METHOD_LABEL]]` only if a configured public method label fails the safety check. |

**Before launch:** run `npm run doctor -- platform` against the intended installation; verify providers, backup jobs, real payment/refund practices, notification contacts and billing wording with the operator. Have counsel review the entity, governing law and forum, liability, data roles/transfers, retention, applicable Pakistan/UAE/EU privacy rules, WhatsApp terms, refunds and payment/tax wording. Test screen-reader announcements on target devices and inspect real browser cookies and network traces behind the actual proxy. If enabling analytics, test a consented staging property with Tag Assistant/DebugView and check its Ads/Signals settings. The [Google implementation guide](https://developers.google.com/tag-platform/security/guides/consent) describes signal ordering and updates; it does not certify this site or its legal basis.

### Changed files

Paths within each group are relative to the directory shown.

| Directory | Files |
|---|---|
| Root / documentation | `.env.example`, `package.json`, `README.md`, `platform/README.md`, `docs/legal-handoff.md` |
| `platform/legal/` | `templates.js`, `schema.js`, `store.js`, `pages.js`, `accept.js`, `operator.js`, `cookies.js`, `marketing-config.js`, `marketing.js` |
| `platform/` | `accounts.js`, `audit.js`, `db.js`, `diagnostics.js`, `http.js`, `index.js`, `operatorAuth.js`, `provisioning.js`, `reportRoutes.js`, `reportView.js`, `routes.js`, `session.js`, `settings.js`, `views.js`, `billing/routes.js` |
| `platform/public/` | `app.js`, `auth.js`, `legal-operator.js`, `legal-review.js`, `marketing-consent.js`, `marketing-measurement.js`, `marketing-mode.js` |
| `platform/storage/` | `copy.js`, `migrate.js`, `security.js`, `sql.js`, `migrations/003_legal.sql` |
| `src/` and `scripts/` | `src/boot.js`, `src/server.js`, `src/handlers/{mediaTurn,messageHandler}.js`, `src/services/{adminPanel,firstReplyDisclosure,growth,invoice,outbox,reviewAgent}.js`, `src/transport/cloud.js`, `src/utils/{db,dbPolicy}.js`, `scripts/{doctor,start}.js` |
| `platform/tests/` | `legal.test.js`, `legal-controls.test.js`, `legal-delivery.test.js`, `legal-mount.test.js`, `consent-transfer.test.js`, `legal-browser.mjs`; `platform-suite.js` registers the new parity cases, `fixture-db.js` reconstructs the prior schema for upgrade setup, and `postgres.test.js` has only the inventory-count changes. |

No runtime dependency, CDN, advertising integration or workflow file was added to the patch. Analytics remains **off** unless separately configured. Prepare the release with placeholder-free facts and a reviewed effective date/changelog, then publish with the MFA operator session; deploying the code is not legal sign-off.
