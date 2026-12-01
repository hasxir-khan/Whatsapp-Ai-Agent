import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { databaseReason } from '../../src/utils/dbErrors.js';
import { windowsJob } from './windows-job.js';
import { sessionBusy, need, LocalError, regularPath, atomic, encoded, json } from './files.js';
import { acquireSessionLock, releaseSessionLock } from '../../src/services/instanceLock.js';

import { captureTail, causeText, recordExit, logPath } from './worker-log.js';

const entry = fileURLToPath(new URL('./worker.js', import.meta.url));
const display = {
  waiting_for_qr: 'waiting for QR',
  pairing: 'waiting for pairing code',
  online: 'connected',
  connecting: 'starting',
  starting: 'starting',
  reconnecting: 'reconnecting',
  stopped: 'stopped',
};
function tree(pid) {
  if (process.platform === 'win32') return windowsJob(pid);
  return () => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  };
}
// Operations below are called through serial(), including delayed restarts.
export class Supervisor {
  constructor(
    l,
    makeEnv,
    {
      worker = entry,
      contain = tree,
      delay = 1000,
      maxRetries = 5,
      onDatabaseReady = () => {},
      onStatus = () => {},
    } = {}
  ) {
    Object.assign(this, { l, makeEnv, worker, contain, delay, maxRetries, onDatabaseReady, onStatus });
    this.tail = Promise.resolve();
    this.retries = 0;
    this.state = 'stopped';
    this.last = json(path.join(l.home, 'last-message.json'))?.at || null;
    this.alerts = [];
    this.providers = {};
  }
  serial(fn) {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => {});
    return next;
  }
  status(state, detail) {
    if (this.state !== state || detail) {
      this.state = state;
      this.onStatus(state, detail);
    }
  }
  snapshot() {
    return {
      state: this.exhausted ? 'retries exhausted' : this.state,
      lastExit: this.lastExit || null,
      logPath,
      ...(this.child && this.advisor && !this.pending && this.desired?.mode === 'run' ? { advisor: true } : {}),
      providerHealth: this.child ? this.providers : {},
      running: !!this.child,
      mode: this.desired?.mode || null,
      lastMessageAt: this.last,
      alerts: [...this.alerts, ...(this.reason ? [this.reason] : [])],
      restartRequired: !!this.pending && !!this.child,
      retries: this.retries,
    };
  }
  assertFree() {
    need(
      !sessionBusy(this.l, this.child?.pid),
      'Another worker owns the session. Stop it first; do not delete its lock.',
      409
    );
  }
  async start(options = { mode: 'run' }, retry = false) {
    if (this.child) return;
    if (!retry) {
      clearTimeout(this.timer);
      this.retries = 0;
    }
    this.exhausted = false;
    let env;
    try {
      this.assertFree();
      env = await this.makeEnv(options);
    } catch (e) {
      this.desired = null;
      this.reason = e instanceof LocalError ? e.message : 'Preflight failed; run local doctor.';
      this.status('stopped', this.reason);
      throw e;
    }
    this.desired = options;
    this.reason = null;
    this.advisor = false;
    this.providers = {};
    this.alerts = [];
    this.pending = false;
    this.status('starting');
    this.qr = null;
    this.code = null;
    const child = fork(this.worker, [], {
      cwd: this.l.root,
      env,
      execArgv: [],
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.child = child;
    const stdout = captureTail(child.stdout),
      stderr = captureTail(child.stderr);
    let failure, databaseFailure;
    // Close containment on EXIT (a helper could hold a pipe open); record on
    // CLOSE, after both output streams have delivered their final lines.
    const releaseJob = () => {
      this.closeJob?.();
      this.closeJob = null;
    };
    child.once('exit', releaseJob);
    this.exited = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        releaseJob();
        this.child = null;
        this.qr = this.code = null;
        this.alerts = [];
        fs.rmSync(path.join(this.l.home, 'runtime', 'worker.json'), { force: true });
        const cause =
          databaseFailure || causeText(failure) ||
          (!this.desired
            ? 'Stop requested.'
            : [...stdout, ...stderr].findLast((line) => line !== '[private output omitted]') ||
              'No recognized worker diagnostic.');
        this.lastExit = { code, signal, cause };
        let detail = `Exit code ${code ?? 'none'}, signal ${signal ?? 'none'}: ${cause}`;
        try {
          recordExit(this.l.home, { ...this.lastExit, stdout, stderr });
          detail += ' Log: ' + logPath;
        } catch {
          detail += ' Could not write the private worker log.';
        }
        this.reason = detail;
        const retryable =
          this.desired && !databaseFailure && code !== 0 && !['DB_RECOVERY_REQUIRED', 'OWNER_CONFIRM_REQUIRED'].includes(failure);
        let busy = true;
        try {
          busy = sessionBusy(this.l);
        } catch {
          /* fail closed */
        }
        this.exhausted = retryable && !busy && this.retries >= this.maxRetries;
        if (this.exhausted) this.reason = `Retries exhausted after ${this.retries + 1} attempts. ${detail}`;
        else if (retryable && busy) this.reason = `Restart refused: session lock in use. ${detail}`;
        this.status('stopped', this.reason);
        if (retryable && !busy && !this.exhausted) {
          const wait = Math.min(60000, this.delay * 2 ** this.retries++);
          this.status('retrying', `Retry ${this.retries}/${this.maxRetries} in ${wait} ms. ${detail}`);
          this.timer = setTimeout(
            () => this.serial(() => this.desired && this.start(this.desired, true)).catch(() => {}),
            wait
          );
        } else this.desired = null;
        resolve();
      });
      child.once('error', () => {
        if (!child.pid) failure = 'spawn';
      });
    });
    try {
      await new Promise((ok, fail) => {
        child.once('spawn', ok);
        child.once('error', fail);
      });
      this.closeJob = this.contain(child.pid); // MUST precede boot; never run uncontained on Windows
      atomic(
        path.join(this.l.home, 'runtime', 'worker.json'),
        encoded({ pid: child.pid, host: os.hostname() })
      );
      child.on('message', (m) => {
        if (this.child !== child || !this.desired) return;
        if (m?.type === 'link-only') {
          this.desired = { mode: 'link' };
          return;
        }
        if (m?.type === 'db-ready') {
          try {
            this.onDatabaseReady();
          } catch {
            this.reason = 'Cannot save the database observation in local control.';
          }
          return;
        }
        if (m?.type === 'failed') {
          databaseFailure = databaseReason(m); // never log arbitrary exception text, paths or IPC values
          failure = causeText(m.code) ? m.code : 'boot';
          return;
        }
        if (m?.type !== 'state' || !Object.hasOwn(display, m.status)) return;
        this.advisor = m.advisor === true;
        this.qr = typeof m.qr === 'string' && m.qr.length <= 8192 ? m.qr : null;
        this.code = typeof m.code === 'string' && /^[a-z\d-]{4,16}$/i.test(m.code) ? m.code : null;
        if (
          m.last &&
          Number.isFinite(Date.parse(m.last)) &&
          (!this.last || Date.parse(m.last) > Date.parse(this.last))
        ) {
          this.last = new Date(m.last).toISOString();
          try {
            atomic(path.join(this.l.home, 'last-message.json'), encoded({ at: this.last }));
          } catch {
            this.reason = 'Could not save the last message time.';
          }
        }
        for (const p of ['groq', 'gemini', 'openrouter'])
          this.providers[p] = (Array.isArray(m.providers?.[p]) ? m.providers[p] : [])
            .filter((s) => ['active', 'rate_limited', 'quota', 'failing', 'invalid'].includes(s))
            .slice(0, 3);
        this.alerts = Array.isArray(m.alerts)
          ? m.alerts.filter((x) => typeof x === 'string' && /^[a-z_]{1,32}$/.test(x)).slice(0, 20)
          : [];
        if (m.status === 'stopped' && this.state !== 'stopped')
          this.status('stopped', 'Transport offline; worker process is still running.');
        else this.status(display[m.status]);
      });
      child.send({ op: 'boot' });
    } catch {
      failure ||= 'contained';
      this.desired = null;
      child.kill('SIGKILL');
      await this.exited;
      throw new LocalError(
        'Cannot start a contained worker. On Windows install optional dependencies and check Job Object permissions.',
        409
      );
    }
  }
  async stop() {
    this.desired = null;
    clearTimeout(this.timer);
    if (this.child) {
      const child = this.child;
      this.status('stopping');
      const kill = setTimeout(() => {
        this.closeJob?.();
        this.closeJob = null;
        child.kill('SIGKILL');
      }, 3500);
      try {
        if (child.connected) child.send({ op: 'stop' }, () => {});
        await this.exited;
      } finally {
        clearTimeout(kill);
      }
    }
    this.exhausted = false;
    this.pending = false;
    this.status('stopped');
  }
  async restart(options = this.desired || { mode: 'run' }) {
    await this.stop();
    await this.start(options);
  }
  // Explicit unlink only. Never remove the directory, unknown files, a linked
  // path or any database. Hold the SAME lock as Baileys across the operation.
  async unlink() {
    await this.stop();
    this.assertFree();
    const dir = regularPath(this.l.sessions);
    if (!fs.existsSync(dir)) return;
    need(acquireSessionLock({ dir }).ok, 'Session already in use.', 409);
    try {
      const auth =
        /^(?:creds\.json|connected\.marker|(?:pre-key|session|sender-key(?:-memory)?|app-state-sync-(?:key|version)|lid-mapping|device-list|identity-key|tctoken)-[^/\\]+\.json)$/;
      for (const item of fs.readdirSync(dir, { withFileTypes: true }))
        if (item.isFile() && auth.test(item.name)) fs.unlinkSync(regularPath(path.join(dir, item.name)));
    } finally {
      releaseSessionLock({ dir });
    }
  }
}
