#!/bin/sh
# Pre-push secret scan: reads git's pre-push lines on stdin and scans only the pushed commits
# that no remote-tracking ref has yet, so a release push scans a few commits, not the history.
# `git log -p` shows a merge commit no diff, so --diff-merges=remerge (git 2.36 or newer) adds what each merge
# changes itself, such as a conflict resolved by hand. Not -m: it would also flag what the other side brought in.
# It also stops a push whose commits add a file over 5 MB.
set -eu

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "secret scan: gitleaks not found, push stopped. Install gitleaks v8.28.0 or newer (see .gitleaks.toml)." >&2
  exit 1
fi
if ! git --version | awk '{ split($3, v, "."); exit !(v[1] > 2 || (v[1] == 2 && v[2] >= 36)) }'; then
  echo "secret scan: $(git --version) is older than 2.36, which the scan needs to read merge commits, push stopped." >&2
  exit 1
fi

tips=""
while read -r _ local_sha _ _; do
  case "$local_sha" in
    *[!0]*) tips="${tips:+$tips }$(git rev-parse "$local_sha^{commit}")" ;;
  esac
done
[ -n "$tips" ] || exit 0

# shellcheck disable=SC2086
count=$(git rev-list --count $tips --not --remotes)
if [ "$count" = 0 ]; then
  echo "secret scan: no new commits"
  exit 0
fi

root=$(git rev-parse --show-toplevel)
echo "secret scan: $count new commit(s)"
# A big file stays in the public history for good, also when a later commit deletes it, and GitHub refuses one over
# 100 MB: on 24 Dec 2026 a branch held a built program of 256 MB. One that belongs here is named in this list.
# shellcheck disable=SC2086
objects=$(git rev-list --objects $tips --not --remotes)
sizes=$(printf '%s\n' "$objects" | git cat-file --batch-check='%(objecttype) %(objectsize) %(objectname) %(rest)')
big=$(printf '%s\n' "$sizes" | while read -r type size blob file; do
  [ "$type" = blob ] && [ "$size" -gt 5000000 ] || continue
  case "$file" in
    packages/core/src/models-dev/snapshot.txt) continue ;;
  esac
  # shellcheck disable=SC2086
  commit=$(git log -m --format=%H --find-object="$blob" $tips --not --remotes | tail -n 1)
  echo "  $file, $(awk "BEGIN { printf \"%.1f\", $size / 1000000 }") MB, in commit $commit"
done)
if [ -n "$big" ]; then
  echo "secret scan: files over 5 MB, push stopped. Take them out of the commits that add them, not by a later one:" >&2
  printf '%s\n' "$big" >&2
  exit 1
fi
# Gitleaks says "no leaks found" and exits 0 when it has read nothing: when its own `git log` fails, and also when a merge
# driver of the repository, which git runs to show what a merge changed itself, prints a word on the error output. So its
# `git log` keeps those words in a file here, with its exit code, and the commits it read are counted: at least those that
# leave changed lines of text in a file, as it counts none that only renames, deletes a file, or adds a binary one.
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git=$(command -v git)
cat > "$scratch/git" << EOF
#!/bin/sh
[ "\$1 \$3" = "-C log" ] || exec "$git" "\$@"
"$git" "\$@" 2> "$scratch/words"
code=\$?
echo \$code > "$scratch/ended"
exit \$code
EOF
chmod +x "$scratch/git"
# shellcheck disable=SC2086
expected=$({ git log -p -U0 --no-color --diff-merges=remerge --format='commit %H' $tips --not --remotes 2> "$scratch/words" || echo failed; } | awk '
  /^commit / { commits += text; text = 0 }
  /^diff --git / { gone = 0 }
  /^deleted file mode / { gone = 1 }
  /^@@ / && !gone { text = 1 }
  /^failed$/ { failed = 1 }
  END { print failed ? "failed" : commits + text }')
if [ "$expected" = failed ]; then
  echo "secret scan: git log failed, push stopped: $(tail -n 1 "$scratch/words")" >&2
  exit 1
fi
status=0
output=$(PATH="$scratch:$PATH" gitleaks git "$root" --log-opts="--diff-merges=remerge $tips --not --remotes" --config "$root/.gitleaks.toml" \
  --redact --no-banner --no-color --verbose 2>&1) || status=$?
printf '%s\n' "$output"
if [ "$status" -ne 0 ]; then
  echo "secret scan: push stopped. Remove the secret from the commits, or mark a test value with a 'gitleaks:allow' comment." >&2
  exit 1
fi
if [ "$(cat "$scratch/ended" 2> /dev/null || echo 0)" != 0 ] || printf '%s\n' "$output" | grep -q ' ERR '; then
  echo "secret scan: gitleaks failed, push stopped." >&2
  exit 1
fi
read=$(printf '%s\n' "$output" | sed -n 's/.*[^0-9]\([0-9][0-9]*\) commits scanned.*/\1/p; s/^\([0-9][0-9]*\) commits scanned.*/\1/p' | head -n 1)
if [ "${read:-0}" -lt "$expected" ]; then
  echo "secret scan: gitleaks read ${read:-0} of $expected commits that change text, push stopped." >&2
  exit 1
fi
