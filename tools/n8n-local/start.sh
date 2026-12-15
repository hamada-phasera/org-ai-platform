#!/usr/bin/env bash
# Docker が無い環境向け: npx で n8n を起動する（FLOW の発表用。Work IQ とは無関係）。
#   ./tools/n8n-local/start.sh   → http://localhost:5679（127.0.0.1 だけで待つ）
# データは tools/n8n-local/.n8n-data（git 管理外）。止めるのは ./tools/n8n-local/stop.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
DATA="$DIR/.n8n-data"
PORT="${FLOW_N8N_PORT:-5679}"
mkdir -p "$DATA"
if [ -f "$DATA/n8n.pid" ] && kill -0 "$(cat "$DATA/n8n.pid")" 2>/dev/null; then
  echo "もう動いています（pid $(cat "$DATA/n8n.pid")）: http://localhost:$PORT"
  exit 0
fi
export N8N_USER_FOLDER="$DATA"
export N8N_PORT="$PORT"
export N8N_LISTEN_ADDRESS=127.0.0.1
export N8N_HOST=localhost
export WEBHOOK_URL="http://localhost:$PORT/"
export N8N_SECURE_COOKIE=false
export N8N_DIAGNOSTICS_ENABLED=false
export N8N_PERSONALIZATION_ENABLED=false
export GENERIC_TIMEZONE=Asia/Tokyo
nohup npx --yes n8n start > "$DATA/n8n.log" 2>&1 &
echo $! > "$DATA/n8n.pid"
echo "起動しました（pid $(cat "$DATA/n8n.pid")）。初回は依存の取得に数分かかります。"
echo "  画面: http://localhost:$PORT   ログ: $DATA/n8n.log"
