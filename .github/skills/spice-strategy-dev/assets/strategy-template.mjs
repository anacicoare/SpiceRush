// __NAME__ — <one-line idea: which mechanic it exploits>.
// Spec: <link to the Strategist spec / RESULTS.md entry>.
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.
// Interface + view shape: spice-agent/src/strategies/README.md

import { demandPools, willingDemand, clearingPrice, profitMaxPrice, deliversAt, jround } from './econ.mjs';

const DEFAULTS = {
  // Every tunable lives here so tournaments can sweep it with --param __ID__:key=value.
  assumeTicks: 50,
};

export default class __CLASS__ {
  static id = '__ID__';

  constructor(params = {}) {
    this.p = { ...DEFAULTS, ...params };
  }

  /** AUCTION: called on every auction event and every ~20 ms while a round is open. Return actions. */
  onAuction(view) {
    const out = [];
    // Guard rails (keep): price owned stores at the reservation price until stocked (no stockout penalty).
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: Math.ceil(view.reservationPrice) });
    }
    if (view.auction.inFlight || view.now < view.auction.canBidAt) return out;
    // TODO bidding logic. Remember: the leader cannot rebid; the amount must exceed highBid; the deadline is r.msLeft.
    return out;
  }

  /** PLAYING: called once per tick (tick 0 = right after the auction). Return actions. */
  onTick(view) {
    const out = [];
    // TODO cancels → prices → contracts.
    return out;
  }
}
