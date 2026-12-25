const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { timings, evoLogPatterns } = require('./constants');

function getDailyQuotaFromEnv(defaultQuota = 25) {
  const parsed = Number(process.env.DAILY_MESSAGE_QUOTA);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : defaultQuota;
}

function getPositiveNumberFromEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Convert minutes (supports decimals like 0.5 for 30s) to milliseconds.
 * @param {number} minutes
 * @returns {number}
 */
function minutesToMs(minutes) {
  return Math.round(minutes * 60 * 1000);
}

/**
 * Parse "HH:MM" into minutes since midnight.
 * @param {string} hhmm
 * @returns {number | null}
 */
function parseMinutesOfDay(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function isMinuteWithinWindow(minuteOfDay, startMin, endMin) {
  if (startMin <= endMin) {
    return minuteOfDay >= startMin && minuteOfDay <= endMin;
  }
  // Overnight window (e.g. 20:00 to 04:00)
  return minuteOfDay >= startMin || minuteOfDay <= endMin;
}

/**
 * Check if current time (and `now + bufferMs`) falls within configured working hours.
 * @param {string} workingHoursStart
 * @param {string} workingHoursEnd
 * @param {number} [bufferMs]
 */
function isWithinWorkingHours(workingHoursStart, workingHoursEnd, bufferMs = 0) {
  const startMin = parseMinutesOfDay(workingHoursStart);
  const endMin = parseMinutesOfDay(workingHoursEnd);
  if (startMin === null || endMin === null) return true;

  const now = new Date();
  const currentMin = now.getHours() * 60 + now.getMinutes();
  if (!isMinuteWithinWindow(currentMin, startMin, endMin)) {
    return false;
  }

  if (bufferMs > 0) {
    const afterBuffer = new Date(now.getTime() + bufferMs);
    const afterMin = afterBuffer.getHours() * 60 + afterBuffer.getMinutes();
    if (!isMinuteWithinWindow(afterMin, startMin, endMin)) {
      return false;
    }
  }

  return true;
}

function getSendDelayMs(minSendDelayMinutes, maxSendDelayMinutes) {
  const minMinutes = Math.min(minSendDelayMinutes, maxSendDelayMinutes);
  const maxMinutes = Math.max(minSendDelayMinutes, maxSendDelayMinutes);
  const delayMinutes = minMinutes + Math.random() * (maxMinutes - minMinutes);
  return minutesToMs(delayMinutes);
}

/**
 * @param {string} a
 * @param {string} b
 */
function timingSafeEquals(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeInstanceList(raw) {
  return Array.isArray(raw) ? raw : [];
}

function getConnectionState(payload) {
  return payload?.instance?.state || null;
}

function isConnectedState(state) {
  return String(state || '').toLowerCase() === 'open';
}

function isLoggedOutOrDisconnectedState(state) {
  const normalized = String(state || '').toLowerCase();
  return normalized === 'close' || normalized === 'logout';
}

/**
 * Extract sender phone digits from a fetchInstances item (ownerJid).
 * @param {any} item
 * @returns {string | null}
 */
function extractSenderPhone(item) {
  const raw = item?.ownerJid || '';
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const digits = raw.split('@')[0].trim();
  return digits || null;
}

/**
 * Normalize phone input to digits for Evolution API number checks/sends.
 * @param {string | number} rawNumber
 * @returns {string}
 */
function sanitizePhoneNumber(rawNumber) {
  let digits = String(rawNumber || '')
    .replace(/[^\d]/g, '')
    .trim();

  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('03')) {
    digits = `92${digits.slice(1)}`;
  }

  return digits;
}

/**
 * Calculate a typing delay (in ms) for WhatsApp "composing" presence.
 * @param {string} message
 * @returns {number}
 */
function calculateTypingDelay(message) {
  const text = String(message || '').trim();
  let delay = text.length * timings.typingMsPerChar;

  delay = Math.max(timings.minTypingDelayMs, Math.min(timings.maxTypingDelayMs, delay));

  if (delay === timings.minTypingDelayMs) {
    delay = timings.minTypingDelayMs + Math.floor(Math.random() * 600);
  }

  return Math.round(delay);
}

/**
 * Build common headers for all outgoing app API calls.
 * @param {string} appApiKey
 * @param {string | null} senderPhone
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Record<string, string>}
 */
function getAppHeaders(appApiKey, senderPhone, extraHeaders = {}) {
  return {
    ...(appApiKey ? { 'x-api-key': appApiKey } : {}),
    ...(senderPhone ? { 'x-sender-number': senderPhone } : {}),
    ...extraHeaders,
  };
}

/**
 * Filter child stdout lines to keep important logs and terminal QR codes.
 * @param {NodeJS.WriteStream} out
 * @param {string} label
 * @param {string} evoLogMode
 */
function createEvoLogPipe(out, label, evoLogMode) {
  let buffer = '';
  let forwarding = false;
  const handleLine = (line) => {
    if (evoLogMode === 'all') {
      out.write(`[${label}] ${line}\n`);
      return;
    }
    const cleanLine = line.replace(evoLogPatterns.ansiEscape, '');
    if (evoLogPatterns.lineStart.test(cleanLine)) {
      forwarding = evoLogPatterns.important.test(cleanLine);
    }
    if (forwarding || evoLogPatterns.qrLine.test(cleanLine)) {
      out.write(`[${label}] ${line}\n`);
    }
  };
  return (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    lines.forEach(handleLine);
  };
}

/**
 * Applies any pending SQLite Prisma migrations from `prisma/sqlite-migrations`
 * to `dbFilePath` (creating the database file if it does not exist).
 * @param {string} dbFilePath
 * @param {(msg: string) => void} [onLog]
 */
function ensureSqliteDatabaseMigrated(dbFilePath, onLog = () => {}) {
  const migrationsDir = path.resolve(__dirname, '../../prisma/sqlite-migrations');
  if (!fs.existsSync(migrationsDir)) {
    onLog(`SQLite migrations directory not found at ${migrationsDir}; skipping auto-migrate.`);
    return;
  }

  const migrationDirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  if (migrationDirs.length === 0) return;

  const sqliteDb = new DatabaseSync(dbFilePath);
  try {
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        "id" TEXT PRIMARY KEY NOT NULL,
        "checksum" TEXT NOT NULL,
        "finished_at" DATETIME,
        "migration_name" TEXT NOT NULL,
        "logs" TEXT,
        "rolled_back_at" DATETIME,
        "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count" INTEGER NOT NULL DEFAULT 0
      );
    `);

    const existingInstance = sqliteDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Instance'")
      .get();

    const appliedRows = sqliteDb.prepare('SELECT migration_name FROM "_prisma_migrations"').all();
    const appliedNames = new Set(appliedRows.map((row) => row.migration_name));

    for (const dirName of migrationDirs) {
      if (appliedNames.has(dirName)) continue;
      if (existingInstance && appliedNames.size === 0 && dirName.endsWith('_init')) {
        continue;
      }

      const sqlPath = path.join(migrationsDir, dirName, 'migration.sql');
      if (!fs.existsSync(sqlPath)) continue;

      const sql = fs.readFileSync(sqlPath, 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');

      sqliteDb.exec('BEGIN');
      try {
        sqliteDb.exec(sql);
        sqliteDb
          .prepare(
            `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
             VALUES (?, ?, current_timestamp, ?, 1)`,
          )
          .run(crypto.randomUUID(), checksum, dirName);
        sqliteDb.exec('COMMIT');
        onLog(`Applied SQLite migration: ${dirName}`);
      } catch (err) {
        sqliteDb.exec('ROLLBACK');
        throw err;
      }
    }
  } finally {
    sqliteDb.close();
  }
}

/**
 * Resolves relative SQLite `file:` URIs against `baseDir` on disk so packaged
 * executables (`pkg`) do not resolve them inside the read-only snapshot, and
 * ensures the database file and its migrations exist.
 * @param {Record<string, string | undefined>} envObj
 * @param {string} [baseDir]
 * @param {(msg: string) => void} [onLog]
 */
function normalizeSqliteEnvUri(envObj, baseDir = process.cwd(), onLog = () => {}) {
  const provider = String(envObj.DATABASE_PROVIDER || '').toLowerCase();
  if (provider !== 'sqlite') {
    return;
  }

  const defaultEvoDbPath = path.resolve(baseDir, 'data', 'driver.internal.sqlite');
  const uri = envObj.DATABASE_CONNECTION_URI || `file:${defaultEvoDbPath}`;
  if (typeof uri !== 'string' || !uri.startsWith('file:')) {
    return;
  }

  const withoutProtocol = uri.slice('file:'.length);
  const queryIndex = withoutProtocol.indexOf('?');
  const rawPath = queryIndex >= 0 ? withoutProtocol.slice(0, queryIndex) : withoutProtocol;
  const querySuffix = queryIndex >= 0 ? withoutProtocol.slice(queryIndex) : '';

  if (!rawPath || rawPath === ':memory:') {
    return;
  }

  const resolvedPath = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(baseDir, rawPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  ensureSqliteDatabaseMigrated(resolvedPath, onLog);
  envObj.DATABASE_CONNECTION_URI = `file:${resolvedPath.replace(/\\/g, '/')}${querySuffix}`;
}

/**
 * Send a JSON POST request to an app webhook endpoint.
 * @param {string} url
 * @param {any} payload
 * @param {string} appApiKey
 * @param {string | null} senderPhone
 * @param {number} [timeoutMs]
 */
async function postToApp(url, payload, appApiKey, senderPhone, timeoutMs = 10000, extraHeaders = {}) {
  return fetch(url, {
    method: 'POST',
    headers: getAppHeaders(appApiKey, senderPhone, { 'Content-Type': 'application/json', ...extraHeaders }),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * @param {string} instanceName
 * @param {boolean} isRescan
 * @param {(msg: string) => void} [onLog]
 */
function promptQrScanInShell(instanceName, isRescan, onLog = () => {}) {
  if (isRescan) {
    onLog(
      `Instance "${instanceName}" is logged out / not connected. Please scan the QR code printed above in WhatsApp to continue.`,
    );
  } else {
    onLog(`Instance "${instanceName}" created. Please scan the QR code printed above in WhatsApp.`);
  }
}

/**
 * Load `.env` from current working directory or beside the executable.
 * @param {import('dotenv')} dotenv
 */
function loadDotenvFile(dotenv) {
  const cwdEnvPath = path.resolve(process.cwd(), '.env');
  const exeDirEnvPath = path.resolve(path.dirname(process.execPath), '.env');
  if (fs.existsSync(cwdEnvPath)) {
    dotenv.config({ path: cwdEnvPath });
  } else if (fs.existsSync(exeDirEnvPath)) {
    dotenv.config({ path: exeDirEnvPath });
  } else {
    dotenv.config();
  }
}

/**
 * Create a prefixed logger function.
 * @param {string} serverName
 */
function createLogger(serverName) {
  return (message) => {
    console.log(`[${serverName} ${new Date().toISOString()}] ${message}`);
  };
}

/**
 * Safely write an audit entry without allowing DB errors to throw inside catch/exit paths.
 * @param {(entry: Record<string, any>) => void} saveAuditLogFn
 * @param {Record<string, any>} entry
 * @param {(msg: string) => void} [onLog]
 */
function safeSaveAuditLog(saveAuditLogFn, entry, onLog = () => {}) {
  try {
    saveAuditLogFn(entry);
  } catch (err) {
    onLog(`Audit log write error: ${(err && err.message) || err}`);
  }
}

/**
 * Call an Evolution API endpoint.
 */
async function callEvoEndpointRequest(
  evoBaseUrl,
  evoApiKey,
  evolutionName,
  defaultTimeoutMs,
  endpointDef,
  options = {},
) {
  const { params = [], query, body, timeoutMs = defaultTimeoutMs } = options;
  let route = endpointDef.path(...params);

  if (query && Object.keys(query).length > 0) {
    route += `?${new URLSearchParams(query).toString()}`;
  }

  const response = await fetch(`${evoBaseUrl}${route}`, {
    method: endpointDef.method,
    headers: {
      'Content-Type': 'application/json',
      apikey: evoApiKey,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = rawText;
  }

  if (!response.ok) {
    /** @type {Error & { status?: number, details?: any }} */
    const err = new Error(
      `${evolutionName} ${endpointDef.method} ${route} failed (${response.status}): ${JSON.stringify(parsed)}`,
    );
    err.status = response.status;
    err.details = parsed;
    throw err;
  }

  return parsed;
}

/**
 * Collect basic machine/device metadata sent to the app health API.
 * @param {string} instanceId
 */
function getDriverDeviceInfo(instanceId) {
  let ipAddress = null;
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    const match = entries.find((entry) => entry && entry.family === 'IPv4' && !entry.internal);
    if (match?.address) {
      ipAddress = match.address;
      break;
    }
  }

  return {
    instance_id: instanceId,
    device_name: os.hostname() || null,
    device_model: `${os.type()} ${os.release()} (${os.arch()})`,
    ip_address: ipAddress,
  };
}

module.exports = {
  loadDotenvFile,
  createLogger,
  safeSaveAuditLog,
  callEvoEndpointRequest,
  getDailyQuotaFromEnv,
  getPositiveNumberFromEnv,
  getDriverDeviceInfo,
  minutesToMs,
  parseMinutesOfDay,
  isMinuteWithinWindow,
  isWithinWorkingHours,
  getSendDelayMs,
  timingSafeEquals,
  normalizeInstanceList,
  getConnectionState,
  isConnectedState,
  isLoggedOutOrDisconnectedState,
  extractSenderPhone,
  sanitizePhoneNumber,
  calculateTypingDelay,
  getAppHeaders,
  postToApp,
  promptQrScanInShell,
  createEvoLogPipe,
  ensureSqliteDatabaseMigrated,
  normalizeSqliteEnvUri,
};
