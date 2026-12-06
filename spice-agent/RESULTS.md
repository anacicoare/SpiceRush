# Results log

Every strategy change is validated here. Newest entries at the bottom.

## 2026-12-04 — iteration 0 (bootstrap, lead)

Live arena, local server, Default map, 20 ticks × 500 ms, 1 s auction rounds, 4 bots:

| rank | strategy | score | notes |
|---|---|---|---|
| 1 | economist | 141,146 | won 2 stores for 1 credit each; contract chain + pre-expiry cancel worked |
| 2 | baseline | 100,000 | DNQ (reference-bot logic: one bid, equal bid rejected, never retries) |
| 3 | baseline | 100,000 | DNQ |
| 4 | baseline | 68,100 | paid 30,000 for a store, sold little |

Champion: `economist` (v1). Baseline opponents are far too weak to be a useful benchmark → need stronger archetypes.

## 2026-12-04 — skills + gate tooling (lead)

Added the paired A/B gate (`.github/skills/spice-tournament/scripts/compare.mjs`). Its first run (economist vs economist with
`bidValueFraction=0.4`, 6 seeds) exposed a critical champion bug:

| config | economist DNQ rate |
|---|---|
| long (600 ticks) | **100 %**: `cashReserve` = 150 × 18 × 60 = 162k exceeds the 100k balance, so it never bids |
| short / crowded / sparse / random | 0 % |

### Open caveats (next iteration)
- [HIGH] Long-game DNQ: the cash reserve must scale with balance and duration, plus a panic rule for store #1 (see `spice-economics`).
- [HIGH] Ascending bids make economist the leader at low amounts, which blocks its own final max bid. Switch to sniping (Strategist C3).
- [MED] Unconditional pre-expiry cancel creates a stock gap when the replacement is still QUEUED (Strategist C1).
- [MED] Last-tick dump at the clearing price; it should be max(≈42, clearing).
- [MED] Long games: no rating-raid pricing (Strategist C2: +68–88 % at T ≥ 600 vs static rivals).
- [MED] Only `baseline` exists as an opponent. Implement the archetypes (Whale, EarlyJumper, Sniper, Raider, Sloppy, Hoarder, Copycat).

## 2026-12-04 — QA — live validation (Spice QA)

Local Java server, Default map, 500 ms ticks, 1 s auction rounds. Only `economist` + `baseline` used.

### T1 — 12 bots (6× economist, 6× baseline), 50 ticks — game 5, `/tmp/qa-12.json`
| rank | team | strategy | score | stores | class |
|---|---|---|---|---|---|
| 1 | Beta | economist | 318,229 | 2 | OK |
| 2 | Epsilon | economist | 285,872 | 2 | OK |
| 3 | Zeta | economist | 193,071 | 2 | OK |
| 4 | Gamma | economist | 171,122 | 1 | OK |
| 5 | Alpha | economist | 146,923 | 2 | OK |
| 6 | Delta | economist | 132,678 | 2 | OK |
| 7= | 6× baseline | baseline | 100,000 | 0 | DNQ |

- All 12 exited 0, 1 launch each, no forced kills; overflow 0, noPrice 0, qExpired 0; auction 28.8 s; tick-1 261 ms after PLAYING.
- Tick handling p95 30–39 ms (economist), 17–23 ms (baseline). Bid RTT p50 5–18 ms. `bidFirst` p50 280–900 ms is time-to-first-bid (economist waits/snipes), not latency.
- ROUND_EXPIRED: 3 (Beta, Delta, Zeta, 1 each, out of ~27 economist bids). No 429 / BID_RATE_LIMITED.
- **Supplier-capacity contention**: server shows 345 contracts submitted, 302 activated, 332 cancelled, so ~43 (12 %) were never activated and were cancelled while QUEUED (0.8× refund, no goods). Tick 1 activated 7 of about 12 tick-0 contracts. Delivered 54,428 vs 58,306 expected (−6.6 %, 23 ticks short). 4 of 6 economists had 18–24 sold-out ticks and 13–16 rating drops.
- The only contract rejection is the runner's intentional tick-0 duration probe (`Contract duration must not exceed…`, 1 per economist). It is expected.

### T2 — 20 bots (10× economist, 10× baseline), 40 ticks — game 6, `/tmp/qa-20.json`
| rank | strategy | score (stores) |
|---|---|---|
| 1–7 | economist | 141,615 · 139,517 · 123,465 · 123,145 · 121,275 · 118,265 · 105,343 (2 each) |
| 8= | 10× baseline | 100,000 (0 stores, DNQ) |
| 18–20 | economist | 99,629 · 84,834 · 71,466 (2 each, net loss) |

- 0× HTTP 429, `retries429=0` on every bot. Bid RTT p50 5–15 ms, p95 ≤ 21 ms.
- Server rejections: 197 BID_TOO_LOW (contested races), **11 ROUND_EXPIRED** (about 4 % of ~267 economist bid attempts; 1–2 per bot). No bot lost a store to expiry: all 10 economists won 2 stores.
- Tick handling p95 32–60 ms (economist) and 26–39 ms (baseline), under the 100 ms target. tick0 22–30 ms. tick 1 came 516 ms after PLAYING.
- Supplier contention is worse than in T1: delivered 40,828 of 46,662 expected (−12.5 %, 25 of 40 ticks short). 7 of 10 economists had 10–18 sold-out ticks. 3 economists finished below 100k.
- **Bug (fixed, arena):** bot `Arena 15` crashed at startup with `ERR_PARSE_ARGS_INVALID_OPTION_VALUE: Option '--api-key' argument is ambiguous`, because its generated key starts with `-`. `live-arena.mjs` now passes `--api-key=<key>`. Its 100k/DNQ row in this game is an artefact of the crash.

## 2026-12-04 — iterations 1–2 (lead): archetypes, economist-v2, economist-v3

**Opponent field built** (Bot Engineer): whale, early-jumper, sniper, raider, sloppy, hoarder, copycat. All give 0 errors and win stores in 8-bot fields.

### Iteration 1: economist-v2 (snipe auction + DNQ panic + balance-scaled reserve + robust ops)
`compare.mjs --candidate economist-v2 --champion economist --opponents <8 archetypes> --seeds 20`

| config | v2 | v1 | Δ ±SE | t | DNQ v2/v1 | verdict |
|---|---|---|---|---|---|---|
| short | 289,755 | 187,697 | +102,058 ±22,256 | 4.59 | 0/0 % | BETTER |
| long | 3,370,951 | 100,000 | +3.27M ±250k | 13.06 | 0/100 % | BETTER |
| crowded (20 bots) | 140,868 | 91,990 | +48,878 ±5,952 | 8.21 | 0/0 % | BETTER |
| sparse | 346,162 | 261,920 | +84,242 ±20,717 | 4.07 | 0/0 % | BETTER |
| random maps | 510,660 | 312,275 | +198,385 ±54,360 | 3.65 | 0/0 % | BETTER |

Promoted v2. raider-pro (v1 auction + long-game rating raid) was BETTER only in the long config, so its pricing was merged into v3.

### Iteration 2: economist-v3 (v2 + raider-pro long-game raid pricing and volume supply)
`compare.mjs --candidate economist-v3 --champion economist-v2 --opponents economist-v2,raider-pro,<archetypes> --seeds 16`

| config | Δ ±SE | t | verdict |
|---|---|---|---|
| long | +477,010 ±75,149 | 6.35 | BETTER |
| short / crowded / sparse / random | 0 (identical code path) | 0 | TIE |

- Sweep: raidDepth 0.58 with raidHorizon 600 was best (+421k, t=4.78); horizon 900 was worse.
- Everyone-raids field: v3 still beats v2 by +562k (t=9.83).
- At 1000 ticks: v3 3.47M > raider-pro 3.31M > v2 2.37M.

Promoted **economist-v3 = CHAMPION**.

### Live validation (lead + QA)
| check | result |
|---|---|
| 12 bots (6× economist/6× baseline), 50 ticks | PASS: all economists won stores; 0 overflow; tick p95 30–39 ms |
| 20 bots, 40 ticks | PASS: 0× 429; bid RTT p95 ≤ 21 ms; 11 ROUND_EXPIRED (4 %), no store lost to them |
| SSE drop at tick 10 (1.5 s) | PASS: reconnected, kept trading; 610 units shortfall over 2 ticks |
| Kill + restart at tick 12 (v3) | PASS: `resumed:true`, prices recovered, no duplicate contracts, 0 noPrice ticks, finished 1st (325,222) |
| Tick-0 contracts before tick 1 | PASS (17 ms after PLAYING) |
| Clean exit / no orphan runners | PASS |
| Arena bug: key starting with `-` crashed parseArgs | FIXED (`--api-key=<key>`) |

Final live run with 12 bots of mixed archetypes, 50 ticks × 500 ms (sim prediction for v3: 169,996 ±19,283, rank 1.88):

| rank | strategy | score | stores | sold-out ticks |
|---|---|---|---|---|
| 1 | **economist-v3** | 201,757 | 2 | 5 |
| 2 | **economist-v3** | 165,196 | 2 | 16 |
| 3 | economist-v2 | 160,395 | 2 | 13 |
| 4 | whale | 148,751 | 2 | 14 |
| 5 | early-jumper | 145,866 | 2 | 22 |
| 6 | raider | 135,864 | 2 | 9 |
| 7 | economist (v1) | 118,336 | 2 | 22 |
| 8–12 | copycat 80k · raider-pro 80k · sniper 75k · hoarder 17k · sloppy 8 | | | |

The sim agrees with live (v3 inside the predicted range; same ordering at the top).

### Open caveats (next iteration)
- [MED] Supplier-capacity contention: in crowded fields 10–12 % of expected deliveries never arrive (QUEUED behind higher offers), which causes 5–16 sold-out ticks for v3. Next: adaptive offer premium when our contracts miss activation, and spreading orders across more suppliers.
- [MED] `raidHorizon` was tuned only at T=600/1000. Re-tune once the organizers announce `playingTicks`, and pass `--playing-ticks` to the runner on competition day.
- [LOW] About 4 % of final snipe bids are ROUND_EXPIRED with 20 bots locally. Widen `snipeBaseMs` against the remote server (measure RTT on Sunday).

## 2026-12-05 — ultimate — build log (Bot Engineer)

### M1 — implementation (ultimate.mjs = economist-v3 + guard + patience + exact valuation + WC shading + supplyBuffer 1.15)
- Bankroll guard: floor = max(1500, 3 % start); `onTick` cash starts at balance − floor; bid cap ≤ balance − floor − one 4-tick supply cycle at the effective (capacity-filled) supplier price; panic × 0.35 liquidity, last round floor only. Reserve uses the effective price.
- Patience: structural surplus (unseen teams = full slots) ≥ waitSlack (+2 while storeless) → cap = 4 % of V; choosy skip below the median exact value while surplus is very large. Panic overrides. Storeless with ≤ 2 rounds left → full panic cap.
- Smoke: `tournament --strategies ultimate,baseline --seeds 5 --ticks 20 --check-views` 0 errors.
- comp20 field (`--field 19 --map suite:comp20 --seeds 12 --ticks 50 --check-views`): ultimate 298,556 (rank 2.92, spend 6.2k) vs economist-v3 278,232 (rank 4.00, spend 35.6k); 0 errors, 0 % bankrupt/DNQ.

### M2 — gate v1 (`compare.mjs --candidate ultimate --champion economist-v3 --opponents field --configs all --seeds 16`): **PROMOTE**, 0 % loss in every config, 4 BETTER (sparse, genlong +748k t=2.92, edge +109k t=3.96, stress +69k t=2.84), mean rel. gain 16.6 %. Only negative: random −27.6k (t=−1.50) → investigating.

### M3 — random-map fix: premium over the leftover value
- Diagnosis (`random` config, 12 bots, ~20–32 stores): structural surplus is only ~4–7, so patience sat out the good early stores and ended with the worst leftovers (seed 3: −254k vs no patience). Ablation vs `patience=false`: −23.7k (t=−1.57); guard/WC/exactVal/supplyBuffer neutral.
- Fix: in the patient regime cap ≥ premiumFrac·(V − lateV), lateV = 25th percentile of current exact store values, only while surplus ≤ premSurplus (comp/edge maps with surplus ≥ 18 unaffected — ungated premium cost −66k on edge).
- Sweep (24 seeds, vs premiumFrac=0): premiumFrac 0.3 / premSurplus 14 → random +44.4k (t=2.66), gen20 −0.5k (t=−1.0), edge 0. Adopted.

## 2026-12-05 — ultimate: robustness league, live 21-bot, speed decision (lead)

**Champion = `ultimate`** (economist-v3 + bankroll guard + structural-surplus patience + exact valuation + leftover premium). Hard loss rules active in all sim testing: bankrupt (cash → 0) ⇒ score 0 and no more actions; no store (DNQ) ⇒ score 0.

### Grand league — 240 games, 21 bots, suites comp16/20/24/30 + edge, fields field/smart/mirror/aggressive, 50 and 150 ticks, 6 seeds
| strategy | robust rank | mean score | worst | loss % | win % |
|---|---|---|---|---|---|
| **ultimate** | **4.27** | **589,022** | 155,275 | **0 %** | **23 %** |
| economist-v3 | 7.83 | 504,182 | 103,797 | 0 % | 9 % |
| economist-v2 | 8.03 | 487,428 | 0 | 1 % | 7 % |

ultimate is the best strategy on every suite, every field preset and both game lengths. (The earlier 4-seed league, where v2 led, was noise.)

### Stress probes (21 bots, comp20 suite, 16 seeds; mean rank of ultimate, best of all strategies in every row)
| condition | ultimate rank / score | next best |
|---|---|---|
| latency 60–150 ms | 4.25 / 258k | v2 5.42 / 240k |
| ZONE_PARALLEL auction | 4.10 / 275k | v3 6.50 / 227k |
| 2 s auction rounds | 4.15 / 259k | v2 5.73 / 239k |
| 300 ticks, length unknown | 5.47 / 1.36M | v3 7.03 / 1.28M |
| 1000 ticks, known | 4.61 / 4.85M | raider-pro 7.29 / 3.92M |

### Live 21-bot game (generated competition-like map uploaded as map 2, 50 ticks)
| rank | strategy | score |
|---|---|---|
| **1** | **ultimate** | **324,452** |
| 2 | economist-v2 | 307,663 |
| **3** | **ultimate** | **274,230** |
| 4 | whale | 241,666 |
| 5 | economist-v3 | 239,828 |

All 21 bots won stores, 0 bankruptcies, 0 overflow for the leaders.

### Language and speed decision
Measured pure strategy compute for ultimate (4 games, 21 bots, 150 ticks):

| call | p50 | p99 | max |
|---|---|---|---|
| auction decision | 0.001 ms | 0.009 ms | 1.6 ms |
| tick decision | 0.018 ms | 0.21 ms | 0.6 ms |

Live bid round trip is 5–20 ms locally (more remotely), the server's auction broadcast cadence is 250 ms, and ticks are ≥ 500 ms apart. Compute is under 0.1 % of the critical path, so a Rust/C++/Go rewrite cannot change outcomes. Node 22 stays: zero dependencies, and the same code runs in sim and live, which the whole evaluation pipeline depends on. Speed work targets the network path instead (pre-built requests, keep-alive, the snipe timing model) and simulator throughput (9 worker processes: about 6.6 s per 120 21-bot games).

### Open items (iteration 4)
- [MED] Unknown game length: ultimate assumes a short game during the auction, so in long games it underpays and gets worse stores (spend 12k vs ~38k for v3).
- [MED] Win rate: ultimate has the best mean, but outright wins are only 8–23 %. Since standings sum 3 rounds, mean matters most, but top-1 finishes also need work (upside variance in long games).
- [MED] Supplier-capacity contention in crowded fields (carried over).

## 2026-12-05 — Iteration 4 live validation (QA)

### Task 1: map upload path
Maps already on the server: 1 Default, 2 comp20-01, 3 edge-01, 4 comp8-01, 5 comp16-01, 6 comp24-01, 7 comp30-01, 8 edge-10 (all from `maps/export-zip.mjs` + `arena/upload-map.mjs`). `/tmp/maps/*.zip` did not exist when the task started, so there was nothing new to upload.
Tooling fix: `arena/live-arena.mjs` parseArgs now sets `allowNegative: true`. Before this, `--no-pass-ticks` failed with "Unknown option", so the unknown-length live test could not run.

### Task 2: champion 21-bot live games, map 2 (comp20-01), 50 ticks
| game | #1 | #2 | #3 | #4 | #5 | #6 | ultimate ranks |
|---|---|---|---|---|---|---|---|
| 19 | economist-v2 315k | economist-v3 273k | **ultimate 265k** | **ultimate 257k** | economist-v2 213k | economist-v3 206k | 3, 4 |
| 20 | economist-v2 338k | **ultimate 312k** | **ultimate 276k** | early-jumper 242k | economist-v3 230k | whale 201k | 2, 3 |

- 0 DNQ, 0 bankrupt (all 21 bots). Ultimate: 0 overflow, 0 noPrice, 0 queued-expired, ROUND_EXPIRED = 0 in both games. Field ROUND_EXPIRED: 17/124 and 11/124 bids (mostly copycat/sniper/raider archetypes).
- Ultimate auction spend: 9.5k–12.7k for 2 stores. Its only rejections are "bid must exceed" (1–2, a race) and the deliberate duration probe at tick 0 (`probeMaxDuration`, expected).
- economist-v2 in the Team Delta seat won both games. Averaged over both seats per strategy, ultimate still leads: 261k / 294k vs v2 264k / 266k vs v3 239k / 198k.

### Task 3: unknown-length live game (game 21: map 2, 150 ticks, `--no-pass-ticks`, 21 bots)
| rank | strategy | score | auction spend |
|---|---|---|---|
| 1 | economist-v3 (Arena 15) | 1,112,567 | 33.5k |
| **2** | **ultimate (Beta)** | **909,238** | **21.5k** |
| 3 | economist-v2 (Delta) | 898,314 | 41.0k |
| **4** | **ultimate (Alpha)** | **837,411** | **21.2k** |
| 5 | economist-v3 (Gamma) | 705,476 | 28.4k |
| 6 | economist-v2 (Arena 16) | 684,871 | — |

- Bots inferred T correctly at PLAYING start (duration probe: max=15 → playingTicks≈150). The auction, however, runs blind to T.
- This confirms the open item [MED] live: ultimate spends about 35–50 % less than v3/v2 and lands on cheaper stores. The live v3 winner beat both ultimates by 200–275k.
- 0 DNQ, 0 bankrupt. ROUND_EXPIRED field-wide 12/137, ultimate 0. Team Beta overflow 35 units (minor); Alpha 0.

## 2026-12-05 — Map Owner — iteration 4: stress suites + map sensitivity

### New suites (`maps/suites/`, built with `build-suite.mjs --preset <name>`, all 28 pass `validate.mjs`)
`supplyRatio` = Σ supplier capacity / willing demand at reservation/2 (dpc 1.5) = Σcap / (0.75 × pop). Default and comp suites: 2.50.

| suite | maps | players | stores | zones | key stress features | supplyRatio |
|---|---|---|---|---|---|---|
| scarce | 10 | 20 | 60 | 19 | 3–5 suppliers, ±30–45 % spread (prices 15–31) | **0.60–0.90** |
| mono | 10 | 20 | 60 | 21–24 | 2–4 lone-store zones (pop 110–180), 2–4 zones of 6–8 stores, 37–47 % multi-zone (2–5 three-zone) | 2.50 |
| big | 8 | 24–30 | 72–90 | 23–33 | population 8,040–10,050, 3.0–4.0 stores/zone, 7/10/14 suppliers | 2.50 |

Exported ZIPs (round-trip checked, not uploaded): `/tmp/maps/scarce-1.zip`, `/tmp/maps/mono-1.zip`, `/tmp/maps/big-1.zip`.

### Sensitivity (16 seeds, 8 strategies cycled to 21 bots, or 30 on big; ticks unknown to bots)
| suite | ticks | ultimate rank / score / win % | best rival rank / score | ultimate loss % | worst rival loss % |
|---|---|---|---|---|---|
| comp20 | 50 | **4.06** / 261k / 12.5 % | v3 5.21 / 249k | 0 | copycat 15.6 % bankrupt |
| edge | 50 | **3.92** / 263k / 18.8 % | v2 5.48 / 239k | 0 | sniper, copycat 9.4 % |
| scarce | 50 | **3.33** / 204k / 22.9 % | v3 5.40 / 179k | 0 | sniper 12.5 % |
| mono | 50 | **3.40** / 275k / 22.9 % | v2 6.40 / 227k | 0 | copycat 9.4 % |
| big (30 bots) | 50 | **4.34** / 262k / 20.3 % | v2 7.27 / 224k | 0 | copycat 18.8 % |
| scarce | 150 | **4.23** / 549k / 12.5 % | v3 5.73 / 515k | 0 | copycat 43.8 % |
| mono | 150 | **4.60** / 762k / 16.7 % | v2 7.40 / 648k | 0 | copycat 46.9 % |

ultimate is first on every suite with 0 bankrupt and 0 DNQ in 352 instances. Its lead is largest on scarce and mono maps at 50 ticks.

### Where ultimate is weakest (per map; 1–2 games × 3 seats each, so indicative)
`rel` = ultimate mean score / best rival on that map.
- **Long games on mono maps with few lone zones.** Within mono, ultimate's edge tracks the number of lone-store zones: corr(monopolyZones, rel) = +0.79 at 50 ticks and +0.76 at 150 ticks. At 150 ticks, on the 2-lone-zone maps v3/v2 beat it: mono-07 rank 7.0 (rel 0.88), mono-01 6.67 (0.91), mono-04 (0.93), mono-10 (0.99). On 3–4-lone-zone maps rel is 1.11–1.31.
- **Long games on scarce maps with 4–5 suppliers and mid supply (0.73–0.83).** scarce-05 rank 6.33 (rel 0.84), scarce-08 5.33 (0.89), scarce-06 4.83 (0.93). The same maps at 50 ticks: rel 0.93–1.20. The scarcest maps (0.60–0.67) are fine (rel 1.06–1.33).
- **50-tick runs:** worst maps are edge-05 price-spread-35 (rank 5.50, rel 0.86) and comp20-04 (5.17, 0.85). On big, the 7-supplier maps (big-07, big-01) are worst at rank ~4.9–5.0, and corr(priceMin, rel) = −0.69.
- **Pooled 50 maps at 50 ticks:** corr(supplyRatio, rank) = +0.34, so ultimate's edge shrinks as supply gets looser. corr(shelfPerPop, rel) = −0.24 and corr(popStoreExponent, rel) = −0.25, so bigger/fuller zones help rivals more. No single feature explains much, and no map produced a loss.
- **Store-selection probe** (`mono`, 16 seeds): ultimate pays 7.2k per store vs 18–20k for v2/v3, and still averages more customers per store (204 vs 174–181, owned-share estimate) and more multi-zone stores (73 % vs 60–65 %). The 47 lone-zone stores on the map were mostly left to the field (v2 took 5, ultimate 3, v3 1). The ownership mix is the same at 50 and 150 ticks, because the auction is blind to game length. The 150-tick deficits match the open [MED] "unknown game length → underpays" item; they are not a valuation bug specific to lone zones.

### For the lead
- Add the `scarce`, `mono` and `big` configs to compare.mjs (lines in the Map Owner report). Gate long-game changes on `scarcelong`/`monolong`, where ultimate currently has its only per-map losses to v2/v3.
- Copycat and sniper go bankrupt 44–47 % on 150-tick scarce/mono. Expect real-field bankruptcies on such maps, which leaves more surplus stores and less supply contention late in the game.

### Task 2b: new maps uploaded (from `/tmp/maps/*.zip`, Map Owner) and a live game on scarce-01
Uploaded via `curl -F file=@… /admin/map/upload`: **9 big-01** (27 zones / 72 stores / 7 suppliers), **10 mono-01** (21/60/7), **11 scarce-01** (19/60/**3 suppliers**).
Game 22 (map 11 scarce-01, 50 ticks, same 21-bot lineup):
| #1 | #2 | #3 | #4 | #5 | #6 |
|---|---|---|---|---|---|
| **ultimate 367k** | **ultimate 283k** | economist-v3 208k | economist-v3 203k | economist-v2 203k | economist-v2 160k |
0 DNQ, 0 bankrupt. Ultimate: 0 overflow, 0 noPrice, 0 queued-expired, guard never tripped (lowest spendable cash 38.6k). Field ROUND_EXPIRED 18/143. No orphan runner processes.

### Live vs sim (same lineup, sim map = suites/comp20/map-01 = server map 2)
| setup | strategy | live mean | sim mean | Δ |
|---|---|---|---|---|
| 50 ticks, known T (2 games / 8 seeds) | ultimate | 277k | 282k | −2 % |
| | economist-v2 | 265k | 266k | 0 % |
| | economist-v3 | 218k | 253k | **−14 %** |
| 150 ticks, unknown T (1 game / 6 seeds) | ultimate | 873k | 835k | +5 % |
| | economist-v2 | 792k | 834k | −5 % |
| | economist-v3 | 909k | 787k | **+15 %** |
The v3 divergences go in opposite directions and come from 1–2 live games, so they look like seat/auction-order variance, not a mechanic error. The ultimate spend gap matches the sim (sim 14k vs v3 35k / v2 40k at 50 ticks).

### Task 4: network path, ultimate (8 bot-games: games 19–22)
| metric | range across bots | target | status |
|---|---|---|---|
| bid RTT p50 / p95 | 6–16 ms / 9–31 ms (n=3–9 per bot) | < 50 ms | PASS |
| ms left at bid ack (min) | 227–240 ms | > 0 | PASS (wide snipe margin) |
| tick→actions p50 / p95 | 14–45 ms / 23–92 ms (max 123 ms) | p95 < 50 ms | **FLAG**: games 20 and 22 had p95 67–92 ms |
| ROUND_EXPIRED (ultimate) | 0 of ~46 bids | 0 | PASS |
| ROUND_EXPIRED (field) | 58 / 528 bids (11 %) | — | archetype bots only |
Tick-path breakdown in the slow games: strategy 0.2 ms, supplier fetch p95 ~19 ms, **contract POST p95 84–101 ms**, cancel p95 51–57 ms. The host load average was 23–24 during those games (server + 21 bots + other agents' sim workers on one Mac), so this is local contention, not bot code. Game 19 had p95 23–28 ms (host load not recorded).

### Iteration 4 QA caveats
- [MED] Unknown T: ultimate's auction spend is ~21k vs 28–41k for v2/v3. In the live 150-tick game the v3 winner beat both ultimates by 200k+. This confirms the open item; the fix belongs in the strategy (raise the bid cap when T is unknown, or infer a long game from auction size).
- [LOW] Tick-path p95 up to 92 ms (contract POST p95 ~100 ms) when the host is loaded (load avg ~24). Stays well under the 500 ms tick. Re-measure on an idle host before blaming the code.
- [LOW] Team Beta overflow of 35 units in the 150-tick game.
- [INFO] Every bot logs one "Contract duration must not exceed" rejection at tick 0. This is the deliberate `probeMaxDuration`, not a bug.
- [INFO] Live evidence is small (4 games). The v3 live/sim gaps (±15 %) are within the variance of single games.

## 2026-12-05 — iteration 4 (lead): adaptive game-length estimate → ultimate-v2 (not promoted)

**Inputs.** Map Owner added the `scarce`, `mono` and `big` suites (gate configs `scarce`, `scarcelong`, `mono`, `monolong`, `big`; plus a `mirrorlong` field of champion copies). Strategist regret study (48 seeds, comp20, T unknown during the auction):

| assumed T in auction | max regret field / smart / aggressive | mirror field |
|---|---|---|
| 50 (ultimate) | 4.9 / 3.7 / 3.3 % | 0 % |
| 70 | 0 / 0 / 0.2 % | −11…−13 % |
| 85 | 4.3 / 5.7 / 3.0 % | −17…−18 % |

**ultimate-v2** (Bot Engineer) scales the assumed T from 50 to 70 according to ρ = median(closing price / our V) over the first 6 rounds not won by us. Patient (mirror) fields keep 50; fields that pay early move toward 70. The probed T is used in PLAYING.

Gate vs ultimate, 48 seeds (paired):

| config | Δ ±SE | t |
|---|---|---|
| gen20 | +10,168 ±9,233 | 1.10 |
| genmid (150 ticks, T unknown) | +64,524 ±35,500 | 1.82 |
| scarcelong | +7,746 ±32,635 | 0.24 |
| monolong | +16,705 ±22,787 | 0.73 |
| random | −3,213 ±10,575 | −0.30 |
| edge | −7,435 ±5,831 | −1.28 |
| stress | −1,111 ±6,228 | −0.18 |

All TIE → **REJECT** under the promotion rules. Grand league (336 games, 7 suites × 4 fields × {50, 150} ticks):

| strategy | robust rank | mean score | comp20 rank/score | mirror rank |
|---|---|---|---|---|
| ultimate | 4.85 | 516,587 | 5.9 / 499k | 8.1 |
| ultimate-v2 | 4.86 | **529,452** | **4.4 / 561k** | **7.8** |
| economist-v3 | 8.02 | 451,588 | 7.6 / 505k | 14.6 |

Decision: **champion stays `ultimate`**. `ultimate-v2` is the leading candidate (+2.5 % mean score, better on comp20/24 and in mirror fields, slightly worse on edge/mono). Switch to it with `--strategy ultimate-v2` if the organizers confirm a long game (≥ 150 ticks) with unknown length. Next: find the edge/mono regression (likely the length multiplier inflating caps on small-surplus maps), then re-gate with 96 seeds.

Live (QA, iteration 4): ultimate took #1 and #2 on uploaded map 11 (scarce-01); #3/#4 and #2/#3 on map 2 (comp20-01; econ-v2 won both from the same seat); #2/#4 in the 150-tick unknown-length game (econ-v3 won, confirming the open item ultimate-v2 targets). 0 bankruptcies or DNQs for ultimate, 0 ROUND_EXPIRED, bid RTT p95 ≤ 31 ms.

## 2026-12-05 — announced setting: 40 stores, ~500 ticks, 20+ teams (lead)

**New info (user):** competition map has 40 stores and ~500 playing ticks. Discord channel could not be read (login wall).

**Verified bid rules (server source):** a bid is NOT charged when placed. The balance is only checked against the amount; the winner pays at round close and losers pay nothing. The leader cannot re-bid on that store (`ALREADY_LEADING`). The 500 ms cooldown is per team across all rounds. Deadlines are fixed, so a last-moment bid at the cap cannot be answered by rivals who see it ≥ 250 ms later (broadcast cadence) plus their RTT and cooldown. This "blocking" window is what our final-shot bid already exploits.

**Map suites:** `s40a` (20-player population 6,700, 40 stores, 12 zones) and `s40b` (population 4,355). Gate configs `s40a`, `s40b`, `s40smart`, `s40crowd` (25 bots), `s40u` (480 ticks NOT passed to bots).

**economist-v3 vs ultimate, paired, 16 seeds:**

| config | Δ (v3 − ultimate) ±SE | t |
|---|---|---|
| s40a | +237,020 ±80,347 | 2.95 |
| s40b | +144,448 ±81,236 | 1.78 |
| s40smart | +288,149 ±129,256 | 2.23 |
| s40crowd | +29,661 ±40,171 | 0.74 |
| s40u | +446,602 ±189,835 | 2.35 |

→ PROMOTE: **CHAMPION = economist-v3** for this setting. Ultimate's patience assumes surplus stores; with 40 stores and ≈ 20 teams × 2 slots there is no surplus. Ultimate tweaks (scarceMode off, smaller floor, supplyBuffer 1.05, snipe timing ±) did not close the gap.

**Runner:** `--playing-ticks N` is now cross-checked against the server's contract-duration limit (T ∈ [limit/0.1, (limit+1)/0.1 − 1]). A contradicting hint is clamped and logged.

**Live API simulation** (real server, uploaded map s40a-01 = map 12, 21 bots, 500 ticks × 500 ms, 299 s):

| rank | strategy | score |
|---|---|---|
| **1** | **economist-v3** | **4,001,676** |
| 2 | ultimate-v2 | 2,891,116 |
| **3** | **economist-v3** | **2,688,493** |
| 4 | raider-pro | 2,481,698 |
| 5 | ultimate | 2,262,056 |

economist-v3: 0 overflow, tick p95 25–32 ms. Probe read limit 50 → T window 500–509. 98.6 % of ordered units were delivered field-wide.

## 2026-12-05 — organizer Discord answers + API update + economist-v4 (lead)

**Organizer answers (Discord):** SEQUENTIAL auction; ~10 s per round; ticks 2 s; exactly 40 stores, max 2 per team; ~500 ticks per round ("do not rely on it", may differ between rounds); 3 different maps (one per round); other teams' prices are NOT visible (only ratings); supplier capacity/population ratio differs per map; keep ticks, API key and base URL configurable.

**Organizer code update (github.com/lmarsanu/SpiceRush, commit 82f6e7e + docs 1144c9b):** `GET /game/state` zones now include `storeIds`. Synced GameController.java, GAME_MANUAL.md, README.md; our copy is identical to upstream. The bot (`world.applyGameState`) and the simulator (`sim/server.mjs`) both use `storeIds`, so the full zone↔store map is known in the LOBBY, before any auction round.

**economist-v3 bankruptcy (found after the API update):** in 6–9 % of s40b/s40smart games, v3 won two stores for ≈ 82k and then spent the remaining cash on contracts down to exactly 0 (bankrupt at tick 2–4).

**economist-v4 = v3 + contract cash floor** (max(500, 1 % of start) = the live runner's min-cash guard; bid floor has no measured effect and is off). Paired vs v3, 32 seeds:

| config | Δ (v4 − v3) ±SE | t | bankrupt v4 / v3 |
|---|---|---|---|
| s40a | −47,324 ±37,715 | −1.25 | 0 % / 0 % |
| s40b | +219,070 ±182,202 | 1.20 | 0 % / 6 % |
| s40smart | +355,591 ±197,940 | 1.80 | 0 % / 9 % |
| s40crowd | +9,003 ±12,811 | 0.70 | 0 % / 0 % |
| s40u | +11,764 ±26,612 | 0.44 | 0 % / 0 % |

All TIE on score (mean +6.2 %), but v3 violates the hard no-bankruptcy rule. **CHAMPION = economist-v4.** Floor sweep: 3 % floor −153k on s40a (t −2.3, WORSE); 50/200/500–1,000 all TIE.

**Live check (real server with organizer storeIds change, 40-store map s40a-01, 21 bots, competition timings: 2 s ticks, 10 s auction rounds, 150 ticks NOT passed to bots, 709 s):**

| rank | strategy | score |
|---|---|---|
| **1** | **economist-v4** | **1,294,214** |
| 2 | economist-v2 | 869,755 |
| 3 | ultimate | 674,191 |
| 4 | whale | 653,098 |
| 5 | economist-v3 | 639,454 |
| 6 | economist-v4 | 619,227 |

0 bankrupt / 0 DNQ in the whole field; v4 tick p95 ≈ 17 ms, 0 overflow; duration probe read limit 15 → T window 150–159 (correct). v4 places its single final bid ≈ 9.76 s into the 10 s round (snipe).

## 2026-12-05 — win-rate push: economist-v5 → v7, saboteur (lead)

**Goal:** > 50 % win rate (1st of 21) in simulations. Benchmark: `scripts/winrate.mjs` (one seat vs 20 jittered opponents, 40-store maps, 500 ticks, 10 s rounds; every strategy plays the same games). Baseline v4: 23.4 % win.

**Diagnosis:** v4 lost on store share, not operations. It bid flat caps regardless of store quality: it overpaid for single-zone stores and lost the multi-zone stores (≈ 2× customers) to bids just above its caps.

**Two tracks:**
- **economist-v5** (exact-map targeting): `zones[].storeIds` lets us value every store in the lobby. Bid only on stores ranking top-k1 (storeless) / top-k2 (owning one) among the stores still to be auctioned; one unshaded final shot at cap = min(V, balance − start·(opsRes + s2Res if storeless)). Sweeps → k1 3, k2 2, opsRes .15, s2Res .4: 93.8 % / 95.3 % win (seeds 1–64 / 101–164, default fields).
- **saboteur** (v4 fork, deny/target mode): 81.3 % / 75.0 % / 86.7 %. The v4 rating raid is essential (off → 39 %). Last-moment price-up / snipe-timing variants: no measurable effect. On off-distribution suites it fell to 46.9 % (mirror fields 0–25 %).
- **economist-v6** = v5 + storeless count from the full roster (removes DNQ risk in fields of targeters).
- **economist-v7** = v6 retuned against fields that contain other targeters (`targeters` preset: 30 % v5/saboteur). Findings: paying more for store #1 always hurts (first-price, leaves less for store #2; "two good stores beat one great one"); ladder / look-then-shoot / see-and-raise knobs gave nothing (kept, off). Best: **k2 1, opsRes .08, s2Res .42** (targeters 32–43 % → 55–63 %, default fields ≈ 93 %).

**Final head-to-head (fresh seeds, all strategies in the same games):**

| setting | games | v4 | v5 | v6 | **v7** | saboteur |
|---|---|---|---|---|---|---|
| s40a+s40b, presets field/smart/aggressive/mirror/targeters, seeds 501+ | 160 | 16.9 % | 83.8 % | 83.1 % | **85.0 %** (top-3 95.6 %, rank 1.29) | 68.1 % |
| comp20/comp30/scarce/edge, same presets, seeds 701+ | 160 | 8.8 % | 67.5 % | — | **69.4 %** (top-3 95.0 %) | 36.9 % |
| 350 ticks NOT passed to bots | 96 | — | 60.4 % | — | **70.8 %** | 14.6 % |
| 650 ticks NOT passed to bots | 96 | — | 62.5 % | — | **70.8 %** | 15.6 % |

0 bankruptcies / 0 DNQ for every candidate. v7's only weak cell: targeters/s40b (25 %), where 30 % of the field are exact-map targeters.

→ **PROMOTE: CHAMPION = economist-v7** (params baked; re-check with baked defaults: 86.3 % vs v5 81.3 %, 80 games). `npm test` 16/16.

**Live check (real server, map s40a-01, 21 bots: v7, v5×2, saboteur×2, v6, v4, v3×2, ultimate×2, ultimate-v2, raider-pro×2, whale, early-jumper, hoarder, sniper, copycat, v2, sloppy; 10 s rounds, 500 ticks × 500 ms, 661 s):**

| rank | strategy | score |
|---|---|---|
| **1** | **economist-v7** | **4,072,480** |
| 2 | economist-v6 | 2,586,079 |
| 3 | saboteur | 2,481,700 |
| 4 | saboteur | 2,318,738 |
| 5 | economist-v5 | 2,288,451 |
| 14 | economist-v4 | 1,285,426 |

v7: 2 stores, +57 % over 2nd, 0 overflow, tick p95 31 ms, final bids ≈ 9.75 s into the round, 1 rejection (the deliberate contract-duration probe).

Simulation volume for this push: ≈ 9,000 simulated 21-bot games (v5 ≈ 1,900, saboteur ≈ 6,000, v7 sweeps ≈ 1,000+, finals 832).

## 2026-12-05 — open risks: round-number ties (v8) + rivals that think like us (v9) + language speed (lead)

All numbers: 21 bots, 40-store maps s40a/s40b, **500 ticks**, 10 s rounds, fresh seeds. New presets: `mirror7` (20 jittered v7 copies), `mirror7x` (20 exact v7 copies → identical 50,000 bids), `targeters7` (30 % v7/v5/saboteur), `mirror9`/`mirror9x` (self-play).

**Risk 2 — round-number ties → economist-v8:** every bid gets a per-game top-up `tieAdd ∈ [101, 499]`, never a multiple of 5 (FNV hash of team name + store ids, so copies under different names differ); clamped to balance − floor and maxBid. Sweep: any range turns v7's exact ties into wins (mirror7x 3 % → 18 %); in a field of top-uppers the wider range wins every tie, cost ≤ 499 coins (unmeasurable on score). Standard fields: no change (80.6 % vs v7 79.4 %, 160 g).

**Risk 1 — rivals that value shops like us → economist-v9 = v8 + cheap anchor:** diagnosis (auction dumps): copies of v7 all wait for the same top-3 stores at ≈ 50k, 17/40 stores (incl. rank 4–8) go unbid early, late storeless copies panic-pay ≈ 90k. v9, while storeless, takes one shaded final shot capped at 10 % of start (≈ 10k) on any store ranked ≤ 8; owning only that anchor store, it then goes all-in (balance − 8k) on a top-2 remaining store. Sweeps (240 g stress / 160 g standard): anchor .05/.1/.2 → 49.6/51.7/49.6 %; rank 5/8/10 → 46.3/51.7/50.8 %; shaded anchor 53.3 %; + anchorK2 2 → **53.8 %** (v7 29.6 %); dropping the top-3 target (k1 0) 37.5 %.

**Final paired benchmark (seeds 1001+/2001+/3001+, every strategy in the same games):**

| field | games | v7 | v8 | **v9** |
|---|---|---|---|---|
| standard: field/smart/aggressive/mirror/targeters | 200 | 84.0 % | 83.5 % | **83.5 %** (top-3 96.0 %) |
| rivals like us: targeters7/mirror7/mirror7x | 240 | 12.5 % | 19.6 % | **54.6 %** (top-3 85.0 %, rank 2.14) |
| ↳ mirror7 (20 jittered v7) | 80 | 3.8 % | 1.3 % | **71.3 %** |
| ↳ mirror7x (20 exact v7, ties) | 80 | 3.8 % | 25.0 % | **58.8 %** |
| self-play: mirror9/mirror9x (20 v9 copies) | 120 | 0.0 % (3.3 % losses) | 0.0 % | **5.0 %** (= fair share 1/21) |

0 bankruptcies / 0 DNQ for v8/v9 everywhere.

**Language speed (would a faster language help?)** Same 120 games (mirror7x + targeters7, seeds 4001+), only our seat's delay changes:

| our seat | v7 | v8 | v9 |
|---|---|---|---|
| default (5–30 ms one-way, 0 ms client) | 19.2 % | 28.3 % | 50.8 % |
| +2 ms client processing per bid (≈ any slower language) | 20.8 % | 28.3 % | 50.8 % |
| +10 ms client processing per bid | 18.3 % | 24.2 % | 48.3 % |
| network 40–80 ms (far from server) | 19.2 % | 21.7 % | 47.5 % |
| network 1–3 ms (next to server) | 42.5 % | 43.3 % | 58.3 % |

Measured Node overhead (`arena/client-overhead.mjs`, instant local stub): JSON.parse of an auction event 0.001 ms; HTTP client on top of a bare TCP round trip **0.06 ms p50 / 0.26 ms p99**; strategy decision 0.1 ms (live). ⇒ A rewrite could save < 0.3 ms, which the sim shows has no effect (even +2 ms changes nothing). What matters is (a) never tying (v8/v9 top-up) and (b) network distance to the server; v9 is the least latency-sensitive (− 3 to + 8 pts) because it does not depend on winning races.

→ **PROMOTE: CHAMPION = economist-v9.** `npm test` 16/16.

**Live check (real server, map s40a-01, 21 bots: v9, **v7 × 6**, v8, v5 × 2, saboteur × 2, ultimate × 2, raider-pro, v3, whale, early-jumper, hoarder, sniper, v2; 10 s rounds, 500 ticks × 500 ms, 661 s):** v9 **1st 3,511,605** (2 stores, 0 overflow, 1 rejection = the duration probe) · v8 2nd 3,231,372 · saboteur 3rd 2,718,143 · best v7 copy 4th 2,028,084, the other five v7 copies 11th–17th.

## 2026-12-05 — unknown game length, field size, unfamiliar maps (lead)

Organizers: the length will be "around 500", exact value unknown. Sim now models it like the live runner: `--tick-hint N` (bots told a possibly wrong length, corrected at PLAYING start by the duration probe, clamped into the server's 10-tick window) and `--test-ticks known|unknown|N` (test seat only).

**v9 win %, real length 400–600, 120 games per cell (hard mix field/smart/mirror/targeters/targeters7/mirror7, seeds 5001+):**

| real T | told exact | told "500" | told nothing | v7 told nothing |
|---|---|---|---|---|
| 400 | 67.5 | 67.5 | 70.0 | 58.3 |
| 450 | 65.8 | 65.8 | 68.3 | 58.3 |
| 500 | 65.8 | 65.8 | 70.0 | 59.2 |
| 550 | 67.5 | 67.5 | 69.2 | 59.2 |
| 600 | 67.5 | 66.7 | 71.7 | 58.3 |

Asymmetric (rivals told "500" or nothing, only our seat varies): all cells 65.8–71.7 %, our hint never helps. ⇒ No measurable effect; **run without `--playing-ticks`**.

Length NOT given (Sunday setting): standard fields 120 g (seeds 7001+) v7 85.0 % / v9 80.0 % (top-3 96.7 % both); rivals like us 120 g v7 15.8 % / **v9 62.5 %**; unfamiliar maps comp20/comp30/scarce/edge 160 g v7 66.9 % / v9 65.6 % (top-3 87.5 / 89.4 %); field size 16 bots v7 59.4 / v9 65.6 %, 26 bots v7 34.4 / **v9 52.1 %**. 0 losses for v9 everywhere.

Full summary + risk register: `spice-agent/results-summary.html`.

## 2026-12-06 — competition readiness: new-game reload fix (lead)

**Bug found in a 3-round rehearsal** (one `--stay` bot started before the organizers published the game): publishing a game switches the server's map without any SSE event, so the bot kept the previous map (24 shops instead of 40). Its "my store" lookup failed, the duration probe silently skipped, and it ordered 5-tick contracts against a 4-tick cap: every contract rejected, 0 revenue, last place.

**Fix (runner only, strategy unchanged):** game fingerprint (game name + map id + store ids) checked every 0.5 s in LOBBY/FINISHED, on every state refresh and on any auction event for an unknown store; a change reloads map/stores/suppliers and replays held SSE events. Any "limit of N ticks" rejection now teaches the contract cap; the probe logs when skipped and retries up to 10×. Per-round latency/guard stats reset.

**Verified:** 3-round rehearsal (maps s40a → s40b → Default, organizer flow init → publish → start-auction, bot started once): 4th, **1st**, 2nd of 8, 2 shops every round, 0 rejected contracts. Competition timing (unseen generated map, 21 bots, 500 ticks × 2 s, 10 s rounds, length hidden): v9 **2nd** of 21 (2.97M) behind v8 (3.77M), 2 shops, 0 overflow. `npm test` 16/16.
