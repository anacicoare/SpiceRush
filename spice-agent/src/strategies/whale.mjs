// Whale — opponent archetype: overpays. Ascending +5% bids from round open on every round until it holds
// 2 stores; store 1 capped at 0.8 × cash, store 2 at 0.35 × remaining cash. Operations = economist.
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Economist from './economist.mjs';

const DEFAULTS = {
  store1CashFrac: 0.8,    // cap for the first store, fraction of uncommitted cash
  store2CashFrac: 0.35,   // cap for the second store, fraction of uncommitted cash
  bidIncrementPct: 0.05,  // ascending step over the current high bid
  minStepFrac: 0.01,      // minimum step, fraction of startingBalance (keeps ascending meaningful from 0)
  openBidFrac: 0.25,      // opening bid on an empty round, fraction of the cap
  lastShot: true,         // when outbid inside the snipe window, jump straight to the cap
  lastShotMs: 150,        // snipe window = rttMs + lastShotMs
};

export default class Whale extends Economist {
  static id = 'whale';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
  }

  /** Max amount we are willing to bid on `r` for slot index `slot` (0 = first store) with `avail` uncommitted cash. */
  bidCap(view, r, slot, avail) {
    return Math.floor((slot === 0 ? this.p.store1CashFrac : this.p.store2CashFrac) * avail);
  }

  onAuction(view) {
    const out = [];
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: Math.ceil(view.reservationPrice) });
    }
    const a = view.auction;
    const maxStores = Math.min(this.p.maxStores, view.auctionSettings?.maxStoresPerTeam ?? 2);
    const slot = view.myStores.length + a.myLeads.length;
    if (slot >= maxStores) return out;
    if (a.inFlight || view.now < a.canBidAt) return out;

    // Cash already promised to rounds we lead (not yet deducted) is not available.
    let committed = 0;
    for (const r of a.open) if (r.leader === view.me.name) committed += r.highBid;
    const avail = Math.max(0, view.me.balance - committed);
    const startBal = view.auctionSettings?.startingBalance ?? view.me.balance;
    const minBid = view.auctionSettings?.minBid ?? 1;
    const lateMs = (a.rttMs ?? 50) + this.p.lastShotMs;

    let best = null;
    for (const r of a.open) {
      if (r.leader === view.me.name || r.msLeft <= 0) continue;
      const cap = Math.min(this.bidCap(view, r, slot, avail), avail);
      if (cap <= r.highBid || cap < minBid) continue;
      let amount;
      if (this.p.lastShot && r.msLeft <= lateMs) amount = cap;
      else if (r.highBid <= 0) amount = Math.max(minBid, Math.floor(cap * this.p.openBidFrac));
      else {
        const step = Math.max(1, Math.ceil(r.highBid * this.p.bidIncrementPct), Math.ceil(startBal * this.p.minStepFrac));
        amount = Math.min(cap, r.highBid + step);
      }
      // Prefer the round closing soonest (sequential: the only one).
      if (!best || r.msLeft < best.msLeft) best = { roundId: r.roundId, amount, msLeft: r.msLeft };
    }
    if (best) out.push({ type: 'bid', roundId: best.roundId, amount: best.amount });
    return out;
  }
}
