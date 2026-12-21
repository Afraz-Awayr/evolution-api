const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

/** @type {DatabaseSync | null} */
let db = null;
let logFn = () => {};

/**
 * Local YYYY-MM-DD date string aligned with local calendar days.
 * @param {Date} [dateObj]
 * @returns {string}
 */
function getTodayDateString(dateObj = new Date()) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Serialize objects as JSON or preserve strings/null cleanly for TEXT columns.
 * @param {any} value
 * @returns {string | null}
 */
function serializePayload(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * @param {{ dbPath: string, trackedEnvKeys: readonly string[], onLog?: (msg: string) => void }} options
 */
function initSqliteDatabase({ dbPath, trackedEnvKeys = [], onLog }) {
  if (typeof onLog === 'function') {
    logFn = onLog;
  }

  const dbDir = path.dirname(dbPath);
  fs.mkdirSync(dbDir, { recursive: true });

  db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS notification_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      notifications_id TEXT,
      notifications_persons_id TEXT,
      sender_phone_number TEXT NOT NULL,
      recipient_phone_number TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      daily_quota INTEGER NOT NULL,
      quota_left_snapshot INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_logs_date_status
      ON notification_logs (date, status);

    CREATE INDEX IF NOT EXISTS idx_notification_logs_date_sender_status
      ON notification_logs (date, sender_phone_number, status);

    CREATE TABLE IF NOT EXISTS env_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      datetime TEXT NOT NULL,
      key TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_id TEXT,
      status TEXT NOT NULL,
      start_time TEXT,
      end_time TEXT,
      request_payload TEXT,
      response_payload TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_logs_date_event
      ON audit_logs (date, event_type, event_id);
  `);

  const envCols = db.prepare('PRAGMA table_info(env_logs)').all();
  const hasDateCol = envCols.some((c) => c.name === 'date');
  const hasDatetimeCol = envCols.some((c) => c.name === 'datetime');
  if (hasDateCol && !hasDatetimeCol) {
    db.exec('ALTER TABLE env_logs RENAME COLUMN date TO datetime;');
  }

  recordStartupEnvLogs(trackedEnvKeys);
  logFn(`SQLite database ready at ${dbPath}`);
  return db;
}

/**
 * Inserts a fresh log entry for every tracked .env key on every server startup.
 * @param {readonly string[]} trackedEnvKeys
 */
function recordStartupEnvLogs(trackedEnvKeys) {
  if (!db) return;
  const nowIso = new Date().toISOString();
  const today = getTodayDateString();

  const latestByKeyStmt = db.prepare(`
    SELECT new_value
    FROM env_logs
    WHERE key = ?
    ORDER BY id DESC
    LIMIT 1
  `);

  const insertLogStmt = db.prepare(`
    INSERT INTO env_logs (datetime, key, old_value, new_value, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    for (const key of trackedEnvKeys) {
      const currentVal = process.env[key] !== undefined ? String(process.env[key]) : '';
      const prevRow = latestByKeyStmt.get(key);
      const oldVal = prevRow ? String(prevRow.new_value ?? '') : null;

      insertLogStmt.run(nowIso, key, oldVal, currentVal, nowIso, nowIso);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    logFn(`Failed to record startup env logs: ${err.message}`);
  }
}

/**
 * Derive today's sent count from notification_logs (scoped to senderPhone when known)
 * and compare with live .env quota.
 * @param {number} dailyQuotaLimit
 * @param {string} [dateKey]
 * @param {string | null} [senderPhone]
 */
function getQuotaStatus(dailyQuotaLimit, dateKey = getTodayDateString(), senderPhone = null) {
  const dailyQuota = Number.isFinite(dailyQuotaLimit) ? Math.max(0, Math.floor(dailyQuotaLimit)) : 0;
  const normalizedPhone =
    typeof senderPhone === 'string' && senderPhone.trim() && senderPhone.trim() !== 'unknown'
      ? senderPhone.trim()
      : null;
  let sentCount = 0;

  if (db && normalizedPhone) {
    const row = db
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM notification_logs
        WHERE date = ? AND sender_phone_number = ? AND status = 'sent'
      `,
      )
      .get(dateKey, normalizedPhone);
    sentCount = row ? Number(row.count || 0) : 0;
  }

  return {
    date: dateKey,
    phoneNumber: normalizedPhone,
    dailyQuota,
    sentCount,
    remaining: Math.max(0, dailyQuota - sentCount),
  };
}

/**
 * @param {{
 *   notifications_id?: any,
 *   notifications_persons_id?: any,
 *   sender_phone_number?: string,
 *   recipient_phone_number: string,
 *   status: 'sent' | 'failed',
 *   error?: string | null,
 *   dailyQuota: number,
 *   quotaLeft: number
 * }} entry
 */
function saveNotificationLog({
  notifications_id = null,
  notifications_persons_id = null,
  sender_phone_number = 'unknown',
  recipient_phone_number,
  status,
  error = null,
  dailyQuota,
  quotaLeft,
}) {
  if (!db) return;
  const now = new Date();
  const date = getTodayDateString(now);
  const nowIso = now.toISOString();

  try {
    db.prepare(
      `
      INSERT INTO notification_logs (
        date,
        notifications_id,
        notifications_persons_id,
        sender_phone_number,
        recipient_phone_number,
        status,
        error,
        daily_quota,
        quota_left_snapshot,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      date,
      notifications_id !== null && notifications_id !== undefined ? String(notifications_id) : null,
      notifications_persons_id !== null && notifications_persons_id !== undefined
        ? String(notifications_persons_id)
        : null,
      String(sender_phone_number || 'unknown'),
      String(recipient_phone_number),
      String(status),
      error ? String(error) : null,
      Number(dailyQuota),
      Number(quotaLeft),
      nowIso,
    );
    return true;
  } catch (err) {
    logFn(`Failed to save notification log to SQLite: ${err.message}`);
    return false;
  }
}

/**
 * Write an audit record for server events, number verification, or notification sends.
 * @param {{
 *   event_type: string,
 *   event_id?: any,
 *   status: string,
 *   start_time?: string | null,
 *   end_time?: string | null,
 *   request_payload?: any,
 *   response_payload?: any
 * }} entry
 */
function saveAuditLog({
  event_type,
  event_id = null,
  status,
  start_time = null,
  end_time = null,
  request_payload = null,
  response_payload = null,
}) {
  if (!db) return;
  const now = new Date();
  const date = getTodayDateString(now);
  const nowIso = now.toISOString();

  try {
    db.prepare(
      `
      INSERT INTO audit_logs (
        date,
        event_type,
        event_id,
        status,
        start_time,
        end_time,
        request_payload,
        response_payload,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      date,
      String(event_type),
      event_id !== null && event_id !== undefined ? String(event_id) : null,
      String(status),
      start_time ? String(start_time) : null,
      end_time ? String(end_time) : null,
      serializePayload(request_payload),
      serializePayload(response_payload),
      nowIso,
    );
  } catch (err) {
    logFn(`Failed to save audit log to SQLite: ${err.message}`);
  }
}

/**
 * Fetch prior failed audit entries for a given event_id.
 * @param {any} eventId
 * @param {number} [limit]
 */
function getPreviousFailedAudits(eventId, limit = 10) {
  if (!db || eventId === null || eventId === undefined) return [];
  try {
    return db
      .prepare(
        `
        SELECT
          id,
          date,
          event_type,
          status,
          start_time,
          end_time,
          json_extract(response_payload, '$.error') AS error,
          created_at
        FROM audit_logs
        WHERE event_id = ?
          AND event_type = 'notification_send'
          AND status = 'failed'
        ORDER BY id DESC
        LIMIT ?
      `,
      )
      .all(String(eventId), limit);
  } catch (err) {
    logFn(`Failed to query previous failed audit logs: ${err.message}`);
    return [];
  }
}

/**
 * @param {string} [dateKey]
 */
function getEnvChangeReportByDate(dateKey = getTodayDateString()) {
  if (!db) return [];
  return db
    .prepare(
      `
      SELECT
        key,
        SUM(CASE WHEN old_value IS NOT NULL AND old_value != new_value THEN 1 ELSE 0 END) AS change_count,
        COUNT(*) AS startup_entries,
        MIN(created_at) AS first_seen_at,
        MAX(updated_at) AS last_seen_at
      FROM env_logs
      WHERE date(datetime, 'localtime') = ? OR substr(datetime, 1, 10) = ?
      GROUP BY key
      ORDER BY key ASC
    `,
    )
    .all(dateKey, dateKey);
}

function closeSqliteDatabase() {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Ignore close errors during shutdown
  }
  db = null;  
}

module.exports = {
  getTodayDateString,
  initSqliteDatabase,
  getQuotaStatus,
  saveNotificationLog,
  saveAuditLog,
  getPreviousFailedAudits,
  getEnvChangeReportByDate,
  closeSqliteDatabase,
};
