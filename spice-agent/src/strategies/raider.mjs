// Raider — opponent archetype: price war. Auction like Whale but capped at 0.5 × store value; operations at a
// fixed low price max(u + 3, round(0.75 × P*)), P* = (R + u)/2, u ≈ 1.13 × minSupplierPrice, supplying 1.1× the
// willing demand at that price (rolling contract chain with pre-expiry cancellation, like economist).
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Whale from './whale.mjs';
import { demandPools, willingDemand, deliversAt } from './econ.mjs';

const DEFAULTS = {
  valueFrac: 0.5,         // bid cap = min(whale cash cap, valueFrac × store value)
  unitCostMult: 1.13,     // u = unitCostMult × minSupplierPrice
  priceFrac: 0.75,        // price = max(u + marginMin, round(priceFrac × P*))
  marginMin: 3,
  supplyBuffer: 1.1,
};

export default class Raider extends Whale {
  static id = 'raider';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
  }

  bidCap(view, r, slot, avail) {
    return Math.floor(Math.min(super.bidCap(view, r, slot, avail), this.p.valueFrac * this.storeValue(view, r)));
  }

  raidPrice(view) {
    const R = view.reservationPrice;
    const u = this.p.unitCostMult * view.minSupplierPrice;
    const pStar = (R + u) / 2;
    return Math.max(1, Math.min(Math.ceil(R) - 1, Math.max(Math.ceil(u + this.p.marginMin), Math.round(this.p.priceFrac * pStar))));
  }

  onTick(view) {
    const out = [];
    const t = view.tick;
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    const R = view.reservationPrice;
    const dMax = Math.max(2, view.config.maxContractDuration ?? Math.floor(T * 0.1));
    const cancelEnd = this.p.cancelBeforeEnd && dMax >= 3;
    const live = view.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');

    const cancelled = new Set();
    for (const c of live) {
      const staleQueued = c.status === 'QUEUED' && t >= c.endTick - c.durationTicks + 2;
      if ((cancelEnd && c.status === 'ACTIVE' && c.endTick === t + 1) || staleQueued) {
        out.push({ type: 'cancel', contractId: c.id });
        cancelled.add(c.id);
        if (staleQueued) this.badSuppliers.set(c.supplierId, t + 3);
      }
    }
    const kept = live.filter((c) => !cancelled.has(c.id));

    const P = this.raidPrice(view);
    let cash = view.me.balance;
    const load = new Map(view.suppliers.map((s) => [s.id, s.used]));
    for (const store of view.myStores) {
      const want = willingDemand(demandPools(view, store), P, R);
      const mine = kept.filter((c) => c.storeId === store.id);
      const deliv = (u) => mine.reduce((a, c) => a + deliversAt(c, u, { activationTick: t + 1, cancelBeforeEnd: cancelEnd }), 0);

      const avail = store.stock + Math.min(deliv(t + 1), store.shelfCapacity - store.stock);
      out.push({ type: 'price', storeId: store.id, price: avail > 0 ? P : Math.ceil(R) });

      const u = t + 2;
      if (u > T) continue;
      const stockAtU = Math.max(0, store.stock + deliv(t + 1) - want);
      const need = Math.ceil(want * this.p.supplyBuffer) - deliv(u) - Math.max(0, stockAtU - Math.ceil(want * 0.1));
      let qty = Math.min(need, store.shelfCapacity - stockAtU - deliv(u));
      if (qty < Math.max(3, want * 0.05)) continue;
      const dur = Math.min(dMax, Math.max(2, T - t + (cancelEnd ? 1 : 0)));
      const sup = this.pickSupplier(view, qty, load, t);
      if (!sup) continue;
      if (sup.offer * qty * dur > cash) qty = Math.floor(cash / (sup.offer * dur));
      if (qty < 3) continue;
      cash -= sup.offer * qty * dur;
      load.set(sup.id, (load.get(sup.id) ?? 0) + qty);
      out.push({ type: 'contract', supplierId: sup.id, storeId: store.id, quantityPerTick: qty, offeredPrice: sup.offer, durationTicks: dur });
    }
    return out;
  }
}
