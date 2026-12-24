import { launchService, type ServiceProcess } from "./service-launch.js"
import type { EnsureTiming } from "./service-timing.js"

export type ServiceContender = {
  readonly child: ServiceProcess
  readonly error: () => Error | undefined
  readonly exited: () => boolean
  readonly stderr: () => string
  readonly release: () => void
}

const stderrLimit = 8 * 1024
// A process the server started can inherit its stderr and keep it open after the server exits, so
// stderr may never close. Wait this long after exit for the last output, then stop waiting for EOF.
const stderrDrain = 100
// Set by the AppImage runtime for Desktop itself. Tools that inherit them can mistake Desktop's AppImage for their own.
const appImageEnv = Object.fromEntries(["APPIMAGE", "APPDIR", "ARGV0", "OWD"].map((key) => [key, undefined]))
// STATUS_ILLEGAL_INSTRUCTION: how Windows reports what Unix reports as SIGILL.
const windowsIllegalInstruction = 0xc000001d
// An illegal instruction at startup almost always means the CPU lacks instructions the Bun runtime needs.
const unsupportedCpuHint = ". If this happens on every start, this CPU may be too old for openforge"

export function spawnServiceContender(
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): ServiceContender {
  const service = launchService(command, args, { ...env, ...appImageEnv })
  const child = service.launcher
  let error: Error | undefined
  let exited = false
  let stderr = Buffer.alloc(0)
  const onStderr = (chunk: Buffer) => {
    const tail = chunk.subarray(-stderrLimit)
    stderr =
      tail.length === stderrLimit
        ? Buffer.from(tail)
        : Buffer.concat([stderr.subarray(-(stderrLimit - tail.length)), tail])
  }
  child.stderr?.on("data", onStderr)
  if (child.stderr !== null && "unref" in child.stderr && typeof child.stderr.unref === "function") child.stderr.unref()
  child.once("error", (cause) => {
    error = new Error("Failed to start server", { cause })
  })
  // The service's own end, not the launcher's: `sh` exits at once, while the service is still starting.
  void service.exited.then(() => {
    setTimeout(() => {
      exited = true
    }, stderrDrain).unref()
  })
  child.once("close", () => {
    exited = true
  })
  child.unref()
  return {
    child: service,
    error: () => error,
    exited: () => exited,
    stderr: () => stderr.toString("utf8").trim(),
    release: () => {
      child.stderr?.off("data", onStderr)
      child.stderr?.resume()
      stderr = Buffer.alloc(0)
    },
  }
}

/**
 * The startup attempts of one `ensure()` call. It keeps at most two attempts alive, remembers
 * the first startup failure, and backs off when attempts exit cleanly because another one won.
 */
export function contenderPool(timing: EnsureTiming) {
  const contenders = new Set<ServiceContender>()
  let failure: Error | undefined
  let spawnDelay = timing.spawnDelay
  let lastSpawn = 0
  const finished = () => [...contenders].filter(contenderFinished)
  const firstFailure = () =>
    (failure ??= finished()
      .map(contenderFailure)
      .find((error) => error !== undefined))
  return {
    /** The first startup failure since the last eviction, of an attempt not collected yet too. */
    failure: firstFailure,
    /** A registered service answered, so the next attempt waits the base delay again. */
    serviceAnswered() {
      spawnDelay = timing.spawnDelay
    },
    /**
     * The owner `pid` was replaced. Drop its attempt and any finished ones, forget their
     * failure, and restart the spawn clock.
     */
    evict(pid: number) {
      for (const item of contenders) {
        if (item.child.pid === pid || contenderFinished(item)) {
          item.release()
          contenders.delete(item)
        }
      }
      failure = undefined
      lastSpawn = 0
    },
    /** Let the next attempt start without waiting a spawn delay. */
    recruitNow() {
      lastSpawn = Date.now() - spawnDelay
    },
    /** Collect finished attempts. Returns the startup failure once no attempt is left alive. */
    reap() {
      const ended = finished()
      firstFailure()
      if (ended.some((item) => item.child.exitCode === 0)) spawnDelay = Math.min(spawnDelay * 2, timing.maxSpawnDelay)
      ended.forEach((item) => contenders.delete(item))
      return contenders.size === 0 ? failure : undefined
    },
    /**
     * Whether to start another attempt now. A registration that has not answered yet gets one
     * spawn delay before an attempt competes with it.
     */
    shouldRecruit(registered: boolean) {
      if (lastSpawn === 0 && registered) lastSpawn = Date.now()
      // Keep one candidate plus one lock probe for pre-lock stalls. After a failure, let the
      // survivors finish without recruiting replacements that could hide the error indefinitely.
      return failure === undefined && contenders.size < 2 && Date.now() - lastSpawn >= spawnDelay
    },
    add(contender: ServiceContender) {
      contenders.add(contender)
      lastSpawn = Date.now()
    },
    /** Stops collecting the attempts' stderr; a failure among them stays known with its reason. */
    releaseAll() {
      firstFailure()
      contenders.forEach((contender) => contender.release())
    },
  }
}

function contenderFailure(contender: ServiceContender) {
  const error = contender.error()
  if (error !== undefined) return error
  if (contender.child.exitCode !== null && contender.child.exitCode !== 0)
    return startupError(
      `Server process exited with code ${contender.child.exitCode}${contender.child.exitCode === windowsIllegalInstruction ? unsupportedCpuHint : ""}`,
      contender.stderr(),
    )
  if (contender.child.signalCode !== null)
    return startupError(
      `Server process terminated by ${contender.child.signalCode}${contender.child.signalCode === "SIGILL" ? unsupportedCpuHint : ""}`,
      contender.stderr(),
    )
  return undefined
}

export function contenderFinished(contender: ServiceContender) {
  return contender.error() !== undefined || contender.exited()
}

function startupError(message: string, stderr: string) {
  return new Error(stderr ? `${message}\n${stderr}` : message)
}
