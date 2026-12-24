export * as ShellTools from "./tools.js"

import fs from "node:fs"
import path from "node:path"

// A shell started as `sh -c <script>` holds the script in its own command line, so on Linux `pgrep -f <pattern>` in that
// script finds the shell itself: a wait on it never ends, and `pkill -f` kills the shell that runs it. BSD's and macOS's
// pgrep leave out their ancestors by themselves; Linux's (procps) does so with `--ignore-ancestors`. On Linux a command
// therefore gets a folder first on its PATH whose pgrep, pkill and pidwait add that option when they match whole command
// lines, and otherwise are the system's own. No script is read or changed, so one that only names them runs as it is.
//
// Its pkill also refuses, before it signals anything, what would end more than its caller's own (24 Dec 2026: a
// `pkill -P 0` ended a container with two services and every window in it). Parent 0 is a container's first process and
// all that came in from outside, a number in a variable is only known here, and so is what a pattern matches: the same
// options are given to pgrep first, which can't signal, and the first process, what came in from outside, the command's own
// runner and an installed openforge's service or runner may not be among what it lists. A test's openforge may.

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
    *--ignore-ancestors*) set -- --ignore-ancestors "$@" ;;
  esac
fi
[ "$name" = pkill ] || exec "$real" "$@"
unset IFS

refuse() {
  echo "pkill: refused by openforge, nothing was signalled: $1. Stop your own by its number: kill <pid>" >&2
  exit 3
}

# A parent's number: 0 is the first process and all that came in from outside, 1 has every process whose own is gone.
parent() {
  case ,$1, in
    *,,* | *,0,* | *,1,*) refuse "'$1' as a parent is not a process of yours" ;;
  esac
}

# Whether process $1 is the runner of this command, or a service or runner of an openforge installed in a home of its own.
# One whose HOME is another or in a temporary folder is a test's, and so is one that this command started.
openforge() {
  up=$1
  while [ "\${up:-0}" -gt 1 ]; do
    [ "$up" != "$below" ] || return 1
    read -r stat 2>/dev/null <"/proc/$up/stat" || break
    stat=\${stat##*) } stat=\${stat#* } up=\${stat%% *}
  done
  [ "$1" != "$runner" ] || return 0
  exe=$(readlink "/proc/$1/exe")
  home=\${exe%/.local/share/openforge/releases/*}
  case $home in "$exe" | /tmp/* | /var/tmp/* | "\${TMPDIR:-/tmp}"/*) return 1 ;; esac
  tr '\\0' '\\n' <"/proc/$1/cmdline" | sed -n 2p | grep -qxE 'serve|runner' &&
    tr '\\0' '\\n' <"/proc/$1/environ" | grep -qxF "HOME=$home"
}

# Asks pgrep, which can't signal, for what these options match: all but those that say which signal goes and how that is told.
spare() {
  left=$# before= drop= signal=
  while [ "$left" -gt 0 ]; do
    arg=$1 left=$((left - 1))
    shift
    case $before in -*P | --pa*) parent "$arg" ;; esac
    before=
    if [ -n "$drop" ]; then
      [ "$drop" = queue ] || signal=$arg
      drop=
      continue
    fi
    # The first option that is a signal's number or name is that.
    [ -n "$signal" ] || case $arg in
      -[0-9]*) signal=\${arg#-} && continue ;;
      -[A-Za-z][A-Za-z]*) case $(printf %s "\${arg#-}" | tr a-z A-Z | sed s/^SIG//) in
        HUP | INT | QUIT | ILL | TRAP | ABRT | IOT | BUS | FPE | KILL | USR[12] | SEGV | PIPE | ALRM | TERM | STKFLT | CHLD | CLD | CONT | STOP | TSTP | TTIN | TTOU | URG | XCPU | XFSZ | VTALRM | PROF | WINCH | IO | POLL | PWR | SYS | RTM[IA]*)
          signal=\${arg#-} && continue ;;
      esac ;;
    esac
    case $arg in
      --)
        set -- "$@" --
        while [ "$left" -gt 0 ]; do set -- "$@" "$1" && shift && left=$((left - 1)); done
        break ;;
      --h* | --v* | -h | -V) return ;;
      --si*=*) signal=\${arg#*=} && continue ;;
      --si*) drop=signal && continue ;;
      -q | --q*) case $arg in *=*) ;; *) drop=queue ;; esac && continue ;;
      --ec* | --cou* | --re*) continue ;;
      --pa*=*) parent "\${arg#*=}" ;;
      -[!-]*) case \${arg%[FGOPUgrstu]} in
        *[!acefinoxAHL-]*) case $arg in -*P[0-9,]*) parent "\${arg#*P}" ;; esac ;;
        *) arg=$(printf %s "$arg" | tr -d ceH) && [ "$arg" != - ] || continue ;;
      esac ;;
    esac
    before=$arg
    set -- "$@" "$arg"
  done
  # Signal 0 only asks whether there is one.
  [ "$signal" != 0 ] && [ -x "\${real%/*}/pgrep" ] || return
  found=$("\${real%/*}/pgrep" "$@")
  case $? in
    0) ;;
    1) return ;;
    *) exit 2 ;;
  esac
  found=" $(echo $found) " runner= top=$$ below=$PPID up=$PPID
  while [ "\${up:-0}" -gt 1 ]; do
    read -r line 2>/dev/null <"/proc/$up/stat" || break
    if [ "$(tr '\\0' '\\n' <"/proc/$up/cmdline" 2>/dev/null | sed -n 2p)" = runner ]; then runner=$up below=$top && break; fi
    top=$up line=\${line##*) } line=\${line#* } up=\${line%% *}
  done
  for pid in $("\${real%/*}/pgrep" -P 0); do
    case $found in *" $pid "*) refuse "it also matches $pid, the first process or one opened from outside" ;; esac
  done
  for pid in $runner $("\${real%/*}/pgrep" -x openforge); do
    case $found in *" $pid "*) ! openforge "$pid" || refuse "it also matches $pid, an installed openforge's service or runner" ;; esac
  done
}

spare "$@"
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
