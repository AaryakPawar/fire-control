import { createHash, randomUUID } from 'node:crypto';
import { validateIncidentSnapshot } from '../integrations/incident-snapshot-validator.mjs';
import { assertFireSimRequest, assertFireSimStatus } from '../integrations/firesim-contract-validator.mjs';
import { DemoFireSim, DemoFireWatch, MODES } from './demo-adapters.mjs';
import { ACTIONS, PRIORITIES, commandIssue, evaluateSituation } from './situation.mjs';

const IN_FLIGHT = new Set(['SUBMITTING', 'UNKNOWN', 'ACCEPTED', 'RUNNING']);
const FAILURE = new Set(['FAILED', 'REJECTED']);
const ACTIVE_PLAN = new Set(['EXECUTING', 'RECONCILING']);
const MAX_RECONCILIATION_FAILURES = 3;
const STATUS_ORDER = { ACCEPTED: 0, RUNNING: 1, COMPLETED: 2, REJECTED: 2, FAILED: 2 };
const OPERATOR_EVENTS = new Set(['REVISION_SAVED', 'VALIDATED', 'VALIDATION_FAILED', 'APPROVED', 'EXECUTION_STARTED', 'MOCK_SITUATION_CHANGED']);
const SIM_EVENTS = new Set(Object.keys(STATUS_ORDER));
export const DEFAULT_DEADLINES = Object.freeze({ snapshot: 750, acknowledgment: 2000, status: 1500 });

function payloadDigest(plan) {
  const payload = [plan.incidentId, plan.revision, plan.commands.map(command => [
    command.commandId, command.actionType, command.zoneId, command.resourceId, command.priority
  ])];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function withinDeadline(call, milliseconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  try {
    return await Promise.race([call(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @api WorkflowError
 * Expected operator or workflow error exposed over HTTP.
 * @property {string} message - Operator-facing explanation.
 * @property {number} status - HTTP status code.
 */
export class WorkflowError extends Error {
  /**
   * @api WorkflowError.constructor
   * Describe an expected failure at the operator API boundary.
   * @param {string} message - Operator-readable error.
   * @param {number} [status] - HTTP status, defaulting to 409.
   * @param {object} [options] - Error constructor options, including an optional cause.
   * @returns {WorkflowError} Error instance with an HTTP status.
   */
  constructor(message, status = 409, options) {
    super(message, options);
    this.status = status;
  }
}

/**
 * @api FireControl
 * Coordinates one incident, its plan revisions and external command execution.
 * @property {string} planId - Stable session plan identifier.
 * @property {object|null} plan - Current revision with commands and approval.
 * @property {object|null} snapshot - Latest usable FireWatch snapshot.
 * @property {object[]} revisions - Current and past plan revisions.
 * @property {object[]} audit - Recorded workflow events in append order.
 * @property {string|null} feedError - Live intake failure, when present.
 * @property {string|null} storageError - Checkpoint failure that pauses dispatch.
 */
export class FireControl {
  /**
   * @api FireControl.constructor
   * Create an application service and load its saved session when a checkpoint is provided.
   * @param {object} [options] - Adapter and persistence configuration.
   * @param {object} [options.watch] - FireWatch adapter implementing nextSnapshot.
   * @param {Function} [options.createSim] - FireSim adapter factory taking a scenario name.
   * @param {Checkpoint} [options.store] - Local workflow checkpoint.
   * @param {object} [options.deadlines] - Overrides for snapshot, acknowledgment, and status deadlines in milliseconds.
   * @returns {FireControl} Coordinator instance.
   */
  constructor({
    watch = new DemoFireWatch(), createSim = mode => new DemoFireSim(mode),
    store, deadlines = DEFAULT_DEADLINES, integrationMode = 'mock'
  } = {}) {
    this.watch = watch;
    this.createSim = createSim;
    this.store = store;
    this.integrationMode = integrationMode;
    this.deadlines = { ...DEFAULT_DEADLINES, ...deadlines };
    this.snapshot = null;
    this.feedError = null;
    this.storageError = null;
    this.snapshotTask = null;
    this.coordinationRunning = false;
    const saved = store?.read();
    if (saved && (saved.integrationMode ?? 'mock') !== integrationMode) {
      throw new Error('Use a separate checkpoint directory for each integration mode.');
    }
    if (saved && (typeof saved.planId !== 'string' || !Array.isArray(saved.revisions) ||
        !Array.isArray(saved.audit))) {
      throw new Error('Invalid FireControl checkpoint');
    }
    this.planId = saved?.planId ?? randomUUID();
    this.revisions = saved?.revisions ?? [];
    this.audit = saved?.audit ?? [];
    if (saved?.watchState && typeof this.watch.restore === 'function') this.watch.restore(saved.watchState);
    this.recoverExecution();
  }

  get plan() { return this.revisions.at(-1) ?? null; }

  /**
   * @api FireControl.state
   * Read the current incident, revision, prior revisions and audit history.
   * @returns {object} Serializable operator state, including any feed or storage error.
   */
  state() {
    return {
      snapshot: this.snapshot, feedError: this.feedError, storageError: this.storageError,
      integrationMode: this.integrationMode,
      planId: this.planId, plan: this.plan, revisions: this.revisions.slice(0, -1), audit: this.audit
    };
  }

  /** Recover by status lookup. Any previously executing revision requires a fresh plan to dispatch again. */
  recoverExecution() {
    if (!this.plan) return;
    const active = this.plan.commands.find(command => IN_FLIGHT.has(command.status));
    if (active) {
      if (!this.plan.simMode) throw new Error('In-flight checkpoint has no FireSim mode');
      this.sim = this.createSim(this.plan.simMode);
    }
    if (active?.status === 'SUBMITTING') {
      active.status = 'UNKNOWN';
      active.message = 'FireControl restarted before receiving a confirmed status.';
      this.record('ACK_UNKNOWN', active.message, active);
    }
    if (ACTIVE_PLAN.has(this.plan.stage)) {
      this.interrupt('FireControl restarted. Queued work is held and FireSim status is checked using the original request ID.');
    }
  }

  persist() {
    try {
      this.store?.write({
        planId: this.planId, revisions: this.revisions, audit: this.audit, integrationMode: this.integrationMode,
        watchState: this.watch.checkpoint?.()
      });
    } catch (error) {
      this.storageError = 'FireControl could not save its checkpoint. Dispatch is paused until the server restarts with writable storage.';
      throw new WorkflowError(this.storageError, 503, { cause: error });
    }
  }

  /**
   * @api FireControl.updateDemoSituation
   * Apply demo-only controls for the next FireWatch snapshot.
   * @param {object} changes - Boolean droneAvailable or elevated fields.
   * @returns {void} Updates the mock and records the action.
   */
  updateDemoSituation(changes) {
    this.requireStorage();
    if (this.integrationMode !== 'mock') throw new WorkflowError('Demo controls require mock integration mode.');
    Object.assign(this.watch, changes);
    this.record('MOCK_SITUATION_CHANGED', Object.entries(changes).map(([key, value]) => {
      if (key === 'droneAvailable') return value ? 'Drone restored' : 'Drone taken offline';
      return value ? 'Severity raised' : 'Severity restored';
    }).join('. '));
  }

  record(event, detail, command) {
    const sequence = this.audit.length + 1;
    this.audit.push({
      sequence, eventId: this.planId + ':' + sequence, at: new Date().toISOString(), event, detail,
      planId: this.planId, revision: this.plan?.revision,
      actor: OPERATOR_EVENTS.has(event) ? 'Operator' : SIM_EVENTS.has(event) ? 'FireSim' : 'FireControl',
      operator: event === 'APPROVED' ? this.plan.approval.operator : undefined,
      commandId: command?.commandId, requestId: command?.requestId,
      snapshotId: this.snapshot?.snapshotId
    });
    this.persist();
  }

  requireStorage() {
    if (this.storageError) throw new WorkflowError(this.storageError, 503);
  }

  requireRevision(revision) {
    this.requireStorage();
    if (!Number.isInteger(revision) || revision !== (this.plan?.revision ?? 0)) {
      throw new WorkflowError('The plan changed. Review the current revision before continuing.');
    }
  }

  /**
   * @api FireControl.save
   * Create the next draft revision after checking snapshot and concurrency requirements.
   * @param {number} revision - Expected current revision, or zero for the first draft.
   * @param {object[]} rows - Ordered command inputs with actionType, zoneId, resourceId and priority.
   * @returns {void} The saved revision is available through state().
   */
  save(revision, rows) {
    this.requireRevision(revision);
    if (ACTIVE_PLAN.has(this.plan?.stage) || this.plan?.commands.some(row => IN_FLIGHT.has(row.status))) {
      throw new WorkflowError('Wait for FireSim to resolve the in-flight command before revising.');
    }
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 20) {
      throw new WorkflowError('Enter between 1 and 20 commands.', 422);
    }
    if (!this.snapshot || this.feedError) throw new WorkflowError('Refresh FireWatch to obtain a usable snapshot before saving.');
    const validText = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 100;
    const fieldChecks = [
      ['actionType', value => ACTIONS.includes(value), 'action type'],
      ['priority', value => PRIORITIES.includes(value), 'priority'],
      ['zoneId', validText, 'target zone'],
      ['resourceId', validText, 'resource']
    ];
    const commands = rows.map((row, index) => {
      const invalid = fieldChecks.filter(([key, check]) => !check(row?.[key]));
      if (invalid.length) throw new WorkflowError('Command ' + (index + 1) +
        ' needs a valid ' + invalid.map(([, , name]) => name).join(', ') + '.', 422);
      const { actionType, priority, resourceId, zoneId } = row;
      return { actionType, priority, resourceId, zoneId, commandId: randomUUID(), status: 'QUEUED' };
    });
    this.revisions.push({
      revision: revision + 1, stage: 'DRAFT', commands,
      incidentId: this.plan?.incidentId ?? this.snapshot.incidentId,
      sourceSnapshotId: this.plan?.sourceSnapshotId ?? this.snapshot.snapshotId,
      draftSnapshotId: this.snapshot.snapshotId
    });
    this.record('REVISION_SAVED', commands.length + ' commands saved');
  }

  /**
   * @api FireControl.validate
   * Validate resource availability, action capabilities and affected zones.
   * @param {number} revision - Expected draft revision.
   * @returns {void} Marks the current revision Validated on success or throws a WorkflowError.
   */
  validate(revision) {
    this.requireRevision(revision);
    if (!this.plan || !['DRAFT', 'VALIDATED'].includes(this.plan.stage)) {
      throw new WorkflowError('Save a draft before validating.');
    }
    if (!this.snapshot || this.feedError) throw new WorkflowError('FireWatch snapshot unavailable.');
    const issues = this.plan.commands.flatMap((command, index) => {
      const issue = commandIssue(command, this.snapshot);
      return issue ? ['Command ' + (index + 1) + ': ' + issue] : [];
    });
    if (issues.length) {
      this.plan.stage = 'DRAFT';
      delete this.plan.validation;
      this.record('VALIDATION_FAILED', issues.join('. '));
      throw new WorkflowError(issues.join('. '), 422);
    }
    this.plan.validation = {
      snapshotId: this.snapshot.snapshotId, severity: this.snapshot.severity,
      payloadDigest: payloadDigest(this.plan), at: new Date().toISOString()
    };
    this.plan.stage = 'VALIDATED';
    this.record('VALIDATED', 'Checked against ' + this.snapshot.snapshotId);
  }

  verifySituation(commands = this.plan.commands) {
    if (this.feedError || !this.snapshot) return 'FireWatch feed unavailable';
    if (this.plan.incidentId && this.plan.incidentId !== this.snapshot.incidentId) {
      return 'The active FireWatch incident changed';
    }
    return evaluateSituation(commands, this.snapshot, this.plan.validation.severity);
  }

  /**
   * @api FireControl.approve
   * Record human approval of a validated revision.
   * @param {number} revision - Current validated revision.
   * @param {string} operator - Operator name to record.
   * @returns {void} Records the approver, timestamp and revision.
   */
  approve(revision, operator) {
    this.requireRevision(revision);
    if (this.plan?.stage !== 'VALIDATED') throw new WorkflowError('Validate this revision before approving.');
    if (typeof operator !== 'string' || !operator.trim() || operator.length > 80) {
      throw new WorkflowError('Enter an operator name (up to 80 characters).', 422);
    }
    if (this.plan.validation.payloadDigest !== payloadDigest(this.plan)) {
      throw new WorkflowError('Plan commands changed after validation. Validate the revision again.');
    }
    const issue = this.verifySituation();
    if (issue) throw new WorkflowError(issue + '. Revalidate this revision.');
    this.plan.approval = {
      revision, operator: operator.trim(), payloadDigest: this.plan.validation.payloadDigest, at: new Date().toISOString()
    };
    this.plan.stage = 'APPROVED';
    this.record('APPROVED', 'Approved by ' + this.plan.approval.operator);
  }

  /**
   * @api FireControl.start
   * Begin execution after rechecking conditions and revision approval.
   * @param {number} revision - Current approved revision.
   * @param {string} mode - Mock FireSim scenario name.
   * @returns {void} Queues execution for the coordinator cycle.
   */
  start(revision, mode) {
    this.requireRevision(revision);
    if (this.plan?.stage !== 'APPROVED') throw new WorkflowError('Approve this revision before executing.');
    if (!MODES.includes(mode) || (this.integrationMode !== 'mock' && mode !== 'success')) {
      throw new WorkflowError('Unsupported FireSim scenario for this integration mode.', 422);
    }
    const issue = this.dispatchIssue() ?? this.verifySituation();
    if (issue) {
      this.interrupt(issue);
      throw new WorkflowError(issue + '. Revise, validate and approve a new plan.');
    }
    this.sim = this.createSim(mode);
    this.plan.simMode = mode;
    this.plan.stage = 'EXECUTING';
    this.record('EXECUTION_STARTED', 'FireSim mode: ' + mode);
  }

  dispatchIssue() {
    const { approval, revision } = this.plan;
    if (approval?.revision !== revision || approval.payloadDigest !== payloadDigest(this.plan)) {
      return 'The current command payload does not match its approval. Create and approve a new revision.';
    }
    return null;
  }

  interrupt(reason, event = 'INTERRUPTED', command) {
    if (this.plan?.stage !== 'APPROVED' && !ACTIVE_PLAN.has(this.plan?.stage)) return;
    this.plan.stage = 'INTERRUPTED';
    this.plan.reason = reason;
    for (const command of this.plan.commands) {
      if (command.status === 'QUEUED') command.status = 'HELD';
    }
    this.record(event, reason, command);
  }

  pauseForReconciliation() {
    if (this.plan.stage !== 'EXECUTING') return;
    this.plan.stage = 'RECONCILING';
    this.plan.reason = 'Dispatch paused while FireControl checks the original FireSim request.';
  }

  pendingCommands() {
    return this.plan.commands.filter(row => row.status === 'QUEUED' || IN_FLIGHT.has(row.status));
  }

  /**
   * @api FireControl.refreshIncident
   * Share one intake attempt between the regular poll and operator refresh.
   * @returns {Promise<void>} Resolves after snapshot validation and situation evaluation.
   */
  refreshIncident() {
    this.requireStorage();
    if (!this.snapshotTask) {
      this.snapshotTask = this.refreshSnapshot().finally(() => { this.snapshotTask = null; });
    }
    return this.snapshotTask;
  }

  async refreshSnapshot() {
    let snapshot;
    try {
      snapshot = validateIncidentSnapshot(await withinDeadline(() => this.watch.nextSnapshot(),
        this.deadlines.snapshot, 'FireWatch snapshot deadline exceeded'));
    } catch (error) {
      const detail = error.code === 'INVALID_INCIDENT_SNAPSHOT'
        ? error.message + '. ' + error.errors.map(issue => (issue.instancePath || 'Snapshot') +
          ' ' + issue.message).join('. ')
        : error.message;
      if (this.feedError !== detail) {
        this.feedError = detail;
        this.record('FEED_LOST', detail);
      }
    }
    if (snapshot) {
      const recovered = this.feedError;
      this.snapshot = snapshot;
      this.feedError = null;
      if (recovered) this.record('FEED_RECOVERED', 'FireWatch snapshots resumed');
    }
    if (!ACTIVE_PLAN.has(this.plan?.stage)) return;
    const issue = this.verifySituation(this.pendingCommands());
    if (issue) this.interrupt(issue);
  }

  applyStatus(command, status) {
    if (!status || status.requestId !== command.requestId) {
      throw new Error('FireSim has no correlated status for this request');
    }
    assertFireSimStatus(status);
    const last = command.confirmedStatus;
    if (last && (Date.parse(status.occurredAt) < Date.parse(last.occurredAt) ||
        STATUS_ORDER[status.state] < STATUS_ORDER[last.state])) {
      throw new Error('FireSim reported an out-of-order status');
    }
    if (status.state === command.status && status.occurredAt === last?.occurredAt) return;
    command.status = status.state;
    command.message = status.message ?? 'FireSim reported ' + status.state.toLowerCase();
    command.confirmedStatus = { state: status.state, occurredAt: status.occurredAt };
    delete command.lastLookupError;
    delete command.lookupFailures;
    this.record(status.state, command.message, command);
    if (FAILURE.has(status.state)) {
      this.interrupt(command.message);
    } else if (this.plan.stage === 'RECONCILING') {
      const issue = this.verifySituation(this.pendingCommands());
      if (issue) {
        this.interrupt(issue);
        return;
      }
      this.plan.stage = 'EXECUTING';
      delete this.plan.reason;
      this.record('EXECUTION_RESUMED', 'FireSim confirmed the original request. Continuing the approved revision.', command);
    }
  }

  async reconcile(command) {
    try {
      const status = await withinDeadline(() => this.sim.poll(command.requestId), this.deadlines.status,
        'FireSim status deadline exceeded');
      this.applyStatus(command, status);
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      const report = command.lastLookupError !== error.message;
      command.lastLookupError = error.message;
      command.status = 'UNKNOWN';
      this.pauseForReconciliation();
      if (this.plan.stage === 'RECONCILING') {
        command.lookupFailures = (command.lookupFailures ?? 0) + 1;
        this.record('STATUS_UNAVAILABLE', 'Attempt ' + command.lookupFailures + ': ' + error.message, command);
        if (command.lookupFailures >= MAX_RECONCILIATION_FAILURES) {
          this.interrupt('Operator action required. FireSim could not confirm the request after three status checks.',
            'ESCALATED', command);
        }
      } else if (report) {
        this.record('STATUS_UNAVAILABLE', error.message, command);
      }
    }
  }

  async submit(command) {
    const issue = this.dispatchIssue();
    if (issue) {
      this.interrupt(issue);
      return;
    }
    const request = Object.freeze({
      requestId: randomUUID(), commandId: command.commandId, planId: this.planId,
      planRevision: this.plan.revision, incidentId: this.snapshot.incidentId,
      actionType: command.actionType, resourceId: command.resourceId,
      zoneId: command.zoneId, priority: command.priority
    });
    assertFireSimRequest(request);
    command.requestId = request.requestId;
    command.request = request;
    command.status = 'SUBMITTING';
    this.record('SUBMITTING', command.actionType + ' · ' + command.resourceId + ' · ' + command.zoneId, command);
    try {
      const status = await withinDeadline(() => this.sim.submitCommand(request), this.deadlines.acknowledgment,
        'FireSim acknowledgment deadline exceeded');
      this.applyStatus(command, status);
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      command.status = 'UNKNOWN';
      command.message = error.message;
      this.pauseForReconciliation();
      this.record('ACK_UNKNOWN', error.message, command);
    }
  }

  /**
   * @api FireControl.tick
   * Poll FireWatch and advance coordination while keeping FireSim operations serial.
   * @returns {Promise<void>} Resolves when the cycle completes or is skipped because its stage is already busy.
   */
  async tick() {
    if (this.storageError || this.snapshotTask) return;
    await this.refreshIncident();
    const plan = this.plan;
    if (!plan || this.storageError || this.coordinationRunning) return;
    this.coordinationRunning = true;
    try {
      const inFlight = plan.commands.find(command => IN_FLIGHT.has(command.status));
      if (inFlight) await this.reconcile(inFlight);
      if (plan.stage !== 'EXECUTING') return;
      if (plan.commands.every(command => command.status === 'COMPLETED')) {
        plan.stage = 'COMPLETED';
        this.record('PLAN_COMPLETED', 'All commands completed');
      } else if (!inFlight) {
        await this.submit(plan.commands.find(command => command.status === 'QUEUED'));
      }
    } finally {
      this.coordinationRunning = false;
    }
  }
}
