// Map loading + seeded random map generation for the offline simulator.
//
// Map shape: { name, zones: [{id, name, population, storeIds}], stores: [{id, name, shelfCapacity}],
//              suppliers: [{id, name, productCategory, qualityTier, price, capacity}] }

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mulberry32 } from '../src/world.mjs';
import { generateMap } from '../maps/generate.mjs';

const cache = new Map();

export function loadMap(name = 'default') {
  if (!cache.has(name)) {
    const url = new URL(`./maps/${name.replace(/[^\w-]/g, '')}.json`, import.meta.url);
    cache.set(name, JSON.parse(readFileSync(url, 'utf8')));
  }
  return structuredClone(cache.get(name));
}

const ZONE_WORDS = ['Dune', 'Mesa', 'Oasis', 'Ridge', 'Basin', 'Reach', 'Refuge', 'Flats', 'Hollow', 'Spire', 'Wadi', 'Erg'];
const STORE_WORDS = ['Trading Post', 'Salt Shop', 'Water Market', 'Spice Vault', 'Dry Goods', 'Exchange', 'Depot', 'Bazaar'];

/**
 * Plausible random variant of the default map. Every zone gets at least 2 stores; each store serves 1–2 zones.
 * opts overrides any range: { zones:[6,12], population:[150,500], stores:[12,32], twoZoneShare:0.35,
 *   shelf:[200,450], suppliers:[4,9], price:[15,30], capacity:[400,900] }
 */
export function randomMap(seed, opts = {}) {
  const o = {
    zones: [6, 12], population: [150, 500], stores: [12, 32], twoZoneShare: 0.35,
    shelf: [200, 450], suppliers: [4, 9], price: [15, 30], capacity: [400, 900], ...opts,
  };
  const rng = mulberry32((seed * 2654435761) ^ 0x5eed);
  const int = ([lo, hi]) => lo + Math.floor(rng() * (hi - lo + 1));
  const round10 = (x) => Math.round(x / 10) * 10;

  const nZones = int(o.zones);
  const nStores = Math.min(o.stores[1], Math.max(int(o.stores), nZones * 2));
  const zones = Array.from({ length: nZones }, (_, i) => ({
    id: i + 1,
    name: `${ZONE_WORDS[i % ZONE_WORDS.length]} ${String.fromCharCode(65 + Math.floor(i / ZONE_WORDS.length))}${i + 1}`,
    population: round10(int(o.population)),
    storeIds: [],
  }));
  const stores = Array.from({ length: nStores }, (_, i) => ({
    id: i + 1,
    name: `${STORE_WORDS[i % STORE_WORDS.length]} #${i + 1}`,
    shelfCapacity: round10(int(o.shelf)),
  }));

  // Primary zone: round-robin over a shuffled store order guarantees every zone >= floor(nStores/nZones) stores.
  const order = stores.map((s) => s.id);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  order.forEach((sid, i) => zones[i % nZones].storeIds.push(sid));
  // Secondary zone for a share of stores (bridges between neighbouring zones like the default map).
  for (const sid of order) {
    if (rng() >= o.twoZoneShare) continue;
    const primary = zones.findIndex((z) => z.storeIds.includes(sid));
    const other = zones[(primary + 1 + Math.floor(rng() * (nZones - 1))) % nZones];
    if (!other.storeIds.includes(sid)) other.storeIds.push(sid);
  }

  const nSup = int(o.suppliers);
  const suppliers = Array.from({ length: nSup }, (_, i) => ({
    id: i + 1,
    name: `Supplier ${i + 1}`,
    productCategory: 'PRODUCE',
    qualityTier: 'STANDARD',
    price: int(o.price),
    capacity: int(o.capacity),
  }));
  return { name: `random-${seed}`, zones, stores, suppliers };
}

const suiteCache = new Map();

/** Sorted map files of spice-agent/maps/suites/<name>/ (suite.json manifest excluded). */
export function suiteFiles(name) {
  if (!suiteCache.has(name)) {
    const dir = new URL(`../maps/suites/${name.replace(/[^\w-]/g, '')}/`, import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'suite.json').sort();
    if (!files.length) throw new Error(`map suite '${name}' is empty (${fileURLToPath(dir)})`);
    suiteCache.set(name, files.map((f) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'))));
  }
  return suiteCache.get(name);
}

/**
 * 'default' | '<bundled name>' | 'random' | 'gen:<players>' (generated, competition-like) |
 * 'suite:<name>' (maps/suites/<name>, file index seed % count) | '<path>.json'.
 */
export function getMap(kind, seed = 1) {
  if (kind === 'random') return randomMap(seed);
  if (kind.startsWith('gen:')) return generateMap({ players: Number(kind.slice(4)), seed });
  if (kind.startsWith('suite:')) {
    const maps = suiteFiles(kind.slice(6));
    return structuredClone(maps[(((seed % maps.length) + maps.length) % maps.length)]);
  }
  if (kind.endsWith('.json')) return JSON.parse(readFileSync(path.resolve(kind), 'utf8'));
  return loadMap(kind);
}
