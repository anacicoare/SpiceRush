// One full simulated game: bootstrap → auction (simulated time + latency) → PLAYING ticks → final leaderboard.

import { mulberry32 } from '../src/world.mjs';
import { Engine, DEFAULT_RULES } from './engine.mjs';
import { SimServer } from './server.mjs';
import { SimBot } from './bot.mjs';
import { runAuctionPhase } from './auction.mjs';

export const DEFAULT_AUCTION = Object.freeze({
  roundDurationSeconds: 10,
  pollIntervalMs: 250,
  bidCooldownMs: 500,
  maxStoresPerTeam: 2,
  minBid: 1,
  maxBid: 1_000_000,
});

function shuffled(list, rng) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * @param o {
 *   map,                         // map object (maps.mjs)
 *   lineup: [{ strategy, params, factory?, latency?, procMs? }],   // factory(params) → instance bypasses the registry;
 *                                // per-seat latency [lo,hi] overrides the game-level one; procMs = extra fixed
 *                                // client delay before each bid request is sent (default 0)
 *   seed = 1,
 *   rules = {},                  // Engine rule overrides (playingTicks, startingBalance, ...)
 *   auction = {},                // auction settings overrides (DEFAULT_AUCTION)
 *   auctionMode = 'SEQUENTIAL',  // or 'ZONE_PARALLEL'
 *   knownTicks = false,          // bots get playingTicks during AUCTION (runner --playing-ticks)
 *   tickHint,                    // bots get this (possibly wrong) game length during AUCTION instead of the real one;
 *                                // corrected at PLAYING start by the duration probe exactly like the live runner
 *   latency = [5, 30],           // one-way request latency range (ms)
 *   tickIntervalMs = 2000,
 *   checkViews = false,          // deep-freeze shared auction views (catch strategies that mutate the view)
 *   log = () => {},
 * }
 */
export function runGame(o) {
  const t0 = performance.now();
  const seed = o.seed ?? 1;
  const rng = mulberry32((seed * 0x9e3779b1) ^ 0x51a7);
  const rules = { ...DEFAULT_RULES, ...(o.rules ?? {}) };
  const settings = { startingBalance: rules.startingBalance, ...DEFAULT_AUCTION, ...(o.auction ?? {}) };
  const names = o.lineup.map((l, i) => `${l.strategy}#${i + 1}`);
  const engine = new Engine(o.map, names, rules);
  const server = new SimServer(engine, settings);
  const log = o.log ?? (() => {});
  const bots = o.lineup.map((l, i) => new SimBot({
    teamIdx: i, strategy: l.strategy, params: l.params, factory: l.factory, seed: (seed * 1000 + i + 1) >>> 0,
    netSeed: (seed * 7919 + i * 104729 + 17) >>> 0, knownTicks: l.knownTicks ?? (!!o.knownTicks || o.tickHint != null),
    playingTicks: l.tickHint ?? o.tickHint ?? rules.playingTicks,
    latency: l.latency ?? o.latency ?? [5, 30], procMs: l.procMs ?? 0, log, checkViews: !!o.checkViews,
  }));
  for (const b of bots) b.bootstrap(server);

  // ---------------- AUCTION
  const auc = runAuctionPhase(engine, server, bots, { mode: o.auctionMode ?? 'SEQUENTIAL', rng });
  const t1 = performance.now();

  // ---------------- PLAYING (decisions are instantaneous between ticks; order shuffled per tick)
  const tickMs = o.tickIntervalMs ?? 2000;
  let clock = auc.endTime + 50;
  for (const b of bots) {
    b.attach({
      now: () => clock,
      after: () => {},
      request: (kind, payload, cb) => cb(server.handle(b.teamIdx, kind, payload, clock)),
    });
  }
  for (const b of shuffled(bots, rng)) b.startPlaying(server);
  const T = rules.playingTicks;
  for (let t = 1; t <= T; t++) {
    clock = auc.endTime + t * tickMs;
    engine.step();
    const lb = engine.leaderboard();
    const zoneStats = server.zoneStats();
    const suppliers = server.suppliers();
    clock += 20;
    for (const b of shuffled(bots, rng)) {
      b.onTickEvents({
        tick: server.tickEvent(lb), zoneStats, market: server.market(b.teamIdx), suppliers, contracts: server.contracts(b.teamIdx),
      });
    }
  }
  const t2 = performance.now();

  // ---------------- results
  // Hard loss rules (unless rules.legacy): bankrupt or DNQ ⇒ effective score 0; rank/win use effective scores.
  const final = engine.leaderboard();
  const rawOf = new Map(final.map((e) => [e.teamName, e.score]));
  const eff = engine.teams.map((t) => {
    const storesWon = auc.house.rounds.reduce((n, r) => n + (r.winner === t.idx ? 1 : 0), 0);
    const dnq = storesWon === 0;
    const lost = !rules.legacy && (t.bankrupt || dnq);
    return { rawScore: rawOf.get(t.name), dnq, lost, score: lost ? 0 : rawOf.get(t.name) };
  });
  const best = Math.max(...eff.map((e) => e.score));
  const nBest = eff.filter((e) => e.score === best).length;
  const results = engine.teams.map((t) => {
    const { score, rawScore, dnq, lost } = eff[t.idx];
    const won = auc.house.rounds.filter((r) => r.winner === t.idx);
    return {
      seat: t.idx,
      strategy: o.lineup[t.idx].strategy,
      label: o.lineup[t.idx].label ?? o.lineup[t.idx].strategy,
      team: t.name,
      score,
      rawScore,
      bankrupt: t.bankrupt,
      bankruptTick: t.bankruptTick,
      bankruptPhase: t.bankruptPhase,
      dnq,
      lost,
      rank: 1 + eff.filter((e) => e.score > score).length,
      win: score === best ? 1 / nBest : 0,
      storesWon: won.length,
      auctionSpend: won.reduce((a, r) => a + r.winningBid, 0),
      revenue: t.totalRevenue,
      balance: t.balance,
      ...bots[t.idx].stats,
    };
  });
  return {
    seed,
    map: o.map.name,
    results,
    leaderboard: final,
    auction: { rounds: auc.house.rounds.length, events: auc.events, simMs: auc.endTime - auc.house.rounds[0].startTime },
    timing: { auctionMs: t1 - t0, playingMs: t2 - t1, totalMs: t2 - t0 },
  };
}
