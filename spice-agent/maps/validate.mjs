#!/usr/bin/env node
// Structural + numeric validation of sim-format maps (mirrors MapUploadService / MapNumericValidator /
// MapConfigLoader, plus allowZoneMonopoly=false).
//   node maps/validate.mjs <dir|file.json> [...]      exit 1 on any failure

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INT_MAX = 2147483647;
const DEMAND_PER_CUSTOMER_MAX = 1.66; // larger of server default (1.5) and generation.json (1.66)
const MAX_RATING = 5;
const K = 3;

/** Returns a list of error strings (empty = valid). Monopoly zones are accepted only when the map was generated
 *  with allowZoneMonopoly=true (the server itself has no such rule; it is a generation.json setting). */
export function validateMap(map, { allowMonopoly = map?.meta?.overrides?.allowZoneMonopoly === true } = {}) {
  const errors = [];
  const req = (ok, msg) => { if (!ok) errors.push(msg); };
  const isInt = (x, lo, hi) => Number.isInteger(x) && x >= lo && x <= hi;
  const named = (x) => typeof x?.name === 'string' && x.name.trim() !== '' && x.name.length <= 100;

  for (const key of ['zones', 'stores', 'suppliers']) {
    req(Array.isArray(map[key]) && map[key].length > 0, `${key}: must be a non-empty list`);
    if (!Array.isArray(map[key])) return errors;
    const ids = new Set(); const names = new Set();
    for (const e of map[key]) {
      req(Number.isInteger(e.id) && !ids.has(e.id), `${key}: duplicate or missing id ${e.id}`);
      ids.add(e.id);
      req(named(e), `${key} #${e.id}: name must be non-blank and ≤ 100 chars`);
      req(!names.has(e.name), `${key}: duplicate name '${e.name}'`);
      names.add(e.name);
    }
  }
  const storeById = new Map(map.stores.map((s) => [s.id, s]));
  for (const s of map.stores) req(isInt(s.shelfCapacity, 1, INT_MAX), `store '${s.name}': shelfCapacity must be a positive int`);

  const demandByStore = new Map(map.stores.map((s) => [s.id, 0]));
  const zonesOfStore = new Map(map.stores.map((s) => [s.id, 0]));
  for (const z of map.zones) {
    const at = `zone '${z.name}'`;
    req(isInt(z.population, 0, INT_MAX), `${at}: population must be a non-negative int`);
    req(Array.isArray(z.storeIds), `${at}: storeIds must be a list`);
    const ids = z.storeIds ?? [];
    req(new Set(ids).size === ids.length, `${at}: duplicate store`);
    req(ids.length >= (allowMonopoly ? 1 : 2), `${at}: ${ids.length} store(s) — zone monopoly not allowed (need ≥ 2)`);
    const demand = Math.round(z.population * DEMAND_PER_CUSTOMER_MAX);
    req(demand <= INT_MAX && Number.isFinite(z.population * MAX_RATING), `${at}: demand exceeds int range`);
    for (const id of ids) {
      if (!storeById.has(id)) { errors.push(`${at}: unknown store id ${id}`); continue; }
      zonesOfStore.set(id, zonesOfStore.get(id) + 1);
      demandByStore.set(id, demandByStore.get(id) + demand);
      req(demandByStore.get(id) <= INT_MAX, `store #${id}: combined demand exceeds int range`);
    }
  }
  for (const [id, n] of zonesOfStore) req(n >= 1, `store '${storeById.get(id).name}': not in any zone`);

  for (const s of map.suppliers) {
    const at = `supplier '${s.name}'`;
    req(s.productCategory === 'PRODUCE' && s.qualityTier === 'STANDARD', `${at}: product must be PRODUCE/STANDARD`);
    req(isInt(s.price, 1, Number.MAX_SAFE_INTEGER) && Number.isFinite(s.price * K), `${at}: price must be a positive int`);
    req(isInt(s.capacity, 1, INT_MAX), `${at}: capacity must be a positive int`);
  }
  return errors;
}

export function listMapFiles(target) {
  if (statSync(target).isDirectory()) {
    return readdirSync(target).filter((f) => f.endsWith('.json') && f !== 'suite.json').sort().map((f) => path.join(target, f));
  }
  return [target];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const targets = process.argv.slice(2);
  if (!targets.length) { console.error('usage: node maps/validate.mjs <dir|file.json> [...]'); process.exit(2); }
  let bad = 0; let n = 0;
  for (const t of targets) {
    for (const file of listMapFiles(t)) {
      n++;
      const errors = validateMap(JSON.parse(readFileSync(file, 'utf8')));
      if (errors.length) { bad++; console.log(`FAIL ${file}\n  ${errors.join('\n  ')}`); }
      else console.log(`ok   ${file}`);
    }
  }
  console.log(`${n - bad}/${n} maps valid`);
  process.exit(bad ? 1 : 0);
}
