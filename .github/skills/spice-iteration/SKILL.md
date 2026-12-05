---
name: spice-iteration
description: 'Run one improvement iteration of the Spice Rush bot as team lead: pick hypotheses, delegate to the Strategist, Bot Engineer, Sim Engineer and QA agents, gate promotion with tournaments and a live arena, and log results. Use when: planning or running the next iteration, promoting a champion, writing a RESULTS.md entry, or writing delegation prompts for the Spice agent team.'
argument-hint: 'iteration goal, e.g. fix long-game DNQ and add sniping'
---

# Iteration loop (lead)

## Procedure
1. **State.** Read `spice-agent/RESULTS.md` (open caveats at the bottom) and `CHAMPION` in `spice-agent/src/strategies/index.mjs`.
   Run the gate on the current champion to get a fresh baseline: `node .github/skills/spice-tournament/scripts/compare.mjs --candidate champion --champion champion --seeds 10` (all TIE is expected; it also catches DNQ and errors).
2. **Hypotheses.** Ask the Spice Strategist for 1–3 hypotheses, each with the mechanic exploited, the expected gain per config, and a spec (template below). Bugs found by QA or the tournaments come first.
3. **Build.** Delegate to the Spice Bot Engineer: one variant per strategy file (forked with the `spice-strategy-dev` scaffold), with params in `DEFAULTS`. Independent variants can be built by parallel subagents because they live in different files. Only the edit to `index.mjs` conflicts, so serialize those.
4. **Opponents.** Make sure the field includes the archetypes from `spice-economics/references/formulas.md`. A candidate that only beats `baseline` proves nothing.
5. **Gate (sim).** For each variant, run `compare.mjs --candidate <id> --opponents <mixed field> --seeds 30`. Tune promising variants with param sweeps. A variant needs `OVERALL: PROMOTE`.
6. **Gate (live).** Delegate to Spice QA: an arena run with the candidate in a 12–20 bot field, plus the robustness checklist. Any severity-high caveat blocks promotion.
7. **Promote.** Set `CHAMPION` in `index.mjs` and append a RESULTS.md entry (template below).
8. **Loop** until two consecutive iterations bring no PROMOTE, then switch focus: robustness, latency, or unexplored configs (ZONE_PARALLEL, random maps, long games).

## Delegation prompt template
```
You are <agent>. Goal: <one sentence>. Read: .github/copilot-instructions.md, <files>, skill <skill-name>.
Do: <numbered concrete steps, files to create/touch>.
Do NOT: touch <files owned by others>; modify organizer code; run a live arena (unless QA).
Acceptance: <commands that must pass + thresholds>.
Return: files changed, commands run with key numbers, open issues with severity.
```

## Strategy spec template (from Strategist)
```
### <id> — <one-line idea>
Mechanic exploited: …
Rules: auction … / pricing … / supply … / cancels … / end game …
DEFAULTS: { key: value, … }
Expected: short +x%, long +y%, crowded …; Risk: …
Measure: <metrics>
```

## RESULTS.md entry template
```
## YYYY-MM-DD — iteration N (<goal>)
Hypotheses: …
| candidate | config | Δ mean ±SE | t | DNQ | verdict |
Live arena: <lineup, ticks, rank/score of candidate>, caveats: …
Decision: champion = <id> (was <id>). Open caveats: [sev] …
```

## Promotion rules (non-negotiable)
- Never promote on one game or one config.
- Never promote with a higher DNQ rate, strategy errors, or a WORSE verdict in any config.
- **Hard loss rules:** cash reaching 0 = bankrupt (no further offers, score 0); no store at the end = lost round. The champion needs 0 % bankrupt and 0 % DNQ on every config and map suite.
- **Map robustness:** the gate must include generated competition-like maps (Spice Map Owner suites, 20+ bots). Judge by the worst map as well as the mean.
- Live confirmation is required for any change to the auction or runner code paths, on a generated map with 20+ bots.
