export * as ShellTools from "./tools.js"

import fs from "node:fs"
import path from "node:path"

// A shell started as `sh -c <script>` holds the script in its own command line, so on Linux `pgrep -f <pattern>` in that
// script finds the shell itself: a wait on it never ends, and `pkill -f` kills the shell that runs it. BSD's and macOS's
// pgrep leave out their ancestors by themselves; Linux's (procps) does so with `--ignore-ancestors`. On Linux a command
// therefore gets a folder first on its PATH whose pgrep, pkill and pidwait add that option when they match whole command
// lines, and otherwise are the system's own. No script is read or changed, so one that only names them runs as it is.

const NAMES = ["pgrep", "pkill", "pidwait"]

// The real tool is the first one on PATH after this folder's last place there, so the folders of two releases on one
// PATH never find each other in turn. `-v` lists what doesn't match, where BSD keeps the ancestors too. A procps
// without the option, or BusyBox, runs as it is.
const SCRIPT = `#!/bin/sh
# Written by openforge: with -f, the shells that run this command are not matched.
own=\${0%/*} name=\${0##*/} real= full= inverse=
set -f
IFS=:
for dir in $PATH; do
  if [ "$dir" = "$own" ]; then real=
  elif [ -z "$real" ] && [ -f "$dir/$name" ] && [ -x "$dir/$name" ]; then real=$dir/$name
  fi
done
if [ -z "$real" ]; then
  echo "$name: not found" >&2
  exit 127
fi
for arg; do
  case $arg in
    --) break ;;
    --f*) full=1 ;;
    --in*) inverse=1 ;;
    --*) ;;
    -*f*) full=1 ;;
  esac
  case $arg in
    --* | -*[!acefilnoqvwxAL-]*) ;;
    -*v*) inverse=1 ;;
  esac
done
if [ -n "$full" ] && [ -z "$inverse" ]; then
  case $("$real" --help 2>&1) in
    *--ignore-ancestors*) exec "$real" --ignore-ancestors "$@" ;;
  esac
fi
exec "$real" "$@"
`

/**
 * Gives a command's environment the process tools in `directory`, first on its PATH. It stays as it is on a system whose
 * own need nothing, without a PATH, or when they can't be written. They are written when a command first needs them, and
 * again if they go.
 */
export const make = (directory: string, platform: NodeJS.Platform = process.platform) => {
  const current = new Set<string>()
  // Only a tool the command would find: a script that asks whether there is one gets the same answer.
  const write = (name: string, search: string) => {
    const file = path.join(directory, name)
    if (current.has(name) && fs.existsSync(file)) return
    if (!search.split(":").some((dir) => dir !== directory && dir !== "" && fs.existsSync(path.join(dir, name)))) return
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const written = `${file}.${process.pid}`
    fs.writeFileSync(written, SCRIPT, { mode: 0o755 })
    fs.renameSync(written, file)
    current.add(name)
  }
  return <Value extends string | undefined>(env: Record<string, Value>): Record<string, Value | string> => {
    if (platform !== "linux" || !env.PATH || directory.includes(":")) return env
    try {
      for (const name of NAMES) write(name, env.PATH)
    } catch {
      return env
    }
    return { ...env, PATH: `${directory}:${env.PATH}` }
  }
}
