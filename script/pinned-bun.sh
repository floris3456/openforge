# OpenForge: sourced by a hook at the checkout's root. When the bun on PATH isn't the version package.json pins
# (packageManager), a `bin/bun` of that version in a folder above the checkout, as a workspace keeps its pinned tools,
# goes first on PATH, so a push works from any shell. Without one, PATH stays and the hook's version check says why.
pinned=$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' package.json)
if [ -n "$pinned" ] && [ "$(bun --version 2>/dev/null)" != "$pinned" ]; then
  dir=$(dirname "$PWD")
  while [ "$dir" != "/" ]; do
    if [ -x "$dir/bin/bun" ] && [ "$("$dir/bin/bun" --version 2>/dev/null)" = "$pinned" ]; then
      PATH="$dir/bin:$PATH"
      export PATH
      break
    fi
    dir=$(dirname "$dir")
  done
fi
