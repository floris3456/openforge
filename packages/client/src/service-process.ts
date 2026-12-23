export * as ServiceProcess from "./service-process.js"

// openforge: whose process a registered PID is. A service that ended without removing its registration, in a crash or
// as the machine went down, leaves a PID that another process may have by now, and a PID can change hands while a
// stopping service is waited for. Shared by the Effect and Promise clients, so free of Effect; the rule is also the Rust
// client's (packages/cli-rs/crates/service/src/stop.rs).

import { Product } from "@opencode/schema/product"
import { execFile } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import type { Info } from "./service.js"
import { probeResult } from "./service-probe.js"

/** The registered PID is not the service's, as far as can be told. It got no signal, and the registration stays. */
export class NotTheServiceError extends Error {
  constructor(pid: number, file: string) {
    super(
      `Process ${pid} is not the ${Product.name} server registered in ${file}, so it was not stopped. Remove that file if the server is gone. A server that still runs stops by itself once the file is gone.`,
    )
  }
}

/** The service's process, and when it started where this computer tells that. */
export type Claimed = { readonly pid: number; readonly started: string | undefined }

/**
 * The registered process, once it is sure to be the service: undefined when it has ended, and an error when it is
 * another's. On Linux, a process that started after the file was written can't have written it. Elsewhere the service
 * must answer at its address, or accept the connection and not answer in time.
 */
export async function claim(file: string, info: Info, timeout: number): Promise<Claimed | undefined> {
  if (!runs(info.pid)) return undefined
  const started = await startOf(info.pid)
  // 1 is the system's first process, and a signal to 0 or less goes to a whole group, or to everything there is.
  if (info.pid > 1 && (await registered(file, info, started, timeout))) return { pid: info.pid, started }
  // It can have ended while it was looked at.
  if (!runs(info.pid)) return undefined
  throw new NotTheServiceError(info.pid, file)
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
  if (process.platform === "linux" && started !== undefined) {
    const [uptime, written] = await Promise.all([
      readFile("/proc/uptime", "utf8").then((text) => Number(text.split(" ")[0])),
      stat(file).then((found) => found.mtimeMs),
    ]).catch(() => [undefined, undefined])
    if (uptime !== undefined && written !== undefined) {
      // In ticks since boot, 100 a second on every architecture openforge runs on. A second of slack for those, and for
      // coarse file times.
      const at = Date.now() - (uptime - Number(started) / 100) * 1_000
      return at <= written + 1_000
    }
  }
  const { service, timedOut } = await probeResult(info, timeout)
  return service !== undefined || timedOut
}

/** Whether the PID still is the service's, for a second signal, or the service is gone and it is another's. */
export async function holder(claimed: Claimed) {
  const now = await startOf(claimed.pid)
  if (now === undefined || claimed.started === undefined) return "unknown"
  return now === claimed.started ? "service" : "gone"
}

/** When a process started, in this computer's own words: the same as long as it lives. */
export async function startOf(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") {
    const status = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined)
    // The 22nd field, counted from the end of the program's name, the second, which can hold spaces.
    return status?.slice(status.lastIndexOf(")") + 2).split(" ")[19]
  }
  if (process.platform !== "darwin") return undefined
  return new Promise((resolve) =>
    execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC" } }, (error, out) =>
      resolve(error ? undefined : out.trim() || undefined),
    ),
  )
}
