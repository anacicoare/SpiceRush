#!/usr/bin/env node
// Competition-like map generator: a reimplementation of the organizers' generator from the semantics of
// game-server/src/main/resources/config/generation.json, calibrated so that players=8 reproduces the
// statistics of the Default map (see maps/CALIBRATION.md).
//
//   node maps/generate.mjs --players 20 --seed 7 [--out m.json] [--set key=value ...] [--stats]
//
// Output is the sim map format ({name, zones:[{id,name,population,storeIds}], stores:[{id,name,shelfCapacity}],
// suppliers:[{id,name,productCategory,qualityTier,price,capacity}]}) plus a `meta` block.
//
// Model (each step verified against the Default map, players=8):
//   stores      = round(storesPerPlayer × players)                                  24 ✓
//   k-zone stores = round(stores × zonesPerStoreDistribution[k] %)                  5 two-zone ✓
//   zones       = ceil(Σ memberships / targetStoresPerZone)                         ceil(29/4) = 8 ✓
//   zone sizes  = memberships split evenly (floor/ceil)                              5×4 + 3×3 ✓
//   population  = populationPerPlayer × players, zone raw = avg × (size/meanSize)^0.78
//                 × (1 ± populationVariationLimitPercent), normalised to the exact total, rounded to 10
//                                                                                    2680, 220–450 ✓
//   shelf(zone) = round10(rawPop × demandPerCustomer × shelfCapacityRemainingDemandPercent %
//                 × (1 + startingDemandVariationLimitPercent %)) ± shelfNoisePercent   ≈ 1.008 × pop ✓
//   shelf(store)= max shelf(zone) over the store's zones                              (exact on Default)
//   supplier cap total = supplierCapacityMultiplier × demandPerCustomer × population  5027 ✓
//   cap_i = total × w_i / Σw, w_i = 1 ± supplierVariationLimitPercent; price_i = round(basePrice × w_i / mean w)
//                                                                                    (exact relation on Default)
// Stress knobs (not in generation.json, off by default): monopolyZones, crowdedZones, crowdedZoneSize.

import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mulberry32 } from '../src/world.mjs';

const GEN_URL = new URL('../../game-server/src/main/resources/config/generation.json', import.meta.url);
let genCache = null;
function generationJson() {
  if (!genCache) {
    try { genCache = JSON.parse(readFileSync(GEN_URL, 'utf8')); } catch { genCache = { config: {}, names: {} }; }
  }
  return genCache;
}

/** generation.json config flattened, plus calibration knobs that the file does not expose. */
export function defaultConfig() {
  const c = generationJson().config;
  return {
    storesPerPlayer: 3, supplierCapacityMultiplier: 1.13, startingDemandVariationLimitPercent: 35,
    allowZoneMonopoly: false, allowZoneDuopoly: true, populationPerPlayer: 335, demandPerCustomer: 1.66,
    targetStoresPerZone: 4, populationVariationLimitPercent: 37, supplierCount: 7,
    supplierVariationLimitPercent: 20, shelfCapacityRemainingDemandPercent: 45,
    zonesPerStoreDistribution: { 1: 79, 2: 21, 3: 0, 4: 0, 5: 0 },
    ...c,
    basePrice: c.basePrices?.PRODUCE?.STANDARD ?? 22,
    // Calibration knobs (not in generation.json): noise between a zone's shelf level and its population,
    // and the rounding grain of populations/shelves (Default uses multiples of 10).
    shelfNoisePercent: 5,
    grain: 10,
    // Zone population ∝ (stores in zone)^popStoreExponent: Default 4-store zones average 362, 3-store 290.
    popStoreExponent: 0.78,
    // Stress knobs (0 = off, Default-calibrated layout): number of 1-store zones (needs allowZoneMonopoly=true)
    // and of crowded zones whose size is drawn from crowdedZoneSize [min, max]; other zones split evenly.
    monopolyZones: 0,
    crowdedZones: 0,
    crowdedZoneSize: [6, 8],
  };
}

const FALLBACK_WORDS = ['Dune', 'Mesa', 'Oasis', 'Ridge', 'Basin', 'Reach', 'Refuge', 'Flats', 'Hollow', 'Spire'];

function pickNames(rng, pool, n, kind) {
  const list = [...new Set(pool ?? [])];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  const out = list.slice(0, n);
  for (let i = out.length; i < n; i++) out.push(`${FALLBACK_WORDS[i % FALLBACK_WORDS.length]} ${kind} ${i + 1}`);
  return out;
}

export function generateMap({ players = 8, seed = 1, name, ...overrides } = {}) {
  const cfg = { ...defaultConfig(), ...overrides };
  if (overrides.zonesPerStoreDistribution) cfg.zonesPerStoreDistribution = { ...overrides.zonesPerStoreDistribution };
  const rng = mulberry32((Math.imul(seed >>> 0, 2654435761) ^ Math.imul(players, 40503) ^ 0x6a09e667) >>> 0);
  const uni = (v) => 1 + v * (2 * rng() - 1);
  const g = cfg.grain;
  const roundG = (x) => Math.max(g, Math.round(x / g) * g);
  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };

  // 1. Stores and their zone multiplicity.
  const nStores = Math.max(2, Math.round(cfg.storesPerPlayer * players));
  const dist = Object.entries(cfg.zonesPerStoreDistribution).map(([k, p]) => [Number(k), Number(p)]).filter(([, p]) => p > 0);
  const pSum = dist.reduce((s, [, p]) => s + p, 0);
  const counts = new Map(dist.map(([k, p]) => [k, k === 1 ? 0 : Math.round((nStores * p) / pSum)]));
  counts.set(1, Math.max(0, nStores - [...counts.entries()].filter(([k]) => k !== 1).reduce((s, [, c]) => s + c, 0)));
  const multiplicity = [];
  for (const [k, c] of [...counts.entries()].sort((x, y) => y[0] - x[0])) for (let i = 0; i < c; i++) multiplicity.push(k);
  while (multiplicity.length > nStores) multiplicity.pop();
  const memberships = multiplicity.reduce((s, k) => s + k, 0);

  // 2. Zones: average stores per zone ≈ targetStoresPerZone; never a monopoly (and no duopoly if disallowed).
  const minPerZone = cfg.allowZoneMonopoly ? 1 : cfg.allowZoneDuopoly ? 2 : 3;
  const nMono = cfg.allowZoneMonopoly ? Math.max(0, Math.round(cfg.monopolyZones)) : 0;
  const nCrowd = Math.max(0, Math.round(cfg.crowdedZones));
  let nZones;
  let slots;
  if (nMono || nCrowd) {
    // Stress layout: special zones first, the remaining memberships split evenly (≥ 2 per regular zone).
    const [cLo, cHi] = cfg.crowdedZoneSize;
    const special = [...Array(nMono).fill(1), ...Array.from({ length: nCrowd }, () => cLo + Math.floor(rng() * (cHi - cLo + 1)))];
    const rest = memberships - special.reduce((s, x) => s + x, 0);
    if (rest < 4) throw new Error(`monopolyZones/crowdedZones leave only ${rest} memberships`);
    let nRest = Math.min(Math.ceil(rest / cfg.targetStoresPerZone), Math.floor(rest / 2));
    nRest = Math.max(nRest, Math.max(...multiplicity) - special.length, 1);
    const restSlots = Array.from({ length: nRest }, () => Math.floor(rest / nRest));
    shuffle(Array.from({ length: nRest }, (_, i) => i)).slice(0, rest % nRest).forEach((i) => restSlots[i]++);
    slots = shuffle([...special, ...restSlots]);
    nZones = slots.length;
  } else {
    nZones = Math.max(2, Math.ceil(memberships / cfg.targetStoresPerZone));
    nZones = Math.min(nZones, Math.floor(memberships / minPerZone));
    nZones = Math.max(nZones, Math.max(...multiplicity));
    slots = Array.from({ length: nZones }, () => Math.floor(memberships / nZones));
    shuffle(Array.from({ length: nZones }, (_, i) => i)).slice(0, memberships % nZones).forEach((i) => slots[i]++);
  }

  // 3. Assign stores to zones: multi-zone stores first, into the zones with the most free slots.
  const zoneStores = Array.from({ length: nZones }, () => []);
  const order = shuffle(multiplicity.map((k, i) => ({ id: i + 1, k })));
  order.sort((x, y) => y.k - x.k);
  for (const { id, k } of order) {
    const free = shuffle(Array.from({ length: nZones }, (_, z) => z))
      .filter((z) => zoneStores[z].length < slots[z])
      .sort((x, y) => (slots[y] - zoneStores[y].length) - (slots[x] - zoneStores[x].length));
    for (const z of free.slice(0, k)) zoneStores[z].push(id);
  }

  // 4. Populations and per-zone shelf level (shelf follows the zone's pre-normalisation demand).
  const totalPop = Math.round(cfg.populationPerPlayer * players);
  const pv = cfg.populationVariationLimitPercent / 100;
  const meanSize = memberships / nZones;
  const raw = slots.map((n) => Math.max(0.05, uni(pv)) * (n / meanSize) ** cfg.popStoreExponent * (totalPop / nZones));
  const rawSum = raw.reduce((s, x) => s + x, 0);
  const pops = raw.map((x) => roundG((x * totalPop) / rawSum));
  let diff = totalPop - pops.reduce((s, x) => s + x, 0);
  for (let i = 0; diff !== 0 && i < 10 * nZones; i++) {
    const z = Math.floor(rng() * nZones);
    const step = Math.sign(diff) * Math.min(g, Math.abs(diff));
    if (pops[z] + step >= g) { pops[z] += step; diff -= step; }
  }
  const shelfPerPop = cfg.demandPerCustomer * (cfg.shelfCapacityRemainingDemandPercent / 100)
    * (1 + cfg.startingDemandVariationLimitPercent / 100);
  const zoneShelf = raw.map((x) => roundG(x * shelfPerPop * uni(cfg.shelfNoisePercent / 100)));

  const zoneNames = pickNames(rng, generationJson().names?.zones, nZones, 'Zone');
  const storeNames = pickNames(rng, generationJson().names?.stores, nStores, 'Store');
  const zones = zoneStores.map((ids, z) => ({ id: z + 1, name: zoneNames[z], population: pops[z], storeIds: ids }));
  const stores = Array.from({ length: nStores }, (_, i) => ({
    id: i + 1,
    name: storeNames[i],
    shelfCapacity: Math.max(...zones.filter((z) => z.storeIds.includes(i + 1)).map((z) => zoneShelf[z.id - 1]), g),
  }));

  // 5. Suppliers: capacity share and price both follow one weight per supplier.
  const nSup = Math.max(1, Math.round(cfg.supplierCount));
  const totalCap = Math.round(cfg.supplierCapacityMultiplier * cfg.demandPerCustomer * totalPop);
  const sv = cfg.supplierVariationLimitPercent / 100;
  const w = Array.from({ length: nSup }, () => uni(sv));
  const wSum = w.reduce((s, x) => s + x, 0);
  const caps = w.map((x) => Math.max(1, Math.round((totalCap * x) / wSum)));
  caps[caps.indexOf(Math.max(...caps))] += totalCap - caps.reduce((s, x) => s + x, 0);
  const supNames = pickNames(rng, generationJson().names?.suppliers, nSup, 'Supplier');
  const suppliers = w.map((x, i) => ({
    id: i + 1,
    name: supNames[i],
    productCategory: 'PRODUCE',
    qualityTier: 'STANDARD',
    price: Math.max(1, Math.round((cfg.basePrice * x * nSup) / wSum)),
    capacity: caps[i],
  }));

  return {
    name: name ?? `gen-p${players}-s${seed}`,
    zones,
    stores,
    suppliers,
    meta: { generator: 'spice-agent/maps/generate.mjs', players, seed, overrides },
  };
}

const stat = (xs) => {
  if (!xs.length) return { n: 0, mean: 0, min: 0, max: 0, sum: 0 };
  const sum = xs.reduce((s, x) => s + x, 0);
  return { n: xs.length, mean: +(sum / xs.length).toFixed(2), min: Math.min(...xs), max: Math.max(...xs), sum };
};

/** Summary statistics used by the calibration report, suite manifests and validation output. */
export function mapStats(map) {
  const zonesOf = new Map(map.stores.map((s) => [s.id, 0]));
  for (const z of map.zones) for (const id of z.storeIds) zonesOf.set(id, (zonesOf.get(id) ?? 0) + 1);
  const sizes = map.zones.map((z) => z.storeIds.length);
  const prices = map.suppliers.map((s) => s.price);
  const avgPrice = prices.reduce((s, x) => s + x, 0) / prices.length;
  return {
    stores: map.stores.length,
    zones: map.zones.length,
    suppliers: map.suppliers.length,
    multiZoneStores: [...zonesOf.values()].filter((k) => k >= 2).length,
    threeZoneStores: [...zonesOf.values()].filter((k) => k >= 3).length,
    monopolyZones: sizes.filter((n) => n === 1).length,
    duopolyZones: sizes.filter((n) => n === 2).length,
    crowdedZones: sizes.filter((n) => n >= 6).length,
    storesPerZone: stat(sizes),
    population: stat(map.zones.map((z) => z.population)),
    shelf: stat(map.stores.map((s) => s.shelfCapacity)),
    price: stat(prices),
    capacity: stat(map.suppliers.map((s) => s.capacity)),
    capacityPerPop: +(map.suppliers.reduce((s, x) => s + x.capacity, 0) / map.zones.reduce((s, z) => s + z.population, 0)).toFixed(3),
    shelfPerPop: +(map.stores.reduce((s, x) => s + x.shelfCapacity, 0) / map.zones.reduce((s, z) => s + z.population, 0)).toFixed(3),
    // Σ supplier capacity / total willing demand at price = reservation/2 (server demandPerCustomer 1.5):
    // willing = maxDemand × (1 − ½) = 0.75 × population.
    supplyRatio: +(map.suppliers.reduce((s, x) => s + x.capacity, 0) / (0.75 * map.zones.reduce((s, z) => s + z.population, 0))).toFixed(3),
    reservationPrice: +(3 * avgPrice).toFixed(2),
  };
}

/** Parse `key=value` overrides (numbers, booleans, JSON objects). */
export function parseSet(list = []) {
  const out = {};
  for (const item of list) {
    const i = item.indexOf('=');
    if (i < 1) throw new Error(`bad --set ${item} (expected key=value)`);
    const raw = item.slice(i + 1);
    let v;
    try { v = JSON.parse(raw); } catch { v = raw; }
    out[item.slice(0, i)] = v;
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values: a } = parseArgs({
    options: {
      players: { type: 'string', default: '8' },
      seed: { type: 'string', default: '1' },
      out: { type: 'string' },
      name: { type: 'string' },
      set: { type: 'string', multiple: true, default: [] },
      stats: { type: 'boolean', default: false },
    },
  });
  const map = generateMap({ players: Number(a.players), seed: Number(a.seed), name: a.name, ...parseSet(a.set) });
  const json = JSON.stringify(map, null, 2);
  if (a.out) {
    writeFileSync(a.out, json + '\n');
    console.error(`wrote ${a.out}`);
  }
  if (a.stats || a.out) console.log(JSON.stringify(mapStats(map), null, 1));
  else console.log(json);
}
