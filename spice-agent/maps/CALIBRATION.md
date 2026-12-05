# Map generator calibration (Spice Map Owner)

Generator: [generate.mjs](generate.mjs). Reproduce: `node maps/calibrate.mjs --seeds 20 --players 8`.

## Model and evidence from the Default map
| step | rule | Default evidence |
|---|---|---|
| stores | round(storesPerPlayer × players) | 24 = 3 × 8 |
| k-zone stores | round(stores × zonesPerStoreDistribution[k] %) | round(24 × 0.21) = 5 two-zone stores |
| zones | ceil(Σ memberships / targetStoresPerZone), ≥ 2 stores each (allowZoneMonopoly=false) | ceil(29 / 4) = 8 |
| zone sizes | memberships split evenly (floor/ceil) | 5 zones × 4 + 3 zones × 3 = 29 |
| population | total = populationPerPlayer × players; zone raw = avg × (size/meanSize)^0.78 × U(1 ± populationVariationLimitPercent); normalised; rounded to 10 | 2,680; 4-store zones average 362, 3-store zones 290 (hence the exponent 0.78) |
| zone shelf | round10(rawPop × demandPerCustomer × shelfCapacityRemainingDemandPercent % × (1 + startingDemandVariationLimitPercent %)) × U(1 ± 5 %) | 1.66 × 0.45 × 1.35 = 1.008 × pop; Default 4-store zones have shelf = pop exactly; Σ zone shelves (2,730) − Σ pops (2,680) = 50 = normalisation residue |
| store shelf | max zone shelf over the store's zones | exact for all 5 multi-zone stores |
| supplier capacity | total = supplierCapacityMultiplier × demandPerCustomer × population = 5,027; cap_i = total × w_i / Σw, w_i = U(1 ± supplierVariationLimitPercent) | Σ = 5,027 exactly |
| supplier price | round(basePrice × w_i / mean w) — cheap suppliers have less capacity | price = round(22 × cap/mean cap) holds for all 7 Default suppliers |
| names | unique picks from generation.json `names.{zones,stores,suppliers}` | — |

Unknowns (vary them in suites, do not assume): whether `supplierCount` (7) scales with players (we keep it fixed, as in generation.json → 20-player maps have 7 suppliers of ~1,800 capacity each); `demandPerCustomer` at game time (server 1.5 vs generation.json 1.66); the true spatial adjacency of multi-zone stores (we pick zones with the most free slots, random tie-break).

## Generated (players = 8, 20 seeds) vs Default
| quantity | Default | generated players=8, 20 seeds: mean [min–max] |
|---|---|---|
| stores | 24 | 24 [24–24] |
| zones | 8 | 8 [8–8] |
| multi-zone stores | 5 | 5 [5–5] |
| stores per zone (mean) | 3.63 | 3.63 [3.63–3.63] |
| stores per zone min / max | 3 / 4 | 3 [3–3] / 4 [4–4] |
| duopoly zones | 0 | 0 [0–0] |
| population total | 2680 | 2680 [2680–2680] |
| zone population mean | 335 | 335 [335–335] |
| zone population min / max | 220 / 450 | 219 [170–280] / 455 [410–510] |
| shelf mean (per store) | 357.92 | 352.58 [299.58–419.58] |
| shelf min / max | 220 / 440 | 220 [180–340] / 465.50 [370–510] |
| Σ shelf / Σ population | 3.21 | 3.16 [2.68–3.76] |
| supplier price mean | 21.86 | 22.02 [21.71–22.14] |
| supplier price min / max | 18 / 24 | 18.60 [18–20] / 25.20 [23–27] |
| supplier capacity total | 5027 | 5027 [5027–5027] |
| supplier capacity min / max | 593 / 793 | 606.10 [577–640] / 820.40 [765–868] |
| reservation price 3×avg | 65.57 | 66.06 [65.14–66.43] |

Without the population↔zone-size coupling (`--set popStoreExponent=0`) shelf mean drops to 347 and pop min/max to 239/428, so the coupling is kept.

## Suites (`maps/suites/<name>/`, manifest `suite.json`)
| suite | maps | players | stores | zones | multi-zone | population | shelf mean | price mean | capacity/pop |
|---|---|---|---|---|---|---|---|---|---|
| comp8 | 12 | 8 | 24 | 8 | 5 | 2,680 | 346 | 22.0 | 1.876 |
| comp16 | 10 | 16 | 48 | 15 | 10 | 5,360 | 379 | 22.0 | 1.876 |
| comp20 | 12 | 20 | 60 | 19 | 13 | 6,700 | 364 | 22.0 | 1.876 |
| comp24 | 10 | 24 | 72 | 22 | 15 | 8,040 | 385 | 22.0 | 1.876 |
| comp30 | 8 | 30 | 90 | 28 | 19 | 10,050 | 370 | 22.1 | 1.876 |
| edge | 10 | 20 | 60 | 19–31 | 13–30 | 6,700 | 165–391 | 14–30 | 1.49–1.88 |
| scarce | 10 | 20 | 60 | 19 | 13 | 6,700 | 350–382 | 21.7–22.3 (min 15–21, max 24–31) | 0.45–0.675 |
| mono | 10 | 20 | 60 | 21–24 | 22–28 (2–5 three-zone) | 6,700 | 303–379 | 21.9–22.3 | 1.876 |
| big | 8 | 24–30 | 72–90 | 23–33 | 15–19 | 8,040–10,050 | 323–378 | 21.9–22.3 | 1.876 |

`supplyRatio` (in `mapStats`, all manifests) = Σ supplier capacity / willing demand at price = reservation/2 with the
game-time demandPerCustomer 1.5, i.e. Σcap / (0.75 × population). Default and all comp suites: **2.50**. scarce: 0.60–0.90.

### Stress presets (iteration 4, `build-suite.mjs --preset scarce|mono|big`, parameters swept per map, see `PRESETS`)
| suite | swept parameters (per map) | everything else |
|---|---|---|
| scarce | supplyRatio 0.60 → 0.90 linear (supplierCapacityMultiplier = ratio × 0.75 / 1.66 = 0.271–0.407); supplierCount 3/4/5 (i mod 3); supplierVariationLimitPercent 30/35/40/45 (i mod 4) | generation.json |
| mono | allowZoneMonopoly=true; monopolyZones 2/3/4 (i mod 3); crowdedZones 2/3/4 (⌊i/3⌋ mod 3) of size U{6..8}; zonesPerStoreDistribution {2: 30–40 %, 3: 3–8 %}; popStoreExponent 0.30–0.78 (so lone zones are not always tiny: 110–180 pop) | generation.json |
| big | players 24 → 30 linear (stores = 3 × players, population = 335 × players); targetStoresPerZone 3.0–4.0; supplierCount 7/10/14 (i mod 3) | generation.json |

Generator knobs added for mono (off by default; Default-calibrated output and all older suites are byte-identical):
`monopolyZones` (needs `allowZoneMonopoly=true`), `crowdedZones`, `crowdedZoneSize` [min,max]. Remaining memberships are
split evenly over ⌈rest / targetStoresPerZone⌉ zones (≥ 2 each). The server has no monopoly rule (MapUploadService only
requires ≥ 1 store per zone reference), so `validate.mjs` accepts lone zones when `meta.overrides.allowZoneMonopoly` is true.
Multi-zone stores fill the zones with the most free slots first, so crowded zones are dominated by multi-zone stores and
lone zones are almost always single-zone stores.

Edge profiles (one per map, [build-suite.mjs](build-suite.mjs) `EDGE_PROFILES`): 01 tight-capacity (multiplier 0.9), 02 small-shelves (45 → 25 %), 03 multizone-50, 04 duopoly-heavy (target 2.4 → 20 of 31 zones are duopolies), 05 price-spread-35, 06 uneven-pop (±80 %), 07 cheap-suppliers (base 14, ±35 %), 08 expensive-suppliers (base 30, ±35 %), 09 multizone-3 (20 % three-zone stores, 4 suppliers), 10 combo.

All 62 maps pass `validate.mjs`. Uploaded to the local server (each accepted by MapUploadService): comp20-01 → mapId 2, edge-01 → 3, comp8-01 → 4, comp16-01 → 5, comp24-01 → 6, comp30-01 → 7, edge-10 → 8.
Iteration 4: scarce/mono/big (28 maps) pass `validate.mjs`; `map-01` of each exported to `/tmp/maps/<suite>-1.zip` and
round-trip checked (unzip -t, YAML re-parsed and compared to the JSON). Not uploaded yet (live server owned by QA).

## Robustness snapshot (2026-12-05, 20 bots: economist-v3, economist-v2, whale, early-jumper, sniper, raider; 50 ticks)
Suite tournaments (12 seeds): comp20 — v2 245k (rank 4.8), v3 239k (5.2), no bankruptcies for either; edge — v2 262k (4.1), v3 241k (5.4).

Per-map (6 seeds each, edge suite):
| map | profile | v3 mean | v3 min | v3 rank | v2 mean | v2 rank | v3 bankrupt |
|---|---|---|---|---|---|---|---|
| 01 | tight-capacity | 242k | 168k | 4.7 | 232k | 5.0 | 0/24 |
| 02 | small-shelves | 242k | 192k | 4.6 | 249k | 4.6 | 0/24 |
| 03 | multizone-50 | 237k | 187k | 4.7 | 240k | 4.8 | 0/24 |
| 04 | duopoly-heavy | 234k | 153k | 5.0 | 225k | 5.2 | 0/24 |
| 05 | price-spread-35 | 261k | 169k | 4.7 | 268k | 4.5 | 0/24 |
| 06 | uneven-pop | 280k | 142k | 5.2 | 274k | 5.0 | 0/24 |
| 07 | cheap-suppliers | 182k | 137k | 4.9 | 178k | 5.0 | 0/24 |
| 08 | expensive-suppliers | 298k | **0** | 4.6 | 277k | 5.8 | **1/24** |
| 09 | multizone-3 | 255k | 170k | 5.0 | 260k | 5.1 | 0/24 |
| 10 | combo | 242k | 165k | 4.7 | 236k | 4.8 | 0/24 |

Finding: **expensive-suppliers (base 30, prices 21–40) bankrupts the economists.** 16 seeds on edge/map-08: v3 bankrupt 3.1 % (2/64), v2 1.6 % (1/64); auction spend rises to ~57k (vs ~36k on comp20) and the first contract prepayments at tick 3–4 push cash ≤ 0 (seed 1: v3 spent 61.7k on stores, bankrupt tick 4; v2 spent 68.1k, bankrupt tick 3). The cash floor / contract sizing must scale with the supplier price level, and store bids must leave room for one contract cycle at the most expensive needed supplier.
