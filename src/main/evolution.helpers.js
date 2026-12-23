const { logNames, timings, auditEventTypes, auditStatus, evoEndpoints, config, evoBaseUrl } = require('./constants');
const { callEvoEndpointRequest, sanitizePhoneNumber } = require('./helper.functions');

function callEvoEndpoint(endpointDef, options = {}) {
  return callEvoEndpointRequest(
    evoBaseUrl,
    config.evoApiKey,
    logNames.evolution,
    timings.evoRequestTimeoutMs,
    endpointDef,
    options,
  );
}

async function waitForEvolutionApi(
  evoSpawnedAtMs,
  onLog,
  onAudit,
  maxAttempts = timings.evoWaitMaxAttempts,
  intervalMs = timings.evoWaitIntervalMs,
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await callEvoEndpoint(evoEndpoints.instance.fetchAll, { timeoutMs: timings.evoHealthCheckTimeoutMs });
      const startupMs = evoSpawnedAtMs ? Date.now() - evoSpawnedAtMs : null;
      onLog(`${logNames.evolution} is up and responding.`);
      onAudit({
        event_type: auditEventTypes.evoChild,
        event_id: config.defaultInstanceName,
        status: auditStatus.ready,
        start_time: evoSpawnedAtMs ? new Date(evoSpawnedAtMs).toISOString() : null,
        end_time: new Date().toISOString(),
        response_payload: { attempts: attempt, startupMs },
      });
      return;
    } catch {
      if (attempt === maxAttempts) {
        throw new Error(`Timed out waiting for ${logNames.evolution} at ${evoBaseUrl}`);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

/**
 * Check if a phone number exists on WhatsApp via Evolution API.
 * @param {string | number} rawNumber
 * @param {string} [instanceName]
 * @returns {Promise<{ exists: boolean, cleanedNumber: string, jid?: string }>}
 */
async function isNumberOnWhatsApp(rawNumber, instanceName = config.defaultInstanceName) {
  const cleanedNumber = sanitizePhoneNumber(rawNumber);
  if (!cleanedNumber) {
    return { exists: false, cleanedNumber: '' };
  }

  const result = await callEvoEndpoint(evoEndpoints.chat.checkWhatsappNumbers, {
    params: [instanceName],
    body: { numbers: [cleanedNumber] },
    timeoutMs: timings.evoWhatsappCheckTimeoutMs,
  });

  const match = Array.isArray(result) ? result[0] : null;
  return {
    exists: Boolean(match?.exists),
    cleanedNumber,
    jid: match?.jid,
  };
}

/**
 * Logout and delete any existing instances whose name does not match `targetInstanceName`.
 * @param {any[]} instances
 * @param {string} targetInstanceName
 * @param {(msg: string) => void} onLog
 * @param {(entry: Record<string, any>) => void} onAudit
 */
async function cleanupOtherInstances(instances, targetInstanceName, onLog, onAudit) {
  for (const entry of instances) {
    const existingName = entry?.name;
    if (!existingName || existingName === targetInstanceName) {
      continue;
    }

    onLog(`Instance "${existingName}" does not match target "${targetInstanceName}". Logging out and deleting...`);

    try {
      await callEvoEndpoint(evoEndpoints.instance.logout, {
        params: [existingName],
      });
    } catch (err) {
      onLog(`Logout note for "${existingName}": ${err.message}`);
    }

    try {
      await callEvoEndpoint(evoEndpoints.instance.delete, {
        params: [existingName],
      });
      onAudit({
        event_type: auditEventTypes.instanceManagement,
        event_id: existingName,
        status: auditStatus.deleted,
        request_payload: { deletedInstance: existingName, targetInstance: targetInstanceName },
      });
    } catch (err) {
      onLog(`Delete note for "${existingName}": ${err.message}`);
    }
  }
}

/**
 * Fetch all linked devices for the currently connected instance and attempt to
 * unlink every companion device other than the primary phone (device 0) and this session.
 * @param {string} [instanceName]
 * @param {(msg: string) => void} [onLog]
 * @param {(entry: Record<string, any>) => void} [onAudit]
 */
async function unlinkOtherDevices(instanceName = config.defaultInstanceName, onLog = () => {}, onAudit = () => {}) {
  const summary = {
    totalFound: 0,
    attempted: 0,
    removed: [],
    failed: [],
  };

  let response;
  try {
    response = await callEvoEndpoint(evoEndpoints.baileys.getUSyncDevicesWithDetails, {
      params: [instanceName],
      body: {},
    });
  } catch (err) {
    onLog(`Could not fetch linked devices for "${instanceName}": ${err.message}`);
    return summary;
  }

  const devices = Array.isArray(response) ? response : response?.devices;
  if (!Array.isArray(devices)) {
    return summary;
  }

  summary.totalFound = devices.length;
  const targets = devices.filter((device) => device.jid && !device.isPrimaryDevice && !device.isCurrentDevice);

  if (targets.length === 0) {
    onLog(`No other linked companion devices found for "${instanceName}".`);
    return summary;
  }

  onLog(`Found ${targets.length} other linked device(s) for "${instanceName}". Attempting to unlink...`);

  for (const device of targets) {
    summary.attempted += 1;
    try {
      const result = await callEvoEndpoint(evoEndpoints.baileys.removeLinkedDevice, {
        params: [instanceName],
        body: { deviceJid: device.jid },
      });
      if (result?.success) {
        summary.removed.push(device.jid);
        onLog(`Unlinked device ${device.jid}.`);
      } else {
        summary.failed.push({ jid: device.jid, error: result?.message || 'Rejected by WhatsApp' });
        onLog(`Could not unlink device ${device.jid}: ${result?.message || 'Rejected by WhatsApp'}`);
      }
    } catch (err) {
      summary.failed.push({ jid: device.jid, error: err.message });
      onLog(`Failed to unlink device ${device.jid}: ${err.message}`);
    }
  }

  onAudit({
    event_type: auditEventTypes.instanceManagement,
    event_id: instanceName,
    status: summary.failed.length === 0 ? auditStatus.deleted : auditStatus.failed,
    request_payload: { action: 'unlink_other_devices', instanceName },
    response_payload: summary,
  });

  return summary;
}

/**
 * Fetch linked devices for `senderPhone` via `/baileys/getUSyncDevices/:instanceName`.
 * @param {string} [instanceName]
 * @param {string | null} [senderPhone]
 * @param {(msg: string) => void} [onLog]
 * @returns {Promise<{ count: number, devices: any[] } | null>}
 */
async function getLinkedDevicesCount(instanceName = config.defaultInstanceName, senderPhone = null, onLog = () => {}) {
  if (!senderPhone) return null;

  try {
    const devices = await callEvoEndpoint(evoEndpoints.baileys.getUSyncDevices, {
      params: [instanceName],
      body: {
        jids: [`${senderPhone}@s.whatsapp.net`],
        useCache: false,
        ignoreZeroDevices: false,
      },
    });
    if (!Array.isArray(devices)) {
      return null;
    }
    return { count: devices.length, devices };
  } catch (err) {
    onLog(`Could not check linked devices for "${instanceName}": ${err.message}`);
    return null;
  }
}

/**
 * Normalize a group ID into a WhatsApp group JID (`<id>@g.us`).
 * @param {string} rawGroupId
 * @returns {string}
 */
function normalizeGroupJid(rawGroupId) {
  const trimmed = String(rawGroupId || '').trim();
  if (!trimmed) return '';
  return trimmed.includes('@') ? trimmed : `${trimmed}@g.us`;
}

/**
 * Extract phone/user digits from a JID string (ignoring `:device` suffix).
 * @param {string | undefined | null} jid
 * @returns {string}
 */
function extractJidUser(jid) {
  if (typeof jid !== 'string' || !jid.trim()) return '';
  return jid.split('@')[0].split(':')[0].replace(/[^\d]/g, '');
}

/**
 * Fetch group info via `/group/findGroupInfos/:instanceName` and verify that
 * `senderPhone` is a member and has permission to send messages in the group.
 * @param {string} rawGroupId
 * @param {string | null} senderPhone
 * @param {string} [instanceName]
 */
async function checkGroupSendPermission(rawGroupId, senderPhone, instanceName = config.defaultInstanceName) {
  const groupJid = normalizeGroupJid(rawGroupId);
  if (!groupJid) {
    return {
      canSend: false,
      isMember: false,
      isAdmin: false,
      announce: false,
      groupJid: '',
      reason: 'Invalid group_id provided',
    };
  }

  const normalizedSender = sanitizePhoneNumber(senderPhone);
  const groupInfo = await callEvoEndpoint(evoEndpoints.group.findGroupInfos, {
    params: [instanceName],
    query: { groupJid },
  });

  if (!groupInfo || !Array.isArray(groupInfo.participants)) {
    return {
      canSend: false,
      isMember: false,
      isAdmin: false,
      announce: false,
      groupJid,
      reason: `Could not retrieve participants for group ${groupJid}`,
      groupInfo,
    };
  }

  const announce = Boolean(groupInfo.announce);
  const participant = groupInfo.participants.find((p) => {
    const idUser = extractJidUser(p?.id);
    const phoneUser = extractJidUser(p?.phoneNumber);
    const jidUser = extractJidUser(p?.jid);
    return normalizedSender && (idUser === normalizedSender || phoneUser === normalizedSender || jidUser === normalizedSender);
  });

  if (!participant) {
    return {
      canSend: false,
      isMember: false,
      isAdmin: false,
      announce,
      groupJid,
      subject: groupInfo.subject || null,
      reason: `Connected number ${senderPhone} is not a participant of group ${groupJid}`,
    };
  }

  const isAdmin = participant.admin === 'admin' || participant.admin === 'superadmin';
  if (announce && !isAdmin) {
    return {
      canSend: false,
      isMember: true,
      isAdmin: false,
      announce: true,
      groupJid,
      subject: groupInfo.subject || null,
      reason: `Group "${groupInfo.subject || groupJid}" only allows admins to send messages and ${senderPhone} is not an admin`,
    };
  }

  return {
    canSend: true,
    isMember: true,
    isAdmin,
    announce,
    groupJid,
    subject: groupInfo.subject || null,
  };
}

module.exports = {
  callEvoEndpoint,
  waitForEvolutionApi,
  isNumberOnWhatsApp,
  cleanupOtherInstances,
  unlinkOtherDevices,
  getLinkedDevicesCount,
  normalizeGroupJid,
  checkGroupSendPermission,
};
