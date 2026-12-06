# Spice Rush: competition runbook

Bot: `spice-agent/src/runner.mjs`, strategy `champion` = **economist-v9**. Node.js ≥ 22, no `npm install`.

## A. Before Sunday: test

```bash
# 0. code + unit tests
cd ~/Projects/SpiceRush && git pull
cd spice-agent && npm test                                   # expect: pass 16, fail 0

# 1. offline simulator: win rate, game length unknown (≈ 1 min)
cd ~/Projects/SpiceRush
node .github/skills/spice-tournament/scripts/winrate.mjs --strategies economist-v9,economist-v7 --games 60 --no-known-ticks

# 2. local organizers' server (terminal 1, leave running; stop with Ctrl+C, NEVER Ctrl+Z)
mvn -f game-server/pom.xml spring-boot:run -Dspring-boot.run.profiles=local
#    ready when http://localhost:8080/player/index.html opens. A restart wipes all maps and games.

# 3. upload test maps (after EVERY server restart); note the printed mapId
cd ~/Projects/SpiceRush/spice-agent
node arena/upload-map.mjs maps/suites/s40a/map-01.json        # 40 shops
node arena/upload-map.mjs maps/suites/s40b/map-01.json        # 40 shops, lower population
#    a brand-new map nobody has seen (change the seed for another one):
node maps/generate.mjs --players 20 --seed 4242 --set storesPerPlayer=2 --out /tmp/new.json && node arena/upload-map.mjs /tmp/new.json

# 4. full 21-bot game on the real server (≈ 11 min), game length hidden from the bots
node arena/live-arena.mjs --strategies 'economist-v9,economist-v7*6,economist-v8,economist-v5*2,economist-v6,ultimate-v2,ultimate*2,raider-pro,economist-v3,whale,early-jumper,hoarder,sniper,economist-v2' \
  --map-id <mapId> --ticks 500 --tick-ms 500 --round-s 10 --no-pass-ticks --analyze
#    exact Sunday timing (≈ 25 min): same command with --tick-ms 2000
#    watch: http://localhost:8080/player/index.html  key: spectator00000000000000000000000
#    our bot's log: tail -f /tmp/spice-arena/game-<id>/Team_Alpha.log

# 5. the exact Sunday command, by hand, over several rounds (terminal 2)
SPICE_API_KEY=alpha-key-0000000100000000000000 node src/runner.mjs --stay
#    Player Console → Organizer controls → secret changeme-local → "Start default game".
#    When it finishes, click "Start default game" again: the log must show "new game detected … ready: phase=LOBBY".
```

`--tick-ms` must be ≥ 500 (server minimum). Only one game runs on a server at a time.

## B. Sunday: play

One line (fill in the key and URL; start it any time before the auction, leave it running for all 3 rounds):

```bash
cd ~/Projects/SpiceRush/spice-agent && SPICE_API_KEY='<our-team-key>' SPICE_SERVER='https://<competition-server>' caffeinate -i node src/runner.mjs --stay 2>&1 | tee -a bot.log
```

Optional checks before starting:

```bash
cd ~/Projects/SpiceRush/spice-agent && git pull && npm test     # pass 16
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' "https://<competition-server>/game/state" -H "X-Api-Key: <our-team-key>"   # 200 + small time
```

The team name comes from the API key (`GET /teams/me`); nothing to set. Optional display name (LOBBY only): add `--display-name "Our Name"`.

No `--playing-ticks` (learned from the server), no `--strategy` (champion = economist-v9).

### Log lines

| line | meaning |
|---|---|
| `ready: phase=LOBBY stores=N zones=M` | map loaded; N must match the competition map (40) |
| `stream connected` | live events flowing |
| `new game detected (…) — reloading map and state` | organizers published the next round/map; bot reloaded |
| `won? "<shop>" for <amount> (HIGH_BIDDER)` | shop won (expect 2 per round, at least 1) |
| `max contract duration=50 playingTicks≈500 (window 500-509 …)` | game length found |
| `GUARD skipped contract …` | normal: cash floor at work |
| `FINISHED position=X/Y score=…` | round over |
| `NO STORE OWNED` | must never appear (lost round) |

### If something goes wrong

| problem | action |
|---|---|
| bot exited / crashed / laptop slept | run the same start command again immediately (resumes mid-auction or mid-game) |
| exit code 2, `401`/`403` in log | wrong key or URL: check `SPICE_API_KEY` / `SPICE_SERVER` |
| `ready:` shows the wrong shop count after the organizers published | Ctrl+C, wait for the prompt, start again |
| optional extra safety between rounds | after `FINISHED`, once the next game is published: Ctrl+C → start again (never during an auction) |
| v9 clearly misbehaving | Ctrl+C, then `caffeinate -i node src/runner.mjs --stay --strategy economist-v7 2>> bot.log` (between rounds if possible) |

Rules: exactly **one** copy per API key · laptop lid open, charger in, wired/stable network · never run `arena/live-arena.mjs` against the competition server.
