#!/usr/bin/env node
// Build a map suite: maps/suites/<name>/map-XX.json + suite.json (manifest with stats).
//   node maps/build-suite.mjs --name comp20 --players 20 --count 12 [--seed-start 1] [--set key=value ...]
//   node maps/build-suite.mjs --name edge --players 20 --preset edge     (one extreme profile per map)
//   node maps/build-suite.mjs --name scarce|mono|big --preset scarce|mono|big   (per-map swept stress parameters)

import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { mulberry32 } from '../src/world.mjs';
import { generateMap, mapStats, parseSet } from './generate.mjs';
import { validateMap } from './validate.mjs';

/** Extreme profiles (generation.json overrides). */
export const EDGE_PROFILES = [
  ['tight-capacity', { supplierCapacityMultiplier: 0.9 }],
  ['small-shelves', { shelfCapacityRemainingDemandPercent: 25 }],
  ['multizone-50', { zonesPerStoreDistribution: { 1: 50, 2: 50 } }],
  ['duopoly-heavy', { targetStoresPerZone: 2.4 }],
  ['price-spread-35', { supplierVariationLimitPercent: 35 }],
  ['uneven-pop', { populationVariationLimitPercent: 80 }],
  ['cheap-suppliers', { basePrice: 14, supplierVariationLimitPercent: 35 }],
  ['expensive-suppliers', { basePrice: 30, supplierVariationLimitPercent: 35 }],
  ['multizone-3', { zonesPerStoreDistribution: { 1: 50, 2: 30, 3: 20 }, supplierCount: 4 }],
  ['combo', {
    supplierCapacityMultiplier: 0.9, shelfCapacityRemainingDemandPercent: 30, targetStoresPerZone: 3,
    zonesPerStoreDistribution: { 1: 60, 2: 40 }, populationVariationLimitPercent: 60, supplierVariationLimitPercent: 35,
  }],
];

// Generator demandPerCustomer (1.66) vs game-time 1.5: supplyRatio = mult × 1.66 / (1.5 × ½) = mult / 0.4518.
const SUPPLY_TO_MULT = 0.75 / 1.66;
const lerp = (lo, hi, i, n) => lo + ((hi - lo) * i) / Math.max(1, n - 1);

/** Swept stress presets: (i, n, rng) → { profile, overrides, players? }. Primary feature swept, rest sampled. */
export const PRESETS = {
  edge: { count: EDGE_PROFILES.length, make: (i) => ({ profile: EDGE_PROFILES[i % EDGE_PROFILES.length][0], overrides: EDGE_PROFILES[i % EDGE_PROFILES.length][1] }) },
  // Supply contention: Σ capacity = 0.6–0.9 × willing demand at reservation/2, 3–5 suppliers, ±30–45 % price/capacity spread.
  scarce: {
    count: 10,
    make: (i, n) => {
      const ratio = +lerp(0.6, 0.9, i, n).toFixed(3);
      const supplierCount = 3 + (i % 3);
      const supplierVariationLimitPercent = [30, 35, 40, 45][i % 4];
      return {
        profile: `supply${ratio.toFixed(2)}-s${supplierCount}-v${supplierVariationLimitPercent}`,
        overrides: { supplierCapacityMultiplier: +(ratio * SUPPLY_TO_MULT).toFixed(4), supplierCount, supplierVariationLimitPercent },
      };
    },
  },
  // Store valuation: 2–4 lone-store zones, 2–4 zones of 6–8 stores, 30–40 % two-zone and 3–8 % three-zone stores,
  // weaker population↔zone-size coupling on some maps (lone zones not always tiny).
  mono: {
    count: 10,
    make: (i, n, rng) => {
      const monopolyZones = 2 + (i % 3);
      const crowdedZones = 2 + (Math.floor(i / 3) % 3);
      const p2 = 30 + Math.round(rng() * 10);
      const p3 = 3 + Math.round(rng() * 5);
      const popStoreExponent = +(0.3 + rng() * 0.48).toFixed(2);
      return {
        profile: `mono${monopolyZones}-crowd${crowdedZones}-z2_${p2}-z3_${p3}-pe${popStoreExponent}`,
        overrides: {
          allowZoneMonopoly: true, monopolyZones, crowdedZones, crowdedZoneSize: [6, 8], popStoreExponent,
          zonesPerStoreDistribution: { 1: 100 - p2 - p3, 2: p2, 3: p3 },
        },
      };
    },
  },
  // Long auctions: 24–30 players (72–90 stores, population scaled by populationPerPlayer), 3.0–4.0 stores/zone, 7–14 suppliers.
  big: {
    count: 8,
    make: (i, n, rng) => {
      const players = Math.round(lerp(24, 30, i, n));
      const targetStoresPerZone = +(3 + rng()).toFixed(1);
      const supplierCount = [7, 10, 14][i % 3];
      return { profile: `p${players}-t${targetStoresPerZone}-s${supplierCount}`, players, overrides: { targetStoresPerZone, supplierCount } };
    },
  },
};

const { values: a } = parseArgs({
  options: {
    name: { type: 'string' },
    players: { type: 'string', default: '20' },
    count: { type: 'string' },
    'seed-start': { type: 'string', default: '1' },
    set: { type: 'string', multiple: true, default: [] },
    preset: { type: 'string' },
  },
});
if (!a.name || !/^[\w-]+$/.test(a.name)) throw new Error('--name <suite> required ([A-Za-z0-9_-])');
if (a.preset && !PRESETS[a.preset]) throw new Error(`unknown --preset ${a.preset} (${Object.keys(PRESETS).join('|')})`);
const preset = a.preset ? PRESETS[a.preset] : null;
const count = Number(a.count ?? preset?.count ?? 10);
const players = Number(a.players);
const seedStart = Number(a['seed-start']);
const common = parseSet(a.set);

const dir = new URL(`./suites/${a.name}/`, import.meta.url);
mkdirSync(dir, { recursive: true });
for (const f of readdirSync(dir)) if (f.endsWith('.json')) rmSync(new URL(f, dir));

const entries = [];
for (let i = 0; i < count; i++) {
  const seed = seedStart + i;
  const rng = mulberry32((Math.imul(seed, 2654435761) ^ 0x51ce) >>> 0);
  const { profile, overrides, players: mapPlayers = players } = preset ? preset.make(i, count, rng) : { profile: 'base', overrides: {} };
  const file = `map-${String(i + 1).padStart(2, '0')}.json`;
  const map = generateMap({ players: mapPlayers, seed, ...common, ...overrides, name: `${a.name}-${String(i + 1).padStart(2, '0')}` });
  const errors = validateMap(map);
  if (errors.length) throw new Error(`${file} invalid:\n  ${errors.join('\n  ')}`);
  writeFileSync(new URL(file, dir), JSON.stringify(map, null, 2) + '\n');
  entries.push({ file, seed, players: mapPlayers, profile, overrides: { ...common, ...overrides }, stats: mapStats(map) });
}
const pick = (fn) => {
  const xs = entries.map((e) => fn(e.stats));
  return { mean: +(xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(2), min: Math.min(...xs), max: Math.max(...xs) };
};
const summary = {
  stores: pick((s) => s.stores), zones: pick((s) => s.zones), suppliers: pick((s) => s.suppliers),
  multiZoneStores: pick((s) => s.multiZoneStores), threeZoneStores: pick((s) => s.threeZoneStores),
  monopolyZones: pick((s) => s.monopolyZones), duopolyZones: pick((s) => s.duopolyZones),
  crowdedZones: pick((s) => s.crowdedZones), maxZoneSize: pick((s) => s.storesPerZone.max), population: pick((s) => s.population.sum),
  zonePopMin: pick((s) => s.population.min), zonePopMax: pick((s) => s.population.max),
  shelfMean: pick((s) => s.shelf.mean), priceMean: pick((s) => s.price.mean), priceMin: pick((s) => s.price.min),
  priceMax: pick((s) => s.price.max), capacityPerPop: pick((s) => s.capacityPerPop), supplyRatio: pick((s) => s.supplyRatio),
};
writeFileSync(new URL('suite.json', dir), JSON.stringify({
  name: a.name, players, count, seedStart, preset: a.preset ?? null, set: common,
  generatedAt: new Date().toISOString(), summary, maps: entries,
}, null, 2) + '\n');
console.log(`${a.name}: ${count} maps → ${path.relative(process.cwd(), new URL('.', dir).pathname) || '.'}`);
console.log(JSON.stringify(summary));
