#!/usr/bin/env bash
# Prints the newest full agent report for a task. Usage: bash growth/pilot/show-report.sh T_xxx
set -euo pipefail
cd "$(dirname "$0")/../.."
node --no-warnings growth/cli.mjs report "$1"
