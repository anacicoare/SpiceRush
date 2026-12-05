// Hard loss rules (bankruptcy, DNQ), random field, and parallel-runner determinism.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../sim/engine.mjs';
import { runGame } from '../sim/game.mjs';
import { loadMap } from '../sim/maps.mjs';
import { runJobs } from '../sim/parallel.mjs';
import { randomField, FIELD_POOL } from '../sim/field.mjs';
import { createStrategy } from '../src/strategies/index.mjs';

function oneStoreEngine(rules = {}) {
  const map = {
    name: 'test',
    zones: [{ id: 1, name: 'Z1', population: 200, storeIds: [1] }],
    stores: [{ id: 1, name: 'S1', shelfCapacity: 500 }],
    suppliers: [{ id: 1, name: 'Sup', price: 20, capacity: 1000 }],
  };
  const e = new Engine(map, ['T0'], { playingTicks: 50, ...rules });
  e.stores[0].owner = 0;
  e.startPlaying();
  return e;
}

test('bankruptcy: contract spending the balance to exactly 0 → BANKRUPT, every further request rejected', () => {
  const e = oneStoreEngine();
  // 1000 × 20 × 5 = 100,000 = the whole starting balance
  const r = e.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: 1000, offeredPrice: 20, durationTicks: 5 });
  assert.ok(r.ok, r.error);
  const t = e.teams[0];
  assert.equal(t.balance, 0);
  assert.equal(t.bankrupt, true);
  assert.equal(t.bankruptTick, 0);
  assert.equal(e.setPrice(0, 1, 30).code, 'BANKRUPT');
  assert.equal(e.setPrice(0, 1, 30).status, 403);
  assert.equal(e.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: 1, offeredPrice: 20, durationTicks: 1 }).code, 'BANKRUPT');
  assert.equal(e.cancelContract(0, r.contract.id).code, 'BANKRUPT');
  e.step(); // revenue later never clears the flag
  assert.equal(t.bankrupt, true);

  const legacy = oneStoreEngine({ legacy: true });
  legacy.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: 1000, offeredPrice: 20, durationTicks: 5 });
  assert.equal(legacy.teams[0].bankrupt, false);
  assert.ok(legacy.setPrice(0, 1, 30).ok);
});

/** Wins one store for 1 credit, then spends its whole balance on a single contract at tick 0. */
class AllIn {
  onAuction(v) {
    if (v.myStores.length || v.auction.myLeads.length) return [];
    const r = v.auction.open.find((x) => x.leader == null);
    return r ? [{ type: 'bid', roundId: r.roundId, amount: 1 }] : [];
  }
  onTick(v) {
    const s = v.myStores[0];
    if (v.tick === 0) {
      return [{ type: 'contract', supplierId: v.suppliers[0].id, storeId: s.id, quantityPerTick: 1, offeredPrice: v.me.balance, durationTicks: 1 }];
    }
    return [{ type: 'price', storeId: s.id, price: 30 + v.tick }];
  }
}
class NoBid { onAuction() { return []; } onTick() { return []; } }

const tinyGame = (lineup, rules = {}) => runGame({
  map: loadMap('default'), seed: 5, rules: { playingTicks: 8, ...rules }, auction: { roundDurationSeconds: 1 }, lineup,
});

test('bankrupt team scores 0 in results (rawScore kept), later actions rejected', () => {
  const g = tinyGame([{ strategy: 'allin', factory: () => new AllIn() }, { strategy: 'economist' }]);
  const r = g.results[0];
  assert.ok(r.storesWon >= 1);
  assert.equal(r.bankrupt, true);
  assert.equal(r.bankruptTick, 0);
  assert.equal(r.bankruptPhase, 'PLAYING');
  assert.equal(r.lost, true);
  assert.equal(r.score, 0);
  assert.equal(r.balance, 0);
  assert.ok(r.rejects >= 7, `rejects ${r.rejects}`); // every later price change is rejected
  assert.equal(r.rank, 2);
  assert.equal(g.results[1].bankrupt, false);
});

test('DNQ: storeless team has effective score 0, rawScore kept; legacy rules keep the raw score', () => {
  const lineup = [{ strategy: 'nobid', factory: () => new NoBid() }, { strategy: 'economist' }];
  const r = tinyGame(lineup).results[0];
  assert.equal(r.storesWon, 0);
  assert.equal(r.dnq, true);
  assert.equal(r.lost, true);
  assert.equal(r.bankrupt, false);
  assert.equal(r.score, 0);
  assert.equal(r.rawScore, 100000);
  const l = tinyGame(lineup, { legacy: true }).results[0];
  assert.equal(l.dnq, true);
  assert.equal(l.lost, false);
  assert.equal(l.score, 100000);
});

test('randomField: deterministic, pool archetypes, numeric params jittered within ±30%', () => {
  const f = randomField(30, 11);
  assert.equal(f.length, 30);
  assert.deepEqual(randomField(30, 11), f);
  assert.notDeepEqual(randomField(30, 12), f);
  for (const o of f) {
    assert.ok(FIELD_POOL.includes(o.strategy));
    const d = createStrategy(o.strategy).p ?? {};
    for (const [k, v] of Object.entries(o.params)) {
      assert.equal(typeof d[k], 'number', `${o.strategy}.${k}`);
      assert.ok(Math.abs(v - d[k]) <= Math.abs(d[k]) * 0.3 + 0.5, `${o.strategy}.${k}: ${d[k]} → ${v}`);
    }
  }
});

test('parallel runner is bit-identical to in-process', async () => {
  const jobs = [1, 2, 3, 4].map((seed) => ({
    mapKind: seed % 2 ? 'default' : 'random', seed, rules: { playingTicks: 10 }, auction: { roundDurationSeconds: 1 },
    lineup: [{ strategy: 'economist-v3', params: {} }, { strategy: 'baseline', params: {} }, ...randomField(4, seed)],
  }));
  const strip = (games) => games.map(({ timing, ...g }) => g);
  const serial = strip(await runJobs(jobs, { workers: 1 }));
  const parallel = strip(await runJobs(jobs, { workers: 3 }));
  assert.deepEqual(parallel, serial);
});
