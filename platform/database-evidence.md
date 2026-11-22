# Phase 8, Part 1: inventory and verification

**Decision:** PostgreSQL is an opt-in control-plane backend. SQLite remains valid and faster for some single-server reads. There was no hosted project access, live cutover or bot migration. The [runbook](README.md) is the operator entry point.

## Step 0 inventory (before changing code)

No database binaries were tracked. Filename-only inventory in this checkout: one `platform/data/platform.db`, one `demo/data/assistant.db`, one `tenants/<slug>/tmp/probe-data/assistant.db`, one `tenants/<slug>/tmp/sandbox-data/assistant.db`. No existing image or WhatsApp session was used as a development fixture.

| Store/family | Openers and copies | In scope? |
|---|---|---|
| `${PLATFORM_DIR:-platform/data}/platform.db`, explicit `initPlatformDb({file})`, temporary `.tmp` save | `platform/db.js`, called at startup/first platform route by `index.js`/`routes.js`; `readSnapshot` opens a copy for doctor and `platform/scripts/exportKeys.js`. Auth, BYOK, onboarding, reporting, billing and operator all depend on this store. | Yes: the **one** business-data source. |
| `${DATA_DIR}/assistant.db` or explicit `initDB({file})` | `src/utils/db.js`, `tenantStore.js`, image validation in `dbImages.js`; each bot, demo, probe or sandbox has its own directory. `scripts/simulate.js` opens `simulator.db` in simulator data. | No. |
| Previous-good `.db.prev`, quarantined/temporary images, timestamp–digest `.sqlite` daily snapshots, optional mirrors and manual bundle/scratch `assistant.db` | `src/utils/dbFiles.js`, `dbSnapshots.js`, `src/services/dbBackup.js`, `scripts/{backup,restore,db-restore-test,doctor}.js`; these are copies of the tenant family, not platform stores. | No. |
| WhatsApp session dirs, worker `.env`, JSON/JSONL usage/report journals, billing leases/proofs/outboxes | Files, not SQL databases. The app still needs the associated private volumes. | No SQL copy. |

**Platform: 43 tables + 2 views.**

- Core (16): `accounts`, `sessions`, `otp_codes`, `consents`, `plans`, `tenants`, `memberships`, `tenant_secrets`, `wizard_drafts`, `usage_events`, `platform_audit`, `platform_notifications`, `trial_numbers`, `tenant_keys`, `compatibility_runs`, `settings_undo`.
- Install/guard (2): `operator_guard`, `number_identity_salt`.
- Reporting (9): `report_schema`, `r_days`, `r_people`, `r_facts`, `r_cards`, `r_state`, `r_usage`, `r_meter`, `r_cursor`.
- Billing (16): `b_plan`, `b_config`, `b_sub`, `b_event`, `b_transition`, `b_sequence`, `b_invoice`, `b_review`, `b_payment`, `b_reversal`, `b_proof`, `b_refund`, `b_delivery`, `b_provider_event`, `b_churn`, `b_anonymous`. `b_card` and `b_confirmed` are views. `sqlite_sequence` supplies identity high-water metadata, not business rows. PG adds **two** private infrastructure tables (`schema_migrations`, `db_canary`), not two new copy targets.

**Bot: 68 tables, all excluded.** The 59 in `src/utils/db.js`: `contacts`, `media_daily`, `messages`, `reply_reviews`, `seen_messages`, `facts`, `summaries`, `intake`, `leads`, `followups`, `pending`, `usage`, `events`, `outbox`, `outbound_messages`, `cloud_messages`, `cloud_windows`, `growth_optouts`, `growth_sends`, `growth_drafts`, `booking_reminders`, `calls`, `image_embeddings`, `mcp_calls`, `mcp_idempotency`, `incidents`, `privacy_requests`, `privacy_audit`, `contact_tags`, `tracked_sources`, `contact_sources`, `contact_notes`, `order_events`, `admin_audit`, `settings`, `knowledge`, `tool_calls`, `tool_confirmations`, `bookings`, `orders`, `decision_requests`, `decision_events`, `payment_proofs`, `decisions`, `message_intents`, `review_asks`, `objection_attempts`, `referrals`, `reactivation_log`, `tenant_usage`, `pending_rules`, `agent_chats`, `agent_events`, `brain_decisions`, `brain_proposals`, `goals`, `experiments`, `experiment_sends`, `brain_weights`. Additional 9 from reporting/reply guard/provider trace/billing meter: `report_coverage`, `report_lead_index`, `report_signals`, `report_sources`, `report_archive`, `chat_claims`, `llm_trace`, `billing_counts`, `billing_notice`. `reviewQueue` also creates the already-counted `reply_reviews`.

**What wasn't already portable:** `platform/db.js` had a textual `?` placeholder swap and `schema.js` a partial core PG DDL preview. Neither was a driver, a transaction, nor a report/billing migration. Runtime used `new SQL.Database(bytes)`, `prepare/bind/step/getAsObject/free`, `run`, `exec().values`, `create_function`, `getRowsModified`, `last_insert_rowid()`, `export()` and a five-second whole-file save; durable ledger commits also flushed. `reportStore.batch` directly prepared statements. Upgrades use `PRAGMA table_info/user_version/secure_delete`, `VACUUM`, GLOB, SQLite triggers/`RAISE(ABORT)` and `typeof` money checks. Report/billing queries depend on rowid tie-breaks, OR IGNORE/REPLACE, untargeted upsert, scalar MAX, boolean/numeric aggregation, date substrings, `strftime`, `json_extract`, `GROUP_CONCAT` and case-sensitive output labels. Existing checks covered spelling, not PostgreSQL concurrency, role denial, FORCE RLS, TLS, pool exhaustion or cross-engine restores. The old usage UID index wasn't unique; idempotency for a payment ID alone couldn't serialize *different* payments against one invoice. [The runbook](README.md#runtime-boundary-and-future-bot-storage) describes the actual boundary and future options.

## Reproduce

```sh
npm test                              # original suite, default SQLite
npm run eval                          # deterministic chat + recorded media
npm run platform:lint-db              # all versioned SQL + no unchecked files in migrations/
npm run platform:test-db              # adapter, lint and real PG security/copy/race/restore tests
npm run platform:test-postgres        # each legacy platform suite in its own real PG database
npm run platform:benchmark-db         # or: -- sqlite / -- postgres
```

For PG tests only, supply `PLATFORM_TEST_ADMIN_URL` for the dedicated local `fixture_admin` login to the `postgres` maintenance DB on loopback and `PLATFORM_DB_CA_FILE`. The harness refuses a remote/project endpoint, generates disposable DB names and derives disposable fixture credentials without logging them; it tears down the databases. Never use these setup helpers in production. Missing PG produces an **explicit skip** locally; the PG CI job requires its service. Node 22.15+ for the fixture module hooks. Use matching `pg_dump`/`pg_restore` on PATH. The new [workflow](../.github/workflows/platform-postgres.yml) has a SQLite job and a real PostgreSQL 16 service, local certificate, password auth and role separation. The inherited workflow and `test/` were not edited.

### Evidence from this checkout

| Check | Result |
|---|---|
| Entire original test command | **1,380 passed**, 0 failed, 0 skipped; includes original platform tests and tenant durability/media suites. |
| Real PG run of the 14 platform suites (62, 70, 72–77, 80–84, 86) | **145 passed** under the restricted app login. Four physical SQLite contracts run on SQLite only: file mode/location, pre-BYOK file upgrade, v2 missing-mount/freelist upgrade, and rewriting a deliberately unsafe legacy meter value on file reopen. No SQLite-file emulation in the production PG adapter. |
| New `platform:test-db` | **8 passed**, 0 skipped with real PG: three config/lint/SQLite tests; five real database scenarios. Two concurrent migration clients, repeat/no-op and changed-history refusal; independent app connections concurrently accept the same payment and distinct partials, reverse, claim trials and refresh a replay cursor. Racing clients admitted only one tenant into a one-slot account, consumed one reset code once, created one key slot for a duplicate add, and sent one leased fixture notification. Rotating against revocation left no envelope in the revoked row. The existing PG lifecycle suite also exercises expiry, restart/backoff, plan changes and a renewal racing a pending deletion. |
| Actual permission evidence | Default inspection READ ONLY; successful rolled-back write probe; API-role SELECT/DELETE and app CREATE/TRUNCATE/ledger-write denial at the database. Intentional non-forced RLS, stray SELECT/TRUNCATE, column-only UPDATE, sequence UPDATE, dangerous LOGIN, exposed schema setting, swapped credentials and untrusted local CA tested negatively. A one-connection pool timed out rather than hanging and recovered after release. CLI tests check output for the configured credential strings without printing them. |
| Copy/cutover/rollback | Dry-run didn't seed the target; actual copy and exact repeat verified all 43 tables. Same-count changed destination and changed identity high-water refused. Orphaned parent and duplicate natural-key cases failed at preflight, including dry-run. Unsafe legacy JSON rolled back the copy. Private key envelope, signing session, paid invoice/entitlement, report row, insertion order and deleted-ID high-water survive. Switched back to the original, byte-identical, no-customer-write SQLite image and rechecked. |
| Backup | Real `pg_dump` custom archive, AES-GCM, `pg_restore` into an empty separate database, live scratch ACL check and **45** table checksums. Tampered ciphertext and an existing nonempty scratch refused. Not a provider-managed backup or hosted restore. |
| Evaluation | **110/110 chat**, 0 warnings, 212 recorded turns; **18/18 media**, 27 recorded HTTP/model turns and 10 TTS replays. No external model traffic. |

SQLite and PostgreSQL tests use invented accounts and receipts. Tests which previously inspected raw file contents inspect *actual logical row values*, not purported physical PG heap bytes. The PG fixture uses deferred FKs for its out-of-order seed, valid timestamps/parents, explicit grouping, and a separate fixture DDL login for the tests that intentionally take a raw ledger offline or reconstruct a v1 delivery table. Test expectations and app role privileges are not relaxed. The live verifier tests are not SQL mocks. Mail, payment-provider, WhatsApp, model and media replays remain fixtures. In the sandbox, local ffmpeg and an offline fetch guard were used; a half-installed optional vision package was removed from the ignored dependency directory to restore the original optional-package-absent configuration.

## Benchmark: 50 tenants × 90 local dates

The [engine-aware edition](bench/fleet.mjs) uses the historical fleet seeder/page mix, separate load driver, and a fresh real HTTP server per endpoint; synthetic owner sessions, no provider calls. Linux x64, Node 22.22.3, 2 available CPUs, sql.js 1.14.1 vs local PostgreSQL 16.16 over verified TLS. Same data on both: 4,500 day buckets, 18,000 people, 63,000 facts, 13,500 cards, 4,500 usage events, 9,000 usage buckets, 4,500 meter rows, 50 sessions. This is a shared sandbox, not an SLA.

| Final run | SQLite | PostgreSQL |
|---|---:|---:|
| Seed time | 18.6 s | 57.0 s |
| Size at 50 tenants (file / whole test database) | 23.7 MiB | 41.6 MiB |
| Mixed, 1 client: throughput / p95 | 102.0 req/s / 20.4 ms | 35.8 req/s / 46.7 ms |
| Mixed, 8 clients: throughput / p95 | 111.4 req/s / 154.0 ms | 38.0 req/s / 399.6 ms |
| Changed 90-date production import | 386.7 ms | 1,910.1 ms (report thread, including startup) |
| Callback already queued on the HTTP event loop during that import | **386.9 ms** | **2.6 ms** |
| Simultaneous burst of 8 reads during import, p95 | 496.0 ms | 209.5 ms |
| Same PG import deliberately called inline, total / queued callback | — | 1,444.1 / **1,444.4 ms** |

Warm, eight-client HTTP p95 in ms, SQLite / PG: overview **180 / 394**, agents **112 / 349**, leads **65 / 222**, payments **97 / 286**, usage **231 / 567**, analytics **174 / 321**, health **95 / 172**, data **84 / 261**, operator fleet **515 / 2,161**. A prior run of the same scale gave mixed p95 **88 / 213 ms** and import callback **347 / 1.6 ms**: absolute latency varies, the direction did not. PG `flush()` is a no-op because commit is durable, not a zero-cost disk checkpoint; the sizes include different engine overheads.

**Decision implication:** offloading helps the HTTP loop during a rollup; it does not make the import itself faster. The synchronous compatibility boundary waits for each PG round trip. The operator fleet page is the worst case. Do not assume hosted or cross-region PG will meet a SQLite latency target. Measure with the actual region, pool mode, network and concurrency, especially the operator page, before choosing PG. Moving remaining request paths to batched async queries is future work.

## Changed-file map and deployment-only gates

- [`storage/`](storage/): `config.js`, `adapter.js`, `postgres.js`, `sql.js`, `legacy.js`, `legacy-worker.js`, `report-dispatch.js`, `report-worker.js`, `migrate.js`, `copy.js`, `backup.js`, `security.js`, `privacy.js`, `bootstrap.sql`, `migrations/{001_platform,002_delivery_attempts}.sql`.
- Existing `platform/`: `db.js`, `schema.js`, `accounts.js`, `audit.js`, `keys.js`, `plans.js`, `provisioning.js`, `operatorAuth.js`, `usage.js`, `reportStore.js`, `dashboard.js`, `routes.js`, `diagnostics.js`; `billing/{catalog,jobs,overview,payments,privacy,subscriptions}.js` for shared SQL and transaction boundaries.
- `platform/scripts/database.js`; `platform/bench/fleet.mjs`; `platform/tests/` fixture, lint, migration, ACL/negative, concurrency, backup, CLI, parity and benchmark runners; this evidence and `platform/README.md`. Root changes only: `package.json`, `package-lock.json` (`pg` and scripts), new `.github/workflows/platform-postgres.yml`.
- **Not verified on hosted Supabase:** actual project region/RTT, managed roles and grants, Dashboard/API exposure or RPC wrappers, Supavisor direct/session/transaction endpoints, provider CA/SSL enforcement, server-IP restrictions, Security Advisor results, plan/pause behavior, managed backup retention and actual hosted recovery. Official [documentation findings](README.md#official-supabase-facts-checked-before-implementation) describe what to check. A local TLS handshake, a declared pool mode, fixture roles and a successful logical restore do not establish those facts about a project.
