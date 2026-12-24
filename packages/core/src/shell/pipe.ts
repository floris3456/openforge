export * as ShellPipe from "./pipe.js"

import path from "path"
import { ShellParse } from "./parse.js"
import { ShellScan } from "./scan.js"
import { ShellSelect } from "./select.js"

// openforge: a shell's exit code is that of a pipe's last command, so `run-tests | tail` ends with 0 whatever the tests
// did. When a command's last pipe hides such a failure, its result says so in one line. What a command prints and its
// exit code stay its own: the shell is asked, as it ends, how each part of its last pipe ended, and that goes into a
// file of its own, only when a part failed. Where it can't be known, nothing is said.

type Shell = "bash" | "zsh"

/** What the last pipe of a command consists of. */
export type Watched = {
  readonly shell: Shell
  /** One per part: its name when a failure of it is worth a word, undefined for the others. */
  readonly parts: ReadonlyArray<string | undefined>
  /** Set when the pipe ends with a `head` of this many lines: one that got them all may have cut the others off. */
  readonly head?: number
}

// A part that writes on after its reader has gone.
const SIGPIPE = 141
// A part ended by SIGKILL: by the system when memory ran out, or by a `kill -9` or a `timeout -k`. Which, nobody knows here.
const SIGKILL = 137
const NAME_LIMIT = 60

/** The last pipe of `command`, when `program` is a shell that knows how its parts ended and one of them is worth a word. */
export function watch(command: string, program: string): Watched | undefined {
  const shell = ShellSelect.name(program)
  if (shell !== "bash" && shell !== "zsh") return undefined
  // A trap of the command's own would take the place of ours, or show it.
  if (!command.includes("|") || /\btrap\b/i.test(command)) return undefined
  const pipe = ShellScan.lastPipe(command, shell)
  if (!pipe || pipe.length < 2) return undefined
  const words = pipe.map((part) => (part ? plain(part) : undefined))
  const fed = pipe.map((part) => part !== undefined && part.resource.includes("<"))
  // A reader that stops early ends the parts before it, which then fail for no reason of their own.
  const last = words.at(-1)
  const head = last && lines(last)
  const cut = words.findLastIndex(
    (part, index) => part !== undefined && stops(part) && !(head && index === pipe.length - 1),
  )
  const parts = words.map((part, index) =>
    part && index > cut && index < pipe.length - 1 ? does(part, fed[index]) : undefined,
  )
  if (parts.every((part) => part === undefined)) return undefined
  return { shell, parts, ...(head ? { head } : {}) }
}

/** `command` with what makes its shell write into `file` how the parts of its last pipe ended, on its first line. */
export function wrap(command: string, shell: Shell, file: string) {
  // The path stands inside two quotes.
  if (!/^[\w./@%+=:,-]+$/.test(file)) return command
  const [status, first] = shell === "zsh" ? ["pipestatus", 1] : ["PIPESTATUS", 0]
  const noted = `__openforge=("$?" "\${${status}[@]}"); [[ "\${__openforge[${first}]}" = 0 && "\${__openforge[*]:1}" = *[1-9]* ]] && printf "%s " "\${__openforge[@]:1}" >|${file}`
  return `trap '{ ${noted}; } 2>/dev/null' EXIT; ${command}`
}

/** What to say of a failure the exit code hides, from what the shell wrote; `printed` is how many lines it printed. */
export function note(watched: Watched, written: string, printed: number) {
  const codes = written.trim().split(/\s+/).map(Number)
  if (codes.length !== watched.parts.length || codes.some((code) => !Number.isInteger(code)) || codes.at(-1) !== 0)
    return undefined
  if (watched.head !== undefined && printed >= watched.head) return undefined
  const failed = watched.parts.findIndex((name, index) => name && codes[index] !== 0 && codes[index] !== SIGPIPE)
  return failed === -1
    ? undefined
    : `Exit code: 0, but \`${watched.parts[failed]}\` in the pipe ended with ${codes[failed]}${codes[failed] === SIGKILL ? " (SIGKILL, as when memory runs out)" : ""}.`
}

/** Its words before the first redirect, undefined when what runs is only known to the shell. */
function plain(part: ShellScan.Command) {
  const words = part.words.slice(0, part.redirectWordCount)
  return words.length === 0 || /[$`*?~]/.test(part.rawWords[0]) ? undefined : words
}

const base = (word: string) => path.posix.basename(word)

/** The lines a plain `head` lets through. */
function lines(words: ReadonlyArray<string>) {
  if (base(words[0]) !== "head") return undefined
  const options = words.slice(1).join(" ")
  if (options === "") return 10
  const count = /^(?:-n ?|--lines[= ]|-)(\d+)$/.exec(options)?.[1]
  return count === undefined ? undefined : Number(count)
}

/** Whether a command may end before it has read all its input. */
function stops(words: ReadonlyArray<string>) {
  const name = base(words[0])
  const rest = words.slice(1)
  if (name === "head" || name === "less" || name === "more") return true
  if (/^[ef]?grep$|^rg$/.test(name)) return rest.some((word) => /^-[A-Za-z]*[qm]|^--(?:quiet|max-count)/.test(word))
  if (name === "sed") return rest.some((word) => /(?:^|[;\d}$/ ])q/i.test(word))
  if (name === "awk" || name === "gawk") return rest.some((word) => /\bexit\b/.test(word))
  return false
}

// Commands that only look at something. Their failure shows in what they print, or means that nothing was found.
const LOOKS = new Set(
  `[ awk base64 basename cat cd cksum cmp column comm curl cut date df diff dig dirname du echo egrep env false fd fgrep file
  find fmt free gawk getent grep head hexdump host hostname id jq journalctl less locate ls lsblk lscpu lsof md5sum more
  mysql netstat nl nproc nslookup od paste pgrep pidof ping pr printenv printf ps psql pstree pwd readlink realpath rev rg sed seq sha1sum
  sha256sum shasum shuf sleep sort sqlite3 ss stat strings tac tail tee test tr tree true type uname uniq uptime wc wget whereis
  which who whoami xxd yes yq zcat zgrep`.split(/\s+/),
)
const GIVEN =
  /^(?:awk|cat|curl|echo|egrep|env|find|git|grep|head|jq|ls|nice|node|printf|ps|python3?|rg|sed|sh|bash|sudo|tail|timeout|wc)$/
// Their subcommands that only look.
const SUBCOMMANDS: Record<string, RegExp> = {
  brew: /^(?:info|list|ls|outdated|search)$/,
  cargo: /^(?:info|metadata|search|tree)$/,
  docker: /^(?:diff|images|info|inspect|logs|port|ps|stats|top|version)$/,
  gh: /^(?:api|search|status)$|^\S+ (?:checks|diff|list|status|view)$/,
  git: /^(?:blame|branch|cat-file|check-ignore|config|count-objects|describe|diff|diff-tree|for-each-ref|grep|log|ls-files|ls-remote|ls-tree|merge-base|merge-tree|name-rev|reflog|remote|rev-list|rev-parse|shortlog|show|show-ref|stash|status|symbolic-ref|tag|var|worktree)$/,
  kubectl: /^(?:describe|explain|get|logs|top|version)$/,
  launchctl: /^(?:list|print)$/,
  npm: /^(?:info|list|ls|outdated|search|view)$/,
  pnpm: /^(?:info|list|ls|outdated|view|why)$/,
  systemctl: /^(?:cat|is-active|is-enabled|is-failed|list-.*|show|status)$/,
  tmux: /^(?:capture-pane|list-.*|ls)$/,
  yarn: /^(?:info|list|why)$/,
}
SUBCOMMANDS.podman = SUBCOMMANDS.docker
// Their options before the subcommand that take the next word.
const TAKES: Record<string, RegExp> = {
  bun: /^(?:--cwd|--filter|-F)$/,
  cargo: /^(?:--manifest-path|--config|-C)$/,
  git: /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/,
  docker: /^(?:-H|-c|--host|--context)$/,
  kubectl: /^(?:-n|--namespace|--context|--kubeconfig)$/,
  make: /^(?:-[CfIo]|--directory|--file)$/,
  npm: /^(?:--prefix|-w|--workspace)$/,
  pnpm: /^(?:-C|-F|--dir|--filter)$/,
  yarn: /^--cwd$/,
}
// Programs that run a script: with one given in the command itself, an error shows by itself.
const INTERPRETERS = /^(?:python[\d.]*|node|bun|deno|ruby|perl|php|lua)$/
const SHELLS = /^(?:sh|bash|zsh|dash|ksh)$/

/** A command's name when it does something whose failure matters, undefined when it only looks or can't be told. */
function does(input: ReadonlyArray<string>, fed = false): string | undefined {
  const words = unwrap(input)
  if (words.length === 0) return undefined
  const name = base(words[0])
  if (LOOKS.has(name)) {
    const changes =
      (name === "sed" && words.some((word) => /^-[A-Za-z]*i|^--in-place/.test(word))) ||
      (name === "find" && words.some((word) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(word)))
    return changes ? name : undefined
  }
  if (SHELLS.test(name)) {
    const script = words.findIndex((word) => /^-[a-z]*c$/.test(word))
    if (script > 0) return ends(words[script + 1]) ? name : undefined
    const file = words.slice(1).find((word) => !word.startsWith("-"))
    return file === undefined ? undefined : shown([name, base(file)])
  }
  if (name === "ssh") {
    const command = after(words, /^-[BbcDEeFIiJLlmOopQRSWw]$/).slice(1)
    return command.length > 0 && ends(command.join(" ")) ? name : undefined
  }
  if (name === "docker" || name === "podman" || name === "kubectl") {
    const at = words.indexOf("exec")
    if (at > 0) {
      const command = after(words.slice(at), /^(?:-[ceunw]|--env|--user|--workdir|--container|--namespace)$/).slice(1)
      return does(command[0] === "--" ? command.slice(1) : command) ? `${name} exec` : undefined
    }
  }
  if (name === "xargs") return does(after(words, /^-[adEILnPs]$/)) ? name : undefined
  const rest = after(words, TAKES[name] ?? /^$/)
  if (words.some((word) => word === "--help" || word === "--version")) return undefined
  if (SUBCOMMANDS[name]?.test(rest[0] ?? "") || SUBCOMMANDS[name]?.test(rest.slice(0, 2).join(" "))) return undefined
  if (!INTERPRETERS.test(name) && !ShellParse.known(name)) {
    // A program nobody knows here may only pass on what it is given: a command, whose kind then decides, or a script.
    if (fed || words.slice(1).some((word) => /\s/.test(word))) return undefined
    const given = words.findIndex((word, index) => index > 0 && GIVEN.test(base(word)))
    if (given > 0) return does(words.slice(given)) ? name : undefined
  }
  if (!INTERPRETERS.test(name)) return shown([name, ...rest])
  const module = words[1] === "-m" ? words[2] : undefined
  if (module !== undefined) return shown([name, "-m", module])
  // Its script given in the command, or on its input: nothing here says what that does.
  const options = words.slice(1, words.length - rest.length)
  if (options.includes("--test")) return `${name} --test`
  if (rest.length === 0 || options.some((word) => /^(?:-|-[A-Za-z]*[ceEp]|--eval|--print)$/.test(word)))
    return undefined
  return shown([name, ...rest])
}

/** What a script's exit code speaks for: its last command, when that does something. */
function ends(script: string | undefined) {
  const last = script === undefined ? undefined : ShellScan.lastPipe(script, "posix")?.at(-1)
  const words = last && plain(last)
  return words !== undefined && does(words) !== undefined
}

/** The words after the first and its options, `takes` naming those with a value of their own. */
function after(words: ReadonlyArray<string>, takes: RegExp): ReadonlyArray<string> {
  const first = words.findIndex((word, index) => index > 0 && !word.startsWith("-") && !takes.test(words[index - 1]))
  return first === -1 ? [] : words.slice(first)
}

/** Without the programs that only run another: `timeout 60 npm test` is `npm test`. */
function unwrap(words: ReadonlyArray<string>): ReadonlyArray<string> {
  const name = words[0] === undefined ? "" : base(words[0])
  const takes = WRAPPERS[name]
  if (!takes) return words
  if (name === "command" && /^-[pvV]*[vV]/.test(words[1] ?? "")) return []
  const inner = after(words, takes)
  if (name === "env" || name === "sudo") {
    const command = inner.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word))
    return command === -1 ? [] : unwrap(inner.slice(command))
  }
  return unwrap(name === "timeout" || name === "gtimeout" ? inner.slice(1) : inner)
}

const WRAPPERS: Record<string, RegExp> = {
  builtin: /^$/,
  caffeinate: /^-[tw]$/,
  command: /^$/,
  env: /^(?:-[uCS]|--unset|--chdir)$/,
  exec: /^-a$/,
  gtimeout: /^(?:-[ks]|--kill-after|--signal)$/,
  ionice: /^(?:-[cn]|--class|--classdata)$/,
  nice: /^(?:-n|--adjustment)$/,
  nohup: /^$/,
  setsid: /^$/,
  stdbuf: /^-[ioe]$/,
  sudo: /^(?:-[CghpRTuU]|--user|--group)$/,
  time: /^(?:-[fo]|--format|--output)$/,
  timeout: /^(?:-[ks]|--kill-after|--signal)$/,
}

/** `npm run test`, `git merge`, `bash check.sh`: enough of a command to know it by. */
function shown(words: ReadonlyArray<string>) {
  const known = ShellParse.prefix(words.slice(0, 3)).length
  const script = SHELLS.test(words[0]) || INTERPRETERS.test(words[0]) ? (words[1] === "-m" ? 3 : 2) : 1
  const name = words
    .slice(0, Math.max(known, script))
    .filter((word, index) => index === 0 || word === "-m" || !word.startsWith("-"))
    .map((word) => (word.includes("/") ? base(word) : word))
    .join(" ")
    .replace(/[`\s]+/g, " ")
  return name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT)}…` : name
}
