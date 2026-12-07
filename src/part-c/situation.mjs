export const ACTIONS = ['DEPLOY_RESOURCE', 'SURVEY_ZONE'];
export const PRIORITIES = ['NORMAL', 'HIGH'];

/**
 * @api commandIssue
 * Check whether a command matches the current resource capability and zone.
 * @param {object} command - Command action, zone and resource fields.
 * @param {object} snapshot - Validated FireWatch IncidentSnapshot.
 * @returns {string|null} First validation reason, or null when the command can proceed.
 */
export function commandIssue(command, snapshot) {
  const resource = snapshot.resources?.find(item => item.resourceId === command.resourceId);
  if (resource?.available !== true) return command.resourceId + ' is unavailable';
  if (!snapshot.zones.some(zone => zone.zoneId === command.zoneId)) {
    return command.zoneId + ' no longer exists in the incident';
  }
  if (command.actionType === 'SURVEY_ZONE' && resource.type !== 'DRONE') {
    return 'Survey requires a drone';
  }
  return null;
}

/**
 * @api evaluateSituation
 * Assess remaining commands and the impact of material changes since validation.
 * @param {object[]} commands - Commands still queued or in flight.
 * @param {object} snapshot - Latest usable FireWatch IncidentSnapshot.
 * @param {string} severity - Severity recorded at validation.
 * @returns {string|null} Interruption reason, or null if there is no material change.
 */
export function evaluateSituation(commands, snapshot, severity) {
  if (snapshot.severity !== severity) return 'Incident severity changed to ' + snapshot.severity;
  for (const command of commands) {
    const issue = commandIssue(command, snapshot);
    if (issue) return issue;
  }
  return null;
}
