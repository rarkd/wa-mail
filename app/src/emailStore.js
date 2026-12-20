import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { containsHtml, extractEmailText } from "./emailFormatter.js";

const MAX_STORED_HTML_CHARS = 500_000;

function generateUniqueViewCode(existingEntries) {
  const used = new Set(existingEntries.map((item) => item?.viewCode).filter(Boolean));
  for (let i = 0; i < 10; i += 1) {
    const candidate = crypto.randomBytes(9).toString("base64url");
    if (!used.has(candidate)) return candidate;
  }
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * JSON store exclusively for incoming email logs (with automatic 3-day retention).
 * WhatsApp chat messages are never stored here.
 */
export class EmailStore {
  /**
   * @param {object} options
   * @param {string} options.filePath
   * @param {number} [options.retentionMs]
   * @param {number} [options.maxInlineChars]
   * @param {() => number} [options.nowFn]
   */
  constructor({
    filePath,
    retentionMs = 3 * 24 * 60 * 60 * 1000,
    maxInlineChars = 30,
    nowFn = Date.now,
  }) {
    this.filePath = filePath;
    this.retentionMs = retentionMs;
    this.maxInlineChars = maxInlineChars;
    this.nowFn = nowFn;
    this._queue = Promise.resolve();
  }

  _enqueue(task) {
    const run = this._queue.then(task, task);
    this._queue = run.catch(() => {});
    return run;
  }

  async _readRaw() {
    try {
      const content = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed?.emails)) {
        return parsed.emails;
      }
      return [];
    } catch (err) {
      if (err?.code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }

  _filterExpired(emails, now) {
    const cutoff = now - this.retentionMs;
    return emails.filter(
      (entry) =>
        entry &&
        typeof entry.receivedAtMs === "number" &&
        Number.isFinite(entry.receivedAtMs) &&
        entry.receivedAtMs >= cutoff
    );
  }

  async _writeAtomic(emails) {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify({ version: 1, emails }, null, 2);
    await fs.writeFile(tmpPath, payload, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  /**
   * Remove email logs older than retentionMs. Returns count of removed items.
   * @returns {Promise<number>}
   */
  pruneExpired() {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const existing = await this._readRaw();
      const kept = this._filterExpired(existing, now);
      const removed = existing.length - kept.length;
      if (removed > 0) {
        await this._writeAtomic(kept);
      }
      return removed;
    });
  }

  /**
   * Persist an incoming email log entry and mark its initial WA delivery status.
   * @param {object} payload
   * @param {boolean} [shouldDeliverToWa]
   * @returns {Promise<object>}
   */
  addEmail(payload, shouldDeliverToWa = true) {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const existing = this._filterExpired(await this._readRaw(), now);

      const plainText = extractEmailText(payload.text, payload.html);
      const hasHtml = containsHtml(payload.text, payload.html);
      const needsViewOnce = hasHtml || plainText.length > this.maxInlineChars;

      let storedHtml = null;
      if (needsViewOnce && hasHtml) {
        const rawHtml =
          payload.html && String(payload.html).trim()
            ? String(payload.html)
            : String(payload.text || "");
        storedHtml =
          rawHtml.length > MAX_STORED_HTML_CHARS
            ? rawHtml.slice(0, MAX_STORED_HTML_CHARS)
            : rawHtml;
      }

      const entry = {
        id: crypto.randomUUID(),
        receivedAt: new Date(now).toISOString(),
        receivedAtMs: now,
        from: String(payload.from || ""),
        to: String(payload.to || ""),
        subject: String(payload.subject || ""),
        text: plainText,
        html: storedHtml,
        hasHtml,
        viewCode: needsViewOnce ? generateUniqueViewCode(existing) : null,
        viewConsumedAt: null,
        date: payload.date ? String(payload.date) : null,
        waStatus: shouldDeliverToWa ? "pending" : "skipped",
        waSentAt: null,
        waAttempts: 0,
        waLastError: null,
      };

      existing.push(entry);
      await this._writeAtomic(existing);
      return entry;
    });
  }

  /**
   * Return non-expired emails with waStatus === "pending", oldest first.
   * @returns {Promise<object[]>}
   */
  getPendingDeliveries() {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const existing = await this._readRaw();
      const kept = this._filterExpired(existing, now);
      if (kept.length !== existing.length) {
        await this._writeAtomic(kept);
      }
      return kept
        .filter((entry) => entry.waStatus === "pending")
        .sort((a, b) => a.receivedAtMs - b.receivedAtMs);
    });
  }

  /**
   * Mark an email delivery as sent.
   * @param {string} id
   * @returns {Promise<void>}
   */
  markDelivered(id) {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const kept = this._filterExpired(await this._readRaw(), now);
      const target = kept.find((entry) => entry.id === id);
      if (!target) return;

      target.waStatus = "sent";
      target.waSentAt = new Date(now).toISOString();
      target.waAttempts += 1;
      target.waLastError = null;
      await this._writeAtomic(kept);
    });
  }

  /**
   * Record a failed delivery attempt. Stops retrying after maxAttempts.
   * @param {string} id
   * @param {string} errorMessage
   * @param {number} [maxAttempts]
   * @returns {Promise<void>}
   */
  markAttemptFailed(id, errorMessage, maxAttempts = 5) {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const kept = this._filterExpired(await this._readRaw(), now);
      const target = kept.find((entry) => entry.id === id);
      if (!target) return;

      target.waAttempts += 1;
      target.waLastError = String(errorMessage || "Unknown error").slice(0, 300);
      if (target.waAttempts >= maxAttempts) {
        target.waStatus = "failed";
      }
      await this._writeAtomic(kept);
    });
  }

  /**
   * Get recent non-expired email logs (newest first).
   * @param {number} [limit]
   * @returns {Promise<object[]>}
   */
  getRecentEmails(limit = 5) {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const existing = await this._readRaw();
      const kept = this._filterExpired(existing, now);
      if (kept.length !== existing.length) {
        await this._writeAtomic(kept);
      }
      return kept
        .slice()
        .sort((a, b) => b.receivedAtMs - a.receivedAtMs)
        .slice(0, limit);
    });
  }

  /**
   * Atomically consume a view-once code. Returns the email snapshot once, then burns its body/HTML.
   * @param {string} code
   * @returns {Promise<{status: "ok" | "consumed" | "not_found", email?: object, consumedAt?: string}>}
   */
  consumeViewOnce(code) {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const existing = await this._readRaw();
      const kept = this._filterExpired(existing, now);
      const target = kept.find((entry) => entry.viewCode === code);

      if (!target) {
        if (kept.length !== existing.length) {
          await this._writeAtomic(kept);
        }
        return { status: "not_found" };
      }

      if (target.viewConsumedAt) {
        if (kept.length !== existing.length) {
          await this._writeAtomic(kept);
        }
        return { status: "consumed", consumedAt: target.viewConsumedAt };
      }

      const snapshot = {
        id: target.id,
        from: target.from,
        to: target.to,
        subject: target.subject,
        text: target.text,
        html: target.html || null,
        hasHtml: Boolean(target.hasHtml),
        date: target.date || target.receivedAt,
        receivedAt: target.receivedAt,
      };

      target.viewConsumedAt = new Date(now).toISOString();
      target.html = null;
      target.text = "[Konten sudah dibuka (sekali lihat)]";
      await this._writeAtomic(kept);

      return { status: "ok", email: snapshot };
    });
  }

  /**
   * Return summary counts for status reporting.
   * @returns {Promise<{total: number, pending: number, sent: number, failed: number}>}
   */
  getStats() {
    return this._enqueue(async () => {
      const now = this.nowFn();
      const existing = await this._readRaw();
      const kept = this._filterExpired(existing, now);
      if (kept.length !== existing.length) {
        await this._writeAtomic(kept);
      }

      let pending = 0;
      let sent = 0;
      let failed = 0;
      for (const item of kept) {
        if (item.waStatus === "pending") pending += 1;
        else if (item.waStatus === "sent") sent += 1;
        else if (item.waStatus === "failed") failed += 1;
      }
      return { total: kept.length, pending, sent, failed };
    });
  }
}
