import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

/**
 * Normalize a phone number or WhatsApp JID into a standard JID string.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeJid(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (value.includes("@")) return value;

  const digits = value.replace(/\D/g, "");
  if (!digits) return "";
  return `${digits}@s.whatsapp.net`;
}

function parsePositiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBoolean(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

/**
 * Load application configuration from environment variables and CLI flags.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string[]} [argv]
 */
export function loadConfig(env = process.env, argv = process.argv.slice(2)) {
  const port = parsePositiveNumber(env.PORT, 3030);
  const host = (env.HOST || "127.0.0.1").trim();
  const webhookSecret = env.WEBHOOK_SECRET || "";
  const waTestLog =
    argv.includes("--test") ||
    argv.includes("--test-jid") ||
    parseBoolean(env.WA_TEST_LOG, false);

  const waTargetJid = normalizeJid(env.WA_TARGET_JID);
  const extraAllowed = String(env.WA_ALLOWED_JIDS || "")
    .split(",")
    .map(normalizeJid)
    .filter(Boolean);

  const waAllowedJids = new Set([
    ...(waTargetJid ? [waTargetJid] : []),
    ...extraAllowed,
  ]);

  const waActiveMinutes = parsePositiveNumber(env.WA_ACTIVE_MINUTES, 10);
  const waRestMinutes = parsePositiveNumber(env.WA_REST_MINUTES, 3);
  const emailRetentionDays = parsePositiveNumber(env.EMAIL_RETENTION_DAYS, 3);

  const waSendMinDelayMs = parseNonNegativeNumber(env.WA_SEND_MIN_DELAY_MS, 4000);
  const waSendMaxDelayMs = Math.max(
    waSendMinDelayMs,
    parseNonNegativeNumber(env.WA_SEND_MAX_DELAY_MS, 8000)
  );

  const viewPort = parsePositiveNumber(env.VIEW_PORT, 99);
  const viewHost = (env.VIEW_HOST || "127.0.0.1").trim();
  const viewBaseUrl = String(env.VIEW_BASE_URL || "https://lacuk.ubung.my.id")
    .trim()
    .replace(/\/+$/, "");
  const viewMaxInlineChars = parseNonNegativeNumber(env.VIEW_MAX_INLINE_CHARS, 30);

  return {
    port,
    host,
    webhookSecret,
    waTargetJid,
    waAllowedJids,
    waTestLog,
    waActiveMs: Math.round(waActiveMinutes * 60 * 1000),
    waRestMs: Math.round(waRestMinutes * 60 * 1000),
    waSendMinDelayMs,
    waSendMaxDelayMs,
    emailRetentionDays,
    emailRetentionMs: Math.round(emailRetentionDays * 24 * 60 * 60 * 1000),
    viewPort,
    viewHost,
    viewBaseUrl,
    viewMaxInlineChars,
    emailStorePath: env.EMAIL_STORE_PATH
      ? path.resolve(env.EMAIL_STORE_PATH)
      : path.join(APP_ROOT, "data", "emails.json"),
    waAuthDir: env.WA_AUTH_DIR
      ? path.resolve(env.WA_AUTH_DIR)
      : path.join(APP_ROOT, "auth_info_baileys"),
  };
}
