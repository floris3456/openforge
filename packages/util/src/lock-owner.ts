export * as LockOwner from "./lock-owner.js"

// openforge: who holds a lock folder (`EffectFlock`, `Flock`). A lock counts as abandoned once its heartbeat is old, but a
// process that stands still for that long, on a sleeping laptop or a starved machine, writes none and goes on afterwards
// as if it still held the lock. So a lock names its process, and one whose process lives is never abandoned. Whatever
// can't be told for certain leaves the heartbeat to decide: a process number means nothing on another computer or in
// another container, and is given out again. One whose process has certainly ended is abandoned at once (workspace task
// rs8ygya3dc9h), so a lock also names what its process number counts in.

import { readFile, readlink } from "fs/promises"
import os from "os"

export interface Owner {
  readonly pid: number
  readonly hostname: string
  /** When the process started, as `started` tells it. Releases before this one wrote none. */
  readonly started?: string
  /** Where its number means this process and no other, as `spaceOf` tells it. Releases before this one wrote none. */
  readonly space?: string
}

// The tokens of the locks this process holds: it lives, but may have given up a lock whose folder stayed.
const tokens = new Set<string>()
let own: Promise<string | undefined> | undefined
let space: Promise<string | undefined> | undefined

/** This process, to write into the locks it takes. */
export async function self(): Promise<Owner> {
  const [started, counted] = await Promise.all([(own ??= startOf(process.pid)), (space ??= spaceOf())])
  return {
    pid: process.pid,
    hostname: os.hostname(),
    ...(started ? { started } : {}),
    ...(counted ? { space: counted } : {}),
  }
}

export function take(token: string) {
  tokens.add(token)
}

export function drop(token: string) {
  tokens.delete(token)
}

/** Whether the process that wrote the lock's `meta` file still lives and holds it. False when that can't be told. */
export async function alive(meta: string) {
  const owner = await read(meta)
  if (!owner?.started || owner.hostname !== os.hostname()) return false
  if (owner.started !== (await startOf(owner.pid))) return false
  return owner.pid !== process.pid || tokens.has(owner.token)
}

/**
 * Whether the process that wrote the lock's `meta` file has certainly ended with the lock still its own, so that nobody
 * but the lock's next owner touches it any more. False when that can't be told.
 */
export async function dead(meta: string) {
  const owner = await read(meta)
  if (!owner?.space || !owner.token || owner.hostname !== os.hostname()) return false
  if (owner.space !== (await (space ??= spaceOf()))) return false
  if (exists(owner.pid)) {
    // Its number may have gone to a later process.
    const started = await startOf(owner.pid)
    if (!owner.started || !started || started === owner.started) return false
  }
  // It may have let go before it ended, and somebody else have taken the lock since `meta` was read.
  return (await read(meta))?.token === owner.token
}

/** Who holds the lock with this `meta` file, in words, for whoever waited in vain. */
export async function describe(meta: string) {
  const owner = await read(meta)
  if (!owner) return undefined
  const since = new Date(owner.createdAt)
  const where = owner.hostname === os.hostname() ? "" : ` on ${owner.hostname}`
  return `process ${owner.pid}${where}${Number.isNaN(since.getTime()) ? "" : `, since ${since.toLocaleString()}`}`
}

/**
 * When the process `pid` started, in this computer's own words: the same for as long as it lives, and never the same for
 * a later process with its number. Undefined when there is none, or this system doesn't tell.
 */
export async function startOf(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    const [stat, boot] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    ]).catch(() => [undefined, undefined])
    // The fields after the program's name, which can hold spaces: the state is the third, the start the 22nd.
    const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (!fields?.[19] || !boot || fields[0] === "Z") return undefined
    return `${boot.trim()} ${fields[19]}`
  }
  if (process.platform === "darwin") {
    const { execFile } = await import("child_process")
    return new Promise((resolve) =>
      execFile(
        "/bin/ps",
        ["-o", "stat=", "-o", "lstart=", "-p", String(pid)],
        { env: { LC_ALL: "C", TZ: "UTC" } },
        (error, out) => {
          const [state, ...start] = error ? [] : out.trim().split(/\s+/)
          resolve(!state || state.startsWith("Z") ? undefined : start.join(" ") || undefined)
        },
      ),
    )
  }
  return undefined
}

/**
 * What this process's number counts in, in this computer's own words: the same for two processes only when a number means
 * the same process to both. Undefined where this system doesn't tell.
 */
async function spaceOf(): Promise<string | undefined> {
  if (process.platform === "linux") {
    const [self, boot, pids, clock] = await Promise.all([
      readlink("/proc/self"),
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readlink("/proc/self/ns/pid"),
      // Start times are told apart by it. Kernels before 5.6 have none.
      readlink("/proc/self/ns/time").catch(() => ""),
    ]).catch(() => [undefined, undefined, undefined, undefined])
    // A container can be given the /proc of another one.
    if (self !== String(process.pid) || !boot || !pids) return undefined
    return [boot.trim(), pids, clock].filter(Boolean).join(" ")
  }
  if (process.platform === "darwin") {
    const { execFile } = await import("child_process")
    return new Promise((resolve) =>
      execFile("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], (error, out) =>
        resolve(error ? undefined : out.trim() || undefined),
      ),
    )
  }
  return undefined
}

/** Whether this process's space has a process with this number, whoever it belongs to. */
function exists(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function read(meta: string) {
  const value: unknown = await readFile(meta, "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => undefined)
  if (!value || typeof value !== "object") return undefined
  const text = (name: string) => {
    const found = (value as Record<string, unknown>)[name]
    return typeof found === "string" ? found : undefined
  }
  const pid = (value as Record<string, unknown>).pid
  if (typeof pid !== "number") return undefined
  return {
    pid,
    token: text("token") ?? "",
    hostname: text("hostname") ?? "",
    started: text("started"),
    space: text("space"),
    createdAt: text("createdAt") ?? "",
  }
}
