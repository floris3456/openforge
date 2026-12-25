export * as Terminals from "./terminals"

import { execFile } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

// At which computer a key was just pressed, told by its terminals: a tty's read time (`st_atime`, what `w` calls idle)
// says when a program last read from it. Linux moves it only when a key falls into another 8 s of its clock, so that
// nobody reads off how someone types; macOS at each key. No permission is needed for it on either.

/** Linux's step of a tty's read time: its clock's whole multiples of 8 s. */
const STEP_MS = 8_000
/** From the key read here until this computer is asked, at most: to the TUI, and the question back. */
const TRAVEL_MS = 2_000
/** From the key read here until this machine looks at its own terminals, at most. */
const LOOK_MS = 500

export interface Process {
  readonly pid: number
  readonly parent: number
  /** Its terminal's device, such as /dev/pts/3. */
  readonly tty?: string
  /** The name of what it runs. */
  readonly program: string
}

/**
 * The terminals here in which one of `programs` runs: what leads to the other machine. Not one that came in over ssh
 * itself, since the person sits at the other end of that. `also` are the pids of others that lead there.
 */
export function running(processes: readonly Process[], programs: readonly string[], also: readonly number[] = []) {
  const known = new Map(processes.map((process) => [process.pid, process]))
  return [
    ...new Set(
      processes.flatMap((process) =>
        process.tty !== undefined &&
        (programs.includes(process.program) || also.includes(process.pid)) &&
        !overSsh(process, known)
          ? [process.tty]
          : [],
      ),
    ),
  ]
}

/** Whether a process came in over ssh: an ssh server is among those that started it. */
function overSsh(process: Process | undefined, known: ReadonlyMap<number, Process>, depth = 0): boolean {
  if (process === undefined || depth > 64) return false
  return process.program.startsWith("sshd") || overSsh(known.get(process.parent), known, depth + 1)
}

/**
 * Whether the terminal of `pid` is shown on another computer than this one: it came in over ssh, or into a container,
 * where no program of a desktop is among those that started it and no desktop's clipboard can be reached.
 */
export async function fromElsewhere(pid: number, env: Record<string, string | undefined> = process.env) {
  if (process.platform === "linux" && !env.WAYLAND_DISPLAY && !env.DISPLAY) return true
  const processes = await list()
  const known = new Map(processes.map((process) => [process.pid, process]))
  return overSsh(known.get(pid), known)
}

/**
 * Whether a terminal last read, at `read`, can have read a key just now, as the one that shows the TUI the person pasted
 * in has. In steps that is a time in the step the key fell into: also an older one than a key in the same step, and that
 * of the terminal's start.
 */
export function justRead(
  at: { readonly now: number; readonly read: number; readonly steps: boolean },
  since = TRAVEL_MS,
) {
  const key = at.now - since
  return at.steps ? Math.floor(at.read / STEP_MS) >= Math.floor(key / STEP_MS) : at.read >= key
}

/** What else shows a machine's terminal on another computer. */
const WAYS = ["ssh", "docker", "podman"]

export interface Pressed {
  /** A key was just read here, in a terminal that leads to the machine that asks. */
  readonly here: boolean
  /**
   * In how many terminals here that lead anywhere one was in the last seconds: at least as many as the machine that asks
   * counts of them, also those that lead there another way.
   */
  readonly terminals: number
}

/** What somebody who watches the terminals says of one: since when, and when a key was last read there meanwhile. */
export type Keys = (tty: string) => { readonly since: number; readonly at?: number } | undefined

/** What is told of a key reaches the one who watches this long after it, at most. */
const TOLD_MS = 100

/**
 * Whether a key was just pressed at this computer, in a terminal that runs one of `programs` or one of the processes
 * `leads` finds.
 */
export async function pressedHere(
  programs: readonly string[],
  keys?: Keys,
  leads?: (processes: readonly Process[]) => Promise<readonly number[]>,
): Promise<Pressed> {
  const processes = await list()
  const also = (await leads?.(processes)) ?? []
  const reads = (names: readonly string[]) =>
    running(processes, names, also).flatMap((tty) => {
      const read = lastRead(tty)
      return read === undefined ? [] : [{ tty, read }]
    })
  const mine = reads(programs)
  const now = Date.now()
  const here = (now: number) => mine.some(({ tty, read }) => justPressed({ now, read, steps }, keys?.(tty)))
  // By its read time it may be one: then the word of it may still be on its way.
  const late = !here(now) && mine.some(({ read }) => justRead({ now, read, steps }))
  if (late) await new Promise((resolve) => setTimeout(resolve, TOLD_MS))
  return {
    here: here(Date.now()),
    terminals: reads([...programs, ...WAYS]).filter(({ read }) => now - read <= STEP_MS + TRAVEL_MS).length,
  }
}

/** By what is known of each key where somebody watched long enough, else by the terminal's read time. */
export function justPressed(
  at: { readonly now: number; readonly read: number; readonly steps: boolean },
  known: ReturnType<Keys>,
) {
  if (known?.at !== undefined) return at.now - known.at <= TRAVEL_MS
  if (known !== undefined && at.now - known.since > TRAVEL_MS) return false
  return justRead(at)
}

/** In how many terminals of this machine that come from outside, over ssh or into the container, a key was just read. */
export async function pressedFromOutside() {
  const ttys = outside(await list())
  const now = Date.now()
  return ttys.filter((tty) => {
    const read = lastRead(tty)
    return read !== undefined && justRead({ now, read, steps }, LOOK_MS)
  }).length
}

/** Their devices: of a process an ssh server started, or one whose parent isn't in this container. */
export function outside(processes: readonly Process[]) {
  const known = new Map(processes.map((process) => [process.pid, process]))
  return [
    ...new Set(
      processes.flatMap((process) =>
        process.tty !== undefined && (process.parent === 0 || known.get(process.parent)?.program.startsWith("sshd"))
          ? [process.tty]
          : [],
      ),
    ),
  ]
}

/** Whether this system moves a tty's read time in steps. */
const steps = process.platform === "linux"

/** The read time of a terminal's device; undefined when it is gone or not ours to look at. */
function lastRead(tty: string) {
  try {
    return statSync(tty).atimeMs
  } catch {
    return undefined
  }
}

/** This user's processes. */
export async function list(): Promise<Process[]> {
  if (process.platform === "linux") return fromProc()
  return fromPs(await said("ps", ["-axo", "pid=,ppid=,tty=,comm="]))
}

/** `ps -axo pid=,ppid=,tty=,comm=`, whose comm is the program's path on macOS. */
export function fromPs(text: string): Process[] {
  return text.split("\n").flatMap((line) => {
    const found = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/)
    if (!found) return []
    const [, pid, parent, tty, program] = found
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        ...(/^\?+$/.test(tty!) ? {} : { tty: `/dev/${tty}` }),
        program: path.basename(program!),
      },
    ]
  })
}

function fromProc(): Process[] {
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return []
    try {
      const stat = parseStat(readFileSync(`/proc/${name}/stat`, "utf8"))
      return stat === undefined ? [] : [{ pid: Number(name), ...stat }]
    } catch {
      return []
    }
  })
}

/** /proc/<pid>/stat: the name in parentheses (itself with any character), then the state, the parent, … the tty. */
export function parseStat(text: string): Omit<Process, "pid"> | undefined {
  const open = text.indexOf("(")
  const close = text.lastIndexOf(")")
  if (open < 0 || close < open) return undefined
  const rest = text.slice(close + 2).split(" ")
  const device = Number(rest[4])
  const major = (device >> 8) & 0xfff
  const minor = (device & 0xff) | ((device >> 12) & 0xfff00)
  return {
    // tmux names its client "tmux: client".
    program: text.slice(open + 1, close).replace(/^tmux: .*/, "tmux"),
    parent: Number(rest[1]),
    // Unix98 terminals have the majors 136 to 143, 256 of them to each.
    ...(major >= 136 && major <= 143 ? { tty: `/dev/pts/${(major - 136) * 256 + minor}` } : {}),
  }
}

/** A process in the terminal the person sees this one in: itself, or in tmux the client used last. */
export async function seenIn(env: Record<string, string | undefined> = process.env) {
  if (!env.TMUX) return process.pid
  const format = "#{client_activity} #{client_pid}"
  const pane = env.TMUX_PANE ? ["-t", env.TMUX_PANE] : []
  return lastUsed(await said("tmux", ["list-clients", ...pane, "-F", format]))?.pid
}

/** What a command wrote; "" when it failed or took long. */
function said(command: string, args: readonly string[]) {
  return new Promise<string>((resolve) =>
    execFile(command, [...args], { timeout: 500, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      resolve(error ? "" : stdout),
    ),
  )
}

/** The client used last, of `<activity> <pid>` lines. */
export function lastUsed(text: string) {
  const clients = text.split("\n").flatMap((line) => {
    const [activity, pid] = line.trim().split(" ")
    return pid ? [{ activity: Number(activity), pid: Number(pid) }] : []
  })
  return clients.toSorted((a, b) => b.activity - a.activity)[0]
}
