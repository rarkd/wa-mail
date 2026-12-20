import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { loadConfig } from "./src/config.js";
import { EmailStore } from "./src/emailStore.js";
import { createViewApp } from "./src/viewServer.js";
import { WhatsAppManager } from "./src/whatsapp.js";

function secretsMatch(expected, received) {
  if (typeof received !== "string" || !expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Create the Express webhook application.
 * @param {object} deps
 * @param {object} deps.config
 * @param {EmailStore} deps.emailStore
 * @param {WhatsAppManager} deps.waManager
 * @param {object} [deps.logger]
 */
export function createApp({ config, emailStore, waManager, logger = console }) {
  const app = express();
  app.use(express.json({ limit: "5mb" }));

  app.get("/health", (_req, res) => {
    const wa = waManager.getStatus();
    res.json({
      ok: true,
      waState: wa.state,
      nextTransitionInMs: wa.nextTransitionInMs,
    });
  });

  app.post("/webhook", async (req, res) => {
    if (!secretsMatch(config.webhookSecret, req.get("X-Webhook-Secret"))) {
      return res.sendStatus(401);
    }

    const { from, to, subject, text, html, date } = req.body || {};
    logger.log("Email untuk:", to, "| dari:", from, "| subjek:", subject);

    try {
      const entry = await emailStore.addEmail(
        { from, to, subject, text, html, date },
        Boolean(config.waTargetJid)
      );
      waManager.requestDrain();
      return res.status(200).json({ ok: true, id: entry.id });
    } catch (err) {
      logger.error("Gagal menyimpan email ke JSON:", err);
      return res.sendStatus(500);
    }
  });

  return app;
}

async function main() {
  const config = loadConfig();
  if (!config.webhookSecret) {
    console.error("WEBHOOK_SECRET belum diatur. Hentikan.");
    process.exit(1);
  }
  if (!config.waTargetJid) {
    console.warn(
      "[Peringatan] WA_TARGET_JID belum diatur. Email tetap disimpan ke JSON (3 hari), tetapi tidak diteruskan ke WhatsApp."
    );
  }
  if (config.waTestLog) {
    console.log(
      "[WA-TEST] Mode test log aktif: semua pesan WA masuk beserta JID/JID grup akan dicetak ke terminal (non-whitelist tetap tidak dibalas)."
    );
  }

  const emailStore = new EmailStore({
    filePath: config.emailStorePath,
    retentionMs: config.emailRetentionMs,
    maxInlineChars: config.viewMaxInlineChars,
  });

  const removed = await emailStore.pruneExpired();
  if (removed > 0) {
    console.log(`[Store] Membersihkan ${removed} log email kedaluwarsa (> ${config.emailRetentionDays} hari).`);
  }

  const waManager = new WhatsAppManager({ config, emailStore });
  const app = createApp({ config, emailStore, waManager });
  const viewApp = createViewApp({ emailStore });

  const pruneInterval = setInterval(() => {
    emailStore
      .pruneExpired()
      .then((count) => {
        if (count > 0) {
          console.log(`[Store] Auto-prune ${count} log email > ${config.emailRetentionDays} hari.`);
        }
      })
      .catch((err) => console.error("[Store] Gagal auto-prune:", err));
  }, 15 * 60 * 1000);
  pruneInterval.unref?.();

  const server = app.listen(config.port, config.host, () => {
    console.log(`Webhook jalan di ${config.host}:${config.port}`);
  });

  const viewServer = viewApp.listen(config.viewPort, config.viewHost, () => {
    console.log(
      `Website sekali lihat jalan di ${config.viewHost}:${config.viewPort} (${config.viewBaseUrl})`
    );
  });
  viewServer.on("error", (err) => {
    console.error(
      `[View] Gagal menjalankan website sekali lihat di ${config.viewHost}:${config.viewPort}:`,
      err?.message || err
    );
  });

  await waManager.start();

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nMenerima ${signal}, menutup server & WhatsApp dengan bersih...`);
    clearInterval(pruneInterval);
    server.close();
    viewServer.close();
    await waManager.stop();
    process.exit(0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
