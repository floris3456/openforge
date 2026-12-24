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
// options are given to pgrep first, which can't signal, and the first process, what came in from outside and openforge's
// own processes may not be among what it lists.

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

# The numbers given for a parent, group or session: checks <which> <list>.
checks() {
  case ,$2, in *,,*) refuse "the $1's number is empty" ;; esac
  IFS=,
  for number in $2; do
    while :; do case $number in 0?*) number=\${number#0} ;; *) break ;; esac; done
    case $1:$number in
      parent:0) refuse "parent 0 is the first process and all that was opened from outside" ;;
      *:0) refuse "$1 0 is no $1 of its own" ;;
      parent:1) refuse "parent 1 is that of every process whose own is gone, whoever's it was" ;;
      *:1) refuse "$1 1 is the first process's" ;;
    esac
  done
  unset IFS
}

# Goes through the options as pkill reads them, checks the numbers and gives pgrep the ones it knows too: what is left
# out only says which signal is sent and how it is told.
spare() {
  left=$# want= signal=
  while [ "$left" -gt 0 ]; do
    arg=$1 left=$((left - 1))
    shift
    case $want in
      parent | group | session) checks "$want" "$arg" ;;
      signal) signal=$arg want= && continue ;;
      queue) want= && continue ;;
    esac
    if [ -n "$want" ]; then
      set -- "$@" "$arg"
      want=
      continue
    fi
    # pkill takes the first option that is a signal's number or name for it.
    if [ -z "$signal" ]; then
      case $arg in
        -[0-9]*) signal=\${arg#-} && continue ;;
        -[A-Za-z][A-Za-z][A-Za-z]*)
          upper=$(printf %s "\${arg#-}" | tr a-z A-Z)
          case \${upper#SIG} in
            HUP | INT | QUIT | ILL | TRAP | ABRT | IOT | BUS | FPE | KILL | USR1 | SEGV | USR2 | PIPE | ALRM | TERM | STKFLT | CHLD | CLD | CONT | STOP | TSTP | TTIN | TTOU | URG | XCPU | XFSZ | VTALRM | PROF | WINCH | IO | POLL | PWR | SYS | RTM*)
              signal=$upper && continue ;;
          esac ;;
      esac
    fi
    case $arg in
      --)
        set -- "$@" --
        while [ "$left" -gt 0 ]; do set -- "$@" "$1" && shift && left=$((left - 1)); done ;;
      --h* | --v*) return ;;
      --*)
        kind=
        case $arg in
          --pa*) kind=parent ;;
          --pg*) kind=group ;;
          --se*) kind=session ;;
          --si*) kind=signal ;;
          --q*) kind=queue ;;
          --ec* | --re* | --cou*) continue ;;
          --g* | --t* | --eu* | --u* | --pi* | --ru* | --cg* | --ns* | --older*) kind=other ;;
        esac
        case $kind:$arg in
          parent:*=* | group:*=* | session:*=*) checks "$kind" "\${arg#*=}" ;;
          signal:*=*) signal=\${arg#*=} && continue ;;
          queue:*=*) continue ;;
          :* | *:*=*) ;;
          *) want=$kind ;;
        esac
        [ "$want" = signal ] || [ "$want" = queue ] || set -- "$@" "$arg" ;;
      -?*)
        rest=\${arg#-} kept=-
        while [ -n "$rest" ]; do
          letter=\${rest%"\${rest#?}"} rest=\${rest#?}
          case $letter in
            h | V) return ;;
            c | e | H) continue ;;
            P) want=parent ;;
            g) want=group ;;
            s) want=session ;;
            q) want=queue ;;
            F | G | O | r | t | u | U) want=other ;;
          esac
          [ "$letter" = q ] || kept=$kept$letter
          [ -n "$want" ] && [ -n "$rest" ] || continue
          case $want in
            parent | group | session) checks "$want" "$rest" ;;
          esac
          [ "$letter" = q ] || kept=$kept$rest
          rest= want=
        done
        [ "$kept" = - ] || set -- "$@" "$kept" ;;
      *) set -- "$@" "$arg" ;;
    esac
  done
  # Signal 0 only asks whether there is one.
  [ "$signal" != 0 ] || return
  list=\${real%/*}/pgrep
  [ -x "$list" ] || return
  found=$("$list" "$@")
  case $? in
    0) ;;
    1) return ;;
    *) exit 2 ;;
  esac
  outside=$("$list" -P 0) itself=$("$list" -f '^([^ ]*/)?openforge (serve|runner)( |$)')
  for pid in $found; do
    [ "$pid" != 1 ] || refuse "it also matches the first process"
    for other in $itself; do [ "$pid" != "$other" ] || refuse "it also matches $pid, which is openforge itself"; done
    for other in $outside; do [ "$pid" != "$other" ] || refuse "it also matches $pid, which was opened from outside"; done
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
