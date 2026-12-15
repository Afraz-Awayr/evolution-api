if (process.env.EVO_INTERNAL_MODE === '1') {
  process.env.SERVER_PORT = String(process.env.EVO_PORT || 4545);
  require('../../dist/main.js');
  return;
}

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const dotenv = require('dotenv');
const express = require('express');
const {
  getTodayDateString,
  initSqliteDatabase,
  getQuotaStatus: getDbQuotaStatus,
  saveNotificationLog,
  saveAuditLog,
  getPreviousFailedAudits,
  getEnvChangeReportByDate,
  closeSqliteDatabase,
} = require('./db/sqlite');

// Load .env from current working directory or beside executable
const cwdEnvPath = path.resolve(process.cwd(), '.env');
const exeDirEnvPath = path.resolve(path.dirname(process.execPath), '.env');
if (fs.existsSync(cwdEnvPath)) {
  dotenv.config({ path: cwdEnvPath });
} else if (fs.existsSync(exeDirEnvPath)) {
  dotenv.config({ path: exeDirEnvPath });
} else {
  dotenv.config();
}

function getDailyQuotaFromEnv() {
  const parsed = Number(process.env.DAILY_MESSAGE_QUOTA);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 100;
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

const CONFIG = Object.freeze({
  driverPort: Number(process.env.DRIVER_PORT || 1212),
  driverApiKey: process.env.DRIVER_API_KEY || '',
  evoHost: process.env.EVO_HOST || '127.0.0.1',
  evoPort: Number(process.env.EVO_PORT || 4545),
  evoApiKey: process.env.AUTHENTICATION_API_KEY || process.env.EVO_API_KEY || '',
  defaultInstanceName: process.env.DEFAULT_INSTANCE_NAME || 'edumatic',
  dailyMessageQuota: getDailyQuotaFromEnv(),
  appUrl: process.env.APP_URL || '',
  appHealthUrl: process.env.APP_HEALTH_URL || '',
  appNotificationUrl: process.env.APP_NOTIFICATION_URL || '',
  appApiKey: process.env.APP_API_KEY || '',
  healthIntervalMinute: getPositiveNumberFromEnv('HEALTH_CHECK_INTERVAL_MINUTES', 1),
  workingHoursStart: process.env.WORKING_HOURS_START || '09:00',
  workingHoursEnd: process.env.WORKING_HOURS_END || '18:00',
  minSendDelayMinutes: getPositiveNumberFromEnv('MIN_SEND_DELAY_MINUTES', 1),
  maxSendDelayMinutes: getPositiveNumberFromEnv('MAX_SEND_DELAY_MINUTES', 3),
  pollIntervalMinutes: getPositiveNumberFromEnv('POLL_INTERVAL_MINUTES', 1),
  sqliteDbPath: process.env.SQLITE_DB_PATH || path.resolve(process.cwd(), 'data', 'driver.sqlite'),
});

const TRACKED_ENV_KEYS = Object.freeze([
  'DRIVER_PORT',
  'EVO_HOST',
  'EVO_PORT',
  'DEFAULT_INSTANCE_NAME',
  'DAILY_MESSAGE_QUOTA',
  'APP_URL',
  'APP_HEALTH_URL',
  'APP_NOTIFICATION_URL',
  'HEALTH_CHECK_INTERVAL_MINUTES',
  'WORKING_HOURS_START',
  'WORKING_HOURS_END',
  'MIN_SEND_DELAY_MINUTES',
  'MAX_SEND_DELAY_MINUTES',
  'POLL_INTERVAL_MINUTES',
]);

const AUDIT_EVENT_TYPES = Object.freeze({
  SERVER: 'server',
  NOTIFICATION_SEND: 'notification_send',
});

const AUDIT_STATUS = Object.freeze({
  STARTED: 'started',
  STOPPED: 'stopped',
  CRASHED: 'crashed',
  SENT: 'sent',
  FAILED: 'failed',
});

const EVO_BASE_URL = `http://${CONFIG.evoHost}:${CONFIG.evoPort}`;

const EVO_COMMAND = Object.freeze({
  cmd: process.execPath,
  args: [],
});

const EVO_ENDPOINTS = Object.freeze({
  INSTANCE: Object.freeze({
    FETCH_ALL: {
      method: 'GET',
      path: () => '/instance/fetchInstances',
    },
    CREATE: {
      method: 'POST',
      path: () => '/instance/create',
    },
    CONNECT: {
      method: 'GET',
      path: (instanceName) => `/instance/connect/${encodeURIComponent(instanceName)}`,
    },
    CONNECTION_STATE: {
      method: 'GET',
      path: (instanceName) => `/instance/connectionState/${encodeURIComponent(instanceName)}`,
    },
    LOGOUT: {
      method: 'DELETE',
      path: (instanceName) => `/instance/logout/${encodeURIComponent(instanceName)}`,
    },
    DELETE: {
      method: 'DELETE',
      path: (instanceName) => `/instance/delete/${encodeURIComponent(instanceName)}`,
    },
  }),
  MESSAGE: Object.freeze({
    SEND_TEXT: {
      method: 'POST',
      path: (instanceName) => `/message/sendText/${encodeURIComponent(instanceName)}`,
    },
  }),
  CHAT: Object.freeze({
    CHECK_WHATSAPP_NUMBERS: {
      method: 'POST',
      path: (instanceName) => `/chat/whatsappNumbers/${encodeURIComponent(instanceName)}`,
    },
  }),
});

/** @type {import('node:child_process').ChildProcess | null} */
let evoChild = null;
let shuttingDown = false;
let crashRecorded = false;
const serverStartTime = new Date().toISOString();
/** @type {NodeJS.Timeout | null} */
let healthTimer = null;
/** @type {NodeJS.Timeout | null} */
let loopTimer = null;
let quotaExhaustedStoppedLoop = false;
let currentSenderPhone = 'unknown';
let isInstanceReady = false;
let isRecoveringInstance = false;

/**
 * @param {string} message
 */
function log(message) {
  console.log(`[ParentServer ${new Date().toISOString()}] ${message}`);
}

/**
 * Safely write an audit entry without allowing DB errors to throw inside catch/exit paths.
 * @param {Record<string, any>} entry
 */
function safeSaveAuditLog(entry) {
  try {
    saveAuditLog(entry);
  } catch (err) {
    log(`Audit log write error: ${(err && err.message) || err}`);
  }
}
function getQuotaStatus(senderPhone = currentSenderPhone) {
  const normalizedPhone = senderPhone && String(senderPhone).trim() ? String(senderPhone).trim() : 'unknown';
  const quota = getDbQuotaStatus(getDailyQuotaFromEnv(), getTodayDateString(), normalizedPhone);
  return {
    ...quota,
    phoneNumber: normalizedPhone,
  };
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

function isWithinWorkingHours() {
  const startMin = parseMinutesOfDay(CONFIG.workingHoursStart);
  const endMin = parseMinutesOfDay(CONFIG.workingHoursEnd);
  if (startMin === null || endMin === null) return true;

  const now = new Date();
  const currentMin = now.getHours() * 60 + now.getMinutes();

  if (startMin <= endMin) {
    return currentMin >= startMin && currentMin <= endMin;
  }
  // Overnight window (e.g. 20:00 to 04:00)
  return currentMin >= startMin || currentMin <= endMin;
}

function getSendDelayMs() {
  const minMinutes = Math.min(CONFIG.minSendDelayMinutes, CONFIG.maxSendDelayMinutes);
  const maxMinutes = Math.max(CONFIG.minSendDelayMinutes, CONFIG.maxSendDelayMinutes);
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

/**
 * Applies any pending SQLite Prisma migrations from `prisma/sqlite-migrations`
 * to `dbFilePath` (creating the database file if it does not exist).
 * @param {string} dbFilePath
 */
function ensureSqliteDatabaseMigrated(dbFilePath) {
  const migrationsDir = path.resolve(__dirname, '../../prisma/sqlite-migrations');
  if (!fs.existsSync(migrationsDir)) {
    log(`SQLite migrations directory not found at ${migrationsDir}; skipping auto-migrate.`);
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
      // If DB already has tables from a manual setup without _prisma_migrations, avoid re-running init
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
        log(`Applied SQLite migration: ${dirName}`);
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
 */
function normalizeSqliteEnvUri(envObj, baseDir = process.cwd()) {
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
  ensureSqliteDatabaseMigrated(resolvedPath);
  envObj.DATABASE_CONNECTION_URI = `file:${resolvedPath.replace(/\\/g, '/')}${querySuffix}`;
}

function startEvolutionApiProcess(commandSpec = EVO_COMMAND) {
  log(
    `Starting Evolution API on ${CONFIG.evoHost}:${CONFIG.evoPort} -> ${commandSpec.cmd} ${commandSpec.args.join(' ')}`,
  );

  const childEnv = { ...process.env };
  delete childEnv.PKG_EXECPATH;
  normalizeSqliteEnvUri(childEnv, process.cwd());

  evoChild = spawn(commandSpec.cmd, commandSpec.args, {
    cwd: process.cwd(),
    stdio: ['inherit', 'pipe', 'pipe'],
    env: {
      ...childEnv,
      EVO_INTERNAL_MODE: '1',
      SERVER_PORT: String(CONFIG.evoPort),
    },
    windowsHide: true,
    shell: false,
  });

  if (evoChild.stdout) {
    evoChild.stdout.on('data', (chunk) => {
      process.stdout.write(`[EvoAPI] ${chunk.toString()}`);
    });
  }

  if (evoChild.stderr) {
    evoChild.stderr.on('data', (chunk) => {
      process.stderr.write(`[EvoAPI:ERR] ${chunk.toString()}`);
    });
  }

  evoChild.on('exit', (code, signal) => {
    log(`Evolution API process exited (code=${code}, signal=${signal})`);
    if (!shuttingDown) {
      recordCrashAndExit(
        new Error(`Evolution API process exited unexpectedly (code=${code}, signal=${signal})`),
        code || 1,
        { source: 'evoChild', code, signal },
      );
    }
  });
}

/**
 * Call a route entry from EVO_ENDPOINTS
 * @param {{ method: string, path: (...args: any[]) => string }} endpointDef
 * @param {{ params?: any[], query?: Record<string, string>, body?: any, timeoutMs?: number }} [options]
 */
async function callEvoEndpoint(endpointDef, options = {}) {
  const { params = [], query, body, timeoutMs = 15000 } = options;
  let route = endpointDef.path(...params);

  if (query && Object.keys(query).length > 0) {
    const qs = new URLSearchParams(query).toString();
    route += `?${qs}`;
  }

  const url = `${EVO_BASE_URL}${route}`;

  const response = await fetch(url, {
    method: endpointDef.method,
    headers: {
      'Content-Type': 'application/json',
      apikey: CONFIG.evoApiKey,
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
      `Evolution API ${endpointDef.method} ${route} failed (${response.status}): ${JSON.stringify(parsed)}`,
    );
    err.status = response.status;
    err.details = parsed;
    throw err;
  }

  return parsed;
}

async function waitForEvolutionApi(maxAttempts = 60, intervalMs = 1000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.FETCH_ALL, { timeoutMs: 3000 });
      log('Evolution API is up and responding.');
      return;
    } catch {
      if (attempt === maxAttempts) {
        throw new Error(`Timed out waiting for Evolution API at ${EVO_BASE_URL}`);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

function normalizeInstanceList(raw) {
  return Array.isArray(raw) ? raw : [];
}

function getConnectionState(payload) {
  return payload?.instance?.state || payload?.state || null;
}

function isConnectedState(state) {
  const normalized = String(state || '').toLowerCase();
  return normalized === 'open' || normalized === 'connected';
}

function isLoggedOutOrDisconnectedState(state) {
  const normalized = String(state || '').toLowerCase();
  return (
    normalized === 'close' ||
    normalized === 'closed' ||
    normalized === 'logout' ||
    normalized === 'loggedout' ||
    normalized === 'logged_out' ||
    normalized === 'disconnected' ||
    normalized === 'unpaired'
  );
}

/**
 * Extract sender phone digits from a fetchInstances item (ownerJid or number).
 * @param {any} item
 * @returns {string}
 */
function extractSenderPhone(item) {
  const raw = item?.ownerJid || item?.number || '';
  if (typeof raw !== 'string' || !raw.trim()) return 'unknown';
  return raw.split('@')[0].trim();
}

/**
 * Normalize phone input to digits for Evolution API number checks/sends.
 * @param {string | number} rawNumber
 * @returns {string}
 */
function sanitizePhoneNumber(rawNumber) {
  return String(rawNumber || '')
    .replace(/[^\d]/g, '')
    .trim();
}

/**
 * Check if a phone number exists on WhatsApp via Evolution API.
 * @param {string | number} rawNumber
 * @param {string} [instanceName]
 * @returns {Promise<{ exists: boolean, cleanedNumber: string, jid?: string }>}
 */
async function isNumberOnWhatsApp(rawNumber, instanceName = CONFIG.defaultInstanceName) {
  const cleanedNumber = sanitizePhoneNumber(rawNumber);
  if (!cleanedNumber) {
    return { exists: false, cleanedNumber: '' };
  }

  const result = await callEvoEndpoint(EVO_ENDPOINTS.CHAT.CHECK_WHATSAPP_NUMBERS, {
    params: [instanceName],
    body: { numbers: [cleanedNumber] },
    timeoutMs: 10000,
  });

  const list = Array.isArray(result)
    ? result
    : Array.isArray(result?.data)
      ? result.data
      : Array.isArray(result?.numbers)
        ? result.numbers
        : [];

  const match = list[0] || null;
  const exists = Boolean(match && (match.exists === true || match.isRegistered === true || match.jid || match.wuid));

  return {
    exists,
    cleanedNumber,
    jid: match?.jid || match?.wuid,
  };
}

/**
 * @param {string} instanceName
 * @param {boolean} isRescan
 */
function promptQrScanInShell(instanceName, isRescan) {
  if (isRescan) {
    log(
      `Instance "${instanceName}" is logged out / not connected. Please scan the QR code printed above in WhatsApp to continue.`,
    );
  } else {
    log(`Instance "${instanceName}" created. Please scan the QR code printed above in WhatsApp.`);
  }
}

/**
 * Request a fresh QR code for an existing or logged-out instance so the user can scan and resume.
 * @param {string} [instanceName]
 * @param {string} [reason]
 */
async function requestQrReconnection(instanceName = CONFIG.defaultInstanceName, reason = 'logout') {
  if (shuttingDown || isRecoveringInstance) return false;
  isRecoveringInstance = true;
  isInstanceReady = false;
  currentSenderPhone = 'unknown';

  const startedAt = new Date().toISOString();
  log(`Instance "${instanceName}" entered "${reason}" state. Requesting fresh QR code for rescan...`);

  try {
    await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CONNECT, {
      params: [instanceName],
    });
    promptQrScanInShell(instanceName, true);
    return true;
  } catch (connectErr) {
    log(`Connect request for "${instanceName}" failed (${connectErr.message}). Recreating instance for QR scan...`);

    try {
      await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.DELETE, {
        params: [instanceName],
      });
    } catch {
      // Ignore if instance was already removed on logout
    }

    try {
      await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CREATE, {
        body: {
          instanceName,
          qrcode: true,
          integration: 'WHATSAPP-BAILEYS',
        },
      });
      promptQrScanInShell(instanceName, true);
      return true;
    } catch (createErr) {
      log(`Failed to recreate instance "${instanceName}" for QR rescan: ${createErr.message}`);
      safeSaveAuditLog({
        event_type: AUDIT_EVENT_TYPES.SERVER,
        event_id: instanceName,
        status: AUDIT_STATUS.FAILED,
        start_time: startedAt,
        end_time: new Date().toISOString(),
        request_payload: { action: 'qr_reconnection', instanceName, reason },
        response_payload: { error: createErr.message, connectError: connectErr.message },
      });
      return false;
    }
  } finally {
    isRecoveringInstance = false;
  }
}

/**
 * Logout and delete any existing instances whose name does not match `targetInstanceName`.
 * @param {any[]} instances
 * @param {string} targetInstanceName
 */
async function cleanupOtherInstances(instances, targetInstanceName) {
  for (const entry of instances) {
    const existingName = entry?.name;
    if (!existingName || existingName === targetInstanceName) {
      continue;
    }

    log(`Instance "${existingName}" does not match target "${targetInstanceName}". Logging out and deleting...`);

    try {
      await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.LOGOUT, {
        params: [existingName],
      });
    } catch (err) {
      log(`Logout note for "${existingName}": ${err.message}`);
    }

    try {
      await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.DELETE, {
        params: [existingName],
      });
    } catch (err) {
      log(`Delete note for "${existingName}": ${err.message}`);
    }
  }
}

async function bootstrapWhatsAppInstance(instanceName = CONFIG.defaultInstanceName) {
  log(`Checking existing WhatsApp instances for target "${instanceName}"...`);
  const rawInstances = await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.FETCH_ALL);
  const list = normalizeInstanceList(rawInstances);

  await cleanupOtherInstances(list, instanceName);

  const matchingEntry = list.find((entry) => entry?.name === instanceName) || null;

  if (!matchingEntry) {
    isInstanceReady = false;
    log(`Instance "${instanceName}" does not exist. Creating "${instanceName}"...`);
    await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CREATE, {
      body: {
        instanceName,
        qrcode: true,
        integration: 'WHATSAPP-BAILEYS',
      },
    });

    promptQrScanInShell(instanceName, false);
    return;
  }

  const activeName = matchingEntry.name;
  const phone = extractSenderPhone(matchingEntry);
  if (phone !== 'unknown') {
    currentSenderPhone = phone;
  }

  log(`Target instance "${activeName}" found. Checking connection state...`);

  await new Promise((resolve) => setTimeout(resolve, 2500));

  let statePayload = null;
  try {
    statePayload = await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CONNECTION_STATE, {
      params: [activeName],
    });
  } catch (err) {
    log(`ConnectionState note for "${activeName}": ${err.message}`);
  }

  const state = getConnectionState(statePayload) || matchingEntry.connectionStatus;

  if (isConnectedState(state)) {
    isInstanceReady = true;
    log(`Instance "${activeName}" with number ${currentSenderPhone} has started and is ready.`);
    return;
  }

  isInstanceReady = false;
  await requestQrReconnection(activeName, state || 'not_connected');
}

/**
 * Check current phoneNumber and connectionState from Evolution API.
 * Automatically triggers QR reconnection when logged out and marks ready when reconnected.
 * @param {string} [instanceName]
 * @param {{ autoRecover?: boolean }} [options]
 */
async function getInstanceHealth(instanceName = CONFIG.defaultInstanceName, options = {}) {
  const { autoRecover = true } = options;
  let connectionState = 'error';

  try {
    const rawInstances = await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.FETCH_ALL, {
      timeoutMs: 5000,
    });
    const list = normalizeInstanceList(rawInstances);
    const matching = list.find((entry) => entry?.name === instanceName) || null;

    if (!matching) {
      currentSenderPhone = 'unknown';
      connectionState = 'logout';
      isInstanceReady = false;
      if (autoRecover) {
        await requestQrReconnection(instanceName, 'instance_missing');
      }
      return {
        phoneNumber: currentSenderPhone,
        connectionState,
      };
    }

    const phone = extractSenderPhone(matching);
    const statePayload = await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CONNECTION_STATE, {
      params: [instanceName],
      timeoutMs: 5000,
    });
    connectionState = getConnectionState(statePayload) || matching?.connectionStatus || 'unknown';

    if (isConnectedState(connectionState)) {
      const previousPhone = currentSenderPhone;
      if (phone !== 'unknown') {
        currentSenderPhone = phone;
      }
      if (!isInstanceReady || previousPhone !== currentSenderPhone) {
        log(
          `Instance "${instanceName}" is connected (phone=${currentSenderPhone}). Evaluating quota for ${currentSenderPhone}...`,
        );
        if (!shuttingDown && quotaExhaustedStoppedLoop && CONFIG.appNotificationUrl) {
          const nextQuota = getQuotaStatus(currentSenderPhone);
          if (nextQuota.sentCount < nextQuota.dailyQuota) {
            log(
              `Quota available for ${currentSenderPhone} (${nextQuota.sentCount}/${nextQuota.dailyQuota}). Resuming notification loop...`,
            );
            quotaExhaustedStoppedLoop = false;
            startNotificationLoop();
          }
        }
      }
      isInstanceReady = true;
    } else if (isLoggedOutOrDisconnectedState(connectionState)) {
      isInstanceReady = false;
      currentSenderPhone = 'unknown';
      if (autoRecover) {
        await requestQrReconnection(instanceName, connectionState);
      }
    } else {
      isInstanceReady = false;
    }
  } catch {
    connectionState = 'error';
  }

  return {
    phoneNumber: currentSenderPhone,
    connectionState,
  };
}

/**
 * Send a JSON POST request to an app webhook endpoint.
 * @param {string} url
 * @param {any} payload
 * @param {number} [timeoutMs]
 */
async function postToApp(url, payload, timeoutMs = 10000) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(CONFIG.appApiKey ? { 'x-api-key': CONFIG.appApiKey } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Push phoneNumber and connectionState to the app health webhook.
 * Also re-enables the notification loop if daily quota is no longer exhausted (new day or quota raised).
 */
async function pushHealthToApp() {
  const health = await getInstanceHealth(CONFIG.defaultInstanceName, { autoRecover: true });

  if (!shuttingDown && quotaExhaustedStoppedLoop && CONFIG.appNotificationUrl) {
    const quota = getQuotaStatus();
    if (quota.sentCount < quota.dailyQuota) {
      log(`Quota available again (${quota.sentCount}/${quota.dailyQuota}). Restarting notification loop...`);
      quotaExhaustedStoppedLoop = false;
      startNotificationLoop();
    }
  }

  if (!CONFIG.appHealthUrl) return health;

  try {
    const res = await postToApp(CONFIG.appHealthUrl, health, 8000);
    log(`Pushed health (phone=${health.phoneNumber}, state=${health.connectionState}) -> HTTP ${res.status}`);
  } catch (err) {
    log(`Failed to push health to app: ${err.message}`);
  }

  return health;
}

function startHealthReporter() {
  if (!CONFIG.appHealthUrl) {
    log('APP_HEALTH_URL not set; periodic health push is disabled.');
    return;
  }
  if (healthTimer) clearInterval(healthTimer);

  const intervalMs = minutesToMs(CONFIG.healthIntervalMinute);
  log(`Starting health reporter every ${CONFIG.healthIntervalMinute}m -> ${CONFIG.appHealthUrl}`);
  pushHealthToApp();
  healthTimer = setInterval(() => {
    if (!shuttingDown) {
      pushHealthToApp();
    }
  }, intervalMs);
}

/**
 * GET request to appNotificationUrl to fetch 1 pending notification.
 * Expected response: { phone_number, text, notifications_id, notifications_persons_id } (or wrapped in .data).
 */
async function requestSingleNotificationFromApp() {
  const res = await fetch(CONFIG.appNotificationUrl, {
    method: 'GET',
    headers: {
      ...(CONFIG.appApiKey ? { 'x-api-key': CONFIG.appApiKey } : {}),
    },
    signal: AbortSignal.timeout(10000),
  });

  log(`Requested notification from app -> HTTP ${res.status}`);

  if (!res.ok) {
    throw new Error(`Notification GET failed with HTTP ${res.status}`);
  }

  const rawText = await res.text();
  if (!rawText) return null;

  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const item = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  if (!item.phone_number || !item.text) return null;

  return {
    number: String(item.phone_number),
    text: String(item.text),
    notifications_id: item.notifications_id ?? null,
    notifications_persons_id: item.notifications_persons_id ?? null,
  };
}

/**
 * Send message result (sent or failed) to CONFIG.appUrl.
 * @param {{ notifications_id: any, notifications_persons_id: any, status: 'sent' | 'failed', error?: string }} payload
 */
async function reportNotificationStatusToApp(payload) {
  if (!CONFIG.appUrl) return;

  try {
    const res = await postToApp(CONFIG.appUrl, payload, 10000);
    log(`Reported status "${payload.status}" to app -> HTTP ${res.status}`);
  } catch (err) {
    log(`Failed to report status to app: ${err.message}`);
  }
}

/**
 * Persist a failed notification attempt across notification_logs, audit_logs, and app webhook.
 */
async function recordFailedNotification({
  notification,
  quota,
  startTime,
  endTime,
  reason,
  requestPayload,
  extraResponse = {},
}) {
  const previousFailures = getPreviousFailedAudits(notification.notifications_id);

  saveNotificationLog({
    notifications_id: notification.notifications_id,
    notifications_persons_id: notification.notifications_persons_id,
    sender_phone_number: currentSenderPhone,
    recipient_phone_number: notification.number,
    status: 'failed',
    error: reason,
    dailyQuota: quota.dailyQuota,
    quotaLeft: quota.remaining,
  });

  saveAuditLog({
    event_type: 'notification_send',
    event_id: notification.notifications_id,
    status: 'failed',
    start_time: startTime,
    end_time: endTime,
    request_payload: requestPayload,
    response_payload: {
      error: reason,
      ...extraResponse,
      previousFailures,
    },
  });

  await reportNotificationStatusToApp({
    notifications_id: notification.notifications_id,
    notifications_persons_id: notification.notifications_persons_id,
    status: 'failed',
    error: reason,
  });
}

/**
 * @param {number} ms
 */
function scheduleNextLoopTick(ms) {
  if (shuttingDown || quotaExhaustedStoppedLoop) return;
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(() => {
    runNotificationPullCycle();
  }, ms);
}

/**
 * Stop notification loop and any pending send/poll delays while keeping health checks active.
 */
function stopNotificationLoopForQuota(quota, phoneNumber = currentSenderPhone) {
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
  quotaExhaustedStoppedLoop = true;
  log(
    `Daily quota reached for phone ${phoneNumber} (${quota.sentCount}/${quota.dailyQuota}). Stopping notification loop & delays; health checks remain active.`,
  );
}

async function runNotificationPullCycle() {
  if (shuttingDown || quotaExhaustedStoppedLoop) return;

  const idleWaitMs = minutesToMs(CONFIG.pollIntervalMinutes);
  const nextSendDelayMs = getSendDelayMs();

  try {
    if (!CONFIG.appNotificationUrl) {
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    const quota = getQuotaStatus();
    if (quota.sentCount >= quota.dailyQuota) {
      stopNotificationLoopForQuota(quota);
      return;
    }

    if (!isWithinWorkingHours()) {
      log(
        `Outside working hours (${CONFIG.workingHoursStart} - ${CONFIG.workingHoursEnd}). Waiting ${CONFIG.pollIntervalMinutes}m.`,
      );
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    const health = await getInstanceHealth(CONFIG.defaultInstanceName, { autoRecover: true });
    if (!isConnectedState(health.connectionState)) {
      log(
        `WhatsApp instance "${CONFIG.defaultInstanceName}" state is "${health.connectionState}". Pausing sends until QR scan completes; checking again in ${CONFIG.pollIntervalMinutes}m.`,
      );
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    const notification = await requestSingleNotificationFromApp();
    if (!notification) {
      log(`No pending notification returned. Checking again in ${CONFIG.pollIntervalMinutes}m.`);
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    log(`Notification received for ${notification.number}. Checking WhatsApp & sending immediately...`);

    const activeQuota = getQuotaStatus();
    const startTime = new Date().toISOString();
    const requestPayload = {
      source: 'pull_loop',
      instanceName: CONFIG.defaultInstanceName,
      sender_phone_number: currentSenderPhone,
      recipient_phone_number: notification.number,
      notifications_id: notification.notifications_id,
      notifications_persons_id: notification.notifications_persons_id,
      text: notification.text,
    };

    try {
      const check = await isNumberOnWhatsApp(notification.number, CONFIG.defaultInstanceName);
      if (!check.exists) {
        const reason = `Number ${notification.number} is not registered on WhatsApp`;
        log(reason);

        await recordFailedNotification({
          notification,
          quota: activeQuota,
          startTime,
          endTime: new Date().toISOString(),
          reason,
          requestPayload,
          extraResponse: { whatsappCheck: check },
        });
      } else {
        const evoResult = await callEvoEndpoint(EVO_ENDPOINTS.MESSAGE.SEND_TEXT, {
          params: [CONFIG.defaultInstanceName],
          body: {
            number: check.cleanedNumber,
            text: notification.text,
          },
        });

        const endTime = new Date().toISOString();
        const quotaLeftAfterSend = Math.max(0, activeQuota.remaining - 1);

        saveNotificationLog({
          notifications_id: notification.notifications_id,
          notifications_persons_id: notification.notifications_persons_id,
          sender_phone_number: currentSenderPhone,
          recipient_phone_number: check.cleanedNumber,
          status: 'sent',
          dailyQuota: activeQuota.dailyQuota,
          quotaLeft: quotaLeftAfterSend,
        });

        saveAuditLog({
          event_type: 'notification_send',
          event_id: notification.notifications_id,
          status: 'sent',
          start_time: startTime,
          end_time: endTime,
          request_payload: {
            ...requestPayload,
            recipient_phone_number: check.cleanedNumber,
          },
          response_payload: {
            evoResult,
            quotaAfterSend: getQuotaStatus(),
          },
        });

        const afterQuota = getQuotaStatus();
        log(`Sent notification to ${check.cleanedNumber}. Quota: ${afterQuota.sentCount}/${afterQuota.dailyQuota}`);

        await reportNotificationStatusToApp({
          notifications_id: notification.notifications_id,
          notifications_persons_id: notification.notifications_persons_id,
          status: 'sent',
        });

        if (afterQuota.sentCount >= afterQuota.dailyQuota) {
          stopNotificationLoopForQuota(afterQuota);
          return;
        }
      }
    } catch (sendErr) {
      log(`Failed to send notification to ${notification.number}: ${sendErr.message}`);

      await recordFailedNotification({
        notification,
        quota: activeQuota,
        startTime,
        endTime: new Date().toISOString(),
        reason: sendErr.message,
        requestPayload,
        extraResponse: { details: sendErr.details ?? null },
      });
    }

    if (quotaExhaustedStoppedLoop) return;
    log(`Waiting ${Math.round(nextSendDelayMs / 1000)}s before next send window...`);
    scheduleNextLoopTick(nextSendDelayMs);
  } catch (err) {
    log(`Notification loop error: ${err.message}`);
    scheduleNextLoopTick(idleWaitMs);
  }
}

function startNotificationLoop() {
  if (!CONFIG.appNotificationUrl) {
    log('APP_NOTIFICATION_URL not set; automatic notification pull loop is disabled.');
    return;
  }
  const quota = getQuotaStatus();
  if (quota.sentCount >= quota.dailyQuota) {
    stopNotificationLoopForQuota(quota);
    return;
  }
  quotaExhaustedStoppedLoop = false;
  const initialDelayMs = getSendDelayMs();
  log(
    `Starting notification loop (working hours ${CONFIG.workingHoursStart}-${CONFIG.workingHoursEnd}, delay ${CONFIG.minSendDelayMinutes}-${CONFIG.maxSendDelayMinutes}m). First check in ${Math.round(initialDelayMs / 1000)}s.`,
  );
  scheduleNextLoopTick(initialDelayMs);
}

function startExpressDriver() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Middleware: verify incoming API key
  app.use((req, res, next) => {
    if (!CONFIG.driverApiKey) {
      return res.status(500).json({ error: 'DRIVER_API_KEY is not configured' });
    }

    const headerKey = req.header('x-api-key') || (req.header('authorization') || '').replace(/^Bearer\s+/i, '').trim();

    if (!headerKey || !timingSafeEquals(headerKey, CONFIG.driverApiKey)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    return next();
  });

  // Health API: returns phoneNumber and connectionState
  app.get('/api/driver/health', async (_req, res) => {
    const health = await getInstanceHealth(CONFIG.defaultInstanceName, { autoRecover: false });
    return res.status(200).json({
      success: true,
      ...health,
    });
  });

  // Check current daily quota & sent count (derived from notification_logs + live .env quota)
  app.get('/api/driver/quota', (_req, res) => {
    const quota = getQuotaStatus();
    return res.status(200).json({
      success: true,
      ...quota,
    });
  });

  // Env change report by local date (YYYY-MM-DD)
  app.get('/api/driver/env-report', (req, res) => {
    const dateKey =
      typeof req.query.date === 'string' && req.query.date.trim() ? req.query.date.trim() : getTodayDateString();
    const report = getEnvChangeReportByDate(dateKey);
    return res.status(200).json({
      success: true,
      date: dateKey,
      report,
    });
  });

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    log(`Driver error: ${(err && err.message) || 'Unknown error'}`);
    res.status((err && err.status) || 500).json({
      success: false,
      error: (err && err.message) || 'Internal server error',
    });
  });

  app.listen(CONFIG.driverPort, () => {
    log(`Express driver server listening on port ${CONFIG.driverPort}`);
  });
}

function clearTimersAndChild() {
  if (healthTimer) clearInterval(healthTimer);
  if (loopTimer) clearTimeout(loopTimer);
  healthTimer = null;
  loopTimer = null;

  if (evoChild && !evoChild.killed) {
    log('Terminating Evolution API child process...');
    evoChild.kill('SIGTERM');
  }
}

/**
 * Record a crash in audit_logs before closing SQLite and exiting.
 * @param {Error | any} err
 * @param {number} [exitCode]
 * @param {Record<string, any>} [extraRequest]
 */
function recordCrashAndExit(err, exitCode = 1, extraRequest = {}) {
  if (crashRecorded) return;
  crashRecorded = true;
  shuttingDown = true;

  const message = (err && err.message) || String(err);
  const stack = err && err.stack ? err.stack : null;
  log(`Server crash detected: ${message}`);

  clearTimersAndChild();

  safeSaveAuditLog({
    event_type: AUDIT_EVENT_TYPES.SERVER,
    event_id: null,
    status: AUDIT_STATUS.CRASHED,
    start_time: serverStartTime,
    end_time: new Date().toISOString(),
    request_payload: {
      pid: process.pid,
      driverPort: CONFIG.driverPort,
      defaultInstanceName: CONFIG.defaultInstanceName,
      ...extraRequest,
    },
    response_payload: {
      error: message,
      stack,
    },
  });

  closeSqliteDatabase();
  setTimeout(() => process.exit(exitCode), 300);
}

/**
 * Graceful stop handler.
 * @param {number} [code]
 */
function cleanupAndExit(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  clearTimersAndChild();

  if (!crashRecorded) {
    safeSaveAuditLog({
      event_type: AUDIT_EVENT_TYPES.SERVER,
      event_id: null,
      status: AUDIT_STATUS.STOPPED,
      start_time: serverStartTime,
      end_time: new Date().toISOString(),
      request_payload: {
        pid: process.pid,
        driverPort: CONFIG.driverPort,
        exitCode: code,
      },
      response_payload: {
        cleanShutdown: true,
      },
    });
  }

  closeSqliteDatabase();
  setTimeout(() => process.exit(code), 300);
}

process.on('SIGINT', () => cleanupAndExit(0));
process.on('SIGTERM', () => cleanupAndExit(0));
process.on('uncaughtException', (err) => recordCrashAndExit(err, 1, { trigger: 'uncaughtException' }));
process.on('unhandledRejection', (reason) =>
  recordCrashAndExit(reason instanceof Error ? reason : new Error(String(reason)), 1, {
    trigger: 'unhandledRejection',
  }),
);

(async () => {
  try {
    initSqliteDatabase({
      dbPath: CONFIG.sqliteDbPath,
      trackedEnvKeys: TRACKED_ENV_KEYS,
      onLog: log,
    });

    safeSaveAuditLog({
      event_type: AUDIT_EVENT_TYPES.SERVER,
      event_id: null,
      status: AUDIT_STATUS.STARTED,
      start_time: serverStartTime,
      end_time: null,
      request_payload: {
        pid: process.pid,
        driverPort: CONFIG.driverPort,
        evoHost: CONFIG.evoHost,
        evoPort: CONFIG.evoPort,
        defaultInstanceName: CONFIG.defaultInstanceName,
      },
      response_payload: null,
    });

    startEvolutionApiProcess(EVO_COMMAND);
    await waitForEvolutionApi();
    await bootstrapWhatsAppInstance(CONFIG.defaultInstanceName);
    startExpressDriver();
    startHealthReporter();
    startNotificationLoop();
  } catch (err) {
    log(`Fatal startup error: ${(err && err.message) || err}`);
    recordCrashAndExit(err, 1, { trigger: 'startup' });
  }
})();

module.exports = {
  CONFIG,
  AUDIT_EVENT_TYPES,
  AUDIT_STATUS,
  EVO_COMMAND,
  EVO_ENDPOINTS,
  startEvolutionApiProcess,
  callEvoEndpoint,
  waitForEvolutionApi,
  bootstrapWhatsAppInstance,
  startExpressDriver,
};
