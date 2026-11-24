import { once } from 'node:events';
// src/boot.js
// Boot: config → memory → dashboard → transport → live.
//
// One process, one transport (Baileys by default, the Cloud API on request).
// Everything above the transport — memory, intake, tools, outbox, reports —
// is transport-agnostic, which is why this file is now mostly orchestration.

import { config, describeConfig, assertConfig } from './config/env.js';
import { initDB, startAutoSave, getSetting, logEvent } from './utils/db.js';
import { startServer } from './server.js';
import { startDailySnapshots } from './services/dbBackup.js';
import { startHealthMonitor, notifyDatabaseRecovery } from './services/health.js';
import { startRetention } from './services/privacy.js';
import { startOutboundPurge } from './services/outboundStore.js';
import { acquireSessionLock, releaseSessionLock, lockRefusalMessage } from './services/instanceLock.js';
import { botState, setStatus, bumpStat } from './state.js';
import { handleIncoming, startPendingFlusher } from './handlers/messageHandler.js';
import { startDailyReport } from './services/report.js';
import { startFollowUpLoop } from './services/followUps.js';
import { initSheet } from './services/sheets.js';
import { restoreSession } from './utils/sessionBackup.js';
import { flushOutbox, startOutboxLoop, outboxStatus } from './services/outbox.js';
import { sweepTemp } from './services/media.js';
import { hasLLM } from './core/llm.js';
import { visionEnabled } from './services/vision.js';
import { hasFfmpeg } from './services/ffmpeg.js';
import { sttEnabled } from './services/transcription.js';
import { buildReport } from './services/report.js';
import { featureOn } from './services/profile.js';
import { startBookingLoop } from './services/bookingAgent.js';
import { startFollowUpAgentLoop, followUpAgentEnabled } from './services/followUpAgent.js';
import { startAnalystLoop } from './services/analystAgent.js';
import { startReviewLoop } from './services/reviewAgent.js';
import { startReactivationLoop } from './services/reactivationAgent.js';
import { startContentLoop } from './services/contentAgent.js';
import { startOrderLoop, orderTrackingEnabled } from './services/orders.js';
import { billedWorker } from './services/billingLease.js';
import { protectTransport, deliverOwnerNotices } from './services/billingMeter.js';
import { createTransport } from './transport/index.js';
import { describeCapabilities } from './transport/base.js';

let servicesStarted = false;
let bootedAt = null;
let transport = null;

function banner() {
  const line = '─'.repeat(58);
  console.log(`
┌${line}┐
│  🤖  WhatsApp Self-Knowledge Assistant  v9.18             │
│  ${config.bot.name.padEnd(54).slice(0, 54)}  │
└${line}┘
${describeConfig()}
`);
}

/** Start the background loops once, whatever the transport. */
function startServices(t) {
  if (servicesStarted) return;
  servicesStarted = true;
  startDailyReport(t);

  // Phase 3: the follow-up agent supersedes the older generic nudge loop when
  // its flag is on. Running both would double-message people.
  if (followUpAgentEnabled()) {
    startFollowUpAgentLoop(t);
  } else {
    startFollowUpLoop(t);
  }

  if (featureOn('bookingAgent')) startBookingLoop(t);

  // Phase 3 part 2: the analyst writes to the owner, the review agent writes
  // after a job is finished. Both are silent until their flag is on.
  if (featureOn('analystAgent')) startAnalystLoop({ transport: t });
  if (featureOn('reviewAgent')) startReviewLoop({ transport: t });
  if (featureOn('reactivationAgent')) startReactivationLoop({ transport: t });
  if (featureOn('contentAgent')) startContentLoop({ transport: t });
  // Part 2: payment reminders. One loop for both transports; it is a no-op
  // unless orderTracking is on.
  if (orderTrackingEnabled()) startOrderLoop({ transport: t });

  startPendingFlusher(t);

  // Retention runs on its own timer, off the message path.
  startRetention({ onError: (err) => console.error('Retention purge failed:', err.message) });
  // Outgoing payloads kept for retries expire after 48h by default; hourly is
  // plenty, and the timer is unref'd so it never holds the process open.
  startOutboundPurge({ onError: (err) => console.error('Retry-store purge failed:', err.message) });
  startOutboxLoop(t);
}

function reportOnline(t) {
  const caps = describeCapabilities(t.capabilities);
  console.log(`\n✅ Online over ${t.kind}${t.kind === 'cloud' ? ` (webhook /webhook/${t.slug})` : ''}`);
  if (caps.unsupported.length) {
    console.log(`   Not available on ${t.kind}: ${caps.unsupported.join(', ')} — those features switch themselves off.`);
  }

  // Anything we could not send while the connection was down goes out now.
  const queued = outboxStatus().pending;
  if (queued) {
    console.log(`📤 Flushing ${queued} queued message${queued === 1 ? '' : 's'} from the outbox…`);
    flushOutbox(t).catch((err) => console.error('Outbox flush:', err.message));
  }

  if (!bootedAt) {
    bootedAt = new Date();
    setTimeout(() => {
      t.sendMessage(config.owner.jid, {
        text:
          `🟢 *Assistant is online* (${t.kind})\n\n${buildReport().split('\n').slice(0, 2).join('\n')}\n\n` +
          'Type .help to see commands.',
      }).catch((err) => {
        // On the Cloud API the owner may not have an open window yet; the
        // transport already told them why. Nothing else to do.
        console.log(`ℹ️  Could not send the startup note: ${err.message}`);
      });
    }, 4000);
  }
}

export async function boot({ handleRoute = null, publicRoute = null, onIncoming = null } = {}) {
  banner();

  const problems = assertConfig();
  if (problems.length) {
    console.warn('⚠️  Setup notes:');
    for (const p of problems) console.warn(`   • ${p}`);
    console.warn('');
  }

  // One process per session folder. Two of them fight over the same encryption
  // keys, which is what makes outgoing messages unreadable on the other phone.
  // (A lock file cannot see another container — see the README on single replica
  // and a persistent sessions volume.)
  if (config.transport === 'baileys' || process.env.LOCAL_CONTROL_WORKER === '1') {
    const lock = acquireSessionLock();
    if (!lock.ok) {
      console.error(`\n${lockRefusalMessage(lock.holder, lock.path)}\n`);
      process.exit(1);
    }
    if (lock.recovered) console.warn('🔒 A stale session lock was taken over (the previous process is gone)');
    const release = () => !lock.skipped && releaseSessionLock();
    process.on('exit', release);
    process.on('SIGINT', () => {
      release();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      release();
      process.exit(0);
    });
  }

  try { await initDB(); } catch (err) {
    if (err.code === 'DB_RECOVERY_REQUIRED') await notifyDatabaseRecovery();
    throw err;
  }
  // Do not restore credentials, start senders or even construct a transport until
  // this worker owns its HTTP port. once() rejects on listen errors (e.g. EADDRINUSE).
  const server = startServer({ handleRoute, publicRoute });
  if (server) await once(server, 'listening');
  startAutoSave();
  startDailySnapshots();
  startHealthMonitor({ onError: () => console.error('Health check unavailable') }); // webhook still works if WhatsApp never connects
  if (process.env.TENANT_DASHBOARD === '1') (await import('./services/tenantReports.js')).startReportLoop();
  // Only applies WA_SESSION when the local login is missing or corrupt; a
  // healthy session is never overwritten by an older blob.
  const restored = await restoreSession();
  if (restored?.restored) console.log('🔐 This boot is using the WA_SESSION backup, not the local files.');
  else if (restored?.state === 'healthy') console.log('🔐 This boot is using the local session.');
  await initSheet();

  sweepTemp();
  const cleanupTimer = setInterval(sweepTemp, 30 * 60 * 1000);
  cleanupTimer.unref?.();

  if (!hasLLM()) {
    console.warn('⚠️  No AI provider key set — the bot will answer with placeholders only.');
  }
  if (!visionEnabled()) {
    console.warn('⚠️  No vision provider — images/videos will be acknowledged but not described.');
  }
  if (!sttEnabled()) console.warn('⚠️  GROQ_API_KEY missing — voice notes cannot be transcribed.');
  if (!hasFfmpeg()) {
    console.warn(
      '⚠️  ffmpeg not found — inbound speech/video will not be uploaded; voice replies may fall back to audio files.'
    );
  }

  if (config.dryRun) {
    setStatus('stopped');
    console.log('\n🧪 DRY RUN — dashboard is live, WhatsApp is not connected.');
    console.log(`   Open http://localhost:${config.server.port} to see it.\n`);
    return;
  }

  try {
    transport = createTransport();
  } catch (err) {
    console.error(`\n❌ ${err.message}\n`);
    process.exit(1);
  }

  // Pairing is not go-live. This process opens the session but neither
  // handles a message nor starts a sender, until restarted in live mode.
  if (process.env.TENANT_WORKER_MODE === 'link') {
    await transport.connect();
    return;
  }

  // Managed keys only exist in the launched worker; check its effective model
  // selections here. Never delay pairing/serving on a catalog outage.
  if (process.env.TENANT_WORKER_MODE === 'live') {
    import('./services/modelCatalog.js')
      .then(async ({ verifyModels, modelWarnings }) => {
        for (const check of await verifyModels())
          if (check.state !== 'no_key') for (const warning of modelWarnings(check)) console.warn(warning);
      })
      .catch(() => console.warn('Provider model catalog could not be verified.'));
  }
  if (billedWorker()) {
    protectTransport(transport);
    const timer = setInterval(() => deliverOwnerNotices(transport).catch(() => {}), 30000);
    timer.unref?.();
  }
  // Register before connecting: a webhook can arrive the instant we are live.
  transport.onMessage(async (incoming) => {
    bumpStat('received');
    onIncoming?.(incoming);
    try {
      await handleIncoming(transport, incoming);
    } catch (err) {
      console.error('Message handling failed:', err.message);
    }
  });

  transport.onStatus((event) => {
    if (event.type === 'open') {
      botState.connectedAt = botState.connectedAt || new Date();
      if (transport.kind === 'cloud') {
        setStatus('online');
        botState.me = { id: transport.phoneId, name: config.bot.name };
      }
      notifyDatabaseRecovery().catch(() => console.error('Database recovery notification pending'));
      startServices(transport);
      reportOnline(transport);
    }
    if (event.type === 'ignored') bumpStat('ignored');
  });

  await transport.connect();

  if (getSetting('bot_enabled', true) === false) {
    console.log('ℹ️  Bot is currently OFF (set earlier with .ai off). Use .ai on to enable.');
  }
}

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err?.stack || err?.message || err);
});

const shutdown = () => {
  console.log('\n👋 Shutting down…');
  transport?.disconnect?.().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
