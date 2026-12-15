#!/usr/bin/env bash
# start.sh で起動した n8n を止める（データは .n8n-data に残る）。Docker で起動したときは docker compose ... down を使う。
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
PID_FILE="$DIR/.n8n-data/n8n.pid"
if [ ! -f "$PID_FILE" ]; then echo "start.sh で起動した n8n はありません"; exit 0; fi
PID="$(cat "$PID_FILE")"
if kill -0 "$PID" 2>/dev/null; then
  # npx の子（n8n 本体）ごと止める
  pkill -TERM -P "$PID" 2>/dev/null || true
  kill -TERM "$PID" 2>/dev/null || true
  echo "止めました（pid $PID）"
else
  echo "もう止まっています"
fi
rm -f "$PID_FILE"
