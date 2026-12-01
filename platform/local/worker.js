// Inert until the supervisor has installed containment. IPC only: no listening
// control socket and no credentials, QR, chat or provider errors on stdout.
if (!process.send || process.env.LOCAL_CONTROL_WORKER !== '1') process.exit(1);
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  if (process.platform !== 'win32') {
    try {
      process.kill(-process.pid, 'SIGTERM');
    } catch {}
  }
  process.emit('SIGTERM');
  process.exit(0);
}
process.once('disconnect', stop);
process.on('message', (m) => {
  if (m?.op === 'stop') stop();
});
process.once('message', async (m) => {
  if (m?.op !== 'boot') return stop();
  try {
    // A real phone with no proven login may pair but cannot answer until
    // the owner starts again with the now-known account / reply policy.
    if (
      process.env.TENANT_WORKER_MODE !== 'link' &&
      process.env.LOCAL_LINK_FIRST === '1' &&
      !/^(?:1|true|yes|on|y)$/i.test((process.env.DRY_RUN || '').trim())
    ) {
      process.env.TENANT_WORKER_MODE = 'link';
      process.send({ type: 'link-only' });
    }
    const { boot } = await import('../../src/boot.js'),
      { botState: s } = await import('../../src/state.js');
    const { get, all } = await import('../../src/utils/db.js');
    const { featureOn } = await import('../../src/services/profile.js');
    const advisorEnabled = () => initialized && !stopping && process.env.TENANT_WORKER_MODE !== 'link' && featureOn('advisor');
    const { keyStatus, PROVIDERS } = await import('../../src/services/keyChain.js');
    let last = null,
      alerts = [],
      initialized = false,
      checkedHistory = false,
      at = 0;
    function report() {
      if (!process.connected) return stop();
      if (initialized && Date.now() - at > 10000) {
        at = Date.now();
        if (!checkedHistory && !last)
          last =
            get("SELECT created_at FROM messages WHERE role='user' ORDER BY id DESC LIMIT 1")?.created_at ||
            null;
        checkedHistory = true;
        alerts = all("SELECT kind FROM incidents WHERE status='open' ORDER BY id DESC LIMIT 20").map((i) =>
          String(i.kind)
            .replace(/[^a-z_]/g, '')
            .slice(0, 32)
        );
      }
      const providers = Object.fromEntries(PROVIDERS.map((k) => [k, keyStatus(k).map((slot) => slot.state)]));
      process.send({
        type: 'state',
        ...(advisorEnabled() ? { advisor: true } : {}),
        status: s.status,
        last,
        alerts,
        providers,
        qr: s.qr,
        code: s.pairingCode,
      });
    }
    const timer = setInterval(report, 1000);
    timer.unref();
    await boot({
      onIncoming: (msg) => {
        if (!msg.fromMe) last = new Date().toISOString();
      },
    });
    process.send({ type: 'db-ready' });
    initialized = true;
    process.on('message', async m => {
      if (m?.op !== 'advisor' || typeof m.id !== 'string') return;
      let result = { status: 404, error: 'advisor_off' };
      if (advisorEnabled()) {
        try {
          const { dashboardRequest } = await import('../../src/advisor/dashboard.js');
          result = await dashboardRequest(m.body);
        } catch {
          result = { status: 503, error: 'advisor_unavailable' };
        }
      }
      if (process.connected) process.send({ type: 'advisor-result', id: m.id, result });
    });
    report();
  } catch (e) {
    process.send?.(
      {
        type: 'failed',
        code: e?.code || 'boot',
        phase: e?.phase,
        operation: e?.operation,
      },
      () => process.exit(1)
    );
  }
});
