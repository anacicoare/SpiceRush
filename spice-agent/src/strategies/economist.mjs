// Economist v1 — demand-exact pricing, rolling contract chain with pre-expiry cancellation,
// value-based auction bidding with ascending + last-moment bids.
//
// Key mechanics exploited (see .github/copilot-instructions.md):
//  * Next-tick customers are exactly predictable from zone-stats (ratings + owners) → we know willing demand
//    for any price, so we can price to clear exactly the stock we will have (no waste, no stockout penalty).
//  * Before the first delivery we price at the reservation price → willing demand 0 → no stockout penalty.
//  * Cancelling an ACTIVE contract right before endTick refunds 0.8 × 2 ticks — cheaper than taking the last delivery.

import { demandPools, willingDemand, clearingPrice, profitMaxPrice, deliversAt, jround } from './econ.mjs';

const DEFAULTS = {
  assumeTicks: 50,          // game length assumed during the auction when --playing-ticks is unknown
  bidValueFraction: 0.55,   // max bid = fraction of estimated store profit over the game
  cashReserveTicks: 3,      // keep cash for this many ticks of supply when bidding
  bidIncrementPct: 0.03,    // ascending bid increment
  snipeMs: 350,             // extra margin before deadline for the final bid
  priceAlpha: 0.5,          // target price = cost + alpha * (reservation - cost)  (0.5 = profit max)
  supplyBuffer: 1.05,       // order this multiple of expected willing demand
  cancelBeforeEnd: true,    // cancel ACTIVE contracts the tick before endTick
  endgameStopTicks: 2,      // no new contracts whose first delivery is within this many ticks of the end
  maxStores: 2,
};

export default class Economist {
  static id = 'economist';

  constructor(params = {}) {
    this.p = { ...DEFAULTS, ...params };
    this.badSuppliers = new Map(); // supplierId -> tick until which we avoid it
  }

  // ------------------------------------------------------------------ auction
  ticksLeft(view) {
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    return Math.max(0, T - view.tick);
  }

  /** Expected profit of owning `round`'s store for the rest of the game. */
  storeValue(view, round) {
    const T = this.ticksLeft(view) - 2; // first sales around tick 2
    if (T <= 0) return 0;
    const R = view.reservationPrice;
    const c = view.minSupplierPrice * 1.15;
    const p = (R + c) / 2;
    const frac = Math.max(0, 1 - p / R);
    // Expected owned stores per zone: known members so far scaled by expected ownership ratio.
    const nTeams = Math.max(1, view.teams.length || 8);
    const totalStores = Math.max(1, view.auction.totalRounds);
    const maxPer = view.auctionSettings?.maxStoresPerTeam ?? 2;
    const ownedRatio = Math.min(1, (nTeams * maxPer * 0.8) / totalStores);
    const avgStoresPerZone = view.zones.length
      ? Math.max(1, view.zones.reduce((a, z) => a + z.storeIds.length, 0) / view.zones.length)
      : 3;
    let perTick = 0;
    for (const zid of round.zoneIds) {
      const z = view.zones.find((x) => x.id === zid);
      if (!z) continue;
      const members = Math.max(z.storeIds.length, avgStoresPerZone, 3);
      const owned = Math.max(1, (members - 1) * ownedRatio + 1);
      const customers = z.population / owned;
      perTick += customers * view.config.demandPerCustomer * frac * (p - c);
    }
    const shelfCap = round.shelfCapacity ?? 300;
    perTick = Math.min(perTick, shelfCap * (p - c)); // shelf limits throughput
    return perTick * T;
  }

  onAuction(view) {
    const out = [];
    // Set a protective price on owned stores right away (reservation price → no willing demand until stocked).
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: Math.ceil(view.reservationPrice) });
    }
    const owned = view.myStores.length;
    const maxStores = Math.min(this.p.maxStores, view.auctionSettings?.maxStoresPerTeam ?? 2);
    const leading = view.auction.myLeads.length;
    if (owned + leading >= maxStores) return out;
    if (view.auction.inFlight || view.now < view.auction.canBidAt) return out;

    const reserve = this.cashReserve(view);
    let best = null;
    for (const r of view.auction.open) {
      if (r.leader === view.me.name) continue;
      const value = this.storeValue(view, r);
      const maxBid = Math.floor(Math.min(value * this.p.bidValueFraction, view.me.balance - reserve));
      if (maxBid <= r.highBid) continue;
      const lateMs = (view.auction.rttMs ?? 50) + this.p.snipeMs;
      let amount;
      if (r.msLeft <= lateMs) amount = maxBid; // last chance: bid our max
      else amount = Math.min(maxBid, Math.max(r.highBid + 1, Math.ceil(r.highBid * (1 + this.p.bidIncrementPct)), 1));
      const surplus = value - amount;
      if (!best || surplus > best.surplus) best = { roundId: r.roundId, amount, surplus };
    }
    if (best) out.push({ type: 'bid', roundId: best.roundId, amount: best.amount });
    return out;
  }

  cashReserve(view) {
    const dur = view.config.maxContractDuration ?? Math.max(1, Math.floor((view.config.playingTicks ?? this.p.assumeTicks) * 0.1));
    // Rough per-store supply need: 150 units/tick at the cheapest price.
    return Math.round(150 * view.minSupplierPrice * Math.max(dur, this.p.cashReserveTicks));
  }

  // ------------------------------------------------------------------ playing
  onTick(view) {
    const out = [];
    const t = view.tick;
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    const R = view.reservationPrice;
    const dMax = Math.max(1, view.config.maxContractDuration ?? 5);
    const cancelEnd = this.p.cancelBeforeEnd && dMax >= 3;
    const live = view.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');

    // 1) Cancels: pre-expiry (last delivery costs 0.8×2×price — more than it is worth) and stale QUEUED.
    const cancelled = new Set();
    for (const c of live) {
      if (cancelEnd && c.status === 'ACTIVE' && c.endTick === t + 1) {
        out.push({ type: 'cancel', contractId: c.id });
        cancelled.add(c.id);
      } else if (c.status === 'QUEUED' && t >= (c.endTick - c.durationTicks) + 2) {
        // Missed activation twice: capacity contested. Recover 80% and re-source elsewhere.
        out.push({ type: 'cancel', contractId: c.id });
        cancelled.add(c.id);
        this.badSuppliers.set(c.supplierId, t + 3);
      }
    }
    const kept = live.filter((c) => !cancelled.has(c.id));

    let cash = view.me.balance;
    const supplierLoad = new Map(view.suppliers.map((s) => [s.id, s.used]));

    for (const store of view.myStores) {
      const pools = demandPools(view, store);
      const unitCost = this.unitCost(view, dMax, cancelEnd);
      const targetPrice = Math.min(Math.ceil(R) - 1,
        Math.round(unitCost + this.p.priceAlpha * (R - unitCost)));
      const baseP = Math.max(Math.ceil(unitCost), Math.min(targetPrice, profitMaxPrice(pools, unitCost, R)));
      const want = willingDemand(pools, this.p.priceAlpha === 0.5 ? baseP : targetPrice, R);

      const mine = kept.filter((c) => c.storeId === store.id);
      const deliv = (u) => mine.reduce((a, c) => a + deliversAt(c, u, { activationTick: t + 1, cancelBeforeEnd: cancelEnd }), 0);

      // 2) Price for the coming tick t+1: clear what we will have (stock + delivery at t+1).
      const free = store.shelfCapacity - store.stock;
      const avail = store.stock + Math.min(deliv(t + 1), free);
      let price;
      if (avail <= 0) price = Math.ceil(R); // nothing to sell → zero willing demand → no stockout penalty
      else if (t + 1 >= T) price = clearingPrice(pools, avail, R); // last tick: sell everything we can
      else price = Math.max(baseP, clearingPrice(pools, avail, R));
      out.push({ type: 'price', storeId: store.id, price });

      // 3) Supply: earliest tick a new contract can deliver is t+2.
      const u = t + 2;
      if (u > T - 0) continue;
      const firstSaleTicksLeft = T - u + 1;
      if (firstSaleTicksLeft <= this.p.endgameStopTicks - 1) continue;
      const expectedStockAtU = Math.max(0, store.stock + deliv(t + 1) - want); // after selling at t+1
      const need = Math.ceil(want * this.p.supplyBuffer) - deliv(u) - Math.max(0, expectedStockAtU - Math.ceil(want * 0.1));
      const shelfRoom = store.shelfCapacity - Math.max(0, expectedStockAtU);
      let qty = Math.min(need, shelfRoom - deliv(u));
      if (qty < Math.max(3, want * 0.05)) continue;

      // Duration: max allowed, but do not run past the end of the game.
      const lastUseful = T;
      let dur = Math.min(dMax, Math.max(2, lastUseful - t + (cancelEnd ? 1 : 0)));
      const sup = this.pickSupplier(view, qty, supplierLoad, t);
      if (!sup) continue;
      const offered = sup.offer;
      const cost = offered * qty * dur;
      if (cost > cash) {
        qty = Math.floor(cash / (offered * dur));
        if (qty < 3) continue;
      }
      cash -= offered * qty * dur;
      supplierLoad.set(sup.id, (supplierLoad.get(sup.id) ?? 0) + qty);
      out.push({ type: 'contract', supplierId: sup.id, storeId: store.id, quantityPerTick: qty, offeredPrice: offered, durationTicks: dur });
    }
    return out;
  }

  unitCost(view, d, cancelEnd) {
    const p = view.minSupplierPrice;
    if (cancelEnd && d >= 3) return (p * (d - 1.6)) / (d - 2);
    return (p * d) / Math.max(1, d - 1);
  }

  pickSupplier(view, qty, load, t) {
    let best = null;
    for (const s of view.suppliers) {
      if ((this.badSuppliers.get(s.id) ?? -1) > t) continue;
      const remaining = s.capacity - (load.get(s.id) ?? s.used);
      if (remaining < qty) continue;
      const offer = remaining < qty * 2 ? s.price + 1 : s.price;
      if (!best || offer < best.offer || (offer === best.offer && remaining > best.remaining)) best = { id: s.id, offer, remaining };
    }
    return best;
  }
}
