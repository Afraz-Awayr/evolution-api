const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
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

const EVO_BASE_URL = `http://${CONFIG.evoHost}:${CONFIG.evoPort}`;

// Centralized spawn commands for starting Evolution API
const EVO_COMMANDS = Object.freeze({
  DEV_TSX: {
    cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['tsx', path.resolve(process.cwd(), 'src/main.ts')],
  },
  PROD_NODE: {
    cmd: 'node',
    args: [path.resolve(process.cwd(), 'dist/main.js')],
  },
  CUSTOM: {
    cmd: process.env.EVO_SPAWN_CMD || (process.platform === 'win32' ? 'npx.cmd' : 'npx'),
    args: process.env.EVO_SPAWN_ARGS
      ? JSON.parse(process.env.EVO_SPAWN_ARGS)
      : ['tsx', path.resolve(process.cwd(), 'src/main.ts')],
  },
});

// Centralized Evolution API v2 endpoint definitions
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
    RESTART: {
      method: 'POST',
      path: (instanceName) => `/instance/restart/${encodeURIComponent(instanceName)}`,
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
    SEND_MEDIA: {
      method: 'POST',
      path: (instanceName) => `/message/sendMedia/${encodeURIComponent(instanceName)}`,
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
let currentSenderPhone = 'unknown';

/**
 * @param {string} message
 */
function log(message) {
  console.log(`[ParentServer ${new Date().toISOString()}] ${message}`);
}

function getQuotaStatus() {
  return getDbQuotaStatus(getDailyQuotaFromEnv(), getTodayDateString());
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

function startEvolutionApiProcess(commandSpec = EVO_COMMANDS.CUSTOM) {
  const usesCmdScript = process.platform === 'win32' && String(commandSpec.cmd).toLowerCase().endsWith('.cmd');

  log(
    `Starting Evolution API on ${CONFIG.evoHost}:${CONFIG.evoPort} -> ${commandSpec.cmd} ${commandSpec.args.join(' ')}`,
  );

  evoChild = spawn(commandSpec.cmd, commandSpec.args, {
    cwd: process.cwd(),
    stdio: ['inherit', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SERVER_PORT: String(CONFIG.evoPort),
    },
    windowsHide: true,
    shell: usesCmdScript,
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
  log(`Calling Evolution API: ${endpointDef.method} ${route}`);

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

/**
 * @param {any} raw
 * @returns {any[]}
 */
function normalizeInstanceList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.instances)) return raw.instances;
  if (raw && Array.isArray(raw.data)) return raw.data;
  return [];
}

/**
 * @param {any} item
 * @returns {any}
 */
function unwrapInstance(item) {
  if (!item || typeof item !== 'object') return null;
  return item.instance && typeof item.instance === 'object' ? item.instance : item;
}

/**
 * @param {any} item
 * @param {string} fallbackName
 * @returns {string}
 */
function getInstanceName(item, fallbackName = '') {
  const inst = unwrapInstance(item);
  const candidate = (inst && (inst.instanceName || inst.name)) || (item && (item.instanceName || item.name));
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : fallbackName;
}

/**
 * @param {any} payload
 * @returns {string}
 */
function getConnectionState(payload) {
  const inst = unwrapInstance(payload) || {};
  const rawStatus =
    inst.connectionStatus ??
    inst.status ??
    inst.state ??
    (payload && payload.connectionStatus) ??
    (payload && payload.state) ??
    '';

  if (typeof rawStatus === 'string') {
    return rawStatus.trim().toLowerCase();
  }
  if (rawStatus && typeof rawStatus === 'object') {
    const nested = rawStatus.state || rawStatus.status || rawStatus.connectionStatus || '';
    return String(nested).trim().toLowerCase();
  }
  return 'unknown';
}

/**
 * @param {any} item
 * @returns {string}
 */
function getInstanceNumber(item) {
  const inst = unwrapInstance(item) || {};
  const raw =
    inst.number || inst.ownerJid || inst.owner || inst.wuid || (item && item.number) || (item && item.ownerJid) || '';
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
    log(`Instance "${instanceName}" is not ready. Please rescan the QR code printed above in WhatsApp.`);
  } else {
    log(`Instance "${instanceName}" created. Please scan the QR code printed above in WhatsApp.`);
  }
}

/**
 * Logout and delete any existing instances whose name does not match `targetInstanceName`.
 * @param {any[]} instances
 * @param {string} targetInstanceName
 */
async function cleanupOtherInstances(instances, targetInstanceName) {
  for (const entry of instances) {
    const existingName = getInstanceName(entry, '');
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

  const matchingEntry = list.find((entry) => getInstanceName(entry, '') === instanceName) || null;

  if (!matchingEntry) {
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

  const activeName = getInstanceName(matchingEntry, instanceName);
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

  const state = getConnectionState(statePayload || matchingEntry);
  const number = getInstanceNumber(matchingEntry);
  if (number && number !== 'unknown') {
    currentSenderPhone = number;
  }

  if (state === 'open' || state === 'connected') {
    log(`Instance "${activeName}" with number ${number} has started and is ready.`);
    return;
  }

  try {
    await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CONNECT, {
      params: [activeName],
    });
  } catch (err) {
    log(`Connect note for "${activeName}": ${err.message}`);
  }

  promptQrScanInShell(activeName, true);
}

/**
 * Check current phoneNumber and connectionState from Evolution API.
 * @param {string} [instanceName]
 */
async function getInstanceHealth(instanceName = CONFIG.defaultInstanceName) {
  let phoneNumber = 'unknown';
  let connectionState = 'error';

  try {
    const rawInstances = await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.FETCH_ALL, {
      timeoutMs: 5000,
    });
    const list = normalizeInstanceList(rawInstances);
    const matching = list.find((entry) => getInstanceName(entry, '') === instanceName) || list[0] || null;
    if (matching) {
      phoneNumber = getInstanceNumber(matching);
      if (phoneNumber && phoneNumber !== 'unknown') {
        currentSenderPhone = phoneNumber;
      }
    }

    const statePayload = await callEvoEndpoint(EVO_ENDPOINTS.INSTANCE.CONNECTION_STATE, {
      params: [instanceName],
      timeoutMs: 5000,
    });
    connectionState = getConnectionState(statePayload || matching);
  } catch {
    connectionState = 'error';
  }

  return {
    phoneNumber,
    connectionState,
  };
}

/**
 * Push phoneNumber and connectionState to the app health webhook.
 */
async function pushHealthToApp() {
  const health = await getInstanceHealth(CONFIG.defaultInstanceName);
  if (!CONFIG.appHealthUrl) return health;

  try {
    const res = await fetch(CONFIG.appHealthUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(CONFIG.appApiKey ? { 'x-api-key': CONFIG.appApiKey } : {}),
      },
      body: JSON.stringify(health),
      signal: AbortSignal.timeout(8000),
    });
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
    const res = await fetch(CONFIG.appUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(CONFIG.appApiKey ? { 'x-api-key': CONFIG.appApiKey } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    log(`Reported status "${payload.status}" to app -> HTTP ${res.status}`);
  } catch (err) {
    log(`Failed to report status to app: ${err.message}`);
  }
}

/**
 * @param {number} ms
 */
function scheduleNextLoopTick(ms) {
  if (shuttingDown) return;
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(() => {
    runNotificationPullCycle();
  }, ms);
}

async function runNotificationPullCycle() {
  if (shuttingDown) return;

  const idleWaitMs = minutesToMs(CONFIG.pollIntervalMinutes);
  const nextSendDelayMs = getSendDelayMs();

  try {
    if (!CONFIG.appNotificationUrl) {
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    const quota = getQuotaStatus();
    if (quota.sentCount >= quota.dailyQuota) {
      log(`Daily quota reached (${quota.sentCount}/${quota.dailyQuota}). Waiting ${CONFIG.pollIntervalMinutes}m.`);
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    if (!isWithinWorkingHours()) {
      log(
        `Outside working hours (${CONFIG.workingHoursStart} - ${CONFIG.workingHoursEnd}). Waiting ${CONFIG.pollIntervalMinutes}m.`,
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
        const endTime = new Date().toISOString();
        const previousFailures = getPreviousFailedAudits(notification.notifications_id);
        log(reason);

        saveNotificationLog({
          notifications_id: notification.notifications_id,
          notifications_persons_id: notification.notifications_persons_id,
          sender_phone_number: currentSenderPhone,
          recipient_phone_number: notification.number,
          status: 'failed',
          error: reason,
          dailyQuota: activeQuota.dailyQuota,
          quotaLeft: activeQuota.remaining,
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
            whatsappCheck: check,
            previousFailures,
          },
        });

        await reportNotificationStatusToApp({
          notifications_id: notification.notifications_id,
          notifications_persons_id: notification.notifications_persons_id,
          status: 'failed',
          error: reason,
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
      }
    } catch (sendErr) {
      const endTime = new Date().toISOString();
      const previousFailures = getPreviousFailedAudits(notification.notifications_id);
      log(`Failed to send notification to ${notification.number}: ${sendErr.message}`);

      saveNotificationLog({
        notifications_id: notification.notifications_id,
        notifications_persons_id: notification.notifications_persons_id,
        sender_phone_number: currentSenderPhone,
        recipient_phone_number: notification.number,
        status: 'failed',
        error: sendErr.message,
        dailyQuota: activeQuota.dailyQuota,
        quotaLeft: activeQuota.remaining,
      });

      saveAuditLog({
        event_type: 'notification_send',
        event_id: notification.notifications_id,
        status: 'failed',
        start_time: startTime,
        end_time: endTime,
        request_payload: requestPayload,
        response_payload: {
          error: sendErr.message,
          details: sendErr.details ?? null,
          previousFailures,
        },
      });

      await reportNotificationStatusToApp({
        notifications_id: notification.notifications_id,
        notifications_persons_id: notification.notifications_persons_id,
        status: 'failed',
        error: sendErr.message,
      });
    }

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
    const health = await getInstanceHealth(CONFIG.defaultInstanceName);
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

  // Business endpoint: enforces daily quota from env, calls internal Evolution API & notifies app
  app.post('/api/driver/send-text', async (req, res, next) => {
    const startTime = new Date().toISOString();
    const {
      number,
      text,
      instanceName = CONFIG.defaultInstanceName,
      notifications_id = null,
      notifications_persons_id = null,
    } = req.body || {};

    try {
      if (!number || !text) {
        return res.status(400).json({ error: 'number and text are required' });
      }

      const quota = getQuotaStatus();
      if (quota.sentCount >= quota.dailyQuota) {
        saveAuditLog({
          event_type: 'notification_send',
          event_id: notifications_id,
          status: 'failed',
          start_time: startTime,
          end_time: new Date().toISOString(),
          request_payload: {
            source: 'api_send_text',
            instanceName,
            sender_phone_number: currentSenderPhone,
            recipient_phone_number: number,
            notifications_id,
            notifications_persons_id,
            text,
          },
          response_payload: {
            error: 'Daily message sending quota reached',
            quota,
            previousFailures: getPreviousFailedAudits(notifications_id),
          },
        });

        return res.status(429).json({
          success: false,
          error: 'Daily message sending quota reached',
          date: quota.date,
          dailyQuota: quota.dailyQuota,
          sentCount: quota.sentCount,
        });
      }

      let evoResult = null;
      let cleanedNumber = sanitizePhoneNumber(number);
      try {
        const check = await isNumberOnWhatsApp(number, instanceName);
        cleanedNumber = check.cleanedNumber || cleanedNumber;
        if (!check.exists) {
          const err = new Error(`Number ${number} is not registered on WhatsApp`);
          err.status = 400;
          throw err;
        }

        evoResult = await callEvoEndpoint(EVO_ENDPOINTS.MESSAGE.SEND_TEXT, {
          params: [instanceName],
          body: { number: check.cleanedNumber, text },
        });
      } catch (sendErr) {
        const endTime = new Date().toISOString();
        const previousFailures = getPreviousFailedAudits(notifications_id);

        saveNotificationLog({
          notifications_id,
          notifications_persons_id,
          sender_phone_number: currentSenderPhone,
          recipient_phone_number: number,
          status: 'failed',
          error: sendErr.message,
          dailyQuota: quota.dailyQuota,
          quotaLeft: quota.remaining,
        });

        saveAuditLog({
          event_type: 'notification_send',
          event_id: notifications_id,
          status: 'failed',
          start_time: startTime,
          end_time: endTime,
          request_payload: {
            source: 'api_send_text',
            instanceName,
            sender_phone_number: currentSenderPhone,
            recipient_phone_number: cleanedNumber || number,
            notifications_id,
            notifications_persons_id,
            text,
          },
          response_payload: {
            error: sendErr.message,
            details: sendErr.details ?? null,
            previousFailures,
          },
        });

        await reportNotificationStatusToApp({
          notifications_id,
          notifications_persons_id,
          status: 'failed',
          error: sendErr.message,
        });
        throw sendErr;
      }

      const endTime = new Date().toISOString();
      const quotaLeftAfterSend = Math.max(0, quota.remaining - 1);

      saveNotificationLog({
        notifications_id,
        notifications_persons_id,
        sender_phone_number: currentSenderPhone,
        recipient_phone_number: cleanedNumber || number,
        status: 'sent',
        dailyQuota: quota.dailyQuota,
        quotaLeft: quotaLeftAfterSend,
      });

      const updatedQuota = getQuotaStatus();

      saveAuditLog({
        event_type: 'notification_send',
        event_id: notifications_id,
        status: 'sent',
        start_time: startTime,
        end_time: endTime,
        request_payload: {
          source: 'api_send_text',
          instanceName,
          sender_phone_number: currentSenderPhone,
          recipient_phone_number: cleanedNumber || number,
          notifications_id,
          notifications_persons_id,
          text,
        },
        response_payload: {
          evoResult,
          quota: updatedQuota,
        },
      });

      await reportNotificationStatusToApp({
        notifications_id,
        notifications_persons_id,
        status: 'sent',
      });

      return res.status(200).json({
        success: true,
        instanceName,
        quota: updatedQuota,
        evoResult,
      });
    } catch (err) {
      return next(err);
    }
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

  saveAuditLog({
    event_type: 'server',
    event_id: null,
    status: 'crashed',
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
    saveAuditLog({
      event_type: 'server',
      event_id: null,
      status: 'stopped',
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

    saveAuditLog({
      event_type: 'server',
      event_id: null,
      status: 'started',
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

    startEvolutionApiProcess(EVO_COMMANDS.CUSTOM);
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
  EVO_COMMANDS,
  EVO_ENDPOINTS,
  startEvolutionApiProcess,
  callEvoEndpoint,
  waitForEvolutionApi,
  bootstrapWhatsAppInstance,
  startExpressDriver,
};
