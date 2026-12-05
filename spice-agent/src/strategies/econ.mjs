// Shared, pure economics helpers for strategies (mirror the server formulas).

/** Java Math.round semantics: floor(x + 0.5). */
export const jround = (x) => Math.floor(x + 0.5);

/** Customers a store gets in a zone: round(pop * r / Σ r over owned stores). */
export function customersInZone(view, zone, storeId, ratingOverride) {
  let total = 0;
  let mine = 0;
  for (const sid of zone.storeIds) {
    const s = view.stores.find((x) => x.id === sid);
    if (!s || !s.owner) continue;
    const r = sid === storeId && ratingOverride != null ? ratingOverride : s.rating;
    total += r;
    if (sid === storeId) mine = r;
  }
  if (total <= 0 || mine <= 0) return 0;
  return jround((zone.population * mine) / total);
}

/** Max demand pools per zone for a store (before price). */
export function demandPools(view, store) {
  const pools = [];
  for (const zid of store.zoneIds) {
    const zone = view.zones.find((z) => z.id === zid);
    if (!zone) continue;
    const c = customersInZone(view, zone, store.id);
    pools.push(jround(c * view.config.demandPerCustomer));
  }
  return pools;
}

/** Willing demand at `price` given per-zone pools. */
export function willingDemand(pools, price, reservation) {
  const frac = reservation > 0 ? Math.max(0, 1 - price / reservation) : 1;
  let w = 0;
  for (const p of pools) w += jround(p * frac);
  return w;
}

/** Highest integer price whose willing demand is >= units (clears stock without stockout). */
export function clearingPrice(pools, units, reservation) {
  let lo = 1;
  let hi = Math.ceil(reservation);
  if (willingDemand(pools, lo, reservation) < units) return lo;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (willingDemand(pools, mid, reservation) >= units) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Integer price maximizing (p - unitCost) * willing(p). */
export function profitMaxPrice(pools, unitCost, reservation) {
  let best = Math.ceil(unitCost);
  let bestV = -Infinity;
  for (let p = Math.max(1, Math.floor(unitCost)); p <= Math.ceil(reservation); p++) {
    const v = (p - unitCost) * willingDemand(pools, p, reservation);
    if (v > bestV) { bestV = v; best = p; }
  }
  return best;
}

/** Units the contract delivers at tick u (ACTIVE or assumed-activating QUEUED). */
export function deliversAt(c, u, { activationTick, cancelBeforeEnd }) {
  const start = c.startTick ?? activationTick;
  const last = cancelBeforeEnd ? c.endTick - 1 : c.endTick;
  return start < u && u <= last ? c.quantityPerTick : 0;
}
