---
name: spice-live-arena
description: 'Run Spice Rush bots in live games against the real local Java game server and diagnose problems. Use when: live arena validation, confirming a champion before promotion, testing reconnect/restart/429/phase transitions, measuring bid latency or snipe timing, analysing server logs for rejected requests, overflow, stockouts, queued contracts.'
argument-hint: 'strategies lineup, e.g. economist,baseline*3'
---

# Live arena on the real server

The simulator can be wrong, so the live server is the source of truth. Only **one game runs per server**. Never start two arenas at once, and never run one while another agent's arena is running (check `/admin/status` phase first).

## Procedure
1. **Server up.** Run `bash .github/skills/spice-live-arena/scripts/ensure-server.sh`. It is idempotent and starts Maven in the background if needed. The log is at `/tmp/spice-server.log`. A server restart wipes all data, including the arena team keys. `arena/keys.mjs` recovers them via reset-key.
2. **Run a game.** Use a background terminal; games take auction (~stores × round-s) + ticks × tick-ms:
   ```sh
   cd spice-agent && node arena/live-arena.mjs --strategies economist,baseline,baseline,baseline \
     --ticks 30 --tick-ms 500 --round-s 1 --analyze --out /tmp/arena-<label>.json
   ```
   - Up to 30 bots: the 8 demo teams plus "Arena NN" teams (keys cached in `arena/.keys.json`).
   - `--games N` aggregates N games. `--force` cancels a stuck running game.
   - `--param <strategy>:k=v` passes strategy params. `--bot-arg IDX=--flag=value` passes runner flags to one bot.
   - `--restart-bot IDX@TICK` kills and restarts a bot mid-game (resume test).
   - `--bot-arg IDX=--debug-drop-stream-at-tick=10` drops the SSE stream (reconnect test).
   - Per-bot logs: `/tmp/spice-arena/game-<id>/<team>.log`.
3. **Analyze.** `node arena/analyze-log.mjs [--game ID]` gives, per team: bids, contracts, cancels, prepaid spend, rejections grouped by message, the first contract relative to PLAYING start, and delivered vs expected units (a shortfall means shelf overflow or delayed activation).
4. **Compare with the sim.** Run the same lineup and ticks in `sim/tournament.mjs`. Report divergences > 10% in score or behaviour (stores won, contracts, rejections) to the Sim Engineer with log lines.

## Checklist (report pass/fail for each)
| Check | How |
|---|---|
| Every bot connected before the auction | arena waits for lobby `connected`; look for "stream connected" in bot logs |
| No bids landing after deadline | analyzer rejections: `ROUND_EXPIRED` |
| Bid cooldown respected | no `BID_RATE_LIMITED` / 429 |
| Store priced before first delivery | no sales at price 0; runner logs `price store=` before tick 2 |
| Tick-0 contracts before tick 1 | server log `contract submitted` before `tick=1` |
| No duplicate contracts after restart/reconnect | contract count per tick in the analyzer |
| Contracts not left QUEUED | `activated=` in tick lines vs submissions |
| No overflow | delivered vs expected units |
| Clean exit on FINISHED | arena prints the leaderboard; no orphan `runner.mjs` processes (`pgrep -f runner.mjs`) |

## Timing measurements
- Bid path: from the auction OPEN event to the accepted bid (runner `bid ... accepted` timestamp minus event time). Target < 50 ms local.
- Tick path: from the tick event to the last action sent. Target < 100 ms. Ticks can be 500 ms apart.
- The snipe margin must cover RTT + server lock contention. With 20 bots, measure how many final bids get `ROUND_EXPIRED`.

## Pitfalls
- Piping arena output through `| tail` can hide the leaderboard if a child hangs. Use `--out` / `--json` instead.
- The shared terminal: sending a new command to a terminal running an arena interrupts it. Use background terminals.
- The leaderboard `classificationStatus` = `DNQ` means the bot won no store. That is a critical failure: it ranks below every store owner in the competition standings.
