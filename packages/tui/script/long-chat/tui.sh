#!/bin/bash
# Runs the TUI from a source tree (<root>/src, or $TUI_SRC) on a home made by home.sh, opened on its chat, under the stall log
# (lag.ts) and, with PROF=1, Bun's CPU profiler (written to <out> when the TUI exits). Meant to be started inside a
# terminal: pilotty's, or the PTY of drive.ts.
# Usage: tui.sh <root> <name> <port> <out dir>
set -eu
ROOT=$1 NAME=$2 PORT=$3 OUT=$4
H=$ROOT/homes/$NAME
mkdir -p "$OUT"
PROFILE=()
[ "${PROF:-0}" = 1 ] && PROFILE=(--cpu-prof --cpu-prof-dir="$OUT" --cpu-prof-name=tui.cpuprofile --cpu-prof-interval="${PROF_INTERVAL:-500}")
if [ -n "${TUI_BIN:-}" ]; then
  # A built openforge instead of the source tree: Bun's own options reach it through BUN_OPTIONS.
  cd "$H/project"
  exec "$ROOT/iso" "$H" env COLORTERM=truecolor TERM=xterm-256color OPENCODE_PASSWORD="$(cat "$H/password")" \
    LAG_LOG="$OUT/lag.jsonl" BUN_OPTIONS="--preload $ROOT/lc/lag.ts ${PROFILE[*]+${PROFILE[*]}}" \
    "$TUI_BIN" "$H/project" --server "http://127.0.0.1:$PORT" --session "$(cat "$H/session")"
fi
cd "${TUI_SRC:-$ROOT/src}/packages/cli"
exec "$ROOT/iso" "$H" env COLORTERM=truecolor TERM=xterm-256color OPENCODE_PASSWORD="$(cat "$H/password")" \
  LAG_LOG="$OUT/lag.jsonl" \
  "$ROOT/tools/bun-darwin-aarch64/bun" --preload "$ROOT/lc/lag.ts" ${PROFILE[@]+"${PROFILE[@]}"} src/index.ts "$H/project" \
  --server "http://127.0.0.1:$PORT" --session "$(cat "$H/session")"
