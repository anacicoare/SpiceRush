// Simulated server API surface: builds the same DTO payloads the Java server sends (REST + SSE) and handles
// player requests against the Engine / AuctionHouse. Lets the sim feed the real World (src/world.mjs).

const PRODUCT = { productCategory: 'PRODUCE', qualityTier: 'STANDARD' };

export class SimServer {
  constructor(engine, auctionSettings) {
    this.engine = engine;
    this.auctionSettings = auctionSettings;
    this.auction = null; // AuctionHouse while in AUCTION
  }

  // ---------------- REST payloads ----------------
  me(teamIdx) {
    const t = this.engine.teams[teamIdx];
    return { teamName: t.name, balance: t.balance };
  }

  gameState(teamIdx) {
    const e = this.engine;
    return {
      phase: e.phase,
      tick: e.tick,
      auctionSettings: { ...this.auctionSettings },
      // Mirrors GameController (2026-12-04): zones carry storeIds.
      zones: e.zones.map((z) => ({ id: z.id, name: z.name, population: z.population, storeIds: z.stores.map((s) => s.id) })),
      stores: e.stores.map((s) => ({
        id: s.id, name: s.name, rating: s.rating,
        owner: s.owner != null ? e.teams[s.owner].name : null,
        pricing: s.owner === teamIdx ? (s.price != null ? [{ ...PRODUCT, price: s.price }] : []) : null,
      })),
    };
  }

  storeDetail(storeId) {
    const e = this.engine;
    const s = e.storeById.get(storeId);
    return { id: s.id, name: s.name, shelfCapacity: s.shelfCapacity, rating: s.rating, owner: s.owner != null ? e.teams[s.owner].name : null };
  }

  suppliers() {
    return this.engine.suppliers.map((s) => ({
      id: s.id, name: s.name, productCategory: s.productCategory, qualityTier: s.qualityTier,
      pricePerUnit: s.price, capacityPerTick: s.capacity, usedCapacity: s.used,
    }));
  }

  // ---------------- SSE payloads (PLAYING, after each tick) ----------------
  tickEvent(leaderboard) {
    return { tick: this.engine.tick, phase: this.engine.phase, leaderboard: leaderboard.map((e) => ({ ...e })) };
  }

  zoneStats() {
    const e = this.engine;
    return {
      zones: e.zones.map((z) => ({
        zoneId: z.id, zoneName: z.name, population: z.population,
        stores: z.stores.map((s) => ({ storeId: s.id, storeName: s.name, rating: s.rating, ownerTeam: s.owner != null ? e.teams[s.owner].name : null })),
      })),
    };
  }

  market(teamIdx) {
    return {
      stores: this.engine.stores.filter((s) => s.owner === teamIdx).map((s) => ({
        storeId: s.id, storeName: s.name, rating: s.rating, shelfCapacity: s.shelfCapacity, usedShelfSpace: s.stock,
        inventory: s.hasInventory ? [{ ...PRODUCT, quantity: s.stock }] : [],
      })),
    };
  }

  contracts(teamIdx) {
    const e = this.engine;
    return {
      contracts: e.live.filter((c) => c.team === teamIdx).map((c) => ({
        contractId: c.id, supplierId: c.supplierId, supplierName: e.supplierById.get(c.supplierId).name, storeId: c.storeId,
        quantityPerTick: c.quantityPerTick, offeredPrice: c.offeredPrice, durationTicks: c.durationTicks,
        startTick: c.startTick, endTick: c.endTick, status: c.status,
      })),
    };
  }

  // ---------------- requests ----------------
  /** Returns { ok:true, data } or { ok:false, status, code, error, retryAfterMs }. `now` = server ms. */
  handle(teamIdx, kind, payload, now) {
    const e = this.engine;
    switch (kind) {
      case 'state': return { ok: true, data: { gs: this.gameState(teamIdx), me: this.me(teamIdx) } };
      case 'price': return e.setPrice(teamIdx, payload.storeId, payload.price);
      case 'contract': return e.submitContract(teamIdx, payload);
      case 'cancel': return e.cancelContract(teamIdx, payload.contractId);
      case 'bid':
        if (e.phase !== 'AUCTION' || !this.auction) return { ok: false, status: 409, code: 'WRONG_PHASE', error: 'Bidding is only available during AUCTION' };
        return this.auction.placeBid(teamIdx, payload.roundId, payload.amount, now);
      default: return { ok: false, status: 404, code: 'NOT_FOUND', error: kind };
    }
  }
}
