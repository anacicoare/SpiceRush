#!/usr/bin/env node
// Micro-benchmark: how much time does OUR Node.js client add on the bid path, excluding the server and network?
//   node arena/client-overhead.mjs [--n 2000]
// A local stub server answers every request instantly. We time (a) JSON.parse of a recorded-size auction event,
// (b) one strategy auction decision, (c) a full bid round trip through Client.bid() to the stub, and (d) the same
// round trip with a bare raw socket write/read (the floor any language pays on this machine's loopback).
import http from 'node:http';
import net from 'node:net';
import { parseArgs } from 'node:util';
import { Client } from '../src/client.mjs';

const { values: a } = parseArgs({ options: { n: { type: 'string', default: '2000' } } });
const N = Number(a.n);
const pct = (xs, p) => { const s = [...xs].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const show = (name, xs) => console.log(`${name.padEnd(34)} p50 ${pct(xs, 0.5).toFixed(3)} ms   p95 ${pct(xs, 0.95).toFixed(3)} ms   p99 ${pct(xs, 0.99).toFixed(3)} ms`);

const reply = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: keep-alive\r\n\r\n{"status":"ok"}');
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"status":"ok"}'); });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const raw = net.createServer((s) => s.on('data', () => s.write(reply)));
await new Promise((r) => raw.listen(0, '127.0.0.1', r));
const rawPort = raw.address().port;

// (a) JSON.parse of an auction event (same shape/size as the server's AuctionEvent)
const evt = JSON.stringify({ roundId: 1234, storeName: 'Kestrel Caravan Market', shelfCapacity: 300, currentHighBid: 49321,
  currentLeader: 'Team Something', endsAtEpochMs: Date.now() + 10000, restricted: false, status: 'OPEN',
  zoneNames: ['Dune Sea', 'Spice Flats', 'Crater Rim'], winOutcome: null });
const parseT = [];
for (let i = 0; i < N * 10; i++) { const t = performance.now(); JSON.parse(evt); parseT.push(performance.now() - t); }

// (c) full bid path through our Client (keep-alive node:http agent)
const client = new Client({ server: `http://127.0.0.1:${port}`, apiKey: 'bench' });
client.warm(2);
for (let i = 0; i < 200; i++) await client.bid(1, 1000 + i); // warm-up / JIT
const bidT = [];
for (let i = 0; i < N; i++) { const t = performance.now(); await client.bid(1, 50137); bidT.push(performance.now() - t); }

// (d) bare TCP request/response on loopback (no HTTP library, no JSON): what any language pays here
const sock = net.connect(rawPort, '127.0.0.1');
await new Promise((r) => sock.once('connect', r));
sock.setNoDelay(true);
const req = Buffer.from('POST /auction/bid HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 34\r\n\r\n{"roundId":1234,"amount":50137}   ');
const rawT = [];
for (let i = 0; i < N + 200; i++) {
  const t = performance.now();
  await new Promise((r) => { sock.once('data', r); sock.write(req); });
  if (i >= 200) rawT.push(performance.now() - t);
}
sock.destroy();

console.log(`client overhead benchmark · node ${process.version} · ${N} samples\n`);
show('JSON.parse(auction event)', parseT);
show('Client.bid() round trip (stub)', bidT);
show('bare TCP round trip (stub)', rawT);
const extra = bidT.map((x, i) => x - rawT[i % rawT.length]);
show('→ Node HTTP client overhead', extra);
server.close(); raw.close();
process.exit(0);
