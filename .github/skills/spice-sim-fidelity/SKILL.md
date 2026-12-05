---
name: spice-sim-fidelity
description: 'Verify and fix fidelity of the Spice Rush offline simulator (spice-agent/sim) against the Java game engine. Use when: sim scores diverge from live arena results, after engine-related code changes, adding engine unit tests, porting a rule (tick order, shopping, ratings, contract queue, refunds, auction closing, cooldown), or speeding up the simulator.'
---

# Simulator fidelity

The simulator is only useful if it matches the Java engine. Every rule below maps a Java location to its sim location.
When they disagree, **the Java source wins**.

## Rule map
| Rule | Java (game-server/src/main/java/com/hackathon/retail/…) | Sim (spice-agent/sim/…) |
|---|---|---|
| Tick order | `service/SimulationEngine.java` `tick()` (~L125) | `engine.mjs` `Engine.step` |
| Deliveries (ACTIVE at tick start, capped by free shelf) | `processDeliveries`/`processDelivery` (~L267–297) | `engine.mjs` |
| Queue expiry + activation (offeredPrice desc, must fit) | `processSupplierQueue` (~L299) | `engine.mjs` |
| ACTIVE expiry at endTick | `expireContracts` (~L331) | `engine.mjs` |
| Shopping (customers, pools, willing, shared shelf) | `simulateShopping` (~L348) | `engine.mjs` |
| Stock allocation (largest remainder, tie → lower index) | `allocateStock` (~L484) | `engine.mjs` `allocateStock` |
| Fulfillment delta | `computeFulfillmentDelta` (~L508) | `engine.mjs` |
| Price delta + zone average (≥2 selling stores) | `updateRatings`, `computeZoneAveragePrices` (~L519–560) | `engine.mjs` |
| Score | `service/ScoringService.java` `computeScoreBreakdown` (~L55) | `engine.mjs` `leaderboard` |
| Refund | `service/ContractRefundCalculator.java` `calculate` | `engine.mjs` `refundValue` |
| Contract validation | `service/ContractService.java` `submitContract` (~L58) | `server.mjs` |
| Bid validation | `service/AuctionService.java` `placeBid` (~L152) | `auction.mjs` `AuctionHouse` |
| Bid cooldown (per admitted attempt) | `config/AuctionBidLimiter.java`, `config/AuctionBidFilter.java` | `auction.mjs` |
| Round close (highest eligible, affordable bid) | `AuctionService.closeRound` (~L106) | `auction.mjs` |
| Round scheduling, 250 ms broadcasts | `SimulationEngine.auctionTick`, `AuctionService.openNextRound` (~L52) | `auction.mjs` `runAuctionPhase` |
| SSE payload shapes | `dto/*Event.java`, `service/SnapshotService.java` | `server.mjs` |
| DNQ/DNS classification | `service/GameService.java` `archiveLiveState`, `statusRank` | `game.mjs` results (`storesWon === 0`) |

## Numeric semantics
- Java `Math.round(x)` = `Math.floor(x + 0.5)` → `jround`. JS `Math.round` differs for negative halves.
- `(int)` casts truncate toward zero. Use `Math.trunc` where Java casts.
- Floating sums: Java streams sum doubles in list order. `javaSum` mirrors that ordering when it matters.
- Ties when sorting queued contracts: Java sort is stable over repository order (≈ id/submission order).

## Procedure: investigating a divergence
1. Reproduce live with the `spice-live-arena` skill (`--analyze --out`), then run the same lineup and ticks in the sim.
2. Narrow it down per mechanic, comparing the sim engine state with server log lines `tick=N deliveredUnits= activated= expired= sold= revenue=`.
3. Read the Java method from the rule map and diff it against the sim line by line.
4. Write a failing unit test in `spice-agent/test/sim-engine.test.mjs` with a hand-computed expectation, fix the sim, and run `cd spice-agent && npm test`.
5. Re-run a tournament before and after the fix to show the impact, and note it in `spice-agent/RESULTS.md`.

## Known unmodelled effects
- Server processing time, DB lock contention on bids, and real network jitter (the sim uses uniform latency `--latency 5-30`).
- Exact SSE ordering under load and reconnect replays.
- Human-written rival bots: these are proxies via archetypes only.

## Performance
Target < 50 ms per 50-tick, 8-bot game (currently about 25 ms, mostly the auction). Profile with
`node --cpu-prof spice-agent/sim/tournament.mjs ...` before optimising, and never trade fidelity for speed.
