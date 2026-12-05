// World model for the live bot. Ingests REST snapshots and SSE events, produces the strategy `view`.

export const DEFAULT_CONFIG = Object.freeze({
  playingTicks: null,
  maxContractDuration: null,
  tickIntervalMs: null,
  demandPerCustomer: 1.5,
  elasticityK: 3,
  cancelPenalty: 0.2,
  fulfillmentTarget: 0.8,
  rewardScale: 0.02,
  penaltyScale: 0.05,
  ratingDeltaScale: 0.05,
  minRating: 0.5,
  maxRating: 5.0,
  maxContractDurationFraction: 0.1,
});

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class World {
  constructor({ config = {}, seed = 1 } = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.rng = mulberry32(seed);
    this.phase = 'LOBBY';
    this.tick = 0;
    this.me = { name: null, balance: 0 };
    this.auctionSettings = null;
    this.teams = [];
    this.suppliers = [];
    this.stores = new Map();      // id -> {id,name,shelfCapacity,rating,owner,zoneIds:Set}
    this.storeByName = new Map();
    this.zones = new Map();       // id -> {id,name,population,storeIds:Set}
    this.zoneByName = new Map();
    this.myStoreState = new Map(); // id -> {stock, rating, lastSold, lastDelivered, stockedOut}
    this.prices = new Map();       // storeId -> last price we set
    this.contracts = [];
    this.cancelledByMe = new Set();
    this.openRounds = new Map();   // roundId -> event
    this.closedRounds = new Map();
    this.myLeads = new Set();
    this.canBidAt = 0;
    this.inFlight = false;
    this.rttMs = 50;
    this.serverOffsetMs = null;    // serverTime - localTime (estimated)
    this.leaderboard = [];
    this.lastRevenue = 0;
    this.prevTotalRevenue = null;
    this.lastTickAt = null;
    // QA counters (observability only; strategies never read these).
    this.qa = {
      incoming: 0, overflow: 0, overflowTicks: 0, soldOutTicks: 0, ratingDrops: 0, noPriceTicks: 0,
      queuedExpired: 0, queuedExpiredValue: 0, contractStatus: new Map(), contractInfo: new Map(),
    };
  }

  // ---------- REST snapshots ----------
  applyGameState(gs) {
    if (gs.phase) this.phase = gs.phase;
    if (typeof gs.tick === 'number') this.tick = gs.tick;
    if (gs.auctionSettings) this.auctionSettings = gs.auctionSettings;
    for (const z of gs.zones ?? []) {
      const zone = this.zones.get(z.id) ?? { id: z.id, name: z.name, population: z.population, storeIds: new Set() };
      zone.population = z.population;
      zone.name = z.name;
      this.zones.set(z.id, zone);
      this.zoneByName.set(z.name, zone);
    }
    for (const s of gs.stores ?? []) {
      const st = this.ensureStore(s.id, s.name);
      st.rating = s.rating;
      st.owner = s.owner;
      const myPrice = s.pricing?.find?.((p) => p.productCategory === 'PRODUCE')?.price;
      if (s.owner === this.me.name && myPrice != null && !this.prices.has(s.id)) this.prices.set(s.id, myPrice);
    }
    // Server ≥ 2026-12-04: zones[].storeIds gives the full zone↔store map before the auction
    // (older servers only reveal it through auction zoneNames and zone-stats).
    for (const z of gs.zones ?? []) {
      if (!Array.isArray(z.storeIds)) continue;
      const zone = this.zones.get(z.id);
      for (const sid of z.storeIds) {
        zone.storeIds.add(sid);
        this.ensureStore(sid).zoneIds.add(z.id);
      }
    }
  }

  ensureStore(id, name) {
    let st = this.stores.get(id);
    if (!st) {
      st = { id, name, shelfCapacity: null, rating: 3, owner: null, zoneIds: new Set() };
      this.stores.set(id, st);
    }
    if (name) { st.name = name; this.storeByName.set(name, st); }
    return st;
  }

  applyStoreDetail(d) {
    const st = this.ensureStore(d.id, d.name);
    st.shelfCapacity = d.shelfCapacity;
    st.rating = d.rating;
    st.owner = d.owner;
  }

  applySuppliers(list) {
    this.suppliers = list
      .filter((s) => s.productCategory === 'PRODUCE' && s.qualityTier === 'STANDARD')
      .map((s) => ({ id: s.id, name: s.name, price: s.pricePerUnit, capacity: s.capacityPerTick, used: s.usedCapacity }));
  }

  // ---------- SSE ----------
  onTick(ev, localNow) {
    if (ev.phase) this.phase = ev.phase;
    if (ev.tick > this.tick && this.lastTickAt != null && ev.tick === this.tick + 1) {
      const dt = localNow - this.lastTickAt;
      this.config.tickIntervalMs = this.config.tickIntervalMs ? Math.round(this.config.tickIntervalMs * 0.7 + dt * 0.3) : dt;
    }
    if (ev.tick !== this.tick || this.lastTickAt == null) this.lastTickAt = localNow;
    this.tick = ev.tick;
    this.leaderboard = ev.leaderboard ?? [];
    this.teams = this.leaderboard.map((e) => e.teamName);
    const mine = this.leaderboard.find((e) => e.teamName === this.me.name);
    if (mine) {
      this.me.balance = mine.balance;
      if (this.prevTotalRevenue != null) this.lastRevenue = mine.totalRevenue - this.prevTotalRevenue;
      this.prevTotalRevenue = mine.totalRevenue;
    }
  }

  onZoneStats(ev) {
    for (const z of ev.zones ?? []) {
      const zone = this.zones.get(z.zoneId) ?? { id: z.zoneId, name: z.zoneName, population: z.population, storeIds: new Set() };
      zone.population = z.population;
      this.zones.set(z.zoneId, zone);
      this.zoneByName.set(z.zoneName, zone);
      for (const s of z.stores ?? []) {
        const st = this.ensureStore(s.storeId, s.storeName);
        st.rating = s.rating;
        st.owner = s.ownerTeam ?? null;
        st.zoneIds.add(z.zoneId);
        zone.storeIds.add(s.storeId);
      }
    }
  }

  onMarket(ev) {
    for (const s of ev.stores ?? []) {
      const st = this.ensureStore(s.storeId, s.storeName);
      st.shelfCapacity = s.shelfCapacity;
      st.rating = s.rating;
      st.owner = this.me.name;
      const stock = (s.inventory ?? []).reduce((a, i) => a + i.quantity, 0);
      const prev = this.myStoreState.get(s.storeId);
      const t = this.tick;
      // A reconnect snapshot re-sends the market for a tick we already processed: only refresh stock/rating.
      if (prev && prev.tick === t) {
        prev.stock = stock; prev.rating = s.rating; prev.stockedOut = stock === 0;
        continue;
      }
      // Estimate deliveries for the tick just completed. `market` arrives before `contracts` in a tick
      // broadcast, so this.contracts is still the snapshot taken after the previous tick.
      const prevStock = prev?.stock ?? 0;
      let incoming = 0;
      for (const c of this.contracts) {
        if (c.storeId !== s.storeId || c.status !== 'ACTIVE' || this.cancelledByMe.has(c.id)) continue;
        if (c.startTick != null && c.startTick < t && t <= c.endTick) incoming += c.quantityPerTick;
      }
      const delivered = Math.max(0, Math.min(incoming, s.shelfCapacity - prevStock));
      const sold = Math.max(0, prevStock + delivered - stock);
      if (prev && prev.tick === t - 1 && this.phase !== 'AUCTION') {
        this.qa.incoming += incoming;
        if (incoming > delivered) { this.qa.overflow += incoming - delivered; this.qa.overflowTicks++; }
        const price = this.prices.get(s.storeId);
        if (stock === 0 && sold > 0 && price != null && price < this.config.elasticityK * this.avgSupplierPrice()) this.qa.soldOutTicks++;
        if (prev.rating != null && s.rating < prev.rating - 1e-9) this.qa.ratingDrops++;
      }
      this.myStoreState.set(s.storeId, {
        stock, rating: s.rating, lastSold: prev ? sold : 0, lastDelivered: prev ? delivered : 0,
        stockedOut: stock === 0, tick: t,
      });
    }
  }

  onContracts(ev) {
    // Live list holds QUEUED/ACTIVE only; terminal ids arrive in `expired` / `cancelled`.
    for (const c of ev.contracts ?? []) {
      this.qa.contractStatus.set(c.contractId, c.status);
      this.qa.contractInfo.set(c.contractId, c);
    }
    for (const id of ev.expired ?? []) {
      const c = this.qa.contractInfo.get(id);
      if (this.qa.contractStatus.get(id) === 'QUEUED' && c) {
        // Never activated → expired without refund (prepaid cost lost).
        this.qa.queuedExpired++;
        this.qa.queuedExpiredValue += c.offeredPrice * c.quantityPerTick * c.durationTicks;
      }
      this.qa.contractStatus.set(id, 'EXPIRED');
    }
    for (const id of ev.cancelled ?? []) this.qa.contractStatus.set(id, 'CANCELLED');
    this.contracts = (ev.contracts ?? []).map((c) => ({
      id: c.contractId, supplierId: c.supplierId, storeId: c.storeId, quantityPerTick: c.quantityPerTick,
      offeredPrice: c.offeredPrice, durationTicks: c.durationTicks, startTick: c.startTick, endTick: c.endTick,
      status: c.status,
    })).filter((c) => !this.cancelledByMe.has(c.id));
  }

  onAuction(ev, localNow) {
    const st = this.ensureStore(this.storeByName.get(ev.storeName)?.id ?? -ev.roundId, ev.storeName);
    if (ev.shelfCapacity) st.shelfCapacity = ev.shelfCapacity;
    const zoneIds = [];
    for (const zn of ev.zoneNames ?? []) {
      const z = this.zoneByName.get(zn);
      if (z) { z.storeIds.add(st.id); st.zoneIds.add(z.id); zoneIds.push(z.id); }
    }
    const round = {
      roundId: ev.roundId, storeId: st.id, storeName: ev.storeName, shelfCapacity: ev.shelfCapacity,
      highBid: ev.currentHighBid ?? 0, leader: ev.currentLeader ?? null, endsAt: ev.endsAtEpochMs,
      zoneNames: ev.zoneNames ?? [], zoneIds, status: ev.status, winOutcome: ev.winOutcome ?? null,
    };
    if (ev.status === 'OPEN') {
      const prev = this.openRounds.get(ev.roundId);
      // Never let a stale broadcast lower a high bid we already learned from a bid response.
      if (prev && prev.highBid > round.highBid) { round.highBid = prev.highBid; round.leader = prev.leader; }
      if (!prev && this.auctionSettings && ev.endsAtEpochMs) {
        const openedAtServer = ev.endsAtEpochMs - this.auctionSettings.roundDurationSeconds * 1000;
        const est = openedAtServer - localNow; // = offset - delay  (lower bound of offset)
        this.serverOffsetMs = this.serverOffsetMs == null ? est : Math.max(this.serverOffsetMs, est);
      }
      this.openRounds.set(ev.roundId, round);
      if (round.leader === this.me.name) this.myLeads.add(ev.roundId); else this.myLeads.delete(ev.roundId);
    } else {
      this.openRounds.delete(ev.roundId);
      this.myLeads.delete(ev.roundId);
      this.closedRounds.set(ev.roundId, round);
    }
    return round;
  }

  /** Update a round from our own bid outcome (faster than waiting for the 250 ms broadcast). */
  noteBidResult(roundId, amount, ok, err) {
    const r = this.openRounds.get(roundId);
    if (!r) return;
    if (ok) { r.highBid = amount; r.leader = this.me.name; this.myLeads.add(roundId); return; }
    const m = /current high bid of (\d+)/.exec(err?.body?.error ?? '');
    if (m && Number(m[1]) > r.highBid) { r.highBid = Number(m[1]); if (r.leader === this.me.name) r.leader = '?'; }
    if (err?.code === 'ALREADY_LEADING') { r.leader = this.me.name; this.myLeads.add(roundId); }
  }

  serverNow(localNow) { return localNow + (this.serverOffsetMs ?? 0); }

  avgSupplierPrice() {
    return this.suppliers.length ? this.suppliers.reduce((a, s) => a + s.price, 0) / this.suppliers.length : 0;
  }

  // ---------- View ----------
  view(localNow = Date.now()) {
    const now = this.serverNow(localNow);
    const suppliers = this.suppliers.map((s) => ({ ...s }));
    const prices = suppliers.map((s) => s.price);
    const minSupplierPrice = prices.length ? Math.min(...prices) : 0;
    const avgSupplierPrice = prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : 0;
    const stores = [...this.stores.values()].filter((s) => s.id > 0).map((s) => ({
      id: s.id, name: s.name, shelfCapacity: s.shelfCapacity, rating: s.rating, owner: s.owner, zoneIds: [...s.zoneIds],
    }));
    const myStores = stores.filter((s) => s.owner && s.owner === this.me.name).map((s) => {
      const m = this.myStoreState.get(s.id) ?? { stock: 0, lastSold: 0, lastDelivered: 0, stockedOut: false };
      return { ...s, rating: m.rating ?? s.rating, stock: m.stock, price: this.prices.get(s.id) ?? null,
        lastSold: m.lastSold, lastDelivered: m.lastDelivered, stockedOut: m.stockedOut };
    });
    return {
      now,
      phase: this.phase,
      tick: this.tick,
      me: { ...this.me },
      rng: this.rng,
      config: { ...this.config },
      auctionSettings: this.auctionSettings ? { ...this.auctionSettings } : null,
      teams: [...this.teams],
      suppliers,
      minSupplierPrice,
      avgSupplierPrice,
      reservationPrice: this.config.elasticityK * avgSupplierPrice,
      zones: [...this.zones.values()].map((z) => ({ id: z.id, name: z.name, population: z.population, storeIds: [...z.storeIds] })),
      stores,
      myStores,
      contracts: this.contracts.map((c) => ({ ...c })),
      auction: {
        open: [...this.openRounds.values()].map((r) => ({ ...r, msLeft: r.endsAt - now })),
        closed: [...this.closedRounds.values()].map((r) => ({ ...r })),
        totalRounds: stores.length,
        myLeads: [...this.myLeads],
        canBidAt: this.serverNow(this.canBidAt),
        inFlight: this.inFlight,
        rttMs: this.rttMs,
      },
      leaderboard: this.leaderboard.map((e) => ({ ...e })),
      lastRevenue: this.lastRevenue,
    };
  }
}
