import { readFile, stat } from "node:fs/promises"
import type { DiscoverOptions, Endpoint, Info, EnsureOptions, StopOptions } from "../service.js"
import { contenderPool, spawnServiceContender } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import { ServiceEnvironment } from "../service-environment.js"
import { ServiceProcess } from "../service-process.js"
import { ServiceRecord } from "../service-record.js"
import { unregister } from "../service-unregister.js"
import {
  decide,
  fallback,
  headers,
  probeResult,
  same,
  unanswered,
  unresponsive,
  type Unanswered,
} from "../service-probe.js"

export * from "../service.js"
export { fallback, headers }

// Find, start, and stop the local opencode background service.
//
// The registration file is the complete discovery contract. This module is
// intentionally implemented with Node APIs so Promise clients do not need
// Effect or @effect/platform-node at runtime.

/** Discover a healthy, compatible local service without starting one. */
export async function discover(options: DiscoverOptions = {}) {
  const found = (await registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
}

/** Ensure a healthy, compatible local service is running. */
export async function ensure(options: EnsureOptions = {}): Promise<Endpoint> {
  const timing = ensureTiming(options)
  const deadline = Date.now() + timing.promiseTimeout
  const pool = contenderPool(timing)
  let timeouts: Unanswered | undefined
  let announced = false
  // Why a contender starts, for the service record: the service it replaces, else whether one was registered.
  let replaced: string | undefined

  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) => {
    if (announced) return
    announced = true
    options.onStart?.(reason, previousVersion)
  }
  const spawnContender = async (why: string) => {
    const [command, ...args] = options.command ?? ["openforge", "serve", "--service"]
    if (command === undefined) throw new Error("Missing service command")
    const env = { ...options.env, [ServiceRecord.reason]: `${why}; started by ${ServiceRecord.caller()}` }
    try {
      const file = options.file ?? fallback()
      return spawnServiceContender(
        command,
        args,
        ServiceEnvironment.variables(file, await PtyHandoff.environment(file, env)),
      )
    } catch (cause) {
      throw new Error("Failed to start server", { cause })
    }
  }

  try {
    while (true) {
      if (Date.now() >= deadline)
        throw pool.failure() ?? new Error("Timed out waiting for the background service to start")
      const registration = await registered(options.file, timing.requestTimeout)
      if (registration.timedOut && registration.info !== undefined) {
        const check = unanswered(timeouts, registration.info, registration.registeredAt, timing)
        timeouts = check.state
        if (!check.stop) {
          if (check.state.count === 1 && check.waiting > 0) options.onWait?.(registration.info.pid, check.waiting)
          await delay(timing.pollInterval)
          continue
        }
        announce("missing")
        console.warn("Background service is unresponsive; recovery cannot preserve persistent terminals")
        await PtyHandoff.clear(options.file ?? fallback())
        await terminate(registration.info, options, timing, unresponsive(check))
        replaced = `replaces ${registration.info.pid}, which did not answer`
        pool.evict(registration.info.pid)
        pool.recruitNow()
        timeouts = undefined
      } else timeouts = undefined

      if (registration.service !== undefined) {
        pool.serviceAnswered()
        const service = registration.service
        const decision = decide(service, options)
        if (decision._tag === "fail") throw decision.error
        if (decision._tag === "reuse") {
          ServiceEnvironment.forget(options.file ?? fallback())
          await PtyHandoff.complete(options.file ?? fallback(), service.info)
          return service.endpoint
        }
        if (decision._tag === "replace") {
          announce("version-mismatch", service.version)
          if (service.state !== "ready")
            console.warn("Background service is not ready; replacement cannot preserve persistent terminals")
          await stop({ file: options.file, pty: decision.pty, reason: `another release (${service.version})` }).catch(
            (error: unknown) => {
              if (error instanceof ServiceProcess.NotTheServiceError) throw error
            },
          )
          replaced = `replaces ${service.info.pid} (${service.version}), another release`
          pool.evict(service.info.pid)
        }
      } else {
        const failed = pool.reap()
        if (failed !== undefined) throw failed
        if (pool.shouldRecruit(registration.info !== undefined)) {
          announce("missing")
          pool.add(
            await spawnContender(
              replaced ??
                (registration.info === undefined
                  ? "none registered"
                  : `the registered service ${registration.info.pid} did not answer`),
            ),
          )
        }
      }
      await delay(timing.pollInterval)
    }
  } finally {
    pool.releaseAll()
  }
}

/** Stop the registered local service. */
export async function stop(options: StopOptions = {}) {
  const info = await read(options.file)
  const timing = ensureTiming(options)
  if (info !== undefined) await ServiceProcess.claim(options.file ?? fallback(), info, timing.requestTimeout)
  const replacing = options.pty === "handoff" && info !== undefined
  const environment = replacing
    ? ServiceEnvironment.keep(options.file ?? fallback(), info, timing.handoffTimeout)
    : ServiceEnvironment.forget(options.file ?? fallback())
  // Terminal handoff is best-effort; it must never keep the old service running.
  await (
    replacing
      ? PtyHandoff.prepare(options.file ?? fallback(), info, timing.handoffTimeout, defaultEnsureTiming.requestTimeout)
      : PtyHandoff.clear(options.file ?? fallback())
  ).catch((cause: unknown) => console.warn("Failed to prepare persistent terminals for replacement", cause))
  await environment
  if (info !== undefined) await terminate(info, options, timing, options.reason ?? "asked to stop")
}

async function read(file?: string) {
  const text = await readFile(file ?? fallback(), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const info = JSON.parse(text) as Info
    return Number.isInteger(info.pid) && info.pid > 0 ? info : undefined
  } catch {
    return undefined
  }
}

async function registered(file?: string, timeout?: number) {
  const info = await read(file)
  if (info === undefined) return { info: undefined, service: undefined, timedOut: false }
  // The service writes its registration once, when it starts listening: its time is the service's start.
  const registeredAt = await stat(file ?? fallback()).then(
    (found) => found.mtimeMs,
    () => undefined,
  )
  return { info, registeredAt, ...(await probeResult(info, timeout)) }
}

function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name)
  } catch {}
}

function stopped(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

async function waitUntilStopped(pid: number, timing: EnsureTiming, limit: number) {
  const deadline = Date.now() + limit
  while (!stopped(pid)) {
    if (Date.now() >= deadline) return false
    await delay(timing.stopPollInterval)
  }
  return true
}

async function terminate(info: Info, options: { readonly file?: string }, timing: EnsureTiming, why: string) {
  const current = await read(options.file)
  if (current === undefined || !same(current, info)) return
  const registration = options.file ?? fallback()
  const claimed = await ServiceProcess.claim(registration, info, timing.requestTimeout)
  ServiceRecord.write(registration, info.pid, "stopping", `${why}; SIGTERM from ${ServiceRecord.caller()}`)
  if (claimed === undefined) return unregister(registration, info)
  signal(info.pid, "SIGTERM")
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  // By then the PID can be another process's, and the service gone.
  const holder = (await waitUntilStopped(info.pid, timing, timing.stopTimeout))
    ? "gone"
    : await ServiceProcess.holder(claimed)
  if (holder !== "gone") {
    if (holder === "service") {
      ServiceRecord.write(
        registration,
        info.pid,
        "killing",
        `still running ${timing.stopTimeout / 1000} s after SIGTERM; SIGKILL from ${ServiceRecord.caller()}`,
      )
      signal(info.pid, "SIGKILL")
    }

    if (!(await waitUntilStopped(info.pid, timing, timing.killTimeout)))
      throw new Error(`Server process ${info.pid} is still running`)
  }
  await unregister(registration, info)
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

/** Promise-based local service lifecycle operations. */
export const Service = { discover, ensure, stop, headers }
