import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);

function compile(file) {
  return ajv.compile(JSON.parse(readFileSync(new URL('../../contracts/firesim/' + file, import.meta.url), 'utf8')));
}

const requestSchema = compile('command-request.schema.json');
const statusSchema = compile('command-status.schema.json');

export function assertFireSimRequest(request) {
  if (!requestSchema(request)) {
    throw new TypeError('Invalid FireSim command request. ' + ajv.errorsText(requestSchema.errors));
  }
}

export function assertFireSimStatus(status) {
  if (!statusSchema(status)) {
    throw new TypeError('Invalid FireSim command status. ' + ajv.errorsText(statusSchema.errors));
  }
}
