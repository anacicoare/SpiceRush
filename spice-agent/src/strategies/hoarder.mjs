// Hoarder — opponent archetype: supply hog. Auction like Whale; from tick 0 it books as much as possible of the
// two cheapest suppliers' capacity at list + 2 for max duration (≤ 60% of cash per batch), split across its stores,
// and rebooks when the batch runs out. Prices with economist's rule. Overflows and loses money by design: it is a
// stress test for supplier-capacity competition.
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Whale from './whale.mjs';
import { deliversAt } from './econ.mjs';

const DEFAULTS = {
  hoardSuppliers: 2,      // number of cheapest suppliers to hog
  hoardPremium: 2,        // offeredPrice = list + premium (wins activation priority)
  hoardCashFrac: 0.6,     // spend at most this fraction of current cash per batch
  shelfCapFrac: 1.0,      // per-store qty/tick ≤ shelfCapFrac × shelfCapacity
  cancelBeforeEnd: false, // run hoard contracts to expiry (economist cancels/prices follow this flag)
};

export default class Hoarder extends Whale {
  static id = 'hoarder';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
  }

  onTick(view) {
    // Economist ops for prices and cancels; its own contracts are replaced by the hoard.
    const econ = super.onTick(view);
    const out = econ.filter((a) => a.type !== 'contract');
    const cancelled = new Set(out.filter((a) => a.type === 'cancel').map((a) => a.contractId));
    const t = view.tick;
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    if (t + 2 > T || !view.myStores.length) return out;
    const live = view.contracts.filter((c) => (c.status === 'ACTIVE' || c.status === 'QUEUED') && !cancelled.has(c.id));
    if (live.some((c) => deliversAt(c, t + 2, { activationTick: t + 1, cancelBeforeEnd: false }) > 0)) return out;

    const dMax = Math.max(2, view.config.maxContractDuration ?? Math.floor(T * 0.1));
    const dur = Math.min(dMax, Math.max(2, T - t));
    const sups = [...view.suppliers]
      .sort((a, b) => a.price - b.price || b.capacity - a.capacity)
      .slice(0, this.p.hoardSuppliers);
    let budget = this.p.hoardCashFrac * view.me.balance;
    // Remaining shelf allowance per store (qty/tick).
    const room = new Map(view.myStores.map((s) => [s.id, Math.floor(s.shelfCapacity * this.p.shelfCapFrac)]));

    for (const sup of sups) {
      // Our own expiring contracts still hold capacity; count it as ours to re-book.
      const ownActive = live.filter((c) => c.supplierId === sup.id && c.status === 'ACTIVE').reduce((a, c) => a + c.quantityPerTick, 0);
      const offer = sup.price + this.p.hoardPremium;
      let rem = Math.min(sup.capacity, sup.capacity - sup.used + ownActive, Math.floor(budget / (offer * dur)));
      const stores = view.myStores.filter((s) => room.get(s.id) > 0);
      for (let i = 0; i < stores.length && rem > 0; i++) {
        const s = stores[i];
        const qty = Math.min(room.get(s.id), Math.floor(rem / (stores.length - i)));
        if (qty < 1) continue;
        rem -= qty;
        budget -= offer * qty * dur;
        room.set(s.id, room.get(s.id) - qty);
        out.push({ type: 'contract', supplierId: sup.id, storeId: s.id, quantityPerTick: qty, offeredPrice: offer, durationTicks: dur });
      }
    }
    return out;
  }
}
