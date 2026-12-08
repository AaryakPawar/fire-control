import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createOperatorControl } from './server.mjs';
import { Checkpoint } from './checkpoint.mjs';
import { FireControl } from './control.mjs';
import { DemoFireSim, DemoFireWatch } from './demo-adapters.mjs';

const engine = { actionType: 'DEPLOY_RESOURCE', zoneId: 'ZONE-001', resourceId: 'RES-001', priority: 'HIGH' };
const drone = { actionType: 'SURVEY_ZONE', zoneId: 'ZONE-002', resourceId: 'DRONE-01', priority: 'NORMAL' };

async function start(control, mode = 'success') {
  await control.tick();
  control.save(0, [engine, drone]);
  control.validate(1);
  control.approve(1, 'Demo operator');
  control.start(1, mode);
}

async function checkpoints(context) {
  const directory = await mkdtemp(join(tmpdir(), 'firecontrol-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return {
    store: new Checkpoint(join(directory, 'control.json')),
    simStore: new Checkpoint(join(directory, 'firesim.json'))
  };
}

test('FireWatch holds queued commands while the first FireSim acknowledgment is pending', async () => {
  let resolveAcknowledgment;
  let receiving;
  const received = new Promise(resolve => { receiving = resolve; });
  const control = new FireControl({
    createSim: () => ({
      submitCommand(request) {
        receiving(request.requestId);
        return new Promise(resolve => { resolveAcknowledgment = resolve; });
      }
    })
  });
  await start(control);
  const pending = control.tick();
  const requestId = await received;

  try {
    const firstSnapshot = control.snapshot.snapshotId;
    control.updateDemoSituation({ droneAvailable: false });
    await control.tick();
    assert.notEqual(control.snapshot.snapshotId, firstSnapshot);
    assert.equal(control.plan.stage, 'INTERRUPTED');
    assert.match(control.plan.reason, /DRONE-01 is unavailable/);
    assert.deepEqual(control.plan.commands.map(row => row.status), ['SUBMITTING', 'HELD']);
    assert.equal(control.plan.commands[1].requestId, undefined);
    assert.equal(control.audit.at(-1).snapshotId, control.snapshot.snapshotId);
  } finally {
    resolveAcknowledgment({ requestId, state: 'ACCEPTED', message: 'Accepted after the drone loss', occurredAt: new Date().toISOString() });
    await pending;
  }
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.equal(control.plan.commands[0].status, 'ACCEPTED');
});

test('a stalled FireWatch fetch reaches its deadline and prevents the first dispatch', async () => {
  const watch = new DemoFireWatch();
  let submissions = 0;
  const control = new FireControl({
    watch,
    createSim: () => ({ submitCommand() { submissions += 1; } }),
    deadlines: { snapshot: 30 }
  });
  await start(control);
  watch.nextSnapshot = () => new Promise(() => {});
  await control.tick();
  assert.match(control.feedError, /snapshot deadline exceeded/);
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.deepEqual(control.plan.commands.map(command => command.status), ['HELD', 'HELD']);
  assert.equal(submissions, 0);
});

test('three stalled status lookups escalate and hold later commands', async () => {
  let requestId;
  const control = new FireControl({
    createSim: () => ({
      async submitCommand(request) {
        requestId = request.requestId;
        return { requestId, state: 'ACCEPTED', message: 'Accepted', occurredAt: new Date().toISOString() };
      },
      poll() { return new Promise(() => {}); }
    }),
    deadlines: { status: 30 }
  });
  await start(control);
  await control.tick();
  await control.tick();
  assert.equal(control.plan.stage, 'RECONCILING');
  await control.tick();
  await control.tick();
  assert.equal(control.plan.stage, 'INTERRUPTED');
  assert.equal(control.plan.commands[0].requestId, requestId);
  assert.deepEqual(control.plan.commands.map(command => command.status), ['UNKNOWN', 'HELD']);
  assert.equal(control.audit.at(-1).event, 'ESCALATED');
  assert.match(control.audit.at(-2).detail, /FireSim status deadline exceeded/);
});

test('the submission checkpoint and mock receipt survive restart with no duplicate dispatch', async context => {
  const { store, simStore } = await checkpoints(context);
  let submissions = 0;
  let now = 0;
  class TrackedFireSim extends DemoFireSim {
    async submitCommand(request) {
      submissions += 1;
      const command = store.read().revisions.at(-1).commands[0];
      assert.equal(command.status, 'SUBMITTING');
      assert.deepEqual(command.request, request);
      assert.equal(Object.isFrozen(request), true);
      return super.submitCommand(request);
    }
  }
  const options = {
    store,
    createSim: mode => new TrackedFireSim(mode, () => now, 1, simStore),
    deadlines: { acknowledgment: 30 }
  };
  const original = new FireControl(options);
  await start(original, 'lost-ack');
  await original.tick();
  const [{ requestId }] = original.plan.commands;
  assert.equal(original.plan.commands[0].status, 'UNKNOWN');
  assert.equal(simStore.read().statuses[0][0], requestId);

  const restored = new FireControl(options);
  assert.equal(restored.planId, original.planId);
  assert.equal(restored.plan.approval.operator, 'Demo operator');
  assert.equal(restored.plan.stage, 'INTERRUPTED');
  assert.equal(restored.plan.commands[0].requestId, requestId);
  for (let i = 0; i < 2; i += 1) {
    now += 1;
    await restored.tick();
  }
  assert.deepEqual(restored.plan.commands.map(command => command.status), ['COMPLETED', 'HELD']);
  assert.equal(submissions, 1);
  assert.equal(restored.audit.filter(entry => entry.event === 'SUBMITTING').length, 1);
});

test('restart before a submission result holds the revision and checks the original ID', async context => {
  const { store, simStore } = await checkpoints(context);
  const original = new FireControl({
    store, createSim: mode => new DemoFireSim(mode, Date.now, 1, simStore)
  });
  await start(original);
  await original.tick();
  const saved = store.read();
  const active = saved.revisions.at(-1).commands[0];
  // The last persisted controller state immediately before receiving the acknowledgment.
  active.status = 'SUBMITTING';
  delete active.message;
  saved.audit.pop();
  store.write(saved);

  const queried = [];
  const restored = new FireControl({
    store,
    createSim: mode => {
      const adapter = new DemoFireSim(mode, Date.now, 1, simStore);
      return {
        async poll(requestId) {
          queried.push(requestId);
          return adapter.poll(requestId);
        },
        submitCommand() { assert.fail('Restart must not submit'); }
      };
    }
  });
  assert.equal(restored.plan.stage, 'INTERRUPTED');
  assert.deepEqual(restored.plan.commands.map(command => command.status), ['UNKNOWN', 'HELD']);
  await restored.tick();
  assert.deepEqual(queried, [active.requestId]);
  assert.equal(restored.plan.commands[1].requestId, undefined);
});

test('a write failure before dispatch leaves the checkpoint at the last committed state', async context => {
  const { store } = await checkpoints(context);
  let submissions = 0;
  const control = new FireControl({
    store: {
      read: () => store.read(),
      write(data) {
        if (data.audit.at(-1).event === 'SUBMITTING') throw new Error('Disk unavailable');
        store.write(data);
      }
    },
    createSim: () => ({ submitCommand() { submissions += 1; } })
  });
  await start(control);
  await assert.rejects(control.tick(), error => error.status === 503);
  assert.equal(submissions, 0);
  assert.equal(store.read().revisions.at(-1).commands[0].status, 'QUEUED');
  assert.throws(() => control.save(1, [engine]), error => error.status === 503);
  assert.match(control.state().storageError, /Dispatch is paused/);
  await control.tick();
  assert.equal(submissions, 0);
});

test('an unreadable checkpoint fails startup instead of starting a fresh incident', async context => {
  const { store } = await checkpoints(context);
  await writeFile(store.path, '{');
  assert.throws(() => new FireControl({ store }), /Cannot read checkpoint/);
});


test('configured mode requires both adapters and dispatches through the provided ports', async context => {
  const { store } = await checkpoints(context);
  const directory = dirname(store.path);
  assert.throws(() => createOperatorControl({ mode: 'real', stateDirectory: directory }), /FireWatch adapter/);
  const watch = new DemoFireWatch();
  const simulator = new DemoFireSim('success', Date.now, 0);
  const calls = [];
  const control = createOperatorControl({
    mode: 'real', stateDirectory: directory,
    realFireWatchAdapter: { getIncidentSnapshot: async id => {
      calls.push(id);
      return watch.nextSnapshot();
    } },
    realFireSimAdapter: {
      submitCommand: request => simulator.submitCommand(request),
      getCommandStatus: requestId => simulator.poll(requestId)
    }
  });
  await start(control);
  await control.tick();
  assert.equal(control.state().integrationMode, 'real');
  assert.equal(calls[0], 'INC-DEMO-001');
  assert.equal(control.plan.commands[0].status, 'ACCEPTED');
  assert.throws(() => control.updateDemoSituation({ elevated: true }), /require mock/);
  assert.throws(() => createOperatorControl({ stateDirectory: directory }), /separate checkpoint/);
});
