# Spice Rush economics reference

Numbers below are for the Default map (R = 3 × 21.857 = 65.57, p_min = 18, demand/customer 1.5) unless stated.
They come from the Strategist's analysis (iteration 0). Re-verify with the simulator before relying on them.

## Symbols
N zone population · n owned stores in zone · R reservation price = K·avgListedSupplierPrice · u effective unit cost ·
T playingTicks · d contract duration · p supplier price · q quantity/tick.

## Demand and price
- customers = round(N·r_i / Σr_owned), maxDemand = round(1.5·customers), willing = round(maxDemand·max(0, 1 − P/R)).
- Profit-max price with ample stock: **P\* = (R + u)/2** (≈ 43 on Default).
- Profit per tick at P\*: **π = 1.5·(N/n)·(R − u)²/(4R)** → 11.67·N/n at u = 20.4.
- dlnπ/du = −2/(R − u): **each +1 of unit cost costs ≈ 4.4% profit**. The cheap supplier matters.
- Clearing price: the highest P with willing(P) ≥ available stock. Next-tick customers are exactly predictable from `zone-stats`.

## Store value (break-even bid ≈ π·(T − 2), realised ≈ 0.75 of that)
| N/n | π/tick | T=50 | T=200 | T=600 |
|---|---|---|---|---|
| 75 | 875 | 42k | 180k | 544k |
| 100 | 1,167 | 56k | 240k | 726k |
| 150 | 1,750 | 84k | 361k | 1.09M |
| 450 (monopoly) | 5,251 | 252k | 1.08M | 3.3M |

- Value is driven by Σ_zones N_z/n_z. **Multi-zone stores are worth ×1.5–2.** Shelf capacity rarely binds when n ≥ 2.
- From T ≳ 100, every store is worth more than all our cash, so the auction becomes **cash-constrained**. Two stores at about 45k each beat one at 90k.
- On generated maps (3 stores per player), at least ⅓ of stores stay unowned and some zones have a lone owner (a monopoly).

## Auction (exact rules → tactics)
- Bids are admitted under a row lock and the deadline is re-checked, so the end of a round is effectively a **sealed first-price** auction.
- Broadcasts are up to 250 ms + RTT stale. Each admitted attempt (even a rejected one) costs a 500 ms cooldown.
- **The leader can't rebid.** Leading early at a low amount blocks our own final max. Snipe: fire the final max at
  `deadline − max(250, RTT/2 + 150 + 10·activeBidders)` ms, using server time.
- Caps: store 1 at 0.6·V, store 2 at 0.45·V, cash reserve for supply about 2 stores × q × d × p_min × 1.5 (it must
  scale with the actual balance and duration).
- Slot accounting: slotsLeft = Σ(cap − owned) over active bidders. If storesLeft > slotsLeft + 2, late rounds will go for almost nothing.
- **DNQ (no store) ranks below every store owner** in the combined standings (GameService `statusRank`).
  Panic rule: when storeless and roundsLeft ≤ storelessActiveRivals + 2, bid up to cash − minimal reserve.
- ZONE_PARALLEL: bids reserve neither cash nor slots. The cap is checked at close, highest bid first, so bid on many rounds and collect FALLBACK wins.

## Contracts
- Submit at s → activate s+1 at the earliest → deliveries s+2 … s+d (d−1 deliveries). endTick = s + d is fixed.
- Refund (ACTIVE) = 0.8·p·q·(d − (t − startTick)). It uses startTick, so queue delay costs only 0.2·p per lost unit **if cancelled before expiry**.
- Unit cost when cancelling one tick before endTick: **p·(d − 1.6)/(d − 2)**. When holding to expiry: **p·d/(d − 1)**.
  | d | cancel-before-end | hold |
  |---|---|---|
  | 5 | 1.133p | 1.25p |
  | 10 | 1.05p | 1.11p |
  | 20 | 1.022p | 1.053p |
- Marginal cost of each ACTIVE tick is 0.8·p. **The final delivery costs 1.6p (≈28.8)**, which is still below the sale value (~43). So cancel only if a replacement is ACTIVE, or the units would overflow or go unsold.
- Capacity on Default is 5,027/tick vs willing demand of ~1,400 at P = 43. The 18 and 19 suppliers (1,214 combined) are contested at tick 0, so submit immediately.
  Premium x ≤ min(2, nextCheapest − p − 1). Split orders into chunks of 2–3 so they fit capacity gaps.
- In long games, d = 10–20 is enough: a 2–4% cost premium, much less locked capital.

## Rating
- Price term: 0.05·(avg − P)/avg, weighted by our units. It is zero when fewer than 2 stores sell in the zone. Fulfillment: at most +0.004/tick; 0% fill → −0.04/tick.
- **Short games (≤ ~60 ticks): rating is irrelevant, price at P\*.**
- **Long games: undercutting compounds.** P(t) = P\* − 0.58·(P\* − u)·min(1, rem/300), with hysteresis back to P\* once we are dominant. Against static rivals: +68% at T=600, +88% at T=1000. A static bot facing raiders loses ~79%.
- Customers are split only among **owned** stores. A rival's stockout helps us only through its rating decay.

## End game
- Inventory is valued at p_min (18) and live contracts at their refund value. There is no need to cancel at T.
- The last useful submission is at s = T − 2 (d = 3). Over-stocking late costs about 2.4 per unit; a stockout costs more.
- Final-tick price: max(⌈(R + p_min)/2⌉ ≈ 42, clearing price). Never dump stock below that.

## Opponent archetypes to simulate
| Name | Auction | Operations |
|---|---|---|
| NaiveRef (`baseline`) | one bid of 0.3·balance on the first round, never rebids | q = 10, list price, price 1.2·list |
| Whale | ascending +5%; store 1 ≤ 0.8·cash, store 2 ≤ 0.35·remaining | economist ops |
| EarlyJumper | U(15k, 40k) instantly on early rounds until it has 2 stores | economist ops |
| Sniper | single bid at deadline − (RTT + 150 ms), amount V·U(0.4, 0.8) | economist ops |
| Raider | V·0.5 ascending | fixed price max(u + 3, 0.75·P\*), supply 1.1× willing |
| Sloppy | V·U(0.3, 0.7) at a random time | supply 50–70% of demand, price 1.5·list, d = d_max, no cancels |
| Hoarder | like Whale | tick 0: books 100% of the two cheapest suppliers at list + 2, keeps renewing |
| Copycat | champion with jitter (value fraction ± 0.1, snipe ± 100 ms) | same |
