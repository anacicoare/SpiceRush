// EarlyJumper — opponent archetype: one instant bid of U(15k, 40k) (scaled by startingBalance / 100k) on every round
// it sees while owned + leading < 2, never rebids on that round. Operations = economist.
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Economist from './economist.mjs';

const DEFAULTS = {
  bidMin: 15000,        // at startingBalance = refBalance
  bidMax: 40000,
  refBalance: 100000,
  maxCashFrac: 0.6,     // never bid more than this fraction of uncommitted cash
};

export default class EarlyJumper extends Economist {
  static id = 'early-jumper';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
    this.done = new Set(); // roundIds already handled (bid or skipped)
  }

  onAuction(view) {
    const out = [];
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: Math.ceil(view.reservationPrice) });
    }
    const a = view.auction;
    const maxStores = Math.min(this.p.maxStores, view.auctionSettings?.maxStoresPerTeam ?? 2);
    if (view.myStores.length + a.myLeads.length >= maxStores) return out;
    if (a.inFlight || view.now < a.canBidAt) return out;

    let committed = 0;
    for (const r of a.open) if (r.leader === view.me.name) committed += r.highBid;
    const avail = Math.max(0, view.me.balance - committed);
    const scale = (view.auctionSettings?.startingBalance ?? this.p.refBalance) / this.p.refBalance;

    for (const r of a.open) {
      if (this.done.has(r.roundId) || r.leader === view.me.name || r.msLeft <= 0) continue;
      this.done.add(r.roundId);
      const draw = this.p.bidMin + view.rng() * (this.p.bidMax - this.p.bidMin);
      const amount = Math.floor(Math.min(draw * scale, avail * this.p.maxCashFrac));
      if (amount <= r.highBid || amount < (view.auctionSettings?.minBid ?? 1)) continue;
      out.push({ type: 'bid', roundId: r.roundId, amount });
      break; // one bid per decision (cooldown)
    }
    return out;
  }
}
