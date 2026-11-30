import { contactNumber, responseDenial, outboundDenial, recordManual, respondPolicy } from '../services/respond.js';
import { guardsCustomerWire, atCustomerWire, customerPayload } from '../services/replyDelivery.js';
import { noteAccepted, seenSendId, noteSent, rememberWireId, knownWireId } from '../services/traffic.js';
import { billedWorker, workerAccess } from '../services/billingLease.js';
// src/transport/baileys.js
// Baileys, wrapped — not rewritten.
//
// Every line of socket setup below is the code that used to live in index.js,
// moved behind the transport interface unchanged: same options, same reconnect
// backoff, same pairing code, same QR rendering. That is deliberate. Existing
// installations must not be able to tell that a transport layer appeared.

// Baileys is an *optional* dependency: a Cloud-API-only box should be able to
// `npm ci --omit=optional` and never download libsignal-node, sharp or axios.
// So it is loaded on first use, with an error that says what to do about it.
let baileysModule = null;

/**
 * Is the package installed at all? Synchronous, so the CLI can refuse to start
 * with one clear sentence instead of failing halfway through a connection.
 */
export function baileysAvailable() {
  try {
    createRequire(import.meta.url).resolve('@whiskeysockets/baileys');
    return true;
  } catch {
    return false;
  }
}

export const BAILEYS_MISSING_HINT =
  'Baileys is not installed, so TRANSPORT=baileys cannot start.\n' +
  '  Install it:    npm install                  (optional dependencies included)\n' +
  '  Or go Cloud:   TRANSPORT=cloud  with features.cloudApi and the Meta keys';

export async function loadBaileys() {
  if (baileysModule) return baileysModule;
  try {
    baileysModule = await import('@whiskeysockets/baileys');
    return baileysModule;
  } catch (err) {
    const e = new Error(
      [
        'Baileys is not installed, so TRANSPORT=baileys cannot start.',
        '  Install it:    npm install                 (optional deps included)',
        '  Or go Cloud:   TRANSPORT=cloud  with features.cloudApi and the Meta keys',
        `  Underlying error: ${err.message}`,
      ].join('\n')
    );
    e.code = 'baileys_missing';
    e.permanent = true;
    throw e;
  }
}
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import pino from 'pino';
import { config } from '../config/env.js';
import { get, logEvent } from '../utils/db.js';
import { botState, setQr, clearQr, setStatus } from '../state.js';
import { registerCalls } from '../services/calls.js';
import { storedMessage, storeOutbound } from '../services/outboundStore.js';
import { maybeRecoverContact } from '../services/sessionRecovery.js';
import { markSessionConnected } from '../utils/sessionBackup.js';
import {
  createAuditLogger,
  noteInbound,
  noteOutbound,
  noteStatusUpdate,
  noteTyping,
  noteDecrypt,
} from '../services/transportAudit.js';
import { handleDeletedMessage } from '../services/deletedMessages.js';
import * as media from '../services/media.js';
import { describeMessage, downloadMedia, chatKind, resolveNumber, resolveJid } from '../services/media.js';
import { createRequire } from 'node:module';
import { Transport, normalizeIncoming, jidToNumber } from './base.js';

// Wrapped, not replaced: Baileys reports Bad MAC and prekey-bundle session
// resets through this logger, so it is where decryption failures are counted.
// The wrapper passes every line through untouched and stores no text.
const logger = createAuditLogger(pino({ level: process.env.BAILEYS_LOG === 'debug' ? 'debug' : 'silent' }));

/**
 * The socket options, as a pure function so the parts that matter can be tested
 * without a socket library installed:
 *   • `getMessage` answers the retry WhatsApp sends when a recipient cannot
 *     decrypt what we sent. It returns the stored payload for the id, or
 *     undefined — never a throw, because a throw there drops the message.
 *   • the key store stays wrapped in makeCacheableSignalKeyStore: an uncached
 *     key store re-reads and re-parses every session file on every message.
 */
export function buildSocketOptions({ baileys, version, state, getMessage = storedMessage } = {}) {
  return {
    version,
    logger,
    printQRInTerminal: false,
    browser: baileys.Browsers.ubuntu('Chrome'),
    auth: { creds: state.creds, keys: baileys.makeCacheableSignalKeyStore(state.keys, logger) },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    emitOwnEvents: false,
    defaultQueryTimeoutMs: 60000,
    getMessage: (key) => (workerAccess()?.canRun === false || outboundDenial(key?.remoteJid) ? undefined : getMessage(key)),
  };
}

/** Recent `append` messages are a backlog; older ones are history. */
export function appendWindowMs() {
  const ms = Number(process.env.APPEND_WINDOW_MS);
  return Number.isFinite(ms) && ms >= 0 ? Math.min(86_400_000, ms) : 120_000;
}

/** `APPEND_UPSERTS=0` restores the old "only notify" behaviour. */
export function appendUpsertsEnabled() {
  const raw = process.env.APPEND_UPSERTS;
  if (raw === undefined || raw === '') return true;
  return !['0', 'false', 'off', 'no'].includes(String(raw).toLowerCase());
}

// A reconnect can deliver a manual message older than the normal backlog.
// Keep its original time, not its text, and never replay commands from history.
export function noteManualBacklog(msg, type, now = Date.now()) {
  if (type !== 'append' || !msg?.message || !msg.key?.fromMe) return;
  const at = Number(msg.messageTimestamp) * 1000,
    age = now - at;
  if (
    !Number.isFinite(age) ||
    age < 0 ||
    (appendUpsertsEnabled() && age <= appendWindowMs()) ||
    age >= Math.max(respondPolicy().ownerSilenceHours * 60, config.behavior.handoffMinutes) * 60000
  )
    return;
  const jid = resolveJid(msg),
    n = contactNumber(jid, resolveNumber(msg));
  if (
    chatKind(jid) !== 'private' ||
    !n ||
    n === config.owner.number ||
    seenSendId(msg.key.id) ||
    knownWireId(n, msg.key.id) ||
    get('SELECT 1 FROM outbound_messages WHERE id=?', [msg.key.id])
  )
    return;
  const info = describeMessage(msg);
  if (info.kind !== 'other' && !/^\./.test(info.text || '')) recordManual(n, jid, at, now);
}

export const BAILEYS_CAPABILITIES = {
  text: true,
  voice: true,
  image: true,
  video: true,
  document: true,
  mediaDownload: true,
  markRead: true,
  presence: true,
  deleteMessage: true,
  deliveryReceipts: true,
  templates: false, // not a Baileys concept
  callEvents: true,
  deletedMessages: true,
  groups: false, // the bot refuses them by design — capability or not
  reactions: true,
  maxMediaBytes: config.vision.maxVideoBytes,
};

/** Baileys message → the internal shape. */
export function normalizeBaileys(msg) {
  const info = describeMessage(msg);
  const content = info.content || {};
  const loc = content.locationMessage || content.liveLocationMessage || null;
  const contact = content.contactMessage || content.contactsArrayMessage || null;

  return normalizeIncoming({
    id: msg?.key?.id || null,
    chat: resolveJid(msg) || msg?.key?.remoteJid || '',
    number: resolveNumber(msg),
    fromMe: !!msg?.key?.fromMe,
    pushName: msg?.pushName || null,
    kind: info.kind,
    text: info.text || '',
    caption: info.caption || '',
    mimetype: info.mimetype || '',
    fileName: info.fileName || '',
    seconds: info.seconds || 0,
    isVoice: !!info.isVoice,
    location: loc
      ? { lat: loc.degreesLatitude, lng: loc.degreesLongitude, name: loc.name || '' }
      : null,
    contactName: contact ? contact.displayName || 'contact' : null,
    timestamp: msg?.messageTimestamp
      ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
      : new Date().toISOString(),
    mediaRef: null,
    raw: msg,
  });
}

export class BaileysTransport extends Transport {
  [guardsCustomerWire] = true;
  constructor({ sock = null, slug = config.tenant.slug } = {}) {
    super({ kind: 'baileys', capabilities: BAILEYS_CAPABILITIES, slug });
    this.sock = sock;
    this.reconnectAttempts = 0;
    this.closed = false;
    this.reconnectTimer = null;
  }

  /** Wrap an existing socket (tests, or a host that made its own). */
  static wrap(sock) {
    const transport = new BaileysTransport({ sock });
    transport.status = 'online';
    return transport;
  }

  can(name) {
    // Groups are a WhatsApp feature Baileys can see, but this bot refuses
    // them everywhere; saying "yes" would only invite a code path we ban.
    if (name === 'groups') return false;
    return super.can(name);
  }

  get user() {
    return this.sock?.user || null;
  }

  /** Build the socket exactly as index.js always did. */
  async connect({ load = loadBaileys } = {}) {
    setStatus(botState.connectedAt ? 'reconnecting' : 'connecting');

    const baileys = await load();
    const { state, saveCreds } = await baileys.useMultiFileAuthState(config.paths.sessions);

    let version;
    try {
      ({ version } = await baileys.fetchLatestBaileysVersion());
    } catch {
      version = [2, 3000, 1017531287];
    }

    const local = process.env.LOCAL_CONTROL_WORKER === '1', linking = process.env.TENANT_WORKER_MODE === 'link';
    let allowed = !local;
    const sock = baileys.default(buildSocketOptions({ baileys, version, state,
      ...(local ? { getMessage: key => allowed && !linking ? storedMessage(key) : undefined } : {}) }));
    this.sock = sock;
    // Legacy socket callbacks must use the same outbound gate as normal replies.
    const sender = local || billedWorker() ? this : sock;

    sock.ev.on('creds.update', saveCreds);

    // Missed-call rescue: when nobody picks up within CALL_FALLBACK_SECONDS,
    // the assistant starts the conversation in chat instead.
    if (config.calls.enabled && !linking && !local) registerCalls(sock, sender);

    // ── pairing code (nicer than a QR on a headless host) ────
    if (!state.creds.registered && config.session.pairingNumber) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(config.session.pairingNumber);
          botState.pairingCode = code;
          setStatus('pairing');
          if (process.env.LOCAL_CONTROL_WORKER === '1') return; // delivered only over private IPC
          console.log(`\n📞 Pairing code for +${config.session.pairingNumber}: ${code}`);
          console.log('   WhatsApp → Linked devices → Link with phone number → enter the code\n');
        } catch (err) {
          console.error('Pairing code failed:', err.message);
        }
      }, 3500);
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        setQr(qr);
        if (process.env.LOCAL_CONTROL_WORKER !== '1') {
          try {
            const ascii = await QRCode.toString(qr, { type: 'terminal', small: true });
            console.log(ascii);
            await QRCode.toFile(config.paths.qr, qr, { width: 420, margin: 1 });
            console.log(`\n📸 QR ready — scan it, or open the dashboard: http://localhost:${config.server.port}`);
            console.log('   WhatsApp → Linked devices → Link a device\n');
          } catch (err) {
            console.error('QR render error:', err.message);
          }
        }
      }

      if (connection === 'open') {
        this.reconnectAttempts = 0;
        clearQr();
        // Proof that these keys work: a session backup taken from here is worth
        // something, one taken after keys changed with no connection is not.
        markSessionConnected(config.paths.sessions, { at: new Date(), user: sock.user?.id || null });
        // First authoritative account after reconnect can differ from the
        // adopted creds. Fail closed before registering online services/sends.
        const phone = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(sock.user?.id)?.[1];
        if (local && !linking && (!phone || phone === config.owner.number) &&
            process.env.LOCAL_CONFIRMED_MODE !== (config.owner.profile?.business?.respond?.mode ?? 'all')) {
          this.closed = true;
          process.send({type:'failed',code:'OWNER_CONFIRM_REQUIRED'}, () => process.exit(1));
          sock.end(new Error('Owner confirmation required'));
          return;
        }
        if (local && !linking && !allowed && config.calls.enabled) registerCalls(sock, sender);
        allowed = true;
        if (local && !linking) this.authorizedSock = sock;
        botState.connectedAt = new Date();
        botState.me = sock.user ? { id: sock.user.id, name: sock.user.name || sock.user.verifiedName } : null;
        this.status = 'online';
        this.connectedAt = new Date();
        setStatus('online');
        console.log(
          `\n✅ Connected as ${botState.me?.name || config.owner.name} (${botState.me?.id || 'unknown'})\n`
        );

        logEvent('connected', null, botState.me?.id || null);
        this.emitStatus({ type: 'open', me: botState.me });
      }

      if (connection === 'close') {
        allowed = !local;
        if (this.authorizedSock === sock) this.authorizedSock = null;
        if (local && this.closed) return;
        const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
        clearQr();
        botState.lastError = lastDisconnect?.error?.message || String(reason);
        console.log(`🔴 Connection closed (${reason || 'unknown'})`);

        if (reason === baileys.DisconnectReason.loggedOut) {
          setStatus('stopped');
          this.status = 'stopped';
          console.log('❌ Logged out. Delete ./sessions and restart to scan again.');
          process.exit(0);
        }
        if (reason === baileys.DisconnectReason.connectionReplaced) {
          setStatus('stopped');
          this.status = 'stopped';
          console.log('❌ Session replaced by another WhatsApp Web session. Exiting to avoid a loop.');
          process.exit(0);
        }

        this.reconnectAttempts += 1;
        const delay = Math.min(30000, 1500 * 2 ** Math.min(5, this.reconnectAttempts));
        setStatus('reconnecting');
        this.status = 'reconnecting';
        console.log(`🔄 Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})…`);
        this.emitStatus({ type: 'close', reason });
        this.reconnectTimer = setTimeout(
          () => this.connect().catch((err) => console.error('Reconnect failed:', err.message)),
          delay
        );
        this.reconnectTimer.unref?.();
      }
    });

    if (process.env.TENANT_WORKER_MODE === 'link') return sock;

    // ── incoming messages ────────────────────────────────────
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (!allowed) return;
      // Recorded before the filter on purpose: the JID shapes a contact writes
      // from are what a presence update must be addressed to, and they arrive on
      // every upsert, not only the ones we answer.
      for (const msg of messages || []) {
        const chat = resolveJid(msg);
        const n = contactNumber(chat, resolveNumber(msg));
        noteManualBacklog(msg, type);
        if (chatKind(chat) === 'private' && responseDenial(n)) continue;
        noteInbound(msg);
        const stub = Number(msg?.messageStubType || 0);
        const params = msg?.messageStubParameters || [];
        if (stub === 2 || params.some((param) => /absent from node/i.test(String(param)))) {
          const chat = msg?.key?.remoteJid || null;
          noteDecrypt('absentMessage', { id: msg?.key?.id || null, chat });
          // One bad chat should not cost a re-link of the whole number. This is
          // rate-limited inside; it never throws and never blocks the pipeline.
          maybeRecoverContact({ sock: sender, chat }).catch(() => {});
        }
      }

      const relevant = appendUpsertsEnabled()
        ? [...(messages || [])].filter((msg) => this.worthProcessing(msg, type))
        : type === 'notify'
          ? messages || []
          : [];

      for (const msg of relevant) {
        if (!msg?.message) {
          this.emitStatus({ type: 'ignored' });
          continue;
        }
        const input = normalizeBaileys(msg);
        if (input.chat.endsWith('@lid') && input.number === jidToNumber(input.chat)) {
          // Some adapters return only the LID; only a verified mapping is a phone.
          const pn = await Promise.resolve(sock.signalRepository?.lidMapping?.getPNForLID?.(input.chat)).catch(
            () => null
          );
          if (pn && /^\d+(?::\d+)?@s\.whatsapp\.net$/.test(pn)) input.number = jidToNumber(pn);
        }
        await this.emit(input);
      }
    });

    sock.ev.on('messages.update', async (updates) => {
      if (!allowed) return;
      noteStatusUpdate(updates);
      try {
        if (workerAccess()?.canRun !== false) await handleDeletedMessage(sender, updates);
      } catch (err) {
        console.error('Delete handler failed:', err.message);
      }
    });

    // Delivery/read receipts for our own messages. Observational: the handler
    // only records the timestamp, it does not answer anything.
    sock.ev.on('message-receipt.update', (receipts) => {
      noteStatusUpdate(receipts);
    });

    // Decryption complaints from the socket's own logger, with an address when
    // the event carries one.
    sock.ev.on('messages.update', (updates) => {
      if (!allowed) return;
      for (const item of [].concat(updates || [])) {
        if (Number(item?.update?.messageStubType) === 2 && item?.key?.remoteJid) {
          maybeRecoverContact({ sock: sender, chat: item.key.remoteJid }).catch(() => {});
        }
      }
    });

    // Contacts/groups/receipts: nothing to do, but don't let them bubble up
    sock.ev.on('groups.upsert', () => {});
    sock.ev.on('messages.reaction', () => {});

    return sock;
  }

  /**
   * Which upserted messages deserve a turn.
   *
   * `notify` is a live message: always. `append` used to be dropped on the
   * floor, which is why a customer who wrote while the bot was reconnecting got
   * no answer at all. It is history *and* it is a backlog, so the filter is
   * time: a message older than APPEND_WINDOW_MS (default 2 min) is history and
   * stays history; anything newer is a message we missed. Ids are deduped by the
   * handler, so a replay of something we already answered costs nothing.
   */
  worthProcessing(msg, type = 'notify') {
    if (!msg?.message) return false;
    if (type === 'notify') return true;
    if (type !== 'append') return false;
    if (msg.key?.fromMe && seenSendId(msg.key.id)) return false; // our own send, not the owner on another device
    const stamp = Number(msg.messageTimestamp) * 1000;
    if (!Number.isFinite(stamp) || stamp <= 0) return false;
    return Date.now() - stamp <= appendWindowMs();
  }

  async disconnect() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try {
      this.sock?.end?.();
    } catch {
      /* already gone */
    }
    this.status = 'stopped';
  }

  // ── sending ───────────────────────────────────────────────
  async send(jid, payload = {}) {
    if (process.env.TENANT_WORKER_MODE === 'link') throw new Error('link_only_worker');
    if (!this.sock) throw new Error('baileys: not connected');
    if (process.env.LOCAL_CONTROL_WORKER === '1' && this.authorizedSock !== this.sock) throw new Error('local_account_not_confirmed');
    payload = customerPayload(jid, payload);
    const sent = await atCustomerWire(jid, () => {
      // A native own-device echo can arrive before the send promise settles.
      const id = baileysModule?.generateMessageIDV2?.(this.sock.user?.id);
      if (id) {
        noteSent([id]);
        rememberWireId(contactNumber(jid), id);
      }
      return this.sock.sendMessage(jid, payload, id ? { messageId: id } : undefined);
    });
    if (sent?.blocked) return sent;
    rememberWireId(contactNumber(jid), sent?.key?.id);
    noteAccepted(jid, payload, sent);
    // Remember the id so `messages.update` can be matched to a recipient and a
    // send time later. The payload itself is not kept here.
    noteOutbound({ id: sent?.key?.id, jid, at: Date.now() });
    // …and keep the payload itself briefly, so a recipient's retry can be
    // answered while the bubble says "Waiting for this message".
    storeOutbound({ id: sent?.key?.id, jid, payload });
    return sent;
  }

  async sendVoice(jid, { buffer, mimetype = 'audio/ogg; codecs=opus', seconds = 0 } = {}) {
    return this.send(jid, { audio: buffer, mimetype, ptt: true, seconds });
  }

  async sendMedia(jid, { kind = 'image', buffer, mimetype, caption = '', fileName, ptt = false } = {}) {
    if (kind === 'document') return this.send(jid, { document: buffer, mimetype, fileName, caption });
    if (kind === 'audio') return this.send(jid, { audio: buffer, mimetype, ptt, caption });
    if (kind === 'video') return this.send(jid, { video: buffer, mimetype, caption });
    return this.send(jid, { image: buffer, mimetype, caption });
  }

  async markRead(keys = []) {
    if (!this.sock || !keys.length) return;
    await this.sock.readMessages(keys);
  }

  /**
   * Some accounts only honour presence for a chat the device is subscribed to.
   * `.typing-test` variant b exists because of that; this is the method it (and
   * `typing.strategy = b`) calls.
   */
  async presenceSubscribe(jid) {
    if (typeof this.sock?.presenceSubscribe !== 'function') return null;
    return this.sock.presenceSubscribe(jid);
  }

  async setPresence(jid, state = 'paused') {
    try {
      await this.sock?.sendPresenceUpdate(state, jid);
      noteTyping({ jid, state, via: 'setPresence', sock: this, ok: true });
    } catch (err) {
      noteTyping({ jid, state, via: 'setPresence', sock: this, ok: false, error: err?.message });
      /* presence is cosmetic */
    }
  }

  async deleteMessage(jid, key) {
    return this.send(jid, { delete: key });
  }

  /** Download whatever a customer sent. */
  async getMedia(incoming, options) {
    const raw = incoming?.raw;
    if (!raw) throw new Error('baileys: nothing to download');
    const info = describeMessage(raw);
    return downloadMedia(raw, info, options);
  }

  /** Chat kind from a JID — used only to refuse groups early. */
  chatKind(jid) {
    return chatKind(jid);
  }
}

export { media as baileysMedia, jidToNumber };
export default BaileysTransport;
