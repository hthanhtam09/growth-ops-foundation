#!/usr/bin/env bash
# Runs one pilot task end to end: propose -> ready -> run -> show.
# Usage: bash growth/pilot/run-pilot.sh growth/pilot/01-first-opportunities.json
set -euo pipefail
cd "$(dirname "$0")/../.."
cli() { node --no-warnings growth/cli.mjs "$@"; }
FILE="${1:-growth/pilot/01-first-opportunities.json}"
ID=$(cli propose "$FILE" | grep -m1 '"id"' | cut -d'"' -f4)
echo "task: $ID"
STATE=$(cli task "$ID" | grep -m1 '"state"' | cut -d'"' -f4)
[ "$STATE" = "proposed" ] && cli move "$ID" ready > /dev/null
START=$(date +%s)
cli run-task "$ID"
echo "elapsed_seconds: $(( $(date +%s) - START ))"
cli task "$ID"
