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
  /**
   * How long after it registered a service counts as starting. A starting service that does not answer is waited for
   * until then; a running one is stopped after 3 unanswered checks.
   */
  readonly startingLimit: number
  /** How long a service about to be replaced gets to hand on its persistent terminals and its environment. */
  readonly handoffTimeout: number
}

const timings = new WeakMap<object, EnsureTiming>()
const stopPollInterval = 50

// A freshly spawned service registers in ~250 ms, so the poll cadence is a large share of the
// time a client waits for it. Probes are sequential, so the wait between them only matters while
// the connection is refused; both variants give up after promiseTimeout of wall-clock time.
// A service bounds its own shutdown at 10 s plus a log flush (ShutdownDeadline in the CLI), so a stop
// waits 12 s before SIGKILL and never cuts that shutdown short.
// Only a starting service gets patience (the owner's decision pr8ngnay75ar): stopping it only restarts the start. A
// running service that stops answering is stopped after 3 unanswered checks (6 s): a client can't tell slow from
// stuck, and a restart is faster. Starts measured in the services' own records (service-record.log), December 2026:
// - in a container 33 GB into swap, 4 of 5 fresh services stalled 5.4 to 7.9 s, the last stall over 7.5 to 13.6 s
//   after the start: 3 with the main thread computing (0.0.135 after its switch: 7.7 s, 2.7 s of CPU, nothing
//   swapped), 1 waiting on the disk;
// - on a desktop under memory pressure, a start stalled until 21 s after it, and one until 60 s (a stall of 58 s,
//   waiting on the disk); there 3 unanswered checks had also stopped a service 6 s after it started.
// So a service counts as starting for 90 s after it registered, half again the longest start seen; promiseTimeout
// leaves 30 s after that for the next. A release switch starts the new service, which registers then, so it counts
// as starting too; while the switch runs, the CLI waits for it before it ensures a service (server-connection.ts).
// What a replaced service doesn't hand on in time is lost, so handoffTimeout is longer than a running service's main
// thread was held up: 5.3 s in a switch that ended the terminals after 2 s, 10.8 s at most (the same records).
export const defaultEnsureTiming: EnsureTiming = {
  pollInterval: 25,
  requestTimeout: 2_000,
  spawnDelay: 5_000,
  maxSpawnDelay: 30_000,
  promiseTimeout: 120_000,
  stopPollInterval,
  stopTimeout: 12_000,
  killTimeout: 5_000,
  startingLimit: 90_000,
  handoffTimeout: 12_000,
}

export function ensureTiming(options: object) {
  return timings.get(options) ?? defaultEnsureTiming
}

/** A copy of `options` with `changes`, keeping the timing a test gave `options` (a spread copy alone loses it). */
export function withChanges<A extends object, B extends object>(options: A, changes: B): A & B {
  const copy = { ...options, ...changes }
  const timing = timings.get(options)
  if (timing) timings.set(copy, timing)
  return copy
}

// Keep test timing out of the public lifecycle option types.
export function withEnsureTiming<A extends object>(options: A, overrides: Partial<EnsureTiming>): A {
  timings.set(options, { ...defaultEnsureTiming, ...overrides })
  return options
}
