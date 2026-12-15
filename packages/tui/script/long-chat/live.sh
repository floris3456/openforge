#!/bin/bash
# The live walk through a long chat in a TUI under pilotty (session "live"), as a person does it: load the whole
# transcript and go back to the bottom, a turn with typing while it streams, scrolling up through the older messages
# with the wheel, the whole transcript again, and the bottom again; then a long run of quick steps and another
# turn. After each step it prints what the screen shows and the TUI's memory after a full collection (lag.ts).
# Usage: live.sh <root> <out dir of tui.sh>; PILOTTY_SOCKET_DIR set to the session's daemon.
set -u
ROOT=$1 OUT=$2
P=$ROOT/tools/pilotty
L=$OUT/lag.jsonl
memory() {
  touch "$L.gc"
  sleep 3
  echo "  memory after a collection: $(grep '"gc"' "$L" | tail -1)"
}
screen_has() { "$P" snapshot -s live --format text | grep -c -- "$1"; }
first="You coordinate the goal"

echo "1. opened at the bottom"
memory
echo "2. Ctrl+G: the first message"
"$P" key -s live Ctrl+G > /dev/null
"$P" wait-for -s live "$first" -t 60000 > /dev/null && echo "  shows the first message"
memory
echo "3. End: back to the bottom"
"$P" key -s live End > /dev/null
sleep 6
echo "  prompt shown: $(screen_has 'Build · Slow Fake')"
memory
echo "4. a turn, typing while it streams"
"$P" type -s live "[steps 4] go" > /dev/null
"$P" key -s live Enter > /dev/null
sleep 3
"$P" type -s live "typed while streaming" > /dev/null
sleep 0.2
echo "  typed text on screen: $(screen_has 'typed while streaming')"
sleep 10
echo "  the turn's last step on screen: $(screen_has 'step 3')"
for _ in $(seq 21); do "$P" key -s live BackSpace > /dev/null; done
sleep 0.3
echo "  typed text cleared: $(screen_has 'typed while streaming')"
memory
echo "5. the wheel up through older messages"
before=$("$P" snapshot -s live --format text | md5)
for _ in $(seq 40); do
  "$P" scroll -s live up 20 > /dev/null
  sleep 0.15
done
sleep 2
echo "  screen changed: $([ "$("$P" snapshot -s live --format text | md5)" != "$before" ] && echo yes || echo no)"
"$P" snapshot -s live --format text | sed -n 3,6p
memory
echo "6. Ctrl+G again: the first message, through the older pages"
"$P" key -s live Ctrl+G > /dev/null
"$P" wait-for -s live "$first" -t 60000 > /dev/null && echo "  shows the first message"
memory
echo "7. End again"
"$P" key -s live End > /dev/null
sleep 6
echo "  prompt shown: $(screen_has 'Build · Slow Fake')"
memory
echo "8. 300 quick steps, then a turn"
"$P" type -s live "[fast] [steps 300] go" > /dev/null
"$P" key -s live Enter > /dev/null
sleep 5
for _ in $(seq 120); do
  sleep 2
  [ "$(screen_has 'step 299')" -gt 0 ] && break
done
sleep 5
echo "  the long turn's last step on screen: $(screen_has 'step 299')"
memory
"$P" type -s live "[steps 3] go" > /dev/null
"$P" key -s live Enter > /dev/null
sleep 12
echo "  the turn's last step on screen: $(screen_has 'step 2')"
memory
echo "holds of the main thread of 100 ms or more, in ms: $(grep -o '"held":[0-9]*' "$L" | cut -d: -f2 | awk '$1 >= 100' | tr '\n' ' ')"
