export * as RunnerMain from "./main.js"

import { OomRank } from "@opencode/util/oom-rank"
import { RunnerGuard } from "./guard.js"
import { RunnerLock } from "./lock.js"
import { RunnerServer } from "./server.js"

/**
 * The runner as its own process (`openforge runner <directory>`). Returns the exit code: 0 once it exited because
 * nothing ran any more, `RunnerLock.LOCKED` when another runner already serves the folder.
 */
export async function main(options: RunnerServer.Options) {
  OomRank.takeBack()
  const log = options.log ?? RunnerServer.log
  const guarded = await RunnerGuard.install({ warn: log })
  const runner = await RunnerServer.serve({ ...options, guarded, log }).catch((cause: unknown) => {
    if (cause instanceof RunnerServer.LockedError) return undefined
    throw cause
  })
  if (!runner) return RunnerLock.LOCKED
  // Asked to stop, the runner stops its commands first; it has no terminal, so a hangup means nothing to it.
  const stop = () => void runner.shutdown()
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  process.on("SIGHUP", () => {})
  await runner.closed
  return 0
}
