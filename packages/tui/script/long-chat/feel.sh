#!/bin/bash
# Runs feel.ts for several openforge binaries on several chats in alternating rounds, each run in a fresh home with its
# own copy and its own service, one at a time. The fake model must run on 47611 with its log in <root>/model.log.
# Usage: feel.sh <root> <out dir> <first round> <last round> <binary>:<chat>[:<feel.ts option>]...
#   <binary> is <root>/of-<binary>, an executable; <chat> is <root>/data/<chat>.json. <root> also holds what tui.sh uses:
#   iso, lc (this folder) and tools/bun-darwin-aarch64/bun, which on Linux is a link to its own Bun.
set -u
ROOT=$1 OUT=$2 FROM=$3 TO=$4
shift 4
port=47710
for round in $(seq "$FROM" "$TO"); do
  for spec in "$@"; do
    IFS=: read -r bin chat option <<< "$spec"
    name=$bin-$chat${option:-}-$round
    port=$((port + 1))
    mkdir -p "$OUT"
    "$ROOT/lc/home.sh" "$ROOT" "$name" "$ROOT/of-$bin" "$port" 47611 "$ROOT/data/$chat.json" > "$OUT/$name.home.log" 2>&1
    TUI_BIN="$ROOT/of-$bin" "$ROOT/tools/bun-darwin-aarch64/bun" "$ROOT/lc/feel.ts" "$ROOT" "$name" "$port" "$OUT/$name" \
      "$ROOT/model.log" ${option:-} > "$OUT/$name.log" 2>&1
    echo "$name: exit $? $(date +%T) load $(cut -d' ' -f1-3 /proc/loadavg)"
    "$ROOT/iso" "$ROOT/homes/$name" "$ROOT/of-$bin" service stop > /dev/null 2>&1
    rm -rf "$ROOT/homes/$name"
  done
done
