import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
const run = promisify(execFile),
  repo = fileURLToPath(new URL('../', import.meta.url));
const npm =
  process.env.npm_execpath ||
  (process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
    : fs.realpathSync(
        process.env.PATH.split(path.delimiter)
          .map((d) => path.join(d, 'npm'))
          .find((p) => fs.existsSync(p))
      ));
const exists = fs.existsSync;
function alive(pid) {
  try {
    process.kill(pid, 0);
    return process.platform !== 'linux' || !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}
async function until(f) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (await f()) return;
    await pause(50);
  }
  throw Error('Expected process transition missing');
}
async function installation(base) {
  const root = fs.mkdtempSync(path.join(base, 'npm install '));
  fs.mkdirSync(path.join(root, 'config'));
  for (const f of ['owner.example.json', 'countries.json'])
    fs.copyFileSync(path.join(repo, 'config', f), path.join(root, 'config', f));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((ok) => server.close(ok));
  const script = (p) => 'node "' + path.join(repo, p) + '"';
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      private: true,
      scripts: {
        start: script('test/fixtures/local-parent.mjs'),
        'local:procs': script('scripts/local-processes.js') + ' procs',
        'local:stop': script('scripts/local-processes.js') + ' stop',
      },
    })
  );
  const env = {
    PATH: process.env.PATH,
    HOME: base,
    ENV_FILE: path.join(root, 'fake.env'),
    DRY_RUN: '1',
    PLATFORM_PORT: String(port),
    ...Object.fromEntries(
      ['SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'TEMP', 'USERPROFILE']
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]])
    ),
  };
  const cli = async (op) => {
    try {
      return (
        await run(process.execPath, [npm, '--silent', 'run', 'local:' + op], {
          cwd: root,
          env,
          timeout: 22000,
          windowsHide: true,
        })
      ).stdout;
    } catch {
      throw Error('Install-scoped command failed');
    }
  };
  const proc = spawn(process.execPath, [npm, '--silent', 'start'], {
    cwd: root,
    env,
    stdio: 'ignore',
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const stop = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const end = once(proc, 'exit');
    try {
      await cli('stop');
    } catch {
      if (process.platform !== 'win32') {
        try {
          process.kill(-proc.pid, 'SIGINT');
        } catch {}
      }
    }
    await end;
  };
  return {
    root,
    cli,
    proc,
    stop,
    workerFile: path.join(root, 'fixture-pids'),
    registry: path.join(root, '.local-control/runtime/commands.json'),
  };
}
test('two real npm launch trees: scoped commands, stale/cross-install records never signal, stop drains worker and helper', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wa proc ')),
    installs = [];
  try {
    for (let i = 0; i < 2; i++) {
      const x = await installation(base);
      installs.push(x);
      await until(() => exists(x.workerFile));
    }
    const [a, b] = installs;
    for (const x of installs) {
      const s = await x.cli('procs');
      const [worker, helper] = JSON.parse(fs.readFileSync(x.workerFile));
      const wrapper = Number(/npm wrapper PID: (\d+)/.exec(s)?.[1]),
        controller = Number(/Controller PID: (\d+)/.exec(s)?.[1]);
      assert.equal(wrapper, x.proc.pid);
      assert.match(s, new RegExp('Worker PID: ' + worker + '\\b'));
      assert.ok(controller && controller !== worker && worker !== wrapper);
      x.pids = [wrapper, controller, worker, helper];
      assert.ok(x.pids.every(alive));
    }
    const aKey = fs.readFileSync(a.registry);
    fs.copyFileSync(b.registry, a.registry);
    try {
      await assert.rejects(a.cli('stop'));
      assert.ok(a.pids.every(alive) && b.pids.every(alive));
    } finally {
      fs.writeFileSync(a.registry, aKey);
    }
    await a.cli('stop');
    await until(() => a.pids.every((p) => !alive(p)));
    assert.ok(b.pids.every(alive));
    if (process.platform === 'win32') {
      t.diagnostic('SKIP POSIX foreground-group SIGINT: Windows uses the scoped stop command and Job Object.');
      await b.cli('stop');
    } else process.kill(-b.proc.pid, 'SIGINT'); // the foreground group signal generated by Ctrl+C, not just child.kill()
    await until(() => b.pids.every((p) => !alive(p)));
    assert.ok(!exists(b.registry));
    assert.match(await b.cli('procs'), /No managed controller/);
    fs.writeFileSync(b.registry, JSON.stringify({ key: randomUUID().replaceAll('-', '').repeat(2) }));
    await assert.rejects(b.cli('stop'));
  } finally {
    await Promise.all(installs.map((x) => x.stop()));
    fs.rmSync(base, { recursive: true, force: true });
  }
});
test('ending only npm is not controller shutdown; the surviving controller does not report its stale wrapper PID', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wa wrapper ')),
    x = await installation(base);
  try {
    await until(() => exists(x.workerFile));
    const pids = JSON.parse(fs.readFileSync(x.workerFile)),
      exit = once(x.proc, 'exit');
    x.proc.kill('SIGKILL');
    await exit;
    // Some Windows launch hosts contain the entire console job. If that host
    // closed all children, there is no leftover to inspect or signal.
    if (process.platform === 'win32' && !alive(pids[0])) {
      await until(() => pids.every(p => !alive(p)));
      return t.skip('Windows launch job closed all descendants; no surviving controller to inspect.');
    }
    assert.match(await x.cli('procs'), /npm wrapper PID: none verified/);
    assert.ok(pids.every(alive));
    await x.cli('stop');
    await until(() => pids.every((p) => !alive(p)));
  } finally {
    if (exists(x.registry)) await x.cli('stop').catch(() => {});
    await x.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
