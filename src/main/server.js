const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const express = require('express');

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

const CONFIG = Object.freeze({
  driverPort: Number(process.env.DRIVER_PORT || 1212),
  driverApiKey: process.env.DRIVER_API_KEY || '',
  evoHost: process.env.EVO_HOST || '127.0.0.1',
  evoPort: Number(process.env.EVO_PORT || 4545),
  evoApiKey: process.env.AUTHENTICATION_API_KEY || process.env.EVO_API_KEY || '',
  defaultInstanceName: process.env.DEFAULT_INSTANCE_NAME || 'edumatic',
  dailyMessageQuota: getDailyQuotaFromEnv(),
  liveAppUrl: process.env.LIVE_APP_URL || '',
  liveAppApiKey: process.env.LIVE_APP_API_KEY || '',
});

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

const dailyTracker = {
  date: new Date().toISOString().slice(0, 10),
  sentCount: 0,
};

/**
 * @param {string} message
 */
function log(message) {
  console.log(`[ParentServer ${new Date().toISOString()}] ${message}`);
}

log(`Driver configuration: ${JSON.stringify(CONFIG, null, 2)}`);

function getTodayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function getQuotaStatus() {
  const today = getTodayKey();
  if (dailyTracker.date !== today) {
    dailyTracker.date = today;
    dailyTracker.sentCount = 0;
  }

  const dailyQuota = getDailyQuotaFromEnv();
  return {
    date: dailyTracker.date,
    dailyQuota,
    sentCount: dailyTracker.sentCount,
    remaining: Math.max(0, dailyQuota - dailyTracker.sentCount),
  };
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
      DRIVER_PORT: String(CONFIG.evoPort),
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
      cleanupAndExit(code || 1);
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

  // Check current daily quota & sent count (read directly from env)
  app.get('/api/driver/quota', (_req, res) => {
    const quota = getQuotaStatus();
    return res.status(200).json({
      success: true,
      ...quota,
    });
  });

  // Business endpoint: enforces daily quota from env, calls internal Evolution API & notifies live app
  app.post('/api/driver/send-text', async (req, res, next) => {
    try {
      const { number, text, instanceName = CONFIG.defaultInstanceName } = req.body || {};
      if (!number || !text) {
        return res.status(400).json({ error: 'number and text are required' });
      }

      const quota = getQuotaStatus();
      if (quota.sentCount >= quota.dailyQuota) {
        return res.status(429).json({
          success: false,
          error: 'Daily message sending quota reached',
          date: quota.date,
          dailyQuota: quota.dailyQuota,
          sentCount: quota.sentCount,
        });
      }

      const evoResult = await callEvoEndpoint(EVO_ENDPOINTS.MESSAGE.SEND_TEXT, {
        params: [instanceName],
        body: { number, text },
      });

      dailyTracker.sentCount += 1;
      const updatedQuota = getQuotaStatus();

      let liveAppStatus = null;
      if (CONFIG.liveAppUrl) {
        const liveRes = await fetch(CONFIG.liveAppUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(CONFIG.liveAppApiKey ? { 'x-api-key': CONFIG.liveAppApiKey } : {}),
          },
          body: JSON.stringify({
            event: 'whatsapp_message_sent',
            instanceName,
            number,
            evoResult,
          }),
          signal: AbortSignal.timeout(10000),
        });
        liveAppStatus = liveRes.status;
      }

      return res.status(200).json({
        success: true,
        instanceName,
        quota: updatedQuota,
        evoResult,
        liveAppStatus,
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

/**
 * @param {number} [code]
 */
function cleanupAndExit(code = 0) {
  if (shuttingDown && code === 0) return;
  shuttingDown = true;

  if (evoChild && !evoChild.killed) {
    log('Terminating Evolution API child process...');
    evoChild.kill('SIGTERM');
  }

  setTimeout(() => process.exit(code), 300);
}

process.on('SIGINT', () => cleanupAndExit(0));
process.on('SIGTERM', () => cleanupAndExit(0));

(async () => {
  try {
    startEvolutionApiProcess(EVO_COMMANDS.CUSTOM);
    await waitForEvolutionApi();
    await bootstrapWhatsAppInstance(CONFIG.defaultInstanceName);
    startExpressDriver();
  } catch (err) {
    log(`Fatal startup error: ${(err && err.message) || err}`);
    cleanupAndExit(1);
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
