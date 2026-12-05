// Sniper — opponent archetype: a single sealed-style bid per round at deadline − (RTT + 150 ms) of
// V × U(0.4, 0.8) (V = economist store value), keeping a cash reserve ≤ 25% of balance. Operations = economist.
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Economist from './economist.mjs';

const DEFAULTS = {
  snipeLeadMs: 150,     // fire at msLeft <= rttMs + snipeLeadMs
  valueFracMin: 0.4,
  valueFracMax: 0.8,
  reserveFrac: 0.25,    // cash reserve = min(economist reserve, reserveFrac × balance)
};

export default class Sniper extends Economist {
  static id = 'sniper';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
    this.done = new Set();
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
    const reserve = Math.min(this.cashReserve(view), this.p.reserveFrac * view.me.balance);
    const avail = Math.max(0, view.me.balance - committed - reserve);
    const fireMs = (a.rttMs ?? 50) + this.p.snipeLeadMs;

    for (const r of a.open) {
      if (this.done.has(r.roundId) || r.leader === view.me.name) continue;
      if (r.msLeft > fireMs || r.msLeft <= 0) continue;
      this.done.add(r.roundId);
      const frac = this.p.valueFracMin + view.rng() * (this.p.valueFracMax - this.p.valueFracMin);
      const amount = Math.floor(Math.min(this.storeValue(view, r) * frac, avail));
      if (amount <= r.highBid || amount < (view.auctionSettings?.minBid ?? 1)) continue;
      out.push({ type: 'bid', roundId: r.roundId, amount });
      break;
    }
    return out;
  }
}
