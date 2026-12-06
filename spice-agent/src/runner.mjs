#!/usr/bin/env node
// Live bot runner: connects to the server, keeps the World updated, drives a pluggable strategy.
//
//   node src/runner.mjs --api-key <key> [--server http://localhost:8080] [--strategy champion]
//                       [--param key=value ...] [--playing-ticks N] [--log info|debug|warn] [--stay]
//                       [--min-cash N]   (bankruptcy guard floor; default max(500, 1% of starting balance))

import { parseArgs } from 'node:util';
import { Client, ApiError } from './client.mjs';
import { World } from './world.mjs';
import { createStrategy } from './strategies/index.mjs';
import { AUCTION_POLL_MS, FINE_POLL_MS, FINE_WINDOW_MS } from './timing.mjs';

/** Max wait (from the tick event) for a fresh /suppliers before deciding with the last known list. */
const SUPPLIER_WAIT_MS = 400; // remote server: /suppliers takes ~125–400 ms (30 ms left 1/3 of ticks on stale data)
/** Contract debits acknowledged this recently may be missing from a balance snapshot: keep them subtracted. */
const RESYNC_GRACE_MS = 150;
const MAX_SAMPLES = 20_000;

const { values: args } = parseArgs({
  options: {
    server: { type: 'string', default: process.env.SPICE_SERVER ?? 'http://localhost:8080' },
    'api-key': { type: 'string', default: process.env.SPICE_API_KEY },
    strategy: { type: 'string', default: 'champion' },
    param: { type: 'string', multiple: true, default: [] },
    'playing-ticks': { type: 'string' },
    'display-name': { type: 'string' },
    log: { type: 'string', default: 'info' },
    seed: { type: 'string', default: '1' },
    stay: { type: 'boolean', default: false },
    'min-cash': { type: 'string' },
    // Hidden fault-injection flags for QA.
    'debug-drop-stream-at-tick': { type: 'string' },
    'debug-drop-stream-ms': { type: 'string', default: '1500' },
    'debug-burst-at-tick': { type: 'string' },
  },
});

if (!args['api-key']) {
  console.error('--api-key is required (or set SPICE_API_KEY)');
  process.exit(1);
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = LEVELS[args.log] ?? 20;
let tag = 'bot';
const log = (level, msg) => {
  if ((LEVELS[level] ?? 20) >= minLevel) {
    process.stderr.write(`${new Date().toISOString().slice(11, 23)} ${level.toUpperCase().padEnd(5)} [${tag}] ${msg}\n`);
  }
};

const params = Object.fromEntries(args.param.map((p) => {
  const i = p.indexOf('=');
  const k = p.slice(0, i);
  const raw = p.slice(i + 1);
  const n = Number(raw);
  return [k, raw === 'true' ? true : raw === 'false' ? false : Number.isFinite(n) && raw !== '' ? n : raw];
}));

const client = new Client({ server: args.server, apiKey: args['api-key'], log });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let world;
let strategy;
let decidedTick = -1;
let pendingTick = null;
let tickFallbackTimer = null;
let auctionTimer = null;
let playingProbe = null;
let suppliersPromise = null;
let suppliersSettled = true;
let finishedLogged = false;
let stopStream = () => {};
const dropAtTick = args['debug-drop-stream-at-tick'] != null ? Number(args['debug-drop-stream-at-tick']) : null;
const burstAtTick = args['debug-burst-at-tick'] != null ? Number(args['debug-burst-at-tick']) : null;
let debugDropped = false;
let debugBurst = false;

// Latency instrumentation (ms, performance.now()-based).
const lat = {
  bidFirst: [], bidRtt: [], tick: [], tick0: null,
  tickToContracts: [], tickToDecide: [], supplierFetch: [], strategyTick: [], strategyAuction: [],
  http: { price: [], contract: [], cancel: [] },
  bidEventToSend: [], bidMsLeftAtSend: [], bidMsLeftAtAck: [], snipeFireGap: [], timerLate: [],
};
const push = (arr, v) => { if (arr.length < MAX_SAMPLES) arr.push(v); };
let supplierStale = 0;
const roundSeenAt = new Map();
const roundBidAccepted = new Set();
const tickSeenAt = new Map();
const lastEvalMsLeft = new Map(); // roundId -> msLeft at the previous strategy evaluation
let playingSeenAt = null;
let resumed = false;
let streamOpens = 0;

// ---------------- game identity ----------------
// Publishing a game (or the next round) switches the server's map and resets it WITHOUT any SSE event, so a bot
// started before publication (or kept alive with --stay) must notice the new game through REST reads.
let gameKey = null;          // fingerprint of the game we bootstrapped for
let resetting = null;        // in-flight reload promise
let checking = null;         // in-flight identity check
const heldEvents = [];       // SSE events held while checking/reloading (replayed in order afterwards)
const keyOf = (gs) => `${gs.gameName ?? ''}|${gs.mapId ?? ''}|${(gs.stores ?? []).map((s) => s.id).sort((x, y) => x - y).join(',')}`;
let probeOk = false;
let probeTries = 0;

// Contracts POSTed but not yet visible in a `contracts` event (POST returns no id). With remote latency the strategy
// would otherwise order the same supply again next tick (overflow, wasted prepaid goods).
let pendingContracts = [];          // { storeId, sig, at }
const seenContractIds = new Set();
const sigOf = (c) => `${c.supplierId}|${c.storeId}|${c.quantityPerTick}|${c.offeredPrice}|${c.durationTicks}`;
const PENDING_MAX_MS = 6000;

// Auction view cache: rebuilt only when the World changed; otherwise only time-dependent fields are refreshed.
let viewDirty = true;
let cachedView = null;
const markDirty = () => { viewDirty = true; };
const pricePending = new Map(); // storeId -> price in flight (avoid re-sending the same PUT every poll)

// ---------------- bankruptcy guard (independent of the strategy) ----------------
// est = conservative server balance (excludes in-flight contract POSTs, which sit in `reserved`).
const cash = { est: null, reserved: 0, low: Infinity };
let recentDebits = []; // { at, cost } for acknowledged contract POSTs
let startBalance = null;
const guard = { blockedContracts: 0, blockedContractValue: 0, deferredContracts: 0, clampedBids: 0, skippedBids: 0, uncertainContracts: 0 };

function minCash() {
  if (args['min-cash'] != null) return Number(args['min-cash']);
  const sb = world.auctionSettings?.startingBalance ?? startBalance ?? 0;
  return Math.max(500, Math.round(0.01 * sb));
}
function resyncCash(balance) {
  if (typeof balance !== 'number') return;
  const now = performance.now();
  recentDebits = recentDebits.filter((d) => now - d.at < RESYNC_GRACE_MS);
  cash.est = balance - recentDebits.reduce((a, d) => a + d.cost, 0);
  noteLow();
}
function noteLow() {
  if (world.phase !== 'AUCTION' && world.phase !== 'PLAYING') return;
  if (cash.est != null && cash.est - cash.reserved < cash.low) cash.low = cash.est - cash.reserved;
}
const spendable = () => (cash.est ?? world.me.balance) - cash.reserved - minCash();
function refundEstimate(c) {
  // Lower bound of ContractRefundCalculator: assume the server tick already advanced by one.
  const t = world.tick + 1;
  const keep = 1 - (world.config.cancelPenalty ?? 0.2);
  let remaining = c.durationTicks;
  if (c.status === 'ACTIVE' && c.startTick != null) remaining = Math.max(0, c.durationTicks - (t - c.startTick));
  else if (c.endTick != null && t >= c.endTick) remaining = 0;
  return Math.floor(keep * c.offeredPrice * c.quantityPerTick * remaining);
}

function newGame() {
  const playingTicks = args['playing-ticks'] ? Number(args['playing-ticks']) : null;
  world = new World({ config: { playingTicks }, seed: Number(args.seed) });
  strategy = createStrategy(args.strategy, params);
  decidedTick = -1;
  pendingTick = null;
  playingProbe = null;
  finishedLogged = false;
  cash.est = null; cash.reserved = 0; cash.low = Infinity; recentDebits = []; startBalance = null;
  pricePending.clear();
  lastEvalMsLeft.clear();
  cachedView = null; viewDirty = true;
  playingSeenAt = null;
  probeOk = false; probeTries = 0;
  pendingContracts = []; seenContractIds.clear();
  // Per-game stats: a --stay bot reports each round on its own (tick numbers restart at 1 every game).
  for (const k of Object.keys(lat)) {
    if (Array.isArray(lat[k])) lat[k].length = 0;
    else if (lat[k] && typeof lat[k] === 'object') for (const a of Object.values(lat[k])) a.length = 0;
  }
  lat.tick0 = null;
  for (const k of Object.keys(guard)) guard[k] = 0;
  supplierStale = 0;
  tickSeenAt.clear(); roundSeenAt.clear(); roundBidAccepted.clear();
}

/** A different game is visible only through REST: phase LOBBY/AUCTION with another fingerprint, or after FINISHED. */
function isNewGame(gs) {
  if (!gs || (gs.phase !== 'LOBBY' && gs.phase !== 'AUCTION')) return false;
  if (world.phase === 'FINISHED') return true;
  return gameKey != null && keyOf(gs) !== gameKey;
}

function maybeNewGame(gs, why) {
  if (resetting || !isNewGame(gs)) return false;
  resetForNewGame(why);
  return true;
}

/** Drop all per-game state, reload map/stores/suppliers, then replay the SSE events held meanwhile. */
function resetForNewGame(why) {
  if (resetting) return resetting;
  log('info', `new game detected (${why}) — reloading map and state`);
  clearTimeout(auctionTimer); auctionTimer = null;
  clearTimeout(tickFallbackTimer);
  newGame();
  resetting = (async () => {
    for (let attempt = 0; ; attempt++) {
      try { await bootstrap(); return; } catch (e) {
        log('warn', `reload failed (${e.message}); retrying`);
        await sleep(Math.min(2000, 200 * 2 ** attempt));
      }
    }
  })().finally(() => {
    resetting = null;
    replayHeld();
    if (world.phase === 'AUCTION') { runAuction('reset'); scheduleAuction(); }
    if (world.phase === 'PLAYING') { playingSeenAt ??= performance.now(); startPlaying(); }
  });
  return resetting;
}

function replayHeld() {
  for (const [n, d] of heldEvents.splice(0)) onEvent(n, d, true);
}

/** Verify (via REST) that an event still belongs to the game we know; hold SSE events until it is settled. */
function checkGameNow(why) {
  if (checking || resetting) return;
  checking = (async () => {
    try {
      const gs = await client.gameState();
      if (maybeNewGame(gs, why)) return;
    } catch { /* fall through: replay with the state we have */ }
    await refreshState();
  })().finally(() => {
    checking = null;
    if (!resetting) replayHeld();
  });
}

async function bootstrap() {
  const me = await client.me();
  world.me = { name: me.teamName, balance: me.balance };
  resyncCash(me.balance);
  tag = me.teamName;
  if (args['display-name']) {
    client.request('PUT', '/teams/me', { displayName: args['display-name'] }).catch((e) => log('debug', `display name: ${e.message}`));
  }
  const [gs, sups] = await Promise.all([client.gameState(), client.suppliers()]);
  world.applyGameState(gs);
  world.applySuppliers(sups);
  gameKey = keyOf(gs);
  if (world.phase === 'LOBBY' || world.phase === 'AUCTION') startBalance = world.auctionSettings?.startingBalance ?? me.balance;
  const details = await Promise.all((gs.stores ?? []).map((s) => client.store(s.id).catch(() => null)));
  for (const d of details) if (d) world.applyStoreDetail(d);
  markDirty();
  log('info', `ready: phase=${world.phase} stores=${world.stores.size} zones=${world.zones.size} suppliers=${world.suppliers.length} strategy=${args.strategy} minCash=${minCash()}`);
}

let refreshPromise = null;
let refreshAgain = false;
/** Coalesced: a call while a refresh is in flight schedules exactly one follow-up (so the result is never stale). */
function refreshState() {
  if (refreshPromise) { refreshAgain = true; return refreshPromise; }
  refreshPromise = (async () => {
    do {
      refreshAgain = false;
      try {
        const [gs, me] = await Promise.all([client.gameState(), client.me()]);
        if (maybeNewGame(gs, 'state refresh')) { refreshAgain = false; break; }
        world.applyGameState(gs);
        world.me.balance = me.balance;
        resyncCash(me.balance);
        markDirty();
      } catch (e) {
        log('warn', `refresh failed: ${e.message}`);
      }
    } while (refreshAgain);
    refreshPromise = null;
  })();
  return refreshPromise;
}

function fetchSuppliers() {
  const t0 = performance.now();
  suppliersSettled = false;
  const p = client.suppliers().then((s) => {
    push(lat.supplierFetch, performance.now() - t0);
    if (p === suppliersPromise) { world.applySuppliers(s); markDirty(); suppliersSettled = true; }
    return s;
  }, () => { if (p === suppliersPromise) suppliersSettled = true; return null; });
  suppliersPromise = p;
}

// ---------------- action execution ----------------
/**
 * Bids first (synchronously, latency-critical), then prices, cancels and contracts all in parallel. Contracts that
 * do not fit the spendable cash are deferred until the cancels (refunds) settle, then re-checked; if they still
 * do not fit they are skipped. Each contract reserves its full prepaid cost before its POST, so concurrent
 * POSTs can never overspend the floor.
 */
async function execute(actions, meta = {}) {
  if (!actions?.length) return;
  const cancels = [];
  const prices = [];
  const contracts = [];
  for (const a of actions) {
    if (a?.type === 'bid') placeBid(a, meta);
    else if (a?.type === 'price') prices.push(a);
    else if (a?.type === 'cancel') cancels.push(a);
    else if (a?.type === 'contract') {
      if (pendingContracts.some((p) => p.storeId === a.storeId)) continue; // previous order not visible yet
      contracts.push(a);
    }
  }
  if (!prices.length && !cancels.length && !contracts.length) return;
  const tasks = prices.map(sendPrice);
  const cancelsDone = Promise.all(cancels.map(sendCancel));
  tasks.push(cancelsDone);
  const deferred = [];
  for (const c of contracts) {
    const cost = reserve(c);
    if (cost != null) tasks.push(sendContract(c, cost)); else deferred.push(c);
  }
  if (deferred.length) {
    guard.deferredContracts += deferred.length;
    tasks.push(cancelsDone.then(() => Promise.all(deferred.map((c) => {
      const cost = reserve(c);
      if (cost == null) {
        const value = contractCost(c);
        guard.blockedContracts++;
        guard.blockedContractValue += value;
        log('warn', `GUARD skipped contract sup=${c.supplierId} store=${c.storeId} q=${c.quantityPerTick} p=${c.offeredPrice} d=${c.durationTicks} ` +
          `cost=${value} > spendable=${Math.floor(spendable())} (est=${cash.est} reserved=${cash.reserved} minCash=${minCash()})`);
        return null;
      }
      return sendContract(c, cost);
    }))));
  }
  await Promise.all(tasks);
}

const contractCost = (c) => c.offeredPrice * c.quantityPerTick * c.durationTicks;
function reserve(c) {
  const cost = contractCost(c);
  if (!(cost > 0) || cost > spendable()) return null;
  cash.reserved += cost;
  return cost;
}

function sendContract(a, cost) {
  const t0 = performance.now();
  const rec = { storeId: a.storeId, sig: sigOf(a), at: t0 };
  pendingContracts.push(rec);
  return client.submitContract(a).then(() => {
    cash.est -= cost;
    recentDebits.push({ at: performance.now(), cost });
    push(lat.http.contract, performance.now() - t0);
    log('debug', `contract sup=${a.supplierId} store=${a.storeId} q=${a.quantityPerTick} p=${a.offeredPrice} d=${a.durationTicks}`);
  }, (e) => {
    if (e instanceof ApiError) pendingContracts = pendingContracts.filter((p) => p !== rec); // rejected: never existed
    // Uncertain outcome (network error / timeout): the POST may have succeeded — stay conservative.
    if (!(e instanceof ApiError)) { cash.est -= cost; recentDebits.push({ at: performance.now(), cost }); guard.uncertainContracts++; }
    // Any "limit of N ticks" rejection reveals the duration cap (and the game length): learn it so the next tick
    // orders valid contracts even if the startup probe failed.
    const m = /limit of (\d+) ticks/.exec(e.body?.error ?? '');
    if (m) learnContractLimit(Number(m[1]), 'contract rejection');
    log('warn', `contract failed: ${e.message}`);
  }).finally(() => { cash.reserved -= cost; noteLow(); });
}

function sendCancel(a) {
  if (world.cancelledByMe.has(a.contractId)) return null; // never cancel the same contract twice
  const c = world.contracts.find((x) => x.id === a.contractId);
  world.cancelledByMe.add(a.contractId);
  world.contracts = world.contracts.filter((x) => x.id !== a.contractId);
  markDirty();
  const t0 = performance.now();
  return client.cancelContract(a.contractId).then(() => {
    if (c && cash.est != null) cash.est += refundEstimate(c);
    push(lat.http.cancel, performance.now() - t0);
    log('debug', `cancelled contract ${a.contractId}`);
  }, (e) => {
    if (e.status === 409) { log('debug', `cancel ${a.contractId}: already ended`); return; }
    world.cancelledByMe.delete(a.contractId); // real failure: the next contracts event restores it
    log('warn', `cancel ${a.contractId} failed: ${e.message}`);
  });
}

function sendPrice(a) {
  const price = Math.max(1, Math.round(a.price));
  if (world.prices.get(a.storeId) === price || pricePending.get(a.storeId) === price) return null;
  pricePending.set(a.storeId, price);
  const t0 = performance.now();
  return client.setPrice(a.storeId, price).then(() => {
    if (pricePending.get(a.storeId) === price) world.prices.set(a.storeId, price);
    push(lat.http.price, performance.now() - t0);
    markDirty();
    log('debug', `price store=${a.storeId} -> ${price}`);
  }, (e) => log('warn', `price ${a.storeId} failed: ${e.message}`))
    .finally(() => { if (pricePending.get(a.storeId) === price) pricePending.delete(a.storeId); });
}

/** Amount the guard allows for a bid: cash floor minus what our other leading bids would cost if they win. */
function bidLimit(roundId) {
  let committed = 0;
  for (const id of world.myLeads) if (id !== roundId) committed += world.openRounds.get(id)?.highBid ?? 0;
  return Math.floor(Math.min(cash.est ?? world.me.balance, world.me.balance) - minCash() - committed);
}

function placeBid({ roundId, amount }, meta = {}) {
  const now = Date.now();
  if (world.inFlight || now < world.canBidAt) return;
  const round = world.openRounds.get(roundId);
  if (!round || amount <= round.highBid || world.myLeads.has(roundId)) return;
  amount = Math.floor(amount);
  const limit = bidLimit(roundId);
  if (amount > limit) {
    const minBid = world.auctionSettings?.minBid ?? 1;
    if (limit > round.highBid && limit >= minBid) {
      guard.clampedBids++;
      log('warn', `GUARD clamped bid ${amount} -> ${limit} on "${round.storeName}" (est=${cash.est} minCash=${minCash()})`);
      amount = limit;
    } else {
      guard.skippedBids++;
      log('warn', `GUARD skipped bid ${amount} on "${round.storeName}": limit ${limit} <= high ${round.highBid} (est=${cash.est} minCash=${minCash()})`);
      return;
    }
  }
  world.inFlight = true;
  markDirty();
  const cooldown = world.auctionSettings?.bidCooldownMs ?? 500;
  world.canBidAt = now + cooldown + 15;
  const t0 = performance.now();
  const msLeftAtSend = round.endsAt - world.serverNow(now);
  push(lat.bidMsLeftAtSend, msLeftAtSend);
  if (meta.trigger === 'event' && meta.t0 != null) push(lat.bidEventToSend, t0 - meta.t0);
  // Upper bound of the fire-time error for a threshold (snipe-window) strategy: msLeft between the previous
  // evaluation and this one.
  const prev = lastEvalMsLeft.get(roundId);
  if (meta.trigger === 'timer' && prev != null && msLeftAtSend <= FINE_WINDOW_MS) push(lat.snipeFireGap, prev - (meta.msLeft?.get(roundId) ?? msLeftAtSend));
  client.bid(roundId, amount).then(() => {
    world.noteBidResult(roundId, amount, true);
    const now = performance.now();
    push(lat.bidRtt, now - t0);
    push(lat.bidMsLeftAtAck, round.endsAt - world.serverNow(Date.now()));
    if (!roundBidAccepted.has(roundId) && roundSeenAt.has(roundId)) {
      roundBidAccepted.add(roundId);
      lat.bidFirst.push(now - roundSeenAt.get(roundId));
    }
    log('info', `bid ${amount} on "${round.storeName}" accepted (msLeft@send=${Math.round(msLeftAtSend)})`);
  }).catch((e) => {
    world.noteBidResult(roundId, amount, false, e);
    push(lat.bidRtt, performance.now() - t0);
    if (e.status === 429) world.canBidAt = Date.now() + (e.retryAfterMs ?? cooldown);
    log(e.code === 'BID_TOO_LOW' ? 'debug' : 'warn', `bid ${amount} on "${round.storeName}" rejected: ${e.code ?? e.status} ${e.body?.error ?? ''} (msLeft@send=${Math.round(msLeftAtSend)})`);
  }).finally(() => {
    world.rttMs = Math.round(world.rttMs * 0.7 + (performance.now() - t0) * 0.3);
    world.inFlight = false;
    markDirty();
    runAuction('bid');
    scheduleAuction();
  });
}

// ---------------- auction ----------------
function auctionView() {
  const localNow = Date.now();
  if (viewDirty || !cachedView) {
    cachedView = world.view(localNow);
    viewDirty = false;
    return cachedView;
  }
  const c = cachedView;
  const sNow = world.serverNow(localNow);
  return {
    ...c,
    now: sNow,
    me: { ...world.me },
    auction: {
      ...c.auction,
      open: c.auction.open.map((r) => ({ ...r, msLeft: r.endsAt - sNow })),
      myLeads: [...world.myLeads],
      canBidAt: world.serverNow(world.canBidAt),
      inFlight: world.inFlight,
      rttMs: world.rttMs,
    },
  };
}

function runAuction(trigger = 'timer', t0 = performance.now()) {
  if (world.phase !== 'AUCTION') return;
  const v = auctionView();
  let actions;
  const s0 = performance.now();
  try {
    actions = strategy.onAuction(v);
  } catch (e) {
    log('error', `strategy.onAuction: ${e.stack}`);
    return;
  }
  push(lat.strategyAuction, performance.now() - s0);
  const msLeft = new Map();
  for (const r of v.auction.open) msLeft.set(r.roundId, r.msLeft);
  execute(actions, { trigger, t0, msLeft });
  for (const [id, ms] of msLeft) lastEvalMsLeft.set(id, ms);
}

/** Next poll: FINE_POLL_MS once any upcoming deadline is within FINE_WINDOW_MS, else up to AUCTION_POLL_MS. */
function auctionDelay() {
  const now = world.serverNow(Date.now());
  let min = Infinity;
  for (const r of world.openRounds.values()) {
    const left = r.endsAt - now;
    if (left > 0 && left < min) min = left;
  }
  if (min <= FINE_WINDOW_MS) return FINE_POLL_MS;
  if (!Number.isFinite(min)) return AUCTION_POLL_MS;
  return Math.max(1, Math.min(AUCTION_POLL_MS, Math.ceil(min - FINE_WINDOW_MS)));
}

let fineLateEwma = 1;
function scheduleAuction() {
  if (auctionTimer || world.phase !== 'AUCTION' || !world.openRounds.size) return;
  const delay = auctionDelay();
  const fine = delay === FINE_POLL_MS;
  const due = performance.now() + delay;
  // Node timers fire ~1 ms late: shorten fine polls by the measured lateness so the real period is FINE_POLL_MS.
  auctionTimer = setTimeout(() => {
    auctionTimer = null;
    if (fine) {
      const late = performance.now() - due;
      push(lat.timerLate, late);
      fineLateEwma = Math.min(FINE_POLL_MS - 1, Math.max(0, fineLateEwma * 0.9 + (late + fineLateEwma * 0) * 0.1));
    }
    if (world.phase !== 'AUCTION') return;
    if (world.openRounds.size) runAuction('timer');
    scheduleAuction();
  }, fine ? Math.max(1, Math.round(delay - fineLateEwma)) : delay);
}

function checkStoreOwnership(where) {
  const owned = [...world.stores.values()].filter((s) => s.id > 0 && s.owner === world.me.name).length;
  if (owned === 0) {
    log('error', `!!!!!!!! NO STORE OWNED after the auction (${where}) — this round is DNQ. Strategy bidding failed. !!!!!!!!`);
  }
  return owned;
}

async function onAuctionEnded() {
  // No event marks PLAYING start (the server flips it in the same pass that closes the last round); poll fast so
  // contracts can be submitted at tick 0, and pre-open sockets for the tick-0 burst.
  client.warm(4);
  for (let i = 0; i < 250 && world.phase === 'AUCTION'; i++) {
    try {
      const gs = await client.gameState();
      world.applyGameState(gs);
      if (gs.phase !== 'AUCTION') break;
    } catch (e) { log('warn', `poll: ${e.message}`); }
    await sleep(20);
  }
  if (world.phase === 'PLAYING') {
    playingSeenAt ??= performance.now();
    await startPlaying();
  }
}

// ---------------- playing ----------------
/** Server duration cap = floor(T · frac) ⇒ T ∈ [cap/frac, (cap+1)/frac). The server limit is authoritative. */
function learnContractLimit(maxDur, source) {
  probeOk = true;
  if (world.config.maxContractDuration === maxDur && world.config.playingTicks) return;
  world.config.maxContractDuration = maxDur;
  const frac = world.config.maxContractDurationFraction;
  const lo = Math.max(maxDur, Math.round(maxDur / frac));
  const hi = Math.max(lo, Math.ceil((maxDur + 1) / frac) - 1);
  const given = world.config.playingTicks;
  if (!given || world.config.playingTicksEstimated) {
    world.config.playingTicks = lo;
    world.config.playingTicksEstimated = true;
  } else if (given < lo || given > hi) {
    world.config.playingTicks = Math.min(hi, Math.max(lo, given));
    log('warn', `--playing-ticks ${given} contradicts server duration limit ${maxDur} (T in [${lo}, ${hi}]); using ${world.config.playingTicks}`);
  }
  markDirty();
  log('info', `max contract duration=${maxDur} playingTicks≈${world.config.playingTicks} (window ${lo}-${hi}, from ${source})`);
}

async function probeMaxDuration() {
  probeTries++;
  const myStore = [...world.stores.values()].find((s) => s.id > 0 && s.owner === world.me.name);
  const sup = world.suppliers[0];
  if (!myStore || !sup) { log('warn', `duration probe skipped (store=${!!myStore} supplier=${!!sup})`); return; }
  try {
    await client.submitContract({ supplierId: sup.id, storeId: myStore.id, quantityPerTick: 1, offeredPrice: sup.price, durationTicks: 2_000_000_000 });
    log('warn', 'duration probe unexpectedly accepted');
  } catch (e) {
    const m = /limit of (\d+) ticks/.exec(e.body?.error ?? '');
    if (m) learnContractLimit(Number(m[1]), 'probe');
    else log('warn', `duration probe: ${e.message}`);
  }
}

async function startPlaying() {
  if (playingProbe) return playingProbe;
  playingProbe = (async () => {
    const ownedKnown = [...world.stores.values()].some((s) => s.id > 0 && s.owner === world.me.name);
    // Store ownership is normally known from the CLOSED-round refresh: probe in parallel with the state refresh.
    if (ownedKnown) await Promise.all([refreshState(), probeMaxDuration()]);
    else { await refreshState(); await probeMaxDuration(); }
    checkStoreOwnership('PLAYING start');
    if (world.config.playingTicks && !world.config.maxContractDuration) {
      world.config.maxContractDuration = Math.max(1, Math.min(world.config.playingTicks,
        Math.floor(world.config.playingTicks * world.config.maxContractDurationFraction)));
    }
    if (world.tick === 0) await decide(0);
  })();
  return playingProbe;
}

async function decide(tick) {
  if (tick <= decidedTick || world.phase !== 'PLAYING') return;
  decidedTick = tick;
  clearTimeout(tickFallbackTimer);
  // The startup probe can fail (e.g. store ownership not visible yet): retry it in the background a few times.
  if (!probeOk && probeTries < 10 && tick > 0) probeMaxDuration();
  const seen = tick === 0 ? playingSeenAt : tickSeenAt.get(tick);
  if (suppliersPromise && !suppliersSettled) {
    // Never block long on /suppliers: past the budget, decide with the last known list (refreshed when it lands).
    const budget = Math.max(0, (seen ?? performance.now()) + SUPPLIER_WAIT_MS - performance.now());
    const sups = await Promise.race([suppliersPromise, sleep(budget).then(() => null)]);
    if (!sups) supplierStale++;
  }
  try {
    const d0 = performance.now();
    if (seen != null && tick > 0) push(lat.tickToDecide, d0 - seen);
    const actions = strategy.onTick(world.view());
    push(lat.strategyTick, performance.now() - d0);
    await execute(actions);
    if (seen != null) {
      const ms = performance.now() - seen;
      if (tick === 0) lat.tick0 = ms; else push(lat.tick, ms);
      log('debug', `tick ${tick}: ${actions?.length ?? 0} actions done in ${ms.toFixed(1)}ms`);
    }
  } catch (e) {
    log('error', `strategy.onTick: ${e.stack}`);
  }
}

// ---------------- events ----------------
function onEvent(name, data, replay = false) {
  if (!replay && (resetting || checking)) { heldEvents.push([name, data]); return; }
  const now = Date.now();
  markDirty();
  switch (name) {
    case 'tick': {
      const prevPhase = world.phase;
      world.onTick(data, now);
      if (world.leaderboard.some((e) => e.teamName === world.me.name)) resyncCash(world.me.balance);
      if (world.phase === 'PLAYING') {
        if (!tickSeenAt.has(data.tick)) tickSeenAt.set(data.tick, performance.now());
        if (prevPhase !== 'PLAYING') startPlaying();
        if (data.tick > decidedTick) {
          for (const s of world.stores.values()) if (s.owner === world.me.name && s.id > 0 && !world.prices.has(s.id)) world.qa.noPriceTicks++;
        }
        pendingTick = data.tick;
        fetchSuppliers();
        clearTimeout(tickFallbackTimer);
        tickFallbackTimer = setTimeout(() => decide(data.tick), 250);
        if (dropAtTick != null && !debugDropped && data.tick >= dropAtTick) {
          debugDropped = true;
          log('warn', `DEBUG dropping SSE stream at tick ${data.tick} for ${args['debug-drop-stream-ms']}ms`);
          setImmediate(() => stopStream.drop(Number(args['debug-drop-stream-ms'])));
        }
        if (burstAtTick != null && !debugBurst && data.tick >= burstAtTick) {
          debugBurst = true;
          debugRateLimitBurst();
        }
      } else if (world.phase === 'FINISHED') {
        onFinished();
      } else if (world.phase === 'LOBBY' && prevPhase === 'FINISHED' && args.stay) {
        resetForNewGame('lobby after finished game');
      }
      break;
    }
    case 'zone-stats': world.onZoneStats(data); break;
    case 'market': world.onMarket(data); break;
    case 'contracts':
      world.onContracts(data);
      for (const c of data.contracts ?? []) {
        if (seenContractIds.has(c.contractId)) continue;
        seenContractIds.add(c.contractId);
        const i = pendingContracts.findIndex((p) => p.sig === sigOf(c));
        if (i >= 0) pendingContracts.splice(i, 1);
      }
      if (pendingContracts.length) pendingContracts = pendingContracts.filter((p) => performance.now() - p.at < PENDING_MAX_MS);
      if (pendingTick != null && world.phase === 'PLAYING') {
        const t = pendingTick;
        pendingTick = null;
        const seen = tickSeenAt.get(t);
        if (seen != null) push(lat.tickToContracts, performance.now() - seen);
        // Wait for the probe at the first tick so the strategy knows the duration cap.
        if (playingProbe) playingProbe.then(() => decide(t)); else decide(t);
      }
      break;
    case 'auction': {
      // First auction event of a game, or a store we have never seen: confirm (via REST) that this is still our
      // game before acting; a newly published game/map triggers a full reload first. Events are held meanwhile.
      if (!replay && (world.phase === 'LOBBY' || world.phase === 'FINISHED'
          || (world.storeByName.size && !world.storeByName.has(data.storeName)))) {
        heldEvents.push([name, data]);
        checkGameNow('auction event');
        return;
      }
      const t0 = performance.now();
      if (world.phase === 'LOBBY' || world.phase === 'FINISHED') {
        // Missed the AUCTION tick event (which carries the reset starting balances): resync now.
        world.phase = 'AUCTION';
        refreshState();
      }
      if (data.status === 'OPEN' && !roundSeenAt.has(data.roundId)) roundSeenAt.set(data.roundId, t0);
      const r = world.onAuction(data, now);
      if (data.status === 'CLOSED') {
        lastEvalMsLeft.delete(data.roundId);
        if (r.leader === world.me.name) {
          if (r.winOutcome === 'HIGH_BIDDER' && cash.est != null) cash.est -= r.highBid; // until the refresh lands
          log('info', `won? "${r.storeName}" for ${r.highBid} (${r.winOutcome})`);
        }
        refreshState().then(() => { runAuction('refresh'); scheduleAuction(); });
        if (world.closedRounds.size >= world.stores.size) onAuctionEnded();
      } else {
        runAuction('event', t0);
        scheduleAuction();
      }
      break;
    }
    default: break;
  }
}

function onFinished() {
  if (finishedLogged) return;
  finishedLogged = true;
  const lb = world.leaderboard;
  const idx = lb.findIndex((e) => e.teamName === world.me.name);
  log('info', `FINISHED position=${idx + 1}/${lb.length} score=${lb[idx]?.score} balance=${lb[idx]?.balance} revenue=${lb[idx]?.totalRevenue}`);
  if (world.closedRounds.size || world.myStoreState.size) checkStoreOwnership('FINISHED');
  const report = { team: world.me.name, strategy: args.strategy, finished: true, position: idx + 1, score: lb[idx]?.score, leaderboard: lb, stats: stats() };
  log('info', `stats ${JSON.stringify(report.stats)}`);
  process.stdout.write(JSON.stringify(report) + '\n');
  if (!args.stay) { stopStream(); setTimeout(() => process.exit(0), 200); }
}

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10;
};
const summary = (arr) => (arr.length ? { n: arr.length, p50: pct(arr, 0.5), p95: pct(arr, 0.95), max: pct(arr, 1) } : null);
const summaryMin = (arr) => (arr.length ? { ...summary(arr), min: Math.round(Math.min(...arr) * 10) / 10 } : null);

function stats() {
  const live = world.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');
  const statusCounts = {};
  for (const s of world.qa.contractStatus.values()) statusCounts[s] = (statusCounts[s] ?? 0) + 1;
  return {
    latency: {
      bidFirstMs: summary(lat.bidFirst), bidRttMs: summary(lat.bidRtt), tickToActionsMs: summary(lat.tick),
      tick0Ms: lat.tick0 == null ? null : Math.round(lat.tick0 * 10) / 10,
      // tick path breakdown
      tickToContractsEvtMs: summary(lat.tickToContracts), tickToDecideMs: summary(lat.tickToDecide),
      supplierFetchMs: summary(lat.supplierFetch), supplierStale, strategyTickMs: summary(lat.strategyTick),
      httpPriceMs: summary(lat.http.price), httpContractMs: summary(lat.http.contract), httpCancelMs: summary(lat.http.cancel),
      // auction path breakdown
      strategyAuctionMs: summary(lat.strategyAuction), bidEventToSendMs: summary(lat.bidEventToSend),
      bidMsLeftAtSend: summaryMin(lat.bidMsLeftAtSend), bidMsLeftAtAck: summaryMin(lat.bidMsLeftAtAck),
      snipeFireGapMs: summary(lat.snipeFireGap), finePollLateMs: summary(lat.timerLate),
    },
    guard: {
      minCash: minCash(), lowestSpendableBalance: Number.isFinite(cash.low) ? cash.low : null, ...guard,
    },
    storesOwned: [...world.stores.values()].filter((s) => s.id > 0 && s.owner === world.me.name).length,
    qa: {
      incoming: world.qa.incoming, overflow: world.qa.overflow, overflowTicks: world.qa.overflowTicks,
      soldOutTicks: world.qa.soldOutTicks, ratingDrops: world.qa.ratingDrops, noPriceTicks: world.qa.noPriceTicks,
      queuedExpired: world.qa.queuedExpired, queuedExpiredValue: world.qa.queuedExpiredValue,
      contracts: statusCounts, liveAtEnd: live.length,
      stockAtEnd: [...world.myStoreState.values()].reduce((a, m) => a + m.stock, 0),
    },
    http: client.stats,
    streamOpens,
    resumed,
  };
}

async function debugRateLimitBurst() {
  const store = [...world.stores.values()].find((s) => s.owner === world.me.name && world.prices.has(s.id));
  if (!store) return;
  const price = world.prices.get(store.id);
  const before = client.stats.byStatus[429] ?? 0;
  const t0 = performance.now();
  log('warn', `DEBUG firing 250 concurrent pricing writes (store ${store.id}, unchanged price ${price})`);
  const res = await Promise.allSettled(Array.from({ length: 250 }, () => client.setPrice(store.id, price)));
  const failed = res.filter((r) => r.status === 'rejected');
  log('warn', `DEBUG burst done in ${(performance.now() - t0).toFixed(0)}ms: ok=${res.length - failed.length} failed=${failed.length} ` +
    `429s=${(client.stats.byStatus[429] ?? 0) - before}${failed.length ? ` firstError=${failed[0].reason?.message}` : ''}`);
}

// ---------------- main ----------------
process.on('unhandledRejection', (e) => log('error', `unhandled rejection: ${e?.stack ?? e}`));
newGame();
for (let attempt = 0; ; attempt++) {
  try { await bootstrap(); break; } catch (e) {
    if (e.status === 401 || e.status === 403) { log('error', `bootstrap: ${e.message}`); process.exit(2); }
    log('warn', `bootstrap failed (${e.message}); retrying`);
    await sleep(Math.min(5000, 250 * 2 ** attempt));
  }
}
client.warm(4);
if (world.phase === 'PLAYING') {
  // Restarted mid-game: prices come from /game/state pricing, contracts/stock from the stream snapshot.
  resumed = true;
  playingSeenAt = performance.now();
  log('warn', `resuming mid-game at tick ${world.tick}; known prices ${JSON.stringify([...world.prices])}`);
  startPlaying();
}
stopStream = client.stream(onEvent, {
  onOpen: () => { streamOpens++; log('info', 'stream connected'); if (world.phase !== 'LOBBY') refreshState(); },
});
// Watchdog: catch missed FINISHED / PLAYING transitions and silently published new games (every 0.5 s in
// LOBBY/FINISHED, where the organizers publish the next game; every 2 s otherwise).
let watchdogN = 0;
setInterval(async () => {
  watchdogN++;
  if (resetting || checking) return;
  if (world.phase !== 'LOBBY' && world.phase !== 'FINISHED' && watchdogN % 4) return;
  try {
    const gs = await client.gameState();
    if (maybeNewGame(gs, 'state poll')) return;
    const prev = world.phase;
    world.applyGameState(gs);
    markDirty();
    if (gs.phase === 'PLAYING' && prev === 'AUCTION') { playingSeenAt ??= performance.now(); startPlaying(); }
    if (gs.phase === 'FINISHED' && !finishedLogged) {
      world.leaderboard = await client.leaderboard();
      onFinished();
    }
  } catch { /* transient */ }
}, 500);
const shutdown = () => {
  stopStream();
  if (!finishedLogged) {
    process.stdout.write(JSON.stringify({ team: world.me.name, strategy: args.strategy, finished: false, stats: stats() }) + '\n');
  }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
