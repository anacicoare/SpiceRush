// Economist v2 — champion candidate. Derived from economist.mjs (v1).
//
// Auction (Strategist C3 "patient sniper" + DNQ safety):
//  * Zone-aware store value V = haircut · Σ_z 1.5·(N_z/n_z)·(R−u)²/(4R) · (T−2), n_z = expected owned stores in z.
//  * Cash reserve for supply scales with the balance (v1's fixed reserve caused 100% DNQ in long games).
//  * No early leading: one sealed "final shot" at the cap shortly before the deadline. Cheap probes only when
//    slot accounting says stores outnumber the remaining demand for them (late rounds go cheap) or in panic.
//  * Panic rule for store #1 (a DNQ round ranks below every store owner).
// Operations (Strategist C1 "robust ops"):
//  * Pre-expiry cancel only when the last delivery is not needed (a replacement already delivers, or the units would
//    overflow / go unsold); otherwise keep it (it costs 1.6p, less than it sells for).
//  * Final-tick price never below ⌈(R+p_min)/2⌉; QUEUED contracts that miss activation are cancelled and re-sourced
//    at list+1; tick-0 orders split across the cheapest suppliers; duration ≤ durCap and never past T.

import { demandPools, willingDemand, clearingPrice, profitMaxPrice } from './econ.mjs';

const DEFAULTS = {
  // --- auction: valuation
  assumeTicks: 50,          // game length assumed while playingTicks is unknown
  assumeTeams: 8,           // minimum team count assumed for the ownership ratio
  haircut: 0.75,            // realisation haircut on the theoretical store profit
  // --- auction: caps
  store1Frac: 0.6,          // cap for store #1 = store1Frac · V
  store2Frac: 0.45,         // cap for store #2 = store2Frac · V
  store1CashFrac: 0.75,     // store #1 never takes more than this share of (cash − reserve) unless panic
  reserveBalFrac: 0.35,     // supply reserve ≤ this share of the balance
  reserveMult: 1.3,         // supply reserve = maxStores · q · d · p_min · reserveMult (capped above)
  // --- auction: slot accounting / panic
  activeWindow: 6,          // a team is an active bidder if seen leading/winning within this many rounds
  lowSlack: 2,              // low mode when storesLeft > rivalSlotsLeft + lowSlack
  lowFrac: 0.2,             // store #2 cap in low mode = lowFrac · V
  lowFrac1: 0.3,            // store #1 cap in low mode (above lowFrac so storeless teams outbid owners)
  lateMs: 600,              // a round won by a team never seen leading while msLeft > lateMs → sniper field
  panicSlack: 2,            // panic when storeless and roundsLeft ≤ storelessActiveRivals + panicSlack
  panicRounds: 3,           // ... or roundsLeft ≤ panicRounds
  panicReserveFrac: 0.1,    // full panic cap = balance · (1 − panicReserveFrac)
  panicMult: 1.3,           // first panic cap = max(normal cap, panicMult · latest closing price, panicVFrac · V)
  panicVFrac: 1.0,
  panicEscalate: 0.5,       // +50% per lost panic round
  marketQuantile: 0.75,     // going price = this quantile of the last activeWindow closing prices
  marketMult: 1.15,         // storeless in a scarce market: cap ≥ min(going price · marketMult, marketVFrac · V)
  marketVFrac: 1.0,
  // --- auction: timing
  snipeMinMs: 250,          // final shot when msLeft ≤ max(snipeMinMs, rtt/2 + snipeBaseMs + snipePerBidderMs·active)
  snipeBaseMs: 150,
  snipePerBidderMs: 10,
  probeMs: 1500,            // cheap probes only while msLeft > probeMs
  shade: true,              // no snipers seen recently → final shot = min(cap, high·(1+shadePct) + shadeAdd)
  shadePct: 0.25,
  shadeAdd: 100,
  parallelExtra: 1,         // ZONE_PARALLEL: may lead on (free slots + parallelExtra) rounds
  maxStores: 2,
  // --- operations
  durCap: 15,               // contract duration cap (long games)
  supplyBuffer: 1.05,       // order this multiple of expected willing demand
  planCancel: true,         // plan replacements so the last delivery of a link can be cancelled (if replacement ACTIVE)
  planCancelMargin: 3,      // ... only for links ending at or before T − margin
  queuedCancelAfter: 1,     // cancel a QUEUED contract after it missed this many activations
  badSupplierTicks: 3,      // avoid a supplier for this many ticks after a missed activation
  splitChunks: 3,           // tick-0 orders split across up to this many cheap suppliers
  splitGap: 2,              // ... whose list price ≤ cheapest + splitGap
  premiumMax: 2,            // activation premium x = min(premiumMax, nextCheapest − p − 1)
  minOrder: 3,              // smallest order worth submitting
  // --- long-game rating raid hook (off here; see raider-pro)
  raid: false,
  raidMinTicks: 150,
  raidDepth: 0.58,
  raidHorizon: 300,
};

export default class EconomistV2 {
  static id = 'economist-v2';

  constructor(params = {}) {
    this.p = { ...DEFAULTS, ...params };
    this.badSuppliers = new Map(); // supplierId -> tick until which we avoid it
    this.seen = new Map();         // team -> last roundId seen leading or winning
    this.probed = new Set();       // roundIds where we already sent a cheap probe
    this.earlyLeaders = new Map(); // roundId -> Set of teams seen leading while msLeft > lateMs
    this.shotHigh = new Map();     // roundId -> highest bid seen before our final-shot window
    this.judged = new Set();       // closed roundIds already checked for late bids
    this.lateRounds = [];          // roundIds won by a rival bid we only saw late (snipers present)
    this.panicSince = null;        // closed-round count when panic started
    this.ctxKey = null;
    this.ctx = null;
  }

  // ================================================================== auction
  /** Shared per-state auction context (recomputed only when the auction state changes). */
  auctionContext(view) {
    const a = view.auction;
    const me = view.me.name;
    let key = `${a.closed.length}|${view.me.balance}|${view.myStores.length}|${view.stores.length}`;
    for (const r of a.open) key += `|${r.roundId}:${r.leader}:${r.highBid}`;
    if (key === this.ctxKey) return this.ctx;

    const cap = Math.min(this.p.maxStores, view.auctionSettings?.maxStoresPerTeam ?? 2);
    const teamCap = view.auctionSettings?.maxStoresPerTeam ?? 2;
    let cur = 0;
    for (const r of a.open) cur = Math.max(cur, r.roundId);
    for (const r of a.closed) cur = Math.max(cur, r.roundId + (a.open.length ? 0 : 1));
    const note = (team, rid) => {
      if (!team || team === '?') return;
      if ((this.seen.get(team) ?? -Infinity) < rid) this.seen.set(team, rid);
    };
    const closedStores = new Set();
    const storeRound = new Map();
    for (const r of a.closed) {
      closedStores.add(r.storeId);
      storeRound.set(r.storeId, r.roundId);
      note(r.leader, r.roundId);
      if (!this.judged.has(r.roundId)) {
        this.judged.add(r.roundId);
        const hidden = !this.earlyLeaders.get(r.roundId)?.has(r.leader)
          || r.highBid > (this.shotHigh.get(r.roundId) ?? 0) * (1 + this.p.shadePct) + this.p.shadeAdd;
        if (r.leader && r.leader !== me && hidden) this.lateRounds.push(r.roundId);
        this.earlyLeaders.delete(r.roundId);
        this.shotHigh.delete(r.roundId);
      }
    }
    for (const r of a.open) {
      note(r.leader, r.roundId);
      if (r.msLeft > this.p.snipeMinMs && r.highBid > (this.shotHigh.get(r.roundId) ?? 0)) this.shotHigh.set(r.roundId, r.highBid);
      if (r.leader && r.msLeft > this.p.lateMs) {
        let set = this.earlyLeaders.get(r.roundId);
        if (!set) this.earlyLeaders.set(r.roundId, (set = new Set()));
        set.add(r.leader);
      }
    }
    const snipers = this.lateRounds.some((rid) => rid > cur - this.p.activeWindow);
    const ownedBy = new Map();
    let totalOwned = 0;
    for (const s of view.stores) {
      if (!s.owner) continue;
      ownedBy.set(s.owner, (ownedBy.get(s.owner) ?? 0) + 1);
      totalOwned++;
      note(s.owner, storeRound.get(s.id) ?? cur);
    }

    let active = 0;
    let slotsLeft = 0;
    let storeless = 0;
    for (const [team, rid] of this.seen) {
      if (team === me || rid <= cur - this.p.activeWindow) continue;
      const owned = ownedBy.get(team) ?? 0;
      if (owned >= teamCap) continue;
      active++;
      slotsLeft += teamCap - owned;
      if (owned === 0) storeless++;
    }
    const totalRounds = Math.max(a.totalRounds, a.closed.length + a.open.length);
    const roundsLeft = Math.max(0, totalRounds - a.closed.length);
    const myOwned = view.myStores.length;
    const panic = myOwned === 0 && (roundsLeft <= storeless + this.p.panicSlack || roundsLeft <= this.p.panicRounds);
    const lowMode = !panic && a.closed.length >= this.p.activeWindow && roundsLeft > slotsLeft + this.p.lowSlack;
    // Scarce market: active rivals can absorb every remaining store → store #1 must be bought at the going price.
    const scarce = roundsLeft <= slotsLeft + this.p.panicSlack;
    const recent = a.closed.filter((r) => r.leader && r.highBid > 0).sort((x, y) => y.roundId - x.roundId)
      .slice(0, this.p.activeWindow).map((r) => r.highBid).sort((x, y) => x - y);
    const market = recent.length ? recent[Math.floor(this.p.marketQuantile * (recent.length - 1))] : 0;
    const lastClose = Math.max(0, ...a.closed.filter((r) => r.leader).sort((x, y) => y.roundId - x.roundId).slice(0, 2).map((r) => r.highBid));
    if (panic && this.panicSince == null) this.panicSince = a.closed.length;
    const panicLosses = panic ? a.closed.length - this.panicSince : 0;
    const nTeams = Math.max(view.teams.length, this.seen.size + (this.seen.has(me) ? 0 : 1), this.p.assumeTeams);
    const ratio = Math.min(1, Math.max(0, nTeams * teamCap - totalOwned) / Math.max(1, roundsLeft));

    // Zone membership is learnt from auction events: estimate the members of zones we have not seen yet.
    let seenStores = 0;
    let memberships = 0;
    for (const s of view.stores) if (s.zoneIds.length) { seenStores++; memberships += s.zoneIds.length; }
    const azps = seenStores ? memberships / seenStores : 1.4;
    const unseen = Math.max(0, view.stores.length - seenStores);
    const extraPerZone = view.zones.length ? (unseen * azps) / view.zones.length : 0;

    this.ctx = {
      cap, cur, active, slotsLeft, storeless, roundsLeft, myOwned, panic, panicLosses, lowMode, snipers, scarce, market, lastClose, ratio, extraPerZone,
      closedStores, storeById: new Map(view.stores.map((s) => [s.id, s])), values: new Map(),
    };
    this.ctxKey = key;
    return this.ctx;
  }

  gameTicks(view) { return view.config.playingTicks ?? this.p.assumeTicks; }

  planDuration(view) {
    const T = this.gameTicks(view);
    const dMax = view.config.maxContractDuration ?? Math.max(1, Math.floor(T * (view.config.maxContractDurationFraction ?? 0.1)));
    return Math.max(1, Math.min(dMax, this.p.durCap));
  }

  /** { V, q }: realised store value over the rest of the game and expected units/tick at P*. */
  storeValue(view, round, ctx) {
    const cached = ctx.values.get(round.roundId);
    if (cached) return cached;
    const T = this.gameTicks(view);
    const ticks = Math.max(0, T - view.tick - 2); // first sales around tick 2
    const R = view.reservationPrice;
    const d = this.planDuration(view);
    const u = d >= 2 ? (view.minSupplierPrice * d) / (d - 1) : 2 * view.minSupplierPrice;
    const dpc = view.config.demandPerCustomer ?? 1.5;
    let perTick = 0;
    let units = 0;
    if (R > u) {
      const margin = ((R - u) * (R - u)) / (4 * R);
      const frac = (R - u) / (2 * R);
      const zoneIds = round.zoneIds?.length ? round.zoneIds : null;
      const zones = zoneIds ? zoneIds.map((id) => view.zones.find((z) => z.id === id)).filter(Boolean) : [];
      for (const z of zones) {
        let others = ctx.extraPerZone * ctx.ratio;
        for (const sid of z.storeIds) {
          if (sid === round.storeId) continue;
          const s = ctx.storeById.get(sid);
          if (s?.owner) others += 1;
          else if (!ctx.closedStores.has(sid)) others += ctx.ratio;
        }
        const customers = z.population / (1 + others);
        perTick += dpc * customers * margin;
        units += dpc * customers * frac;
      }
      if (!zones.length && view.zones.length) {
        // Unknown membership: average zone with the average expected competition.
        const pop = view.zones.reduce((s, z) => s + z.population, 0) / view.zones.length;
        const customers = pop / (1 + Math.max(1, ctx.extraPerZone) * ctx.ratio);
        perTick = dpc * customers * margin;
        units = dpc * customers * frac;
      }
      const shelf = round.shelfCapacity ?? ctx.storeById.get(round.storeId)?.shelfCapacity ?? 300;
      if (units > shelf) { perTick *= shelf / units; units = shelf; }
    }
    const res = { V: this.p.haircut * perTick * ticks, q: units };
    ctx.values.set(round.roundId, res);
    return res;
  }

  reserve(view, q) {
    const d = this.planDuration(view);
    const need = this.p.maxStores * q * d * view.minSupplierPrice * this.p.reserveMult;
    return Math.min(this.p.reserveBalFrac * view.me.balance, need);
  }

  bidCap(view, round, ctx) {
    const { V, q } = this.storeValue(view, round, ctx);
    const bal = view.me.balance;
    const avail = Math.max(0, bal - this.reserve(view, q));
    let cap = ctx.myOwned === 0
      ? Math.min(this.p.store1Frac * V, this.p.store1CashFrac * avail)
      : Math.min(this.p.store2Frac * V, avail);
    if (ctx.lowMode) cap = Math.min(cap, (ctx.myOwned === 0 ? this.p.lowFrac1 : this.p.lowFrac) * V);
    if (ctx.myOwned === 0 && ctx.scarce && ctx.market > 0) {
      const going = Math.min(ctx.market * this.p.marketMult + 1, this.p.marketVFrac * V);
      cap = Math.max(cap, Math.min(bal * (1 - this.p.panicReserveFrac), going));
    }
    if (ctx.panic) {
      // Escalating panic: start at a margin over the latest closing prices, +50% per lost panic round; the full
      // balance (minus a minimal reserve) on the last round.
      const full = bal * (1 - this.p.panicReserveFrac);
      const base = Math.max(cap, ctx.lastClose * this.p.panicMult + 1, this.p.panicVFrac * V);
      const esc = base * (1 + this.p.panicEscalate * ctx.panicLosses);
      cap = ctx.roundsLeft <= 1 ? full : Math.max(cap, Math.min(full, esc));
    }
    const maxBid = view.auctionSettings?.maxBid ?? Infinity;
    return { cap: Math.floor(Math.min(cap, bal, maxBid)), V };
  }

  onAuction(view) {
    const out = [];
    // Protective price on owned stores: reservation price → zero willing demand until stock arrives.
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: Math.ceil(view.reservationPrice) });
    }
    const a = view.auction;
    if (!a.open.length) return out;
    const ctx = this.auctionContext(view);
    const me = view.me.name;
    const free = ctx.cap - ctx.myOwned;
    if (free <= 0) return out;
    const allowedLeads = free + (a.open.length > 1 ? this.p.parallelExtra : 0);
    if (a.myLeads.length >= allowedLeads) return out;
    if (a.inFlight || view.now < a.canBidAt) return out;

    const minBid = view.auctionSettings?.minBid ?? 1;
    const cooldown = view.auctionSettings?.bidCooldownMs ?? 500;
    const rtt = a.rttMs ?? 50;
    const cands = [];
    for (const r of a.open) {
      if (r.leader === me || a.myLeads.includes(r.roundId) || r.msLeft <= 0) continue;
      const { cap, V } = this.bidCap(view, r, ctx);
      if (cap <= r.highBid || cap < minBid) continue;
      cands.push({ r, cap, V, surplus: V - Math.max(r.highBid + 1, minBid) });
    }
    cands.sort((x, y) => y.surplus - x.surplus || x.r.roundId - y.r.roundId);
    const window = Math.max(this.p.snipeMinMs, rtt / 2 + this.p.snipeBaseMs + this.p.snipePerBidderMs * ctx.active);
    for (let rank = 0; rank < cands.length; rank++) {
      const { r, cap, V } = cands[rank];
      // Parallel rounds close together: stagger final shots by preference so the cooldown allows several.
      const w = window + rank * (cooldown + rtt + 30);
      if (r.msLeft <= w) {
        const amount = this.p.shade && !ctx.snipers && !ctx.panic
          ? Math.min(cap, Math.max(r.highBid + 1, Math.ceil(r.highBid * (1 + this.p.shadePct)) + this.p.shadeAdd))
          : cap;
        out.push({ type: 'bid', roundId: r.roundId, amount });
        return out;
      }
      // Cheap probe: wins uncontested rounds for ~1. Never in a sniper field (a late rival bid over our probe
      // would lock us out of our own final shot).
      if (((ctx.lowMode && !ctx.snipers) || (ctx.panic && !ctx.snipers)) && r.msLeft > this.p.probeMs && !this.probed.has(r.roundId)) {
        const amount = Math.max(minBid, r.highBid + 1);
        if (amount <= Math.min(cap, Math.max(minBid, this.p.lowFrac * V))) {
          this.probed.add(r.roundId);
          out.push({ type: 'bid', roundId: r.roundId, amount });
          return out;
        }
      }
    }
    return out;
  }

  // ================================================================== playing
  unitCost(p, d) {
    if (this.p.planCancel && d >= 3) return (p * (d - 1.6)) / (d - 2);
    return (p * d) / Math.max(1, d - 1);
  }

  basePrice(view, pools, uCost, T) {
    const R = view.reservationPrice;
    let p = Math.max(Math.ceil(uCost), Math.min(Math.ceil(R) - 1, profitMaxPrice(pools, uCost, R)));
    if (this.p.raid && T >= this.p.raidMinTicks) {
      // Hook for long-game rating raids (undercut the zone average while time remains to cash in the rating).
      const rem = Math.max(0, T - view.tick);
      p = Math.max(Math.ceil(uCost) + 1, Math.round(p - this.p.raidDepth * (p - uCost) * Math.min(1, rem / this.p.raidHorizon)));
    }
    return p;
  }

  onTick(view) {
    const out = [];
    const t = view.tick;
    const T = this.gameTicks(view);
    const R = view.reservationPrice;
    const pmin = view.minSupplierPrice;
    const dPlan = this.planDuration(view);
    const keepFrac = 1 - (view.config.cancelPenalty ?? 0.2);
    const live = view.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');
    const cancelled = new Set();
    const resource = new Set(); // stores whose next order should be re-sourced at list+1
    let cash = view.me.balance;

    const cancel = (c, refund) => {
      out.push({ type: 'cancel', contractId: c.id });
      cancelled.add(c.id);
      cash += refund;
    };

    // 1) QUEUED contracts that missed activation: capacity is contested → recover 80% and re-source elsewhere.
    for (const c of live) {
      if (c.status !== 'QUEUED') continue;
      const submitted = c.endTick - c.durationTicks;
      if (t >= submitted + this.p.queuedCancelAfter) {
        cancel(c, keepFrac * c.offeredPrice * c.quantityPerTick * c.durationTicks);
        this.badSuppliers.set(c.supplierId, t + this.p.badSupplierTicks);
        resource.add(c.storeId);
      }
    }

    const supplierLoad = new Map(view.suppliers.map((s) => [s.id, s.used]));
    const uCost = this.unitCost(pmin, dPlan);
    const finalFloor = Math.ceil((R + pmin) / 2);
    const lastTick = t + 1 >= T;
    const remaining = (c, tick) => Math.max(0, c.durationTicks - (tick - c.startTick));
    const deliversNext = (c) => c.status === 'ACTIVE' && c.startTick != null && c.startTick <= t && t + 1 <= c.endTick;
    const plannedDeliv = (c, u) => {
      const start = c.startTick ?? t + 1;
      let last = c.endTick;
      if (this.p.planCancel && c.endTick > t + 1 && c.endTick <= T - this.p.planCancelMargin) last = c.endTick - 1;
      return start < u && u <= last ? c.quantityPerTick : 0;
    };

    for (const store of view.myStores) {
      const pools = demandPools(view, store);
      const baseP = this.basePrice(view, pools, uCost, T);
      const sellP = lastTick ? finalFloor : baseP;
      const wantNext = willingDemand(pools, sellP, R);
      const mine = live.filter((c) => c.storeId === store.id && !cancelled.has(c.id));
      const room = Math.max(0, store.shelfCapacity - store.stock);

      // 2) Pre-expiry cancel only when the delivery at t+1 is worth less than the refund we forgo by keeping it.
      const cands = mine.filter((c) => deliversNext(c) && (c.endTick === t + 1 || lastTick));
      cands.sort((x, y) => y.offeredPrice - x.offeredPrice);
      for (const c of cands) {
        const refundNow = keepFrac * c.offeredPrice * c.quantityPerTick * remaining(c, t);
        const refundLater = c.endTick <= t + 1 ? 0 : keepFrac * c.offeredPrice * c.quantityPerTick * remaining(c, t + 1);
        const gain = refundNow - refundLater;
        let others = 0;
        for (const k of mine) if (k !== c && !cancelled.has(k.id) && deliversNext(k)) others += k.quantityPerTick;
        const availWithout = store.stock + Math.min(others, room);
        const needed = Math.max(0, wantNext - availWithout);
        const delivered = Math.min(c.quantityPerTick, Math.max(0, room - others));
        const keepValue = Math.min(needed, delivered) * sellP + Math.max(0, delivered - needed) * pmin;
        if (gain > keepValue) cancel(c, refundNow);
      }
      const kept = mine.filter((c) => !cancelled.has(c.id));

      // 3) Price for tick t+1: clear what we will have; never dump below ⌈(R+p_min)/2⌉ on the last tick.
      let delivNext = 0;
      for (const c of kept) if (deliversNext(c)) delivNext += c.quantityPerTick;
      const availNext = store.stock + Math.min(delivNext, room);
      let price;
      if (availNext <= 0) price = Math.ceil(R); // nothing to sell → zero willing demand → no stockout penalty
      else price = Math.max(sellP, clearingPrice(pools, availNext, R));
      out.push({ type: 'price', storeId: store.id, price });

      // 4) Supply: the earliest tick a new contract can deliver is t+2; never run past T.
      const u = t + 2;
      if (u > T) continue;
      const d = Math.min(dPlan, T - t);
      if (d < 2) continue;
      const soldNext = Math.min(availNext, willingDemand(pools, price, R));
      const stockAtU = Math.max(0, availNext - soldNext);
      const wantU = willingDemand(pools, u >= T ? finalFloor : baseP, R);
      let delivU = 0;
      for (const c of kept) delivU += plannedDeliv(c, u);
      const need = Math.ceil(wantU * this.p.supplyBuffer) - delivU - Math.max(0, stockAtU - Math.ceil(wantU * 0.1));
      let qty = Math.min(need, store.shelfCapacity - stockAtU - delivU);
      if (qty < Math.max(this.p.minOrder, wantU * 0.05)) continue;

      const orders = this.pickOrders(view, qty, supplierLoad, t, resource.has(store.id));
      let cost = 0;
      for (const o of orders) cost += o.offer * o.q * d;
      if (cost > cash && cost > 0) {
        const scale = cash / cost;
        for (const o of orders) o.q = Math.floor(o.q * scale);
      }
      for (const o of orders) {
        if (o.q < this.p.minOrder) continue;
        const c = o.offer * o.q * d;
        if (c > cash) continue;
        cash -= c;
        supplierLoad.set(o.id, (supplierLoad.get(o.id) ?? 0) + o.q);
        out.push({ type: 'contract', supplierId: o.id, storeId: store.id, quantityPerTick: o.q, offeredPrice: o.offer, durationTicks: d });
      }
    }
    return out;
  }

  /** Orders for `qty` units/tick: cheapest effective offer first; split at tick 0; activation premium when contested. */
  pickOrders(view, qty, load, t, resource) {
    const sups = view.suppliers;
    if (!sups.length) return [];
    let cands = sups
      .filter((s) => (this.badSuppliers.get(s.id) ?? -1) <= t)
      .map((s) => ({ id: s.id, price: s.price, rem: s.capacity - (load.get(s.id) ?? s.used) }))
      .filter((c) => c.rem >= this.p.minOrder);
    if (!cands.length) {
      cands = sups.map((s) => ({ id: s.id, price: s.price, rem: s.capacity - (load.get(s.id) ?? s.used) }))
        .filter((c) => c.rem >= this.p.minOrder);
    }
    if (!cands.length) return [];
    const prices = [...new Set(sups.map((s) => s.price))].sort((x, y) => x - y);
    const premiumFor = (c, q) => {
      if (resource) return 1;
      if (t !== 0 && c.rem >= 2 * q) return 0;
      const next = prices.find((p) => p > c.price);
      const x = next == null ? this.p.premiumMax : Math.min(this.p.premiumMax, next - c.price - 1);
      return Math.max(0, x);
    };
    // Effective cost: list + premium, tie → more free capacity.
    cands.sort((x, y) => x.price - y.price || y.rem - x.rem);
    const split = t === 0 ? Math.max(1, this.p.splitChunks) : 1;
    const pool = split > 1 ? cands.filter((c) => c.price <= cands[0].price + this.p.splitGap).slice(0, split) : [];
    const orders = [];
    let left = qty;
    if (pool.length > 1) {
      const chunk = Math.ceil(qty / pool.length);
      for (const c of pool) {
        const q = Math.min(left, chunk, c.rem);
        if (q < this.p.minOrder) continue;
        orders.push({ id: c.id, offer: c.price + premiumFor(c, q), q });
        left -= q;
      }
    }
    for (const c of cands) {
      if (left < this.p.minOrder) break;
      if (orders.some((o) => o.id === c.id)) continue;
      const q = Math.min(left, c.rem);
      if (q < this.p.minOrder) continue;
      orders.push({ id: c.id, offer: c.price + premiumFor(c, q), q });
      left -= q;
    }
    return orders;
  }
}
