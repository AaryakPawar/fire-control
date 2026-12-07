import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { operations } from './server.mjs';

function escape(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const sections = Object.entries(operations).map(([route, [description, body]]) =>
  '<section><h2><code>' + escape(route) + '</code></h2><p>' + escape(description) + '</p>' +
  (body ? '<pre>' + escape(body) + '</pre>' : '') + '</section>'
);
const sources = ['control.mjs', 'demo-adapters.mjs', 'checkpoint.mjs', 'server.mjs', 'situation.mjs'];
const reference = [];
for (const file of sources) {
  const url = new URL(file, import.meta.url);
  const source = await readFile(url, 'utf8');
  const blocks = [...source.matchAll(/\/\*\*([\s\S]*?)\*\//g)];
  for (const [, block] of blocks) {
    const [heading, description, ...fields] = block.trim().split('\n')
      .map(line => line.trim().replace(/^\* ?/, '')).filter(Boolean);
    if (!heading?.startsWith('@api ')) continue;
    const name = heading.slice(5);
    const terms = fields.map(field => {
      const match = field.match(/^@(param|property|returns) \{([^}]+)\} (.+)$/);
      if (!match) throw new Error('Invalid API documentation tag in ' + file + ' for ' + name);
      const [, tag, type, detail] = match;
      const label = { param: 'Input', property: 'Property', returns: 'Output' }[tag];
      return '<dt>' + label + ' <code>' + escape(type) + '</code></dt><dd>' + escape(detail) + '</dd>';
    });
    const level = name.includes('.') ? 'h3' : 'h2';
    reference.push('<section id="' + escape(name) + '"><' + level + '><code>' + escape(name) +
      '</code></' + level + '><p>' + escape(description) + '</p>' +
      (terms.length ? '<dl>' + terms.join('') + '</dl>' : '') +
      '<p><a href="../../src/part-c/' + file + '">Source in ' + file + '</a></p></section>');
  }
}
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FireControl operator API</title>
<style>
body { max-width: 54rem; margin: 3rem auto; padding: 0 1.5rem; font: 1rem/1.55 system-ui, sans-serif; color: #18212a; }
h2 { font-size: 1.1rem; } h3 { font-size: 1rem; } dt { font-weight: 650; } dd { margin: 0 0 .5rem 1rem; } section { border-top: 1px solid #bac5cd; padding: .5rem 0; }
pre { white-space: pre-wrap; background: #edf1f4; padding: .75rem; }
</style>
<h1>FireControl operator API</h1>
<p>Generated from the route definitions and public API comments in the FireControl source.</p>
<p>The local server listens on <code>127.0.0.1:4173</code> by default. POST requests require <code>application/json</code>.
Use revision <code>0</code> to create the first draft and the current revision for later mutations.</p>
<p>A successful request returns HTTP 200 and the current FireControl state, including the FireWatch snapshot, current
plan, prior revisions and audit events. Errors return <code>{ "error": "message" }</code>. HTTP 409 indicates a stale
revision or disallowed transition. HTTP 422 indicates invalid input. HTTP 400, 413 and 415 indicate an invalid,
oversized or unsupported request body. HTTP 503 indicates that a runtime checkpoint failure blocked the mutation.
The state response exposes <code>storageError</code> if dispatch is paused for that reason.</p>
<h2>HTTP interface</h2>
${sections.join('\n')}
<p>FireSim modes include <code>success</code>, <code>lost-ack</code>, <code>unknown</code>,
<code>rejected</code> and <code>failed</code>.</p>
<h2>Application API</h2>
${reference.join('\n')}
</html>\n`;
const folder = new URL('../../docs/api/', import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL('index.html', folder), html);
