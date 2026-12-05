# Strategy interface

Strategies are **pure decision logic**. They never perform IO. The live runner (`src/runner.mjs`) and the
offline simulator (`sim/`) both build the same `view` object and execute the returned actions, so a strategy
runs unchanged in both.

```js
export default class MyStrategy {
  static id = 'my-strategy';            // registry name
  constructor(params = {}) {}           // params come from CLI --param k=v or tournament config
  onAuction(view) { return []; }        // AUCTION phase; called on every auction event and every ~20 ms while a round is open
  onTick(view) { return []; }           // PLAYING phase; called once per tick (tick 0 = right after the auction ends)
}
```

Strategies MAY keep private memory on `this` (e.g. demand estimates). They MUST be deterministic given the
sequence of views (use `view.rng()` for randomness) so simulator runs are reproducible.

## Actions

| Action | Phase | Fields |
|---|---|---|
| `{type:'bid', roundId, amount}` | AUCTION | integer amount > current high bid. Runner enforces cooldown and drops bids while one is in flight. |
| `{type:'price', storeId, price}` | AUCTION (owned) / PLAYING | integer ≥ 1. Runner skips if equal to the last price set. |
| `{type:'contract', supplierId, storeId, quantityPerTick, offeredPrice, durationTicks}` | PLAYING | integers; `offeredPrice ≥ supplier.price`, `durationTicks ≤ view.config.maxContractDuration`. |
| `{type:'cancel', contractId}` | PLAYING | own QUEUED/ACTIVE contract. |

Execution order inside one decision: cancels → prices → contracts.

## View

```js
{
  now,            // estimated SERVER epoch ms
  phase,          // 'LOBBY' | 'AUCTION' | 'PLAYING' | 'FINISHED'
  tick,           // last completed tick (0 before the first PLAYING tick)
  me: { name, balance },
  rng,            // () => [0,1) deterministic
  config: {
    playingTicks,           // known from --playing-ticks or estimated (maxContractDuration / 0.1); may be null in AUCTION
    maxContractDuration,    // probed at PLAYING start; null before
    tickIntervalMs,         // measured in PLAYING (null before)
    demandPerCustomer, elasticityK, cancelPenalty, fulfillmentTarget, // assumed server defaults unless overridden
    rewardScale, penaltyScale, ratingDeltaScale, minRating, maxRating,
  },
  auctionSettings: { startingBalance, roundDurationSeconds, pollIntervalMs, bidCooldownMs, maxStoresPerTeam, minBid, maxBid },
  teams: ['Team Alpha', ...],          // participating teams (from leaderboard)
  suppliers: [{ id, name, price, capacity, used }],
  minSupplierPrice, avgSupplierPrice, reservationPrice,   // reservation = elasticityK * avgSupplierPrice
  zones:  [{ id, name, population, storeIds: [...] }],    // storeIds known so far (auction events / zone-stats)
  stores: [{ id, name, shelfCapacity, rating, owner, zoneIds: [...] }],
  myStores: [{ id, name, rating, shelfCapacity, stock, zoneIds, price,  // price = last price we set (null if none)
               lastSold, lastDelivered, stockedOut }],               // estimates for the last completed tick
  contracts: [{ id, supplierId, storeId, quantityPerTick, offeredPrice, durationTicks, startTick, endTick, status }],
  auction: {
    open:   [{ roundId, storeId, storeName, shelfCapacity, highBid, leader, endsAt, msLeft, zoneNames, zoneIds }],
    closed: [{ roundId, storeId, storeName, highBid, leader, winOutcome }],
    totalRounds,            // number of stores in the map (all rounds)
    myLeads: [roundId],     // rounds where we are the current leader
    canBidAt,               // server-ms when the bid cooldown ends
    inFlight,               // true while a bid request is outstanding
    rttMs,                  // measured request round-trip
  },
  leaderboard: [{ teamName, score, balance, totalRevenue }],
  lastRevenue,              // my revenue in the last completed tick
}
```
