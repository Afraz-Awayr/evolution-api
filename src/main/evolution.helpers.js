const {
  logNames,
  timings,
  auditEventTypes,
  auditStatus,
  failureCodes,
  failureReasons,
  evoEndpoints,
  config,
  evoBaseUrl,
} = require('./constants');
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
 * Returns an empty string if the input is empty or uses a non-group JID domain.
 * @param {string} rawGroupId
 * @returns {string}
 */
function normalizeGroupJid(rawGroupId) {
  const trimmed = String(rawGroupId || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('@')) {
    return trimmed.endsWith('@g.us') ? trimmed : '';
  }
  return `${trimmed}@g.us`;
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
      errorCode: failureCodes.invalidGroupId,
      reason: failureReasons.invalidGroupId,
    };
  }

  const normalizedSender = sanitizePhoneNumber(senderPhone);
  if (!normalizedSender) {
    return {
      canSend: false,
      isMember: false,
      isAdmin: false,
      announce: false,
      groupJid,
      errorCode: failureCodes.senderPhoneUnavailable,
      reason: failureReasons.senderPhoneUnavailable,
    };
  }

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
      errorCode: failureCodes.groupParticipantsUnavailable,
      reason: failureReasons.groupParticipantsUnavailable(groupJid),
    };
  }

  const announce = Boolean(groupInfo.announce);
  const participant = groupInfo.participants.find((p) => {
    const raw = p?.phoneNumber || p?.id || '';
    return raw.split('@')[0] === normalizedSender;
  });

  if (!participant) {
    return {
      canSend: false,
      isMember: false,
      isAdmin: false,
      announce,
      groupJid,
      subject: groupInfo.subject || null,
      errorCode: failureCodes.notGroupParticipant,
      reason: failureReasons.notGroupParticipant(senderPhone, groupJid),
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
      errorCode: failureCodes.groupAdminOnly,
      reason: failureReasons.groupAdminOnly(groupInfo.subject || groupJid, senderPhone),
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
  getLinkedDevicesCount,
  normalizeGroupJid,
  checkGroupSendPermission,
};
