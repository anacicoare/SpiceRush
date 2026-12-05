// Derived from ultimate.mjs — describe what changed and why.
// Ultimate = economist-v3 + (research.md "Step 2", paired-sim proven):
//  * Bankroll guard: cash floor = max(floorMin, floorFrac·startingBalance). Contracts never take cash below the floor;
//    bid caps ≤ balance − floor − one supply cycle for every store we will own at the EFFECTIVE supplier price (fill
//    from the cheapest suppliers by capacity). Panic relaxes the liquidity term (×panicLiqMult), never the floor.
//  * Structural-surplus patience (declining-price anomaly): surplus = roundsLeft − rival slots − my slots (unseen teams
//    assumed to have full slots). surplus ≥ waitSlack (+firstSlack while storeless) → bid only cheapFrac·V; very large
//    surplus → skip stores below the pickQ-quantile of current store values. Panic always overrides patience.
//  * Late exact valuation: in the surplus regime a store is worth Σ_z pop_z/(owned_z + leading_z + 1)·margin (customers
//    are split only among OWNED stores, so a zone whose other stores stay unsold is a monopoly).
//  * Winner's-curse shading of the normal caps when many bidders are active; storeless on the final rounds → full cap.
//  * supplyBuffer 1.15 (newsvendor).
//
// Economist v3 = economist-v2 (auction + robust ops, unchanged; short games T < raidMinTicks are identical to v2)
// + raider-pro's long-game rating raid (T ≥ raidMinTicks):
//  * Price goal P(t) = P* − raidDepth·(P* − u)·min(1, rem/raidHorizon); back to P* when lone seller in our zones,
//    dominant (rating hysteresis) or in the last endStatic ticks; price rises ramped over one contract duration.
//    The actual price is max(goal, clearing(stock)): raised above the goal only when stock is scarce.
//  * Supply sized to willing demand at the goal price (≤ shelf); cash split evenly across stores; when the
//    budget is short, the duration is shortened (≥ minDuration) before the quantity is cut.
//
// Economist v2 — derived from economist.mjs (v1).
//
// Auction (Strategist C3 "patient sniper" + DNQ safety):
//  * Zone-aware store value V = haircut · Σ_z 1.5·(N_z/n_z)·(R−u)²/(4R) · (T−2), n_z = expected owned stores in z.
//  * Cash reserve for supply scales with the balance (v1's fixed reserve caused 100% DNQ in long games).
//  * No early leading: one sealed "final shot" at the cap shortly before the deadline. Cheap probes only when
//    slot accounting says stores outnumber the remaining demand for them (late rounds go cheap) or in panic.
//  * Panic rule for store #1 (a DNQ round ranks below every store owner).
// Operations (Strategist C1 "robust ops"):
//  * Pre-expiry cancel only when the last delivery is not needed (a replacement already delivers, or the units would
//    overflow / go unsold); otherwise keep it (it costs 1.6p, less than it sells for).
//  * Final-tick price never below ⌈(R+p_min)/2⌉; QUEUED contracts that miss activation are cancelled and re-sourced
//    at list+1; tick-0 orders split across the cheapest suppliers; duration ≤ durCap and never past T.

import { demandPools, willingDemand, clearingPrice, profitMaxPrice } from './econ.mjs';

const DEFAULTS = {
  // --- auction: valuation
  assumeTicks: 50,          // game length assumed while playingTicks is unknown (and before the estimator is ready)
  // --- ultimate-v2: adaptive assumed length (auction only; PLAYING uses the probed T)
  adaptive: true,
  estRounds: 6,             // sample = first estRounds closed rounds not won by us (unsold rounds count as ratio 0)
  // Calibration (24 seeds/preset, comp20/gen20/scarce/mono/edge/big): mirror ρ 0.00–0.25; smart 0.56–1.27;
  // field 0.69–2.5; aggressive 0.89–1.74. Random small maps (scarce regime) put even mirror at 0.64–0.98.
  rhoLo: 0.3,               // ρ = median(closing price / our V at assumeTicks); ρ ≤ rhoLo ⇒ patient (mirror) field ⇒ assumeTicks
  rhoHi: 0.5,               // ρ ≥ rhoHi ⇒ rivals pay a lot early ⇒ assumeHi (linear in between)
  assumeHi: 70,
  estNormal: true,           // apply the length multiplier f = (estT−2)/(assumeTicks−2) to normal/scarce/panic caps
  estPatient: true,          // … and to the patient cheap shot / premium
  estViaT: false,            // true: use estT as the assumed length in the whole auction valuation instead of f
  contestQ: 0,               // patient multiplier only while recent ρ (last contestWindow rounds) ≥ contestQ
  contestWindow: 6,
  debug: null,              // optional array: estimator events are pushed here (sim diagnostics only)
  assumeTeams: 8,           // minimum team count assumed for the ownership ratio
  haircut: 0.75,            // realisation haircut on the theoretical store profit
  // --- auction: caps
  store1Frac: 0.6,          // cap for store #1 = store1Frac · V
  store2Frac: 0.45,         // cap for store #2 = store2Frac · V
  store1CashFrac: 0.75,     // store #1 never takes more than this share of (cash − reserve) unless panic
  reserveBalFrac: 0.35,     // supply reserve ≤ this share of the balance
  reserveMult: 1.3,         // supply reserve = maxStores · q · d · p_min · reserveMult (capped above)
  // --- auction: slot accounting / panic
  activeWindow: 6,          // a team is an active bidder if seen leading/winning within this many rounds
  lowSlack: 2,              // low mode when storesLeft > rivalSlotsLeft + lowSlack
  lowFrac: 0.2,             // store #2 cap in low mode = lowFrac · V
  lowFrac1: 0.3,            // store #1 cap in low mode (above lowFrac so storeless teams outbid owners)
  lateMs: 600,              // a round won by a team never seen leading while msLeft > lateMs → sniper field
  panicSlack: 2,            // panic when storeless and roundsLeft ≤ storelessActiveRivals + panicSlack
  panicRounds: 3,           // ... or roundsLeft ≤ panicRounds
  panicReserveFrac: 0.1,    // full panic cap = balance · (1 − panicReserveFrac)
  panicMult: 1.3,           // first panic cap = max(normal cap, panicMult · latest closing price, panicVFrac · V)
  panicVFrac: 1.0,
  panicEscalate: 0.5,       // +50% per lost panic round
  marketQuantile: 0.75,     // going price = this quantile of the last activeWindow closing prices
  marketMult: 1.15,         // storeless in a scarce market: cap ≥ min(going price · marketMult, marketVFrac · V)
  marketVFrac: 1.0,
  // --- auction: timing
  snipeMinMs: 250,          // final shot when msLeft ≤ max(snipeMinMs, rtt/2 + snipeBaseMs + snipePerBidderMs·active)
  snipeBaseMs: 150,
  snipePerBidderMs: 10,
  probeMs: 1500,            // cheap probes only while msLeft > probeMs
  shade: true,              // no snipers seen recently → final shot = min(cap, high·(1+shadePct) + shadeAdd)
  shadePct: 0.25,
  shadeAdd: 100,
  parallelExtra: 1,         // ZONE_PARALLEL: may lead on (free slots + parallelExtra) rounds
  maxStores: 2,
  // --- operations
  durCap: 15,               // contract duration cap (long games)
  supplyBuffer: 1.15,       // order this multiple of expected willing demand (newsvendor fractile ≈ 0.9)
  planCancel: true,         // plan replacements so the last delivery of a link can be cancelled (if replacement ACTIVE)
  planCancelMargin: 3,      // ... only for links ending at or before T − margin
  queuedCancelAfter: 1,     // cancel a QUEUED contract after it missed this many activations
  badSupplierTicks: 3,      // avoid a supplier for this many ticks after a missed activation
  splitChunks: 3,           // tick-0 orders split across up to this many cheap suppliers
  splitGap: 2,              // ... whose list price ≤ cheapest + splitGap
  premiumMax: 2,            // activation premium x = min(premiumMax, nextCheapest − p − 1)
  minOrder: 3,              // smallest order worth submitting
  // --- long-game rating raid (ported from raider-pro)
  raid: true,
  raidMinTicks: 150,        // raid only when T ≥ this (shorter games behave exactly like v2)
  raidDepth: 0.58,          // fraction of the margin (P* − u) given away while raiding
  raidHorizon: 600,         // ticks over which the cut tapers to 0 before the end (sweep: 600 > 300 > 150, 900 worse)
  endStatic: 50,            // last ticks priced at P*
  domMyRating: 4.9,         // hysteresis: enter hold mode when our rating ≥ this …
  domRivalEnter: 1.5,       // … and every rival in our zones ≤ this
  domRivalExit: 2.5,        // re-cut when any rival recovers above this
  domMyExit: 4.0,           // … or our rating falls below this
  holdCut: 0,               // hold-mode price = P* − holdCut
  minDuration: 4,           // shortest duration used when the store budget is short (long games)
  // --- ultimate: bankroll guard
  floorMin: 1500,           // cash floor = max(floorMin, floorFrac · startingBalance); balance ≤ 0 is bankruptcy
  floorFrac: 0.03,
  liqTicks: 4,              // bid liquidity = stores after win · q · min(d, liqTicks) · effective price · liqCycles
  liqCycles: 1,
  effCapShare: 0.5,         // share of a supplier's capacity we expect to get when computing the effective price
  panicLiqMult: 0.35,       // panic: liquidity term × this (the floor always holds)
  finalFullRounds: 2,       // storeless with ≤ this many rounds left → full panic cap (balance − floor − panic liquidity)
  // --- ultimate: structural-surplus patience
  patience: true,
  assumeRivals: 19,         // rivals assumed for the surplus (view.teams is empty during the auction; field ≈ 20 bots)
  waitSlack: 4,             // patient when surplus ≥ waitSlack (+ firstSlack while we own no store)
  firstSlack: 2,
  cheapFrac: 0.08,          // patient cap = cheapFrac · V (sweep: 0.04 < 0.08 > 0.12, 0.16)
  choosySlack: 2,           // skip below-pickQ stores while surplus > mySlots + waitSlack + choosySlack
  pickQ: 0.5,
  exactVal: true,           // patient regime values stores by Σ_z pop_z / (owned_z + 1) (else v3 value)
  lateQ: 0.25,              // value of a late leftover store = lateQ-quantile of current exact store values …
  premiumFrac: 0.3,         // … patient cap ≥ premiumFrac · (V − lateV): a clearly better store is worth paying for
  premSurplus: 14,          // … only while surplus ≤ premSurplus (few leftovers → they will be the bad stores)
  // --- ultimate: winner's-curse shading of normal caps
  wcBidders: 8,             // cap × max(wcFloor, 1 − wcPerBidder · (activeBidders − wcBidders))
  wcPerBidder: 0.01,
  wcFloor: 0.8,
  // --- ultimate: scarce regime (stores ≤ bidders × cap, e.g. 24 stores for 21 bots)
  scarceMode: true,
  scarceSurplus: 0,         // scarce when roundsLeft − free slots of every rival EVER seen − my free slots ≤ this
  scarceCrowd: 8,           // … counting assumeRivals rivals once this many distinct rivals were seen (8-bot fields: never)
  scarceMaxUnsold: 0,       // … and only while at most this many rounds closed unsold
  scarceFrac1: 0.75,        // scarce: store #1 cap = scarceFrac1 · V (no WC shading, no low mode; sweep 0.6–0.85 flat)
  scarceFrac2: 0.75,        // scarce: store #2 cap = scarceFrac2 · V (sweep: 0.3 < 0.45 < 0.6 < 0.75 ≈ 0.9)
  scarcePanicSlack: 0,      // scarce + storeless: panic when roundsLeft ≤ storeless rivals + slack
  scarcePhantom: false,     // … counting never-seen rivals (assumeRivals − seen) as storeless
  scarceMarket: false,      // scarce + storeless: cap ≥ going price (market rule) even when active-bidder slots look loose
};

export default class UltimateV2 {
  static id = 'ultimate-v2';

  constructor(params = {}) {
    this.p = { ...DEFAULTS, ...params };
    this.badSuppliers = new Map(); // supplierId -> tick until which we avoid it
    this.seen = new Map();         // team -> last roundId seen leading or winning
    this.probed = new Set();       // roundIds where we already sent a cheap probe
    this.earlyLeaders = new Map(); // roundId -> Set of teams seen leading while msLeft > lateMs
    this.shotHigh = new Map();     // roundId -> highest bid seen before our final-shot window
    this.judged = new Set();       // closed roundIds already checked for late bids
    this.lateRounds = [];          // roundIds won by a rival bid we only saw late (snipers present)
    this.panicSince = null;        // closed-round count when panic started
    this.raidState = new Map();    // storeId -> { dominant, last } (long-game raid)
    this.valMap = new Map();       // roundId -> v3 value (pick threshold when exactVal is off)
    this.openV = new Map();        // roundId -> our store value at assumeTicks while the round was open (estimator)
    this.estT = null;              // adaptive assumed length (null until estRounds rounds were observed)
    this.ctxKey = null;
    this.ctx = null;
  }

  // ================================================================== auction
  /** Shared per-state auction context (recomputed only when the auction state changes). */
  auctionContext(view) {
    const a = view.auction;
    const me = view.me.name;
    if (this.p.adaptive && this.estT == null) this.updateEstimate(view);
    let key = `${a.closed.length}|${view.me.balance}|${view.myStores.length}|${view.stores.length}|${this.estT}`;
    for (const r of a.open) key += `|${r.roundId}:${r.leader}:${r.highBid}`;
    if (key === this.ctxKey) return this.ctx;

    const cap = Math.min(this.p.maxStores, view.auctionSettings?.maxStoresPerTeam ?? 2);
    const teamCap = view.auctionSettings?.maxStoresPerTeam ?? 2;
    let cur = 0;
    for (const r of a.open) cur = Math.max(cur, r.roundId);
    for (const r of a.closed) cur = Math.max(cur, r.roundId + (a.open.length ? 0 : 1));
    const note = (team, rid) => {
      if (!team || team === '?') return;
      if ((this.seen.get(team) ?? -Infinity) < rid) this.seen.set(team, rid);
    };
    const closedStores = new Set();
    const storeRound = new Map();
    for (const r of a.closed) {
      closedStores.add(r.storeId);
      storeRound.set(r.storeId, r.roundId);
      note(r.leader, r.roundId);
      if (!this.judged.has(r.roundId)) {
        this.judged.add(r.roundId);
        const hidden = !this.earlyLeaders.get(r.roundId)?.has(r.leader)
          || r.highBid > (this.shotHigh.get(r.roundId) ?? 0) * (1 + this.p.shadePct) + this.p.shadeAdd;
        if (r.leader && r.leader !== me && hidden) this.lateRounds.push(r.roundId);
        this.earlyLeaders.delete(r.roundId);
        this.shotHigh.delete(r.roundId);
      }
    }
    for (const r of a.open) {
      note(r.leader, r.roundId);
      if (r.msLeft > this.p.snipeMinMs && r.highBid > (this.shotHigh.get(r.roundId) ?? 0)) this.shotHigh.set(r.roundId, r.highBid);
      if (r.leader && r.msLeft > this.p.lateMs) {
        let set = this.earlyLeaders.get(r.roundId);
        if (!set) this.earlyLeaders.set(r.roundId, (set = new Set()));
        set.add(r.leader);
      }
    }
    const snipers = this.lateRounds.some((rid) => rid > cur - this.p.activeWindow);
    const ownedBy = new Map();
    let totalOwned = 0;
    for (const s of view.stores) {
      if (!s.owner) continue;
      ownedBy.set(s.owner, (ownedBy.get(s.owner) ?? 0) + 1);
      totalOwned++;
      note(s.owner, storeRound.get(s.id) ?? cur);
    }

    let active = 0;
    let slotsLeft = 0;
    let storeless = 0;
    for (const [team, rid] of this.seen) {
      if (team === me || rid <= cur - this.p.activeWindow) continue;
      const owned = ownedBy.get(team) ?? 0;
      if (owned >= teamCap) continue;
      active++;
      slotsLeft += teamCap - owned;
      if (owned === 0) storeless++;
    }
    const totalRounds = Math.max(a.totalRounds, a.closed.length + a.open.length);
    const roundsLeft = Math.max(0, totalRounds - a.closed.length);
    const myOwned = view.myStores.length;
    // Scarce regime: every rival ever seen (snipers are only seen when they win) keeps bidding until full.
    let seenSlots = 0;
    let seenStoreless = 0;
    let seenRivals = 0;
    for (const team of this.seen.keys()) {
      if (team === me) continue;
      const owned = ownedBy.get(team) ?? 0;
      seenRivals++;
      seenSlots += Math.max(0, teamCap - owned);
      if (owned === 0) seenStoreless++;
    }
    // Crowded field (≥ scarceCrowd distinct rivals seen) ⇒ trust the assumed field size for the slot count.
    let crowdSlots = seenSlots;
    if (seenRivals >= this.p.scarceCrowd) crowdSlots += Math.max(0, this.p.assumeRivals - seenRivals) * teamCap;
    const unsold = a.closed.reduce((n, r) => n + (r.leader ? 0 : 1), 0); // an unsold round disproves scarcity
    const scarceRegime = this.p.scarceMode && unsold <= this.p.scarceMaxUnsold
      && roundsLeft - crowdSlots - (cap - myOwned) <= this.p.scarceSurplus;
    // Rivals never seen are storeless (a winner is always seen); count them only in a crowded field.
    const storelessEst = seenStoreless
      + (this.p.scarcePhantom && seenRivals >= this.p.scarceCrowd ? Math.max(0, this.p.assumeRivals - seenRivals) : 0);
    const panic = myOwned === 0 && (roundsLeft <= storeless + this.p.panicSlack || roundsLeft <= this.p.panicRounds
      || (scarceRegime && roundsLeft <= storelessEst + this.p.scarcePanicSlack));
    const lowMode = !panic && !scarceRegime && a.closed.length >= this.p.activeWindow && roundsLeft > slotsLeft + this.p.lowSlack;
    // Scarce market: active rivals can absorb every remaining store → store #1 must be bought at the going price.
    const scarce = roundsLeft <= slotsLeft + this.p.panicSlack;
    const recent = a.closed.filter((r) => r.leader && r.highBid > 0).sort((x, y) => y.roundId - x.roundId)
      .slice(0, this.p.activeWindow).map((r) => r.highBid).sort((x, y) => x - y);
    const market = recent.length ? recent[Math.floor(this.p.marketQuantile * (recent.length - 1))] : 0;
    const lastClose = Math.max(0, ...a.closed.filter((r) => r.leader).sort((x, y) => y.roundId - x.roundId).slice(0, 2).map((r) => r.highBid));
    if (panic && this.panicSince == null) this.panicSince = a.closed.length;
    const panicLosses = panic ? a.closed.length - this.panicSince : 0;
    const nTeams = Math.max(view.teams.length, this.seen.size + (this.seen.has(me) ? 0 : 1), this.p.assumeTeams);
    const ratio = Math.min(1, Math.max(0, nTeams * teamCap - totalOwned) / Math.max(1, roundsLeft));

    // Zone membership is learnt from auction events: estimate the members of zones we have not seen yet.
    let seenStores = 0;
    let memberships = 0;
    for (const s of view.stores) if (s.zoneIds.length) { seenStores++; memberships += s.zoneIds.length; }
    const azps = seenStores ? memberships / seenStores : 1.4;
    const unseen = Math.max(0, view.stores.length - seenStores);
    const extraPerZone = view.zones.length ? (unseen * azps) / view.zones.length : 0;

    // Structural surplus: rounds left minus every slot rivals can still fill (unseen teams: full slots) and ours.
    const teams = new Set([...view.teams, ...this.seen.keys()]);
    teams.delete(me);
    teams.delete('?');
    let rivalSlots = Math.max(0, Math.max(teams.size, this.p.assumeRivals) - teams.size) * teamCap;
    for (const t of teams) rivalSlots += Math.max(0, teamCap - (ownedBy.get(t) ?? 0));
    const structSurplus = roundsLeft - rivalSlots - (cap - myOwned);
    const leading = new Set();
    for (const r of a.open) if (r.leader) leading.add(r.storeId);
    // Recent competition: median of highBid / V₅₀ over the last contestWindow closed rounds not won by us (unsold = 0).
    const recentRows = a.closed.filter((r) => r.leader !== me).sort((x, y) => y.roundId - x.roundId);
    const recentρ = [];
    for (const r of recentRows) {
      if (recentρ.length >= this.p.contestWindow) break;
      if (!r.leader) recentρ.push(0);
      else if (this.openV.get(r.roundId) > 0) recentρ.push(r.highBid / this.openV.get(r.roundId));
    }
    recentρ.sort((x, y) => x - y);
    const recentRho = recentρ.length ? recentρ[Math.floor((recentρ.length - 1) / 2)] : 0;

    this.ctx = {
      cap, cur, active, slotsLeft, storeless, roundsLeft, myOwned, panic, scarceRegime, seenStoreless, panicLosses, lowMode, snipers, scarce, market, lastClose, ratio, extraPerZone, recentRho,
      closedStores, storeById: new Map(view.stores.map((s) => [s.id, s])), values: new Map(),
      structSurplus, leading, pBuy: Math.min(1, slotsLeft / Math.max(1, roundsLeft)),
      zoneById: new Map(view.zones.map((z) => [z.id, z])), exact: new Map(), exactSorted: null,
    };
    this.ctxKey = key;
    return this.ctx;
  }

  /**
   * Adaptive assumed length. ρ = median over the first estRounds closed rounds not won by us of
   * highBid / V₅₀ (V₅₀ = our value of that store at assumeTicks, recorded while the round was open; unsold = 0).
   * Patient fields (copies of us: everyone waits, early rounds close at ~cheapFrac·V or unsold) give ρ ≈ 0.1;
   * naive/aggressive fields pay a large share of V early (ρ ≥ 0.4). Paying for a longer game only helps in the
   * latter (in a mirror field it just front-runs identical snipers onto worse stores), so
   * estT = assumeTicks + (assumeHi − assumeTicks)·clamp((ρ − rhoLo)/(rhoHi − rhoLo), 0, 1), frozen once computed.
   */
  updateEstimate(view) {
    const a = view.auction;
    const me = view.me.name;
    const rows = a.closed.filter((r) => r.leader !== me).sort((x, y) => x.roundId - y.roundId);
    const sample = [];
    for (const r of rows) {
      if (!r.leader) sample.push(0);
      else {
        const V = this.openV.get(r.roundId);
        if (V > 0) sample.push(r.highBid / V);
      }
      if (sample.length >= this.p.estRounds) break;
    }
    if (sample.length < this.p.estRounds) return;
    sample.sort((x, y) => x - y);
    const rho = sample[Math.floor((sample.length - 1) / 2)];
    const w = Math.min(1, Math.max(0, (rho - this.p.rhoLo) / Math.max(1e-9, this.p.rhoHi - this.p.rhoLo)));
    this.estT = Math.round(this.p.assumeTicks + w * (this.p.assumeHi - this.p.assumeTicks));
    if (Array.isArray(this.p.debug)) this.p.debug.push({ ev: 'est', closed: a.closed.length, rho, estT: this.estT });
  }

  /** Known T; else AUCTION → assumeTicks (the estimate enters as a cap multiplier); PLAYING → probed max duration
   *  / fraction, else assumeTicks. */
  gameTicks(view) {
    if (view.config.playingTicks) return view.config.playingTicks;
    if (view.phase === 'AUCTION') return this.p.estViaT ? this.estT ?? this.p.assumeTicks : this.p.assumeTicks;
    const mcd = view.config.maxContractDuration;
    if (mcd) return Math.max(mcd, Math.round(mcd / (view.config.maxContractDurationFraction ?? 0.1)));
    return this.p.assumeTicks;
  }

  /** Value multiplier for an assumed length estT instead of assumeTicks (1 when T is known or not estimated). */
  lenMult(view) {
    if (this.p.estViaT || this.estT == null || view.config.playingTicks) return 1;
    return Math.max(1, (this.estT - 2) / Math.max(1, this.p.assumeTicks - 2));
  }

  planDuration(view) {
    const T = this.gameTicks(view);
    const dMax = view.config.maxContractDuration ?? Math.max(1, Math.floor(T * (view.config.maxContractDurationFraction ?? 0.1)));
    return Math.max(1, Math.min(dMax, this.p.durCap));
  }

  /** Per-customer economics at P*: { ticks, dpc, margin, frac } (margin = 0 when R ≤ unit cost). */
  unitEcon(view) {
    const T = this.gameTicks(view);
    const ticks = Math.max(0, T - view.tick - 2); // first sales around tick 2
    const R = view.reservationPrice;
    const d = this.planDuration(view);
    const u = d >= 2 ? (view.minSupplierPrice * d) / (d - 1) : 2 * view.minSupplierPrice;
    const dpc = view.config.demandPerCustomer ?? 1.5;
    if (R <= u) return { ticks, dpc, margin: 0, frac: 0 };
    return { ticks, dpc, margin: ((R - u) * (R - u)) / (4 * R), frac: (R - u) / (2 * R) };
  }

  /** Late-auction value: customers split only among owned/led stores; unclosed zone-mates weighted by pBuy. */
  exactValue(view, storeId, zoneIds, ctx) {
    const cached = ctx.exact.get(storeId);
    if (cached != null) return cached;
    const { ticks, dpc, margin, frac } = this.unitEcon(view);
    let perTick = 0;
    let units = 0;
    if (margin > 0) {
      for (const zid of zoneIds ?? []) {
        const z = ctx.zoneById.get(zid);
        if (!z) continue;
        let others = ctx.extraPerZone * ctx.pBuy;
        for (const sid of z.storeIds) {
          if (sid === storeId) continue;
          if (ctx.storeById.get(sid)?.owner || ctx.leading.has(sid)) others += 1;
          else if (!ctx.closedStores.has(sid)) others += ctx.pBuy;
        }
        const customers = z.population / (1 + others);
        perTick += dpc * customers * margin;
        units += dpc * customers * frac;
      }
      const shelf = ctx.storeById.get(storeId)?.shelfCapacity ?? 300;
      if (units > shelf) perTick *= shelf / units;
    }
    const V = this.p.haircut * perTick * ticks;
    ctx.exact.set(storeId, V);
    return V;
  }

  /** q-quantile of the current exact values of every store whose zones we know. */
  valueQuantile(view, ctx, q) {
    if (!ctx.exactSorted) {
      ctx.exactSorted = [];
      for (const s of view.stores) if (s.zoneIds.length) ctx.exactSorted.push(this.exactValue(view, s.id, s.zoneIds, ctx));
      ctx.exactSorted.sort((x, y) => x - y);
    }
    const vals = ctx.exactSorted;
    return vals.length ? vals[Math.floor(q * (vals.length - 1))] : 0;
  }

  floor(view) {
    return Math.max(this.p.floorMin, this.p.floorFrac * (view.auctionSettings?.startingBalance ?? 100000));
  }

  /** Effective unit price for q units/tick, filling from the cheapest suppliers (cheap suppliers are small). */
  effPrice(view, q) {
    const sups = [...view.suppliers].sort((x, y) => x.price - y.price);
    if (!sups.length) return view.minSupplierPrice;
    let left = q;
    let cost = 0;
    for (const s of sups) {
      const take = Math.min(left, (s.capacity ?? q) * this.p.effCapShare);
      cost += take * s.price;
      left -= take;
      if (left <= 0) break;
    }
    if (left > 0) cost += left * sups.at(-1).price;
    return q > 0 ? cost / q : sups[0].price;
  }

  /** { V, q }: realised store value over the rest of the game and expected units/tick at P*. */
  storeValue(view, round, ctx) {
    const cached = ctx.values.get(round.roundId);
    if (cached) return cached;
    const { ticks, dpc, margin, frac } = this.unitEcon(view);
    let perTick = 0;
    let units = 0;
    if (margin > 0) {
      const zoneIds = round.zoneIds?.length ? round.zoneIds : null;
      const zones = zoneIds ? zoneIds.map((id) => view.zones.find((z) => z.id === id)).filter(Boolean) : [];
      for (const z of zones) {
        let others = ctx.extraPerZone * ctx.ratio;
        for (const sid of z.storeIds) {
          if (sid === round.storeId) continue;
          const s = ctx.storeById.get(sid);
          if (s?.owner) others += 1;
          else if (!ctx.closedStores.has(sid)) others += ctx.ratio;
        }
        const customers = z.population / (1 + others);
        perTick += dpc * customers * margin;
        units += dpc * customers * frac;
      }
      if (!zones.length && view.zones.length) {
        // Unknown membership: average zone with the average expected competition.
        const pop = view.zones.reduce((s, z) => s + z.population, 0) / view.zones.length;
        const customers = pop / (1 + Math.max(1, ctx.extraPerZone) * ctx.ratio);
        perTick = dpc * customers * margin;
        units = dpc * customers * frac;
      }
      const shelf = round.shelfCapacity ?? ctx.storeById.get(round.storeId)?.shelfCapacity ?? 300;
      if (units > shelf) { perTick *= shelf / units; units = shelf; }
    }
    const res = { V: this.p.haircut * perTick * ticks, q: units };
    ctx.values.set(round.roundId, res);
    return res;
  }

  reserve(view, q) {
    const d = this.planDuration(view);
    const need = this.p.maxStores * q * d * this.effPrice(view, this.p.maxStores * q) * this.p.reserveMult;
    return Math.min(this.p.reserveBalFrac * view.me.balance, need);
  }

  bidCap(view, round, ctx) {
    const res = this.normalCap(view, round, ctx);
    if (!this.p.patience || ctx.panic) return res;
    if (ctx.structSurplus < this.p.waitSlack + (ctx.myOwned === 0 ? this.p.firstSlack : 0)) return res;
    // Surplus market: prices collapse later, so only cheap shots — and only on good stores while the surplus is large.
    let V = res.V;
    let threshold;
    let lateV = Infinity;
    if (this.p.exactVal) {
      V = this.exactValue(view, round.storeId, round.zoneIds, ctx);
      threshold = this.valueQuantile(view, ctx, this.p.pickQ);
      lateV = this.valueQuantile(view, ctx, this.p.lateQ);
    } else {
      if (!this.valMap.has(round.roundId)) this.valMap.set(round.roundId, V);
      const vals = [...this.valMap.values()].sort((x, y) => x - y);
      threshold = vals[Math.floor(this.p.pickQ * (vals.length - 1))];
    }
    // Waiting yields a leftover store worth ~lateV for ~0; a clearly better store is worth the difference.
    const f = this.p.estPatient && ctx.recentRho >= this.p.contestQ ? this.lenMult(view) : 1;
    const premium = ctx.structSurplus <= this.p.premSurplus ? f * this.p.premiumFrac * (V - lateV) : 0;
    const choosy = ctx.structSurplus > ctx.cap - ctx.myOwned + this.p.waitSlack + this.p.choosySlack;
    if (choosy && V < threshold) return { cap: 0, V };
    const minBid = view.auctionSettings?.minBid ?? 1;
    return { cap: Math.min(res.cap, Math.max(minBid, Math.floor(f * this.p.cheapFrac * V), Math.floor(premium))), V };
  }

  normalCap(view, round, ctx) {
    const { V: V0, q } = this.storeValue(view, round, ctx);
    const V = this.p.estNormal ? V0 * this.lenMult(view) : V0;
    const bal = view.me.balance;
    const avail = Math.max(0, bal - this.reserve(view, q));
    const wc = Math.max(this.p.wcFloor, 1 - this.p.wcPerBidder * Math.max(0, ctx.active - this.p.wcBidders));
    let cap = ctx.myOwned === 0
      ? Math.min((ctx.scarceRegime ? this.p.scarceFrac1 : this.p.store1Frac * wc) * V, this.p.store1CashFrac * avail)
      : Math.min((ctx.scarceRegime ? this.p.scarceFrac2 : this.p.store2Frac * wc) * V, avail);
    if (ctx.lowMode) cap = Math.min(cap, (ctx.myOwned === 0 ? this.p.lowFrac1 : this.p.lowFrac) * V);
    if (ctx.myOwned === 0 && (ctx.scarce || (ctx.scarceRegime && this.p.scarceMarket)) && ctx.market > 0) {
      const going = Math.min(ctx.market * this.p.marketMult + 1, this.p.marketVFrac * V);
      cap = Math.max(cap, Math.min(bal * (1 - this.p.panicReserveFrac), going));
    }
    if (ctx.panic) {
      // Escalating panic: start at a margin over the latest closing prices, +50% per lost panic round; the full
      // balance (minus a minimal reserve) on the last round.
      const full = bal * (1 - this.p.panicReserveFrac);
      const base = Math.max(cap, ctx.lastClose * this.p.panicMult + 1, this.p.panicVFrac * V);
      const esc = base * (1 + this.p.panicEscalate * ctx.panicLosses);
      cap = ctx.roundsLeft <= this.p.finalFullRounds ? full : Math.max(cap, Math.min(full, esc));
    }
    // Bankroll guard: keep the floor plus one supply cycle for every store we will own (panic: reduced liquidity;
    // storeless on the very last round: floor only).
    const stores = ctx.myOwned + 1;
    let liq = stores * q * Math.min(this.planDuration(view), this.p.liqTicks) * this.effPrice(view, q * stores) * this.p.liqCycles;
    if (ctx.panic) liq = ctx.roundsLeft <= 1 ? 0 : liq * this.p.panicLiqMult;
    cap = Math.min(cap, bal - this.floor(view) - liq);
    const maxBid = view.auctionSettings?.maxBid ?? Infinity;
    return { cap: Math.floor(Math.max(0, Math.min(cap, bal, maxBid))), V };
  }

  onAuction(view) {
    const out = [];
    // Protective price on owned stores: reservation price → zero willing demand until stock arrives.
    for (const s of view.myStores) {
      if (s.price == null) out.push({ type: 'price', storeId: s.id, price: Math.ceil(view.reservationPrice) });
    }
    const a = view.auction;
    if (!a.open.length) return out;
    const ctx = this.auctionContext(view);
    if (this.p.adaptive) {
      for (const r of a.open) if (!this.openV.has(r.roundId)) this.openV.set(r.roundId, this.storeValue(view, r, ctx).V);
    }
    const me = view.me.name;
    const free = ctx.cap - ctx.myOwned;
    if (free <= 0) return out;
    const allowedLeads = free + (a.open.length > 1 ? this.p.parallelExtra : 0);
    if (a.myLeads.length >= allowedLeads) return out;
    if (a.inFlight || view.now < a.canBidAt) return out;

    const minBid = view.auctionSettings?.minBid ?? 1;
    const cooldown = view.auctionSettings?.bidCooldownMs ?? 500;
    const rtt = a.rttMs ?? 50;
    const cands = [];
    for (const r of a.open) {
      if (r.leader === me || a.myLeads.includes(r.roundId) || r.msLeft <= 0) continue;
      const { cap, V } = this.bidCap(view, r, ctx);
      if (cap <= r.highBid || cap < minBid) continue;
      cands.push({ r, cap, V, surplus: V - Math.max(r.highBid + 1, minBid) });
    }
    cands.sort((x, y) => y.surplus - x.surplus || x.r.roundId - y.r.roundId);
    const window = Math.max(this.p.snipeMinMs, rtt / 2 + this.p.snipeBaseMs + this.p.snipePerBidderMs * ctx.active);
    for (let rank = 0; rank < cands.length; rank++) {
      const { r, cap, V } = cands[rank];
      // Parallel rounds close together: stagger final shots by preference so the cooldown allows several.
      const w = window + rank * (cooldown + rtt + 30);
      if (r.msLeft <= w) {
        const amount = this.p.shade && !ctx.snipers && !ctx.panic
          ? Math.min(cap, Math.max(r.highBid + 1, Math.ceil(r.highBid * (1 + this.p.shadePct)) + this.p.shadeAdd))
          : cap;
        out.push({ type: 'bid', roundId: r.roundId, amount });
        if (Array.isArray(this.p.debug)) this.p.debug.push({ ev: 'bid', closed: a.closed.length, amount, V, cap, recentRho: ctx.recentRho, surplus: ctx.structSurplus });
        return out;
      }
      // Cheap probe: wins uncontested rounds for ~1. Never in a sniper field (a late rival bid over our probe
      // would lock us out of our own final shot).
      if (((ctx.lowMode && !ctx.snipers) || (ctx.panic && !ctx.snipers)) && r.msLeft > this.p.probeMs && !this.probed.has(r.roundId)) {
        const amount = Math.max(minBid, r.highBid + 1);
        if (amount <= Math.min(cap, Math.max(minBid, this.p.lowFrac * V))) {
          this.probed.add(r.roundId);
          out.push({ type: 'bid', roundId: r.roundId, amount });
          return out;
        }
      }
    }
    return out;
  }

  // ================================================================== playing
  unitCost(p, d) {
    if (this.p.planCancel && d >= 3) return (p * (d - 1.6)) / (d - 2);
    return (p * d) / Math.max(1, d - 1);
  }

  basePrice(view, pools, uCost) {
    const R = view.reservationPrice;
    return Math.max(Math.ceil(uCost), Math.min(Math.ceil(R) - 1, profitMaxPrice(pools, uCost, R)));
  }

  /** Long-game price goal for tick t+1 (before the stock-clearing floor). Port of raider-pro raidPrice(). */
  raidPrice(view, store, Pstar, u, t, T, d) {
    const p = this.p;
    let st = this.raidState.get(store.id);
    if (!st) this.raidState.set(store.id, (st = { dominant: false, last: null }));
    const rem = T - (t + 1);
    let lone = true;
    let maxRival = 0;
    for (const zid of store.zoneIds) {
      const zone = view.zones.find((z) => z.id === zid);
      if (!zone) continue;
      for (const sid of zone.storeIds) {
        const s = view.stores.find((x) => x.id === sid);
        if (!s || !s.owner || s.owner === view.me.name) continue;
        lone = false;
        if (s.rating > maxRival) maxRival = s.rating;
      }
    }
    const my = store.rating;
    if (st.dominant) {
      if (maxRival > p.domRivalExit || my < p.domMyExit) st.dominant = false;
    } else if (!lone && my >= p.domMyRating && maxRival <= p.domRivalEnter) st.dominant = true;

    let target = Pstar;
    if (!lone && rem >= p.endStatic) {
      if (st.dominant) target = Pstar - p.holdCut;
      else target = Math.round(Pstar - p.raidDepth * (Pstar - u) * Math.min(1, rem / p.raidHorizon));
      target = Math.max(Math.ceil(u), target);
    }
    // Ramp price rises over ~one contract duration so the chain (sized for the lower price) can unwind.
    if (st.last != null && target > st.last) {
      const step = Math.max(1, Math.ceil((p.raidDepth * (Pstar - u)) / Math.max(1, d)));
      target = Math.min(target, st.last + step);
    }
    st.last = target;
    return target;
  }

  onTick(view) {
    const out = [];
    const t = view.tick;
    const T = this.gameTicks(view);
    const R = view.reservationPrice;
    const pmin = view.minSupplierPrice;
    const dPlan = this.planDuration(view);
    const keepFrac = 1 - (view.config.cancelPenalty ?? 0.2);
    const live = view.contracts.filter((c) => c.status === 'ACTIVE' || c.status === 'QUEUED');
    const cancelled = new Set();
    const resource = new Set(); // stores whose next order should be re-sourced at list+1
    let cash = view.me.balance - this.floor(view); // bankroll guard: contracts never take cash below the floor

    const cancel = (c, refund) => {
      out.push({ type: 'cancel', contractId: c.id });
      cancelled.add(c.id);
      cash += refund;
    };

    // 1) QUEUED contracts that missed activation: capacity is contested → recover 80% and re-source elsewhere.
    for (const c of live) {
      if (c.status !== 'QUEUED') continue;
      const submitted = c.endTick - c.durationTicks;
      if (t >= submitted + this.p.queuedCancelAfter) {
        cancel(c, keepFrac * c.offeredPrice * c.quantityPerTick * c.durationTicks);
        this.badSuppliers.set(c.supplierId, t + this.p.badSupplierTicks);
        resource.add(c.storeId);
      }
    }

    const supplierLoad = new Map(view.suppliers.map((s) => [s.id, s.used]));
    const uCost = this.unitCost(pmin, dPlan);
    const finalFloor = Math.ceil((R + pmin) / 2);
    const lastTick = t + 1 >= T;
    const remaining = (c, tick) => Math.max(0, c.durationTicks - (tick - c.startTick));
    const deliversNext = (c) => c.status === 'ACTIVE' && c.startTick != null && c.startTick <= t && t + 1 <= c.endTick;
    const plannedDeliv = (c, u) => {
      const start = c.startTick ?? t + 1;
      let last = c.endTick;
      if (this.p.planCancel && c.endTick > t + 1 && c.endTick <= T - this.p.planCancelMargin) last = c.endTick - 1;
      return start < u && u <= last ? c.quantityPerTick : 0;
    };

    const long = this.p.raid && T >= this.p.raidMinTicks;
    let storesLeft = view.myStores.length;
    for (const store of view.myStores) {
      const budget = long ? cash / Math.max(1, storesLeft) : Infinity; // long games: share cash across stores
      storesLeft--;
      const pools = demandPools(view, store);
      const baseP = this.basePrice(view, pools, uCost);
      const goal = long ? this.raidPrice(view, store, baseP, uCost, t, T, dPlan) : baseP;
      const sellP = lastTick ? finalFloor : goal;
      const wantNext = willingDemand(pools, sellP, R);
      const mine = live.filter((c) => c.storeId === store.id && !cancelled.has(c.id));
      const room = Math.max(0, store.shelfCapacity - store.stock);

      // 2) Pre-expiry cancel only when the delivery at t+1 is worth less than the refund we forgo by keeping it.
      const cands = mine.filter((c) => deliversNext(c) && (c.endTick === t + 1 || lastTick));
      cands.sort((x, y) => y.offeredPrice - x.offeredPrice);
      for (const c of cands) {
        const refundNow = keepFrac * c.offeredPrice * c.quantityPerTick * remaining(c, t);
        const refundLater = c.endTick <= t + 1 ? 0 : keepFrac * c.offeredPrice * c.quantityPerTick * remaining(c, t + 1);
        const gain = refundNow - refundLater;
        let others = 0;
        for (const k of mine) if (k !== c && !cancelled.has(k.id) && deliversNext(k)) others += k.quantityPerTick;
        const availWithout = store.stock + Math.min(others, room);
        const needed = Math.max(0, wantNext - availWithout);
        const delivered = Math.min(c.quantityPerTick, Math.max(0, room - others));
        const keepValue = Math.min(needed, delivered) * sellP + Math.max(0, delivered - needed) * pmin;
        if (gain > keepValue) cancel(c, refundNow);
      }
      const kept = mine.filter((c) => !cancelled.has(c.id));

      // 3) Price for tick t+1: clear what we will have; never dump below ⌈(R+p_min)/2⌉ on the last tick.
      let delivNext = 0;
      for (const c of kept) if (deliversNext(c)) delivNext += c.quantityPerTick;
      const availNext = store.stock + Math.min(delivNext, room);
      let price;
      if (availNext <= 0) price = Math.ceil(R); // nothing to sell → zero willing demand → no stockout penalty
      else price = Math.max(sellP, clearingPrice(pools, availNext, R));
      out.push({ type: 'price', storeId: store.id, price });

      // 4) Supply: the earliest tick a new contract can deliver is t+2; never run past T.
      const u = t + 2;
      if (u > T) continue;
      const d = Math.min(dPlan, T - t);
      if (d < 2) continue;
      const soldNext = Math.min(availNext, willingDemand(pools, price, R));
      const stockAtU = Math.max(0, availNext - soldNext);
      let wantU = willingDemand(pools, u >= T ? finalFloor : goal, R);
      if (long) wantU = Math.min(store.shelfCapacity, wantU);
      let delivU = 0;
      for (const c of kept) delivU += plannedDeliv(c, u);
      const need = Math.ceil(wantU * this.p.supplyBuffer) - delivU - Math.max(0, stockAtU - Math.ceil(wantU * 0.1));
      let qty = Math.min(need, store.shelfCapacity - stockAtU - delivU);
      if (qty < Math.max(this.p.minOrder, wantU * 0.05)) continue;

      const orders = this.pickOrders(view, qty, supplierLoad, t, resource.has(store.id));
      let lim = Math.min(cash, budget);
      let dd = d;
      let perTick = 0;
      for (const o of orders) perTick += o.offer * o.q;
      if (long && perTick * dd > lim && perTick > 0) {
        // Short on cash: keep the volume (the raid needs it) and shorten the chain link first.
        dd = Math.max(Math.min(d, this.p.minDuration), Math.min(d, Math.floor(lim / perTick)));
      }
      const cost = perTick * dd;
      if (cost > lim && cost > 0) {
        const scale = lim / cost;
        for (const o of orders) o.q = Math.floor(o.q * scale);
      }
      for (const o of orders) {
        if (o.q < this.p.minOrder) continue;
        const c = o.offer * o.q * dd;
        if (c > lim) continue;
        cash -= c;
        lim -= c;
        supplierLoad.set(o.id, (supplierLoad.get(o.id) ?? 0) + o.q);
        out.push({ type: 'contract', supplierId: o.id, storeId: store.id, quantityPerTick: o.q, offeredPrice: o.offer, durationTicks: dd });
      }
    }
    return out;
  }

  /** Orders for `qty` units/tick: cheapest effective offer first; split at tick 0; activation premium when contested. */
  pickOrders(view, qty, load, t, resource) {
    const sups = view.suppliers;
    if (!sups.length) return [];
    let cands = sups
      .filter((s) => (this.badSuppliers.get(s.id) ?? -1) <= t)
      .map((s) => ({ id: s.id, price: s.price, rem: s.capacity - (load.get(s.id) ?? s.used) }))
      .filter((c) => c.rem >= this.p.minOrder);
    if (!cands.length) {
      cands = sups.map((s) => ({ id: s.id, price: s.price, rem: s.capacity - (load.get(s.id) ?? s.used) }))
        .filter((c) => c.rem >= this.p.minOrder);
    }
    if (!cands.length) return [];
    const prices = [...new Set(sups.map((s) => s.price))].sort((x, y) => x - y);
    const premiumFor = (c, q) => {
      if (resource) return 1;
      if (t !== 0 && c.rem >= 2 * q) return 0;
      const next = prices.find((p) => p > c.price);
      const x = next == null ? this.p.premiumMax : Math.min(this.p.premiumMax, next - c.price - 1);
      return Math.max(0, x);
    };
    // Effective cost: list + premium, tie → more free capacity.
    cands.sort((x, y) => x.price - y.price || y.rem - x.rem);
    const split = t === 0 ? Math.max(1, this.p.splitChunks) : 1;
    const pool = split > 1 ? cands.filter((c) => c.price <= cands[0].price + this.p.splitGap).slice(0, split) : [];
    const orders = [];
    let left = qty;
    if (pool.length > 1) {
      const chunk = Math.ceil(qty / pool.length);
      for (const c of pool) {
        const q = Math.min(left, chunk, c.rem);
        if (q < this.p.minOrder) continue;
        orders.push({ id: c.id, offer: c.price + premiumFor(c, q), q });
        left -= q;
      }
    }
    for (const c of cands) {
      if (left < this.p.minOrder) break;
      if (orders.some((o) => o.id === c.id)) continue;
      const q = Math.min(left, c.rem);
      if (q < this.p.minOrder) continue;
      orders.push({ id: c.id, offer: c.price + premiumFor(c, q), q });
      left -= q;
    }
    return orders;
  }
}
