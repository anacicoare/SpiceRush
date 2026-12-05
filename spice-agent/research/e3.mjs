// Price curve by round index + customers share of v3's stores vs leftovers.
import { runGame } from '/Users/razvanpopa/Projects/SpiceRush/spice-agent/sim/game.mjs';
import { compMap } from './comp.mjs';
import Rec, { REC } from './rec.mjs';
const [, , S = '10', TK = '50', P = '20'] = process.argv;
const field = ['economist-v3', 'economist-v2', 'raider-pro', 'early-jumper', 'whale', 'sniper', 'raider', 'copycat', 'sloppy', 'hoarder', 'baseline', 'economist'];
const n = Number(P); const buckets = {}; const sharesMine = [], sharesOwned = [], sharesLeft = []; let noBids = 0, total = 0;
for (let seed = 1; seed <= Number(S); seed++) {
  const seat = seed % n;
  const lineup = Array.from({ length: n }, (_, i) => i === seat ? { strategy: 'economist-v3', factory: (p) => new Rec(p), params: {} } : { strategy: field[(i + seed) % field.length], params: {} });
  const m = compMap(seed, n);
  runGame({ map: m, lineup, seed, rules: { playingTicks: Number(TK) } });
  const rec = REC.at(-1);
  const closed = rec.closed.sort((a, b) => a.roundId - b.roundId);
  closed.forEach((r, i) => { const b = Math.floor(10 * i / closed.length); (buckets[b] ??= []).push(r.leader ? r.highBid : 0); total++; if (!r.leader) noBids++; });
  const owned = new Set(rec.stores.filter((s) => s.owner).map((s) => s.id));
  const share = (sid, own) => m.zones.filter((z) => z.storeIds.includes(sid)).reduce((a, z) => a + z.population / Math.max(1, z.storeIds.filter((s) => own.has(s)).length), 0);
  for (const s of rec.stores) {
    if (s.owner === rec.me) sharesMine.push(share(s.id, owned));
    else if (s.owner) sharesOwned.push(share(s.id, owned));
    else { const o2 = new Set(owned); o2.add(s.id); sharesLeft.push(share(s.id, o2)); }
  }
}
const mean = (x) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length);
const med = (x) => { const s = [...x].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
console.log('closing price by auction decile (mean, median, %unsold):');
for (const [b, xs] of Object.entries(buckets)) console.log(' decile', b, Math.round(mean(xs)), med(xs), (100 * xs.filter((x) => !x).length / xs.length).toFixed(0) + '%');
console.log('unsold rounds', noBids, '/', total);
console.log('customers/store: v3 mean', Math.round(mean(sharesMine)), 'rivals mean', Math.round(mean(sharesOwned)), 'leftover-if-bought mean', Math.round(mean(sharesLeft)), 'p90', [...sharesLeft].sort((a, b) => a - b)[Math.floor(.9 * sharesLeft.length)]);
