import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FireControl, WorkflowError } from './control.mjs';
import { Checkpoint } from './checkpoint.mjs';
import { DemoFireSim, INCIDENT_ID } from './demo-adapters.mjs';
import { createIntegrationAdapters } from '../integrations/adapter-factory.mjs';

const publicFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/operator.css': ['operator.css', 'text/css']
};

/** HTTP operations shared by the request router and API reference generator. */
export const operations = {
  'GET /api/state': ['Read the incident, plan and audit log.', '', control => control.state()],
  'POST /api/incident/refresh': ['Request a fresh FireWatch snapshot and evaluate the active plan.',
    '{}', control => control.refreshIncident()],
  'POST /api/plan/save': ['Save a new immutable command revision as a draft.',
    '{ revision, commands: [{ actionType, resourceId, zoneId, priority }] }',
    (control, body) => control.save(body.revision, body.commands)],
  'POST /api/plan/validate': ['Validate the current revision against the current FireWatch snapshot.',
    '{ revision }', (control, body) => control.validate(body.revision)],
  'POST /api/plan/approve': ['Record an approval for the current validated revision.',
    '{ revision, operator }', (control, body) => control.approve(body.revision, body.operator)],
  'POST /api/plan/start': ['Start serial dispatch of the approved revision.',
    '{ revision, mode }', (control, body) => control.start(body.revision, body.mode)],
  'POST /api/demo/situation': ['Change mock FireWatch conditions. The next poll publishes the change.',
    '{ droneAvailable?: boolean, elevated?: boolean }', (control, body) => {
      const keys = Object.keys(body);
      if (!keys.length || keys.some(key => !['droneAvailable', 'elevated'].includes(key) || typeof body[key] !== 'boolean')) {
        throw new WorkflowError('Supply droneAvailable or elevated as a boolean.', 422);
      }
      control.updateDemoSituation(body);
    }]
};

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new WorkflowError('Use application/json.', 415);
  }
  let content = '';
  for await (const chunk of request) {
    content += chunk;
    if (content.length > 32_768) throw new WorkflowError('Request body too large.', 413);
  }
  try {
    const payload = JSON.parse(content);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
    return payload;
  } catch {
    throw new WorkflowError('Expected a JSON object.', 400);
  }
}

/**
 * @api createOperatorServer
 * Serve the operator console and HTTP API from a single local socket.
 * @param {FireControl} control - Application service for this incident session.
 * @returns {http.Server} HTTP server ready to listen on a caller-selected address and port.
 */
export function createOperatorServer(control) {
  return createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://localhost');
      const operation = operations[request.method + ' ' + pathname];
      if (operation) {
        const body = request.method === 'POST' ? await readBody(request) : undefined;
        const result = await operation[2](control, body);
        return json(response, 200, result ?? control.state());
      }
      if (request.method === 'GET' && Object.hasOwn(publicFiles, pathname)) {
        const [name, type] = publicFiles[pathname];
        const data = await readFile(new URL('../../public/' + name, import.meta.url));
        response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        return response.end(data);
      }
      json(response, 404, { error: 'Route not found.' });
    } catch (error) {
      if (error instanceof WorkflowError) {
        if (error.cause) console.error(error.cause);
        return json(response, error.status, { error: error.message });
      }
      console.error(error);
      json(response, 500, { error: 'Internal server error. Check the server output.' });
    }
  });
}

/**
 * @api createOperatorControl
 * Configure the operator workflow with local simulation adapters or an explicitly supplied normalized integration pair.
 * @param {object} options - Adapter mode, checkpoint directory, incident ID and optional injected adapters.
 * @returns {FireControl} Configured operator workflow.
 */
export function createOperatorControl({
  mode = 'mock', stateDirectory = '.firecontrol', incidentId = INCIDENT_ID,
  realFireWatchAdapter, realFireSimAdapter
} = {}) {
  const store = new Checkpoint(join(stateDirectory, 'control.json'));
  if (mode === 'mock') {
    const simulator = new Checkpoint(join(stateDirectory, 'firesim.json'));
    return new FireControl({ store, createSim: scenario => new DemoFireSim(scenario, Date.now, 3500, simulator) });
  }
  const { fireWatch, fireSim } = createIntegrationAdapters({ mode, realFireWatchAdapter, realFireSimAdapter });
  return new FireControl({
    store, integrationMode: mode,
    watch: { nextSnapshot: () => fireWatch.getIncidentSnapshot(incidentId) },
    createSim: () => ({
      submitCommand: request => fireSim.submitCommand(request),
      poll: requestId => fireSim.getCommandStatus(requestId)
    })
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stateDirectory = resolve(process.env.FIRECONTROL_STATE_DIR ?? '.firecontrol');
  const mode = process.env.FIRECONTROL_INTEGRATION_MODE ?? 'mock';
  const control = createOperatorControl({ mode, stateDirectory });
  await control.tick();
  const server = createOperatorServer(control);
  const timer = setInterval(() => control.tick().catch(console.error), 1000);
  server.on('close', () => clearInterval(timer));
  server.listen(Number(process.env.PORT ?? 4173), '127.0.0.1', () => {
    console.log('FireControl running at http://127.0.0.1:' + server.address().port);
  });
}
