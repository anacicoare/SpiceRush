#!/usr/bin/env node
// Grand league: for every (suite, preset, ticks, seed) seat ONE copy of each listed strategy into a big game whose
// other seats come from the field preset, then rank strategies across all of it.
//
//   node .github/skills/spice-tournament/scripts/league.mjs --strategies a,b,c
//        [--suites comp8,comp16,comp20,comp24,comp30,edge] [--presets field,smart,mirror,aggressive]
//        [--seeds 4] [--ticks 50 | --ticks-list 50,150,400] [--known-ticks] [--bots 21] [--workers N] [--json out.json]
//
// Effective score: bankrupt/DNQ ⇒ 0. robust = mean over suites of the strategy's mean rank (lower is better).

import { parseArgs } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../spice-agent');
const { runJobs, resolveMapKind, defaultWorkers } = await import(pathToFileURL(path.join(root, 'sim/parallel.mjs')).href);
const { presetField } = await import(pathToFileURL(path.join(root, 'sim/field.mjs')).href);

const { values: a } = parseArgs({
  options: {
    strategies: { type: 'string' },
    suites: { type: 'string', default: 'comp8,comp16,comp20,comp24,comp30,edge' },
    presets: { type: 'string', default: 'field,smart,mirror,aggressive' },
    seeds: { type: 'string', default: '4' },
    ticks: { type: 'string', default: '50' },
    'ticks-list': { type: 'string' },
    'known-ticks': { type: 'boolean', default: false },
    bots: { type: 'string', default: '21' },
    workers: { type: 'string' },
    json: { type: 'string' },
  },
});
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
if (!a.strategies) { console.error('--strategies is required'); process.exit(1); }
const strategies = list(a.strategies);
const suites = list(a.suites);
const presets = list(a.presets);
const ticksList = list(a['ticks-list'] ?? a.ticks).map(Number);
const seeds = Number(a.seeds);
const nBots = Number(a.bots);
const workers = a.workers ? Number(a.workers) : defaultWorkers();
if (strategies.length >= nBots) throw new Error(`--bots ${nBots} must exceed #strategies ${strategies.length}`);

const mapKinds = Object.fromEntries(suites.map((s) => [s, resolveMapKind([`suite:${s}`])]));
const jobs = [];
const meta = [];
for (const suite of suites) for (const preset of presets) for (const ticks of ticksList) for (let seed = 1; seed <= seeds; seed++) {
  const seats = [
    ...strategies.map((strategy) => ({ strategy, params: {}, label: strategy })),
    ...presetField(preset, nBots - strategies.length, seed).map((f) => ({ ...f, label: `~${f.label}` })),
  ];
  const shift = (seed * 7) % nBots; // rotate seats across seeds
  const lineup = seats.map((_, i) => seats[(i + shift) % nBots]);
  const ours = strategies.map((_, j) => (j - shift + nBots) % nBots); // seat index of strategy j
  jobs.push({ mapKind: mapKinds[suite], lineup, seed, rules: { playingTicks: ticks }, knownTicks: a['known-ticks'], log: 'none' });
  meta.push({ suite, preset, ticks, seed, ours });
}

const t0 = performance.now();
const games = await runJobs(jobs, { workers });
const wall = (performance.now() - t0) / 1000;

const rows = []; // { strategy, suite, preset, ticks, seed, rank, score, lost, win }
games.forEach((g, i) => {
  const m = meta[i];
  strategies.forEach((strategy, j) => {
    const r = g.results[m.ours[j]];
    rows.push({ strategy, suite: m.suite, preset: m.preset, ticks: m.ticks, seed: m.seed, rank: r.rank, score: r.score, lost: r.lost ? 1 : 0, win: r.win, errors: r.errors ?? 0 });
  });
});

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const stats = (rs) => ({
  n: rs.length, rank: mean(rs.map((r) => r.rank)), score: mean(rs.map((r) => r.score)), worst: Math.min(...rs.map((r) => r.score)),
  loss: mean(rs.map((r) => r.lost)), win: mean(rs.map((r) => r.win)), errors: rs.reduce((s, r) => s + r.errors, 0),
});
const fmt = (x) => Math.round(x).toLocaleString('en-US');
const pct = (x) => `${(x * 100).toFixed(0)}%`;
const k = (x) => (Math.abs(x) >= 1000 ? `${(x / 1000).toFixed(0)}k` : String(Math.round(x)));

const overall = strategies.map((s) => {
  const rs = rows.filter((r) => r.strategy === s);
  const robust = mean(suites.map((u) => stats(rs.filter((r) => r.suite === u)).rank));
  return { strategy: s, robust, ...stats(rs) };
}).sort((x, y) => x.robust - y.robust);

console.log(`league: ${games.length} games · ${nBots} bots · suites=${suites.join(',')} · presets=${presets.join(',')} · ticks=${ticksList.join(',')}${a['known-ticks'] ? ' (known)' : ''} · seeds=${seeds} · ${wall.toFixed(1)} s`);
console.log('\n| strategy | robust (mean suite rank) | mean rank | mean score | worst | loss% | win% | errors |');
console.log('|---|---|---|---|---|---|---|---|');
for (const o of overall) {
  console.log(`| ${o.strategy} | ${o.robust.toFixed(2)} | ${o.rank.toFixed(2)} | ${fmt(o.score)} | ${fmt(o.worst)} | ${pct(o.loss)} | ${pct(o.win)} | ${o.errors} |`);
}

// Compact breakdowns: cell = mean rank · mean score · loss%.
const breakdown = (title, key, values) => {
  if (values.length < 2 && key !== 'suite') return;
  console.log(`\nper ${title} (rank · score · loss%)`);
  console.log(`| strategy | ${values.join(' | ')} |`);
  console.log(`|---|${values.map(() => '---').join('|')}|`);
  for (const o of overall) {
    const cells = values.map((v) => {
      const st = stats(rows.filter((r) => r.strategy === o.strategy && r[key] === v));
      return `${st.rank.toFixed(1)} · ${k(st.score)} · ${pct(st.loss)}`;
    });
    console.log(`| ${o.strategy} | ${cells.join(' | ')} |`);
  }
};
breakdown('suite', 'suite', suites);
breakdown('preset', 'preset', presets);
breakdown('ticks', 'ticks', ticksList);

if (a.json) fs.writeFileSync(a.json, JSON.stringify({ args: a, overall, rows }, null, 2));
