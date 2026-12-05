#!/usr/bin/env node
// Live arena: create + publish a game on the local server, launch one bot per team, start the auction,
// wait for FINISHED (admin status polling — never relies on bots exiting), print the leaderboard.
//
//   node arena/live-arena.mjs --strategies economist,baseline*3 [--games 1] [--ticks 50] [--tick-ms 500]
//        [--round-s 1] [--starting-balance 100000] [--auction-strategy ZONE_PARALLEL] [--map-id <id>]
//        [--server http://localhost:8080] [--secret changeme-local] [--param economist:key=value ...]
//        [--log warn] [--echo] [--json] [--out results.json] [--analyze] [--force]
//        [--bot-timeout-s N] [--bot-arg IDX=--flag=value ...] [--restart-bot IDX@TICK ...]
//
// Up to 30 bots: the 8 demo teams plus "Arena NN" teams created once via the admin API (keys cached in
// arena/.keys.json). Bot stderr goes to <log-dir>/game-<id>/<team>.log; WARN/ERROR lines are echoed.

import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { AdminClient } from '../src/client.mjs';
import { ensureRoster } from './keys.mjs';
import { analyzeLog, printReport } from './analyze-log.mjs';

const { values: a } = parseArgs({
  allowNegative: true, // enables --no-pass-ticks (unknown game length for bots)
  options: {
    strategies: { type: 'string', default: 'economist,baseline,baseline,baseline' },
    games: { type: 'string', default: '1' },
    ticks: { type: 'string', default: '50' },
    'tick-ms': { type: 'string', default: '500' },
    'round-s': { type: 'string', default: '1' },
    'starting-balance': { type: 'string', default: '100000' },
    'auction-strategy': { type: 'string' },
    'map-id': { type: 'string' },
    server: { type: 'string', default: 'http://localhost:8080' },
    secret: { type: 'string', default: 'changeme-local' },
    param: { type: 'string', multiple: true, default: [] },
    'pass-ticks': { type: 'boolean', default: true },
    log: { type: 'string', default: 'info' },
    'log-dir': { type: 'string', default: '/tmp/spice-arena' },
    'server-log': { type: 'string', default: '/tmp/spice-server.log' },
    echo: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    out: { type: 'string' },
    analyze: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    'bot-timeout-s': { type: 'string' },
    'bot-arg': { type: 'string', multiple: true, default: [] },
    'restart-bot': { type: 'string', multiple: true, default: [] },
  },
});

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, '..', 'src', 'runner.mjs');
const admin = new AdminClient({ server: a.server, secret: a.secret });
const timers = new Set();
const sleep = (ms) => new Promise((r) => { const t = setTimeout(() => { timers.delete(t); r(); }, ms); timers.add(t); });
// Human output goes to stderr when --json owns stdout.
const say = (...x) => (a.json ? console.error : console.log)(...x);
const note = (msg) => console.error(`[arena] ${msg}`);
const table = (rows) => { if (a.json) { const c = console.log; console.log = console.error; console.table(rows); console.log = c; } else console.table(rows); };

const strategies = a.strategies.split(',').map((s) => s.trim()).filter(Boolean)
  .flatMap((s) => { const m = /^(.+)\*(\d+)$/.exec(s); return m ? Array(Number(m[2])).fill(m[1]) : [s]; });
const botArgs = new Map();
for (const ba of a['bot-arg']) {
  const i = ba.indexOf('=');
  const idx = Number(ba.slice(0, i));
  botArgs.set(idx, [...(botArgs.get(idx) ?? []), ba.slice(i + 1)]);
}
const restarts = a['restart-bot'].map((r) => { const [i, t] = r.split('@').map(Number); return { idx: i, tick: t, done: false }; });

// ---------------- child process bookkeeping (always cleaned up) ----------------
const children = new Set();
let currentGameId = null;
let shuttingDown = false;
function killAll(signal = 'SIGKILL') { for (const c of children) { try { c.kill(signal); } catch { /* gone */ } } }
process.on('exit', () => killAll('SIGKILL'));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, async () => {
    if (shuttingDown) process.exit(130);
    shuttingDown = true;
    note(`${sig}: stopping bots${currentGameId ? ` and cancelling game ${currentGameId}` : ''}`);
    killAll('SIGTERM');
    if (currentGameId) await admin.request('POST', `/admin/game/${currentGameId}/cancel`).catch(() => {});
    killAll('SIGKILL');
    process.exit(130);
  });
}

const paramsFor = (strategy) => a.param
  .filter((p) => p.startsWith(strategy + ':'))
  .flatMap((p) => ['--param', p.slice(strategy.length + 1)]);

function launchBot(bot, gameDir, hardTimeoutMs) {
  // `--api-key=<key>` form: generated keys may start with '-', which parseArgs rejects as ambiguous.
  const argv = [runner, `--api-key=${bot.key}`, '--strategy', bot.strategy, '--log', a.log, ...paramsFor(bot.strategy), ...(botArgs.get(bot.idx) ?? [])];
  if (a['pass-ticks']) argv.push('--playing-ticks', a.ticks);
  const p = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(p);
  bot.proc = p;
  bot.launches = (bot.launches ?? 0) + 1;
  const logFile = fs.createWriteStream(path.join(gameDir, `${bot.name.replace(/\W+/g, '_')}.log`), { flags: 'a' });
  let outBuf = '';
  p.stdout.on('data', (d) => {
    outBuf += d.toString();
    let i;
    while ((i = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, i); outBuf = outBuf.slice(i + 1);
      try { const r = JSON.parse(line); if (r.finished || !bot.report) bot.report = r; } catch { /* ignore */ }
    }
  });
  let errBuf = '';
  p.stderr.on('data', (d) => {
    logFile.write(d);
    errBuf += d.toString();
    let i;
    while ((i = errBuf.indexOf('\n')) >= 0) {
      const line = errBuf.slice(0, i); errBuf = errBuf.slice(i + 1);
      if (a.echo || /WARN|ERROR|FINISHED/.test(line)) process.stderr.write(`  ${bot.strategy.padEnd(10)} ${line}\n`);
    }
  });
  const hard = setTimeout(() => { note(`bot ${bot.name} exceeded hard timeout; killing`); p.kill('SIGKILL'); }, hardTimeoutMs);
  bot.exited = new Promise((res) => p.on('exit', (code, signal) => {
    clearTimeout(hard);
    children.delete(p);
    logFile.end();
    if (bot.proc === p) { bot.exitCode = code; bot.exitSignal = signal; }
    res();
  }));
}

async function stopBots(bots, graceMs) {
  const live = () => bots.filter((b) => b.proc && b.proc.exitCode == null && b.proc.signalCode == null);
  const deadline = Date.now() + graceMs;
  while (live().length && Date.now() < deadline) await sleep(100);
  for (const b of live()) { b.forced = true; b.proc.kill('SIGTERM'); }
  const d2 = Date.now() + 2000;
  while (live().length && Date.now() < d2) await sleep(100);
  for (const b of live()) b.proc.kill('SIGKILL');
  await Promise.all(bots.map((b) => b.exited));
}

async function ensureNoRunningGame() {
  const status = await admin.request('GET', '/admin/status');
  if (status?.phase !== 'AUCTION' && status?.phase !== 'PLAYING') return;
  if (!a.force) throw new Error(`a game is running (phase ${status.phase}); pass --force to cancel it`);
  const games = await admin.request('GET', '/admin/games');
  for (const g of games) if (g.status === 'AUCTION' || g.status === 'PLAYING') await admin.request('POST', `/admin/game/${g.id ?? g.gameId}/cancel`);
}

async function runGame(gameNo, roster) {
  await ensureNoRunningGame();
  const ticks = Number(a.ticks); const tickMs = Number(a['tick-ms']); const roundS = Number(a['round-s']);
  const init = await admin.request('POST', '/admin/game/init', {
    name: `arena ${new Date().toISOString()} #${gameNo}`,
    tickIntervalMs: tickMs, playingTicks: ticks, auctionRoundDurationSeconds: roundS,
    startingBalance: Number(a['starting-balance']),
    participatingTeamIds: roster.map((r) => r.id), mapId: a['map-id'] ? Number(a['map-id']) : null,
    ...(a['auction-strategy'] ? { auctionStrategy: a['auction-strategy'] } : {}),
  });
  const gameId = init.gameId ?? init.id;
  currentGameId = gameId;
  await admin.request('POST', `/admin/game/${gameId}/publish`);
  const gs = await (await fetch(`${a.server}/game/state`, { headers: { 'X-Admin-Secret': a.secret } })).json().catch(() => ({}));
  const nStores = gs.stores?.length || 30;
  const expectedMs = nStores * (roundS * 1000 + 400) + ticks * tickMs;
  const hardMs = a['bot-timeout-s'] ? Number(a['bot-timeout-s']) * 1000 : expectedMs + 60_000;
  const gameDir = path.join(a['log-dir'], `game-${gameId}`);
  fs.mkdirSync(gameDir, { recursive: true });

  const bots = roster.map((r) => ({ ...r }));
  for (const b of bots) launchBot(b, gameDir, hardMs);

  // Wait (bounded) until every bot is connected in the lobby.
  let connected = 0;
  for (let i = 0; i < 75; i++) {
    const lobby = await admin.request('GET', '/admin/lobby').catch(() => null);
    const list = lobby?.teams ?? [];
    connected = list.filter((t) => t.connected && bots.some((b) => b.name === t.name)).length;
    if (connected >= bots.length) break;
    await sleep(200);
  }
  if (connected < bots.length) note(`only ${connected}/${bots.length} bots connected; starting anyway`);
  const t0 = Date.now();
  await admin.request('POST', `/admin/game/${gameId}/start-auction`);
  note(`game ${gameId} (#${gameNo}) auction started with ${bots.length} bots; logs in ${gameDir}; hard timeout ${(hardMs / 1000).toFixed(0)} s`);

  // Authoritative end detection: admin status polling.
  let st = null;
  while (Date.now() - t0 < hardMs) {
    st = await admin.request('GET', `/admin/game/${gameId}/status`).catch((e) => { note(`status poll: ${e.message}`); return st; });
    if (st?.status === 'FINISHED' || st?.status === 'CANCELLED') break;
    // /admin/game/{id}/status persists currentTick only at finish (stays 0 while PLAYING);
    // /admin/status reports the live tick.
    const liveTick = restarts.some((r) => !r.done) && st?.status === 'PLAYING'
      ? (await admin.request('GET', '/admin/status').catch(() => null))?.tick ?? -1 : -1;
    for (const r of restarts) {
      if (r.done || st?.status !== 'PLAYING' || liveTick < r.tick) continue;
      r.done = true;
      const b = bots[r.idx];
      if (!b) continue;
      note(`RESTART: killing ${b.name} (bot ${r.idx}) at tick ${liveTick} and relaunching`);
      b.proc.kill('SIGKILL');
      await b.exited;
      launchBot(b, gameDir, hardMs);
    }
    await sleep(st?.status === 'PLAYING' ? 250 : 500);
  }
  if (st?.status !== 'FINISHED' && st?.status !== 'CANCELLED') {
    note(`game ${gameId} did not finish within ${(hardMs / 1000).toFixed(0)} s (status ${st?.status}); cancelling`);
    await admin.request('POST', `/admin/game/${gameId}/cancel`).catch((e) => note(`cancel: ${e.message}`));
  }
  await stopBots(bots, 5000);
  currentGameId = null;

  let standings = [];
  try {
    const res = await admin.request('GET', `/admin/game/${gameId}/results`);
    standings = res.standings ?? [];
  } catch (e) {
    note(`results: ${e.message}; falling back to /leaderboard`);
    const lb = await (await fetch(`${a.server}/leaderboard`, { headers: { 'X-Admin-Secret': a.secret } })).json().catch(() => []);
    standings = lb.map((e, i) => ({ rank: i + 1, teamName: e.teamName, finalScore: e.score, balance: e.balance, totalRevenue: e.totalRevenue }));
  }
  const byName = new Map(bots.map((b) => [b.name, b]));
  const rows = standings.filter((s) => byName.has(s.teamName)).map((s) => {
    const b = byName.get(s.teamName);
    const q = b.report?.stats?.qa ?? {};
    const lat = b.report?.stats?.latency ?? {};
    return {
      rank: s.rank, team: s.teamName, strategy: b.strategy, score: s.finalScore, balance: s.balance, revenue: s.totalRevenue,
      inv: s.inventoryValue ?? null, refund: s.contractRefundValue ?? null, stores: s.ownedStores ?? null,
      exit: b.exitSignal ?? b.exitCode, forced: !!b.forced, launches: b.launches, reported: !!b.report?.finished,
      overflow: q.overflow ?? null, soldOut: q.soldOutTicks ?? null, noPrice: q.noPriceTicks ?? null,
      qExpired: q.queuedExpired ?? null, liveEnd: q.liveAtEnd ?? null,
      tickP95: lat.tickToActionsMs?.p95 ?? null, bidP50: lat.bidFirstMs?.p50 ?? null,
      stats: b.report?.stats ?? null,
    };
  });
  let analysis = null;
  if (a.analyze) {
    try { analysis = analyzeLog(fs.readFileSync(a['server-log'], 'utf8'), gameId); } catch (e) { note(`analyze: ${e.message}`); }
  }
  return { gameId, gameNo, elapsedS: (Date.now() - t0) / 1000, status: st?.status, rows, analysis };
}

// ---------------- main ----------------
const roster = (await ensureRoster(admin, a.server, strategies.length, note)).map((r, i) => ({ ...r, idx: i, strategy: strategies[i] }));
const games = [];
try {
  for (let g = 1; g <= Number(a.games); g++) {
    const res = await runGame(g, roster);
    games.push(res);
    say(`\n== game ${res.gameId} (#${g}/${a.games}) ${res.status} in ${res.elapsedS.toFixed(1)} s ==`);
    table(res.rows.map(({ stats, ...r }) => r));
    if (res.analysis) printReport(res.analysis, say);
  }
} catch (e) {
  note(`error: ${e.stack ?? e.message}`);
  process.exitCode = 1;
}

// Aggregate per strategy.
const agg = new Map();
for (const g of games) {
  for (const r of g.rows) {
    const s = agg.get(r.strategy) ?? { strategy: r.strategy, n: 0, score: 0, rank: 0, wins: 0, revenue: 0 };
    s.n++; s.score += r.score; s.rank += r.rank; s.revenue += r.revenue; if (r.rank === 1) s.wins++;
    agg.set(r.strategy, s);
  }
}
const aggregate = [...agg.values()].map((s) => ({
  strategy: s.strategy, botGames: s.n, meanScore: Math.round(s.score / s.n), meanRank: Math.round((s.rank / s.n) * 100) / 100,
  wins: s.wins, meanRevenue: Math.round(s.revenue / s.n),
})).sort((x, y) => y.meanScore - x.meanScore);
if (games.length > 1 || a.json) { say(`\n== aggregate over ${games.length} game(s) ==`); table(aggregate); }
const result = { config: { ...a, strategies }, games, aggregate };
if (a.json) console.log(JSON.stringify(result));
if (a.out) fs.writeFileSync(a.out, JSON.stringify(result, null, 2));
for (const t of timers) clearTimeout(t);
process.exit(process.exitCode ?? 0);
