#!/usr/bin/env node
// Tournament runner: many seeded games, seat rotation, per-strategy summary table.
//
//   node sim/tournament.mjs --strategies economist,baseline,baseline,baseline --seeds 20 --ticks 50
//        [--map default|random|gen:20|suite:comp20,gen:20,random (fallback chain)] [--bots N]
//        [--field N (strategies once each + N random field opponents, labelled ~archetype)]
//        [--field-preset field|smart|mirror|aggressive|weak (opponent mix for --field; default N = 21 − #strategies)]
//        [--param economist:key=value ...] [--known-ticks] [--legacy-rules] [--workers N (1 = in-process)]
//        [--round-seconds 10] [--latency 5-30] [--auction sequential|parallel] [--seed-start 1]
//        [--json out.json] [--check-views] [--verbose]

import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import { runJobs, resolveMapKind, defaultWorkers } from './parallel.mjs';
import { presetField } from './field.mjs';

const { values: a } = parseArgs({
  options: {
    strategies: { type: 'string', default: 'economist,baseline,baseline,baseline' },
    seeds: { type: 'string', default: '20' },
    'seed-start': { type: 'string', default: '1' },
    ticks: { type: 'string', default: '50' },
    map: { type: 'string', default: 'default' },
    bots: { type: 'string' },
    field: { type: 'string' },
    'field-preset': { type: 'string' },
    workers: { type: 'string' },
    'legacy-rules': { type: 'boolean', default: false },
    param: { type: 'string', multiple: true, default: [] },
    'known-ticks': { type: 'boolean', default: false },
    'round-seconds': { type: 'string', default: '10' },
    latency: { type: 'string', default: '5-30' },
    auction: { type: 'string', default: 'sequential' },
    json: { type: 'string' },
    'check-views': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
  },
});

const parseValue = (raw) => {
  const n = Number(raw);
  return raw === 'true' ? true : raw === 'false' ? false : Number.isFinite(n) && raw !== '' ? n : raw;
};

const names = a.strategies.split(',').map((s) => s.trim()).filter(Boolean);
const fieldPreset = a['field-preset'] ?? 'field';
const nField = a.field ? Number(a.field) : a['field-preset'] ? Math.max(1, 21 - names.length) : 0;
const nBots = nField ? names.length + nField : a.bots ? Number(a.bots) : names.length;
const base = nField ? names : Array.from({ length: nBots }, (_, i) => names[i % names.length]);
const params = {}; // strategy -> {k: v}
for (const p of a.param) {
  const m = /^(?:([\w-]+):)?([\w.-]+)=(.*)$/.exec(p);
  if (!m) throw new Error(`bad --param ${p} (expected strategy:key=value)`);
  const targets = m[1] ? [m[1]] : [...new Set(names)];
  for (const t of targets) (params[t] ??= {})[m[2]] = parseValue(m[3]);
}
const [latLo, latHi] = a.latency.split('-').map(Number);
const seeds = Number(a.seeds);
const seedStart = Number(a['seed-start']);
const workers = a.verbose ? 1 : a.workers ? Number(a.workers) : defaultWorkers();
const mapKind = resolveMapKind(a.map.split(',').map((s) => s.trim()).filter(Boolean));

const jobs = [];
for (let g = 0; g < seeds; g++) {
  const seed = seedStart + g;
  const seats = base.map((strategy) => ({ strategy, params: params[strategy] ?? {} }));
  if (nField) for (const f of presetField(fieldPreset, nField, seed)) seats.push({ ...f, label: `~${f.label}` });
  // Rotate seats so every strategy occupies every seat across seeds.
  const lineup = seats.map((_, i) => seats[(i + g) % nBots]);
  jobs.push({
    mapKind,
    lineup,
    seed,
    rules: { playingTicks: Number(a.ticks), legacy: a['legacy-rules'] },
    auction: { roundDurationSeconds: Number(a['round-seconds']) },
    auctionMode: a.auction.toLowerCase().startsWith('par') ? 'ZONE_PARALLEL' : 'SEQUENTIAL',
    knownTicks: a['known-ticks'],
    latency: [latLo, latHi ?? latLo],
    checkViews: a['check-views'],
    log: a.verbose ? 'all' : 'error',
  });
}

const t0 = performance.now();
const games = await runJobs(jobs, {
  workers,
  onResult: a.verbose ? (_, game) => {
    process.stderr.write(`seed ${game.seed} (${game.timing.totalMs.toFixed(1)} ms): ${game.leaderboard.map((e) => `${e.teamName}=${e.score}`).join(' ')}\n`);
  } : undefined,
});
const wall = performance.now() - t0;

// ---------------- summary (by label: field opponents are ~archetype)
const by = new Map();
for (const g of games) for (const r of g.results) {
  if (!by.has(r.label)) by.set(r.label, []);
  by.get(r.label).push(r);
}
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const stdev = (xs) => { const m = mean(xs); return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, xs.length - 1)); };
const summary = [...by.entries()].map(([strategy, rs]) => ({
  strategy,
  n: rs.length,
  meanScore: mean(rs.map((r) => r.score)),
  stdev: stdev(rs.map((r) => r.score)),
  meanRank: mean(rs.map((r) => r.rank)),
  winRate: rs.reduce((s, r) => s + r.win, 0) / rs.length, // per instance; ties split
  meanStores: mean(rs.map((r) => r.storesWon)),
  meanSpend: mean(rs.map((r) => r.auctionSpend)),
  bankruptRate: mean(rs.map((r) => (r.bankrupt ? 1 : 0))),
  dnqRate: mean(rs.map((r) => (r.dnq ? 1 : 0))),
  errors: rs.reduce((s, r) => s + r.errors, 0),
  rejects: rs.reduce((s, r) => s + r.rejects, 0),
})).sort((x, y) => y.meanScore - x.meanScore);

const fmt = (x, d = 0) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const rows = [['strategy', 'n', 'mean score', 'stdev', 'mean rank', 'win rate', 'stores', 'auction spend', 'bankrupt%', 'dnq%', 'errors', 'rejects']];
for (const s of summary) {
  rows.push([s.strategy, String(s.n), fmt(s.meanScore), fmt(s.stdev), fmt(s.meanRank, 2), `${fmt(s.winRate * 100, 1)}%`,
    fmt(s.meanStores, 2), fmt(s.meanSpend), `${fmt(s.bankruptRate * 100, 1)}%`, `${fmt(s.dnqRate * 100, 1)}%`, String(s.errors), String(s.rejects)]);
}
const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
const line = (r) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join('  ');
const per = games.map((g) => g.timing);
console.log(`${games.length} games · ${nBots} bots${nField ? ` (${nField} ${fieldPreset} field)` : ''} · ${a.ticks} ticks · map=${mapKind} · auction=${a.auction} ${a['round-seconds']}s rounds · latency ${a.latency} ms${a['known-ticks'] ? ' · known ticks' : ''}${a['legacy-rules'] ? ' · LEGACY rules' : ''}`);
console.log(line(rows[0]));
console.log(widths.map((w) => '-'.repeat(w)).join('  '));
for (const r of rows.slice(1)) console.log(line(r));
console.log(`timing: ${fmt(wall / games.length, 1)} ms/game wall with ${Math.min(workers, games.length)} worker(s) (per game ${fmt(mean(per.map((t) => t.totalMs)), 1)} ms = auction ${fmt(mean(per.map((t) => t.auctionMs)), 1)} + playing ${fmt(mean(per.map((t) => t.playingMs)), 1)}), total ${fmt(wall / 1000, 2)} s`);

if (a.json) {
  writeFileSync(a.json, JSON.stringify({ args: a, summary, games }, null, 2));
  console.log(`wrote ${a.json}`);
}
