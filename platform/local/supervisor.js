import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { windowsJob } from './windows-job.js';
import { sessionBusy, need, LocalError, regularPath, atomic, encoded, json } from './files.js';
import { acquireSessionLock, releaseSessionLock } from '../../src/services/instanceLock.js';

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
    { worker = entry, contain = tree, delay = 1000, maxRetries = 5, onStatus = () => {} } = {}
  ) {
    Object.assign(this, { l, makeEnv, worker, contain, delay, maxRetries, onStatus });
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
  status(state) {
    if (this.state !== state) {
      this.state = state;
      this.onStatus(state);
    }
  }
  snapshot() {
    return {
      state: this.state,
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
    this.assertFree();
    if (!retry) {
      clearTimeout(this.timer);
      this.retries = 0;
    }
    const env = await this.makeEnv(options);
    this.desired = options;
    this.reason = null;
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
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.child = child;
    this.exited = new Promise((resolve) => {
      const done = (code) => {
        if (child !== this.child) return;
        this.closeJob?.();
        this.closeJob = null;
        this.child = null;
        this.qr = null;
        this.code = null;
        this.alerts = [];
        fs.rmSync(path.join(this.l.home, 'runtime', 'worker.json'), { force: true });
        this.status('stopped');
        resolve();
        if (this.desired && code !== 0 && !sessionBusy(this.l) && this.retries < this.maxRetries) {
          const wait = Math.min(60000, this.delay * 2 ** this.retries++);
          this.status('retrying');
          this.timer = setTimeout(
            () =>
              this.serial(() => this.desired && this.start(this.desired, true)).catch(() => {
                this.reason = 'Restart refused. Check the port and session lock.';
                this.status('stopped');
              }),
            wait
          );
        } else if (this.desired) {
          this.reason =
            code === 0
              ? 'Worker exited. Check the linked device before restarting.'
              : 'Worker stopped. Check the installation and session lock.';
          this.desired = null;
        }
      };
      child.once('exit', done);
      child.once('error', () => {
        if (!child.pid) done(1);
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
        if (m?.type === 'failed') {
          this.reason = 'Worker failed to start. Check the worker port and local doctor.';
          return;
        }
        if (m?.type !== 'state' || !Object.hasOwn(display, m.status)) return;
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
        this.status(display[m.status]);
      });
      child.send({ op: 'boot' });
    } catch {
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
        child.kill('SIGKILL');
      }, 3500);
      try {
        if (child.connected) child.send({ op: 'stop' }, () => {});
        await this.exited;
      } finally {
        clearTimeout(kill);
      }
    }
    this.reason = null;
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
