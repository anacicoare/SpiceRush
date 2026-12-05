#!/usr/bin/env bash
# Ensure the local Spice Rush server is up (start it in the background if not). Prints phase on success.
#   bash .github/skills/spice-live-arena/scripts/ensure-server.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
LOG="${SPICE_SERVER_LOG:-/tmp/spice-server.log}"
URL="${SPICE_SERVER:-http://localhost:8080}"

status() { curl -sf "$URL/admin/status" -H 'X-Admin-Secret: changeme-local' 2>/dev/null; }

if out="$(status)"; then
  echo "server up: $(echo "$out" | head -c 60)"
  exit 0
fi

echo "starting server (log: $LOG) ..."
nohup mvn -q -f "$ROOT/game-server/pom.xml" spring-boot:run -Dspring-boot.run.profiles=local > "$LOG" 2>&1 &
for _ in $(seq 1 120); do
  if out="$(status)"; then echo "server up: $(echo "$out" | head -c 60)"; exit 0; fi
  if grep -q "BUILD FAILURE\|APPLICATION FAILED" "$LOG" 2>/dev/null; then tail -30 "$LOG"; exit 1; fi
  sleep 1
done
echo "server did not start in 120 s"; tail -30 "$LOG"; exit 1
