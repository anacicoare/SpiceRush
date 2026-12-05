#!/usr/bin/env node
// Export a sim-format map to the server ZIP and upload it via POST /admin/map/upload. Prints the mapId.
// Idempotent: if a map with the same name already exists on the server, prints its id instead.
//   node arena/upload-map.mjs <map.json> [--name <server map name>] [--server http://localhost:8080]
//        [--secret changeme-local] [--zip-out /tmp/map.zip]
// Then: node arena/live-arena.mjs --map-id <id> --strategies ...

import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { mapToZip } from '../maps/export-zip.mjs';
import { validateMap } from '../maps/validate.mjs';

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    server: { type: 'string', default: 'http://localhost:8080' },
    secret: { type: 'string', default: 'changeme-local' },
    'zip-out': { type: 'string' },
  },
});
if (!positionals[0]) {
  console.error('usage: node arena/upload-map.mjs <map.json> [--name N] [--server URL] [--secret S]');
  process.exit(2);
}
const map = JSON.parse(readFileSync(positionals[0], 'utf8'));
const errors = validateMap(map);
if (errors.length) {
  console.error(`map is invalid:\n  ${errors.join('\n  ')}`);
  process.exit(1);
}
const name = a.name ?? map.name;
const headers = { 'X-Admin-Secret': a.secret, Accept: 'application/json' };

const listRes = await fetch(`${a.server}/admin/maps`, { headers });
if (!listRes.ok) throw new Error(`GET /admin/maps → ${listRes.status} ${await listRes.text()}`);
const existing = (await listRes.json()).find((m) => m.name === name);
if (existing) {
  console.error(`map '${name}' already on server`);
  console.log(JSON.stringify({ mapId: existing.id, name, existing: true }));
  process.exit(0);
}

const zip = mapToZip(map, { name });
if (a['zip-out']) writeFileSync(a['zip-out'], zip);
const form = new FormData();
form.append('file', new Blob([zip], { type: 'application/zip' }), `${name}.zip`);
const res = await fetch(`${a.server}/admin/map/upload`, { method: 'POST', headers, body: form });
const text = await res.text();
if (!res.ok) {
  console.error(`upload failed: ${res.status} ${text}`);
  process.exit(1);
}
const body = JSON.parse(text);
console.log(JSON.stringify({ mapId: body.mapId, name: body.name, zones: map.zones.length, stores: map.stores.length, suppliers: map.suppliers.length }));
