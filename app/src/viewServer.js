import express from "express";

const PREVIEW_BOT_PATTERN =
  /WhatsApp|facebookexternalhit|Facebot|TelegramBot|Twitterbot|Slackbot|Discordbot|Googlebot|bingbot/i;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setNoCacheHeaders(res) {
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    Pragma: "no-cache",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
}

function renderStatusPage({ title, heading, message }) {
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; display: flex; min-height: 100vh; align-items: center; justify-content: center; box-sizing: border-box; }
    .card { max-width: 520px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
    h1 { margin: 0 0 12px; font-size: 20px; color: #f8fafc; }
    p { margin: 0; line-height: 1.6; color: #cbd5e1; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function renderEmailPage(email) {
  const hasHtml = Boolean(email.html);
  const bodySection = hasHtml
    ? `<div class="frame-wrap">
         <iframe sandbox="" referrerpolicy="no-referrer" srcdoc="${escapeHtml(email.html)}"></iframe>
       </div>
       <details class="plain-toggle">
         <summary>Lihat versi teks biasa</summary>
         <pre>${escapeHtml(email.text || "(Kosong)")}</pre>
       </details>`
    : `<pre class="plain-body">${escapeHtml(email.text || "(Kosong)")}</pre>`;

  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>${escapeHtml(email.subject || "Email Sekali Lihat")}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 16px; }
    .container { max-width: 820px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; overflow: hidden; }
    .banner { background: #78350f; color: #fef3c7; padding: 10px 16px; font-size: 13px; border-bottom: 1px solid #92400e; }
    .meta { padding: 16px; border-bottom: 1px solid #334155; display: grid; gap: 6px; font-size: 14px; }
    .meta div { word-break: break-word; }
    .label { color: #94a3b8; display: inline-block; min-width: 70px; }
    .content { padding: 16px; }
    .frame-wrap { background: #ffffff; border-radius: 8px; overflow: hidden; border: 1px solid #475569; }
    iframe { width: 100%; min-height: 460px; border: 0; display: block; background: #ffffff; }
    .plain-body, .plain-toggle pre { margin: 0; padding: 14px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; line-height: 1.55; color: #f1f5f9; }
    .plain-toggle { margin-top: 12px; }
    .plain-toggle summary { cursor: pointer; color: #93c5fd; font-size: 13px; margin-bottom: 8px; }
  </style>
</head>
<body>
  <main class="container">
    <div class="banner">
      Pesan sekali lihat: konten ini telah dihapus dari tautan setelah dibuka. Jangan refresh sebelum selesai membaca.
    </div>
    <section class="meta">
      <div><span class="label">Subjek:</span> <strong>${escapeHtml(email.subject || "(Tanpa subjek)")}</strong></div>
      <div><span class="label">Dari:</span> ${escapeHtml(email.from || "-")}</div>
      <div><span class="label">Kepada:</span> ${escapeHtml(email.to || "-")}</div>
      <div><span class="label">Waktu:</span> ${escapeHtml(email.date || email.receivedAt || "-")}</div>
    </section>
    <section class="content">
      ${bodySection}
    </section>
  </main>
</body>
</html>`;
}

function isPrefetchOrPreview(req) {
  if (req.method === "HEAD") return true;
  const ua = req.get("user-agent") || "";
  if (PREVIEW_BOT_PATTERN.test(ua)) return true;
  const secPurpose = (req.get("sec-purpose") || "").toLowerCase();
  const purpose = (req.get("purpose") || "").toLowerCase();
  const xMoz = (req.get("x-moz") || "").toLowerCase();
  return secPurpose.includes("prefetch") || purpose === "prefetch" || xMoz === "prefetch";
}

/**
 * Create the Express web server for view-once messages (default localhost:99).
 * @param {object} deps
 * @param {import("./emailStore.js").EmailStore} deps.emailStore
 */
export function createViewApp({ emailStore }) {
  const app = express();

  app.get("/", (_req, res) => {
    setNoCacheHeaders(res);
    res.status(200).send(
      renderStatusPage({
        title: "Pesan Sekali Lihat",
        heading: "Layanan Pesan Sekali Lihat",
        message: "Gunakan tautan unik yang dikirim melalui WhatsApp untuk membuka pesan.",
      })
    );
  });

  app.get("/favicon.ico", (_req, res) => res.sendStatus(204));
  app.get("/robots.txt", (_req, res) => {
    res.type("text/plain").send("User-agent: *\nDisallow: /\n");
  });

  app.get("/:code", async (req, res) => {
    setNoCacheHeaders(res);
    const { code } = req.params;
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(code)) {
      return res.status(404).send(
        renderStatusPage({
          title: "Tidak Ditemukan",
          heading: "Tautan Tidak Valid",
          message: "Kode pesan tidak valid.",
        })
      );
    }

    if (isPrefetchOrPreview(req)) {
      return res.status(200).send(
        renderStatusPage({
          title: "Email Sekali Lihat",
          heading: "Pesan Email Sekali Lihat",
          message: "Buka tautan ini di browser untuk membaca isi pesan.",
        })
      );
    }

    try {
      const result = await emailStore.consumeViewOnce(code);
      if (result.status === "not_found") {
        return res.status(404).send(
          renderStatusPage({
            title: "Pesan Tidak Ditemukan",
            heading: "Pesan Tidak Ditemukan",
            message: "Tautan salah atau log email sudah kedaluwarsa (> 3 hari).",
          })
        );
      }

      if (result.status === "consumed") {
        return res.status(410).send(
          renderStatusPage({
            title: "Pesan Sudah Dibuka",
            heading: "Pesan Sudah Tidak Tersedia",
            message: "Pesan ini bersifat sekali lihat dan sebelumnya sudah pernah dibuka.",
          })
        );
      }

      return res.status(200).send(renderEmailPage(result.email));
    } catch (err) {
      console.error("[View] Gagal membuka pesan sekali lihat:", err);
      return res.status(500).send(
        renderStatusPage({
          title: "Kesalahan Server",
          heading: "Terjadi Kesalahan",
          message: "Gagal memuat pesan. Silakan coba lagi.",
        })
      );
    }
  });

  return app;
}
