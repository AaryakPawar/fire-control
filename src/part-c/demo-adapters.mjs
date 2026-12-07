import { randomUUID } from 'node:crypto';
import { MockFireWatchAdapter } from '../integrations/mock-firewatch-adapter.mjs';
import { MockFireSimAdapter } from '../integrations/mock-firesim-adapter.mjs';
import { validateIncidentSnapshot } from '../integrations/incident-snapshot-validator.mjs';

export const INCIDENT_ID = 'INC-DEMO-001';
export const MODES = ['success', 'rejected', 'failed', 'lost-ack', 'unknown'];

/**
 * @api DemoFireWatch
 * Produces validated wildfire snapshots from the mock incident fixture.
 * @property {boolean} droneAvailable - Availability reported for the drone.
 * @property {boolean} elevated - Whether the next snapshot reports extreme severity.
 * @property {number} sequence - Counter within one snapshot stream.
 * @property {string} streamId - Identifier used to distinguish snapshot streams.
 */
export class DemoFireWatch extends MockFireWatchAdapter {
  sequence = 0;
  streamId = randomUUID().slice(0, 8);
  droneAvailable = true;
  elevated = false;

  /**
   * @api DemoFireWatch.checkpoint
   * Capture the demo scenario settings.
   * @returns {object} Current drone availability and severity settings.
   */
  checkpoint() {
    return { droneAvailable: this.droneAvailable, elevated: this.elevated };
  }

  /**
   * @api DemoFireWatch.restore
   * Restore saved demo scenario settings.
   * @param {object} settings - Saved droneAvailable and elevated flags.
   * @returns {void} Restores the flags for subsequent snapshots.
   */
  restore({ droneAvailable, elevated }) {
    this.droneAvailable = droneAvailable;
    this.elevated = elevated;
  }

  /**
   * @api DemoFireWatch.nextSnapshot
   * Read the fixture and produce a uniquely identified snapshot.
   * @returns {Promise<object>} Validated IncidentSnapshot.
   */
  async nextSnapshot() {
    const baseline = await this.getIncidentSnapshot(INCIDENT_ID);
    this.sequence += 1;
    return validateIncidentSnapshot({
      ...baseline,
      snapshotId: 'SNAP-' + this.streamId + '-' + this.sequence,
      observedAt: new Date().toISOString(),
      severity: this.elevated ? 'EXTREME' : baseline.severity,
      weather: { ...baseline.weather, windSpeedKph: 24 + this.sequence % 5 },
      resources: [
        ...baseline.resources.map(resource => ({ ...resource, available: true })),
        { resourceId: 'DRONE-01', type: 'DRONE', available: this.droneAvailable }
      ]
    });
  }
}

/**
 * @api DemoFireSim
 * Simulates command submission and execution backed by a mock status ledger.
 * @property {string} mode - Fault or success scenario used for submission.
 * @property {number} stepMs - Minimum elapsed time before advancing command state.
 * @property {Map} statuses - Latest mock execution status keyed by request ID.
 * @property {Map} lastTransition - Last transition clock value keyed by request ID.
 */
export class DemoFireSim extends MockFireSimAdapter {
  /**
   * @api DemoFireSim.constructor
   * Initialize a mock scenario and recover saved status when a checkpoint is supplied.
   * @param {string} mode - Success or simulated fault mode.
   * @param {Function} [clock] - Returns time in milliseconds.
   * @param {number} [stepMs] - Simulated state progression delay in milliseconds.
   * @param {Checkpoint} [store] - Optional mock ledger checkpoint.
   * @returns {DemoFireSim} Simulator instance.
   */
  constructor(mode, clock = Date.now, stepMs = 3500, store) {
    super({ scenario: ['rejected', 'failed'].includes(mode) ? mode : 'success' });
    this.mode = mode;
    this.clock = clock;
    this.stepMs = stepMs;
    this.store = store;
    const saved = store?.read();
    if (saved && (!Array.isArray(saved.statuses) || !Array.isArray(saved.lastTransition))) {
      throw new Error('Invalid FireSim checkpoint');
    }
    this.statuses = new Map(saved?.statuses);
    this.lastTransition = new Map(saved?.lastTransition);
  }

  persist() {
    this.store?.write({
      statuses: [...this.statuses],
      lastTransition: [...this.lastTransition]
    });
  }

  /**
   * @api DemoFireSim.submitCommand
   * Submit a request and save the mock receipt before returning an acknowledgment.
   * @param {object} request - CommandRequest with request and plan correlation fields.
   * @returns {Promise<object>} CommandStatus acknowledgment. The lost-ack scenario leaves the promise unresolved.
   */
  async submitCommand(request) {
    if (this.mode === 'unknown') throw new Error('Connection lost before delivery could be confirmed');
    const status = await super.submitCommand(request);
    this.lastTransition.set(request.requestId, this.clock());
    this.persist();
    // The simulator receives the request, but the response never reaches FireControl.
    if (this.mode === 'lost-ack') return new Promise(() => {});
    return status;
  }

  /**
   * @api DemoFireSim.poll
   * Read the latest simulator status and advance it when the configured interval elapsed.
   * @param {string} requestId - The existing request ID to look up.
   * @returns {Promise<object|null>} Latest CommandStatus, or null if the request is unknown.
   */
  async poll(requestId) {
    const status = await this.getCommandStatus(requestId);
    if (!status || !['ACCEPTED', 'RUNNING'].includes(status.state) ||
        this.clock() - this.lastTransition.get(requestId) < this.stepMs) return status;
    this.lastTransition.set(requestId, this.clock());
    const updated = await this.advanceCommand(requestId);
    this.persist();
    return updated;
  }
}
