#!/bin/bash
# Makes an isolated home with a copy of a chat in it: a project whose model is the fake model, a service of its own
# (an openforge release binary) on <port>, and the chat imported from <chat.json> (made by prep.ts). Prints the
# session's id and the service's password into <root>/homes/<name>/session and .../password.
# Usage: home.sh <root> <name> <openforge binary> <port> <model port> <chat.json>
set -eu
ROOT=$1 NAME=$2 BIN=$3 PORT=$4 MODEL=$5 CHAT=$6
H=$ROOT/homes/$NAME
[ -e "$H" ] && { echo "$H exists" >&2; exit 2; }
mkdir -p "$H/project"
ISO="$ROOT/iso $H"
cat > "$H/project/opencode.json" <<EOF
{
  "provider": {
    "fake": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Fake",
      "options": { "baseURL": "http://127.0.0.1:$MODEL/v1", "apiKey": "fake" },
      "models": { "slow": { "name": "Slow", "limit": { "context": 2000000, "output": 32000 } } }
    }
  },
  "model": "fake/slow",
  "snapshots": false,
  "sandbox": { "mode": "off" },
  "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }]
}
EOF
(cd "$H/project" && git init -q && git commit -q --allow-empty -m init)
$ISO "$BIN" service set port "$PORT" > /dev/null
$ISO "$BIN" service set hostname 127.0.0.1 > /dev/null
$ISO "$BIN" service start > "$H/service.log" 2>&1
(cd "$H/project" && $ISO "$BIN" session import "$CHAT" --directory "$H/project") | tee "$H/import.log"
sed -n 's/^Imported session: //p' "$H/import.log" > "$H/session"
$ISO "$BIN" service get password > "$H/password"
echo "home $H: session $(cat "$H/session"), service http://127.0.0.1:$PORT"
