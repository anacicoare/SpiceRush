---
name: spice-economics
description: 'Spice Rush game economics: store valuation, auction bidding tactics, profit-max and clearing prices, rating dynamics, contract chain cost and cancellation math, supplier capacity competition, end-game valuation, DNQ risk, opponent archetypes. Use when: designing or reviewing a strategy, estimating what a store is worth, choosing bid caps, prices, contract durations or quantities, or explaining why a strategy wins or loses money.'
---

# Spice Rush economics

Ground every claim in the engine source or the simulator, never intuition. The verified formulas, number tables and opponent archetypes are in [formulas.md](./references/formulas.md). Load it before any quantitative work.

## Procedure for an economic question
1. Identify the mechanic, then find the exact rule in the Java engine
   (`game-server/src/main/java/com/hackathon/retail/service/SimulationEngine.java`, `AuctionService.java`,
   `ContractService.java`, `ContractRefundCalculator.java`, `ScoringService.java`, and `GameService.java` for the DNQ standings).
2. Check whether [formulas.md](./references/formulas.md) already answers it. If so, reuse it and cite the row.
3. Otherwise quantify with a short model. Prefer `node -e` with the real helpers:
   ```sh
   node -e "import('./spice-agent/src/strategies/econ.mjs').then(e => { const pools=[150]; for (const p of [30,38,43,50]) console.log(p, e.willingDemand(pools,p,65.57)); })"
   ```
   Or run the simulator for whole-game effects (see the `spice-tournament` skill).
4. Express results as **profit per tick and per game for given T and n**, and as **sensitivity** (what happens if the assumptions are off: unknown T, more rivals, cheaper or dearer suppliers, random maps).
5. Turn findings into a strategy spec: name, mechanic exploited, exact decision rules, `DEFAULTS` params, expected gain per config, and risk.

## Principles that held up so far
- The score is net worth, so every credit spent must come back. The store price is sunk, and inventory counts only at p_min.
- **DNQ is catastrophic for the standings**, so store #1 is a must-win. Only store #2 is pure expected-value.
- Short games are dominated by the auction and supply cost. Long games are dominated by rating (customer share) and cash constraints.
- Never assume the Default map or T. Read populations, suppliers and caps at runtime, and probe the contract duration cap to estimate T.
- Exploit what is exactly predictable: next-tick customers (from zone-stats), willing demand, clearing prices and refund values.

## Updating this skill
When tournaments confirm or refute a number, update [formulas.md](./references/formulas.md) and note the evidence (config, seeds, RESULTS.md date).
