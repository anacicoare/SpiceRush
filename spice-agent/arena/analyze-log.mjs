#!/usr/bin/env node
// Summarize one game from the server log (default /tmp/spice-server.log).
//
//   node arena/analyze-log.mjs [--game ID (default: latest)] [--log /tmp/spice-server.log] [--json]
//
// Per team: bids, contracts submitted/cancelled, units ordered, prepaid spend, expected deliveries (assuming
// activation the tick after submit), rejections grouped by message, first contract vs PLAYING start.
// Per game: per-tick deliveredUnits vs expected (shortfall = shelf overflow or delayed/failed activation).

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const LINE = /^(\d\d):(\d\d):(\d\d)\.(\d{3}) \[game=(\S+) tick=(\d+) team=(.*?) request=(\S*)\] (\w+)\s+(\S+) - (.*)$/;

export function parseLine(line) {
  const m = LINE.exec(line);
  if (!m) return null;
  return {
    ms: ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4],
    time: `${m[1]}:${m[2]}:${m[3]}.${m[4]}`,
    game: m[5], tick: +m[6], team: m[7], level: m[9], logger: m[10], msg: m[11],
  };
}

const kv = (msg) => Object.fromEntries([...msg.matchAll(/(\w+)=(\S+)/g)].map((x) => [x[1], x[2]]));

export function latestGameId(text) {
  let id = null;
  for (const m of text.matchAll(/game (?:created|published|auction started): id=(\d+)/g)) id = m[1];
  return id;
}

export function analyzeLog(text, gameId) {
  gameId = String(gameId ?? latestGameId(text));
  const teams = new Map();
  const team = (name) => {
    if (!teams.has(name)) {
      teams.set(name, {
        team: name, bids: 0, contracts: 0, cancels: 0, unitsOrdered: 0, spend: 0, refundEst: 0, expectedUnits: 0,
        firstContractTick: null, firstContractMs: null, rejections: {}, http4xx: 0,
      });
    }
    return teams.get(name);
  };
  const contracts = new Map();
  const ticks = new Map();
  let playingAt = null; let finishedAt = null; let finishReason = null; let auctionAt = null;
  for (const line of text.split('\n')) {
    const e = parseLine(line);
    if (!e || e.game !== gameId) continue;
    const { msg } = e;
    if (msg.startsWith('game auction started')) auctionAt = e;
    else if (msg.startsWith('all auction rounds closed')) playingAt = e;
    else if (msg.includes('-> FINISHED')) { finishedAt = e; finishReason = kv(msg).reason; }
    else if (msg.startsWith('tick=') && msg.includes('deliveredUnits')) {
      const k = kv(msg);
      ticks.set(+k.tick, { tick: +k.tick, ms: e.ms, delivered: +k.deliveredUnits, activated: +k.activated, expired: +k.expired, sold: +k.sold, revenue: +k.revenue, expected: 0 });
    } else if (msg.startsWith('bid placed')) team(e.team).bids++;
    else if (msg.startsWith('contract submitted')) {
      const k = kv(msg);
      const c = { id: +k.id, team: e.team, tick: e.tick, ms: e.ms, qty: +k.qty, price: +k.price, dur: +k.dur, cancelTick: null };
      contracts.set(c.id, c);
      const t = team(e.team);
      t.contracts++; t.unitsOrdered += c.qty * c.dur; t.spend += c.qty * c.price * c.dur;
      if (t.firstContractMs == null) { t.firstContractMs = e.ms; t.firstContractTick = e.tick; }
    } else if (msg.startsWith('contract cancelled')) {
      const c = contracts.get(+kv(msg).id);
      if (c) c.cancelTick = e.tick;
      team(e.team).cancels++;
    } else if (e.level === 'WARN' && msg.startsWith('Resolved [')) {
      const reason = msg.replace(/^Resolved \[[\w.]*?(\w+): /, '$1: ').replace(/\]$/, '').replace(/\d+/g, 'N');
      const t = team(e.team);
      t.rejections[reason] = (t.rejections[reason] ?? 0) + 1;
    } else if (e.level === 'WARN' && /event=request\.4\d\d/.test(msg) && e.team && e.team !== 'game-loop') {
      team(e.team).http4xx++; // sampled (≤1 per 5 s per status), lower bound only
    }
  }
  // Expected deliveries: submitted during tick s → activated at s+1 → delivers s+2..endTick (= s+dur),
  // truncated by a cancellation during tick c (deliveries up to and including c).
  for (const c of contracts.values()) {
    const last = Math.min(c.tick + c.dur, c.cancelTick ?? Infinity);
    if (c.cancelTick != null) {
      // ACTIVE since s+1: refund 0.8 × p × q × (dur − elapsed); cancelled while QUEUED: 0.8 × full.
      const elapsed = c.cancelTick >= c.tick + 1 ? c.cancelTick - (c.tick + 1) : 0;
      team(c.team).refundEst += Math.round(0.8 * c.price * c.qty * Math.max(0, c.dur - elapsed));
    }
    for (let u = c.tick + 2; u <= last; u++) {
      const tk = ticks.get(u);
      if (!tk) continue;
      tk.expected += c.qty;
      team(c.team).expectedUnits += c.qty;
    }
  }
  const tickList = [...ticks.values()].sort((a, b) => a.tick - b.tick);
  const tick1 = ticks.get(1);
  const shortfallTicks = tickList.filter((t) => t.expected > t.delivered);
  const perTeam = [...teams.values()].filter((t) => t.team && t.team !== 'game-loop' && t.team !== 'admin').map((t) => ({
    ...t,
    firstContractAfterPlayingMs: t.firstContractMs != null && playingAt ? t.firstContractMs - playingAt.ms : null,
    firstContractBeforeTick1: t.firstContractMs != null && tick1 ? t.firstContractMs < tick1.ms : null,
  }));
  for (const t of perTeam) delete t.firstContractMs;
  return {
    gameId,
    auctionStart: auctionAt?.time ?? null,
    playingStart: playingAt?.time ?? null,
    auctionSeconds: auctionAt && playingAt ? (playingAt.ms - auctionAt.ms) / 1000 : null,
    tick1AfterPlayingMs: tick1 && playingAt ? tick1.ms - playingAt.ms : null,
    finished: finishedAt?.time ?? null,
    finishReason,
    ticks: tickList.length,
    totals: tickList.reduce((a, t) => ({ delivered: a.delivered + t.delivered, expected: a.expected + t.expected, sold: a.sold + t.sold, revenue: a.revenue + t.revenue }), { delivered: 0, expected: 0, sold: 0, revenue: 0 }),
    shortfall: { ticks: shortfallTicks.length, units: shortfallTicks.reduce((a, t) => a + t.expected - t.delivered, 0), detail: shortfallTicks.map((t) => `t${t.tick}:${t.expected}->${t.delivered}`) },
    teams: perTeam,
  };
}

export function printReport(r, out = console.log) {
  out(`game ${r.gameId}: auction ${r.auctionSeconds ?? '?'} s, PLAYING ${r.playingStart} → tick1 +${r.tick1AfterPlayingMs} ms, ${r.ticks} ticks, finished ${r.finished} (${r.finishReason})`);
  out(`  delivered ${r.totals.delivered} / expected ${r.totals.expected} units (shortfall ${r.shortfall.units} over ${r.shortfall.ticks} ticks: ${r.shortfall.detail.slice(0, 12).join(' ')}${r.shortfall.detail.length > 12 ? ' …' : ''}); sold ${r.totals.sold}; revenue ${r.totals.revenue}`);
  console.table(r.teams.map((t) => ({
    team: t.team, bids: t.bids, contracts: t.contracts, cancels: t.cancels, unitsOrdered: t.unitsOrdered, expectedUnits: t.expectedUnits,
    spend: t.spend, refund: t.refundEst, 'net/unit': t.expectedUnits ? Math.round(((t.spend - t.refundEst) / t.expectedUnits) * 10) / 10 : null,
    firstTick: t.firstContractTick, 'first+ms': t.firstContractAfterPlayingMs, beforeT1: t.firstContractBeforeTick1,
    rejects: Object.values(t.rejections).reduce((a, b) => a + b, 0),
  })));
  for (const t of r.teams) {
    const rej = Object.entries(t.rejections);
    if (rej.length) out(`  ${t.team} rejections: ${rej.map(([k, v]) => `${v}× ${k}`).join(' | ')}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({ options: { game: { type: 'string' }, log: { type: 'string', default: '/tmp/spice-server.log' }, json: { type: 'boolean', default: false } } });
  const text = fs.readFileSync(a.log, 'utf8');
  const r = analyzeLog(text, a.game);
  if (a.json) console.log(JSON.stringify(r, null, 2)); else printReport(r);
}
