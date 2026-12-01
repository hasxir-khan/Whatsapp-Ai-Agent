# Tenant bot SQLite: recovery and restore runbook

**If a worker refuses to open its database, stop its supervisor from restarting it. Preserve the volume. Do not delete `data/`, remove a privacy record, or start a second writer.** The bot can recover a previous image; a blank database is not recovery.

This applies to one worker’s `DATA_DIR/assistant.db`, not the platform database, WhatsApp session, keys, or configuration. The storage engine, schema and historical bootstrap code are unchanged. No data migration is required.

**Opted into Windows local control?** Use the [guided local recovery card](local-control.md#windows-first-run-fix-pass). A supervised local worker refuses damaged or lost data; it does **not** take the classic automatic fallback path below. Adoption is not a restore. A deliberate restore keeps the original live bytes in quarantine, verifies the selected image again, and leaves the worker stopped.

## What the classic worker does

- Ordinary SQL updates are grouped on the existing 15-second timer. A conversation-history insert, deleted-message cache insert, pending reply, outbox enqueue/status change and retry-store acknowledgement cross a **synchronous durability boundary**. Existing explicit checkpoints remain. A checkpoint exports the whole sql.js image; a private, exclusive temp file is written in the destination directory, file-synced, atomically renamed and, where supported, the parent directory synced (see [Windows compatibility](#windows-compatibility)). The previous committed bytes are published as `assistant.db.prev` without moving the live name out of the way. A failed checkpoint does not report success; it stays dirty for retry. Normal exit and delivered `SIGINT`/`SIGTERM` events flush dirty state; force-killing a process does not run these handlers. This protects completed DB writes, not a message still in the network or handler, or exactly-once delivery by WhatsApp.
- On start, check the SQLite header/page length, `PRAGMA integrity_check` and required bot tables. A valid live image wins. A damaged/empty live image is renamed to `assistant.db.quarantine-<id>` in the private data directory. Try the verified previous image, then verified snapshots newest first (local and configured mirror). A bad candidate is not installed; expired, wrong-tenant and pre-erasure snapshots are not eligible. If nothing qualifies, **refuse to start**. A genuinely new installation with no prior state is the only automatic empty start.
- A small `assistant.db.safety.json` records timestamps, byte counts, verification, privacy generation and recovery notification state, not conversations. The startup warning identifies the recovery **source**, not records. A single integrity/quarantine incident is sent to the owner when reachable, and to the existing alert webhook if configured; successful channels are remembered independently. When no database can open, the webhook and operator logs still work without a transport. With neither channel available, an owner message cannot be delivered: monitor failed starts out of band. As with any remote notification, a crash between remote acceptance and the local receipt can cause a repeat.
- The writer checks for a due snapshot on boot and hourly, taking one per UTC date; missed/failed jobs retry. It flushes pending DB writes, reads an immutable committed image, applies the retention/forget policy to a **separate** SQLite connection, compacts it, syncs the candidate and reopens the bytes on disk for checksum, tenant binding and full integrity verification **before publication**. A concurrent write is wholly before or after the capture. A concurrent erasure invalidates an in-flight capture. A failed mirror does not erase a successful local result or generate an extra local snapshot on every retry.

### Configuration and monitoring

| Setting | Meaning |
|---|---|
| `DATA_DIR`, `TENANT`, `ENV_FILE` | Use the actual worker environment. The default filename is `assistant.db`; an explicitly opened simulator DB writes only its own file. Run one writer per DB. |
| `DB_BACKUP_DIR` | Dedicated private backup root. Default: sibling `<absolute DATA_DIR>-backups`. Each tenant/DB filename gets its own `bot-…` namespace. Do not share a backup root between installations using the same slug and filename. **Mount persistent storage** here if the data directory itself is the only persistent mount. |
| `DB_BACKUP_RETENTION_DAYS` | Positive whole days; default **14**. On a maintenance pass, prune only managed images in that namespace by capture time, not file mtime. Restore rejects an expired image even if the worker was offline at the cutoff. |
| `DB_BACKUP_OFFSITE_DIR` | Optional **existing**, separately mounted private folder. The same snapshot is verified there; no shell command, provider SDK or credentials. Local and off-host roots must be outside live data. A second path on the same physical disk is **not** disaster recovery. Monitor that the intended mount is really present. |
| `DISK_WARN_PERCENT`, `DISK_BAD_PERCENT` | Defaults **10% / 5% free** on the live-data filesystem. Monitor the separate backup filesystems on the host too. |
| `features.healthAlerts`, `ALERT_WEBHOOK_URL` | Existing opt-in health incidents. Low disk, a backup **strictly over 48h** old, or a failed backup can alert. Missing on a new install has a 48h grace period; a failed attempt does not. DB incidents do not re-page just because the generic cooldown elapsed. Recovery from a bad live DB also has an independent pending owner notice. |

`.health`, plain `.status`, and `npm run doctor -- memory` show DB size, change in on-disk bytes since the UTC day’s starting sample, free bytes/percentage and thresholds, age/eligibility of the last good snapshot, last backup attempt (including mirror failure), last integrity check, quarantine and last scratch drill. “Not tested yet” is not success. Doctor opens a verified **read-only copy**: it does not create a DB, run migrations, repair, or install an exit writer. An explicitly configured `BACKUP_DIR` continues to monitor *manual bundles* separately; a fresh ZIP/gzip is never proof of SQLite health.

The service account needs write/fsync/rename permission on these filesystems. On POSIX the worker uses `0700` for its directories and `0600` for DB images, private temp files, status records, snapshots, quarantine and generated owner exports. Use dedicated paths: do not point a private root at a shared mount root or home directory. Keep your own snapshots and scratch space encrypted and accessible only to the recovery operator. Allow space for **live + previous + temporary images**, retained snapshots and the restore drill. sql.js needs memory for its live DB, exports, verification and compaction copies.

## Windows compatibility

**What a successful checkpoint means.** The complete regular temp file was flushed and its name atomically replaced in the same directory. A file flush or replacement error is fatal on **every** platform; there is no copy/delete fallback. An unsuccessful pre-rename write does not truncate the last committed live image. Once a rename has happened, a later directory-sync error can report failure even though the new name is already visible.

| Filesystem / worker | Publication of the directory entry |
|---|---|
| POSIX, directory fsync supported | Flush newly created directory entries and fsync the parent after rename. |
| Non-Windows filesystem rejecting directory open/fsync with `EPERM`, `EISDIR`, `EINVAL` or `ENOTSUP` | Only that directory operation is optional. Other failures, including `EIO`, `ENOSPC`, `EACCES` and close errors, still propagate. |
| Windows classic worker, demo, simulator | Never open a directory for fsync. File fsync and the same-directory rename remain mandatory. Do not assume the newest name survives a power cut. |
| Windows guided Local Control worker / recovery | Also skips directory fsync. Still requires `MoveFileExW` with replace-existing and write-through flags for publication, and fails if it cannot complete it. This is a stronger request, not a power-loss test of the laptop, controller cache or SMB server. |

**Permissions and diagnosis.** Set the access controls on dedicated data, backup and scratch roots as the worker account. `0600`/`0700` do not establish user-only access on NTFS. Windows snapshots must pass the owner/allow-entry ACL check; an unavailable check or broadly readable snapshot stays ineligible, not “fixed” by changing mode bits. `doctor -- memory` measures the nearest existing directory on the configured volume with `statfsSync` (Windows fallback: `GetDiskFreeSpaceExW`). For new data it checks create rights without creating anything. Without optional `koffi` it cannot verify the NTFS DACL; it says so. Preflight is not a guarantee against a later lock, full disk or mount change.

Read the **operation and code** together: `fsync file (ENOSPC)` means free space; `rename (EBUSY)` means look for a file lock; `create directory (ENOTDIR)` means correct the configured path. Do not remove the DB, its safety records or locks as a diagnostic. If Local Control's worker fails during DB initialization it stops without automatic restart. Its private log, terminal and authenticated status render a fixed diagnosis, not the exception string, SQL, filenames, QR or provider output. If even the log is unwritable, the terminal/status still report the reason and the log-write failure.

### Reproduction and regression inventory

Baseline: arena head `2066c99`, disposable data, Node 22 on Linux, injected Windows file-handle and path semantics. **CONFIRMED** below means observed under that fault, not a claim of native Windows execution.

| Case | Before the fix | Regression check |
|---|---|---|
| Fresh standalone worker, demo, simulator; directory handle denied | **CONFIRMED:** all three exited 1 before DB readiness under directory `EPERM`. **NOT REPRODUCED** in the opted-in guided Windows branch: it was already avoiding this handle. | [T100](../test/100-windows-storage.test.js): real dry worker, reopen, canned demo and separate simulator DB; unsupported directory open/flush vs fatal file/storage errors. |
| Checkpoint on full volume / busy target | **CONFIRMED:** injected file flush lost its code and operation. A locked partial could also replace the rename error with a cleanup error. A second in-process `initDB()` could appear ready after a failed first commit. | T100: committed bytes, error identity, file flush before rename, explicit retry. [T87](../test/87-db-durability.test.js): dirty retry and crash/reopen. |
| Guided init failure crosses worker boundary | **CONFIRMED:** file `ENOSPC` became a generic boot error in the parent/log. **NOT REPRODUCED:** unbounded Local Control retry; the prior cap already worked. | [T94](../test/94-local-first-run.test.js): real failed worker, one attempt, same allowlisted reason in log, terminal, and the status used by the UI. Other bounded retries still run. |
| File-only sync and snapshot permission checks | **CONFIRMED:** denying a flush on a read-only Windows-style file handle refused a platform SQLite transaction. Standalone snapshot checks mistook emulated `0666` for the ACL. | T100: platform flush needs write access and never acknowledges a failed commit. T94: both Windows modes accept/reject according to the ACL; guided write-through failure is fatal. |
| Paths and module entry points | **CONFIRMED:** URL `.pathname` produced `C:\C:\…`, retained `%20` and dropped UNC authority; manual `file://` CLI guards did not match. In a checkout/temp path with `#`, raw paths used as ESM imports also failed. Unavailable volume root could recurse to stack exhaustion. | T16/39/48/50/78/79/93/100: OS path ↔ file URL, drive, UNC, backslashes, spaces, `#`, real CLI entry and missing root. HTTP routes and Postgres URL database names remain URL paths. |
| Doctor before first start | **CONFIRMED:** no free-space result if the data directory did not yet exist, and a non-directory parent was reported as a failed read-only DB check. **NOT REPRODUCED:** total lack of disk monitoring on a valid volume. | T100/T89: free space on existing ancestor, fallback, access denied vs corrupt, no probe file; NTFS ACL guidance. |
| Unix-only test expectations | **CONFIRMED:** NTFS-style mode bits failed hook/proof/DB assertions. TerminateProcess-style exit status failed signal-name and graceful POSIX shutdown assertions. **NOT REPRODUCED:** a process leak in the Linux group-shutdown tests. | T50/59/62/68/72/76/80/81/87/88/93 and PG: only POSIX mode subchecks skip with a reason. T87/94/95 keep actual crash, restart, scoped-stop and descendant checks; NTFS junctions replace privileged directory symlinks. |

**Sync-site audit (`src`, `platform`, `scripts`).** Directory sync is centralized in `src/utils/dbFiles.js` (new parents, rename); its other callers are the tenant-store quarantine, snapshot pruning and `commitForget` export cleanup. Regular-file fsync sites are `dbFiles.publish`, `src/services/tenantReports.js` (report temp), `platform/local/files.js` (exclusive control file) and `platform/db.js` (durable platform SQLite save). No script contains a separate fsync implementation.

**Where to review the changes:**

- Publication, diagnosis and free space: `src/utils/{db,dbFiles,dbErrors,windowsDbFiles}.js`, `src/services/health.js`, `platform/db.js`, `scripts/doctor.js`.
- Worker-to-operator reporting: `platform/local/{worker,supervisor,worker-log}.js`. The existing UI renders the signed-in status field `lastExit.cause` as text; it needed no new endpoint.
- File URLs and CLI entry: `src/eval/index.js`, `scripts/{eval,install-hooks,scan-secrets}.js`, tests 16/39/48/50/78/79. T53's fixture now measures its cooldown against its own send time, not the host wall clock.
- Portability tests: the suites listed in the table, `test/posix.js`, `test/fixtures/{db-worker.mjs,windows-storage.cjs,windows-path-mount.cjs}`, and `platform/tests/postgres.test.js`. The native smoke entry is `scripts/windows-smoke.js` in `package.json`.

**Run it.** On a Windows laptop with Node 22, Git and optional native dependencies installed, run `npm.cmd run test:windows-smoke` from a checkout private to the Windows account. It prints a verdict per group, exits nonzero on failure and uses disposable data, not a linked phone. `npm.cmd test` and `npm.cmd run eval` exercise the full offline suites (install ffmpeg for media coverage). On Linux, the same smoke command labels itself *portable checks only*. To replay the URL boundary on Node 22 in a Linux checkout containing spaces, use the following environment **only for testing**:

```sh
export NODE_OPTIONS="--require=\"$PWD/test/fixtures/windows-path-mount.cjs\""
npm test && npm run eval
unset NODE_OPTIONS
```

**Validation of implementation `c286853` (Linux, Node 22.22.3, fake data, ffmpeg available):**

| Check | Linux | Drive/UNC path replay on Linux |
|---|---:|---:|
| `npm test` | 1,526 passed, 0 skipped | 1,526 passed, 0 skipped |
| `npm run eval` (recorded chat / media / advisor) | 110 / 18 / 61 passed | 110 / 18 / 61 passed |
| Platform DB checks / disposable TLS PostgreSQL suite | 23 / 157 passed | 23 / 157 passed |

All three `test:windows-smoke` groups passed in **portable** mode. A Chromium check displayed the same `fsync file (ENOSPC)` action as the terminal and private log, with one worker attempt and zero external requests. One earlier Linux pass encountered an intermittent Node test-runner deserialization error in T59; the isolated suite and the unchanged full rerun passed. No assertion was disabled for it.

The replay converts drive and UNC file URLs with Node's Windows rules, translates them back onto the host filesystem for I/O, and rejects directory fsync. It does not turn Linux into Windows. Only the target laptop can verify actual NTFS/SMB and inherited ACLs, Win32 file locks/antivirus, native write-through and available space, Job Object assignment and console closure. Check real QR readiness locally after backup; no live account, credentials or power-cut experiment is part of these tests.

## Test a restore without changing live data

Example for a Linux operator, as the tenant service account. Substitute your installation and mount paths; use the **same** slug, DB name, privacy settings, billing lease and backup-root configuration as the worker. Do not paste or print keys. For the built-in installation use `TENANT=default` and its actual paths.

```sh
set -eu
umask 077
cd /opt/Whatsapp-Ai-Agent
export TENANT=example-shop
export DATA_DIR=/srv/wa/tenants/example-shop/data
export CONFIG_DIR=/srv/wa/tenants/example-shop/config
export ENV_FILE=/srv/wa/tenants/example-shop/.env
# Set these ONLY if used by that worker and not already set by ENV_FILE:
# export DB_BACKUP_DIR=/srv/wa-backups
# export DB_BACKUP_OFFSITE_DIR=/mnt/wa-offhost/tenant-backups
npm run db:restore-test
# To test the independent mounted copy instead:
npm run db:restore-test -- --offsite
```

The script tests the **newest** snapshot in the selected namespace. A damaged newest file fails the drill rather than quietly testing an older one. It verifies the hash, SQLite integrity, tenant and privacy generation, installs into a fresh private scratch directory, applies expiry as of the drill, reopens that file and compares `contacts`, `messages` and `leads` counts. `PASS` + aggregate counts exits 0; `FAIL` exits nonzero. By default it cleans scratch. The only write inside live data is the drill receipt `assistant.db.restore-test.json` (separate from the worker’s state). Run regularly from the service account’s scheduler and alert on nonzero exit. A local PASS is not a test of the off-host volume.

## Install a verified restore (explicit, offline step)

1. Stop **only the affected tenant** and disable automatic restarts, imports/CLI writers and outgoing delivery for it. Verify no process has this DB open. Confirm the expected data and backup volumes are mounted; do not run a fresh worker to create missing files. On a replacement host restore the matching config and secrets from their separate stores, and create the dedicated `DATA_DIR` with mode `0700`. Confirm the latest erasure generation with the original volume/backup operator; if there is any doubt about a stale/offline replica, do not resume sending.
2. In the environment above, preserve evidence and restore to a **new** scratch path outside data and backup roots:

   ```sh
   install -d -m 0700 /srv/wa-restore
   work=$(mktemp -d /srv/wa-restore/tenant.XXXXXXXX)
   mkdir -m 0700 "$work/before"
   for f in "$DATA_DIR"/assistant.db "$DATA_DIR"/assistant.db.prev \
            "$DATA_DIR"/assistant.db.safety.json "$DATA_DIR"/assistant.db.quarantine-*; do
     [ ! -f "$f" ] || install -m 0600 "$f" "$work/before/"
   done
   npm run db:restore-test -- --scratch "$work/checked"
   # For the mounted off-host source instead, use --offsite --scratch "$work/checked".
   ```

   Stop on FAIL. Do not “fix” a mismatch by removing `privacy-floor.json` or `assistant.db.safety.json`. Review the PASS counts against the expected tenant and snapshot time. Automatic fallback can lose changes *newer than the selected good image*; disclose that recovery point to the owner.
3. Only after approval, still with the writer stopped, verify the kept scratch bytes again and atomically install them. **Keep the current safety/erasure record.** This intentionally does not copy configuration, secrets or sessions:

   ```sh
   node --input-type=module - "$work/checked/assistant.db" <<'JS'
   import fs from 'node:fs';
   import path from 'node:path';
   import initSqlJs from 'sql.js';
   import { config } from './src/config/env.js';
   import { namespace, openImage } from './src/utils/dbImages.js';
   import { publish } from './src/utils/dbFiles.js';
   import { recoveryFloor } from './src/utils/dbSnapshots.js';
   import { safetyState } from './src/utils/tenantStore.js';
   const live = path.join(config.paths.data, 'assistant.db');
   const bytes = fs.readFileSync(process.argv[2]);
   openImage(await initSqlJs(), bytes, {
     tenant: namespace(live), snapshot: true, floor: recoveryFloor(live, safetyState(live).floor)
   }).close();
   publish(live, bytes);
   console.log('Verified tenant image installed');
   JS
   npm run doctor -- memory
   ```

4. Start the single worker. Check `.health`, counts, retention/opt-out behaviour and a fresh backup before reopening delivery. Review each quarantined file, then move it out of `DATA_DIR` to controlled evidence storage or dispose of it according to policy. Do not delete it as the first recovery step. Clear temporary incident/restore copies according to that same policy. If verification fails, stop again, retain evidence, and use another **eligible** image; do not replace the privacy record with an older one.

### Privacy and old copies

`.forget` removes addressed rows (including retry bodies, prior feature data, and attributable event rows), discards retained local full exports, compacts deleted cells and checkpoints a clean live **and** previous image. The live database and its private `.prev` rollback image keep the established content-free blocked shell/opt-out necessary to avoid recontact. New snapshot copies drop that shell and the clear number; a tenant-scoped suppression hash in the existing opt-out table still blocks the number after restore. It is a **pseudonym**, not anonymous data. Backups omit expiring authorisation tokens and credential-named settings. Only SQLite enters a daily image: no `.env`, WhatsApp login, key store, attachments or configuration tree. A DB backup still holds personal data; it is not a filter for a secret a customer chose to type into an ordinary conversation.

A completed erasure advances a random, non-identifying generation in existing settings, the worker record and the configured backup roots. Pre-erasure images are not eligible for automatic recovery or the scratch installer, even when only the backup’s privacy record survives. If a mirror cannot receive the fence, the local deletion stands **but the command reports the pending fence**: keep the old mirror offline until a new verified backup/fence or explicit reconciliation. Do not restore a copied snapshot without its current records and tenant context. Scoped exports refuse forgotten subjects and redact bodies/metadata already outside the current retention window, without waiting for tomorrow’s purge. Restore reapplies expiry, too.

Snapshots captured **before** deletion are not retroactively rewritten. On a running worker, managed copies age out on the next pruning pass after their retention cutoff (14 days by default); an unmounted or stopped volume cannot be pruned until available. Previously delivered exports, quarantined evidence, legacy/manual bundles, provider snapshots and immutable off-site media need their own controlled expiry/disposal. Never restore an old administrative bundle to bypass a deletion. File permissions, `secure_delete` and VACUUM are not proof of physical erasure on an SSD or a snapshotting filesystem.

`npm run backup` remains a separate administrative bundle. For a safety-managed bot DB its SQLite member is now a policy-minimised copy of the **last committed** image. Stop the writer first. The legacy opaque bundle format is still readable and is **not** used for automatic recovery or for a “verified snapshot” result. Optional legacy bundle flags can include other sensitive files; leave them off. Never put secret values in a runbook, command line, log or incident.

## Safety-pass evidence

Before probes ran at `85e172a`, using temporary volumes, synthetic rows/canaries and child processes. No live tenant was inspected. The labels below refer to the **before** state, not to assumptions about production.

| Item | Before verdict and observed evidence | Change and regression evidence |
|---|---|---|
| 1. Atomicity, cost, loss | **CONFIRMED:** 0 fsyncs, no `.prev`, and 0 rows for a returned `saveMessage` after immediate SIGKILL. A custom `simulator.db` was not created; stats pointed to the default file. **NOT REPRODUCED:** a torn live read on mid-temp-file process kill (the old row survived), or immediate rewrites for all mutations (1,000 `run` inserts → 0 immediate renames). | File and directory fsync around atomic publication, previous image, selected filename respected, critical DB acknowledgements persisted. [T87](../test/87-db-durability.test.js): actual kills during a partial write and after rename, timer ordering, both signals, simulated fsync failure + retry, restart counts. |
| 2. Startup integrity/recovery | **CONFIRMED:** garbage and a half-length DB refused startup but produced no quarantine or fallback with a good `.prev`; zero bytes opened as an empty 598,016-byte DB (0 of 1,000 seed rows). | [T87](../test/87-db-durability.test.js): exact quarantine bytes, corrupt/short/empty handling, live/previous preference, skip damaged newest snapshot, refusal on repeated restart without a good copy. [T89](../test/89-db-health.test.js): persistent, content-free recovery alert, retry on absent owner transport. |
| 3. Daily verified backups | **CONFIRMED:** the manual bundle copied 3 invalid bytes; a pending in-memory insert counted 1 in the writer and 0 in the bundle. No verified daily scheduler, retention or scratch integrity/count drill. **NOT REPRODUCED:** default manual bundles including `.env` or sessions (existing bundle tests). | [T88](../test/88-db-backups.test.js): dirty capture concurrent with 20 more writes, verification of both copies, same-day skip, pruning at cutoff, failed mirror, scratch CLI PASS/FAIL, checksum failure and live bytes unchanged. |
| 4. Health and incidents | **CONFIRMED:** an unrelated invalid archive 3 days old was called good (`3d old`); no DB integrity, growth or restore-drill check. **NOT REPRODUCED:** absence of disk monitoring; the existing check reported 79% free. | [T89](../test/89-db-health.test.js): 48h vs 49h, no duplicate pages across overlapping polls/cooldown, distinct incident after recovery, disk thresholds, both commands. [T87](../test/87-db-durability.test.js): doctor leaves even a damaged database unchanged. |
| 5. Permissions, retention and forget | **CONFIRMED:** umask `022` produced `0644` live DB/JSON export and `0755` data directory. After forget SQL counted 0 messages but the file still contained the synthetic body; new owner JSON still contained the identifier. Event, agent, tool-confirmation and cloud-window rows remained. | [T88](../test/88-db-backups.test.js): whole-file canaries, expiry before export, `.forget` racing snapshot, modes, managed bundle, previous and restored images, continued suppression, refusal of pre-erasure off-host restore after loss of live state. |

### Size and write measurements

One disposable sandbox filesystem; 250-byte synthetic message bodies. Before: 598,016 → 937,984 bytes for 1,000 inserts (**+339,968 bytes**); median of seven forced whole-image saves **7.57 ms**. After, run `node scripts/benchmark-tenant-db.mjs` (always creates and removes its own fixture):

| Rows | Live bytes | Median forced, synced checkpoint (7 runs) | One verified local snapshot |
|---:|---:|---:|---:|
| 0 | 598,016 | 6.88 ms | 38.72 ms |
| 1,000 | 937,984 | 6.85 ms | 47.48 ms |
| 10,000 | 4,009,984 | 19.45 ms | 91.75 ms |

This is **not** evidence fsync is faster, or a production latency budget. Routine writes are coalesced; durable boundaries still pay whole-image cost. Verification/compaction and synchronous publication can pause the event loop. Measure representative tenant sizes, RSS, peak temp space and the actual mount’s tail latency before rollout.

**Validation:** `npm test`: **1,380 passed, 0 failed, 0 skipped** (229.34 s), including 20 new tests. `npm run eval`: **110/110** chat scenarios (212 recorded model turns) and **18/18** media fixtures (27 recorded HTTP/model turns + 10 TTS replays), local ffmpeg, no external provider calls. The offline promotion snippet above was also executed on disposable paths: PASS, counts 0 contacts / 1 message / 0 leads, then a passing read-only doctor check. Existing tests, `platform/` and schema/migrations were not edited.

**Changed files:** persistence and image policy: `src/utils/{db,dbFiles,dbImages,dbPolicy,dbSnapshots,tenantStore}.js`; worker integration: `src/boot.js`, `src/services/{dbBackup,health,outboundStore,privacy}.js`, `src/handlers/{messageHandler,ownerCommands}.js`, `src/transport/cloud.js`; operator tools: `scripts/{backup,doctor,db-restore-test}.js`, `scripts/benchmark-tenant-db.mjs`; config/docs: `.env.example`, `.gitignore`, `package.json`, `README.md`, this runbook; tests: T87–T89 above and `test/fixtures/db-worker.mjs`.

**Still server-only:** real ENOSPC/permission/mount-loss behaviour under the service UID; abrupt host power loss and the actual filesystem’s file/directory fsync guarantees; off-host mount identity, access controls, latency, retention and independently restored bytes; real supervisor shutdown/signals, owner/webhook delivery and a timed, isolated restore on deployment storage. The sandbox used process kills, a simulated sync error and a second local directory, not a power cut, full production disk, remote provider or live tenant restore.
