const HTML_ENTITIES = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

/**
 * Strip HTML tags into readable plain text when an email has no text part.
 * @param {string} html
 * @returns {string}
 */
export function stripHtml(html) {
  if (!html) return "";
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] || m)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Extract clean plain text from an email payload.
 * @param {string} [text]
 * @param {string} [html]
 * @param {number} [maxLength]
 * @returns {string}
 */
export function containsHtml(text, html) {
  if (html && String(html).trim().length > 0) return true;
  if (!text) return false;
  return /<\/?[a-z][\s\S]*?>/i.test(String(text));
}

export function extractEmailText(text, html, maxLength = 4000) {
  const raw = String(text || "").trim() || stripHtml(html);
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 3)}...`;
}

/**
 * Detect a likely OTP / verification code only when near explicit OTP keywords.
 * @param {string} subject
 * @param {string} body
 * @returns {string | null}
 */
export function extractOtpHint(subject, body) {
  const combined = `${subject || ""}\n${body || ""}`;
  const keywordNearby =
    /(?:otp|kode(?:\s+verifikasi|\s+akses|\s+keamanan)?|verification\s+code|security\s+code|passcode|pin)\b[^\d]{0,30}\b(\d{4,8})\b/i;
  const match = combined.match(keywordNearby);
  if (match) return match[1];

  const reversed = /\b(\d{4,8})\b[^\w\n]{0,20}(?:is\s+your|adalah\s+kode|verification\s+code|kode\s+verifikasi)/i;
  const matchReversed = combined.match(reversed);
  return matchReversed ? matchReversed[1] : null;
}

/**
 * Format an email log record into a concise WhatsApp notification message.
 * Uses a view-once link when the message contains HTML or exceeds maxInlineChars.
 * @param {object} email
 * @param {object} [options]
 * @param {string} [options.viewBaseUrl]
 * @param {number} [options.maxBodyLength]
 * @returns {string}
 */
export function formatEmailForWhatsApp(
  email,
  { viewBaseUrl = "https://lacuk.ubung.my.id", maxBodyLength = 1200 } = {}
) {
  const body = email.text || "(Tidak ada isi teks)";
  const trimmedBody =
    body.length > maxBodyLength ? `${body.slice(0, maxBodyLength - 3)}...` : body;

  const otp = extractOtpHint(email.subject, body);
  const lines = [
    "*Email Masuk (ubung.my.id)*",
    `Kepada: ${email.to || "-"}`,
    `Dari: ${email.from || "-"}`,
    `Subjek: ${email.subject || "(Tanpa subjek)"}`,
  ];

  if (email.date || email.receivedAt) {
    lines.push(`Waktu: ${email.date || email.receivedAt}`);
  }
  if (otp) {
    lines.push(`Kode/OTP: *${otp}*`);
  }

  if (email.viewCode) {
    const base = String(viewBaseUrl || "https://lacuk.ubung.my.id").replace(/\/+$/, "");
    lines.push(
      "",
      "Pesan panjang / berisi HTML (sekali lihat):",
      `${base}/${email.viewCode}`
    );
  } else {
    lines.push("", trimmedBody);
  }

  return lines.join("\n");
}
