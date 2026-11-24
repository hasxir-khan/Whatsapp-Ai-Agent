# Local control handoff — Phase 9, Part 1

For startup, password recovery, key backup and rollback, use the [Windows five-minute guide](../README.md#local-control-mode-windows). This is the single-owner control mode; no change to the public marketing site or deployment.

## Where the boundary is

| Area | Implementation | Verification |
|---|---|---|
| Select the runtime | `scripts/start.js`, `scripts/local-control.js`, `platform/local/mode.js`, `platform/index.js` | Launch a real isolated classic `npm start` entry with the flag off, and the opt-in entry with it on. Only the latter creates local control state. A configured hosted mount and `npm run platform` remain hosted. |
| Adopt and recover | `platform/local/files.js` | Register resolved paths and original worker namespace; make exclusive original-profile backups; compare revisions, write atomically and undo. Test byte-for-byte BOM/CRLF preservation, missing profiles, repeat adoption, external edits, lock contention, drive paths, spaces and junction refusal. Neither adoption nor rollback touches sessions, dotenv or the bot DB. |
| Owner access | `platform/local/auth.js`, `server.js`, shared platform HTTP, cookie and crypto helpers | Five-minute, digest-only, one-use capability in a URL fragment; exchange is POST-only. A first-use session cannot read settings or run a worker before setting a password. Password hash persists; browser sessions do not survive a controller restart. Mutations require the canonical Origin, JSON and the signed-in session's CSRF token. Remote access adds HTTPS origin, strong token and password, not emailed codes. |
| Settings and keys | `platform/local/settings.js`, `keys.js`, `worker-env.js`, `public/`; `src/config/env.js` | One catalogue drives forms, validation, saving and reading. Round-trip the whole catalogue, including the restrictive response policy, both rosters and language lists, catalog rows, multi-agent settings, intake, voice and payments. Start a fresh Node process against the saved settings. Try invalid and stale patches. Check encryption, wrong master, swapped envelopes, explicit fallback/disable and backup exclusions. |
| Start, stop and link | `platform/local/supervisor.js`, `windows-job.js`, `worker.js`; hooks in `src/boot.js`, `src/transport/baileys.js` | Fake device supplies QR, then code, then live status. Fake worker starts a real helper process. Stop, restart, forced controller death and bounded crash retries leave no running fixture processes. The browser sees only an observed message time, categorized alerts and provider health, not messages or raw provider errors. |
| Diagnostics | `platform/local/doctor.js`, `scripts/doctor.js`, `scripts/backup.js`, `scripts/scan-secrets.js`, `.gitignore` | Local doctor checks adoption, protected key storage and competing sessions without a network request, restore, or DB write. The private control directory is neither an export source nor committable runtime data. |

The settings editor is not a raw `.env` download. It exposes owner identity, languages, hours, response policy, personal/decision rosters, catalog/FAQs, policies, payment instructions and proof rules, intake/import limits, voice/video, conversation timing, existing **and new** agents, feature switches, and non-secret worker preferences. Host paths, Cloud credentials, integrations' credentials, network/TLS, email, operator secrets and billing are not writable through profile fields. Changing the owner-command number does not silently relink a handset.

## Reproduce without an account or handset

- `node --test test/93-local-control.test.js` uses disposable fake installs, provider strings and subprocesses. It also runs on Windows; install optional dependencies to exercise the native Job Object path there.
- `node test/browser/local-control.mjs` is the optional **real Chromium** check. Supply `PLAYWRIGHT_MODULE` and `CHROMIUM_BIN` for an installed offline browser. At 390 px it creates a local password, signs out/in, saves/undoes a setting, stores a synthetic key, links by fake QR/code and starts/stops a fixture worker. It rejects requests outside the temporary loopback origin.
- `npm test` and `npm run eval` exercise the existing bot and hosted platform as well. Existing test files were not modified. Database lint, SQLite compatibility and the disposable PostgreSQL suite are independent regression checks, not a requirement to install Postgres on the laptop.

## Results in the Linux sandbox

| Check | Result |
|---|---|
| `npm test` | **1,440 / 1,440**, zero failed, cancelled or skipped. Includes 12 new local-control tests; all 1,428 prior tests were left intact. |
| Local settings | All **207** field definitions saved and read back against a synthetic install. A separate fresh worker config check verified effective languages, number, policy, catalog, voice and masked legacy keys. |
| `npm run eval` | **110 / 110** recorded conversations, **18 / 18** media scenarios; no live provider. |
| Storage regression | Migration lint 1–3; **22 / 22** database tests; **151 / 151** across 15 disposable PostgreSQL test files. Test server stopped. |
| Browser and terminal | Chromium owner journey passed at 390 px, with no off-origin requests or horizontal overflow. A private pseudo-terminal ran the actual launcher and real **dry** worker; after SIGINT the PID and locks were gone. No ticket, password, cookie or master appeared on normal stdout. |

These results do not establish WhatsApp delivery, Windows ACLs, native Windows job assignment or console-close behavior on a real laptop.

## What still needs an actual laptop and handset

1. On the target Windows account, inspect the checkout ACL, install optional packages, run `npm.cmd run doctor -- local`, then start the controller. Check the terminal hyperlink, private browser login and native library loading. On a restrictive corporate machine, job assignment must fail closed rather than launch an uncontained worker.
2. With a test phone, check QR rotation, phone-number pairing, link-only silence, then **Start answering** and exchange a harmless message with an allowed test contact. Check the message timestamp. Check real provider availability separately; a configured key is not proof that its quota or model access works.
3. Record the worker PID using Task Manager. Test **Stop worker**, `Ctrl+C`, then closing a new console window while a worker is running. Verify the recorded PID and any helpers are gone; don't stop other `node.exe` processes. Reopen and verify the same linked session is reused.
4. If a reverse proxy is intentionally enabled, verify the certificate, forwarded canonical Host, Secure cookie and firewall on the actual network. The launcher is not a TLS terminator. For unlink, also check Linked devices on the phone. Use a disposable install for a recovery rehearsal, not the only copy of a customer's login.
