#!/usr/bin/env bash
# Placeholder deploy script for Dead Chips Anonymous.
# Swap in your real host/registry details — paths and remote are marked TODO.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# ---- config (override via env) ----
PORT="${PORT:-3000}"
DATA_DIR="${DATA_DIR:-$ROOT/data}"
IMAGE="${IMAGE:-dead-chips-anonymous:latest}"
CONTAINER="${CONTAINER:-dead-chips-anonymous}"
# TODO: set for `deploy ssh` / `deploy push`
REMOTE_HOST="${REMOTE_HOST:-}"          # e.g. user@1.2.3.4
REMOTE_DIR="${REMOTE_DIR:-/opt/dead-chips-anonymous}"
NODE="${NODE:-node}"

usage() {
  cat <<'EOF'
Usage: scripts/deploy.sh <command>

Commands:
  check     Verify Node, deps, and unit tests
  start     Run server in foreground (host, production-ish)
  stop      Stop a host process started via start (pid file)
  docker    Build image and run container (data on volume)
  stop-docker
  push      TODO placeholder — rsync/git push to REMOTE_HOST
  all       check + docker

Env:
  PORT=3000  DATA_DIR=./data  IMAGE=dead-chips-anonymous:latest
  REMOTE_HOST=user@host  REMOTE_DIR=/opt/dead-chips-anonymous
EOF
}

cmd_check() {
  echo "==> check"
  command -v "$NODE" >/dev/null || { echo "missing $NODE"; exit 1; }
  echo "node: $("$NODE" --version)"
  if [[ ! -d node_modules ]]; then
    echo "==> npm install"
    npm install --omit=dev
  fi
  echo "==> unit tests"
  "$NODE" test/engine.test.js
  "$NODE" test/ai.test.js
  echo "check OK"
}

cmd_start() {
  echo "==> start on :$PORT (data: $DATA_DIR)"
  mkdir -p "$DATA_DIR"
  # stop previous host instance if pid file exists
  if [[ -f "$ROOT/.poker.pid" ]]; then
    old="$(cat "$ROOT/.poker.pid" || true)"
    if [[ -n "$old" ]] && kill -0 "$old" 2>/dev/null; then
      echo "stopping old pid $old"
      kill "$old" 2>/dev/null || true
      sleep 0.5
    fi
  fi
  PORT="$PORT" POKER_DATA_DIR="$DATA_DIR" \
    "$NODE" server/index.js > "$ROOT/.poker.log" 2>&1 &
  echo $! > "$ROOT/.poker.pid"
  sleep 0.8
  if curl -sf "http://127.0.0.1:$PORT/" >/dev/null; then
    echo "up: http://localhost:$PORT  (pid $(cat "$ROOT/.poker.pid"))"
    echo "log: $ROOT/.poker.log"
  else
    echo "failed to come up; see $ROOT/.poker.log"
    tail -30 "$ROOT/.poker.log" || true
    exit 1
  fi
}

cmd_stop() {
  if [[ -f "$ROOT/.poker.pid" ]]; then
    pid="$(cat "$ROOT/.poker.pid")"
    kill "$pid" 2>/dev/null || true
    rm -f "$ROOT/.poker.pid"
    echo "stopped pid $pid"
  else
    echo "no pid file"
  fi
}

cmd_docker() {
  echo "==> docker build $IMAGE"
  docker build -t "$IMAGE" "$ROOT"
  echo "==> docker run $CONTAINER"
  docker rm -f "$CONTAINER" 2>/dev/null || true
  mkdir -p "$DATA_DIR"
  docker run -d \
    --name "$CONTAINER" \
    -p "$PORT:3000" \
    -v "$DATA_DIR:/data" \
    -e BOT_DELAY_MS="${BOT_DELAY_MS:-0}" \
    "$IMAGE"
  echo "up: http://localhost:$PORT (container $CONTAINER)"
}

cmd_stop_docker() {
  docker rm -f "$CONTAINER" 2>/dev/null && echo "removed $CONTAINER" || echo "no container"
}

cmd_push() {
  # Placeholder — fill in REMOTE_HOST / REMOTE_DIR for your box.
  if [[ -z "$REMOTE_HOST" ]]; then
    echo "TODO: set REMOTE_HOST (and REMOTE_DIR), e.g."
    echo "  REMOTE_HOST=deploy@example.com scripts/deploy.sh push"
    echo "Would rsync: server/ public/ package*.json Dockerfile -> $REMOTE_HOST:$REMOTE_DIR"
    exit 1
  fi
  echo "==> rsync -> $REMOTE_HOST:$REMOTE_DIR"
  rsync -az --delete \
    --exclude node_modules --exclude data --exclude .mimocode \
    --exclude '*.log' --exclude '.poker.pid' \
    "$ROOT/server" "$ROOT/public" \
    "$ROOT/package.json" "$ROOT/package-lock.json" \
    "$ROOT/Dockerfile" "$ROOT/README.md" \
    "$REMOTE_HOST:$REMOTE_DIR/"
  echo "pushed. On the server, run: cd $REMOTE_DIR && docker build -t $IMAGE . && docker compose up -d  (or scripts/deploy.sh docker)"
}

cmd_all() {
  cmd_check
  cmd_docker
}

case "${1:-}" in
  check)        cmd_check ;;
  start)        cmd_start ;;
  stop)         cmd_stop ;;
  docker)       cmd_docker ;;
  stop-docker)  cmd_stop_docker ;;
  push)         cmd_push ;;
  all)          cmd_all ;;
  *)            usage; exit 1 ;;
esac
