#!/bin/bash
# Runs drive.ts over several homes in alternating rounds, so a drift of the machine hits every size alike.
# Usage: series.sh <root> <out dir> <rounds> <name:port>... (extra drive.ts options in DRIVE_ARGS)
set -u
ROOT=$1 OUT=$2 ROUNDS=$3
shift 3
for round in $(seq 1 "$ROUNDS"); do
  for spec in "$@"; do
    name=${spec%%:*} port=${spec##*:}
    "$ROOT/tools/bun-darwin-aarch64/bun" "$ROOT/lc/drive.ts" "$ROOT" "$name" "$port" "$OUT/$name-$round" ${DRIVE_ARGS:-} \
      > "$OUT/$name-$round.log" 2>&1
    echo "$name round $round: $(tail -c 400 "$OUT/$name-$round.log")"
    sleep 3
  done
done
