// Raider-pro — economist v1 ops + long-game "rating raid" pricing (Strategist C2 "Rating Raider").
//
// Changes vs economist.mjs:
//  * Auction: cash reserve scales with balance (v1 reserved > 100k at 600 ticks → never bid → DNQ),
//    plus a DNQ panic rule (storeless with few rounds left → bid up to panicCashFrac × cash).
//  * Long games (T ≥ longMinTicks): price P(t) = P* − raidDepth·(P* − u)·min(1, rem/raidHorizon).
//    The rating price term 0.05·(avg − P)/avg compounds into customer share. Back to P* when
//    lone seller, dominant (hysteresis on ratings) or in the last endStatic ticks; price rises are ramped
//    over one contract duration so the supply chain can follow without overflow.
//  * Long games: contracts of d = min(dMax, longDuration), split across suppliers, duration shortened when
//    cash-constrained. Short games (T < longMinTicks) behave exactly like economist.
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
  // auction fixes
  reserveBalanceFrac: 0.35, // supply cash reserve ≤ this fraction of the balance
  panicCashFrac: 0.9,       // storeless + few rounds left → bid up to this fraction of cash
  panicRounds: 3,
  // long-game rating raid
  longMinTicks: 150,        // raid only when T ≥ this
  raidDepth: 0.58,          // fraction of the margin (P* − u) given away while raiding
  raidHorizon: 300,         // ticks over which the cut tapers to 0 before the end
  endStatic: 50,            // last ticks priced at P*
  domMyRating: 4.9,         // hysteresis: enter hold mode when our rating ≥ this …
  domRivalEnter: 1.5,       // … and every rival in our zones ≤ this
  domRivalExit: 2.5,        // re-cut when any rival recovers above this
  domMyExit: 4.0,           // … or our rating falls below this
  holdCut: 0,               // hold-mode price = P* − holdCut (small undercut keeps rivals' price term negative)
  longDuration: 15,         // contract duration in long games (capped by dMax)
  minDuration: 4,           // shortest duration used when cash-constrained (long games)
  inferAvg: false,          // clamp raid price ≤ avgClamp × inferred zone average (single-zone stores)
  avgClamp: 1.06,
};

export default class RaiderPro {
  static id = 'raider-pro';

  constructor(params = {}) {
    this.p = { ...DEFAULTS, ...params };
    this.badSuppliers = new Map(); // supplierId -> tick until which we avoid it
    this.raid = new Map();         // storeId -> { dominant, last, prev: {tick, rating, price, willing, sold} }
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
    const panic = this.panic(view);
    let best = null;
    for (const r of view.auction.open) {
      if (r.leader === view.me.name) continue;
      const value = this.storeValue(view, r);
      let maxBid = Math.floor(Math.min(value * this.p.bidValueFraction, view.me.balance - reserve));
      if (panic) maxBid = Math.max(maxBid, Math.floor(view.me.balance * this.p.panicCashFrac));
      maxBid = Math.min(maxBid, view.me.balance);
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
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    const dMax = view.config.maxContractDuration ?? Math.max(1, Math.floor(T * 0.1));
    const dur = T >= this.p.longMinTicks ? Math.min(dMax, this.p.longDuration) : dMax;
    // Rough per-store supply need: 150 units/tick at the cheapest price — never more than a share of our cash.
    const raw = Math.round(150 * view.minSupplierPrice * Math.max(dur, this.p.cashReserveTicks));
    return Math.min(raw, Math.floor(this.p.reserveBalanceFrac * view.me.balance));
  }

  /** DNQ guard: storeless and the remaining rounds are about to run out. */
  panic(view) {
    if (view.myStores.length > 0 || view.auction.myLeads.length > 0) return false;
    const closed = view.auction.closed;
    const roundsLeft = view.auction.totalRounds - closed.length;
    const owners = new Set();
    for (const s of view.stores) if (s.owner) owners.add(s.owner);
    for (const c of closed) if (c.leader && c.winOutcome === 'HIGH_BIDDER') owners.add(c.leader);
    const storelessRivals = view.teams.filter((n) => n !== view.me.name && !owners.has(n)).length;
    return roundsLeft <= Math.max(this.p.panicRounds, storelessRivals + 2);
  }

  // ------------------------------------------------------------------ playing
  onTick(view) {
    const out = [];
    const t = view.tick;
    const T = view.config.playingTicks ?? this.p.assumeTicks;
    const R = view.reservationPrice;
    const dMax = Math.max(1, view.config.maxContractDuration ?? 5);
    const long = T >= this.p.longMinTicks;
    const dTarget = long ? Math.max(1, Math.min(dMax, this.p.longDuration)) : dMax;
    const cancelEnd = this.p.cancelBeforeEnd && dTarget >= 3;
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
    let storesLeft = view.myStores.length;

    for (const store of view.myStores) {
      const budget = long ? cash / Math.max(1, storesLeft) : cash; // long games: share cash across stores
      storesLeft--;
      const pools = demandPools(view, store);
      const unitCost = this.unitCost(view, dTarget, cancelEnd);
      const targetPrice = Math.min(Math.ceil(R) - 1,
        Math.round(unitCost + this.p.priceAlpha * (R - unitCost)));
      const baseP = Math.max(Math.ceil(unitCost), Math.min(targetPrice, profitMaxPrice(pools, unitCost, R)));
      const goal = long ? this.raidPrice(view, store, baseP, unitCost, t, T, dTarget) : baseP;
      const want = long
        ? Math.min(store.shelfCapacity, willingDemand(pools, goal, R))
        : willingDemand(pools, this.p.priceAlpha === 0.5 ? baseP : targetPrice, R);

      const mine = kept.filter((c) => c.storeId === store.id);
      const deliv = (u) => mine.reduce((a, c) => a + deliversAt(c, u, { activationTick: t + 1, cancelBeforeEnd: cancelEnd }), 0);

      // 2) Price for the coming tick t+1: clear what we will have (stock + delivery at t+1).
      const free = store.shelfCapacity - store.stock;
      const avail = store.stock + Math.min(deliv(t + 1), free);
      let price;
      if (avail <= 0) price = Math.ceil(R); // nothing to sell → zero willing demand → no stockout penalty
      else if (t + 1 >= T) price = clearingPrice(pools, avail, R); // last tick: sell everything we can
      else price = Math.max(goal, clearingPrice(pools, avail, R));
      out.push({ type: 'price', storeId: store.id, price });
      if (long) this.remember(store, t, price, pools, R);

      // 3) Supply: earliest tick a new contract can deliver is t+2.
      const u = t + 2;
      if (u > T - 0) continue;
      const firstSaleTicksLeft = T - u + 1;
      if (firstSaleTicksLeft <= this.p.endgameStopTicks - 1) continue;
      const sellNext = long ? Math.min(avail, willingDemand(pools, price, R)) : want;
      const expectedStockAtU = Math.max(0, store.stock + deliv(t + 1) - sellNext); // after selling at t+1
      const need = Math.ceil(want * this.p.supplyBuffer) - deliv(u) - Math.max(0, expectedStockAtU - Math.ceil(want * 0.1));
      const shelfRoom = store.shelfCapacity - Math.max(0, expectedStockAtU);
      let qty = Math.min(need, shelfRoom - deliv(u));
      if (qty < Math.max(3, want * 0.05)) continue;

      // Duration: max allowed, but do not run past the end of the game.
      const lastUseful = T;
      let dur = Math.min(dTarget, Math.max(2, lastUseful - t + (cancelEnd ? 1 : 0)));
      if (long) {
        for (const o of this.orderLong(view, store.id, qty, dur, supplierLoad, t, budget)) {
          cash -= o.offeredPrice * o.quantityPerTick * o.durationTicks;
          out.push(o);
        }
        continue;
      }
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

  // ------------------------------------------------------------------ long-game raid
  /** Target price for the coming tick in long games (before the stock-clearing floor). */
  raidPrice(view, store, Pstar, u, t, T, d) {
    const p = this.p;
    let st = this.raid.get(store.id);
    if (!st) { st = { dominant: false, last: null, prev: null, avg: null }; this.raid.set(store.id, st); }
    const rem = T - (t + 1);
    let lone = true;
    let maxRival = 0;
    for (const zid of store.zoneIds) {
      const zone = view.zones.find((z) => z.id === zid);
      if (!zone) continue;
      for (const sid of zone.storeIds) {
        const s = view.stores.find((x) => x.id === sid);
        if (!s || !s.owner || s.owner === view.me.name) continue;
        lone = false;
        if (s.rating > maxRival) maxRival = s.rating;
      }
    }
    const my = store.rating;
    if (st.dominant) {
      if (maxRival > p.domRivalExit || my < p.domMyExit) st.dominant = false;
    } else if (!lone && my >= p.domMyRating && maxRival <= p.domRivalEnter) st.dominant = true;

    this.inferAvg(store, st);
    let target = Pstar;
    if (!lone && rem >= p.endStatic) {
      if (st.dominant) target = Pstar - p.holdCut;
      else {
        const cut = p.raidDepth * (Pstar - u) * Math.min(1, rem / p.raidHorizon);
        target = Math.round(Pstar - cut);
        if (p.inferAvg && st.avg != null) target = Math.min(target, Math.floor(p.avgClamp * st.avg));
      }
      target = Math.max(Math.ceil(u), target);
    }
    // Ramp price rises over ~one contract duration so the chain (sized for the lower price) can unwind.
    if (st.last != null && target > st.last) {
      const step = Math.max(1, Math.ceil((p.raidDepth * (Pstar - u)) / Math.max(1, d)));
      target = Math.min(target, st.last + step);
    }
    st.last = target;
    return target;
  }

  /** Record what we expect for the coming tick (used to infer the zone average price next tick). */
  remember(store, t, price, pools, R) {
    const st = this.raid.get(store.id);
    if (!st) return;
    st.prev = { tick: t, rating: store.rating, price, willing: willingDemand(pools, price, R), single: store.zoneIds.length === 1 };
  }

  /**
   * Single-zone store: Δr = f + 0.05·(1 − P/avg) ⇒ avg = P / (1 − (Δr − f)/0.05).
   * Skipped at rating bounds, without sales, or for implausible values; smoothed with an EMA.
   */
  inferAvg(store, st) {
    const prev = st.prev;
    if (!this.p.inferAvg || !prev || !prev.single || prev.willing <= 0) return;
    const sold = store.lastSold ?? 0;
    if (sold <= 0) return;
    if (store.rating <= 0.5 + 1e-9 || store.rating >= 5 - 1e-9) return;
    const fill = Math.min(1, sold / prev.willing);
    const f = fill >= 0.8 ? (fill - 0.8) * 0.02 : -(0.8 - fill) * 0.05;
    const x = (store.rating - prev.rating - f) / 0.05;
    if (Math.abs(x) < 1e-6 || x <= -1 || x >= 0.9) return; // lone in zone (no price term) or implausible
    const avg = prev.price / (1 - x);
    st.avg = st.avg == null ? avg : st.avg * 0.7 + avg * 0.3;
  }

  /** Long games: order qty/tick, split across up to 3 suppliers; shorten duration when cash-constrained. */
  orderLong(view, storeId, qty, dur, load, t, budget) {
    const orders = [];
    let left = qty;
    for (let i = 0; i < 3 && left >= 3; i++) {
      const sup = this.pickSupplier(view, Math.min(left, Math.max(3, Math.ceil(left / (3 - i)))), load, t, left);
      if (!sup) break;
      let q = Math.min(left, sup.remaining);
      let d = dur;
      if (sup.offer * q * d > budget) {
        const dFloor = Math.min(dur, this.p.minDuration);
        d = Math.max(dFloor, Math.min(dur, Math.floor(budget / (sup.offer * q))));
        if (sup.offer * q * d > budget) q = Math.floor(budget / (sup.offer * d));
      }
      if (q < 3 || d < 2) break;
      budget -= sup.offer * q * d;
      load.set(sup.id, (load.get(sup.id) ?? 0) + q);
      orders.push({ type: 'contract', supplierId: sup.id, storeId, quantityPerTick: q, offeredPrice: sup.offer, durationTicks: d });
      left -= q;
    }
    return orders;
  }

  pickSupplier(view, qty, load, t, want = qty) {
    let best = null;
    for (const s of view.suppliers) {
      if ((this.badSuppliers.get(s.id) ?? -1) > t) continue;
      const remaining = s.capacity - (load.get(s.id) ?? s.used);
      if (remaining < qty) continue;
      const offer = remaining < Math.min(want, remaining) * 2 ? s.price + 1 : s.price;
      if (!best || offer < best.offer || (offer === best.offer && remaining > best.remaining)) best = { id: s.id, offer, remaining };
    }
    return best;
  }
}
