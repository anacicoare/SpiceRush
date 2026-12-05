# sim/ — offline Spice Rush simulator

Faithful JS port of the Java engine + auction, driving the **real** `src/world.mjs` and `src/strategies/*` through a
port of the runner logic, so a strategy behaves in the sim exactly as it does live (same view shape, same staleness,
same runner guards). Zero dependencies, Node 22.

```
node sim/tournament.mjs --strategies economist,baseline,baseline,baseline --seeds 20 --ticks 50
    [--map default|random|<name>]   # maps/<name>.json; random = randomMap(seed) per game
    [--bots N]                      # cycle the strategy list to N seats
    [--param economist:key=value]   # repeatable; without "strategy:" applies to all
    [--known-ticks]                 # bots know playingTicks during AUCTION (runner --playing-ticks; arena default)
    [--round-seconds 10] [--latency 5-30] [--auction sequential|parallel] [--seed-start 1]
    [--json out.json] [--check-views] [--verbose]
npm test                            # node --test test/*.test.mjs
```

Seats rotate every seed (`seat i ← list[(i + g) mod n]`), so with `--seeds` ≥ bots each strategy plays every seat.
Output per strategy: mean score, stdev, mean rank, win rate (ties split), stores won, auction spend, strategy errors
(exceptions / non-array results — isolated, never crash the run) and rejected requests.

Programmatic: `runGame({ map, lineup: [{strategy, params, factory?}], seed, rules, auction, auctionMode, knownTicks,
latency })` from `game.mjs` returns per-seat results, final leaderboard and timing.

## Files
| file | role |
|---|---|
| `engine.mjs` | PLAYING rules: tick order, shopping, ratings, contracts, refund, scoring (`Engine`, `allocateStock`, `refundValue`, `jround`, `javaSum`) |
| `auction.mjs` | `AuctionHouse` (AuctionService + bid filter/cooldown + auctionTick poller) and the event-queue driver `runAuctionPhase` |
| `server.mjs` | REST/SSE payloads identical to the Java DTOs (`game/state`, `stores/{id}`, `suppliers`, tick, zone-stats, market, contracts) + request handling |
| `bot.mjs` | `SimBot`: runner.mjs logic (execute order cancels→prices→contracts, bid guards, refresh after CLOSED, 20 ms auction timer, duration probe, tick-0 decision) on a real `World` |
| `game.mjs` | one game: bootstrap → auction → ticks 1..T → leaderboard |
| `maps.mjs` | `loadMap(name)`, `randomMap(seed, opts)`; `maps/default.json` is converted from `game-server/.../config/*.yaml` (ids in YAML order) |

## Fidelity notes (verified against the Java source)
- Tick: deliveries from contracts ACTIVE at tick start, capped by free shelf (overflow lost) → QUEUED expiry
  (`tick ≥ endTick`) then per-supplier activation by `offeredPrice` desc (stable = submission order), a contract that
  does not fully fit is skipped, later smaller ones may still activate → expiry of contracts ACTIVE at tick start →
  shopping → ratings → FINISHED when `tick ≥ playingTicks`. Capacity freed by expiry is usable only next tick;
  capacity freed by a cancel is usable at the next tick's activation.
- Shopping: zones by id; customers `round(pop·r/Σr)` over owned stores (Σ is Java's compensated `DoubleStream.sum`),
  pool `round(c·1.5)`, willing `round(pool·max(0, 1 − p/(K·avg)))`, unpriced store sells at 0. Shared shelf via
  largest-remainder allocation (ties → lower zone id). Price rating delta only where ≥2 distinct stores sold in the
  zone, weighted by sale qty / store total sold; same Sale ordering as Java so floating point matches.
- Contracts/refunds/scoring: identical validation messages (the runner's duration probe parses the real message),
  integer refund with split-floor penalty, score = cash + stock × min supplier price + Σ refund value of live contracts.
- Auction: store order = seeded shuffle (server iterates a Set); first round opened by admin at T0; the poller (random
  phase, every `pollIntervalMs`) closes expired rounds, opens the next and broadcasts only changed OPEN frames, so bots
  see stale high bids exactly like live. Bid filter cooldown per team counts admitted attempts (also rule
  rejections); 429 carries `retryAfterMs`. Deadline is strict (`now < endTime`), close = highest bid of an eligible
  team that can pay (FALLBACK otherwise). ZONE_PARALLEL batches follow `GameService.calculateBatches`.
- Latency: every request has an independent one-way delay each way (`--latency`), SSE frames are delayed per bot but
  kept in order. Bot clocks are the sim clock; the World's server-offset estimator therefore shows the same small
  negative bias as live.
- PLAYING decisions are instantaneous between ticks (bot order shuffled per tick, which decides contract-id tie order).

## Caveats
- Auction views are cached between World changes (sub-objects shared across 20 ms calls). Views are read-only by
  contract; `--check-views` deep-freezes them so a mutating strategy throws (≈3× slower auction).
- Not modelled: request rate limits other than the bid cooldown, SSE reconnects, slow decisions missing a tick,
  multiple products (the game ships one SKU), DSQ/DNQ classification.
