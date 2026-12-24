export * as ProcessSession from "./process-session.js"

import { readdirSync, readFileSync, readlinkSync } from "node:fs"

// A command is started as the leader of a session of its own (`detached`). Whatever ends it has to reach all it started,
// and a signal to its process group misses what makes a group of its own, as `timeout` and a shell's job control do.
// Such a group stays in the command's session, so every group of the session gets the signal. What is started with
// `setsid`, to outlive the command, has a session of its own and is let be.
//
// The session goes by its leader's number, which is given out again once nothing of the session is left. So it is used
// only while it is surely still the command's: its leader lives and began when the command did, a process seen in it
// before is still in it, or its leader ended this moment.

type Process = {
  readonly pid: number
  readonly group: number
  readonly session: number
  /** When it began, in this system's own words: never the same for a later process with its number. */
  readonly start: string
  /** It has ended, and nobody has collected it yet. */
  readonly ended: boolean
}

export type Held = {
  readonly id: number
  /** When the leader began; undefined for a number that had no process when it was held. */
  start: string | undefined
  /** The session's processes as last seen: number and start. */
  known: Map<number, string>
  /** When the leader was seen to end (`ended`). */
  endedAt?: number
  /** This system doesn't tell sessions, so the leader's group alone is signalled. */
  alone?: boolean
}

// How long an ended leader's number surely isn't given out again. Systems hand numbers out in turn.
const FRESH = 2_000
// A SIGKILL is sent again to what began meanwhile, at most so often.
const LOOKS = 10

type System = { readonly one: (pid: number) => Process | undefined; readonly all: () => ReadonlyArray<Process> }

const linux: System = {
  one: (pid) => {
    try {
      const text = readFileSync(`/proc/${pid}/stat`, "latin1")
      // What follows the program's name, which can hold spaces: the state, the parent, the group, the session, …
      const fields = text.slice(text.lastIndexOf(")") + 2).split(" ", 20)
      return {
        pid,
        group: Number(fields[2]),
        session: Number(fields[3]),
        start: fields[19] ?? "",
        ended: fields[0] === "Z" || fields[0] === "X",
      }
    } catch {
      return undefined
    }
  },
  all: () =>
    readdirSync("/proc").flatMap((name) => {
      const found = /^\d+$/.test(name) ? linux.one(Number(name)) : undefined
      return found ? [found] : []
    }),
}

// `ps` gives no session on macOS (0 for all), so the system's library is asked: struct proc_bsdinfo of <sys/proc_info.h>.
const BSD_INFO = 3
const BSD_INFO_SIZE = 136
const ZOMBIE = 5
const macos = () =>
  import("bun:ffi").then(
    ({ dlopen, FFIType: { i32, u64, ptr: pointer }, ptr }): System | undefined => {
      try {
        const library = dlopen("libSystem.B.dylib", {
          getsid: { args: [i32], returns: i32 },
          proc_listallpids: { args: [pointer, i32], returns: i32 },
          proc_pidinfo: { args: [i32, i32, u64, pointer, i32], returns: i32 },
        }).symbols
        const bytes = new Uint8Array(BSD_INFO_SIZE)
        const info = new DataView(bytes.buffer)
        const one = (pid: number) => {
          // The 1 asks for one that has ended too.
          if (library.proc_pidinfo(pid, BSD_INFO, 1, ptr(bytes), BSD_INFO_SIZE) !== BSD_INFO_SIZE) return undefined
          return {
            pid,
            group: info.getUint32(100, true),
            session: library.getsid(pid),
            start: `${info.getBigUint64(120, true)}.${info.getBigUint64(128, true)}`,
            ended: info.getUint32(4, true) === ZOMBIE,
          }
        }
        const all = () => {
          const room = library.proc_listallpids(null, 0) + 1_000
          const pids = new Int32Array(room)
          const count = library.proc_listallpids(ptr(pids), pids.byteLength)
          return Array.from(pids.subarray(0, count)).flatMap((pid) => {
            const found = pid > 0 ? one(pid) : undefined
            return found ? [found] : []
          })
        }
        return { one, all }
      } catch {
        return undefined
      }
    },
    // Outside Bun the group alone is signalled, as on a system neither of these is.
    () => undefined,
  )

/** Whether `/proc` is there and shows the numbers this process knows, which a container's may not. */
const shown = () => {
  try {
    return readlinkSync("/proc/self") === String(process.pid)
  } catch {
    return false
  }
}

let system = process.platform === "linux" && shown() ? linux : undefined
const loading =
  process.platform === "darwin"
    ? macos().then((found) => void (system = found))
    : (undefined as Promise<void> | undefined)

const real = (id: number) => Number.isInteger(id) && id > 1

/** Holds the session of a process just started as its leader, or of one that surely still runs. */
export function hold(id: number): Held {
  const held: Held = { id, start: undefined, known: new Map() }
  const look = () => {
    const leader = real(id) ? system?.one(id) : undefined
    held.start = leader?.start
    held.alone = leader?.session === 0
  }
  // On macOS the library is there a moment after this program began.
  if (system) look()
  else void loading?.then(look)
  return held
}

/** Says that the session's leader has ended this moment, so that what it left can still be told as the command's. */
export function ended(held: Held) {
  held.endedAt = performance.now()
}

/** The session's living processes, none once its number may be another's. */
function left(held: Held, system: System) {
  const all = system.all()
  const leader = all.find((item) => item.pid === held.id)
  if (leader && leader.start !== held.start) return []
  const inside = all.filter((item) => item.session === held.id)
  const sure =
    leader !== undefined ||
    inside.some((item) => held.known.get(item.pid) === item.start) ||
    (held.endedAt !== undefined && performance.now() - held.endedAt < FRESH)
  if (!sure) return []
  held.known = new Map(inside.map((item) => [item.pid, item.start]))
  return inside.filter((item) => !item.ended)
}

function send(group: number, name: string | number, failed?: (cause: unknown) => void) {
  try {
    process.kill(-group, name)
    return true
  } catch (cause) {
    // A group that is gone already has nothing left to signal.
    if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) failed?.(cause)
    return false
  }
}

/**
 * Sends a signal to every group of the session; false when nothing of it is left. Only a SIGKILL looks again for what
 * began meanwhile: another signal's own clean-up, which a command may start on it, isn't to be ended by it.
 */
export function signal(held: Held, name: string | number, failed?: (cause: unknown) => void): boolean {
  if (!real(held.id)) return false
  if (!system || held.alone) return send(held.id, name, failed)
  const sent = new Set<number>()
  for (let look = 0; look < LOOKS; look++) {
    const groups = new Set(left(held, system).map((item) => item.group))
    const next = [...groups].filter((group) => real(group) && !sent.has(group))
    if (next.length === 0) break
    next.forEach((group) => sent.add(group))
    next.forEach((group) => send(group, name, failed))
    if (name !== "SIGKILL" && name !== 9) break
  }
  return sent.size > 0
}

/**
 * SIGTERM now, and SIGKILL to whatever is left `after` milliseconds later, whether the leader still runs then or not.
 * Returns what sends that SIGKILL at once, for whoever can't wait for it.
 */
export function end(held: Held, after: number, failed?: (cause: unknown) => void) {
  signal(held, "SIGTERM", failed)
  return kill(held, after, failed)
}

/** The second half of `end`, for a command that has had its SIGTERM. */
export function kill(held: Held, after: number, failed?: (cause: unknown) => void) {
  // Now and in between it looks who is there, so that one that outlives the others is known as the command's.
  const look = () => (system && real(held.id) && !held.alone ? left(held, system).length > 0 : true)
  if (held.endedAt !== undefined && !look()) return () => {}
  const last = setTimeout(() => signal(held, "SIGKILL", failed), after)
  const timers = [setTimeout(look, after / 8), setTimeout(look, after / 2), last]
  timers.forEach((timer) => timer.unref())
  return () => {
    timers.forEach(clearTimeout)
    signal(held, "SIGKILL", failed)
  }
}
