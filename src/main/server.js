if (process.env.EVO_INTERNAL_MODE === '1') {
  process.env.SERVER_PORT = String(process.env.EVO_PORT || 4545);
  require('../../dist/main.js');
  return;
}

const { spawn } = require('node:child_process');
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

const {
  logNames,
  localhostIps,
  defaults,
  timings,
  trackedEnvKeys,
  auditEventTypes,
  auditStatus,
  failureCodes,
  failureReasons,
  evoEndpoints,
  evoCommand,
  config,
} = require('./constants');
const {
  createLogger,
  safeSaveAuditLog: safeSaveAuditLogHelper,
  getDailyQuotaFromEnv,
  minutesToMs,
  parseMinutesOfDay,
  timingSafeEquals,
  normalizeInstanceList,
  getConnectionState,
  isConnectedState,
  isLoggedOutOrDisconnectedState,
  extractSenderPhone,
  calculateTypingDelay,
  isWithinWorkingHours,
  getSendDelayMs,
  getAppHeaders,
  postToApp,
  createEvoLogPipe,
  normalizeSqliteEnvUri,
  promptQrScanInShell,
  getDriverDeviceInfo,
} = require('./helper.functions');
const {
  callEvoEndpoint,
  waitForEvolutionApi,
  isNumberOnWhatsApp,
  cleanupOtherInstances,
  getLinkedDevicesCount,
  checkGroupSendPermission,
} = require('./evolution.helpers');

/** @type {import('node:child_process').ChildProcess | null} */
let evoChild = null;
let evoSpawnedAtMs = 0;
let shuttingDown = false;
let crashRecorded = false;
const serverStartTime = new Date().toISOString();
/** @type {NodeJS.Timeout | null} */
let healthTimer = null;
/** @type {NodeJS.Timeout | null} */
let stateWatchTimer = null;
let isWatchingState = false;
/** @type {NodeJS.Timeout | null} */
let loopTimer = null;
/** @type {NodeJS.Timeout | null} */
let deviceCheckTimer = null;
let hasOtherLinkedDevices = false;
let quotaExhaustedStoppedLoop = false;
let quotaState = {
  dailyQuota: null,
  consumedQuota: 0,
  overrideQuota: false,
  lastSyncedAt: null,
};
/** @type {string | null} */
let currentSenderPhone = null;
/** @type {string | null} */
let currentInstanceId = null;
/** @type {string | null} */
let lastKnownSenderPhone = null;
let lastConnectionState = null;
let pendingQrRescan = false;
let lastWorkingHoursState = null;
let lastLoopPausedForDisconnect = false;
let consecutiveHealthPostFailures = 0;
let consecutiveStatusPostFailures = 0;
const authFailureAuditByIp = new Map();
let isInstanceReady = false;
let isRecoveringInstance = false;

const log = createLogger(logNames.server);

function safeSaveAuditLog(entry) {
  safeSaveAuditLogHelper(saveAuditLog, entry, log);
}

function getQuotaStatus(senderPhone = currentSenderPhone) {
  if (quotaState.dailyQuota !== null) {
    const remaining = Math.max(0, quotaState.dailyQuota - quotaState.consumedQuota);
    return {
      dailyQuota: quotaState.dailyQuota,
      sentCount: quotaState.consumedQuota,
      remaining,
      overrideQuota: quotaState.overrideQuota,
      source: 'app',
    };
  }
  return getDbQuotaStatus(getDailyQuotaFromEnv(), getTodayDateString(), senderPhone);
}

function canSendWithQuota(quota) {
  if (quotaState.overrideQuota === true) return true;
  return quota.sentCount < quota.dailyQuota;
}

/**
 * Update in-memory quota state from an app API response.
 * Keeps previous values on missing/invalid fields so transient errors never toggle override.
 * @param {any} rawPayload
 */
function applyAppQuotaState(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object') return;
  const source = rawPayload.data && typeof rawPayload.data === 'object' ? rawPayload.data : rawPayload;

  const hasDaily = source.daily_quota !== undefined && Number.isFinite(Number(source.daily_quota));
  const hasConsumed = source.consumed_quota !== undefined && Number.isFinite(Number(source.consumed_quota));
  const hasOverride = typeof source.override_quota === 'boolean';

  if (!hasDaily && !hasConsumed && !hasOverride) return;

  const prevOverride = quotaState.overrideQuota;
  if (hasDaily) quotaState.dailyQuota = Math.max(0, Math.floor(Number(source.daily_quota)));
  if (hasConsumed) quotaState.consumedQuota = Math.max(0, Math.floor(Number(source.consumed_quota)));
  if (hasOverride) quotaState.overrideQuota = source.override_quota;
  quotaState.lastSyncedAt = new Date().toISOString();

  const effectiveQuota = getQuotaStatus(currentSenderPhone);
  const allowed = canSendWithQuota(effectiveQuota);

  if (prevOverride && !quotaState.overrideQuota && !allowed) {
    stopNotificationLoopForQuota(effectiveQuota, currentSenderPhone);
  } else if (quotaExhaustedStoppedLoop && allowed && isInstanceReady && currentSenderPhone && !hasOtherLinkedDevices) {
    log(
      `Quota available from app (sent=${effectiveQuota.sentCount}, daily=${effectiveQuota.dailyQuota}, override=${quotaState.overrideQuota}). Resuming notification loop...`,
    );
    quotaExhaustedStoppedLoop = false;
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    if (!loopTimer) {
      startNotificationLoop();
    }
  }
}

function startEvolutionApiProcess(commandSpec = evoCommand) {
  log(
    `Starting ${logNames.evolution} on ${config.evoHost}:${config.evoPort} -> ${commandSpec.cmd} ${commandSpec.args.join(' ')}`,
  );

  const childEnv = { ...process.env };
  delete childEnv.PKG_EXECPATH;
  normalizeSqliteEnvUri(childEnv, process.cwd(), log);
  evoSpawnedAtMs = Date.now();

  evoChild = spawn(commandSpec.cmd, commandSpec.args, {
    cwd: process.cwd(),
    stdio: ['inherit', 'pipe', 'pipe'],
    env: {
      ...childEnv,
      EVO_INTERNAL_MODE: '1',
      SERVER_PORT: String(config.evoPort),
    },
    windowsHide: true,
    shell: false,
  });

  safeSaveAuditLog({
    event_type: auditEventTypes.evoChild,
    event_id: config.defaultInstanceName,
    status: auditStatus.started,
    start_time: new Date(evoSpawnedAtMs).toISOString(),
    request_payload: { host: config.evoHost, port: config.evoPort, logMode: config.evoLogMode },
  });

  if (evoChild.stdout) {
    evoChild.stdout.on('data', createEvoLogPipe(process.stdout, logNames.evolution, config.evoLogMode));
  }

  if (evoChild.stderr) {
    evoChild.stderr.on('data', (chunk) => {
      process.stderr.write(`[${logNames.evolution}:ERR] ${chunk.toString()}`);
    });
  }

  evoChild.on('exit', (code, signal) => {
    log(`${logNames.evolution} process exited (code=${code}, signal=${signal})`);
    safeSaveAuditLog({
      event_type: auditEventTypes.evoChild,
      event_id: config.defaultInstanceName,
      status: auditStatus.exited,
      start_time: evoSpawnedAtMs ? new Date(evoSpawnedAtMs).toISOString() : null,
      end_time: new Date().toISOString(),
      response_payload: { code, signal, shuttingDown },
    });
    if (!shuttingDown) {
      recordCrashAndExit(
        new Error(`${logNames.evolution} process exited unexpectedly (code=${code}, signal=${signal})`),
        code || 1,
        { source: 'evoChild', code, signal },
      );
    }
  });
}

/**
 * Request a fresh QR code for an existing or logged-out instance so the user can scan and resume.
 * @param {string} [instanceName]
 * @param {string} [reason]
 */
async function requestQrReconnection(instanceName = config.defaultInstanceName, reason = 'logout') {
  if (shuttingDown || isRecoveringInstance) return false;
  isRecoveringInstance = true;
  isInstanceReady = false;
  const previousPhone = currentSenderPhone || lastKnownSenderPhone;
  currentSenderPhone = null;
  pendingQrRescan = true;

  const startedAt = new Date().toISOString();
  log(`Instance "${instanceName}" entered "${reason}" state. Requesting fresh QR code for rescan...`);

  safeSaveAuditLog({
    event_type: auditEventTypes.connection,
    event_id: instanceName,
    status: auditStatus.logout,
    start_time: startedAt,
    request_payload: { instanceName, reason, sender_phone: null, previous_phone: previousPhone },
  });

  try {
    await callEvoEndpoint(evoEndpoints.instance.connect, {
      params: [instanceName],
    });
    safeSaveAuditLog({
      event_type: auditEventTypes.connection,
      event_id: instanceName,
      status: auditStatus.qrRequested,
      start_time: startedAt,
      end_time: new Date().toISOString(),
      request_payload: { action: 'connect', instanceName, reason, previous_phone: previousPhone },
    });
    promptQrScanInShell(instanceName, true, log);
    return true;
  } catch (connectErr) {
    log(`Connect request for "${instanceName}" failed (${connectErr.message}). Recreating instance for QR scan...`);

    try {
      await callEvoEndpoint(evoEndpoints.instance.delete, {
        params: [instanceName],
      });
    } catch {
      // Ignore if instance was already removed on logout
    }

    try {
      await callEvoEndpoint(evoEndpoints.instance.create, {
        body: {
          instanceName,
          qrcode: true,
          integration: defaults.evoIntegration,
        },
      });
      safeSaveAuditLog({
        event_type: auditEventTypes.instanceManagement,
        event_id: instanceName,
        status: auditStatus.recreated,
        start_time: startedAt,
        end_time: new Date().toISOString(),
        request_payload: { action: 'recreate_for_qr', instanceName, reason, previous_phone: previousPhone },
      });
      promptQrScanInShell(instanceName, true, log);
      return true;
    } catch (createErr) {
      log(`Failed to recreate instance "${instanceName}" for QR rescan: ${createErr.message}`);
      safeSaveAuditLog({
        event_type: auditEventTypes.server,
        event_id: instanceName,
        status: auditStatus.failed,
        start_time: startedAt,
        end_time: new Date().toISOString(),
        request_payload: { action: 'qr_reconnection', instanceName, reason, previous_phone: previousPhone },
        response_payload: { error: createErr.message, connectError: connectErr.message },
      });
      return false;
    }
  } finally {
    isRecoveringInstance = false;
  }
}

async function bootstrapWhatsAppInstance(instanceName = config.defaultInstanceName) {
  log(`Checking existing WhatsApp instances for target "${instanceName}"...`);
  const rawInstances = await callEvoEndpoint(evoEndpoints.instance.fetchAll);
  const list = normalizeInstanceList(rawInstances);

  await cleanupOtherInstances(list, instanceName, log, safeSaveAuditLog);

  const matchingEntry = list.find((entry) => entry?.name === instanceName) || null;

  if (!matchingEntry) {
    isInstanceReady = false;
    pendingQrRescan = true;
    log(`Instance "${instanceName}" does not exist. Creating "${instanceName}"...`);
    const created = await callEvoEndpoint(evoEndpoints.instance.create, {
      body: {
        instanceName,
        qrcode: true,
        integration: defaults.evoIntegration,
      },
    });
    currentInstanceId = created?.instance?.instanceId || created?.instance?.id || created?.id || null;

    promptQrScanInShell(instanceName, false, log);
    return;
  }

  const activeName = matchingEntry.name;
  currentInstanceId = matchingEntry.id || matchingEntry.instanceId || null;
  const phone = extractSenderPhone(matchingEntry);
  if (phone) {
    currentSenderPhone = phone;
    lastKnownSenderPhone = phone;
  }

  log(`Target instance "${activeName}" found. Checking connection state...`);

  await new Promise((resolve) => setTimeout(resolve, timings.evoStartupSettleDelayMs));

  let statePayload = null;
  try {
    statePayload = await callEvoEndpoint(evoEndpoints.instance.connectionState, {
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
async function getInstanceHealth(instanceName = config.defaultInstanceName, options = {}) {
  const { autoRecover = true, source = 'poll' } = options;
  let connectionState = 'error';

  try {
    const rawInstances = await callEvoEndpoint(evoEndpoints.instance.fetchAll, {
      timeoutMs: timings.evoHealthCheckTimeoutMs,
    });
    const list = normalizeInstanceList(rawInstances);
    const matching = list.find((entry) => entry?.name === instanceName) || null;

    if (!matching) {
      currentSenderPhone = null;
      currentInstanceId = null;
      connectionState = 'logout';
      isInstanceReady = false;
      if (lastConnectionState !== connectionState) {
        safeSaveAuditLog({
          event_type: auditEventTypes.connection,
          event_id: instanceName,
          status: auditStatus.transition,
          request_payload: {
            from: lastConnectionState,
            to: connectionState,
            source,
            sender_phone: null,
            previous_phone: lastKnownSenderPhone,
          },
        });
        lastConnectionState = connectionState;
      }
      if (autoRecover) {
        await requestQrReconnection(instanceName, 'instance_missing');
      }
      return {
        phoneNumber: currentSenderPhone,
        connectionState,
      };
    }

    currentInstanceId = matching.id || matching.instanceId || currentInstanceId;
    const phone = extractSenderPhone(matching);
    const statePayload = await callEvoEndpoint(evoEndpoints.instance.connectionState, {
      params: [instanceName],
      timeoutMs: timings.evoHealthCheckTimeoutMs,
    });
    connectionState = getConnectionState(statePayload) || matching?.connectionStatus || 'unknown';

    if (lastConnectionState !== connectionState) {
      safeSaveAuditLog({
        event_type: auditEventTypes.connection,
        event_id: instanceName,
        status: auditStatus.transition,
        request_payload: {
          from: lastConnectionState,
          to: connectionState,
          source,
          sender_phone: phone || currentSenderPhone,
          previous_phone: lastKnownSenderPhone,
        },
      });
      lastConnectionState = connectionState;
    }

    if (isConnectedState(connectionState)) {
      const wasReady = isInstanceReady;
      const previousPhone = currentSenderPhone;
      if (phone) {
        currentSenderPhone = phone;
        if (lastKnownSenderPhone && lastKnownSenderPhone !== phone) {
          safeSaveAuditLog({
            event_type: auditEventTypes.connection,
            event_id: instanceName,
            status: auditStatus.phoneChanged,
            request_payload: {
              sender_phone: phone,
              previous_phone: lastKnownSenderPhone,
              source,
            },
          });
        }
        lastKnownSenderPhone = phone;
      }

      if (pendingQrRescan && currentSenderPhone) {
        pendingQrRescan = false;
        safeSaveAuditLog({
          event_type: auditEventTypes.connection,
          event_id: instanceName,
          status: auditStatus.qrRescanned,
          request_payload: {
            sender_phone: currentSenderPhone,
            previous_phone: lastKnownSenderPhone,
            source,
          },
        });
      }

      isInstanceReady = Boolean(currentSenderPhone);

      if (isInstanceReady && (!wasReady || previousPhone !== currentSenderPhone)) {
        log(
          `Instance "${instanceName}" is connected (phone=${currentSenderPhone}). Checking linked devices and quota...`,
        );
        if (lastLoopPausedForDisconnect) {
          lastLoopPausedForDisconnect = false;
          safeSaveAuditLog({
            event_type: auditEventTypes.loop,
            event_id: instanceName,
            status: auditStatus.resumed,
            request_payload: { reason: 'connected', sender_phone: currentSenderPhone },
          });
        }
        if (!shuttingDown && config.appHealthUrl) {
          await sendHealthToApp({ phoneNumber: currentSenderPhone, connectionState });
        }
        if (!shuttingDown && config.appNotificationUrl) {
          const devicesOk = await checkLinkedDevicesAndSync(instanceName);
          if (devicesOk) {
            const nextQuota = getQuotaStatus(currentSenderPhone);
            if (canSendWithQuota(nextQuota)) {
              if (quotaExhaustedStoppedLoop) {
                log(
                  `Quota available for ${currentSenderPhone} (${nextQuota.sentCount}/${nextQuota.dailyQuota}). Resuming notification loop...`,
                );
                safeSaveAuditLog({
                  event_type: auditEventTypes.quota,
                  event_id: currentSenderPhone,
                  status: auditStatus.quotaResumed,
                  request_payload: { phoneNumber: currentSenderPhone, ...nextQuota },
                });
                quotaExhaustedStoppedLoop = false;
              }
              if (healthTimer) {
                clearInterval(healthTimer);
                healthTimer = null;
              }
              if (!loopTimer) {
                startNotificationLoop();
              }
            } else {
              stopNotificationLoopForQuota(nextQuota, currentSenderPhone);
            }
          }
        }
      }
    } else if (isLoggedOutOrDisconnectedState(connectionState)) {
      isInstanceReady = false;
      currentSenderPhone = null;
      stopNotificationLoopForDisconnect(connectionState);
      if (autoRecover) {
        await requestQrReconnection(instanceName, connectionState);
      }
    } else {
      isInstanceReady = false;
      stopNotificationLoopForDisconnect(connectionState);
    }
  } catch {
    connectionState = 'error';
  }

  return {
    phoneNumber: currentSenderPhone,
    connectionState,
  };
}

async function sendHealthToApp(health) {
  if (!config.appHealthUrl) return health;
  if (!isInstanceReady || !currentSenderPhone || !isConnectedState(health?.connectionState)) {
    log(
      `Skipping health push to app because instance is not connected and ready (state=${health?.connectionState}, sender=${currentSenderPhone}).`,
    );
    return health;
  }

  const deviceInfo = getDriverDeviceInfo(currentInstanceId || config.defaultInstanceName);
  const payload = {
    device_name: deviceInfo.device_name,
    device_model: deviceInfo.device_model,
    ip_address: deviceInfo.ip_address,
    domain_type: 0,
    domain_id: 0,
    status: isConnectedState(health?.connectionState) ? 10 : 0,
  };

  try {
    const res = await postToApp(
      config.appHealthUrl,
      payload,
      config.appApiKey,
      currentSenderPhone,
      timings.appHealthPostTimeoutMs,
      currentInstanceId ? { 'x-instance-id': currentInstanceId } : {},
    );
    log(`Pushed health (phone=${health.phoneNumber}, state=${health.connectionState}) -> HTTP ${res.status}`);
    if (res.ok) {
      consecutiveHealthPostFailures = 0;
      const rawText = await res.text();
      if (rawText) {
        try {
          applyAppQuotaState(JSON.parse(rawText));
        } catch {
          // Ignore non-JSON health response
        }
      }
    } else {
      consecutiveHealthPostFailures += 1;
      safeSaveAuditLog({
        event_type: auditEventTypes.appIntegration,
        event_id: 'health_post',
        status: auditStatus.failed,
        request_payload: { url: config.appHealthUrl, ...payload },
        response_payload: { httpStatus: res.status, consecutiveFailures: consecutiveHealthPostFailures },
      });
    }
  } catch (err) {
    consecutiveHealthPostFailures += 1;
    log(`Failed to push health to app: ${err.message}`);
    safeSaveAuditLog({
      event_type: auditEventTypes.appIntegration,
      event_id: 'health_post',
      status: auditStatus.failed,
      request_payload: { url: config.appHealthUrl, ...payload },
      response_payload: { error: err.message, consecutiveFailures: consecutiveHealthPostFailures },
    });
  }

  return health;
}

/**
 * Push phoneNumber and connectionState to the app health webhook only when connected and ready.
 * Also re-enables the notification loop if daily quota is no longer exhausted (new day or quota raised).
 */
async function pushHealthToApp() {
  const health = await getInstanceHealth(config.defaultInstanceName, { autoRecover: true });
  return sendHealthToApp(health);
}

async function startHealthReporter() {
  if (!config.appHealthUrl) {
    log('APP_HEALTH_URL not set; startup health push is disabled.');
    return;
  }
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  if (!isInstanceReady || !currentSenderPhone) {
    log('WhatsApp instance is not connected and ready; deferring health push until connected.');
    return;
  }

  log(`Sending one-time startup health push -> ${config.appHealthUrl}`);
  await pushHealthToApp();
}

/**
 * Poll only the local Evolution API connection state every 5s so logout/QR scans
 * are detected quickly even when Evolution webhooks are disabled.
 * Does NOT call the external app while disconnected.
 */
function startInstanceStateWatcher(intervalMs = 5000) {
  if (stateWatchTimer) {
    clearInterval(stateWatchTimer);
    stateWatchTimer = null;
  }
  stateWatchTimer = setInterval(async () => {
    if (shuttingDown || isWatchingState || isRecoveringInstance) return;
    isWatchingState = true;
    try {
      await getInstanceHealth(config.defaultInstanceName, { autoRecover: true, source: 'watcher' });
    } finally {
      isWatchingState = false;
    }
  }, intervalMs);
  log(`Started local instance state watcher (interval=${intervalMs / 1000}s).`);
}

/**
 * GET request to appNotificationUrl to fetch 1 pending notification.
 * Includes the next notification check timestamp considering working hours, quota, and send delay.
 * Expected response: { phone_number, text, notifications_id, notifications_persons_id } (or wrapped in .data).
 * @param {string | null} nextCheckAt
 */
async function requestSingleNotificationFromApp(nextCheckAt) {
  const url = new URL(config.appNotificationUrl);
  if (nextCheckAt) {
    url.searchParams.set('next_check_at', nextCheckAt);
  }

  const res = await fetch(url.toString(), {
    method: 'GET',
    headers: getAppHeaders(
      config.appApiKey,
      currentSenderPhone,
      currentInstanceId ? { 'x-instance-id': currentInstanceId } : {},
    ),
    signal: AbortSignal.timeout(timings.appNotificationGetTimeoutMs),
  });

  log(`Requested notification (${url}) from app -> HTTP ${res.status}`);

  if (!res.ok) {
    safeSaveAuditLog({
      event_type: auditEventTypes.appIntegration,
      event_id: 'notification_get',
      status: auditStatus.failed,
      request_payload: { url: config.appNotificationUrl },
      response_payload: { httpStatus: res.status },
    });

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
  applyAppQuotaState(parsed);
  const item = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  const { group_id, phone_number } = item;
  if (!item.text || (!group_id && !phone_number)) return null;

  return {
    number: phone_number,
    group_id: group_id,
    text: String(item.text),
    notifications_id: item.notifications_id ?? null,
    notifications_persons_id: item.notifications_persons_id ?? null,
  };
}

/**
 * Send message result (sent or failed) to config.appNotificationUrl.
 * @param {{ notifications_id: any, notifications_persons_id: any, sent_at: string, status: 'sent' | 'failed', reason?: string, error?: string }} payload
 */
async function reportNotificationStatusToApp(payload) {
  if (!config.appNotificationUrl) return;

  try {
    const appPayload = {
      notifications_id: payload.notifications_id ?? null,
      notifications_persons_id: payload.notifications_persons_id ?? null,
      status: payload.status === 'sent' || payload.status === 10 ? 10 : 0,
      sent_at: payload.sent_at || new Date().toISOString(),
      reason: payload.reason ?? payload.error ?? null,
      group_id: payload.group_id ?? null,
      ...(payload.receiver_phone_number ? { receiver_phone_number: payload.receiver_phone_number } : {}),
      ...(payload.not_on_whatsapp !== undefined && typeof payload.not_on_whatsapp === 'boolean'
        ? { not_on_whatsapp: payload.not_on_whatsapp }
        : {}),
      ...(payload.error_code !== undefined && payload.error_code !== null ? { error_code: payload.error_code } : {}),
    };
    const res = await postToApp(
      config.appNotificationUrl,
      appPayload,
      config.appApiKey,
      currentSenderPhone,
      timings.appStatusPostTimeoutMs,
      currentInstanceId ? { 'x-instance-id': currentInstanceId } : {},
    );
    log(`Reported status "${payload.status}" to app -> HTTP ${res.status}`);
    if (res.ok) {
      consecutiveStatusPostFailures = 0;
    } else {
      consecutiveStatusPostFailures += 1;
      safeSaveAuditLog({
        event_type: auditEventTypes.appIntegration,
        event_id: payload.notifications_id ?? 'status_post',
        status: auditStatus.failed,
        request_payload: { url: config.appNotificationUrl, ...payload },
        response_payload: { httpStatus: res.status, consecutiveFailures: consecutiveStatusPostFailures },
      });
    }
  } catch (err) {
    consecutiveStatusPostFailures += 1;
    log(`Failed to report status to app: ${err.message}`);
    safeSaveAuditLog({
      event_type: auditEventTypes.appIntegration,
      event_id: payload.notifications_id ?? 'status_post',
      status: auditStatus.failed,
      request_payload: { url: config.appNotificationUrl, ...payload },
      response_payload: { error: err.message, consecutiveFailures: consecutiveStatusPostFailures },
    });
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
  notOnWhatsapp = false,
  errorCode = null,
}) {
  const previousFailures = getPreviousFailedAudits(notification.notifications_id, defaults.previousFailuresLimit);

  saveNotificationLog({
    notifications_id: notification.notifications_id,
    notifications_persons_id: notification.notifications_persons_id,
    sender_phone_number: currentSenderPhone || 'unknown',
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
    ...(notification.group_id ? { group_id: notification.group_id } : { receiver_phone_number: notification.number }),
    sent_at: endTime,
    status: 'failed',
    reason,
    error: reason,
    ...(notOnWhatsapp ? { not_on_whatsapp: true } : {}),
    ...(errorCode !== null && errorCode !== undefined ? { error_code: errorCode } : {}),
  });
}

/**
 * @param {number} ms
 */
function scheduleNextLoopTick(ms) {
  if (shuttingDown || quotaExhaustedStoppedLoop || hasOtherLinkedDevices) return;
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(() => {
    runNotificationPullCycle();
  }, ms);
}

function clearDeviceCheckTimer() {
  if (deviceCheckTimer) {
    clearTimeout(deviceCheckTimer);
    deviceCheckTimer = null;
  }
}

function scheduleNextDeviceCheck(instanceName = config.defaultInstanceName) {
  clearDeviceCheckTimer();
  if (shuttingDown || !isInstanceReady || !currentSenderPhone) return;
  const intervalMs = minutesToMs(config.deviceCheckIntervalMinutes);
  deviceCheckTimer = setTimeout(() => {
    checkLinkedDevicesAndSync(instanceName);
  }, intervalMs);
}

/**
 * Checks `/baileys/getUSyncDevices/:instanceName`.
 * If more than 1 device is returned (primary phone + others), pauses notification GET API calls
 * and schedules another check in `DEVICE_CHECK_INTERVAL_MINUTES`.
 * Returns true if safe to run notifications, false otherwise.
 */
async function checkLinkedDevicesAndSync(instanceName = config.defaultInstanceName) {
  if (!isInstanceReady || !currentSenderPhone) return false;

  const result = await getLinkedDevicesCount(instanceName, currentSenderPhone, log);
  if (!result) {
    scheduleNextDeviceCheck(instanceName);
    return !hasOtherLinkedDevices;
  }

  if (result.count > 1) {
    const wasAlreadyPaused = hasOtherLinkedDevices;
    hasOtherLinkedDevices = true;
    if (loopTimer) {
      clearTimeout(loopTimer);
      loopTimer = null;
    }
    log(
      `You need to logout from other devices for the driver to work (${result.count} devices detected). Pausing notifications; re-checking in ${config.deviceCheckIntervalMinutes}m.`,
    );
    if (!wasAlreadyPaused) {
      safeSaveAuditLog({
        event_type: auditEventTypes.loop,
        event_id: instanceName,
        status: auditStatus.paused,
        request_payload: {
          reason: 'other_devices_linked',
          deviceCount: result.count,
          sender_phone: currentSenderPhone,
        },
      });
    }
    scheduleNextDeviceCheck(instanceName);
    return false;
  }

  clearDeviceCheckTimer();
  if (hasOtherLinkedDevices) {
    hasOtherLinkedDevices = false;
    log('Only 1 device is linked now. Resuming notification loop...');
    safeSaveAuditLog({
      event_type: auditEventTypes.loop,
      event_id: instanceName,
      status: auditStatus.resumed,
      request_payload: { reason: 'single_device_only', sender_phone: currentSenderPhone },
    });
    if (!shuttingDown && config.appNotificationUrl && !loopTimer) {
      startNotificationLoop();
    }
  }
  return true;
}

function stopNotificationLoopForDisconnect(connectionState = 'disconnected') {
  clearDeviceCheckTimer();
  hasOtherLinkedDevices = false;
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
  if (!lastLoopPausedForDisconnect) {
    safeSaveAuditLog({
      event_type: auditEventTypes.loop,
      event_id: config.defaultInstanceName,
      status: auditStatus.paused,
      request_payload: {
        reason: 'disconnected',
        connectionState,
        sender_phone: currentSenderPhone,
        previous_phone: lastKnownSenderPhone,
      },
    });
    lastLoopPausedForDisconnect = true;
    log(
      `WhatsApp instance "${config.defaultInstanceName}" not ready (state=${connectionState}). Stopping notification loop until connected.`,
    );
  }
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
  if (config.appHealthUrl && !healthTimer) {
    const intervalMs = minutesToMs(config.healthIntervalMinute);
    log(`Starting periodic health checks every ${config.healthIntervalMinute}m while notification loop is stopped.`);
    healthTimer = setInterval(() => {
      if (shuttingDown || !isInstanceReady || !currentSenderPhone) return;
      sendHealthToApp({ phoneNumber: currentSenderPhone, connectionState: 'open' }).catch(() => {});
    }, intervalMs);
  }
  safeSaveAuditLog({
    event_type: auditEventTypes.quota,
    event_id: phoneNumber,
    status: auditStatus.quotaReached,
    request_payload: { phoneNumber, ...quota },
  });
}

async function runNotificationPullCycle() {
  if (shuttingDown || quotaExhaustedStoppedLoop || hasOtherLinkedDevices) return;

  const idleWaitMs = minutesToMs(config.pollIntervalMinutes);
  const nextSendDelayMs = getSendDelayMs(config.minSendDelayMinutes, config.maxSendDelayMinutes);

  try {
    if (!config.appNotificationUrl) {
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    const health = await getInstanceHealth(config.defaultInstanceName, { autoRecover: true });
    if (!isConnectedState(health.connectionState) || !currentSenderPhone) {
      isInstanceReady = false;
      stopNotificationLoopForDisconnect(health.connectionState);
      return;
    }

    if (lastLoopPausedForDisconnect) {
      lastLoopPausedForDisconnect = false;
      safeSaveAuditLog({
        event_type: auditEventTypes.loop,
        event_id: config.defaultInstanceName,
        status: auditStatus.resumed,
        request_payload: { reason: 'connected', sender_phone: currentSenderPhone },
      });
    }

    const quota = getQuotaStatus();
    if (!canSendWithQuota(quota)) {
      stopNotificationLoopForQuota(quota);
      return;
    }

    const withinWorkingHours = isWithinWorkingHours(
      config.workingHoursStart,
      config.workingHoursEnd,
      timings.maxTypingDelayMs,
    );
    if (lastWorkingHoursState !== withinWorkingHours) {
      safeSaveAuditLog({
        event_type: auditEventTypes.loop,
        event_id: 'working_hours',
        status: withinWorkingHours ? auditStatus.resumed : auditStatus.paused,
        request_payload: {
          withinWorkingHours,
          workingHoursStart: config.workingHoursStart,
          workingHoursEnd: config.workingHoursEnd,
        },
      });
      lastWorkingHoursState = withinWorkingHours;
    }

    if (!withinWorkingHours) {
      log(
        `Outside working hours (${config.workingHoursStart} - ${config.workingHoursEnd}). Waiting ${config.pollIntervalMinutes}m.`,
      );
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    const devicesOk = await checkLinkedDevicesAndSync(config.defaultInstanceName);
    if (!devicesOk) {
      return;
    }

    const nextCheckWithinWorkingHours = isWithinWorkingHours(
      config.workingHoursStart,
      config.workingHoursEnd,
      nextSendDelayMs + timings.maxTypingDelayMs,
    );

    const nextDelayMs = quota.remaining > 1 ? (nextCheckWithinWorkingHours ? nextSendDelayMs : idleWaitMs) : null;
    const nextCheckAt = nextDelayMs !== null ? new Date(Date.now() + nextDelayMs).toISOString() : null;

    const notification = await requestSingleNotificationFromApp(nextCheckAt);
    if (!notification) {
      log(`No pending notification returned. Checking again in ${config.pollIntervalMinutes}m.`);
      scheduleNextLoopTick(idleWaitMs);
      return;
    }

    log(`Notification received for ${notification.number}. Checking WhatsApp & sending immediately...`);

    const activeQuota = getQuotaStatus();
    const startTime = new Date().toISOString();
    const requestPayload = {
      source: 'pull_loop',
      instanceName: config.defaultInstanceName,
      sender_phone_number: currentSenderPhone,
      recipient_phone_number: notification.number,
      group_id: notification.group_id ?? null,
      notifications_id: notification.notifications_id,
      notifications_persons_id: notification.notifications_persons_id,
      text: notification.text,
    };

    try {
      let targetRecipient = null;
      let preCheckMeta = {};

      if (notification.group_id) {
        const perm = await checkGroupSendPermission(
          notification.group_id,
          currentSenderPhone,
          config.defaultInstanceName,
        );
        preCheckMeta = { groupPermission: perm };
        if (!perm.canSend) {
          const reason = perm.reason || failureReasons.noGroupPermission(notification.group_id);
          log(reason);

          await recordFailedNotification({
            notification,
            quota: activeQuota,
            startTime,
            endTime: new Date().toISOString(),
            reason,
            requestPayload,
            extraResponse: preCheckMeta,
            errorCode: perm.errorCode || failureCodes.noGroupPermission,
          });
        } else {
          targetRecipient = perm.groupJid;
        }
      } else {
        const check = await isNumberOnWhatsApp(notification.number, config.defaultInstanceName);
        preCheckMeta = { whatsappCheck: check };
        if (!check.exists) {
          const reason = failureReasons.notOnWhatsapp(notification.number);
          log(reason);

          await recordFailedNotification({
            notification,
            quota: activeQuota,
            startTime,
            endTime: new Date().toISOString(),
            reason,
            requestPayload,
            extraResponse: preCheckMeta,
            notOnWhatsapp: true,
            errorCode: failureCodes.notInWhatsapp,
          });
        } else {
          targetRecipient = check.cleanedNumber;
        }
      }

      if (targetRecipient) {
        const typingDelayMs = calculateTypingDelay(notification.text);
        const evoResult = await callEvoEndpoint(evoEndpoints.message.sendText, {
          params: [config.defaultInstanceName],
          body: {
            number: targetRecipient,
            text: notification.text,
            delay: typingDelayMs,
          },
        });

        const endTime = new Date().toISOString();
        const quotaLeftAfterSend = Math.max(0, activeQuota.remaining - 1);

        saveNotificationLog({
          notifications_id: notification.notifications_id,
          notifications_persons_id: notification.notifications_persons_id,
          sender_phone_number: currentSenderPhone,
          recipient_phone_number: targetRecipient,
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
            recipient_phone_number: targetRecipient,
          },
          response_payload: {
            ...preCheckMeta,
            evoResult,
            quotaAfterSend: getQuotaStatus(),
          },
        });

        const afterQuota = getQuotaStatus();
        log(`Sent notification to ${targetRecipient}. Quota: ${afterQuota.sentCount}/${afterQuota.dailyQuota}`);

        await reportNotificationStatusToApp({
          notifications_id: notification.notifications_id,
          notifications_persons_id: notification.notifications_persons_id,
          ...(notification.group_id ? { group_id: targetRecipient } : { receiver_phone_number: targetRecipient }),
          sent_at: endTime,
          status: 'sent',
        });

        if (quotaState.dailyQuota !== null) {
          quotaState.consumedQuota += 1;
        }
        const postSendQuota = getQuotaStatus();
        if (!canSendWithQuota(postSendQuota)) {
          stopNotificationLoopForQuota(postSendQuota);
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
        errorCode: failureCodes.sendFailed,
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
  if (!config.appNotificationUrl) {
    log('APP_NOTIFICATION_URL not set; automatic notification pull loop is disabled.');
    return;
  }
  if (!isInstanceReady || !currentSenderPhone) {
    log('WhatsApp instance is not connected and ready; deferring notification loop until connected.');
    return;
  }
  if (hasOtherLinkedDevices) {
    log('You need to logout from other devices for the driver to work; notification loop remains paused.');
    return;
  }
  if (currentSenderPhone) {
    const quota = getQuotaStatus();
    if (!canSendWithQuota(quota)) {
      stopNotificationLoopForQuota(quota);
      return;
    }
  }
  quotaExhaustedStoppedLoop = false;
  if (loopTimer) {
    return;
  }
  const initialDelayMs = getSendDelayMs(config.minSendDelayMinutes, config.maxSendDelayMinutes);
  log(
    `Starting notification loop (working hours ${config.workingHoursStart}-${config.workingHoursEnd}, delay ${config.minSendDelayMinutes}-${config.maxSendDelayMinutes}m). First check in ${Math.round(initialDelayMs / 1000)}s.`,
  );
  scheduleNextLoopTick(initialDelayMs);
}

async function handleEvoWebhook(body) {
  const event = String(body?.event || '')
    .toLowerCase()
    .replace(/_/g, '.');
  const instance = body?.instance;
  if (instance !== config.defaultInstanceName) return;

  if (event === 'connection.update') {
    const { state, statusReason } = body.data || {};
    if (isConnectedState(state)) {
      await getInstanceHealth(instance, { autoRecover: false, source: 'webhook' });
      return;
    }
    if (statusReason === 401 || (isLoggedOutOrDisconnectedState(state) && state !== 'close')) {
      const verified = await getInstanceHealth(instance, { autoRecover: false, source: 'webhook' });
      if (!isConnectedState(verified.connectionState)) {
        await requestQrReconnection(instance, `webhook_${state}_${statusReason ?? ''}`);
      }
    }
  } else if (event === 'logout.instance') {
    const verified = await getInstanceHealth(instance, { autoRecover: false, source: 'webhook' });
    if (!isConnectedState(verified.connectionState)) {
      await requestQrReconnection(instance, event);
    }
  }
}

function startExpressDriver() {
  const app = express();
  app.use(express.json({ limit: defaults.jsonBodyLimit }));

  app.post('/api/driver/evo-webhook', (req, res) => {
    const ip = req.socket.remoteAddress || '';
    const isLocal = localhostIps.includes(ip);
    if (
      !isLocal ||
      !config.evoWebhookToken ||
      !timingSafeEquals(String(req.query.token || ''), config.evoWebhookToken)
    ) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    res.status(200).json({ ok: true });
    handleEvoWebhook(req.body).catch((err) => log(`evo-webhook error: ${err.message}`));
  });

  // Middleware: verify incoming API key
  app.use((req, res, next) => {
    if (!config.driverApiKey) {
      return res.status(500).json({ error: 'DRIVER_API_KEY is not configured' });
    }

    const headerKey = req.header('x-api-key') || (req.header('authorization') || '').replace(/^Bearer\s+/i, '').trim();

    if (!headerKey || !timingSafeEquals(headerKey, config.driverApiKey)) {
      const ip = req.socket.remoteAddress || 'unknown';
      const nowMs = Date.now();
      const rec = authFailureAuditByIp.get(ip) || { count: 0, lastAuditAt: 0 };
      rec.count += 1;
      if (rec.count >= 3 && nowMs - rec.lastAuditAt >= timings.authFailAuditWindowMs) {
        rec.lastAuditAt = nowMs;
        safeSaveAuditLog({
          event_type: auditEventTypes.driverApi,
          event_id: ip,
          status: auditStatus.unauthorized,
          request_payload: { ip, path: req.originalUrl, method: req.method, count: rec.count },
        });
      }
      authFailureAuditByIp.set(ip, rec);
      return res.status(401).json({ error: 'Unauthorized' });
    }

    return next();
  });

  // Health API: returns phoneNumber and connectionState
  app.get('/api/driver/health', async (_req, res) => {
    const health = await getInstanceHealth(config.defaultInstanceName, { autoRecover: false });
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

  app.listen(config.driverPort, () => {
    log(`Express driver server listening on port ${config.driverPort}`);
  });
}

function clearTimersAndChild() {
  if (healthTimer) clearInterval(healthTimer);
  if (stateWatchTimer) clearInterval(stateWatchTimer);
  if (deviceCheckTimer) clearTimeout(deviceCheckTimer);
  if (loopTimer) clearTimeout(loopTimer);
  healthTimer = null;
  stateWatchTimer = null;
  deviceCheckTimer = null;
  loopTimer = null;

  if (evoChild && !evoChild.killed) {
    log(`Terminating ${logNames.evolution} child process...`);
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
    event_type: auditEventTypes.server,
    event_id: null,
    status: auditStatus.crashed,
    start_time: serverStartTime,
    end_time: new Date().toISOString(),
    request_payload: {
      pid: process.pid,
      driverPort: config.driverPort,
      defaultInstanceName: config.defaultInstanceName,
      ...extraRequest,
    },
    response_payload: {
      error: message,
      stack,
    },
  });

  closeSqliteDatabase();
  setTimeout(() => process.exit(exitCode), timings.shutdownExitDelayMs);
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
      event_type: auditEventTypes.server,
      event_id: null,
      status: auditStatus.stopped,
      start_time: serverStartTime,
      end_time: new Date().toISOString(),
      request_payload: {
        pid: process.pid,
        driverPort: config.driverPort,
        exitCode: code,
      },
      response_payload: {
        cleanShutdown: true,
      },
    });
  }

  closeSqliteDatabase();
  setTimeout(() => process.exit(code), timings.shutdownExitDelayMs);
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
      dbPath: config.sqliteDbPath,
      trackedEnvKeys: trackedEnvKeys,
      onLog: log,
    });

    if (parseMinutesOfDay(config.workingHoursStart) === null || parseMinutesOfDay(config.workingHoursEnd) === null) {
      log(
        `Invalid workingHoursStart/END ("${config.workingHoursStart}" - "${config.workingHoursEnd}"); working hours check will default to always open.`,
      );
      safeSaveAuditLog({
        event_type: auditEventTypes.config,
        event_id: 'working_hours',
        status: auditStatus.invalid,
        request_payload: {
          workingHoursStart: config.workingHoursStart,
          workingHoursEnd: config.workingHoursEnd,
        },
      });
    }

    safeSaveAuditLog({
      event_type: auditEventTypes.server,
      event_id: null,
      status: auditStatus.started,
      start_time: serverStartTime,
      end_time: null,
      request_payload: {
        pid: process.pid,
        driverPort: config.driverPort,
        evoHost: config.evoHost,
        evoPort: config.evoPort,
        defaultInstanceName: config.defaultInstanceName,
      },
      response_payload: null,
    });

    startEvolutionApiProcess(evoCommand);
    await waitForEvolutionApi(evoSpawnedAtMs, log, safeSaveAuditLog);
    await bootstrapWhatsAppInstance(config.defaultInstanceName);
    startExpressDriver();
    await startHealthReporter();
    if (isInstanceReady && currentSenderPhone) {
      const devicesOk = await checkLinkedDevicesAndSync(config.defaultInstanceName);
      if (devicesOk) {
        startNotificationLoop();
      }
    } else {
      startNotificationLoop();
    }
    startInstanceStateWatcher();
  } catch (err) {
    log(`Fatal startup error: ${(err && err.message) || err}`);
    recordCrashAndExit(err, 1, { trigger: 'startup' });
  }
})();
