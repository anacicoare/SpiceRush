#!/usr/bin/env node
// Paired A/B comparison of a candidate strategy vs the champion across the standard config matrix.
// For every (config, seed) the SAME game is played twice — once with the candidate in the test seat, once with
// the champion in that seat — against the same opponents. The paired score difference removes map/seat/auction
// luck, so far fewer seeds are needed than with plain tournaments.
//
//   node .github/skills/spice-tournament/scripts/compare.mjs --candidate <name> [--champion champion]
//        [--opponents economist,baseline | <preset: field|smart|mirror|aggressive|weak>] [--seeds 30]
//        [--configs short,crowded,...,stress,genmid | all]
//        [--param candidate:key=value] [--param champion:key=value] [--workers N (1 = in-process)]
//        [--legacy-rules] [--json out.json]
//
// Hard loss rules (default): a bankrupt or storeless (DNQ) test seat scores 0. The gate REJECTS any candidate
// with a loss rate > 0 in any config. Verdict per config: BETTER / WORSE / TIE (|t| < 2). Overall PROMOTE only if
// better somewhere, never WORSE, no losses, no strategy errors.

import { parseArgs } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../spice-agent');
const { runJobs, resolveMapKind, defaultWorkers } = await import(pathToFileURL(path.join(root, 'sim/parallel.mjs')).href);
const { presetField, isFieldPreset } = await import(pathToFileURL(path.join(root, 'sim/field.mjs')).href);

// map = fallback chain (first kind getMap accepts). opponents = default when --opponents is not given.
const CONFIGS = {
  short:   { ticks: 50,  bots: 8,  map: ['default'], knownTicks: false, desc: '50 ticks, 8 bots, Default map' },
  long:    { ticks: 600, bots: 8,  map: ['default'], knownTicks: true,  desc: '600 ticks, 8 bots, ticks known' },
  crowded: { ticks: 50,  bots: 20, map: ['default'], knownTicks: false, desc: '50 ticks, 20 bots, Default map' },
  sparse:  { ticks: 50,  bots: 4,  map: ['default'], knownTicks: false, desc: '50 ticks, 4 bots' },
  random:  { ticks: 100, bots: 12, map: ['random'],  knownTicks: false, desc: '100 ticks, 12 bots, random maps' },
  gen20:   { ticks: 50,  bots: 21, map: ['suite:comp20', 'gen:20', 'random'], knownTicks: false, opponents: 'field', desc: '50 ticks, 21 bots, competition-like maps, unknown field' },
  gen24:   { ticks: 60,  bots: 25, map: ['suite:comp24', 'gen:24', 'random'], knownTicks: false, opponents: 'field', desc: '60 ticks, 25 bots, competition-like maps, unknown field' },
  genlong: { ticks: 400, bots: 21, map: ['gen:20', 'random'], knownTicks: true, opponents: 'field', desc: '400 ticks, 21 bots, ticks known, unknown field' },
  edge:    { ticks: 50,  bots: 16, map: ['suite:edge', 'random'], knownTicks: false, desc: '50 ticks, 16 bots, edge-case maps' },
  // stress: field preset cycles by seed % 3 (ignores --opponents) so one row covers competent/mirror/overbidding fields.
  stress:  { ticks: 50,  bots: 21, map: ['suite:comp20', 'gen:20', 'random'], knownTicks: false, presets: ['smart', 'mirror', 'aggressive'], desc: '50 ticks, 21 bots, comp maps, smart/mirror/aggressive fields' },
  genmid:  { ticks: 150, bots: 21, map: ['suite:comp20', 'gen:20', 'random'], knownTicks: false, opponents: 'field', desc: '150 ticks, 21 bots, comp maps, ticks unknown, unknown field' },
  scarce:     { ticks: 50,  bots: 21, map: ['suite:scarce', 'gen:20', 'random'], knownTicks: false, opponents: 'field', desc: '50 ticks, 21 bots, supply-contention maps (supply 0.6–0.9× demand, 3–5 suppliers)' },
  scarcelong: { ticks: 150, bots: 21, map: ['suite:scarce', 'gen:20', 'random'], knownTicks: false, opponents: 'field', desc: '150 ticks, 21 bots, supply-contention maps, ticks unknown' },
  mono:       { ticks: 50,  bots: 21, map: ['suite:mono', 'gen:20', 'random'], knownTicks: false, opponents: 'field', desc: '50 ticks, 21 bots, lone-store + crowded zones, high multi-zone share' },
  monolong:   { ticks: 150, bots: 21, map: ['suite:mono', 'gen:20', 'random'], knownTicks: false, opponents: 'field', desc: '150 ticks, 21 bots, lone/crowded-zone maps, ticks unknown' },
  big:        { ticks: 50,  bots: 30, map: ['suite:big', 'gen:27', 'random'], knownTicks: false, opponents: 'field', desc: '50 ticks, 30 bots, 72–90 store maps (long auction)' },
  mirrorlong: { ticks: 150, bots: 21, map: ['suite:comp20', 'gen:20', 'random'], knownTicks: false, presets: ['mirror'], desc: '150 ticks, 21 bots, field of champion copies, ticks unknown' },
  // Announced competition shape (2026-12-05): 40 stores, ~500 ticks, 20+ teams.
  s40a:     { ticks: 500, bots: 21, map: ['suite:s40a'], knownTicks: true,  opponents: 'field', desc: '500 ticks known, 21 bots, 40 stores, pop 6,700' },
  s40b:     { ticks: 500, bots: 21, map: ['suite:s40b'], knownTicks: true,  opponents: 'field', desc: '500 ticks known, 21 bots, 40 stores, pop 4,355' },
  s40smart: { ticks: 500, bots: 21, map: ['suite:s40a'], knownTicks: true,  presets: ['smart', 'mirror'], desc: '500 ticks known, 21 bots, 40 stores, competent/mirror fields' },
  s40crowd: { ticks: 500, bots: 25, map: ['suite:s40b'], knownTicks: true,  opponents: 'field', desc: '500 ticks known, 25 bots for 40 stores (slots < demand)' },
  s40u:     { ticks: 480, bots: 21, map: ['suite:s40a'], knownTicks: false, opponents: 'field', desc: '480 ticks NOT passed to bots, 21 bots, 40 stores' },
};
const DEFAULT_CONFIGS = 'short,long,crowded,random,gen20,gen24,edge';

const { values: a } = parseArgs({
  options: {
    candidate: { type: 'string' },
    champion: { type: 'string', default: 'champion' },
    opponents: { type: 'string' },
    seeds: { type: 'string', default: '30' },
    configs: { type: 'string', default: DEFAULT_CONFIGS },
    param: { type: 'string', multiple: true, default: [] },
    workers: { type: 'string' },
    'legacy-rules': { type: 'boolean', default: false },
    json: { type: 'string' },
  },
});
if (!a.candidate) {
  console.error('--candidate is required');
  process.exit(1);
}

const parseValue = (raw) => {
  const n = Number(raw);
  return raw === 'true' ? true : raw === 'false' ? false : Number.isFinite(n) && raw !== '' ? n : raw;
};
const params = { candidate: {}, champion: {} };
for (const p of a.param) {
  const m = /^(candidate|champion):([\w.-]+)=(.*)$/.exec(p);
  if (!m) throw new Error(`bad --param ${p} (expected candidate:key=value or champion:key=value)`);
  params[m[1]][m[2]] = parseValue(m[3]);
}

const seeds = Number(a.seeds);
const workers = a.workers ? Number(a.workers) : defaultWorkers();
const configNames = (a.configs === 'all' ? Object.keys(CONFIGS) : a.configs.split(',').map((s) => s.trim()).filter(Boolean));
for (const name of configNames) {
  if (!CONFIGS[name]) throw new Error(`unknown config ${name}; known: ${Object.keys(CONFIGS).join(', ')}, all`);
}
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const sd = (xs) => { const m = mean(xs); return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, xs.length - 1)); };
const fmt = (x) => Math.round(x).toLocaleString('en-US');
const pct = (x) => `${(x * 100).toFixed(0)}%`;

/** Same lineup for candidate and champion except the test seat (paired). */
function job(cfg, seed, testStrategy, testParams) {
  const n = cfg.bots;
  const testSeat = seed % n; // rotate the test seat across seeds
  const preset = cfg.presets ? cfg.presets[seed % cfg.presets.length]
    : cfg.opponentList.length === 1 && isFieldPreset(cfg.opponentList[0]) ? cfg.opponentList[0] : null;
  const field = preset ? presetField(preset, n - 1, seed) : null;
  const lineup = [];
  for (let i = 0, k = 0; i < n; i++) {
    if (i === testSeat) lineup.push({ strategy: testStrategy, params: testParams, label: 'TEST' });
    else if (field) lineup.push(field[k++]);
    else lineup.push({ strategy: cfg.opponentList[(k++ + seed) % cfg.opponentList.length], params: {} });
  }
  return {
    mapKind: cfg.mapKind, lineup, seed, testSeat,
    rules: { playingTicks: cfg.ticks, legacy: a['legacy-rules'] }, knownTicks: cfg.knownTicks, log: 'none',
  };
}

const pick = (g, seat) => {
  const r = g.results[seat];
  return {
    score: r.score, raw: r.rawScore, rank: r.rank, stores: r.storesWon, spend: r.auctionSpend, errors: r.errors ?? 0,
    dnq: r.dnq ? 1 : 0, bankrupt: r.bankrupt ? 1 : 0, lost: r.lost ? 1 : 0,
  };
};
const side = (xs) => ({
  mean: mean(xs.map((x) => x.score)), worst: Math.min(...xs.map((x) => x.score)), rank: mean(xs.map((x) => x.rank)),
  dnq: mean(xs.map((x) => x.dnq)), bankrupt: mean(xs.map((x) => x.bankrupt)), loss: mean(xs.map((x) => x.lost)),
  spend: mean(xs.map((x) => x.spend)), errors: xs.reduce((s, x) => s + x.errors, 0),
});

const t0 = performance.now();
const jobs = [];
const cfgs = configNames.map((name) => {
  const base = CONFIGS[name];
  const opponents = base.presets ? base.presets.join('|') : a.opponents ?? base.opponents ?? 'economist,baseline';
  const cfg = { ...base, name, mapKind: resolveMapKind(base.map), opponentList: opponents.split(',').map((s) => s.trim()).filter(Boolean) };
  cfg.first = jobs.length;
  for (let s = 1; s <= seeds; s++) jobs.push(job(cfg, s, a.candidate, params.candidate), job(cfg, s, a.champion, params.champion));
  return cfg;
});
const games = await runJobs(jobs, { workers });

const report = cfgs.map((cfg) => {
  const cand = [];
  const champ = [];
  for (let s = 0; s < seeds; s++) {
    const i = cfg.first + 2 * s;
    cand.push(pick(games[i], jobs[i].testSeat));
    champ.push(pick(games[i + 1], jobs[i + 1].testSeat));
  }
  const diffs = cand.map((c, i) => c.score - champ[i].score);
  const md = mean(diffs);
  const se = sd(diffs) / Math.sqrt(diffs.length);
  const t = se > 0 ? md / se : (md === 0 ? 0 : Math.sign(md) * Infinity);
  const verdict = Math.abs(t) < 2 ? 'TIE' : t > 0 ? 'BETTER' : 'WORSE';
  return {
    config: cfg.name, desc: cfg.desc, map: cfg.mapKind, opponents: cfg.opponentList.join('/'), seeds,
    candidate: side(cand), champion: side(champ), meanDiff: md, se, t, verdict,
  };
});

console.log(`candidate=${a.candidate} champion=${a.champion} seeds=${seeds} workers=${Math.min(workers, jobs.length)}${a['legacy-rules'] ? ' LEGACY rules' : ''}`);
for (const r of report) console.log(`  ${r.config}: ${r.desc} · map=${r.map} · opponents=${r.opponents}`);
console.log('\n| config | candidate mean | champion mean | Δ mean (±SE) | t | cand rank | champ rank | cand loss% (bk/dnq) | champ loss% (bk/dnq) | cand worst | errors c/h | verdict |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
const lossCell = (x) => `${pct(x.loss)} (${pct(x.bankrupt)}/${pct(x.dnq)})`;
for (const r of report) {
  console.log(`| ${r.config} | ${fmt(r.candidate.mean)} | ${fmt(r.champion.mean)} | ${fmt(r.meanDiff)} (±${fmt(r.se)}) | ${r.t.toFixed(2)} | ${r.candidate.rank.toFixed(2)} | ${r.champion.rank.toFixed(2)} | ${lossCell(r.candidate)} | ${lossCell(r.champion)} | ${fmt(r.candidate.worst)} | ${r.candidate.errors}/${r.champion.errors} | ${r.verdict} |`);
}
const reasons = [];
const worse = report.filter((r) => r.verdict === 'WORSE').map((r) => r.config);
if (worse.length) reasons.push(`worse in ${worse.join(',')}`);
if (report.some((r) => r.candidate.errors > 0)) reasons.push('strategy errors');
const lossy = report.filter((r) => r.candidate.loss > 0);
if (lossy.length) reasons.push(`candidate lost games (bankrupt/DNQ) in ${lossy.map((r) => `${r.config} ${pct(r.candidate.loss)}`).join(', ')}`);
const dnqWorse = report.filter((r) => r.candidate.dnq > r.champion.dnq).map((r) => r.config);
if (dnqWorse.length) reasons.push(`higher DNQ rate in ${dnqWorse.join(',')}`);
if (!report.some((r) => r.verdict === 'BETTER')) reasons.push('not better in any config');
const avgGain = mean(report.map((r) => r.meanDiff / Math.max(1, r.champion.mean)));
const promote = reasons.length === 0;
console.log(`\nmean relative gain ${(avgGain * 100).toFixed(2)}%  ·  ${jobs.length} games in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
console.log(`OVERALL: ${promote ? 'PROMOTE' : `REJECT (${reasons.join('; ')})`}`);
if (a.json) fs.writeFileSync(a.json, JSON.stringify({ args: a, report, promote, reasons }, null, 2));
process.exitCode = promote ? 0 : 2;
