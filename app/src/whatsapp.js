import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidGroup,
  isJidMetaAI,
  isJidNewsletter,
  isJidStatusBroadcast,
  makeWASocket,
  useMultiFileAuthState,
} from "baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { formatEmailForWhatsApp } from "./emailFormatter.js";

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractMessageText(message) {
  if (!message) return "";
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    ""
  ).trim();
}

function formatDurationMinutes(ms) {
  if (!ms || ms <= 0) return "0m";
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

/**
 * Baileys WhatsApp manager with:
 * - Duty cycle: active for N minutes (default 10), then clean disconnect rest for M minutes (default 3)
 * - Anti-ban pacing: sequential queue, typing simulation, random inter-message delay, whitelist-only replies
 * - Zero WhatsApp chat persistence: only email logs in EmailStore are read/updated
 */
export class WhatsAppManager {
  /**
   * @param {object} options
   * @param {object} options.config
   * @param {import("./emailStore.js").EmailStore} options.emailStore
   * @param {Function} [options.createSocket]
   * @param {Function} [options.sleepFn]
   * @param {Function} [options.randomFn]
   * @param {Function} [options.nowFn]
   * @param {Function} [options.renderQr]
   * @param {object} [options.logger]
   */
  constructor({
    config,
    emailStore,
    createSocket = null,
    sleepFn = defaultSleep,
    randomFn = Math.random,
    nowFn = Date.now,
    renderQr = (qr) => qrcode.generate(qr, { small: true }),
    logger = console,
  }) {
    this.config = config;
    this.emailStore = emailStore;
    this.createSocket = createSocket || this._defaultCreateSocket.bind(this);
    this.sleepFn = sleepFn;
    this.randomFn = randomFn;
    this.nowFn = nowFn;
    this.renderQr = renderQr;
    this.logger = logger;

    this.state = "stopped"; // stopped | connecting | online | resting | logged_out
    this.sock = null;
    this._sessionToken = 0;
    this._activeTimer = null;
    this._restTimer = null;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._draining = false;
    this._drainRequested = false;
    this._activeUntilMs = null;
    this._restUntilMs = null;
    this._lastCommandAt = new Map();
  }

  async _defaultCreateSocket() {
    const { state, saveCreds } = await useMultiFileAuthState(this.config.waAuthDir);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (err) {
      this.logger.warn("[WA] Gagal fetch versi WA terbaru, gunakan default:", err?.message || err);
    }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: "silent" }),
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldIgnoreJid: (jid) =>
        Boolean(
          !jid ||
            isJidBroadcast(jid) ||
            isJidStatusBroadcast(jid) ||
            isJidNewsletter(jid) ||
            isJidMetaAI(jid)
        ),
    });

    sock.ev.on("creds.update", saveCreds);
    return sock;
  }

  _clearTimers() {
    if (this._activeTimer) {
      clearTimeout(this._activeTimer);
      this._activeTimer = null;
    }
    if (this._restTimer) {
      clearTimeout(this._restTimer);
      this._restTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _randomBetween(minMs, maxMs) {
    if (maxMs <= minMs) return minMs;
    return Math.round(minMs + this.randomFn() * (maxMs - minMs));
  }

  /**
   * Start the WhatsApp connection and duty cycle.
   */
  async start() {
    if (this.state !== "stopped") return;
    await this._connect();
  }

  /**
   * Gracefully disconnect WhatsApp without logging out (preserves auth session).
   */
  async stop() {
    this.state = "stopped";
    this._sessionToken += 1;
    this._activeUntilMs = null;
    this._restUntilMs = null;
    this._clearTimers();
    await this._closeCurrentSocket();
  }

  async _closeCurrentSocket() {
    const sock = this.sock;
    this.sock = null;
    if (!sock) return;
    try {
      await sock.end(undefined);
    } catch (err) {
      this.logger.warn("[WA] Error saat menutup socket:", err?.message || err);
    }
  }

  async _connect() {
    this._clearTimers();
    this._restUntilMs = null;
    this.state = "connecting";
    const token = ++this._sessionToken;

    this.logger.log("[WA] Menghubungkan ke WhatsApp...");
    let sock;
    try {
      sock = await this.createSocket();
    } catch (err) {
      if (token !== this._sessionToken) return;
      this.logger.error("[WA] Gagal membuat socket:", err?.message || err);
      this._scheduleReconnect(token);
      return;
    }

    if (token !== this._sessionToken) {
      try {
        await sock.end(undefined);
      } catch {
        // ignore stale socket cleanup errors
      }
      return;
    }

    this.sock = sock;

    sock.ev.on("connection.update", (update) => {
      if (token !== this._sessionToken) return;
      this._handleConnectionUpdate(update, token).catch((err) => {
        this.logger.error("[WA] Error di connection.update:", err?.message || err);
      });
    });

    sock.ev.on("messages.upsert", (event) => {
      if (token !== this._sessionToken) return;
      this._handleMessagesUpsert(event).catch((err) => {
        this.logger.error("[WA] Error di messages.upsert:", err?.message || err);
      });
    });
  }

  async _handleConnectionUpdate(update, token) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      this.logger.log("\n[WA] Scan QR Code berikut dari aplikasi WhatsApp Anda:");
      this.renderQr(qr);
    }

    if (connection === "open") {
      this.state = "online";
      this._reconnectAttempt = 0;
      const activeMins = (this.config.waActiveMs / 60000).toFixed(1).replace(/\.0$/, "");
      const restMins = (this.config.waRestMs / 60000).toFixed(1).replace(/\.0$/, "");
      this.logger.log(
        `[WA] Terhubung! Siklus aktif ${activeMins} menit, lalu istirahat ${restMins} menit.`
      );

      this._startActiveWindow(token);
      if (this.config.waTestLog) {
        this._logTestDiagnostics().catch((err) => {
          this.logger.warn("[WA-TEST] Gagal memuat daftar grup:", err?.message || err);
        });
      }
      this.requestDrain();
      return;
    }

    if (connection === "close") {
      if (this.state === "resting" || this.state === "stopped") {
        return;
      }

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        this.state = "logged_out";
        this._clearTimers();
        this.sock = null;
        this.logger.error(
          "[WA] Sesi logout (401). Hapus folder auth_info_baileys dan restart aplikasi untuk scan QR ulang."
        );
        return;
      }

      this.state = "connecting";
      this.sock = null;
      this.logger.warn(
        `[WA] Koneksi terputus (code=${statusCode ?? "unknown"}). Menjadwalkan reconnect...`
      );
      this._scheduleReconnect(token);
    }
  }

  _startActiveWindow(token) {
    if (this._activeTimer) clearTimeout(this._activeTimer);
    this._activeUntilMs = this.nowFn() + this.config.waActiveMs;
    this._activeTimer = setTimeout(() => {
      if (token !== this._sessionToken) return;
      this._enterRest(token).catch((err) => {
        this.logger.error("[WA] Gagal masuk mode istirahat:", err?.message || err);
      });
    }, this.config.waActiveMs);
    this._activeTimer.unref?.();
  }

  async _enterRest(token) {
    if (token !== this._sessionToken || this.state === "stopped" || this.state === "logged_out") {
      return;
    }

    this.state = "resting";
    this._sessionToken += 1;
    this._activeUntilMs = null;
    this._clearTimers();

    const restMins = (this.config.waRestMs / 60000).toFixed(1).replace(/\.0$/, "");
    this._restUntilMs = this.nowFn() + this.config.waRestMs;
    this.logger.log(`[WA] Memasuki waktu istirahat ${restMins} menit (socket diputus bersih).`);

    await this._closeCurrentSocket();

    const restToken = this._sessionToken;
    this._restTimer = setTimeout(() => {
      if (restToken !== this._sessionToken || this.state !== "resting") return;
      this.logger.log("[WA] Waktu istirahat selesai, menghubungkan kembali...");
      this._connect().catch((err) => {
        this.logger.error("[WA] Gagal reconnect setelah istirahat:", err?.message || err);
      });
    }, this.config.waRestMs);
    this._restTimer.unref?.();
  }

  _scheduleReconnect(token) {
    if (this.state === "stopped" || this.state === "resting" || this.state === "logged_out") {
      return;
    }
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);

    const baseDelay = Math.min(60000, 5000 * 2 ** this._reconnectAttempt);
    const jitter = this._randomBetween(0, 2000);
    const delay = baseDelay + jitter;
    this._reconnectAttempt += 1;

    this.logger.log(`[WA] Reconnect dalam ${Math.round(delay / 1000)} detik...`);
    this._reconnectTimer = setTimeout(() => {
      if (token !== this._sessionToken) return;
      this._connect().catch((err) => {
        this.logger.error("[WA] Gagal reconnect:", err?.message || err);
      });
    }, delay);
    this._reconnectTimer.unref?.();
  }

  /**
   * Request sequential delivery of pending emails if WhatsApp is currently online.
   */
  requestDrain() {
    this._drainRequested = true;
    if (this._draining || this.state !== "online" || !this.config.waTargetJid) {
      return;
    }
    this._drainPendingQueue().catch((err) => {
      this.logger.error("[WA] Error saat memproses antrean email:", err?.message || err);
    });
  }

  async _drainPendingQueue() {
    if (this._draining) return;
    this._draining = true;

    try {
      while (this._drainRequested) {
        this._drainRequested = false;
        if (this.state !== "online" || !this.sock || !this.config.waTargetJid) {
          break;
        }

        const pending = await this.emailStore.getPendingDeliveries();
        for (let i = 0; i < pending.length; i += 1) {
          if (this.state !== "online" || !this.sock) {
            break;
          }

          const email = pending[i];
          const text = formatEmailForWhatsApp(email, {
            viewBaseUrl: this.config.viewBaseUrl,
          });

          try {
            await this._sendWithAntiBan(this.config.waTargetJid, text);
            await this.emailStore.markDelivered(email.id);
            this.logger.log(`[WA] Email ${email.id} diteruskan ke ${this.config.waTargetJid}`);
          } catch (err) {
            if (this.state !== "online") {
              this.logger.log(
                `[WA] Pengiriman email ${email.id} ditunda (status=${this.state}), tetap di antrean.`
              );
              break;
            }
            const msg = err?.message || String(err);
            await this.emailStore.markAttemptFailed(email.id, msg);
            this.logger.error(`[WA] Gagal kirim email ${email.id}:`, msg);
          }

          // Anti-ban pacing between queued messages
          if (i < pending.length - 1 && this.state === "online") {
            const gap = this._randomBetween(
              this.config.waSendMinDelayMs,
              this.config.waSendMaxDelayMs
            );
            if (gap > 0) {
              await this.sleepFn(gap);
            }
          }
        }
      }
    } finally {
      this._draining = false;
    }
  }

  async _sendWithAntiBan(jid, text) {
    const sock = this.sock;
    if (!sock || this.state !== "online") {
      throw new Error("Socket WhatsApp tidak aktif");
    }

    try {
      await sock.sendPresenceUpdate("composing", jid);
    } catch {
      // Presence update is best-effort
    }

    const typingDelay = this._randomBetween(
      Math.min(1200, this.config.waSendMinDelayMs),
      Math.min(2800, this.config.waSendMaxDelayMs)
    );
    if (typingDelay > 0) {
      await this.sleepFn(typingDelay);
    }

    if (!this.sock || this.state !== "online") {
      throw new Error("Socket WhatsApp berhenti sebelum pesan terkirim");
    }

    try {
      await sock.sendPresenceUpdate("paused", jid);
    } catch {
      // Ignore best-effort presence reset
    }

    await this.sock.sendMessage(jid, { text });
  }

  async _logTestDiagnostics() {
    const sock = this.sock;
    if (!sock) return;

    this.logger.log(`[WA-TEST] JID akun bot: ${sock.user?.id || "-"}`);
    if (typeof sock.groupFetchAllParticipating !== "function") return;

    const groups = await sock.groupFetchAllParticipating();
    const entries = Object.entries(groups || {});
    if (entries.length === 0) {
      this.logger.log("[WA-TEST] Bot belum bergabung di grup mana pun.");
      return;
    }

    this.logger.log(`[WA-TEST] Daftar grup (${entries.length}):`);
    for (const [jid, meta] of entries) {
      this.logger.log(`[WA-TEST]   ${jid} => ${meta?.subject || "(Tanpa nama)"}`);
    }
  }

  _logIncomingMessageForTest(msg, text) {
    const key = msg.key || {};
    const remoteJid = key.remoteJid || "-";
    const isGroup = isJidGroup(remoteJid);
    const senderJid = isGroup
      ? key.participantAlt || key.participant || "-"
      : key.remoteJidAlt || remoteJid;
    const whitelisted = this._isWhitelisted(key);
    const preview = text ? text.replace(/\s+/g, " ").slice(0, 120) : "(non-teks)";

    this.logger.log(
      [
        `[WA-TEST] Pesan masuk`,
        `tipe=${isGroup ? "GRUP" : "PRIBADI"}`,
        isGroup ? `jid_grup=${remoteJid}` : `jid=${remoteJid}`,
        `pengirim=${senderJid}`,
        `nama="${msg.pushName || "-"}"`,
        `whitelist=${whitelisted ? "YA" : "TIDAK"}`,
        `isi="${preview}"`,
      ].join(" | ")
    );
  }

  _isWhitelisted(key) {
    const candidates = [
      key?.remoteJid,
      key?.remoteJidAlt,
      key?.participant,
      key?.participantAlt,
    ].filter(Boolean);

    return candidates.some((jid) => this.config.waAllowedJids.has(jid));
  }

  async _handleMessagesUpsert(event) {
    if (event?.type !== "notify" || !Array.isArray(event?.messages)) return;

    for (const msg of event.messages) {
      const key = msg?.key;
      if (!msg?.message || key?.fromMe || !key?.remoteJid) continue;
      if (isJidBroadcast(key.remoteJid) || isJidStatusBroadcast(key.remoteJid)) continue;

      const text = extractMessageText(msg.message);
      if (this.config.waTestLog) {
        this._logIncomingMessageForTest(msg, text);
      }

      // Anti-ban: silently ignore anyone outside the whitelist
      if (!this._isWhitelisted(key)) continue;

      if (!text.startsWith("!")) continue;

      const now = this.nowFn();
      const lastCmd = this._lastCommandAt.get(key.remoteJid) || 0;
      if (now - lastCmd < 3000) continue;
      this._lastCommandAt.set(key.remoteJid, now);

      const [commandRaw, argRaw] = text.split(/\s+/, 2);
      const command = commandRaw.toLowerCase();

      if (command === "!status") {
        const stats = await this.emailStore.getStats();
        const statusInfo = this.getStatus();
        const timingLine =
          statusInfo.state === "online"
            ? `Istirahat berikutnya dalam: ${formatDurationMinutes(statusInfo.nextTransitionInMs)}`
            : statusInfo.state === "resting"
            ? `Kembali online dalam: ${formatDurationMinutes(statusInfo.nextTransitionInMs)}`
            : "Menunggu koneksi";

        const reply = [
          "*Status Email Bot*",
          `Koneksi WA: *${statusInfo.state}*`,
          timingLine,
          `Retensi JSON: ${this.config.emailRetentionDays} hari`,
          `Log Email -> Total: ${stats.total}, Terkirim: ${stats.sent}, Antrean: ${stats.pending}, Gagal: ${stats.failed}`,
        ].join("\n");

        await this._sendWithAntiBan(key.remoteJid, reply);
      } else if (command === "!cek") {
        const requested = Number.parseInt(argRaw || "3", 10);
        const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 5) : 3;
        const recent = await this.emailStore.getRecentEmails(limit);

        if (recent.length === 0) {
          await this._sendWithAntiBan(
            key.remoteJid,
            "Belum ada log email dalam 3 hari terakhir."
          );
          continue;
        }

        const lines = [`*${recent.length} Email Terakhir:*`];
        for (const item of recent) {
          lines.push(
            `- [${item.waStatus}] Ke: ${item.to || "-"} | Dari: ${item.from || "-"} | Subjek: ${
              item.subject || "(Tanpa subjek)"
            }`
          );
        }
        await this._sendWithAntiBan(key.remoteJid, lines.join("\n"));
      } else if (command === "!help") {
        await this._sendWithAntiBan(
          key.remoteJid,
          "Perintah tersedia:\n- `!status` : cek status koneksi WA & antrean email\n- `!cek [1-5]` : lihat log email terakhir"
        );
      }
    }
  }

  /**
   * Snapshot of the WhatsApp lifecycle for monitoring/health endpoints.
   */
  getStatus() {
    const now = this.nowFn();
    let nextTransitionInMs = 0;
    if (this.state === "online" && this._activeUntilMs) {
      nextTransitionInMs = Math.max(0, this._activeUntilMs - now);
    } else if (this.state === "resting" && this._restUntilMs) {
      nextTransitionInMs = Math.max(0, this._restUntilMs - now);
    }

    return {
      state: this.state,
      targetJidConfigured: Boolean(this.config.waTargetJid),
      activeMinutes: this.config.waActiveMs / 60000,
      restMinutes: this.config.waRestMs / 60000,
      nextTransitionInMs,
    };
  }
}
