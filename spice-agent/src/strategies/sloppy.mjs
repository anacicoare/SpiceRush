// Sloppy — opponent archetype: careless operator. One bid per round at a random moment of V × U(0.3, 0.7) until it
// holds 2 stores; supplies only 50–70% of willing demand at 1.5 × the cheapest list price, max-duration contracts,
// never cancels, no reservation-price guard before stock arrives (eats stockout penalties).
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Economist from './economist.mjs';
import { demandPools, willingDemand, deliversAt } from './econ.mjs';

const DEFAULTS = {
  valueFracMin: 0.3,
  valueFracMax: 0.7,
  reserveFrac: 0.25,    // cash reserve = min(economist reserve, reserveFrac × balance)
  priceMult: 1.5,       // price = priceMult × cheapest list price
  supplyFracMin: 0.5,
  supplyFracMax: 0.7,
};

export default class Sloppy extends Economist {
  static id = 'sloppy';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
    this.plan = new Map(); // roundId -> { fireAt (msLeft threshold), done }
  }

  onAuction(view) {
    const out = [];
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: this.sloppyPrice(view) });
    }
    const a = view.auction;
    const maxStores = Math.min(this.p.maxStores, view.auctionSettings?.maxStoresPerTeam ?? 2);
    for (const r of a.open) {
      if (!this.plan.has(r.roundId)) this.plan.set(r.roundId, { fireAt: view.rng() * Math.max(0, r.msLeft), done: false });
    }
    if (view.myStores.length + a.myLeads.length >= maxStores) return out;
    if (a.inFlight || view.now < a.canBidAt) return out;

    let committed = 0;
    for (const r of a.open) if (r.leader === view.me.name) committed += r.highBid;
    const reserve = Math.min(this.cashReserve(view), this.p.reserveFrac * view.me.balance);
    const avail = Math.max(0, view.me.balance - committed - reserve);

    for (const r of a.open) {
      const plan = this.plan.get(r.roundId);
      if (plan.done || r.leader === view.me.name || r.msLeft > plan.fireAt || r.msLeft <= 0) continue;
      plan.done = true;
      const frac = this.p.valueFracMin + view.rng() * (this.p.valueFracMax - this.p.valueFracMin);
      const amount = Math.floor(Math.min(this.storeValue(view, r) * frac, avail));
      if (amount <= r.highBid || amount < (view.auctionSettings?.minBid ?? 1)) continue;
      out.push({ type: 'bid', roundId: r.roundId, amount });
      break;
    }
    return out;
  }

  sloppyPrice(view) {
    return Math.max(1, Math.round(this.p.priceMult * view.minSupplierPrice));
  }

  onTick(view) {
    const out = [];
    const t = view.tick;
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    const dMax = Math.max(2, view.config.maxContractDuration ?? Math.floor(T * 0.1));
    const P = this.sloppyPrice(view);
    const live = view.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');
    let cash = view.me.balance;
    const load = new Map(view.suppliers.map((s) => [s.id, s.used]));
    for (const store of view.myStores) {
      out.push({ type: 'price', storeId: store.id, price: P });
      const u = t + 2;
      if (u > T) continue;
      const covered = live.some((c) => c.storeId === store.id && deliversAt(c, u, { activationTick: t + 1, cancelBeforeEnd: false }) > 0);
      if (covered) continue;
      const want = willingDemand(demandPools(view, store), P, view.reservationPrice);
      const frac = this.p.supplyFracMin + view.rng() * (this.p.supplyFracMax - this.p.supplyFracMin);
      let qty = Math.min(store.shelfCapacity, Math.round(want * frac));
      if (qty < 1) continue;
      const dur = Math.min(dMax, Math.max(2, T - t));
      const sup = this.pickSupplier(view, qty, load, t);
      if (!sup) continue;
      if (sup.offer * qty * dur > cash) qty = Math.floor(cash / (sup.offer * dur));
      if (qty < 1) continue;
      cash -= sup.offer * qty * dur;
      load.set(sup.id, (load.get(sup.id) ?? 0) + qty);
      out.push({ type: 'contract', supplierId: sup.id, storeId: store.id, quantityPerTick: qty, offeredPrice: sup.offer, durationTicks: dur });
    }
    return out;
  }
}
