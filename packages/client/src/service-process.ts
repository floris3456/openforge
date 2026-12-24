export * as ServiceProcess from "./service-process.js"

// openforge: whose process a registered PID is. A service that ended without removing its registration, in a crash or
// as the machine went down, leaves a PID that another process may have by now, and a PID can change hands while a
// stopping service is waited for. Shared by the Effect and Promise clients, so free of Effect. What the Rust client lacks
// of it: packages/cli-rs/parity/deviations/O89-service-stop-pid.md.

import { Product } from "@opencode/schema/product"
import { execFile } from "node:child_process"
import { readFile, readlink, stat } from "node:fs/promises"
import type { Info } from "./service.js"
import { probeResult } from "./service-probe.js"

/** The registered PID is not the service's here, as far as can be told. It got no signal, and the registration stays. */
export class NotTheServiceError extends Error {
  constructor(why: string) {
    super(
      `${why} Remove that file if the server is gone. A server that still runs stops by itself once the file is gone.`,
    )
  }
}

/** The service's process, and when it started where this computer tells that. */
export type Claimed = { readonly pid: number; readonly started: string | undefined }

/**
 * The registered process, once it is sure to be the service: undefined when it has ended, and an error when it is
 * another's or can't be told.
 */
export async function claim(file: string, info: Info, timeout: number): Promise<Claimed | undefined> {
  if (info.started !== undefined && (await elsewhere(info.started)))
    throw new NotTheServiceError(
      `The ${Product.name} server registered in ${file} was started in another container or sandbox, so it was not stopped from here. Stop it there.`,
    )
  if (!runs(info.pid)) return undefined
  const started = await startOf(info.pid)
  // 1 is the system's first process, and a signal to 0 or less goes to a whole group, or to everything there is.
  if (info.pid > 1 && (await registered(file, info, started, timeout))) return { pid: info.pid, started }
  // It can have ended while it was looked at.
  if (!runs(info.pid)) return undefined
  throw new NotTheServiceError(
    `Process ${info.pid} is not the ${Product.name} server registered in ${file}, so it was not stopped.`,
  )
}

/**
 * Whether the registered process still runs, for a service that gives no answer. One in another container or sandbox
 * counts as running: its PID says nothing here.
 */
export async function lives(file: string, info: Info) {
  if (info.started !== undefined && (await elsewhere(info.started))) return true
  if (!runs(info.pid)) return false
  const started = await startOf(info.pid)
  if (info.started !== undefined) return info.started === started
  return (await startedBefore(file, started)) !== false
}

/**
 * Whether the registered PID counts in another space than this process's: here it is nobody's, or a stranger's, while
 * the service may well run. After another boot its space is gone, and the service with it.
 */
async function elsewhere(started: string) {
  const [boot, pids] = started.split(" ")
  const here = await space()
  return here === undefined || (here.boot === boot && here.pids !== pids)
}

// Another user's process is none of ours: it counts as gone.
function runs(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function registered(file: string, info: Info, started: string | undefined, timeout: number) {
  // The service wrote down which process it is, so no clock is asked.
  if (info.started !== undefined) return info.started === started
  // Releases up to 0.0.163 wrote nothing down, nor does a service on another system than Linux.
  const before = await startedBefore(file, started)
  if (before === true) return true
  const { service, timedOut } = await probeResult(info, timeout)
  // A process too young to have written the file, unless the clock was set since, has to answer with its PID: a server
  // that hangs or knows no health check can be anyone's.
  if (before === false) return service?.compatible === true
  return service !== undefined || timedOut
}

/** Whether a process started before the file was written, by this computer's clock; undefined where that can't be told. */
async function startedBefore(file: string, started: string | undefined) {
  if (process.platform !== "linux" || started === undefined) return undefined
  const [uptime, written] = await Promise.all([
    readFile("/proc/uptime", "utf8").then((text) => Number(text.split(" ")[0])),
    stat(file).then((found) => found.mtimeMs),
  ]).catch(() => [undefined, undefined])
  if (uptime === undefined || written === undefined) return undefined
  // In ticks since boot, 100 a second on every architecture openforge runs on. A second of slack for those, and for
  // coarse file times.
  return Date.now() - (uptime - Number(started.split(" ")[2]) / 100) * 1_000 <= written + 1_000
}

/** Whether the PID still is the service's, for a second signal, or the service is gone and it is another's. */
export async function holder(claimed: Claimed) {
  const now = await startOf(claimed.pid)
  if (now === undefined || claimed.started === undefined) return "unknown"
  return now === claimed.started ? "service" : "gone"
}

/** What a service writes into its registration to say which process it is; undefined where nothing does so for good. */
export const self = async () => (process.platform === "linux" ? startOf(process.pid) : undefined)

/**
 * What PIDs count in on Linux: this boot, and this container's or sandbox's processes. Undefined where that can't be
 * told; a container can be given the /proc of another one, in which PIDs are strangers'.
 */
async function space() {
  const [own, boot, pids] = await Promise.all([
    readlink("/proc/self"),
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    readlink("/proc/self/ns/pid"),
  ]).catch(() => [undefined, undefined, undefined])
  if (own !== String(process.pid) || !boot?.trim() || !pids) return undefined
  return { boot: boot.trim(), pids }
}

/**
 * When a process started, in this computer's own words: the same as long as it lives, and on Linux, where it names what
 * the PID counts in and the clock ticks since the boot, never the same for another process, whatever happens to the clock.
 */
export async function startOf(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    const [here, status] = await Promise.all([space(), readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined)])
    // The 22nd field, counted from the end of the program's name, the second, which can hold spaces.
    const ticks = status?.slice(status.lastIndexOf(")") + 2).split(" ")[19]
    return here && ticks ? `${here.boot} ${here.pids} ${ticks}` : undefined
  }
  if (process.platform !== "darwin") return undefined
  return new Promise((resolve) =>
    execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC" } }, (error, out) =>
      resolve(error ? undefined : out.trim() || undefined),
    ),
  )
}
