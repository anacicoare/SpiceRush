---
name: spice-strategy-dev
description: 'Implement or modify a Spice Rush bot strategy (auction bidding, pricing, supplier contracts, cancellation) in spice-agent/src/strategies. Use when: creating a new strategy variant or opponent archetype, scaffolding a strategy file, registering it, changing champion logic, debugging strategy decisions, or wiring strategy params.'
argument-hint: 'strategy id, e.g. patient-sniper'
---

# Strategy development

## Rules
- Strategies are **pure**: no IO, no `Date.now()`, no `Math.random()`. Use `view.now` and `view.rng()`. The same file runs live (`src/runner.mjs`) and in the sim (`sim/bot.mjs` drives a real `World`), so determinism matters.
- The interface and full `view` shape are in [spice-agent/src/strategies/README.md](../../../spice-agent/src/strategies/README.md). Read it before coding. Do not mutate `view` (the sim's `--check-views` freezes it).
- All tunables go in a `DEFAULTS` object so `--param <id>:key=value` can sweep them.
- Shared math lives in `src/strategies/econ.mjs` (Java-exact `jround`, `demandPools`, `willingDemand`, `clearingPrice`, `profitMaxPrice`, `deliversAt`). Reuse it; do not re-derive formulas inline.

## Procedure
1. Scaffold:
   - Blank template: `node .github/skills/spice-strategy-dev/scripts/new-strategy.mjs <id>`.
   - Fork of an existing strategy: `... <id> --from economist`. This creates the file and registers it in `strategies/index.mjs`.
2. Implement the spec. Keep the guard rails from the template:
   - Price owned stores at ≥ the reservation price until stock arrives.
   - Respect `inFlight` / `canBidAt`.
3. Smoke test: `node spice-agent/sim/tournament.mjs --strategies <id>,baseline --seeds 5 --ticks 20`. Errors must be 0; then try `--ticks 600 --known-ticks` and `--bots 20`.
4. Evaluate with the `spice-tournament` skill: `compare.mjs --candidate <id>`.
5. Report the files changed, the commands run, the key numbers, and known limitations.

## Correctness checklist (these are the bugs we have actually hit or that are easy to hit)
| Area | Check |
|---|---|
| Auction cash | Reserve for supply must scale with **game length and balance**. A fixed reserve larger than cash means the bot never bids → 100% DNQ in long games (economist v1 bug at 600 ticks). |
| DNQ | Store #1 is mandatory: a DNQ round ranks below all store owners. Add a panic rule: when storeless and rounds left ≤ storeless rivals + 2, bid up to cash − minimal reserve. |
| Leader lock | A leader cannot rebid. Leading early at a low amount blocks your own final max bid. |
| Bid amount | Must be an integer > `highBid` and ≤ balance. The high bid in the view can be 250 ms stale, so the final shot should be the max you'll pay, not high+1. |
| Deadline | `r.msLeft` is in server time; allow RTT (`view.auction.rttMs`) plus lock contention. |
| Prices | Integers 1..1e6. A price ≥ reservation → zero willing demand (a safe idle state). No price set → goods sell at 0. |
| Contracts | `offeredPrice ≥ supplier.price`, `quantityPerTick ≤ capacity`, `durationTicks ≤ view.config.maxContractDuration` (null before the PLAYING probe; fall back to `floor(T*0.1)`). Duration 1 never delivers. |
| Timing | Submit at tick t → activate t+1 at the earliest → first delivery t+2; `endTick = t + d` is fixed. |
| Cancel before endTick | Saves 0.8·p·q on the last delivery. Only do it if a replacement is already ACTIVE or the units would overflow or go unsold; otherwise you create a stock gap. |
| Shelf | Deliveries above free shelf space are lost. Plan using stock after the expected sales. |
| End game | Inventory is valued at the min supplier price and live contracts at their refund value. Do not dump stock below about (R+p_min)/2 on the last tick. |
| Unknown T | `view.config.playingTicks` may be null during the auction. Handle both cases and never assume Default-map numbers. |

## Debugging a decision
- Live: run the runner with `--log debug`. It logs every price, contract and cancel.
- Sim: `node spice-agent/sim/tournament.mjs --strategies <id>,baseline --seeds 1 --verbose`. For deeper checks, temporarily log from the strategy through a `this.p.debug` param that pushes to an array (never `console.log` in committed strategy code).
