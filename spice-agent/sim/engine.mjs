// Faithful, IO-free port of the Spice Rush game engine (PLAYING phase rules + scoring).
// Java sources mirrored: SimulationEngine.tick(), ContractService, ContractRefundCalculator, ScoringService,
// PricingService (validation). The auction lives in auction.mjs.

/** Java Math.round(double) semantics: floor(x + 0.5) (differs from JS Math.round only for negatives). */
export const jround = (x) => Math.floor(x + 0.5);

/** Java DoubleStream.sum() (JDK 18+): Kahan-compensated sum, final = sum - compensation. */
export function javaSum(values) {
  let sum = 0;
  let comp = 0;
  let simple = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const tmp = v - comp;
    const velvel = sum + tmp;
    comp = (velvel - sum) - tmp;
    sum = velvel;
    simple += v;
  }
  const r = sum - comp;
  return Number.isNaN(r) && !Number.isFinite(simple) ? simple : r;
}

export const DEFAULT_RULES = Object.freeze({
  startingBalance: 100000,
  playingTicks: 50,
  initialRating: 3.0,
  minRating: 0.5,
  maxRating: 5.0,
  demandPerCustomer: 1.5,
  fulfillmentTarget: 0.8,
  rewardScale: 0.02,
  penaltyScale: 0.05,
  ratingDeltaScale: 0.05,
  elasticityK: 3,
  cancelPenaltyPercent: 20,
  maxContractDurationFraction: 0.1,
  maxContractsPerTeam: 5000,
  maxLiveContractsPerTeam: 256,
  // Hard loss rules (not in the Java engine; competition policy): balance ≤ 0 ⇒ BANKRUPT (all requests rejected,
  // score 0), no store ⇒ DNQ (score 0). legacy=true restores pure server behaviour.
  legacy: false,
});

/** ContractRefundCalculator.calculate — integer math with the split floor rounding of the penalty. */
export function refundValue(c, currentTick, penaltyPercent) {
  if (c.startTick == null && currentTick >= c.endTick) return 0;
  const costPerTick = c.offeredPrice * c.quantityPerTick;
  const originalCost = costPerTick * c.durationTicks;
  let remainingTicks = c.durationTicks;
  if (c.startTick != null) remainingTicks = Math.max(0, c.durationTicks - (currentTick - c.startTick));
  const remainingCost = costPerTick * remainingTicks;
  const penalty = Math.trunc(remainingCost / 100) * penaltyPercent + Math.trunc(((remainingCost % 100) * penaltyPercent) / 100);
  return Math.max(0, Math.min(originalCost, remainingCost - penalty));
}

/** SimulationEngine.allocateStock — proportional whole units, leftovers to largest remainders, ties to lower index. */
export function allocateStock(stock, demand) {
  const n = demand.length;
  const allocated = new Array(n).fill(0);
  let totalDemand = 0;
  for (let i = 0; i < n; i++) totalDemand += demand[i];
  if (totalDemand === 0 || stock === 0) return allocated;
  const available = Math.min(stock, totalDemand);
  let leftover = available;
  const remainders = new Array(n);
  const idx = new Array(n);
  for (let i = 0; i < n; i++) {
    const numerator = available * demand[i];
    allocated[i] = Math.floor(numerator / totalDemand);
    leftover -= allocated[i];
    remainders[i] = numerator % totalDemand;
    idx[i] = i;
  }
  idx.sort((a, b) => remainders[b] - remainders[a] || a - b);
  for (let i = 0; i < leftover; i++) allocated[idx[i]]++;
  return allocated;
}

const err = (status, code, error) => ({ ok: false, status, code, error });
export const BANKRUPT_ERROR = Object.freeze(err(403, 'BANKRUPT', 'Team is bankrupt'));

export class Engine {
  /**
   * @param map   { zones, stores, suppliers } (see maps.mjs)
   * @param teamNames  participant team names (seat order = leaderboard tie order)
   * @param rules overrides of DEFAULT_RULES
   */
  constructor(map, teamNames, rules = {}) {
    this.rules = { ...DEFAULT_RULES, ...rules };
    const r = this.rules;
    this.phase = 'LOBBY';
    this.tick = 0;
    this.teams = teamNames.map((name, idx) => ({
      idx, name, balance: r.startingBalance, totalRevenue: 0, contractsTotal: 0, bankrupt: false, bankruptTick: null, bankruptPhase: null,
    }));
    this.teamByName = new Map(this.teams.map((t) => [t.name, t]));
    this.stores = map.stores.map((s, idx) => ({
      idx, id: s.id, name: s.name, shelfCapacity: s.shelfCapacity, rating: r.initialRating,
      owner: null, price: null, stock: 0, hasInventory: false, zoneIdx: [],
      last: { delivered: 0, sold: 0, willing: 0, demandPool: 0, revenue: 0 },
    }));
    this.storeById = new Map(this.stores.map((s) => [s.id, s]));
    this.zones = [...map.zones].sort((a, b) => a.id - b.id).map((z, idx) => ({
      idx, id: z.id, name: z.name, population: z.population, stores: z.storeIds.map((sid) => this.storeById.get(sid)),
    }));
    for (const z of this.zones) for (const s of z.stores) s.zoneIdx.push(z.idx);
    this.suppliers = map.suppliers.map((s) => ({
      id: s.id, name: s.name, price: s.price, capacity: s.capacity, used: 0,
      productCategory: s.productCategory ?? 'PRODUCE', qualityTier: s.qualityTier ?? 'STANDARD',
    }));
    this.supplierById = new Map(this.suppliers.map((s) => [s.id, s]));
    const prices = this.suppliers.map((s) => s.price);
    // Collectors.averagingDouble → compensated sum / count.
    this.avgSupplierPrice = prices.length ? javaSum(prices) / prices.length : 0;
    this.minSupplierPrice = prices.length ? Math.min(...prices) : 0;
    this.contracts = [];      // all contracts, id order
    this.live = [];           // QUEUED + ACTIVE, id order
    this.nextContractId = 1;
  }

  get maxContractDuration() {
    const T = this.rules.playingTicks;
    return Math.max(1, Math.min(T, Math.floor(T * this.rules.maxContractDurationFraction)));
  }

  ownedStores(teamIdx) { return this.stores.filter((s) => s.owner === teamIdx); }

  /** Hard loss rule: mark the team BANKRUPT (permanently) once its balance is ≤ 0. Returns the bankrupt flag. */
  checkBankrupt(team) {
    if (!team.bankrupt && !this.rules.legacy && team.balance <= 0) {
      team.bankrupt = true;
      team.bankruptTick = this.tick;
      team.bankruptPhase = this.phase;
    }
    return team.bankrupt;
  }

  // ------------------------------------------------------------------ player actions

  setPrice(teamIdx, storeId, price) {
    if (this.teams[teamIdx].bankrupt) return BANKRUPT_ERROR;
    if (this.phase !== 'AUCTION' && this.phase !== 'PLAYING') return err(409, 'WRONG_PHASE', 'Prices can only change during AUCTION or PLAYING');
    const s = this.storeById.get(storeId);
    if (!s) return err(400, 'BAD_REQUEST', `Store not found: ${storeId}`);
    if (s.owner !== teamIdx) return err(400, 'BAD_REQUEST', `Team does not own store ${storeId}`);
    if (!Number.isInteger(price)) return err(400, 'BAD_REQUEST', 'price must be an integer');
    if (price < 1) return err(400, 'BAD_REQUEST', 'Price must be at least 1');
    s.price = price;
    return { ok: true };
  }

  submitContract(teamIdx, { supplierId, storeId, quantityPerTick, offeredPrice, durationTicks }) {
    const team = this.teams[teamIdx];
    if (team.bankrupt) return BANKRUPT_ERROR;
    if (this.phase !== 'PLAYING') return err(409, 'WRONG_PHASE', 'Supplier contracts are only available during PLAYING');
    const sup = this.supplierById.get(supplierId);
    if (!sup) return err(400, 'BAD_REQUEST', `Supplier not found: ${supplierId}`);
    const store = this.storeById.get(storeId);
    if (!store) return err(400, 'BAD_REQUEST', `Store not found: ${storeId}`);
    if (store.owner !== teamIdx) return err(400, 'BAD_REQUEST', `Team does not own store ${storeId}`);
    if (![quantityPerTick, offeredPrice, durationTicks].every(Number.isInteger)) return err(400, 'BAD_REQUEST', 'Malformed request');
    if (offeredPrice <= 0 || quantityPerTick <= 0 || durationTicks <= 0) return err(400, 'BAD_REQUEST', 'Price, quantity and duration must be positive');
    if (offeredPrice < sup.price) return err(400, 'BAD_REQUEST', `offeredPrice must be at least the supplier's listed price of ${sup.price}`);
    if (quantityPerTick > sup.capacity) return err(400, 'BAD_REQUEST', `Quantity per tick must not exceed supplier capacity of ${sup.capacity}`);
    const maxDur = this.maxContractDuration;
    if (durationTicks > maxDur) return err(400, 'BAD_REQUEST', `Contract duration must not exceed the limit of ${maxDur} ticks`);
    const totalCost = offeredPrice * quantityPerTick * durationTicks;
    if (!Number.isSafeInteger(totalCost)) return err(400, 'BAD_REQUEST', 'Contract cost exceeds the supported range');
    if (team.contractsTotal >= this.rules.maxContractsPerTeam) return err(429, 'CONTRACT_LIMIT', 'The team contract budget is exhausted');
    let liveCount = 0;
    for (const c of this.live) if (c.team === teamIdx) liveCount++;
    if (liveCount >= this.rules.maxLiveContractsPerTeam) return err(429, 'CONTRACT_LIMIT', 'The team contract budget is exhausted');
    if (team.balance < totalCost) return err(400, 'BAD_REQUEST', `Insufficient balance: need ${totalCost}`);
    team.balance -= totalCost;
    team.contractsTotal++;
    const c = {
      id: this.nextContractId++, team: teamIdx, supplierId, storeId, quantityPerTick, offeredPrice, durationTicks,
      endTick: this.tick + durationTicks, submittedTick: this.tick, startTick: null, status: 'QUEUED', cancelledTick: null,
    };
    this.contracts.push(c);
    this.live.push(c);
    this.checkBankrupt(team);
    return { ok: true, contract: c };
  }

  cancelContract(teamIdx, contractId) {
    if (this.teams[teamIdx].bankrupt) return BANKRUPT_ERROR;
    if (this.phase !== 'PLAYING') return err(409, 'WRONG_PHASE', 'Supplier contracts are only available during PLAYING');
    const c = this.contracts[contractId - 1];
    if (!c || c.id !== contractId) return err(400, 'BAD_REQUEST', `Contract not found: ${contractId}`);
    if (c.team !== teamIdx) return err(400, 'BAD_REQUEST', 'Contract does not belong to this team');
    if (c.status === 'CANCELLED' || c.status === 'EXPIRED') return err(409, 'CONFLICT', `Contract already ${c.status}`);
    c.status = 'CANCELLED';
    c.cancelledTick = this.tick;
    this.live.splice(this.live.indexOf(c), 1);
    const refund = refundValue(c, this.tick, this.rules.cancelPenaltyPercent);
    this.teams[teamIdx].balance += refund;
    if (c.startTick != null) this.supplierById.get(c.supplierId).used -= c.quantityPerTick;
    return { ok: true, refund };
  }

  // ------------------------------------------------------------------ tick

  startPlaying() {
    this.phase = 'PLAYING';
    this.tick = 0;
  }

  /** One server tick. Returns per-tick totals. */
  step() {
    if (this.phase !== 'PLAYING') throw new Error(`step() in phase ${this.phase}`);
    const tick = ++this.tick;
    for (const s of this.stores) {
      s.last.delivered = 0; s.last.sold = 0; s.last.willing = 0; s.last.demandPool = 0; s.last.revenue = 0;
    }

    // 1) Deliveries from contracts ACTIVE at tick start, capped by free shelf space (overflow lost).
    const activeAtStart = this.live.filter((c) => c.status === 'ACTIVE');
    for (const c of activeAtStart) {
      const s = this.storeById.get(c.storeId);
      const toDeliver = Math.min(c.quantityPerTick, s.shelfCapacity - s.stock);
      if (toDeliver <= 0) continue;
      s.stock += toDeliver;
      s.hasInventory = true;
      s.last.delivered += toDeliver;
    }

    // 2) Supplier queue: expire stale QUEUED, then activate per supplier by offeredPrice DESC (stable), must fully fit.
    const queued = this.live.filter((c) => c.status === 'QUEUED');
    const bySupplier = new Map();
    for (const c of queued) {
      if (tick >= c.endTick) { c.status = 'EXPIRED'; continue; }
      let list = bySupplier.get(c.supplierId);
      if (!list) bySupplier.set(c.supplierId, (list = []));
      list.push(c);
    }
    for (const [supplierId, list] of bySupplier) {
      const sup = this.supplierById.get(supplierId);
      list.sort((a, b) => b.offeredPrice - a.offeredPrice); // Array.prototype.sort is stable (like Java's)
      for (const c of list) {
        if (sup.capacity - sup.used >= c.quantityPerTick) {
          c.status = 'ACTIVE';
          c.startTick = tick;
          sup.used += c.quantityPerTick;
        }
      }
    }

    // 3) Expire contracts that were ACTIVE at tick start and reached endTick; release capacity.
    for (const c of activeAtStart) {
      if (c.status === 'ACTIVE' && tick >= c.endTick) {
        c.status = 'EXPIRED';
        this.supplierById.get(c.supplierId).used -= c.quantityPerTick;
      }
    }
    this.live = this.live.filter((c) => c.status === 'QUEUED' || c.status === 'ACTIVE');

    // 4) Shopping + 5) ratings.
    const sold = this.simulateShopping();
    for (const t of this.teams) this.checkBankrupt(t);

    if (tick >= this.rules.playingTicks) this.phase = 'FINISHED';
    return sold;
  }

  simulateShopping() {
    const r = this.rules;
    const wholesale = this.avgSupplierPrice;
    const k = r.elasticityK;
    // Demand pools per (store, zone) — zones iterated by id; per store the list is therefore already zone-id sorted.
    const order = [];
    const entries = new Map(); // store -> [{zone, pool}]
    for (const zone of this.zones) {
      const owned = zone.stores.filter((s) => s.owner != null);
      if (!owned.length) continue;
      const totalRating = javaSum(owned.map((s) => s.rating));
      for (const s of owned) {
        const customers = totalRating > 0
          ? jround((zone.population * s.rating) / totalRating)
          : Math.trunc(zone.population / owned.length);
        const pool = jround(customers * r.demandPerCustomer);
        let list = entries.get(s);
        if (!list) { entries.set(s, (list = [])); order.push(s); }
        list.push({ zone, pool });
      }
    }

    const sales = []; // {zone, store, qty, price} in Java's Sale order
    const book = new Map(); // store -> [demanded, sold]
    let totalSold = 0;
    for (const s of order) {
      const tx = entries.get(s);
      const itemPrice = s.price ?? 0;
      const fraction = wholesale <= 0 || k <= 0 ? 1.0 : Math.max(0.0, 1.0 - itemPrice / (k * wholesale));
      const demand = new Array(tx.length);
      let demanded = 0;
      for (let i = 0; i < tx.length; i++) {
        const willing = jround(tx[i].pool * fraction);
        demand[i] = Math.min(willing, tx[i].pool);
        demanded += Math.min(willing, tx[i].pool);
        s.last.demandPool += tx[i].pool;
      }
      let storeSold = 0;
      let revenue = 0;
      if (s.hasInventory) {
        const allocated = allocateStock(s.stock, demand);
        for (let i = 0; i < tx.length; i++) {
          const take = allocated[i];
          if (take === 0) continue;
          sales.push({ zone: tx[i].zone, store: s, qty: take, price: itemPrice });
          storeSold += take;
          if (itemPrice > 0) revenue += itemPrice * take;
        }
        s.stock -= storeSold;
      }
      s.last.willing = demanded;
      s.last.sold = storeSold;
      s.last.revenue = revenue;
      totalSold += storeSold;
      book.set(s, [demanded, storeSold]);
      if (revenue > 0) {
        const team = this.teams[s.owner];
        team.balance += revenue;
        team.totalRevenue += revenue;
      }
    }

    // Ratings: price delta only where >= 2 distinct stores sold in the zone.
    const priceDeltas = new Map();
    const byZone = new Map();
    for (const sale of sales) {
      let list = byZone.get(sale.zone);
      if (!list) byZone.set(sale.zone, (list = []));
      list.push(sale);
    }
    for (const zoneSales of byZone.values()) {
      const distinct = new Set(zoneSales.map((x) => x.store));
      if (distinct.size < 2) continue;
      let units = 0;
      for (const x of zoneSales) units += x.qty;
      const avg = javaSum(zoneSales.map((x) => x.price * x.qty)) / units;
      if (avg === 0) continue;
      for (const sale of zoneSales) {
        const diff = (avg - sale.price) / avg;
        const weight = sale.qty / book.get(sale.store)[1];
        priceDeltas.set(sale.store, (priceDeltas.get(sale.store) ?? 0) + weight * diff * r.ratingDeltaScale);
      }
    }
    for (const [s, [demanded, soldUnits]] of book) {
      let f = 0;
      if (demanded > 0) {
        const fulfilled = soldUnits / demanded;
        f = fulfilled >= r.fulfillmentTarget
          ? (fulfilled - r.fulfillmentTarget) * r.rewardScale
          : -(r.fulfillmentTarget - fulfilled) * r.penaltyScale;
      }
      const delta = f + (priceDeltas.get(s) ?? 0.0);
      s.rating = Math.min(r.maxRating, Math.max(r.minRating, s.rating + delta));
    }
    return totalSold;
  }

  // ------------------------------------------------------------------ scoring

  score(teamIdx) {
    const team = this.teams[teamIdx];
    let inventoryValue = 0;
    for (const s of this.stores) if (s.owner === teamIdx && s.hasInventory) inventoryValue += this.minSupplierPrice * s.stock;
    let refund = 0;
    for (const c of this.live) if (c.team === teamIdx) refund += refundValue(c, this.tick, this.rules.cancelPenaltyPercent);
    return team.balance + inventoryValue + refund;
  }

  /** ScoringService.computeLeaderboard: score desc, stable on team order. */
  leaderboard() {
    return this.teams
      .map((t) => ({ teamName: t.name, score: this.score(t.idx), balance: t.balance, totalRevenue: t.totalRevenue }))
      .sort((a, b) => b.score - a.score);
  }
}
