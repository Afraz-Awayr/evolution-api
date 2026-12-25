const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');

const cwdEnvPath = path.resolve(process.cwd(), '.env');
const exeDirEnvPath = path.resolve(path.dirname(process.execPath), '.env');
if (fs.existsSync(cwdEnvPath)) {
  dotenv.config({ path: cwdEnvPath });
} else if (fs.existsSync(exeDirEnvPath)) {
  dotenv.config({ path: exeDirEnvPath });
} else {
  dotenv.config();
}

function readPositiveNumber(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readDailyQuota(defaultQuota) {
  const parsed = Number(process.env.DAILY_MESSAGE_QUOTA);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : defaultQuota;
}

const logNames = Object.freeze({
  server: 'driver-sv', // Prefix used for all parent driver server logs
  evolution: 'driver-ev', // Prefix used for all child Evolution API logs and errors
});

const defaults = Object.freeze({
  driverPort: 1212, // Port where the parent driver Express API listens
  evoHost: '127.0.0.1', // Hostname/IP where the child Evolution API runs
  evoPort: 4545, // Port where the child Evolution API listens
  instanceName: 'edumatic', // Default WhatsApp instance name managed by the driver
  dailyMessageQuota: 25, // Max messages allowed per phone number per day if .env is unset
  workingHoursStart: '09:00', // Default start of daily sending window (24h HH:MM)
  workingHoursEnd: '15:00', // Default end of daily sending window (24h HH:MM)
  evoLogMode: 'important', // 'important' = errors, warnings, and QR only; 'all' = full logs
  jsonBodyLimit: '2mb', // Max JSON request body size accepted by the driver Express server
  previousFailuresLimit: 10, // Max prior failed attempts attached to a failed audit record
  evoIntegration: 'WHATSAPP-BAILEYS', // WhatsApp integration type used when creating instances
});

const localhostIps = Object.freeze(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const timings = Object.freeze({
  healthCheckIntervalMinutes: 0.5, // How often to check WhatsApp health and push to app (30s)
  minSendDelayMinutes: 1, // Minimum random wait between sending two notifications
  maxSendDelayMinutes: 3, // Maximum random wait between sending two notifications
  pollIntervalMinutes: 1, // Wait time before retrying when idle, paused, or disconnected
  deviceCheckIntervalMinutes: 1, // Interval to re-check linked devices when extra devices are detected
  evoWaitMaxAttempts: 60, // Max startup checks before timing out waiting for Evolution API
  evoWaitIntervalMs: 1000, // Pause between startup checks while waiting for Evolution API
  evoHealthCheckTimeoutMs: 5000, // Max wait for Evolution API instance/health check calls
  evoStartupSettleDelayMs: 2500, // Brief pause after finding an existing instance before checking state
  evoRequestTimeoutMs: 20000, // Max wait for Evolution API requests (covers max typing delay + send)
  evoWhatsappCheckTimeoutMs: 10000, // Max wait when checking if a number is registered on WhatsApp
  minTypingDelayMs: 1200, // Shortest "typing..." indicator shown before sending a message
  maxTypingDelayMs: 10000, // Longest "typing..." indicator shown before sending a message
  typingMsPerChar: 35, // Typing time added per character in the message
  appHealthPostTimeoutMs: 8000, // Max wait when pushing health status to APP_HEALTH_URL
  appStatusPostTimeoutMs: 10000, // Max wait when posting sent/failed status to APP_NOTIFICATION_URL
  appNotificationGetTimeoutMs: 10000, // Max wait when pulling a pending notification from the app
  shutdownExitDelayMs: 300, // Brief grace delay before process.exit so SQLite closes cleanly
  authFailAuditWindowMs: 60000, // Cooldown window for auditing repeated 401 unauthorized requests
});

const trackedEnvKeys = Object.freeze([
  'DRIVER_PORT',
  'EVO_HOST',
  'EVO_PORT',
  'EVO_LOG_MODE',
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
  'DEVICE_CHECK_INTERVAL_MINUTES',
]);

const auditEventTypes = Object.freeze({
  server: 'server',
  notificationSend: 'notification_send',
  connection: 'connection',
  quota: 'quota',
  loop: 'loop',
  appIntegration: 'app_integration',
  evoChild: 'evo_child',
  instanceManagement: 'instance_management',
  config: 'config',
  driverApi: 'driver_api',
});

const auditStatus = Object.freeze({
  started: 'started',
  stopped: 'stopped',
  crashed: 'crashed',
  sent: 'sent',
  failed: 'failed',
  ready: 'ready',
  exited: 'exited',
  transition: 'transition',
  logout: 'logout',
  qrRequested: 'qr_requested',
  qrRescanned: 'qr_rescanned',
  phoneChanged: 'phone_changed',
  quotaReached: 'quota_reached',
  quotaResumed: 'quota_resumed',
  paused: 'paused',
  resumed: 'resumed',
  deleted: 'deleted',
  recreated: 'recreated',
  invalid: 'invalid',
  unauthorized: 'unauthorized',
});

const evoEndpoints = Object.freeze({
  instance: Object.freeze({
    fetchAll: {
      method: 'GET',
      path: () => '/instance/fetchInstances',
    },
    create: {
      method: 'POST',
      path: () => '/instance/create',
    },
    connect: {
      method: 'GET',
      path: (instanceName) => `/instance/connect/${encodeURIComponent(instanceName)}`,
    },
    connectionState: {
      method: 'GET',
      path: (instanceName) => `/instance/connectionState/${encodeURIComponent(instanceName)}`,
    },
    logout: {
      method: 'DELETE',
      path: (instanceName) => `/instance/logout/${encodeURIComponent(instanceName)}`,
    },
    delete: {
      method: 'DELETE',
      path: (instanceName) => `/instance/delete/${encodeURIComponent(instanceName)}`,
    },
  }),
  message: Object.freeze({
    sendText: {
      method: 'POST',
      path: (instanceName) => `/message/sendText/${encodeURIComponent(instanceName)}`,
    },
  }),
  chat: Object.freeze({
    checkWhatsappNumbers: {
      method: 'POST',
      path: (instanceName) => `/chat/whatsappNumbers/${encodeURIComponent(instanceName)}`,
    },
  }),
  group: Object.freeze({
    findGroupInfos: {
      method: 'GET',
      path: (instanceName) => `/group/findGroupInfos/${encodeURIComponent(instanceName)}`,
    },
  }),
  baileys: Object.freeze({
    getUSyncDevices: {
      method: 'POST',
      path: (instanceName) => `/baileys/getUSyncDevices/${encodeURIComponent(instanceName)}`,
    },
  }),
});

const evoLogPatterns = Object.freeze({
  lineStart: /^\[Evolution API\]/,
  important: /\s(ERROR|WARN)\s/,
  qrLine: /[\u2580-\u259F]|qrcodeCount|pairingCode/,
  ansiEscape: /\x1b\[[0-9;]*m/g,
});

const evoCommand = Object.freeze({
  cmd: process.execPath,
  args: process.pkg ? [] : [path.resolve(__dirname, 'server.js')],
});

const config = Object.freeze({
  driverPort: Number(process.env.DRIVER_PORT || defaults.driverPort),
  driverApiKey: process.env.DRIVER_API_KEY || '',
  evoHost: process.env.EVO_HOST || defaults.evoHost,
  evoPort: Number(process.env.EVO_PORT || defaults.evoPort),
  evoApiKey: process.env.AUTHENTICATION_API_KEY || process.env.EVO_API_KEY || '',
  evoWebhookToken: process.env.EVO_WEBHOOK_TOKEN || '',
  evoLogMode: String(process.env.EVO_LOG_MODE || defaults.evoLogMode).toLowerCase(),
  defaultInstanceName: process.env.DEFAULT_INSTANCE_NAME || defaults.instanceName,
  dailyMessageQuota: readDailyQuota(defaults.dailyMessageQuota),
  appUrl: process.env.APP_URL || '',
  appHealthUrl: process.env.APP_HEALTH_URL || '',
  appNotificationUrl: process.env.APP_NOTIFICATION_URL || '',
  appApiKey: process.env.APP_API_KEY || '',
  healthIntervalMinute: readPositiveNumber('HEALTH_CHECK_INTERVAL_MINUTES', timings.healthCheckIntervalMinutes),
  workingHoursStart: process.env.WORKING_HOURS_START || defaults.workingHoursStart,
  workingHoursEnd: process.env.WORKING_HOURS_END || defaults.workingHoursEnd,
  minSendDelayMinutes: readPositiveNumber('MIN_SEND_DELAY_MINUTES', timings.minSendDelayMinutes),
  maxSendDelayMinutes: readPositiveNumber('MAX_SEND_DELAY_MINUTES', timings.maxSendDelayMinutes),
  pollIntervalMinutes: readPositiveNumber('POLL_INTERVAL_MINUTES', timings.pollIntervalMinutes),
  deviceCheckIntervalMinutes: readPositiveNumber('DEVICE_CHECK_INTERVAL_MINUTES', timings.deviceCheckIntervalMinutes),
  sqliteDbPath: process.env.SQLITE_DB_PATH || path.resolve(process.cwd(), 'data', 'driver.sqlite'),
});

const evoBaseUrl = `http://${config.evoHost}:${config.evoPort}`;

const failureCodes = Object.freeze({
  notInWhatsapp: 1,
  invalidGroupId: 2,
  senderPhoneUnavailable: 3,
  groupParticipantsUnavailable: 4,
  notGroupParticipant: 5,
  groupAdminOnly: 6,
  noGroupPermission: 7,
  sendFailed: 8,
});

const failureReasons = Object.freeze({
  invalidGroupId: 'Invalid group_id provided',
  senderPhoneUnavailable: 'Connected sender phone number is unavailable',
  groupParticipantsUnavailable: (groupJid) => `Could not retrieve participants for group ${groupJid}`,
  notGroupParticipant: (senderPhone, groupJid) =>
    `Connected number ${senderPhone} is not a participant of group ${groupJid}`,
  groupAdminOnly: (groupLabel, senderPhone) =>
    `Group "${groupLabel}" only allows admins to send messages and ${senderPhone} is not an admin`,
  noGroupPermission: (groupId) => `No permission to send message to group ${groupId}`,
  notOnWhatsapp: (phoneNumber) => `Number ${phoneNumber} is not registered on WhatsApp`,
});

module.exports = {
  logNames,
  defaults,
  localhostIps,
  timings,
  trackedEnvKeys,
  auditEventTypes,
  auditStatus,
  failureCodes,
  failureReasons,
  evoEndpoints,
  evoLogPatterns,
  evoCommand,
  config,
  evoBaseUrl,
};
