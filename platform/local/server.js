// A local adapter for the platform server, not a second hosted tenant. Only
// this explicit route set is mounted; no operator, billing, export or deletion API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as tcpServer } from 'node:net';
import { normalizePhone } from '../../src/config/env.js';
import { once } from 'node:events';
import QRCode from 'qrcode';
import { createPlatformServer } from '../index.js';
import { cookieHeaders } from '../legal/cookies.js';
import { PLATFORM_HEADERS, readJsonBody, socketIp } from '../http.js';
import { rateLimit, safeEqual } from '../../src/services/adminPanel.js';
import { validPort, validSlug } from '../../src/services/validation.js';
import { localAuth, exposure, hasOwner } from './auth.js';
import { controlLock, layoutFor, adopt, undo, LocalError, json, need, sessionBusy } from './files.js';
import { localVault } from './keys.js';
import { readSettings, applySettings } from './settings.js';
import { workerEnv } from './worker-env.js';
import { manageProcesses } from './processes.js';
import { localDatabase } from './database.js';
import { startChecklist } from './start-checklist.js';
import { Supervisor } from './supervisor.js';

const assets = fileURLToPath(new URL('./public/', import.meta.url));
const files = new Map([
  ['/platform/app', ['index.html', 'text/html']],
  ['/platform/local.js', ['app.js', 'text/javascript']],
  ['/platform/advisor-panel.js', ['../../public/advisor-panel.js', 'text/javascript']],
  ['/platform/local.css', ['local.css', 'text/css']],
]);
const headers = {
  ...PLATFORM_HEADERS,
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
export const busyCommand = (port) =>
  `Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object LocalAddress,LocalPort,OwningProcess`;
export function safeBanner(origin, state = 'stopped', remote = false) {
  return (
    `Local control: ${origin}/platform/app\nWorker: ${state}\n` +
    (remote
      ? 'WARNING: remote access. Terminate HTTPS at your trusted proxy and firewall this HTTP port.\n'
      : '')
  );
}
function checkNumber(l, env, number) {
  if (!number) return;
  const root = path.resolve(l.root, env.TENANTS_DIR || 'tenants');
  if (!fs.existsSync(root)) return;
  for (const t of fs.readdirSync(root, { withFileTypes: true }))
    if (t.isDirectory() && validSlug(t.name))
      need(
        normalizePhone(json(path.join(root, t.name, 'tenant.json'))?.number) !== number,
        'That number is registered to another tenant on this installation.',
        409
      );
}
async function listen(server, host, port, next) {
  for (let n = port; n <= Math.min(65535, port + (next ? 20 : 0)); n++) {
    try {
      const ready = once(server, 'listening');
      server.listen(n, host);
      await ready;
      return server.address().port;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  throw new LocalError(`Port ${port} is busy. In PowerShell: ${busyCommand(port)}. Or use --next-port.`, 409);
}
export async function startControl({
  root = process.cwd(),
  env = process.env,
  nextPort = false,
  port = Number(env.PLATFORM_PORT || 3200),
  workerOptions = {},
  terminalLink,
  log = () => {},
  terminalQR,
} = {}) {
  const net = exposure(env),
    l = layoutFor(root, env),
    cloud =
      String(env.TRANSPORT || '')
        .trim()
        .toLowerCase() === 'cloud';
  need(validPort(port), 'Choose a platform port between 1024 and 65535.');
  if (net.remote) need(hasOwner(l), 'Create the owner on loopback before enabling remote access.', 403);
  const database = localDatabase(l, env);
  let release;
  try {
    release = controlLock(l);
  } catch (e) {
    if (e instanceof LocalError && e.message.includes('Another controller'))
      throw new LocalError(e.message + ' ' + busyCommand(port), 409);
    throw e;
  }
  let server, sup, closing, stopManagement, origin, auth, vault;
  const finish = () =>
    (closing ||= (async () => {
      try {
        const stopped = server?.listening
          ? new Promise((ok) => {
              server.close(ok);
              server.closeAllConnections();
            })
          : null;
        await sup?.serial(() => sup.stop());
        await stopped;
      } finally {
        try {
          stopManagement?.();
        } finally {
          release();
        }
      }
    })());
  try {
    const route = async (req, res, url) => {
      const emit = (status, data, extra = {}) => {
        res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', ...extra });
        res.end(JSON.stringify(data));
        return true;
      };
      try {
        need(origin && !closing, 'Controller starting or stopping.', 503);
        need(req.headers.host === new URL(origin).host, 'Unexpected host.', 403);
        if (!net.remote)
          need(
            /^(?:127\.|::1$)/.test(socketIp(req)) &&
              !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(
                (k) => req.headers[k]
              ),
            'Loopback requests only.',
            403
          );
        need(!url.search, 'Query strings are not used in local control. Open the clean control URL.', 400);
        let p = url.pathname;
        if (['/', '/platform', '/platform/', '/platform/login'].includes(p)) p = '/platform/app';
        if (req.method === 'GET' && files.has(p)) {
          const [file, mime] = files.get(p);
          res.writeHead(200, { ...headers, 'Content-Type': mime + '; charset=utf-8' });
          res.end(fs.readFileSync(path.join(assets, file)));
          return true;
        }
        if (!p.startsWith('/api/platform/local/')) return emit(404, { error: 'Not found.' });
        const op = p.slice('/api/platform/local/'.length),
          ip = socketIp(req),
          post = req.method === 'POST';
        need(post || req.method === 'GET', 'Method not allowed.', 405);
        need(rateLimit('local.api.' + ip, { max: 360 }).ok, 'Too many requests. Wait a minute.', 429);
        let s = auth.read(req),
          body;
        if (post) {
          need(
            req.headers.origin === origin &&
              /^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''),
            'Same-origin JSON required.',
            403
          );
          if (['exchange', 'login'].includes(op))
            need(
              rateLimit('local.login.' + ip, { max: 12, windowMs: 5 * 60000 }).ok,
              'Too many sign-in attempts. Wait five minutes.',
              429
            );
          else {
            need(s, 'Sign in first.', 401);
            need(
              safeEqual(req.headers['x-platform-csrf'] || '', s.csrf),
              'Reload the page before making a change.',
              403
            );
          }
          const r = await readJsonBody(req, { limit: op === 'settings' ? 512 * 1024 : 8192 });
          need(r.ok, 'Invalid or oversized request.', r.status || 400);
          body = r.body;
          if (['exchange', 'login', 'password', 'logout'].includes(op)) {
            const line =
              op === 'exchange'
                ? auth.exchange(body.ticket)
                : op === 'login'
                  ? auth.login(body)
                  : op === 'password'
                    ? auth.create(s, body.password)
                    : auth.logout(s);
            return emit(200, { ok: true }, cookieHeaders(line, { secure: net.remote }));
          }
        }
        if (!post && op === 'me')
          return emit(200, {
            signedIn: !!s,
            needsPassword: !!s?.limited,
            configured: hasOwner(l),
            csrf: s?.csrf,
            remote: net.remote,
          });
        need(s && !s.limited, 'Owner sign-in required.', 401);
        if (!post && op === 'status') {
          const db = await database.inspect();
          return emit(200, {
            ...sup.snapshot(),
            checklist: startChecklist(l, env, db),
            database: db,
            transport: cloud ? 'cloud' : 'baileys',
            keys: vault.status(env),
            sessionConflict: sessionBusy(l, sup.child?.pid),
          });
        }
        if (!post && op === 'link')
          return emit(200, {
            qr: sup.qr ? await QRCode.toDataURL(sup.qr, { width: 320, margin: 3 }) : null,
            code: sup.code || null,
          });
        if (!post && op === 'settings') return emit(200, readSettings(l, env));
        need(post, 'Not found.', 404);
        if (op === 'advisor') {
          need(!closing && sup.advisor, 'Advisor unavailable.', 404);
          need(auth.read(req)?.id === s.id, 'Sign in again.', 401);
          need(rateLimit('local.advisor.' + ip, { max: 30, windowMs: 60000 }).ok, 'Advisor rate limit.', 429);
          const { localAdvisor } = await import('./advisor.js');
          const r = await localAdvisor(sup, body);
          need(auth.read(req)?.id === s.id, 'Sign in again.', 401);
          return emit(r.status, r);
        }
        const result = await sup.serial(async () => {
          need(!closing, 'Controller stopping.', 503);
          if (op !== 'stop') sup.assertFree();
          need(auth.read(req)?.id === s.id, 'Sign in again.', 401);
          if (op === 'settings') {
            if (body.patch?.['worker.MY_NUMBER'])
              checkNumber(l, env, normalizePhone(body.patch['worker.MY_NUMBER']));
            const r = applySettings(l, env, body);
            database.invalidate();
            sup.pending = true;
            return r;
          }
          if (op === 'undo') {
            undo(l);
            database.invalidate();
            sup.pending = true;
            return { restartRequired: true };
          }
          if (op === 'db-check') return database.inspect(true);
          if (op === 'db-recover') {
            need(!sup.child && !sup.desired, 'Stop the worker and pending retries before recovery.', 409);
            return database.recover(body);
          }
          if (op === 'key') {
            const previous = sup.desired;
            vault.change(body);
            if (previous) await sup.restart(previous);
            return { ok: true };
          }
          if (op === 'start' || op === 'restart') {
            const options =
              op === 'restart' && sup.desired?.mode === 'link'
                ? sup.desired
                : { mode: 'run', confirmMode: body.confirmMode };
            if (op === 'restart' || sup.desired?.mode === 'link') await sup.restart(options);
            else await sup.start(options);
          } else if (op === 'stop') await sup.stop();
          else if (['qr', 'pair', 'relink', 'disconnect'].includes(op)) {
            need(!cloud, 'Cloud API uses webhooks, not device links.', 409);
            if (op === 'disconnect' || op === 'relink') {
              need(body.confirm === 'UNLINK', 'Confirm unlink before clearing device credentials.');
              await sup.unlink();
            }
            if (op !== 'disconnect') {
              const number = op === 'pair' ? String(body.number || '').replace(/^\+/, '') : '';
              if (op === 'pair') {
                need(/^[1-9]\d{7,14}$/.test(number), 'Enter the device number with country code.');
                checkNumber(l, env, number);
              }
              await sup.restart({ mode: 'link', number });
            }
          } else need(false, 'Not found.', 404);
          return sup.snapshot();
        });
        return emit(200, result);
      } catch (e) {
        return emit(e instanceof LocalError ? e.status : 500, {
          error:
            e instanceof LocalError
              ? e.message
              : 'Local operation failed. Check the installation; private details were not logged.',
        });
      }
    };
    server = createPlatformServer({ route });
    const chosen = await listen(server, net.host, port, nextPort);
    // Do not adopt, mint secrets, or touch worker files on a port conflict.
    need(
      !sessionBusy(l),
      'Another worker owns this session. Stop the original bot before starting local control.',
      409
    );
    adopt(l);
    vault = localVault(l, env);
    auth = localAuth(l, { remote: net.remote, access: env.LOCAL_CONTROL_TOKEN });
    let lastQR = null;
    sup = new Supervisor(
      l,
      async (opts) => {
        const db = await database.inspect(true);
        need(!db.attention, 'Database needs attention. Review the recovery card before starting.', 409);
        const check = startChecklist(l, env, db);
        if (opts.mode !== 'link') {
          need(check.respondMode !== 'invalid', 'Choose a valid business.respond.mode in settings.', 409);
          need(
            !check.confirmation || opts.confirmMode === check.respondMode,
            'Confirm the current business.respond.mode before answering. An allowlist is safest for testing.',
            409
          );
        }
        const e = workerEnv(l, env, vault, opts);
        if (check.linkFirst) e.LOCAL_LINK_FIRST = '1';
        if (opts.confirmMode === check.respondMode) e.LOCAL_CONFIRMED_MODE = check.respondMode;
        checkNumber(l, env, normalizePhone(e.MY_NUMBER || e.OWNER_NUMBER));
        if (e.ENABLE_WEB === 'true') {
          const p = Number(e.PORT || 3000);
          need(validPort(p), 'Invalid worker webhook port.');
          const probe = tcpServer();
          await listen(probe, '127.0.0.1', p, false).catch(() => {
            throw new LocalError('Worker webhook port unavailable. ' + busyCommand(p), 409);
          });
          await new Promise((ok) => probe.close(ok));
        }
        return e;
      },
      {
        ...workerOptions,
        onDatabaseReady: database.remember,
        onStatus: (state, detail) => {
          log('Worker: ' + state + (detail ? ' — ' + detail : ''));
          if (state === 'stopped') database.invalidate();
          if (!sup.qr) lastQR = null;
        },
      }
    );
    // QR may rotate without a state transition. Only a directly attached TTY
    // can receive terminal QR output; the normal logger never sees it.
    if (terminalQR && !net.remote) {
      const id = setInterval(() => {
        const q = sup.qr;
        if (q && q !== lastQR) {
          lastQR = q;
          QRCode.toString(q, { type: 'terminal', small: true })
            .then((s) => {
              if (sup.qr === q) terminalQR(s);
            })
            .catch(() => {});
        }
      }, 1200);
      id.unref();
      server.once('close', () => clearInterval(id));
    }
    stopManagement = await manageProcesses(l, sup, finish);
    origin = net.origin || `http://${net.host.includes(':') ? '[' + net.host + ']' : net.host}:${chosen}`;
    log(safeBanner(origin, sup.state, net.remote));
    if (!net.remote && terminalLink) terminalLink(`${origin}/platform/app#login=${auth.ticket()}`);
    else if (!net.remote)
      log(
        'No interactive terminal: no sign-in link was emitted. Use your password, or relaunch in a private console.'
      );
    return { origin, close: finish, supervisor: sup };
  } catch (e) {
    await finish();
    throw e;
  }
}
