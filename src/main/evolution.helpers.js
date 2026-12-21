const {
  logNames,
  timings,
  auditEventTypes,
  auditStatus,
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

module.exports = {
  callEvoEndpoint,
  waitForEvolutionApi,
  isNumberOnWhatsApp,
  cleanupOtherInstances,
};
