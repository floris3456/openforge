export * as LockOwner from "./lock-owner.js"

// openforge: who holds a lock folder (`EffectFlock`, `Flock`). A lock counts as abandoned once its heartbeat is old, but a
// process that stands still for that long, on a sleeping laptop or a starved machine, writes none and goes on afterwards
// as if it still held the lock. So a lock names its process, and one whose process lives is never abandoned. Whatever
// can't be told for certain leaves the heartbeat to decide: a process number means nothing on another computer or in
// another container, and is given out again.

import { readFile } from "fs/promises"
import os from "os"

export interface Owner {
  readonly pid: number
  readonly hostname: string
  /** When the process started, as `started` tells it. Releases before this one wrote none. */
  readonly started?: string
}

// The tokens of the locks this process holds: it lives, but may have given up a lock whose folder stayed.
const tokens = new Set<string>()
let own: Promise<string | undefined> | undefined

/** This process, to write into the locks it takes. */
export async function self(): Promise<Owner> {
  const started = await (own ??= startOf(process.pid))
  return { pid: process.pid, hostname: os.hostname(), ...(started ? { started } : {}) }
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
    createdAt: text("createdAt") ?? "",
  }
}
