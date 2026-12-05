# Spice Rush — shared project knowledge

Hackathon: each team writes an autonomous bot that plays "The Spice Rush" against ~20 rival bots on a shared server, 3 scored rounds, score = net worth summed across rounds. Rules: [docs/GAME_MANUAL.md](../docs/GAME_MANUAL.md). Engine truth: [SimulationEngine.java](../game-server/src/main/java/com/hackathon/retail/service/SimulationEngine.java), [AuctionService.java](../game-server/src/main/java/com/hackathon/retail/service/AuctionService.java), [ContractService.java](../game-server/src/main/java/com/hackathon/retail/service/ContractService.java), [ScoringService.java](../game-server/src/main/java/com/hackathon/retail/service/ScoringService.java).

## Our solution lives in `spice-agent/` (Node.js 22, ESM, zero npm dependencies)
- `src/` live bot: `client.mjs` (REST+SSE), `world.mjs` (state model), `runner.mjs` (CLI), `strategies/` (pluggable, IO-free decision logic).
- `sim/` fast offline simulator (port of the Java engine) + tournament runner for comparing strategies.
- `arena/` live-server harness: create/publish a game via admin API, launch N bots, start auction, collect leaderboard.
- Do NOT modify `game-server/`, `docs/`, `player-console/`, `map-renderer/`, `playbot/` (provided by organizers).

## Hard facts (verified in server source)
- Score = cash + inventory × (cheapest listed supplier price) + Σ refund value of QUEUED/ACTIVE contracts. Store purchase price is sunk.
- Auction: SEQUENTIAL by default (ZONE_PARALLEL possible). Max 2 stores/team, first-price, bid must exceed high bid, leader can't re-bid, 500 ms cooldown per admitted attempt, deadlines never extend. Read `auctionSettings` from `GET /game/state`.
- Customers per store = round(pop × rating / Σ ratings of OWNED stores in zone). Unowned stores get nobody → a lone owned store takes the whole zone.
- maxDemand = round(customers × 1.5); willing = round(maxDemand × max(0, 1 − price / (K × avgListedSupplierPrice))), K=3. Default map: avg ≈ 21.857 → reservation ≈ 65.6.
- Rating per tick: fulfillment (sold/willing vs 0.8; +0.02/−0.05 scale) + price vs units-weighted zone avg (×0.05, only if ≥2 stores sold in zone). Clamped 0.5..5.0.
- Contract: full cost prepaid; endTick = submitTick + duration (fixed). Activation (highest offeredPrice first, must fully fit remaining capacity) happens the tick after submit at the earliest; first delivery the tick after activation. Max duration = floor(playingTicks × 0.1) (5 in 50-tick game).
- Cancel refund = 0.8 × offeredPrice × qty × (duration − (currentTick − startTick)) for ACTIVE; 0.8 × full for QUEUED. ⇒ marginal cost per delivered unit while ACTIVE is 0.8p; the final delivery costs 0.8×(remaining) — usually worth cancelling right before `endTick`.
- Deliveries are capped by free shelf space; overflow is lost. No price set ⇒ goods sell for 0. Prices can be set during AUCTION once a store is owned.
- Zone→store membership is NOT in `/game/state`; learn it from `auction` events (`zoneNames`) and `zone-stats` events (PLAYING).
- Rate limits: 1000 req/s, writes 100/s, SSE reconnect 12/min. Honor 429 `Retry-After`.
- Competition standings sort by worst classification FIRST, then total score: a single DNQ round (won no store) ranks below every team that owned a store in all rounds ([GameService.java](../game-server/src/main/java/com/hackathon/retail/service/GameService.java) `statusRank`). Winning ≥1 store every round is mandatory.
- `POST /contracts` returns no id; contracts are known only via `contracts` SSE events.

## Local dev
- Server: `mvn -f game-server/pom.xml spring-boot:run -Dspring-boot.run.profiles=local` → http://localhost:8080, admin secret `changeme-local`. Restart wipes data.
- Demo keys: `alpha-key-0000000100000000000000`, `beta-key-00000000200000000000000`, `gamma-key-0000000300000000000000`, `delta-key-0000000400000000000000`, `epsilon-key-00000050000000000000`, `zeta-key-00000006000000000000000`, `eta-key-000000007000000000000000`, `theta-key-0000000800000000000000`.
- Only one game runs at a time on a server — coordinate live arena runs (never run two arenas concurrently).

## Skills (`.github/skills/`)
`spice-iteration` (lead loop) · `spice-tournament` (sim + paired A/B gate `scripts/compare.mjs`) · `spice-live-arena` (real-server runs, `scripts/ensure-server.sh`) · `spice-strategy-dev` (scaffold `scripts/new-strategy.mjs`, checklist) · `spice-economics` (formulas/numbers) · `spice-sim-fidelity` (Java↔sim map) · `spice-maps` (competition-like map generator + suites, owned by Spice Map Owner).

## Hard loss rules (all testing)
- Cash reaching 0 ⇒ bankrupt: no further offers, score 0 for that game. Strategies must keep a positive cash floor at all times.
- No store at round end (DNQ) ⇒ lost round. Winning ≥1 store is mandatory.
- The competition map is NOT the Default map, and the field is 20+ unknown bots: evaluate on generated map suites with large mixed fields.

## Commands
- Tests: `cd spice-agent && npm test` (`node --test test/` without a glob does NOT work).
- Gate: `node .github/skills/spice-tournament/scripts/compare.mjs --candidate <id> --seeds 30`.
- Live: `cd spice-agent && node arena/live-arena.mjs --strategies a,b,... --ticks 30 --tick-ms 500 --round-s 1 --analyze`.

## Conventions
- Strategies are pure: they receive a read-only view and return actions; the runner/simulator executes them. Never do IO inside a strategy.
- Every strategy change must be validated in `sim/` tournaments (many seeds) before it is promoted; record results in `spice-agent/RESULTS.md`.
- Never hardcode map names/ids/populations — discover at runtime.
