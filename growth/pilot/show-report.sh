#!/usr/bin/env bash
# Prints the newest full agent report for a task. Usage: bash growth/pilot/show-report.sh T_xxx
set -euo pipefail
cd "$(dirname "$0")/../.."
F=$(sqlite3 -readonly growth/.data/growth.db "SELECT path FROM evidence WHERE task_id='$1' AND method='agent_report' ORDER BY created_at DESC LIMIT 1")
cat "growth/.data/$F"
