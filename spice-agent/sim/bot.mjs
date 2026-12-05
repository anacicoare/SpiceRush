// Simulated bot = live runner (src/runner.mjs) logic driving the real World (src/world.mjs) + a strategy,
// talking to the SimServer through an injected `io` (async with latency in AUCTION, synchronous in PLAYING).

import { World, mulberry32 } from '../src/world.mjs';
import { createStrategy } from '../src/strategies/index.mjs';
import { AUCTION_POLL_MS, FINE_POLL_MS, FINE_WINDOW_MS } from '../src/timing.mjs';

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

function apiError(res) {
  return {
    status: res.status, code: res.code, retryAfterMs: res.retryAfterMs,
    body: { code: res.code, error: res.error, retryAfterMs: res.retryAfterMs },
    message: `${res.status} ${res.code} ${res.error}`,
  };
}

export class SimBot {
  /**
   * @param o { teamIdx, teamName, strategy, params, factory?(params) → strategy instance (bypasses the registry),
   *            seed, knownTicks, playingTicks, latency:[lo,hi], procMs (fixed client delay before each bid send),
   *            netSeed, checkViews, log(level,msg) }
   */
  constructor(o) {
    this.teamIdx = o.teamIdx;
    this.strategyName = o.strategy;
    this.world = new World({ config: { playingTicks: o.knownTicks ? o.playingTicks : null }, seed: o.seed });
    this.strategy = o.factory ? o.factory(o.params ?? {}) : createStrategy(o.strategy, o.params ?? {});
    this.latencyRange = o.latency ?? [5, 30];
    this.procMs = Math.max(0, Number(o.procMs) || 0);
    this.net = mulberry32(o.netSeed ?? o.seed);
    this.log = o.log ?? (() => {});
    this.checkViews = !!o.checkViews; // deep-freeze cached auction views to catch strategies mutating them
    this.io = null;
    this.stats = { errors: 0, rejects: 0, bids: 0, bidsAccepted: 0, contracts: 0, cancels: 0 };
    this.refreshing = false;
    this.timerOn = false;
    this.ending = false;
    this.decidedTick = -1;
    this.cache = null;
    this.dirty = true;
  }

  latency() {
    const [lo, hi] = this.latencyRange;
    return lo + this.net() * (hi - lo);
  }

  attach(io) { this.io = io; this.dirty = true; }

  error(where, e) {
    this.stats.errors++;
    if (this.stats.errors <= 3) this.log('error', `${this.world.me.name} strategy.${where}: ${e?.stack ?? e}`);
  }

  reject(what, res) {
    this.stats.rejects++;
    this.log('debug', `${this.world.me.name} ${what} rejected: ${res.code} ${res.error}`);
  }

  // ---------------------------------------------------------------- bootstrap (runner.bootstrap)
  bootstrap(server) {
    const w = this.world;
    const me = server.me(this.teamIdx);
    w.me = { name: me.teamName, balance: me.balance };
    const gs = server.gameState(this.teamIdx);
    w.applyGameState(gs);
    w.applySuppliers(server.suppliers());
    for (const s of gs.stores) w.applyStoreDetail(server.storeDetail(s.id));
    // Live: SnapshotService sends a `tick` event (tick 0, phase, leaderboard of ALL participants) on stream connect.
    w.onTick(server.tickEvent(server.engine.leaderboard()), 0);
  }

  // ---------------------------------------------------------------- view
  /**
   * World.view(). In AUCTION (called every 20 ms) the view is rebuilt only when the World changed; otherwise the
   * previous sub-objects are shared and only `now` / `msLeft` are refreshed. Views are read-only by contract;
   * `checkViews` deep-freezes the shared parts so a mutating strategy throws (counted as an error).
   */
  view() {
    const w = this.world;
    const now = this.io.now();
    if (w.phase !== 'AUCTION') return w.view(now);
    if (this.dirty || !this.cache) {
      const v = w.view(now);
      if (this.checkViews) {
        const { rng, ...rest } = v;
        this.cache = { ...deepFreeze(rest), rng };
      } else this.cache = v;
      this.dirty = false;
    }
    const c = this.cache;
    const sNow = w.serverNow(now);
    return {
      ...c,
      now: sNow,
      auction: { ...c.auction, open: c.auction.open.map((r) => ({ ...r, msLeft: r.endsAt - sNow })) },
    };
  }

  // ---------------------------------------------------------------- actions (runner.execute)
  execute(actions) {
    if (actions == null) return;
    if (!Array.isArray(actions)) { this.error('result', new Error('strategy returned a non-array')); return; }
    if (!actions.length) return;
    const w = this.world;
    const cancels = actions.filter((a) => a?.type === 'cancel');
    const prices = actions.filter((a) => a?.type === 'price');
    const contracts = actions.filter((a) => a?.type === 'contract');
    const bids = actions.filter((a) => a?.type === 'bid');

    let pending = 1;
    const done = () => {
      if (--pending > 0) return;
      for (const a of contracts) {
        const payload = {
          supplierId: a.supplierId, storeId: a.storeId, quantityPerTick: a.quantityPerTick,
          offeredPrice: a.offeredPrice, durationTicks: a.durationTicks,
        };
        this.io.request('contract', payload, (res) => {
          if (res.ok) this.stats.contracts++; else this.reject('contract', res);
        });
      }
    };
    for (const a of cancels) {
      pending++;
      this.io.request('cancel', { contractId: a.contractId }, (res) => {
        if (res.ok) {
          this.stats.cancels++;
          w.cancelledByMe.add(a.contractId);
          w.contracts = w.contracts.filter((c) => c.id !== a.contractId);
          this.dirty = true;
        } else this.reject('cancel', res);
        done();
      });
    }
    for (const a of prices) {
      const price = Math.max(1, Math.round(a.price));
      if (w.prices.get(a.storeId) === price) continue;
      pending++;
      this.io.request('price', { storeId: a.storeId, price }, (res) => {
        if (res.ok) { w.prices.set(a.storeId, price); this.dirty = true; } else this.reject('price', res);
        done();
      });
    }
    done();
    for (const b of bids) this.placeBid(b);
  }

  placeBid({ roundId, amount }) {
    const w = this.world;
    const now = this.io.now();
    if (w.inFlight || now < w.canBidAt) return;
    const round = w.openRounds.get(roundId);
    if (!round || amount <= round.highBid || w.myLeads.has(roundId)) return;
    amount = Math.floor(amount);
    if (amount > w.me.balance) return;
    w.inFlight = true;
    const cooldown = w.auctionSettings?.bidCooldownMs ?? 500;
    w.canBidAt = now + cooldown + 15;
    this.stats.bids++;
    this.dirty = true;
    const t0 = now;
    this.io.request('bid', { roundId, amount }, (res) => {
      const t1 = this.io.now();
      if (res.ok) {
        w.noteBidResult(roundId, amount, true);
        this.stats.bidsAccepted++;
      } else {
        const e = apiError(res);
        w.noteBidResult(roundId, amount, false, e);
        if (e.status === 429) w.canBidAt = t1 + (e.retryAfterMs ?? cooldown);
        if (e.code !== 'BID_TOO_LOW') this.reject('bid', res);
      }
      w.rttMs = Math.round(w.rttMs * 0.7 + (t1 - t0) * 0.3);
      w.inFlight = false;
      this.dirty = true;
      this.runAuction();
    });
  }

  // ---------------------------------------------------------------- auction (runner.runAuction & events)
  runAuction() {
    if (this.world.phase !== 'AUCTION') return;
    let actions;
    try {
      actions = this.strategy.onAuction(this.view());
    } catch (e) {
      this.error('onAuction', e);
      return;
    }
    this.execute(actions);
  }

  /** Runner timing: FINE_POLL_MS while any open round is within FINE_WINDOW_MS of its deadline, else AUCTION_POLL_MS. */
  pollDelay() {
    const w = this.world;
    if (w.openRounds.size) {
      const limit = w.serverNow(this.io.now()) + FINE_WINDOW_MS;
      for (const r of w.openRounds.values()) if (r.endsAt <= limit) return FINE_POLL_MS;
    }
    return AUCTION_POLL_MS;
  }

  ensureAuctionTimer() {
    if (this.timerOn) return;
    this.timerOn = true;
    const fire = () => {
      if (this.world.phase !== 'AUCTION') { this.timerOn = false; return; }
      if (this.world.openRounds.size) this.runAuction();
      this.io.after(this.pollDelay(), fire);
    };
    this.io.after(this.pollDelay(), fire);
  }

  refreshState(then) {
    if (this.refreshing) { then?.(); return; }
    this.refreshing = true;
    this.io.request('state', null, (res) => {
      this.world.applyGameState(res.data.gs);
      this.world.me.balance = res.data.me.balance;
      this.refreshing = false;
      this.dirty = true;
      then?.();
    });
  }

  onAuctionEnded() {
    if (this.ending) return;
    this.ending = true;
    let tries = 0;
    const poll = () => {
      this.io.request('state', null, (res) => {
        this.world.applyGameState(res.data.gs);
        this.dirty = true;
        if (res.data.gs.phase === 'AUCTION' && ++tries < 100) this.io.after(100, poll);
      });
    };
    poll();
  }

  onSse(name, data) {
    if (name !== 'auction') return;
    const w = this.world;
    this.dirty = true;
    if (w.phase === 'LOBBY') w.phase = 'AUCTION';
    w.onAuction(data, this.io.now());
    if (data.status === 'CLOSED') {
      this.refreshState(() => this.runAuction());
      if (w.closedRounds.size >= w.stores.size) this.onAuctionEnded();
    } else {
      this.ensureAuctionTimer();
      this.runAuction();
    }
  }

  // ---------------------------------------------------------------- playing (runner.startPlaying / decide)
  startPlaying(server) {
    const w = this.world;
    const { gs, me } = server.handle(this.teamIdx, 'state', null, this.io.now()).data;
    w.applyGameState(gs);
    w.me.balance = me.balance;
    if (w.config.playingTicks && !w.config.maxContractDuration) {
      w.config.maxContractDuration = Math.max(1, Math.min(w.config.playingTicks,
        Math.floor(w.config.playingTicks * w.config.maxContractDurationFraction)));
    }
    // Duration probe (an over-long contract is rejected with the cap in the message).
    const myStore = [...w.stores.values()].find((s) => s.owner === w.me.name);
    const sup = w.suppliers[0];
    if (myStore && sup) {
      this.io.request('contract', { supplierId: sup.id, storeId: myStore.id, quantityPerTick: 1, offeredPrice: sup.price, durationTicks: 2_000_000_000 }, (res) => {
        const m = /limit of (\d+) ticks/.exec(res.error ?? '');
        if (!m) return;
        const maxDur = Number(m[1]);
        w.config.maxContractDuration = maxDur;
        const frac = w.config.maxContractDurationFraction;
        const lo = Math.max(maxDur, Math.round(maxDur / frac));
        const hi = Math.max(lo, Math.ceil((maxDur + 1) / frac) - 1);
        if (!w.config.playingTicks) {
          w.config.playingTicks = lo;
          w.config.playingTicksEstimated = true;
        } else if (w.config.playingTicks < lo || w.config.playingTicks > hi) {
          // Same as runner.probeMaxDuration: a wrong --playing-ticks hint is clamped into the server's window.
          w.config.playingTicks = Math.min(hi, Math.max(lo, w.config.playingTicks));
        }
      });
    }
    if (w.tick === 0) this.decide(0);
  }

  /** Per-tick SSE burst in server order: tick → zone-stats → market → (suppliers refresh) → contracts → decide. */
  onTickEvents({ tick, zoneStats, market, suppliers, contracts }) {
    const w = this.world;
    const now = this.io.now();
    w.onTick(tick, now);
    w.onZoneStats(zoneStats);
    w.onMarket(market);
    w.applySuppliers(suppliers);
    w.onContracts(contracts);
    if (w.phase === 'PLAYING') this.decide(tick.tick);
  }

  decide(tick) {
    const w = this.world;
    if (tick <= this.decidedTick || w.phase !== 'PLAYING') return;
    this.decidedTick = tick;
    let actions;
    try {
      actions = this.strategy.onTick(this.view());
    } catch (e) {
      this.error('onTick', e);
      return;
    }
    this.execute(actions);
  }
}
