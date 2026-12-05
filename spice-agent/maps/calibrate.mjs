#!/usr/bin/env node
// Calibration report: generated maps (players=8, N seeds) vs the Default map.
//   node maps/calibrate.mjs [--seeds 20] [--players 8] [--set key=value ...]
// Prints a markdown table (paste into maps/CALIBRATION.md).

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { generateMap, mapStats, parseSet } from './generate.mjs';

const { values: a } = parseArgs({
  options: {
    seeds: { type: 'string', default: '20' },
    players: { type: 'string', default: '8' },
    set: { type: 'string', multiple: true, default: [] },
  },
});
const def = mapStats(JSON.parse(readFileSync(new URL('../sim/maps/default.json', import.meta.url), 'utf8')));
const gen = Array.from({ length: Number(a.seeds) }, (_, i) =>
  mapStats(generateMap({ players: Number(a.players), seed: i + 1, ...parseSet(a.set) })));

const rows = [
  ['stores', (s) => s.stores, null],
  ['zones', (s) => s.zones, null],
  ['multi-zone stores', (s) => s.multiZoneStores, null],
  ['stores per zone (mean)', (s) => s.storesPerZone.mean, null],
  ['stores per zone min / max', (s) => s.storesPerZone.min, (s) => s.storesPerZone.max],
  ['duopoly zones', (s) => s.duopolyZones, null],
  ['population total', (s) => s.population.sum, null],
  ['zone population mean', (s) => s.population.mean, null],
  ['zone population min / max', (s) => s.population.min, (s) => s.population.max],
  ['shelf mean (per store)', (s) => s.shelf.mean, null],
  ['shelf min / max', (s) => s.shelf.min, (s) => s.shelf.max],
  ['Σ shelf / Σ population', (s) => s.shelfPerPop, null],
  ['supplier price mean', (s) => s.price.mean, null],
  ['supplier price min / max', (s) => s.price.min, (s) => s.price.max],
  ['supplier capacity total', (s) => s.capacity.sum, null],
  ['supplier capacity min / max', (s) => s.capacity.min, (s) => s.capacity.max],
  ['reservation price 3×avg', (s) => s.reservationPrice, null],
];
const f = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(2));
const agg = (xs) => {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  return `${f(m)} [${f(Math.min(...xs))}–${f(Math.max(...xs))}]`;
};
console.log(`| quantity | Default | generated players=${a.players}, ${a.seeds} seeds: mean [min–max] |`);
console.log('|---|---|---|');
for (const [label, lo, hi] of rows) {
  if (!hi) console.log(`| ${label} | ${f(lo(def))} | ${agg(gen.map(lo))} |`);
  else console.log(`| ${label} | ${f(lo(def))} / ${f(hi(def))} | ${agg(gen.map(lo))} / ${agg(gen.map(hi))} |`);
}
