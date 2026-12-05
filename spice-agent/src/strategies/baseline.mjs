// Port of the organizers' naive reference bot (playbot/internal/strategy/naive.go), used as a sparring
// partner. Only change: contract duration is clamped to the server cap so it also works in short games.

export default class Baseline {
  static id = 'baseline';

  constructor(params = {}) {
    this.bidMultiplier = params.bidMultiplier ?? 0.3;
    this.priceMargin = params.priceMargin ?? 1.2;
    this.contractQty = params.contractQty ?? 10;
    this.contractDur = params.contractDur ?? 20;
    this.maxContracts = params.maxContracts ?? 3;
    this.bidRounds = new Set();
    this.pendingBids = 0;
    this.priced = new Set();
  }

  onAuction(view) {
    const won = view.stores.filter((s) => s.owner === view.me.name).length;
    const out = [];
    for (const r of view.auction.open) {
      if (r.leader === view.me.name) continue;
      if (won + this.pendingBids > 0) continue;
      if (this.bidRounds.has(r.roundId)) continue;
      let amount = Math.floor(view.me.balance * this.bidMultiplier);
      if (amount <= r.highBid) amount = r.highBid + 1;
      if (amount > view.me.balance) continue;
      this.bidRounds.add(r.roundId);
      this.pendingBids++;
      out.push({ type: 'bid', roundId: r.roundId, amount });
    }
    return out;
  }

  onTick(view) {
    const out = [];
    const store = view.myStores[0];
    if (!store) return out;
    const live = view.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');
    let count = live.length;
    const dur = Math.min(this.contractDur, view.config.maxContractDuration ?? this.contractDur);
    // Naive bot covers each product category once; with a single product that means one live contract.
    if (count === 0 && count < this.maxContracts) {
      const sup = view.suppliers[0];
      out.push({ type: 'contract', supplierId: sup.id, storeId: store.id, quantityPerTick: this.contractQty, offeredPrice: sup.price, durationTicks: dur });
      count++;
    }
    for (const c of live) {
      if (c.storeId !== store.id || this.priced.has(store.id)) continue;
      const sup = view.suppliers.find((s) => s.id === c.supplierId);
      if (!sup) continue;
      out.push({ type: 'price', storeId: store.id, price: Math.floor(sup.price * this.priceMargin) });
      this.priced.add(store.id);
    }
    return out;
  }
}
