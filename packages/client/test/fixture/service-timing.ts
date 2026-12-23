import type { EnsureReason } from "../../src/service"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming, withEnsureTiming } from "../../src/service-timing"

// Only what a test always waits out is shorter. The limits for a service to answer, to end and to vanish are the
// program's own: a shorter one ran out on a busy machine, and the service was stopped, killed or given up instead of
// waited for (23 Dec 2026, 12 tests in 32 runs on the 5090). A test that needs one to run out gives its own.
const timing: Partial<EnsureTiming> = {
  pollInterval: 20,
  requestTimeout: 100,
  spawnDelay: 200,
  maxSpawnDelay: 1_200,
  stopPollInterval: 5,
}

/**
 * How long a test that starts services may take, not the package's 5 s: each starts up to four processes, and on the
 * busy 5090 15 passing tests of 32 whole runs took longer, up to 19.9 s (23 Dec 2026). Other packages' tests get 30 s.
 */
export const serviceTestLimit = 30_000

export function accelerate<A extends object, B>(fn: (options?: A) => B) {
  return (options: A, overrides?: Partial<EnsureTiming>) =>
    fn(withEnsureTiming(options, overrides === undefined ? timing : { ...timing, ...overrides }))
}

/** Changes for how long `ensure`, running with `options`, takes a silent service for a starting one. */
export function setStartingLimit(options: object, startingLimit: number) {
  Object.assign(ensureTiming(options), { startingLimit })
}

/**
 * `options` for an `ensure` that takes the registered service for one long running, and the one it starts in its place
 * for a starting one. The registration can't be dated back for that: a process younger than it isn't the service.
 */
export function longRunning<A extends { readonly onStart?: (reason: EnsureReason, previous?: string) => void }>(
  options: A,
  overrides?: Partial<EnsureTiming>,
) {
  const given: A = {
    ...options,
    onStart: (reason: EnsureReason, previous?: string) => {
      setStartingLimit(given, defaultEnsureTiming.startingLimit)
      options.onStart?.(reason, previous)
    },
  }
  return [given, { ...overrides, startingLimit: 0 }] as const
}

/** Resolves once `pid` is gone; the test's timeout bounds it, not a count of attempts that runs out sooner under load. */
export async function waitForExit(pid: number) {
  while (true) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await Bun.sleep(5)
  }
}
