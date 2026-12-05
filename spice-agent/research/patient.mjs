// Prototype: structural-surplus patience (idea 2) on top of economist-v3.
import V3 from '/Users/razvanpopa/Projects/SpiceRush/spice-agent/src/strategies/economist-v3.mjs';
export default class Patient extends V3 {
  constructor(p = {}) { super({ waitSlack: 4, cheapFrac: 0.04, pickQ: 0.5, ...p }); }
  surplus(view, ctx) {
    const teamCap = view.auctionSettings?.maxStoresPerTeam ?? 2;
    const owned = new Map();
    for (const s of view.stores) if (s.owner) owned.set(s.owner, (owned.get(s.owner) ?? 0) + 1);
    const teams = new Set([...view.teams, ...this.seen.keys()]);
    teams.delete(view.me.name);
    const nOthers = Math.max(teams.size, this.p.assumeTeams - 1);
    let slots = 0;
    for (const t of teams) slots += Math.max(0, teamCap - (owned.get(t) ?? 0));
    slots += Math.max(0, nOthers - teams.size) * teamCap; // unseen teams: assume full slots
    return ctx.roundsLeft - slots - (ctx.cap - ctx.myOwned);
  }
  bidCap(view, round, ctx) {
    const res = super.bidCap(view, round, ctx);
    if (ctx.panic) return res;
    const s = this.surplus(view, ctx);
    if (s >= this.p.waitSlack) {
      // surplus market: only cheap shots, and only on above-median stores while surplus is large
      const { V } = res;
      this.valMap ??= new Map();
      if (!this.valMap.has(round.roundId)) { this.valMap.set(round.roundId, V); this.sorted = [...this.valMap.values()].sort((a, b) => a - b); }
      const sorted = this.sorted;
      const q = sorted[Math.floor(this.p.pickQ * (sorted.length - 1))];
      const choosy = s > (ctx.cap - ctx.myOwned) + this.p.waitSlack + 2;
      if (choosy && V < q) return { cap: 0, V };
      return { cap: Math.min(res.cap, Math.max(view.auctionSettings?.minBid ?? 1, Math.floor(this.p.cheapFrac * V))), V };
    }
    return res;
  }
}
