#!/usr/bin/env node
// Win-rate benchmark for the announced competition shape: ONE copy of the test strategy vs 20 opponents drawn from
// a field preset, on 40-store maps, ~500 ticks, 10 s sequential auction rounds. Reports how often the strategy
// finishes 1st (win%), mean rank, top-3%, mean score and losses (bankrupt / no store).
//
//   node .github/skills/spice-tournament/scripts/winrate.mjs --strategies economist-v4,ultimate [--games 60]
//        [--suites s40a,s40b] [--presets field,smart,aggressive,mirror] [--ticks 500] [--bots 21]
//        [--param strategy:key=value ...] [--workers N] [--json out.json]
//        [--test-latency lo,hi] [--test-proc-ms N] [--field-latency lo,hi]
//        [--no-known-ticks | --tick-hint N]   (bots get no game length / an approximate one N during the auction;
//                                              the duration probe corrects it at PLAYING start, like the live runner)
//
// Every strategy plays the SAME games (same map, seat, opponents, seed): the test seat is swapped per strategy.
// Latency (sim default [5,30] ms one-way, random per request): --test-latency / --test-proc-ms (fixed client delay
// before each bid send) apply ONLY to the test seat; --field-latency to every other seat. Presets mirror7/mirror7x
// (all-champion field; x = no jitter → exact bid ties) and targeters7 probe "rivals value shops like us".

import { parseArgs } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../spice-agent');
const { runJobs, defaultWorkers, resolveMapKind } = await import(pathToFileURL(path.join(root, 'sim/parallel.mjs')).href);
const { presetField } = await import(pathToFileURL(path.join(root, 'sim/field.mjs')).href);

const { values: a } = parseArgs({
  options: {
    strategies: { type: 'string' },
    games: { type: 'string', default: '60' },
    suites: { type: 'string', default: 's40a,s40b' },
    presets: { type: 'string', default: 'field,smart,aggressive,mirror' },
    ticks: { type: 'string', default: '500' },
    'known-ticks': { type: 'boolean', default: true },
    'tick-hint': { type: 'string' },
    'test-ticks': { type: 'string' },
    bots: { type: 'string', default: '21' },
    'round-seconds': { type: 'string', default: '10' },
    param: { type: 'string', multiple: true, default: [] },
    workers: { type: 'string' },
    'seed-start': { type: 'string', default: '1' },
    json: { type: 'string' },
    'test-latency': { type: 'string' },
    'test-proc-ms': { type: 'string' },
    'field-latency': { type: 'string' },
  },
  allowNegative: true,
});
if (!a.strategies) { console.error('--strategies is required'); process.exit(1); }

const parseValue = (raw) => {
  const n = Number(raw);
  return raw === 'true' ? true : raw === 'false' ? false : Number.isFinite(n) && raw !== '' ? n : raw;
};
const strategies = a.strategies.split(',').map((s) => s.trim()).filter(Boolean);
const params = Object.fromEntries(strategies.map((s) => [s, {}]));
for (const p of a.param) {
  const m = /^([\w.-]+):([\w.-]+)=(.*)$/.exec(p);
  if (!m || !params[m[1]]) throw new Error(`bad --param ${p} (expected <strategy in --strategies>:key=value)`);
  params[m[1]][m[2]] = parseValue(m[3]);
}
const suites = a.suites.split(',').map((s) => s.trim());
const presets = a.presets.split(',').map((s) => s.trim());
const games = Number(a.games);
const bots = Number(a.bots);
const seed0 = Number(a['seed-start']);
const parseRange = (flag) => {
  if (a[flag] == null) return undefined;
  const r = a[flag].split(',').map(Number);
  if (r.length !== 2 || !r.every((x) => Number.isFinite(x) && x >= 0) || r[0] > r[1]) throw new Error(`bad --${flag} ${a[flag]} (expected lo,hi ms)`);
  return r;
};
const testLatency = parseRange('test-latency');
const fieldLatency = parseRange('field-latency');
const testProcMs = a['test-proc-ms'] == null ? undefined : Number(a['test-proc-ms']);
if (testProcMs !== undefined && !(testProcMs >= 0)) throw new Error(`bad --test-proc-ms ${a['test-proc-ms']}`);
const testNet = { ...(testLatency && { latency: testLatency }), ...(testProcMs !== undefined && { procMs: testProcMs }) };
// --test-ticks known|unknown|N: game-length knowledge of the test seat only (the field follows --known-ticks/--tick-hint).
if (a['test-ticks'] === 'unknown') testNet.knownTicks = false;
else if (a['test-ticks'] === 'known') { testNet.knownTicks = true; testNet.tickHint = Number(a.ticks); }
else if (a['test-ticks'] != null) { testNet.knownTicks = true; testNet.tickHint = Number(a['test-ticks']); }
const fieldNet = fieldLatency ? { latency: fieldLatency } : {};

const jobs = [];
for (let g = 0; g < games; g++) {
  const seed = seed0 + g;
  const suite = suites[g % suites.length];
  const preset = presets[Math.floor(g / suites.length) % presets.length];
  const seat = seed % bots;
  const field = presetField(preset, bots - 1, seed);
  for (const s of strategies) {
    const lineup = [];
    for (let i = 0, k = 0; i < bots; i++) lineup.push(i === seat ? { strategy: s, params: params[s], label: 'TEST', ...testNet } : { ...field[k++], ...fieldNet });
    jobs.push({
      key: { g, s, suite, preset, seat },
      mapKind: resolveMapKind([`suite:${suite}`]), mapSeed: seed, lineup, seed,
      rules: { playingTicks: Number(a.ticks) }, auction: { roundDurationSeconds: Number(a['round-seconds']) },
      knownTicks: a['known-ticks'], ...(a['tick-hint'] != null && { tickHint: Number(a['tick-hint']) }), log: 'none',
    });
  }
}
const t0 = performance.now();
const results = await runJobs(jobs.map(({ key, ...j }) => j), { workers: a.workers ? Number(a.workers) : defaultWorkers() });

const by = new Map(strategies.map((s) => [s, []]));
results.forEach((game, i) => {
  const { s, suite, preset, seat } = jobs[i].key;
  const r = game.results[seat];
  const best = game.results.reduce((m, x) => Math.max(m, x.score), -Infinity);
  const others = game.results.filter((x, j) => j !== seat);
  const bestOther = others.reduce((m, x) => (x.score > m.score ? x : m), others[0]);
  by.get(s).push({ suite, preset, rank: r.rank, win: r.score >= best && r.score > bestOther.score ? 1 : 0, score: r.score,
    lost: r.lost ? 1 : 0, spend: r.auctionSpend, gapToBest: r.score - bestOther.score, bestOther: bestOther.strategy,
    rev: r.revenue, bestRev: bestOther.revenue, bestSpend: bestOther.auctionSpend, seed: jobs[i].seed });
});

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const fmt = (x) => Math.round(x).toLocaleString('en-US');
const pct = (x) => `${(100 * x).toFixed(1)}%`;
console.log(`winrate: ${games} games × ${strategies.length} strategies · ${bots} bots · suites=${suites.join(',')} · presets=${presets.join(',')} · ${a.ticks} ticks${a['tick-hint'] != null ? ` (bots told ${a['tick-hint']})` : a['known-ticks'] ? ' (known)' : ' (unknown)'}${a['test-ticks'] != null ? ` · test seat ticks=${a['test-ticks']}` : ''} · ${a['round-seconds']} s rounds${testLatency ? ` · test-latency=${testLatency}` : ''}${testProcMs !== undefined ? ` · test-proc-ms=${testProcMs}` : ''}${fieldLatency ? ` · field-latency=${fieldLatency}` : ''} · ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);
console.log('| strategy | WIN % | top-3 % | mean rank | mean score | median gap to best rival | loss % | spend |');
console.log('|---|---|---|---|---|---|---|---|');
const summary = [];
for (const s of strategies) {
  const xs = by.get(s);
  const gaps = xs.map((x) => x.gapToBest).sort((p, q) => p - q);
  const row = { strategy: s, win: mean(xs.map((x) => x.win)), top3: mean(xs.map((x) => (x.rank <= 3 ? 1 : 0))), rank: mean(xs.map((x) => x.rank)),
    score: mean(xs.map((x) => x.score)), medGap: gaps[Math.floor(gaps.length / 2)], loss: mean(xs.map((x) => x.lost)), spend: mean(xs.map((x) => x.spend)) };
  summary.push(row);
  console.log(`| ${s} | **${pct(row.win)}** | ${pct(row.top3)} | ${row.rank.toFixed(2)} | ${fmt(row.score)} | ${fmt(row.medGap)} | ${pct(row.loss)} | ${fmt(row.spend)} |`);
}
console.log('\nwin % by preset × suite');
const cells = [];
for (const p of presets) for (const su of suites) cells.push([p, su]);
console.log(`| strategy | ${cells.map(([p, su]) => `${p}/${su}`).join(' | ')} |`);
console.log(`|---|${cells.map(() => '---').join('|')}|`);
for (const s of strategies) {
  const xs = by.get(s);
  console.log(`| ${s} | ${cells.map(([p, su]) => { const c = xs.filter((x) => x.preset === p && x.suite === su); return c.length ? `${pct(mean(c.map((x) => x.win)))} (${c.length})` : '—'; }).join(' | ')} |`);
}
console.log('\nwho beats us (best rival strategy when not winning):');
for (const s of strategies) {
  const lost = by.get(s).filter((x) => !x.win);
  console.log(`  ${s}: when not winning — our revenue ${fmt(mean(lost.map((x) => x.rev)))} vs best rival ${fmt(mean(lost.map((x) => x.bestRev)))}; our spend ${fmt(mean(lost.map((x) => x.spend)))} vs ${fmt(mean(lost.map((x) => x.bestSpend)))}`);
}
for (const s of strategies) {
  const cnt = {};
  for (const x of by.get(s)) if (!x.win) cnt[x.bestOther] = (cnt[x.bestOther] ?? 0) + 1;
  console.log(`  ${s}: ${Object.entries(cnt).sort((p, q) => q[1] - p[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}
if (a.json) fs.writeFileSync(a.json, JSON.stringify({ args: a, summary, games: Object.fromEntries(by) }, null, 2));
