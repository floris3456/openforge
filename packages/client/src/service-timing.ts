export type EnsureTiming = {
  readonly pollInterval: number
  readonly requestTimeout: number
  readonly spawnDelay: number
  readonly maxSpawnDelay: number
  readonly promiseTimeout: number
  readonly stopPollInterval: number
  /** How long a stopping service gets after SIGTERM before it is killed. */
  readonly stopTimeout: number
  /** How long a killed service gets to disappear before stopping fails. */
  readonly killTimeout: number
  /** How long a registered service whose process runs may leave health checks unanswered before a client stops it. */
  readonly unresponsiveLimit: number
}

const timings = new WeakMap<object, EnsureTiming>()

// A freshly spawned service registers in ~250 ms, so the poll cadence is a large share of the
// time a client waits for it. Probes are sequential, so the wait between them only matters while
// the connection is refused; both variants give up after promiseTimeout of wall-clock time.
// A service bounds its own shutdown at 10 s plus a log flush (ShutdownDeadline in the CLI), so a stop
// waits 12 s before SIGKILL and never cuts that shutdown short.
// A service whose process runs but does not answer is stalled, not dead. What its own record (service-record.log)
// measured, December 2026:
// - in a container 33 GB into swap, 4 of 5 fresh services stalled 5.4 to 7.9 s within 15 s of starting: 3 with the
//   main thread computing (0.0.135 after its switch: 7.7 s, 2.7 s of CPU, nothing swapped), 1 waiting on the disk;
//   later in their lives, stalls of up to 16 s;
// - on a desktop under memory pressure, stalls of up to 58 s, mostly waits on swap or the disk; there 3 unanswered
//   checks (6 s) had stopped 5 services in a stall, one of them 6 s after it started.
// So a client waits 90 s, half again the longest stall seen, before it stops one; promiseTimeout leaves 30 s after
// that for the next.
export const defaultEnsureTiming: EnsureTiming = {
  pollInterval: 25,
  requestTimeout: 2_000,
  spawnDelay: 5_000,
  maxSpawnDelay: 30_000,
  promiseTimeout: 120_000,
  stopPollInterval: 50,
  stopTimeout: 12_000,
  killTimeout: 5_000,
  unresponsiveLimit: 90_000,
}

export function ensureTiming(options: object) {
  return timings.get(options) ?? defaultEnsureTiming
}

// Keep test timing out of the public lifecycle option types.
export function withEnsureTiming<A extends object>(options: A, overrides: Partial<EnsureTiming>): A {
  timings.set(options, { ...defaultEnsureTiming, ...overrides })
  return options
}
