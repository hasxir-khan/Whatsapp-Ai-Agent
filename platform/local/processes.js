// The PID files are NOT a kill list. Talk to the running controller over an
// installation-bound private IPC channel. Only the controller stops its child
// handle / job. npm and its launch shell exit naturally when the script ends.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHmac, timingSafeEqual, createHash } from 'node:crypto';
import { atomic, encoded, json, LocalError, regularPath } from './files.js';

function ancestor(pid) {
  if (process.platform === 'win32') {
    // A single ancestor, not a system-wide node.exe inventory. Never print
    // command lines; use only for positive classification of an npm ancestor.
    const row = JSON.parse(
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object Name,ParentProcessId,CommandLine,@{Name='Born';Expression={$_.CreationDate.ToUniversalTime().Ticks.ToString()}} | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8', timeout: 3500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      )
    );
    return { parent: +row.ParentProcessId, name: row.Name, command: row.CommandLine, born: BigInt(row.Born) };
  }
  if (process.platform === 'linux') {
    const dir = `/proc/${pid}/`,
      stat = fs.readFileSync(dir + 'stat', 'utf8');
    return {
      parent: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]),
      name: path.basename(fs.readlinkSync(dir + 'exe')),
      command: fs
        .readFileSync(dir + 'cmdline', 'utf8')
        .replaceAll('\0', ' ')
        .trim(),
    };
  }
  const out = execFileSync('ps', ['-p', String(pid), '-o', 'ppid=,comm=,args='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const [, ppid, exe, command] = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(out);
  return { parent: +ppid, name: path.basename(exe), command };
}
export function wrapperPid() {
  if (!process.env.npm_lifecycle_event) return null;
  let pid = process.ppid;
  try {
    let youngest = process.platform === 'win32' ? ancestor(process.pid).born : undefined;
    for (let n = 0; pid > 1 && n < 3; n++) {
      const { parent, name, command, born } = ancestor(pid);
      if (born !== undefined && born > youngest) break; // Windows retains a recycled PPID
      youngest = born;
      if (
        /^node(?:\.exe)?$/i.test(name) &&
        (/(?:^|[\\/\s"])npm-cli\.js(?:"|\s|$)/i.test(command) || /^npm (?:start|run\b)/.test(command))
      )
        return pid;
      if (!/^(?:cmd\.exe|sh|dash|bash|zsh|powershell\.exe|pwsh(?:\.exe)?)$/i.test(name)) break;
      pid = parent;
    }
  } catch {
    /* no positive identification */
  }
  return null;
}
const record = (l) => regularPath(path.join(l.home, 'runtime', 'commands.json'));
function address(l, key) {
  const root = fs.realpathSync(l.home),
    tag = createHash('sha256')
      .update(root + '\0' + key)
      .digest('hex')
      .slice(0, 32);
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\wa-local-' + tag
    : path.join(os.tmpdir(), 'wa-local-' + tag + '.sock');
}
const mac = (key, value) => createHmac('sha256', key).update(value).digest('hex');
const equal = (a, b) =>
  typeof b === 'string' && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
// One bounded newline-delimited message per direction; no listening HTTP
// route or browser-accessible credentials. A stale port/PID cannot be used.
function receive(sock, ms = 5000) {
  return new Promise((resolve, reject) => {
    let body = '';
    const fail = () => {
      sock.destroy();
      reject(Error('ipc_unavailable'));
    };
    sock.setTimeout(ms, fail);
    sock.once('error', fail);
    sock.once('end', fail);
    sock.setEncoding('utf8');
    function data(chunk) {
      body += chunk;
      if (body.length > 2048) return fail();
      if (!body.includes('\n')) return;
      sock.off('data', data);
      sock.off('end', fail);
      sock.off('timeout', fail);
      sock.setTimeout(0);
      try {
        resolve(JSON.parse(body));
      } catch {
        fail();
      }
    }
    sock.on('data', data);
  });
}
export async function manageProcesses(l, sup, shutdown) {
  const key = randomBytes(32).toString('hex'),
    pipe = address(l, key);
  const server = net.createServer(async (sock) => {
    try {
      const { op, challenge, proof } = await receive(sock);
      if (
        !['procs', 'stop'].includes(op) ||
        !/^[a-f0-9]{32}$/.test(challenge) ||
        !equal(mac(key, op + challenge), proof)
      )
        return sock.destroy();
      const result =
        op === 'procs'
          ? { wrapper: wrapperPid(), controller: process.pid, worker: sup.child?.pid || null }
          : { stopped: true };
      if (op === 'stop') await shutdown();
      sock.end(JSON.stringify({ result, proof: mac(key, challenge + JSON.stringify(result)) }) + '\n');
    } catch {
      sock.destroy();
    }
  });
  server.maxConnections = 8;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, resolve);
  });
  try {
    atomic(record(l), encoded({ key }));
  } catch (e) {
    server.close();
    throw e;
  }
  return () => {
    server.close();
    fs.rmSync(record(l), { force: true });
  };
}
export async function command(l, op) {
  const registration = json(record(l));
  if (!registration) return null;
  try {
    const { key } = registration;
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error();
    const sock = net.connect(address(l, key));
    try {
      await once(sock, 'connect');
      const challenge = randomBytes(16).toString('hex'),
        response = receive(sock, 30000);
      sock.write(JSON.stringify({ op, challenge, proof: mac(key, op + challenge) }) + '\n');
      const { result, proof } = await response;
      if (!equal(mac(key, challenge + JSON.stringify(result)), proof)) throw Error();
      return result;
    } finally {
      sock.destroy();
    }
  } catch {
    throw new LocalError(
      'No verified controller responded for this install. It may have exited. No process was signalled; do not kill a recorded PID.',
      409
    );
  }
}
