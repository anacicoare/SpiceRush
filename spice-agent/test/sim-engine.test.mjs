// Hand-computed engine cases (GAME_MANUAL.md worked examples + Java source rules).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, allocateStock, refundValue, jround, javaSum } from '../sim/engine.mjs';
import { runGame } from '../sim/game.mjs';
import { loadMap, randomMap } from '../sim/maps.mjs';

function makeEngine({ population = 200, stores = 2, supplierPrice = 20, capacity = 1000, playingTicks = 50, zones } = {}) {
  const map = {
    name: 'test',
    zones: zones ?? [{ id: 1, name: 'Z1', population, storeIds: Array.from({ length: stores }, (_, i) => i + 1) }],
    stores: Array.from({ length: stores }, (_, i) => ({ id: i + 1, name: `S${i + 1}`, shelfCapacity: 500 })),
    suppliers: [{ id: 1, name: 'Sup', price: supplierPrice, capacity }],
  };
  const e = new Engine(map, Array.from({ length: stores }, (_, i) => `T${i}`), { playingTicks });
  e.stores.forEach((s, i) => { s.owner = i; });
  e.startPlaying();
  return e;
}

test('Java Math.round semantics and compensated sum', () => {
  assert.equal(jround(2.5), 3);
  assert.equal(jround(-2.5), -2);
  assert.equal(jround(-0.5), 0);
  assert.equal(javaSum([3, 3]), 6);
  assert.equal(javaSum([0.1, 0.2, 0.3]), 0.6); // naive JS sum gives 0.6000000000000001
});

test('manual worked rating example: 3.013889 / 2.981778', () => {
  const e = makeEngine({ population: 200, supplierPrice: 20 });
  const [a, b] = e.stores;
  a.price = 20; a.stock = 80; a.hasInventory = true;
  b.price = 40; b.stock = 50; b.hasInventory = true;
  e.tick = 1;
  e.simulateShopping();
  assert.equal(a.last.demandPool, 150);
  assert.equal(a.last.willing, 100);
  assert.equal(b.last.willing, 50);
  assert.equal(a.last.sold, 80);
  assert.equal(b.last.sold, 50);
  assert.equal(e.teams[0].balance - e.rules.startingBalance, 1600);
  assert.equal(e.teams[1].balance - e.rules.startingBalance, 2000);
  assert.ok(Math.abs(a.rating - 3.013889) < 1e-6, `A rating ${a.rating}`);
  assert.ok(Math.abs(b.rating - 2.981778) < 1e-6, `B rating ${b.rating}`);
});

test('no price set → sells at 0, full demand, no revenue', () => {
  const e = makeEngine({ stores: 1 });
  const [s] = e.stores;
  s.stock = 100; s.hasInventory = true;
  e.simulateShopping();
  assert.equal(s.last.willing, 300); // lone store takes the whole zone: 200 × 1.5
  assert.equal(s.last.sold, 100);
  assert.equal(e.teams[0].totalRevenue, 0);
  // 100/300 < 0.8 → −(0.8 − 1/3) × 0.05
  assert.ok(Math.abs(s.rating - (3 - (0.8 - 100 / 300) * 0.05)) < 1e-12);
});

test('shared-shelf allocation: 7 units over demands 40/60 → 3/4; ties to lower index', () => {
  assert.deepEqual(allocateStock(7, [40, 60]), [3, 4]);
  assert.deepEqual(allocateStock(1, [5, 5]), [1, 0]);
  assert.deepEqual(allocateStock(100, [40, 60]), [40, 60]);
  assert.deepEqual(allocateStock(0, [40, 60]), [0, 0]);

  // Same through the engine: one store serving two zones with willing demand 40 and 60.
  const e = makeEngine({
    stores: 1,
    zones: [{ id: 1, name: 'A', population: 40, storeIds: [1] }, { id: 2, name: 'B', population: 60, storeIds: [1] }],
  });
  const [s] = e.stores;
  s.price = 30; // reservation 60 → fraction 0.5 → pools 60/90 → willing 30/45
  s.stock = 7; s.hasInventory = true;
  e.simulateShopping();
  assert.equal(s.last.willing, 75);
  assert.equal(s.last.sold, 7);
  // 7 × 30/75 = 2.8 → 2 (+1 by remainder 0.8 > 0.2) ; 7 × 45/75 = 4.2 → 4
  assert.equal(e.teams[0].totalRevenue, 7 * 30);
});

test('contract timing + refund example: cancel after tick 13 refunds 1,200', () => {
  const e = makeEngine({ stores: 1, supplierPrice: 50, playingTicks: 100 });
  const [s] = e.stores;
  s.price = 1000; // above reservation → nobody buys, stock accumulates
  for (let t = 0; t < 10; t++) e.step();
  const before = e.teams[0].balance;
  const r = e.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: 10, offeredPrice: 50, durationTicks: 5 });
  assert.ok(r.ok, r.error);
  const c = r.contract;
  assert.equal(e.teams[0].balance, before - 2500);
  assert.equal(c.endTick, 15);
  e.step(); // tick 11: activation
  assert.equal(c.status, 'ACTIVE');
  assert.equal(c.startTick, 11);
  assert.equal(s.stock, 0);
  e.step(); e.step(); // ticks 12, 13: deliveries
  assert.equal(s.stock, 20);
  assert.equal(refundValue(c, 13, 20), 1200);
  assert.equal(e.score(0), e.teams[0].balance + 20 * 50 + 1200);
  const x = e.cancelContract(0, c.id);
  assert.ok(x.ok);
  assert.equal(x.refund, 1200);
  assert.equal(e.suppliers[0].used, 0);
});

test('uncancelled contract delivers ticks 12–15 then expires; QUEUED refund is 80%', () => {
  const e = makeEngine({ stores: 1, supplierPrice: 50, playingTicks: 100 });
  const [s] = e.stores;
  s.price = 1000;
  for (let t = 0; t < 10; t++) e.step();
  const c = e.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: 10, offeredPrice: 50, durationTicks: 5 }).contract;
  assert.equal(refundValue(c, 10, 20), 2000);
  for (let t = 11; t <= 15; t++) e.step();
  assert.equal(s.stock, 40);
  assert.equal(c.status, 'EXPIRED');
  assert.equal(e.suppliers[0].used, 0);
  // duration 1 always expires before it can activate
  const d1 = e.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: 10, offeredPrice: 50, durationTicks: 1 }).contract;
  e.step();
  assert.equal(d1.status, 'EXPIRED');
  assert.equal(d1.startTick, null);
});

test('queue activation: offeredPrice DESC, stable ties, must fully fit (skips, does not stop)', () => {
  const e = makeEngine({ stores: 1, supplierPrice: 20, capacity: 100, playingTicks: 50 });
  const sub = (q, p) => e.submitContract(0, { supplierId: 1, storeId: 1, quantityPerTick: q, offeredPrice: p, durationTicks: 5 }).contract;
  const A = sub(60, 20);
  const B = sub(50, 25);
  const C = sub(40, 20);
  const D = sub(30, 20); // same price as A and C, submitted later → considered after C
  e.step();
  assert.equal(B.status, 'ACTIVE');  // 25 first: used 50
  assert.equal(A.status, 'QUEUED');  // 60 > 50 remaining → skipped
  assert.equal(C.status, 'ACTIVE');  // 40 fits: used 90
  assert.equal(D.status, 'QUEUED');  // 30 > 10 remaining
  assert.equal(e.suppliers[0].used, 90);
  e.cancelContract(0, B.id); // releases 50 immediately
  e.step();
  assert.equal(A.status, 'ACTIVE'); // 60 ≤ 60 remaining (A before D: equal price, earlier submission)
  assert.equal(D.status, 'QUEUED');
});

test('contract validation mirrors ContractService', () => {
  const e = makeEngine({ stores: 2, supplierPrice: 20, capacity: 100, playingTicks: 50 });
  const base = { supplierId: 1, storeId: 1, quantityPerTick: 10, offeredPrice: 20, durationTicks: 5 };
  assert.match(e.submitContract(0, { ...base, durationTicks: 6 }).error, /limit of 5 ticks/);
  assert.match(e.submitContract(0, { ...base, offeredPrice: 19 }).error, /listed price of 20/);
  assert.match(e.submitContract(0, { ...base, quantityPerTick: 101 }).error, /capacity of 100/);
  assert.match(e.submitContract(0, { ...base, storeId: 2 }).error, /does not own/);
  assert.match(e.submitContract(0, { ...base, quantityPerTick: 100, offeredPrice: 1000 }).error, /Insufficient balance/);
  const e20 = makeEngine({ playingTicks: 20 });
  assert.equal(e20.maxContractDuration, 2);
  const e5 = makeEngine({ playingTicks: 5 });
  assert.equal(e5.maxContractDuration, 1);
});

test('maps: default conversion + random variants are valid', () => {
  const m = loadMap('default');
  assert.equal(m.zones.length, 8);
  assert.equal(m.stores.length, 24);
  assert.equal(m.suppliers.length, 7);
  const e = new Engine(m, ['a']);
  assert.ok(Math.abs(e.avgSupplierPrice - 153 / 7) < 1e-12);
  assert.equal(e.minSupplierPrice, 18);
  for (let seed = 1; seed <= 50; seed++) {
    const r = randomMap(seed);
    assert.ok(r.zones.length >= 6 && r.zones.length <= 12);
    assert.ok(r.stores.length >= 12 && r.stores.length <= 32);
    assert.ok(r.suppliers.length >= 4 && r.suppliers.length <= 9);
    for (const z of r.zones) assert.ok(z.storeIds.length >= 2, `zone ${z.id} has ${z.storeIds.length} stores`);
    for (const s of r.stores) {
      const n = r.zones.filter((z) => z.storeIds.includes(s.id)).length;
      assert.ok(n >= 1 && n <= 2);
    }
    assert.deepEqual(randomMap(seed), r); // deterministic
  }
});

test('full game runs deterministically without strategy errors', () => {
  const opts = {
    map: loadMap('default'), seed: 7, rules: { playingTicks: 12 }, auction: { roundDurationSeconds: 1 },
    lineup: [{ strategy: 'economist' }, { strategy: 'baseline' }, { strategy: 'economist' }],
  };
  const g1 = runGame(opts);
  const g2 = runGame(opts);
  assert.deepEqual(g1.leaderboard, g2.leaderboard);
  for (const r of g1.results) assert.equal(r.errors, 0);
  assert.ok(g1.results.some((r) => r.storesWon > 0));
});

test('throwing / mutating strategies are isolated and counted as errors', () => {
  class Boom {
    onAuction() { throw new Error('boom'); }
    onTick() { return 'not-an-array'; }
  }
  class Mutator {
    onAuction(view) { view.stores.length = 0; return []; }
    onTick() { return []; }
  }
  const g = runGame({
    map: loadMap('default'), seed: 3, rules: { playingTicks: 6 }, auction: { roundDurationSeconds: 1 }, checkViews: true,
    lineup: [
      { strategy: 'boom', factory: () => new Boom() },
      { strategy: 'mutator', factory: () => new Mutator() },
      { strategy: 'economist' },
    ],
  });
  assert.ok(g.results[0].errors > 0);
  assert.ok(g.results[1].errors > 0);
  assert.equal(g.results[2].errors, 0);
});
