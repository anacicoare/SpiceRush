// Prototype: bankroll guard on top of economist-v3 (or any base via mixin).
import V3 from '/Users/razvanpopa/Projects/SpiceRush/spice-agent/src/strategies/economist-v3.mjs';
export const guardMixin = (Base) => class extends Base {
  constructor(p = {}) { super({ floorFrac: 0.03, floorMin: 1500, liqCycles: 1, liqTicks: 4, ...p }); }
  floor(view) { return Math.max(this.p.floorMin, this.p.floorFrac * (view.auctionSettings?.startingBalance ?? 100000)); }
  // Effective unit price for q units/tick: fill from cheapest suppliers by capacity.
  effPrice(view, q) {
    const sup = [...view.suppliers].sort((a, b) => a.price - b.price);
    let left = q, cost = 0;
    for (const s of sup) { const take = Math.min(left, (s.capacity ?? s.capacityPerTick ?? q) * 0.5); cost += take * s.price; left -= take; if (left <= 0) break; }
    if (left > 0) cost += left * (sup.at(-1)?.price ?? view.avgSupplierPrice);
    return cost / Math.max(1, q);
  }
  bidCap(view, round, ctx) {
    const res = super.bidCap(view, round, ctx);
    const { q } = this.storeValue(view, round, ctx);
    const T = this.gameTicks(view);
    const d = Math.min(this.planDuration(view), this.p.liqTicks);
    const storesAfter = ctx.myOwned + 1;
    // Liquidity needed after winning: one supply cycle for every store we will own, at the effective price.
    let liq = storesAfter * q * d * this.effPrice(view, q * storesAfter) * this.p.liqCycles;
    if (ctx.panic) liq *= 0.35; // DNQ is worse than thin supply, but never below the floor
    const cap = Math.floor(Math.max(0, Math.min(res.cap, view.me.balance - this.floor(view) - liq)));
    return { ...res, cap: ctx.panic ? Math.max(cap, Math.floor(Math.min(res.cap, view.me.balance - this.floor(view)) * 0.5)) : cap };
  }
  onTick(view) {
    const acts = super.onTick(view) ?? [];
    let cash = view.me.balance - this.floor(view);
    const out = [];
    for (const a of acts) {
      if (a.type !== 'contract') { out.push(a); continue; }
      const unit = a.offeredPrice * a.durationTicks;
      const q = Math.min(a.quantityPerTick, Math.floor(Math.max(0, cash) / unit));
      if (q < 1) continue;
      cash -= q * unit;
      out.push({ ...a, quantityPerTick: q });
    }
    return out;
  }
};
export default guardMixin(V3);
