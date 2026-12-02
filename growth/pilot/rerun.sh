#!/usr/bin/env bash
# Sends a task in review back for one more run, then shows the full report. Usage: bash growth/pilot/rerun.sh T_xxx
set -euo pipefail
cd "$(dirname "$0")/../.."
node --no-warnings growth/cli.mjs move "$1" rework --reason="${2:-rerun}" > /dev/null
START=$(date +%s)
node --no-warnings growth/cli.mjs run-task "$1"
echo "elapsed_seconds: $(( $(date +%s) - START ))"
bash growth/pilot/show-report.sh "$1"
