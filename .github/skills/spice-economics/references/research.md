# Research notes (Spice Strategist)

Each entry: source → transferable rule → which bot rule it changes. Appended incrementally (2026-12-05).

## Literature

### Kelly criterion (Kelly 1956; Thorp 1997; MacLean, Thorp & Ziemba 2010 "Good and bad properties of the Kelly criterion")
- URL: https://en.wikipedia.org/wiki/Kelly_criterion · https://www.stat.berkeley.edu/~aldous/157/Papers/Good_Bad_Kelly.pdf
- Rule: f* = p/l − q/g maximises log-wealth; betting more than Kelly raises risk of ruin; with estimation error use fractional Kelly (½ or less).
- Transfer: our ruin is not a gradual loss — cash ≤ 0 ⇒ score 0 (absorbing). Store bids are a near-certain-loss of the bid (l = 1, sunk) for an uncertain stream. The binding risk is liquidity, not EV: bid caps must be fractional
  (≤ ½ of "full" value) AND bounded so that cash after the bid still covers one full contract cycle at the actual supplier price level (see bankroll guard in ultimate-spec). Changes: `bidCap` cash term + `reserve`.

### Newsvendor / critical fractile (Arrow, Harris & Marschak 1951; Littlewood's rule)
- URL: https://en.wikipedia.org/wiki/Newsvendor_model
- Rule: q* = F⁻¹(c_u / (c_u + c_o)), underage cost c_u = lost margin, overage cost c_o = cost of an unsold unit.
- Transfer: inventory is NOT perishable here (carried over; valued at p_min at the end). Mid-game c_o ≈ holding/overflow risk (~0), c_u = (P − u) + rating loss ⇒ fractile → 1: order to ~1.1–1.2× forecast willing demand, capped by free shelf.
  End-game (last d ticks): c_o = u − p_min (salvage at cheapest list price), c_u = P − u ⇒ fractile = (P − u)/(P − p_min) ≈ (43 − 20.4)/(43 − 18) = 0.90 ⇒ still over-supply slightly (~1.05×) until the last 2 ticks. Changes: `supplyTarget` multiplier by phase.

### Winner's curse (Capen, Clapp & Campbell 1971; Thaler 1988 "Anomalies: The Winner's Curse"; Kagel 1989)
- URL: https://en.wikipedia.org/wiki/Winner%27s_curse · https://doi.org/10.1257/jep.2.1.191
- Rule: in common-value auctions the winner is the most optimistic estimator; shade more as the number of bidders grows (winner's estimate = n-th order statistic).
- Transfer: store value is largely common (same formula for all bots) but the *estimate* depends on T (unknown!), future co-owners per zone and rival pricing. With 20+ bidders, the bot that wins early rounds is the one that assumed the largest T / fewest co-owners. Rule change: value V with the *conservative* T-estimate and co-owner count n_z = expected final owners (not current), and shade early-round caps more when activeBidders is large (cap multiplier × (1 − 0.01·max(0, bidders − 8)), floor 0.8). Also: winning early is bad news — prices fall later (see sequential auctions).

### Auction sniping (Roth & Ockenfels 2002, AER "Last-minute bidding and the rules for ending second-price auctions"; NBER W7729, 2000)
- URL: https://en.wikipedia.org/wiki/Auction_sniping · https://papers.ssrn.com/sol3/papers.cfm?abstract_id=232111
- Rule: with a hard close (no extension), late single bids avoid bidding wars and bid-chasing; winners on eBay typically placed one late bid. Anti-snipe extensions remove the advantage.
- Transfer: our server has a hard close ("deadlines never extend") ⇒ a single final-max snipe is right (keep v2/v3 snipe). Our RTT-limited risk is ROUND_EXPIRED (~4 % locally) — the cost of a missed snipe is the whole store, so when storeless OR in the last rounds needed, place an *early safety bid* only if it does not block our own final max (leader can't rebid ⇒ only safe when someone else is likely to outbid it). Keep snipe, widen lead time by measured RTT p95 + jitter.

### Declining price anomaly in sequential auctions (Ashenfelter 1989 "How auctions work for wine and art", JEP; Weber 1983 "Multiple-object auctions"; Rodriguez et al. 2019/2022 "The Declining Price Anomaly Is Not Universal in Multi-buyer Sequential Auctions (But Almost Is)")
- URL: https://doi.org/10.1007/s00224-021-10059-4 · https://doi.org/10.48550/arxiv.1905.00853 (Semantic Scholar API was rate-limited (429); found via OpenAlex)
- Rule: in sequential sales of near-identical items, later items usually sell for less. With unit-demand buyers, theory says expected prices should be flat (Weber), but in practice they decline. With multi-buyer, multi-unit demand they decline "almost always".
- Transfer (strong): our auction sells 60 stores (comp20) to 20 teams capped at 2 ⇒ ≤ 40 slots ⇒ ≥ 20 stores unsold, and every slot that fills removes a bidder. Expected price on round k falls once remaining slots < remaining stores. Rule change: **valuation of waiting** — bid on round k only if V_k − bid_k > E[max over later rounds (V_j − price_j)]. Rule of thumb: when `surplus = storesLeft − rivalSlotsLeft − mySlotsLeft ≥ 4`, cap at min(cap, 0.25·V) except on top-quartile stores (by V). Our earlier prototype (`patient.mjs`) is the test vehicle.

### Capacity-constrained price competition (Kreps & Scheinkman 1983 "Quantity precommitment and Bertrand competition yield Cournot outcomes", Bell J. Econ.; Vives 1986 "Rationing rules and Bertrand–Edgeworth equilibria in large markets", RES doi 10.2307/2297646; Dynamic price dispersion in Bertrand–Edgeworth competition 2016 doi 10.1007/s00182-016-0531-0)
- URL: https://doi.org/10.2307/2297646 · https://doi.org/10.1007/s00182-016-0531-0
- Rule: when firms pick capacity first and then compete on price, the outcome is Cournot (capacity sets the price), not Bertrand; with capacity limits there is no pure undercutting equilibrium (Edgeworth cycles / price dispersion).
- Transfer: in Spice Rush, the *customer split between stores depends on rating, not price* (customers = pop·r_i/Σr). Price only matters through (a) the willing fraction 1 − P/R and (b) the slow rating term (×0.05). So short-run there is NO Bertrand undercutting incentive — each store is a local monopolist on its own customer share, and our stock is the binding quantity ⇒ **price = max(P*, clearing price of our own stock)** (Cournot logic). Undercutting pays only through rating over many ticks (v3 raid, long games). Confirms: no undercutting in short games; raid only when remaining ticks ≳ 100.

### Trading Agent Competition — Supply Chain Management (TAC SCM)
- "Economic model of TAC SCM game" (2004) doi 10.1109/iat.2004.1342955; "A Robust Agent Design for Dynamic SCM Environments" (2006) doi 10.1007/11752912_15; "Marginal Bidding: An Application of the Equimarginal Principle to Bidding in TAC SCM" (2008) doi 10.1007/978-3-540-88713-3_15; Arunachalam & Sadeh 2005 "The supply chain trading agent competition" (ECRA). Wellman et al. 2005 "Strategic interactions in a supply chain game" (Computational Intelligence) — from memory, not fetched.
- Rules from TAC SCM experience: (1) the **"day-0 procurement" rush** — in TAC SCM 2003 agents ordered huge quantities on day 0 because supplier capacity was first-come/cheapest; Deep Maize used a *preemptive* day-0 order to deny rivals capacity (Wellman et al. 2005). Organizers had to change rules. (2) Robust agents **predict market regime** (scarce vs. glutted supply) from observable aggregates and switch behaviour. (3) Equimarginal principle: allocate a scarce budget so that the marginal profit per unit of cash is equal across uses (stores vs. contracts vs. reserve).
- Transfer: (1) our server activates queued contracts by highest offeredPrice ⇒ day-0 is a price auction for cheap capacity, not FCFS. Cheap suppliers have less capacity (cap ∝ price). Preemption of rival supply is NOT worth it (prepaid at full cost; refund 0.8 ⇒ 20 % loss on denied units, and the field just moves to the next supplier). Rule: tick-0 orders for **our own forecast need only**, at premium x so we sit above the expected marginal bidder (see ultimate-spec). (2) Regime detection: measure fill rate (activated/submitted) and the observed queue; escalate the premium only when our contracts miss activation. (3) Equimarginal: marginal value of 1 cash in the auction (ΔV/Δbid) vs. in supply (margin per unit / unit cost ≈ (P − u)/u ≈ 1.1 per tick-cycle) ⇒ never starve supply to bid higher.

## Step 2 — creative ideas, quantified (2026-12-05)

Harness: paired runs (same seed, map and seat; v3 vs candidate in the seat), 20 bots, "mix" field of 12 archetypes
(economist-v2, raider-pro, early-jumper, whale, sniper, raider, copycat, sloppy, hoarder, baseline, economist, economist-v3),
maps from `maps/suites/{comp20,edge}`. Prototypes are subclasses of economist-v3 kept in /tmp/strat (NOT repo code):
`guard.mjs` (bankroll guard), `patient.mjs` (surplus patience), `pguard.mjs` (both).

### Root cause of the edge-08 bankruptcies (code-verified)
- There are no recurring costs in the engine: cash only falls through bids and contract prepayments.
  `ContractService` debits with `debitIfAffordable` ⇒ a contract may take the balance to exactly 0, and the competition rule
  (sim `checkBankrupt`: balance ≤ 0) then kills the team.
- economist-v3 `onTick` sizes orders with `lim = min(cash, budget)` and only skips an order if `c > lim` ⇒ it can spend to exactly 0. Nothing in v3 keeps a positive floor.
- With base-30 suppliers the reserve (`maxStores·q·d·p_min·1.3`, capped at 0.35·balance) uses p_min, but the cheap suppliers are small (capacity ∝ price) so real orders go to 30–40 suppliers.

### Results (Δ = candidate − v3, paired; ± = SE)
| idea | prototype rule | map / T | v3 | candidate | Δ ± SE | t | bankrupt v3→cand |
|---|---|---|---|---|---|---|---|
| (4) bankroll guard | contracts never take cash below floor = max(1500, 3 % start); bid cap ≤ bal − floor − one 4-tick supply cycle at effective price | edge, 50, n=60 | 286,207 | 293,066 | +6,860 ± 6,840 | 1.00 | 1 → 0 |
| (4) bankroll guard | same | comp20, 50, n=36 | 291,343 | 291,897 | +554 ± 576 | 0.96 | 0 → 0 |
| (4) bankroll guard | same | edge, 300 known, n=20 | 1,449,960 | 1,426,463 | −23k ± 68k | −0.35 | 1 → 0 |
| (7) surplus patience (declining-price anomaly) | if structural surplus = roundsLeft − rivalSlots − mySlots ≥ 4: bid only cheapFrac=4 % of V; if surplus is very large also skip below-median stores | comp20, 50, n=36 | 291,343 | **340,626** | **+49,283 ± 15,825** | **3.11** | 0 → 0 |
| (7) surplus patience | same | edge, 50, n=40 | 291,601 | **340,610** | **+49,009 ± 15,915** | **3.08** | 1 → 0 |
| (7) surplus patience | same | comp20, 300 known, n=12 | 1,741,683 | **2,485,747** | **+744,065 ± 158,579** | **4.69** | 0 → 0 |

- Patience cuts our auction spend from ~36k to ~3.3k (T=50) and from 82k to 54k (T=300) and still wins 2 stores in every game (DNQ 0).
  Mean rank goes 3.2 → 1.9 (T=50) and 3.6 → 1.3 (T=300). This is the largest single gain we have measured.
- The guard is score-neutral on normal maps and removes all bankruptcies seen (2/80 games). It is a safety rule, not a profit rule: adopt it unconditionally.

### Auction price curve (why patience works) — compMap 20 players, 60 stores, mix field, 10 games (`e3.mjs`)
| auction decile | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7–9 |
|---|---|---|---|---|---|---|---|---|
| mean closing price | 83.5k | 70.7k | 31.6k | 18.6k | 11.9k | 4.5k | 61 | 0 |
| unsold | 0 % | 0 % | 0 % | 0 % | 0 % | 28 % | 95 % | 100 % |
- 254/600 rounds (42 %) closed with NO bid. Customers/store (Σ pop_z / owners_z at the end): v3's stores 234, rivals' 180,
  **an unsold store, had we bought it: mean 188, p90 325**. The late stores are as good as the average owned store and cost ~0.
- Mechanism: 60 stores vs ≤ 40 slots (20 teams × 2). Once rivals fill their 2 slots they leave, so bidder count falls
  monotonically. This is the declining-price anomaly in its strongest form (multi-unit, capped demand).
- Idea (1) "zone-complementary / under-subscribed stores" is the *selection* half of the same rule: late in the auction,
  ownership is almost final, so a store's value is exactly computable as Σ_z pop_z / (owned_z + 1). An unowned store in a zone where
  every other store stayed unsold is a monopoly of that zone (customers are split only among OWNED stores).

### Other ideas tested (comp20, T=50, n=36 paired vs v3)
| idea | rule tested | Δ ± SE | t | verdict |
|---|---|---|---|---|
| (2) tick-0 premium | premiumMax 2 → 4 / 6 | −389 ± 301 | −1.29 | no effect (premium is already capped by nextCheapest − p − 1). Keep v3 rule |
| (2) more suppliers | splitChunks 3 → 5, splitGap 2 → 5 | −988 ± 2,031 | −0.49 | neutral. Keep v3 |
| (6) newsvendor over-supply | supplyBuffer 1.05 → 1.15 | +2,510 ± 1,731 | 1.45 | weak positive (fractile ≈ 0.9). Adopt 1.15, re-check |
| (3) early rating warfare | raid in short games: raidMinTicks 0, horizon 50, endStatic 5 | **−21,515 ± 2,738** | **−7.86** | REJECT |
| (3) shallow raid | same, raidDepth 0.3 | −7,338 ± 2,284 | −3.21 | REJECT |
- (3) explained: the price term moves rating by at most 0.05·(avg − P)/avg per tick, i.e. ≤ ~0.01/tick at a 20 % cut, so in 50 ticks rating gains
  cannot repay the margin given away (dπ/dP at P* is 0, but the cut is large). Customer share is driven by rating only, never by price directly.
- (2) explained: aggregate supplier capacity (1.876 × pop) is ~3.7× the willing demand at P* (≈ 0.51 × pop for owned zones only), so supply is tight only at the cheapest suppliers.
  Each +1 of unit cost costs ≈ 4.4 % profit, so the right premium is "just above the marginal rival bid on that supplier, ≤ nextCheapest − p − 1". v3 already does that.
