#!/usr/bin/env node
// Scaffold a new strategy and register it.
//   node .github/skills/spice-strategy-dev/scripts/new-strategy.mjs <id> [--from economist]
// --from copies an existing strategy (renaming class + id) instead of the blank template.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../../../spice-agent/src/strategies');
const [id, flag, from] = process.argv.slice(2);
if (!id || !/^[a-z][a-z0-9-]*$/.test(id)) {
  console.error('usage: new-strategy.mjs <id: lowercase-kebab> [--from <existing-id>]');
  process.exit(1);
}
const file = path.join(dir, `${id}.mjs`);
if (fs.existsSync(file)) { console.error(`${file} already exists`); process.exit(1); }

const cls = id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('').replace(/^(\d)/, 'S$1');
const ident = id.replace(/-(\w)/g, (_, c) => c.toUpperCase());
let src;
if (flag === '--from' && from) {
  src = fs.readFileSync(path.join(dir, `${from}.mjs`), 'utf8')
    .replace(/export default class \w+/, `export default class ${cls}`)
    .replace(/static id = '[^']+'/, `static id = '${id}'`);
  src = `// Derived from ${from}.mjs — describe what changed and why.\n` + src;
} else {
  src = fs.readFileSync(path.join(here, '../assets/strategy-template.mjs'), 'utf8')
    .replaceAll('__CLASS__', cls).replaceAll('__ID__', id).replaceAll('__NAME__', cls);
}
fs.writeFileSync(file, src);

const indexFile = path.join(dir, 'index.mjs');
let index = fs.readFileSync(indexFile, 'utf8');
const importLine = `import ${cls} from './${id}.mjs';\n`;
index = index.replace(/(import [^\n]+\n)(?![\s\S]*import )/, `$1${importLine}`);
index = index.replace(/(export const STRATEGIES = \{\n)/, `$1  '${id}': ${cls},\n`);
fs.writeFileSync(indexFile, index);
console.log(`created ${path.relative(process.cwd(), file)} and registered '${id}' (${ident}) in strategies/index.mjs`);
console.log(`smoke test: node spice-agent/sim/tournament.mjs --strategies ${id},baseline --seeds 5 --ticks 20`);
