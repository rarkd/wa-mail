import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import {
  extractEmailText,
  extractOtpHint,
  formatEmailForWhatsApp,
} from "../src/emailFormatter.js";
import { EmailStore } from "../src/emailStore.js";
import { createViewApp } from "../src/viewServer.js";
import { WhatsAppManager } from "../src/whatsapp.js";
import { createApp } from "../server.js";

function createMockSocket() {
  const ev = new EventEmitter();
  const sentMessages = [];
  const presenceUpdates = [];
  let endCalls = 0;

  return {
    ev,
    sentMessages,
    presenceUpdates,
    get endCalls() {
      return endCalls;
    },
    async sendPresenceUpdate(type, jid) {
      presenceUpdates.push({ type, jid });
    },
    async sendMessage(jid, content) {
      sentMessages.push({ jid, content });
    },
    async end() {
      endCalls += 1;
      ev.emit("connection.update", { connection: "close" });
    },
  };
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ubung-email-test-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("loadConfig defaults to port 3030, 10m active, 3m rest, 3d retention", () => {
  const cfg = loadConfig({ WEBHOOK_SECRET: "sec", WA_TARGET_JID: "6281234567890" });
  assert.equal(cfg.port, 3030);
  assert.equal(cfg.waTargetJid, "6281234567890@s.whatsapp.net");
  assert.equal(cfg.waAllowedJids.has("6281234567890@s.whatsapp.net"), true);
  assert.equal(cfg.waActiveMs, 10 * 60 * 1000);
  assert.equal(cfg.waRestMs, 3 * 60 * 1000);
  assert.equal(cfg.emailRetentionDays, 3);
  assert.equal(cfg.emailRetentionMs, 3 * 24 * 60 * 60 * 1000);
  assert.equal(cfg.waTestLog, false);
  assert.equal(cfg.viewPort, 99);
  assert.equal(cfg.viewHost, "127.0.0.1");
  assert.equal(cfg.viewBaseUrl, "https://lacuk.ubung.my.id");
  assert.equal(cfg.viewMaxInlineChars, 30);

  assert.equal(loadConfig({ WEBHOOK_SECRET: "sec" }, ["--test"]).waTestLog, true);
  assert.equal(loadConfig({ WEBHOOK_SECRET: "sec" }, ["--test-jid"]).waTestLog, true);
  assert.equal(loadConfig({ WEBHOOK_SECRET: "sec", WA_TEST_LOG: "true" }, []).waTestLog, true);
});

test("EmailStore enforces 3-day retention and stores only email logs", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "emails.json");
    let now = 1_700_000_000_000;
    const store = new EmailStore({
      filePath,
      retentionMs: 3 * 24 * 60 * 60 * 1000,
      nowFn: () => now,
    });

    await store.addEmail({
      from: "old@example.com",
      to: "user1@ubung.my.id",
      subject: "Old email",
      text: "Expired soon",
    });

    // Advance 2 days: still retained
    now += 2 * 24 * 60 * 60 * 1000;
    await store.addEmail({
      from: "fresh@example.com",
      to: "user2@ubung.my.id",
      subject: "Fresh email",
      text: "Kode verifikasi 482910",
    });

    let recent = await store.getRecentEmails(10);
    assert.equal(recent.length, 2);

    // Advance another 1 day + 1 second (total 3d + 1s for first email, 1d + 1s for second)
    now += 1 * 24 * 60 * 60 * 1000 + 1000;
    const pruned = await store.pruneExpired();
    assert.equal(pruned, 1);

    recent = await store.getRecentEmails(10);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].from, "fresh@example.com");
  });
});

test("emailFormatter extracts HTML fallback and OTP hint", () => {
  const plain = extractEmailText("", "<div>Halo,<br>Kode OTP Anda: <b>918273</b></div>");
  assert.match(plain, /Kode OTP Anda:\s*918273/);
  assert.equal(extractOtpHint("Verifikasi akun", plain), "918273");

  const formatted = formatEmailForWhatsApp({
    from: "noreply@service.com",
    to: "tes@ubung.my.id",
    subject: "Verifikasi",
    text: plain,
    date: "2026-12-21T00:00:00Z",
  });
  assert.match(formatted, /Kode\/OTP: \*918273\*/);
  assert.match(formatted, /tes@ubung\.my\.id/);
});

test("WhatsAppManager cycles active -> clean rest -> reconnect and queues emails during rest", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "emails.json");
    const store = new EmailStore({ filePath });

    const sockets = [];
    const cfg = {
      ...loadConfig({
        WEBHOOK_SECRET: "secret",
        WA_TARGET_JID: "628111111111@s.whatsapp.net",
      }),
      waActiveMs: 60,
      waRestMs: 80,
      waSendMinDelayMs: 0,
      waSendMaxDelayMs: 0,
    };

    const wa = new WhatsAppManager({
      config: cfg,
      emailStore: store,
      createSocket: async () => {
        const sock = createMockSocket();
        sockets.push(sock);
        return sock;
      },
      sleepFn: async () => {},
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await wa.start();
    assert.equal(sockets.length, 1);
    sockets[0].ev.emit("connection.update", { connection: "open" });
    assert.equal(wa.state, "online");

    // Wait for active window (60ms) to expire into resting
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(wa.state, "resting");
    assert.equal(sockets[0].endCalls, 1);

    // Email arrives while resting: saved in JSON as pending, not sent yet
    const queued = await store.addEmail({
      from: "sender@gmail.com",
      to: "abc@ubung.my.id",
      subject: "OTP saat istirahat",
      text: "Kode Anda 654321",
    });
    wa.requestDrain();
    assert.equal(sockets[0].sentMessages.length, 0);

    // Wait for rest window (80ms) to finish and reconnect
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(sockets.length, 2);
    sockets[1].ev.emit("connection.update", { connection: "open" });

    // Allow drain loop to complete
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sockets[1].sentMessages.length, 1);
    assert.equal(sockets[1].sentMessages[0].jid, "628111111111@s.whatsapp.net");
    assert.match(sockets[1].sentMessages[0].content.text, /654321/);
    assert.equal(sockets[1].presenceUpdates[0].type, "composing");

    const pending = await store.getPendingDeliveries();
    assert.equal(pending.length, 0);
    const recent = await store.getRecentEmails(5);
    assert.equal(recent[0].id, queued.id);
    assert.equal(recent[0].waStatus, "sent");

    await wa.stop();
  });
});

test("WhatsAppManager enforces whitelist and never persists WA chats to JSON", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "emails.json");
    const store = new EmailStore({ filePath });
    const sock = createMockSocket();

    const cfg = {
      ...loadConfig({
        WEBHOOK_SECRET: "secret",
        WA_TARGET_JID: "628111111111@s.whatsapp.net",
      }),
      waActiveMs: 60_000,
      waRestMs: 60_000,
      waSendMinDelayMs: 0,
      waSendMaxDelayMs: 0,
    };

    const wa = new WhatsAppManager({
      config: cfg,
      emailStore: store,
      createSocket: async () => sock,
      sleepFn: async () => {},
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await wa.start();
    sock.ev.emit("connection.update", { connection: "open" });

    // Stranger sends a command -> silently ignored
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "628999999999@s.whatsapp.net", fromMe: false },
          message: { conversation: "!status" },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sock.sentMessages.length, 0);

    // Whitelisted JID sends !status -> receives reply, JSON stays empty
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "628111111111@s.whatsapp.net", fromMe: false },
          message: { conversation: "!status" },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sock.sentMessages.length, 1);
    assert.match(sock.sentMessages[0].content.text, /Status Email Bot/);

    const recent = await store.getRecentEmails(10);
    assert.equal(recent.length, 0);

    await wa.stop();
  });
});

test("Webhook endpoint validates X-Webhook-Secret and queues email", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "emails.json");
    const store = new EmailStore({ filePath });
    const cfg = loadConfig({
      WEBHOOK_SECRET: "super-secret-token",
      WA_TARGET_JID: "628111111111@s.whatsapp.net",
    });

    let drainCalls = 0;
    const fakeWa = {
      requestDrain() {
        drainCalls += 1;
      },
      getStatus() {
        return { state: "resting", nextTransitionInMs: 120000 };
      },
    };

    const app = createApp({
      config: cfg,
      emailStore: store,
      waManager: fakeWa,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();

    try {
      const badRes = await fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Secret": "wrong",
        },
        body: JSON.stringify({ to: "a@ubung.my.id" }),
      });
      assert.equal(badRes.status, 401);

      const goodRes = await fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Secret": "super-secret-token",
        },
        body: JSON.stringify({
          from: "noreply@app.com",
          to: "otp@ubung.my.id",
          subject: "Kode OTP",
          text: "Kode Anda 778899",
        }),
      });
      assert.equal(goodRes.status, 200);
      assert.equal(drainCalls, 1);

      const emails = await store.getRecentEmails(5);
      assert.equal(emails.length, 1);
      assert.equal(emails[0].waStatus, "pending");
      assert.equal(emails[0].to, "otp@ubung.my.id");
    } finally {
      server.close();
    }
  });
});

test("WhatsAppManager waTestLog prints incoming private & group JIDs without replying to strangers or saving chats", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "emails.json");
    const store = new EmailStore({ filePath });
    const sock = createMockSocket();
    sock.user = { id: "628000000000:1@s.whatsapp.net" };
    sock.groupFetchAllParticipating = async () => ({
      "120363012345678901@g.us": { subject: "Grup OTP Ubung" },
    });

    const logs = [];
    const cfg = {
      ...loadConfig(
        {
          WEBHOOK_SECRET: "secret",
          WA_TARGET_JID: "628111111111@s.whatsapp.net",
        },
        ["--test"]
      ),
      waActiveMs: 60_000,
      waRestMs: 60_000,
      waSendMinDelayMs: 0,
      waSendMaxDelayMs: 0,
    };

    const wa = new WhatsAppManager({
      config: cfg,
      emailStore: store,
      createSocket: async () => sock,
      sleepFn: async () => {},
      logger: {
        log: (...args) => logs.push(args.join(" ")),
        warn: (...args) => logs.push(args.join(" ")),
        error: (...args) => logs.push(args.join(" ")),
      },
    });

    await wa.start();
    sock.ev.emit("connection.update", { connection: "open" });
    await new Promise((r) => setTimeout(r, 20));

    // Private message from non-whitelisted sender
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "628999999999@s.whatsapp.net", fromMe: false },
          pushName: "Budi",
          message: { conversation: "tes jid pribadi" },
        },
      ],
    });

    // Group message from non-whitelisted group
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            remoteJid: "120363012345678901@g.us",
            participant: "628888888888@s.whatsapp.net",
            fromMe: false,
          },
          pushName: "Ani",
          message: { conversation: "halo grup" },
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 20));

    // Never replies to non-whitelisted messages and never writes WA chat to JSON
    assert.equal(sock.sentMessages.length, 0);
    assert.equal((await store.getRecentEmails(10)).length, 0);

    const joinedLogs = logs.join("\n");
    assert.match(joinedLogs, /120363012345678901@g\.us => Grup OTP Ubung/);
    assert.match(joinedLogs, /tipe=PRIBADI \| jid=628999999999@s\.whatsapp\.net/);
    assert.match(
      joinedLogs,
      /tipe=GRUP \| jid_grup=120363012345678901@g\.us \| pengirim=628888888888@s\.whatsapp\.net/
    );

    await wa.stop();
  });
});

test("View-once link triggers for >30 chars or HTML and burns after first view", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "emails.json");
    const store = new EmailStore({ filePath, maxInlineChars: 30 });

    // 1. Short plain text (<= 30 chars, no HTML) -> inline in WA, no viewCode
    const shortEmail = await store.addEmail({
      from: "a@example.com",
      to: "otp@ubung.my.id",
      subject: "Short",
      text: "Kode OTP 123456",
    });
    assert.equal(shortEmail.viewCode, null);
    const shortWa = formatEmailForWhatsApp(shortEmail, {
      viewBaseUrl: "https://lacuk.ubung.my.id",
    });
    assert.match(shortWa, /Kode OTP 123456/);
    assert.doesNotMatch(shortWa, /lacuk\.ubung\.my\.id/);

    // 2. Long plain text (> 30 chars) -> generates viewCode and link
    const longEmail = await store.addEmail({
      from: "b@example.com",
      to: "long@ubung.my.id",
      subject: "Panjang",
      text: "Ini adalah pesan yang panjangnya melebihi 30 karakter.",
    });
    assert.ok(longEmail.viewCode);
    const longWa = formatEmailForWhatsApp(longEmail, {
      viewBaseUrl: "https://lacuk.ubung.my.id",
    });
    assert.match(longWa, new RegExp(`https://lacuk\\.ubung\\.my\\.id/${longEmail.viewCode}`));
    assert.doesNotMatch(longWa, /Ini adalah pesan yang panjangnya/);

    // 3. HTML content (even short) -> generates viewCode and stores HTML
    const htmlEmail = await store.addEmail({
      from: "c@example.com",
      to: "html@ubung.my.id",
      subject: "HTML Email",
      text: "OTP 999888",
      html: "<p>Halo <b>999888</b></p><script>alert(1)</script>",
    });
    assert.ok(htmlEmail.viewCode);
    assert.equal(htmlEmail.hasHtml, true);

    // Start view server on ephemeral port for testing
    const viewApp = createViewApp({ emailStore: store });
    const viewServer = viewApp.listen(0, "127.0.0.1");
    await new Promise((resolve) => viewServer.once("listening", resolve));
    const { port } = viewServer.address();

    try {
      // Link preview bot (WhatsApp) must NOT consume the one-time message
      const previewRes = await fetch(`http://127.0.0.1:${port}/${htmlEmail.viewCode}`, {
        headers: { "User-Agent": "WhatsApp/2.24.0 A" },
      });
      assert.equal(previewRes.status, 200);
      const previewBody = await previewRes.text();
      assert.doesNotMatch(previewBody, /999888/);

      // Prefetch request must NOT consume
      const prefetchRes = await fetch(`http://127.0.0.1:${port}/${htmlEmail.viewCode}`, {
        headers: { "Sec-Purpose": "prefetch" },
      });
      assert.equal(prefetchRes.status, 200);

      // First real open succeeds, renders sandboxed iframe, and burns content
      const firstOpen = await fetch(`http://127.0.0.1:${port}/${htmlEmail.viewCode}`);
      assert.equal(firstOpen.status, 200);
      const firstHtml = await firstOpen.text();
      assert.match(firstHtml, /<iframe sandbox=""/);
      assert.match(firstHtml, /999888/);

      // Second open returns 410 Gone
      const secondOpen = await fetch(`http://127.0.0.1:${port}/${htmlEmail.viewCode}`);
      assert.equal(secondOpen.status, 410);

      // Long plain text email also opens once then burns
      const longOpen = await fetch(`http://127.0.0.1:${port}/${longEmail.viewCode}`);
      assert.equal(longOpen.status, 200);
      assert.match(await longOpen.text(), /melebihi 30 karakter/);

      const longSecond = await fetch(`http://127.0.0.1:${port}/${longEmail.viewCode}`);
      assert.equal(longSecond.status, 410);

      // Invalid/missing code returns 404
      const missingRes = await fetch(`http://127.0.0.1:${port}/doesnotexist123`);
      assert.equal(missingRes.status, 404);
    } finally {
      viewServer.close();
    }
  });
});
