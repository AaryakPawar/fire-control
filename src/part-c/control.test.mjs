import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { FireControl } from './control.mjs';
import { DemoFireSim } from './demo-adapters.mjs';
import { createOperatorServer } from './server.mjs';

const engine = { actionType: 'DEPLOY_RESOURCE', zoneId: 'ZONE-001', resourceId: 'RES-001', priority: 'HIGH' };
const drone = { actionType: 'SURVEY_ZONE', zoneId: 'ZONE-002', resourceId: 'DRONE-01', priority: 'NORMAL' };

async function fixture() {
  let now = 0;
  const requests = [];
  const lookups = [];
  class ObservedSim extends DemoFireSim {
    async submitCommand(request) {
      requests.push(request);
      return super.submitCommand(request);
    }
    async poll(requestId) {
      lookups.push(requestId);
      return super.poll(requestId);
    }
  }
  const control = new FireControl({
    createSim: mode => new ObservedSim(mode, () => now, 10),
    deadlines: { acknowledgment: 30 }
  });
  await control.tick();
  return {
    control, requests, lookups,
    tick: () => { now += 10; return control.tick(); }
  };
}

function execute(control, mode = 'success', commands = [engine, drone]) {
  control.save(0, commands);
  control.validate(1);
  control.approve(1, 'Demo operator');
  control.start(1, mode);
}

const statuses = control => control.plan.commands.map(command => command.status);

test('tracks two commands serially from approval through completion', async () => {
  const { control, tick, requests } = await fixture();
  const before = control.snapshot.snapshotId;
  execute(control);
  await tick();
  assert.notEqual(control.snapshot.snapshotId, before);
  assert.deepEqual(statuses(control), ['ACCEPTED', 'QUEUED']);
  await tick();
  assert.deepEqual(statuses(control), ['RUNNING', 'QUEUED']);
  await tick();
  assert.deepEqual(statuses(control), ['COMPLETED', 'QUEUED']);
  await tick();
  await tick();
  await tick();
  assert.equal(control.plan.stage, 'COMPLETED');
  assert.deepEqual(statuses(control), ['COMPLETED', 'COMPLETED']);
  assert.equal(new Set(requests.map(request => request.requestId)).size, 2);
  assert.ok(requests.every(request => request.planRevision === control.plan.approval.revision));
  assert.equal(control.audit.at(-1).event, 'PLAN_COMPLETED');
});

test('editing invalidates approval, and stale edits and transitions are refused', async () => {
  const { control } = await fixture();
  control.save(0, [engine]);
  control.validate(1);
  control.approve(1, 'Operator');
  control.save(1, [drone]);
  assert.equal(control.state().revisions[0].approval.revision, 1);
  assert.equal(control.plan.approval, undefined);
  assert.throws(() => control.start(1, 'success'), /plan changed/);
  assert.throws(() => control.save(1, [engine]), /plan changed/);
  assert.throws(() => control.start(2, 'success'), /Approve/);
  assert.throws(() => control.approve(2, 'Operator'), /Validate/);
});

test('validates availability, action capability and incident zones', async () => {
  const { control, tick } = await fixture();
  control.watch.droneAvailable = false;
  await tick();
  control.save(0, [drone, { ...drone, resourceId: 'RES-001' }, { ...engine, zoneId: 'OTHER' }]);
  assert.throws(() => control.validate(1), /DRONE-01 is unavailable.*Survey requires a drone.*OTHER no longer exists/);
  assert.equal(control.plan.stage, 'DRAFT');
  assert.equal(control.audit.at(-1).event, 'VALIDATION_FAILED');
});

test('interrupts on drone loss, tracks the in-flight command, and completes an approved replan', async () => {
  const { control, tick, requests } = await fixture();
  execute(control);
  await tick();
  control.watch.droneAvailable = false;
  await tick();
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.match(control.plan.reason, /DRONE-01 is unavailable/);
  assert.deepEqual(statuses(control), ['RUNNING', 'HELD']);
  assert.throws(() => control.save(1, [engine]), /in-flight/);
  await tick();
  assert.deepEqual(statuses(control), ['COMPLETED', 'HELD']);
  assert.equal(requests.length, 1);
  assert.equal(control.plan.commands[1].requestId, undefined);
  control.save(1, [{ ...engine, zoneId: 'ZONE-002' }]);
  control.validate(2);
  control.approve(2, 'Demo operator');
  control.start(2, 'success');
  await tick();
  await tick();
  await tick();
  assert.equal(control.plan.stage, 'COMPLETED');
  assert.deepEqual(requests.map(request => [request.planRevision, request.resourceId]), [[1, 'RES-001'], [2, 'RES-001']]);
  assert.deepEqual(control.state().revisions[0].commands.map(row => row.status), ['COMPLETED', 'HELD']);
});

test('pauses at the acknowledgment deadline and resumes the original approval after status is confirmed', async () => {
  const { control, tick, requests, lookups } = await fixture();
  execute(control, 'lost-ack');
  const approval = structuredClone(control.plan.approval);
  await tick();
  assert.equal(control.plan.stage, 'RECONCILING');
  assert.deepEqual(statuses(control), ['UNKNOWN', 'QUEUED']);
  assert.equal(requests.length, 1);
  await tick();
  assert.equal(control.plan.stage, 'EXECUTING');
  assert.deepEqual(statuses(control), ['RUNNING', 'QUEUED']);
  await tick();
  assert.deepEqual(statuses(control), ['COMPLETED', 'QUEUED']);
  assert.deepEqual(lookups, [requests[0].requestId, requests[0].requestId]);
  await tick();
  assert.equal(requests.length, 2);
  await tick();
  await tick();
  assert.equal(control.plan.stage, 'COMPLETED');
  assert.deepEqual(control.plan.approval, approval);
  assert.equal(control.audit.filter(entry => entry.event === 'SUBMITTING').length, 2);
  assert.equal(control.audit.filter(entry => entry.event === 'EXECUTION_RESUMED').length, 2);
  assert.ok(control.audit.some(entry => entry.event === 'ACK_UNKNOWN' && entry.requestId === requests[0].requestId));
});

test('escalates after three unanswered status checks and never resumes automatically after escalation', async () => {
  const { control, tick, requests, lookups } = await fixture();
  execute(control, 'unknown');
  await tick();
  await tick();
  await tick();
  assert.equal(control.plan.stage, 'RECONCILING');
  await tick();
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.match(control.plan.reason, /Operator action required/);
  assert.deepEqual(statuses(control), ['UNKNOWN', 'HELD']);
  assert.equal(requests.length, 1);
  assert.deepEqual(lookups, Array(3).fill(requests[0].requestId));
  assert.equal(control.audit.filter(entry => entry.event === 'ESCALATED').length, 1);
  assert.throws(() => control.save(1, [engine]), /in-flight/);
  control.sim.poll = async requestId => ({ requestId, state: 'COMPLETED', message: 'Late confirmation', occurredAt: new Date().toISOString() });
  await tick();
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.deepEqual(statuses(control), ['COMPLETED', 'HELD']);
  assert.equal(requests.length, 1);
});

test('a drone loss during reconciliation prevents automatic resumption even after status returns', async () => {
  const { control, tick, requests } = await fixture();
  execute(control, 'lost-ack');
  await tick();
  assert.equal(control.plan.stage, 'RECONCILING');
  control.watch.droneAvailable = false;
  await tick();
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.match(control.plan.reason, /DRONE-01 is unavailable/);
  await tick();
  assert.deepEqual(statuses(control), ['COMPLETED', 'HELD']);
  assert.equal(requests.length, 1);
  assert.equal(control.audit.filter(entry => entry.event === 'EXECUTION_RESUMED').length, 0);
});

for (const [mode, terminal] of [['rejected', 'REJECTED'], ['failed', 'FAILED']]) {
  test('halts later commands when FireSim reports ' + terminal, async () => {
    const { control, tick, requests } = await fixture();
    execute(control, mode);
    await tick();
    await tick();
    await tick();
    assert.equal(control.plan.stage, 'INTERRUPTED');
    assert.deepEqual(statuses(control), [terminal, 'HELD']);
    assert.equal(requests.length, 1);
  });
}

test('refuses dispatch after material changes to an approved plan', async () => {
  const { control, tick, requests } = await fixture();
  control.save(0, [engine]);
  control.validate(1);
  control.approve(1, 'Operator');
  control.watch.elevated = true;
  await tick();
  assert.throws(() => control.start(1, 'success'), /severity changed/);
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.equal(requests.length, 0);
});

test('overlapping ticks cannot submit duplicate requests', async () => {
  const { control, tick, requests } = await fixture();
  execute(control);
  await Promise.all([tick(), tick(), tick()]);
  assert.equal(requests.length, 1);
});

test('HTTP interface serves the console and enforces revision, JSON and demo inputs', async () => {
  const { control } = await fixture();
  const server = createOperatorServer(control);
  function call(method, url, body, type = 'application/json') {
    const content = typeof body === 'string' ? body : JSON.stringify(body);
    const request = Object.assign(Readable.from(content ? [content] : []), {
      method, url, headers: { 'content-type': type }
    });
    return new Promise(resolve => {
      const response = {
        writeHead(status, headers) { Object.assign(this, { status, headers }); },
        end(data) { resolve({ status: this.status, data: data.toString(), headers: this.headers }); }
      };
      server.emit('request', request, response);
    });
  }
  assert.match((await call('GET', '/')).data, /FireControl/);
  const before = JSON.parse((await call('GET', '/api/state')).data);
  const refreshed = await call('POST', '/api/incident/refresh', {});
  assert.equal(refreshed.status, 200);
  assert.notEqual(JSON.parse(refreshed.data).snapshot.snapshotId, before.snapshot.snapshotId);
  assert.equal((await call('POST', '/api/plan/save', { revision: 0, commands: [engine] })).status, 200);
  assert.equal((await call('POST', '/api/plan/validate', { revision: 0 })).status, 409);
  assert.equal((await call('POST', '/api/plan/validate', '{')).status, 400);
  assert.equal((await call('POST', '/api/plan/validate', '{}', 'text/plain')).status, 415);
  assert.equal((await call('POST', '/api/demo/situation', { droneAvailable: 'false' })).status, 422);
  assert.equal((await call('POST', '/api/demo/situation', { droneAvailable: false })).status, 200);
  assert.equal((await call('GET', '/other')).status, 404);
});

test('rejects absent or malformed FireWatch data and recovers on operator refresh', async () => {
  const { control } = await fixture();
  const original = control.snapshot;
  const normal = control.watch.nextSnapshot.bind(control.watch);
  control.watch.nextSnapshot = async () => ({ incidentId: original.incidentId });
  await control.refreshIncident();
  assert.equal(control.snapshot.snapshotId, original.snapshotId);
  assert.match(control.feedError, /Invalid FireWatch IncidentSnapshot/);
  assert.throws(() => control.save(0, [engine]), /usable snapshot/);
  control.watch.nextSnapshot = normal;
  await control.refreshIncident();
  assert.equal(control.feedError, null);
  assert.notEqual(control.snapshot.snapshotId, original.snapshotId);
  control.save(0, [engine]);
  const plannedOn = control.snapshot.snapshotId;
  await control.refreshIncident();
  control.save(1, [drone]);
  assert.equal(control.plan.sourceSnapshotId, plannedOn);
  assert.equal(control.plan.draftSnapshotId, control.snapshot.snapshotId);
});

test('identifies the affected command and missing fields without changing the saved draft', async () => {
  const { control } = await fixture();
  control.save(0, [engine]);
  assert.throws(() => control.save(1, [engine, { ...drone, zoneId: '', priority: 'urgent' }]),
    /Command 2 needs a valid priority, target zone/);
  assert.equal(control.plan.revision, 1);
  assert.equal(control.plan.commands.length, 1);
});

test('an older FireSim status cannot replace the latest confirmed state or resume dispatch', async () => {
  const { control, tick, requests } = await fixture();
  execute(control);
  await tick();
  await tick();
  const command = control.plan.commands[0];
  const known = { ...command.confirmedStatus };
  assert.equal(known.state, 'RUNNING');
  control.sim.poll = async requestId => ({ requestId, state: 'ACCEPTED', occurredAt: known.occurredAt });
  await tick();
  assert.equal(control.plan.stage, 'RECONCILING');
  assert.equal(command.status, 'UNKNOWN');
  assert.deepEqual(command.confirmedStatus, known);
  assert.match(command.lastLookupError, /out-of-order/);
  assert.equal(requests.length, 1);
});

test('an explicit rejection permits another submission only through a newly approved revision', async () => {
  const { control, tick, requests } = await fixture();
  execute(control, 'rejected', [engine]);
  await tick();
  assert.equal(control.plan.commands[0].status, 'REJECTED');
  control.save(1, [engine]);
  control.validate(2);
  assert.throws(() => control.start(2, 'success'), /Approve/);
  control.approve(2, 'Retry reviewer');
  control.start(2, 'success');
  await tick();
  assert.equal(control.plan.commands[0].status, 'ACCEPTED');
  assert.deepEqual(requests.map(request => request.planRevision), [1, 2]);
  assert.notEqual(requests[0].requestId, requests[1].requestId);
  const approvals = control.audit.filter(entry => entry.event === 'APPROVED');
  assert.equal(approvals[1].operator, 'Retry reviewer');
  assert.ok(control.audit.every(entry => entry.planId === control.planId && entry.eventId));
  assert.equal(new Set(control.audit.map(entry => entry.eventId)).size, control.audit.length);
  const accepted = control.audit.find(entry => entry.event === 'ACCEPTED');
  assert.equal(accepted.actor, 'FireSim');
  assert.equal(accepted.commandId, requests[1].commandId);
});

test('rechecks the exact approved payload immediately before the adapter call', async () => {
  const { control, tick, requests } = await fixture();
  execute(control);
  control.plan.commands[0].priority = 'NORMAL';
  await tick();
  assert.equal(requests.length, 0);
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.match(control.plan.reason, /does not match its approval/);
  assert.deepEqual(statuses(control), ['HELD', 'HELD']);
});

test('a payload change after validation requires fresh validation before approval', async () => {
  const { control } = await fixture();
  control.save(0, [engine]);
  control.validate(1);
  control.plan.commands[0].priority = 'NORMAL';
  assert.throws(() => control.approve(1, 'Demo operator'), /changed after validation/);
  control.validate(1);
  control.approve(1, 'Demo operator');
  assert.equal(control.plan.approval.payloadDigest, control.plan.validation.payloadDigest);
});

test('rejects a correlated FireSim acknowledgment that violates the runtime schema', async () => {
  const control = new FireControl({
    createSim: () => ({
      async submitCommand(request) {
        return { requestId: request.requestId, state: 'ACCEPTED', occurredAt: '2026-12-08' };
      }
    })
  });
  await control.tick();
  execute(control);
  await control.tick();
  assert.deepEqual(statuses(control), ['UNKNOWN', 'QUEUED']);
  assert.equal(control.plan.stage, 'RECONCILING');
  assert.match(control.plan.commands[0].message, /Invalid FireSim command status/);
});
