import { type EnsureTiming, withEnsureTiming } from "../../src/service-timing"

const timing: Partial<EnsureTiming> = {
  pollInterval: 20,
  requestTimeout: 100,
  spawnDelay: 200,
  maxSpawnDelay: 1_200,
  stopPollInterval: 5,
  stopTimeout: 500,
  killTimeout: 500,
  startingLimit: 400,
}

export function accelerate<A extends object, B>(fn: (options?: A) => B) {
  return (options: A, overrides?: Partial<EnsureTiming>) =>
    fn(withEnsureTiming(options, overrides === undefined ? timing : { ...timing, ...overrides }))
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
