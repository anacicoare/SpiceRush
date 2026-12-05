// Auction phase in simulated time. Mirrors AuctionService + SimulationEngine.auctionTick + AuctionBidLimiter/Filter.
//
// Time model (ms):
//   * Admin opens the first round(s) at T0. The server's auction poller runs every pollIntervalMs (random phase);
//     each poll closes expired rounds, opens the next and broadcasts changed OPEN snapshots (SSE).
//   * Every bot request (bid / state / price) travels with a random one-way latency each way.
//   * Bots run their 20 ms auction timer (runner.mjs ensureAuctionTimer) plus react to events/responses.

import { mulberry32 } from '../src/world.mjs';
import { BANKRUPT_ERROR } from './engine.mjs';

export const SIM_EPOCH = 1_700_000_000_000;

/** Min-heap of timed callbacks, FIFO for equal times. */
export class EventQueue {
  constructor(now = 0) { this.now = now; this.heap = []; this.seq = 0; }
  get size() { return this.heap.length; }
  push(t, fn) {
    const h = this.heap;
    const item = { t: Math.max(t, this.now), s: this.seq++, fn };
    h.push(item);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(h[p], item)) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = item;
  }
  pop() {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (h.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= h.length) break;
        const r = l + 1;
        const c = r < h.length && less(h[r], h[l]) ? r : l;
        if (less(last, h[c])) break;
        h[i] = h[c];
        i = c;
      }
      h[i] = last;
    }
    this.now = top.t;
    return top;
  }
}
const less = (a, b) => a.t < b.t || (a.t === b.t && a.s < b.s);

export class AuctionHouse {
  /**
   * @param engine Engine (teams balances, store owners)
   * @param settings { roundDurationSeconds, pollIntervalMs, bidCooldownMs, maxStoresPerTeam, minBid, maxBid }
   * @param opts { mode: 'SEQUENTIAL'|'ZONE_PARALLEL', rng, broadcast(ev) }
   */
  constructor(engine, settings, { mode = 'SEQUENTIAL', rng = Math.random, broadcast = () => {} } = {}) {
    this.engine = engine;
    this.s = settings;
    this.mode = mode;
    this.broadcast = broadcast;
    this.lastAttempt = new Map();
    this.lastBroadcast = null;
    this.zoneNamesByStore = new Map(engine.stores.map((st) => [st, st.zoneIdx.map((zi) => engine.zones[zi].name).sort()]));

    let ordered;
    if (mode === 'ZONE_PARALLEL') {
      ordered = this.calculateBatches().flatMap((batch, b) => batch.map((store) => ({ store, batchIndex: b })));
    } else {
      // Server iterates a Set of map stores: effectively arbitrary → seeded shuffle.
      const list = [...engine.stores];
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
      ordered = list.map((store) => ({ store, batchIndex: null }));
    }
    this.rounds = ordered.map((o, i) => ({
      roundId: i + 1, store: o.store, batchIndex: o.batchIndex, status: 'PENDING',
      startTime: null, endTime: null, bids: [], winner: null, winningBid: 0, winOutcome: null,
    }));
    this.roundById = new Map(this.rounds.map((r) => [r.roundId, r]));
  }

  calculateBatches() {
    const assigned = new Set();
    const raw = [];
    for (const zone of this.engine.zones) {
      const batch = [];
      for (const st of zone.stores) if (!assigned.has(st)) { assigned.add(st); batch.push(st); }
      if (batch.length) raw.push(batch);
    }
    // Stores in no zone still get a round (server includes all map stores).
    const orphan = this.engine.stores.filter((st) => !assigned.has(st));
    if (orphan.length) raw.push(orphan);
    let changed = true;
    while (changed && raw.length > 1) {
      changed = false;
      for (let i = 0; i < raw.length; i++) {
        if (raw[i].length === 1) {
          const into = i + 1 < raw.length ? i + 1 : i - 1;
          raw[into].push(...raw[i]);
          raw.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
    return raw;
  }

  high(r) { return r.bids.length ? r.bids[r.bids.length - 1] : null; } // accepted bids strictly increase
  openRounds() { return this.rounds.filter((r) => r.status === 'OPEN'); }
  ownedCount(teamIdx) { let n = 0; for (const st of this.engine.stores) if (st.owner === teamIdx) n++; return n; }

  event(r) {
    const h = this.high(r);
    return {
      roundId: r.roundId, storeName: r.store.name, shelfCapacity: r.store.shelfCapacity,
      currentHighBid: h ? h.amount : 0, currentLeader: h ? this.engine.teams[h.team].name : null,
      endsAtEpochMs: r.endTime ?? 0, restricted: false, status: r.status,
      zoneNames: this.zoneNamesByStore.get(r.store), winOutcome: r.winOutcome,
    };
  }

  openNextRound(now) {
    const dur = this.s.roundDurationSeconds * 1000;
    if (this.mode === 'ZONE_PARALLEL') {
      const ts = (r) => this.high(r)?.ts ?? Number.MAX_SAFE_INTEGER;
      const open = this.openRounds().sort((a, b) => (this.high(b)?.amount ?? 0) - (this.high(a)?.amount ?? 0) || ts(a) - ts(b));
      for (const r of open) this.closeRound(r);
      const pending = this.rounds.filter((r) => r.status === 'PENDING');
      if (!pending.length) return;
      const next = Math.min(...pending.map((r) => r.batchIndex ?? 0));
      for (const r of pending) if (r.batchIndex === next) { r.status = 'OPEN'; r.startTime = now; r.endTime = now + dur; }
    } else {
      const open = this.rounds.find((r) => r.status === 'OPEN');
      if (open) this.closeRound(open);
      const next = this.rounds.find((r) => r.status === 'PENDING');
      if (next) { next.status = 'OPEN'; next.startTime = now; next.endTime = now + dur; }
    }
  }

  closeRound(r) {
    const teams = this.engine.teams;
    // findByRoundIdOrderByAmountDescTimestampAsc
    const bids = [...r.bids].sort((a, b) => b.amount - a.amount || a.ts - b.ts);
    let skipped = false;
    for (const bid of bids) {
      if (this.ownedCount(bid.team) >= this.s.maxStoresPerTeam || r.store.owner != null) { skipped = true; continue; }
      if (teams[bid.team].balance >= bid.amount) {
        teams[bid.team].balance -= bid.amount;
        this.engine.checkBankrupt(teams[bid.team]);
        r.winner = bid.team;
        r.winningBid = bid.amount;
        r.winOutcome = skipped ? 'FALLBACK' : 'HIGH_BIDDER';
        r.store.owner = bid.team;
        break;
      }
      skipped = true;
    }
    if (r.winner == null) r.winOutcome = bids.length ? 'NO_WINNER' : 'NO_BIDS';
    r.status = 'CLOSED';
    this.broadcast(this.event(r));
  }

  /** SimulationEngine.auctionTick. Returns true when every round is closed (→ PLAYING). */
  poll(now) {
    const open = this.openRounds();
    if (this.mode === 'ZONE_PARALLEL') {
      const expired = open.length > 0 && open.every((r) => now >= r.endTime);
      if (expired || open.length === 0) this.openNextRound(now);
    } else if (open.length && now >= open[0].endTime) {
      this.openNextRound(now);
    }
    if (this.rounds.every((r) => r.status === 'CLOSED')) { this.lastBroadcast = null; return true; }
    const snapshot = new Map();
    for (const r of this.openRounds()) {
      const ev = this.event(r);
      const key = `${ev.currentHighBid}|${ev.currentLeader}|${ev.endsAtEpochMs}`;
      snapshot.set(r.roundId, key);
      if (!this.lastBroadcast || this.lastBroadcast.get(r.roundId) !== key) this.broadcast(ev);
    }
    this.lastBroadcast = snapshot;
    return false;
  }

  /** AuctionBidFilter (cooldown) + AuctionService.placeBid. */
  placeBid(teamIdx, roundId, amount, now) {
    const fail = (status, code, error, extra = {}) => ({ ok: false, status, code, error, ...extra });
    if (this.engine.teams[teamIdx].bankrupt) return BANKRUPT_ERROR;
    const cooldown = this.s.bidCooldownMs;
    const prev = this.lastAttempt.get(teamIdx);
    if (prev != null && now - prev < cooldown) {
      return fail(429, 'BID_RATE_LIMITED', 'Wait before bidding again', { retryAfterMs: Math.ceil(cooldown - (now - prev)) });
    }
    this.lastAttempt.set(teamIdx, now);
    if (!Number.isInteger(amount) || !Number.isInteger(roundId)) return fail(400, 'BAD_REQUEST', 'Malformed request');
    if (amount < this.s.minBid || amount > this.s.maxBid) return fail(400, 'BID_OUT_OF_RANGE', `Bid must be between ${this.s.minBid} and ${this.s.maxBid}`);
    const r = this.roundById.get(roundId);
    if (!r || r.status !== 'OPEN') return fail(409, 'NO_OPEN_ROUND', 'No open auction round with that id');
    if (!(now < r.endTime)) return fail(409, 'ROUND_EXPIRED', 'Auction round has expired');
    if (this.ownedCount(teamIdx) >= this.s.maxStoresPerTeam) return fail(409, 'STORE_LIMIT_REACHED', 'Team has reached the store ownership limit');
    const h = this.high(r);
    if (h) {
      if (amount <= h.amount) return fail(400, 'BID_TOO_LOW', `Bid must exceed current high bid of ${h.amount}`);
      if (h.team === teamIdx) return fail(409, 'ALREADY_LEADING', 'Team is already leading this auction');
    }
    const balance = this.engine.teams[teamIdx].balance;
    if (balance < amount) return fail(400, 'INSUFFICIENT_FUNDS', `Insufficient balance: have ${balance}, bid ${amount}`);
    r.bids.push({ team: teamIdx, amount, ts: now });
    return { ok: true, data: { roundId, amount } };
  }
}

/**
 * Run the whole auction. Bots must implement: attach(io), onSse(name, data). io = { now(), request(kind,
 * payload, cb), after(ms, fn) }. Returns { endTime, house }.
 */
export function runAuctionPhase(engine, server, bots, opts = {}) {
  const s = server.auctionSettings;
  const rng = opts.rng ?? mulberry32(1);
  const q = new EventQueue(opts.startTime ?? SIM_EPOCH);
  const sseAt = new Map(bots.map((b) => [b, 0]));
  const house = new AuctionHouse(engine, s, {
    mode: opts.mode ?? 'SEQUENTIAL',
    rng,
    broadcast: (ev) => {
      for (const b of bots) {
        const at = Math.max(q.now + b.latency(), sseAt.get(b)); // SSE stream is ordered per connection
        sseAt.set(b, at);
        const copy = { ...ev, zoneNames: [...ev.zoneNames] };
        q.push(at, () => b.onSse('auction', copy));
      }
    },
  });
  server.auction = house;
  engine.phase = 'AUCTION';

  for (const b of bots) {
    b.attach({
      now: () => q.now,
      after: (ms, fn) => q.push(q.now + ms, fn),
      request: (kind, payload, cb) => {
        // procMs: per-seat client processing time before a bid leaves the client (models a slower/faster client).
        q.push(q.now + (kind === 'bid' ? b.procMs : 0) + b.latency(), () => {
          const res = server.handle(b.teamIdx, kind, payload, q.now);
          q.push(q.now + b.latency(), () => cb(res));
        });
      },
    });
  }

  let endTime = null;
  house.openNextRound(q.now); // admin "start auction" opens the first round(s)
  const poll = () => {
    if (house.poll(q.now)) {
      endTime = q.now;
      engine.startPlaying();
      server.auction = null;
      return;
    }
    q.push(q.now + s.pollIntervalMs, poll);
  };
  q.push(q.now + 1 + Math.floor(rng() * s.pollIntervalMs), poll);

  const limit = q.now + (house.rounds.length + 5) * (s.roundDurationSeconds * 1000 + s.pollIntervalMs) + 60_000;
  let events = 0;
  while (q.size) {
    const ev = q.pop();
    if (ev.t > limit) throw new Error('auction did not terminate');
    events++;
    ev.fn();
  }
  return { endTime, house, events };
}
