---
name: spice-tournament
description: 'Run Spice Rush offline simulator tournaments and paired A/B comparisons of a candidate strategy vs the champion. Use when: evaluating a new strategy, tuning parameters, deciding promotion to champion, checking regressions, comparing strategies statistically across configs (short/long/crowded/sparse/random maps).'
argument-hint: 'candidate strategy name, e.g. economist-v2'
---

# Spice Rush tournaments

The simulator (`spice-agent/sim/`) runs the real strategies and the real `World` through a faithful port of the Java
engine. A 50-tick, 8-bot game takes about 25 ms, so use plenty of seeds.

## Which tool
| Goal | Command |
|---|---|
| **Promotion decision** (candidate vs champion, paired, all configs) | `node .github/skills/spice-tournament/scripts/compare.mjs --candidate <name> --seeds 30` |
| Quick smoke test (no exceptions, sane scores) | `node spice-agent/sim/tournament.mjs --strategies <name>,baseline --seeds 5 --ticks 20` |
| Multi-strategy league table | `node spice-agent/sim/tournament.mjs --strategies a,b,c,d --bots 8 --seeds 40 --ticks 50` |
| Strategies vs a 21-bot preset field | `node spice-agent/sim/tournament.mjs --strategies a,b --field-preset smart [--field 19] --map suite:comp20` |
| **Robustness league** (suites × presets × ticks) | `node .github/skills/spice-tournament/scripts/league.mjs --strategies a,b,c --seeds 4 [--ticks-list 50,150,400]` |
| Parameter sweep | loop `compare.mjs --candidate X --param candidate:key=v` over values (see below) |
| Engine unit tests | `cd spice-agent && npm test` (= `node --test test/*.test.mjs`; `node --test test/` does NOT work) |

## Procedure: promotion check
1. Smoke test first: `node spice-agent/sim/tournament.mjs --strategies <name>,baseline --seeds 5 --ticks 20`. The
   `errors` column must be 0. Strategy exceptions are swallowed by the sim, so a buggy strategy can look merely weak.
2. Run the paired comparison: `node .github/skills/spice-tournament/scripts/compare.mjs --candidate <name> --seeds 30 --json /tmp/cmp-<name>.json`
   - Opponents default to `economist,baseline`. Add archetypes as they are implemented (e.g. `--opponents whale,sniper,raider,sloppy,economist`). A candidate must win against a **mixed** field, not only weak bots.
   - The configs are `short` (50 ticks, 8 bots), `long` (600 ticks, ticks known), `crowded` (20 bots, closest to the competition), `sparse` (4 bots) and `random` (random maps, 12 bots).
3. Read the verdict:
   - `PROMOTE` needs: at least one config BETTER (t ≥ 2), none WORSE, no strategy errors, and no DNQ rate above the champion's.
   - A DNQ round ranks the team below every store owner in the combined standings, whatever its score (GameService `statusRank`). Never trade DNQ risk for score.
4. If promoted: set `CHAMPION` in `spice-agent/src/strategies/index.mjs`, and paste the table into `spice-agent/RESULTS.md` (see the `spice-iteration` skill).
5. Promotions also require a live arena confirmation (see the `spice-live-arena` skill), because the sim can be wrong.

## Field presets (`spice-agent/sim/field.mjs`)
All opponents are jittered (±30% numeric defaults), seeded. Use with `compare.mjs --opponents <preset>`,
`tournament.mjs --field-preset <preset>`, `league.mjs --presets a,b`.
| preset | mix | tests |
|---|---|---|
| `field` | uniform over all archetypes (incl. ultimate) | unknown field (default for gen20/gen24/genlong/genmid) |
| `smart` | 60% {ultimate, economist-v3, economist-v2} + 40% random | competent rivals |
| `mirror` | 100% ultimate | everyone copies our idea (late-round patience edge vanishes) |
| `aggressive` | 60% {whale, early-jumper, hoarder} + 40% random | overbidding, supply hogging |
| `weak` | 60% {baseline, sloppy, sniper} + 40% random | soft field (upper bound) |
| `mirror7` / `targeters7` | 100% economist-v7 / 30% {economist-v7, economist-v5, saboteur} + 70% random | rivals value shops exactly like us |
| `mirror7x` | 100% economist-v7, **no jitter** (`PRESET_JITTER`) | exact copies → exact round-number bid ties (first arrival wins) |
| `mirror9` / `mirror9x` | 100% economist-v9 (x = no jitter) | self-play: every rival runs our champion (fair share = 1/21 ≈ 4.8 %) |

## winrate.mjs latency flags
`--test-latency lo,hi` and `--test-proc-ms N` (fixed client delay before each bid send) apply only to the test seat;
`--field-latency lo,hi` to all other seats. Default: every seat [5,30] ms one-way, procMs 0 (sim lineup entries accept `latency`/`procMs`).

## winrate.mjs game-length flags
Default: every bot is told the exact length. `--no-known-ticks`: nobody is told (Sunday setting); `--tick-hint N`: every bot is
told N (possibly wrong); `--test-ticks known|unknown|N` overrides the test seat only. As in the live runner, the duration probe at
PLAYING start (limit = 10 % of ticks) corrects the length to its 10-tick window.

## compare.mjs configs
`short long crowded sparse random gen20 gen24 genlong edge` plus:
- `stress`: comp20 suite, 21 bots, 50 ticks, preset cycles smart/mirror/aggressive by `seed % 3` (ignores `--opponents`; use seeds divisible by 3).
- `genmid`: comp20 suite, 21 bots, 150 ticks, ticks unknown, `field`.
`--configs all` runs everything. Columns include `cand worst` and loss% (bankrupt/DNQ).

## league.mjs
Seats ONE copy of each `--strategies` entry into every (suite, preset, ticks, seed) game (`--bots 21`, rest from the
preset; seats rotate). Reports per strategy: robust = mean over suites of mean rank (lower = better, primary sort),
mean rank, mean effective score, worst, loss%, win%, errors; plus per-suite / per-preset / per-ticks tables
(`rank · score · loss%`). Flags: `--suites comp8,comp16,comp20,comp24,comp30,edge --presets field,smart,mirror,aggressive
--seeds N --ticks 50 | --ticks-list 50,150,400 [--known-ticks] [--workers N] [--json out.json]`.
Not paired: use it to rank candidates for robustness, then gate with `compare.mjs`.

## Parameter sweep
```sh
for v in 0.4 0.5 0.6 0.7; do
  node .github/skills/spice-tournament/scripts/compare.mjs --candidate economist --champion economist \
    --param candidate:bidValueFraction=$v --configs short,crowded --seeds 20 | grep -E "^\| (short|crowded)|OVERALL"
done
```
Comparing a strategy against itself with one changed param isolates that param's effect.

## Interpreting results
- Paired Δ with ±SE is the main number. The mean score alone is noisy: auction order and seat dominate the variance.
- Look at the `spend` and `DNQ` columns. Most gains and losses come from the auction.
- When scores look suspicious, rerun with `--verbose` on `sim/tournament.mjs` and inspect one seed.
- The sim cannot model rival *humans*. Opponent mixes are a proxy, so prefer robust gains over gains against one archetype.

## Pitfalls
- `--known-ticks` gives bots `playingTicks` during the auction. Live, that needs `--playing-ticks` on the runner. Test both.
- A lineup must have at least as many bots as stores to make the auction competitive (Default map has 24 stores).
  With 4–8 bots, many stores go for 1 credit, which inflates scores compared to the competition.
- Keep seeds identical between candidate and champion runs. `compare.mjs` handles this.
