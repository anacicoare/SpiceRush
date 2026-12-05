// Team roster + API key cache for the live arena (up to 30 bots).
// Demo teams come with fixed keys; extra "Arena NN" teams are created via the admin API once and their keys
// cached in arena/.keys.json (gitignored). Lost/invalid keys are recovered with POST /admin/teams/{id}/reset-key.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const KEYS_FILE = path.join(here, '.keys.json');

export const DEMO = [
  ['Team Alpha', 'alpha-key-0000000100000000000000'],
  ['Team Beta', 'beta-key-00000000200000000000000'],
  ['Team Gamma', 'gamma-key-0000000300000000000000'],
  ['Team Delta', 'delta-key-0000000400000000000000'],
  ['Team Epsilon', 'epsilon-key-00000050000000000000'],
  ['Team Zeta', 'zeta-key-00000006000000000000000'],
  ['Team Eta', 'eta-key-000000007000000000000000'],
  ['Team Theta', 'theta-key-0000000800000000000000'],
];
export const MAX_BOTS = 30;
const extraName = (i) => `Arena ${String(i + 1).padStart(2, '0')}`;

function readCache() {
  try { return JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch { return {}; }
}
function writeCache(cache) {
  fs.writeFileSync(KEYS_FILE, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
}

async function keyWorks(server, name, key) {
  try {
    const res = await fetch(`${server}/teams/me`, { headers: { 'X-Api-Key': key, Accept: 'application/json' } });
    if (!res.ok) return false;
    return (await res.json()).teamName === name;
  } catch { return false; }
}

/** Returns [{id, name, key}] for n player teams, creating/resetting as needed. */
export async function ensureRoster(admin, server, n, log = () => {}) {
  if (n > MAX_BOTS) throw new Error(`max ${MAX_BOTS} bots`);
  const names = Array.from({ length: n }, (_, i) => (i < DEMO.length ? DEMO[i][0] : extraName(i)));
  const cache = readCache();
  const known = (cache[server] ??= {});
  for (const [name, key] of DEMO) known[name] ??= key;

  let teams = await admin.request('GET', '/admin/teams');
  const missing = names.filter((nm) => !teams.some((t) => t.name === nm));
  if (missing.length) {
    const created = await admin.request('POST', '/admin/teams/named-bulk', { names: missing });
    for (const c of created) known[c.name] = c.apiKey;
    log(`created ${created.length} arena teams: ${created.map((c) => c.name).join(', ')}`);
    writeCache(cache);
    teams = await admin.request('GET', '/admin/teams');
  }
  const roster = [];
  for (const name of names) {
    const team = teams.find((t) => t.name === name);
    if (!team) throw new Error(`team ${name} missing after creation`);
    if (!known[name] || !(await keyWorks(server, name, known[name]))) {
      const r = await admin.request('POST', `/admin/teams/${team.id}/reset-key`);
      known[name] = r.apiKey;
      log(`reset API key for ${name}`);
      writeCache(cache);
    }
    roster.push({ id: team.id, name, key: known[name] });
  }
  writeCache(cache);
  return roster;
}
