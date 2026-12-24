export * as RestartHold from "./restart-hold.js"

import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import type { SessionSchema } from "../schema.js"

// openforge: the chats, by store, whose folder a restart still waits for (`RestartFamilies`), and the work the last run
// left them. A message or a helper's report that reaches one meanwhile only rings its doorbell: its turn must not start
// before what the last run left there is settled. The restart answers the doorbell once that is done. Until their jobs
// run again, a chat above them still counts them as its open work.
type DB = Database.Interface["db"]

const chats = new WeakMap<DB, Set<SessionSchema.ID>>()
const work = new WeakMap<DB, Map<string, Job.Recovery>>()

export const hold = (db: DB, sessionIDs: Iterable<SessionSchema.ID>, rows: Iterable<Job.Background>) =>
  Effect.sync(() => {
    const held = chats.get(db) ?? new Set<SessionSchema.ID>()
    const jobs = work.get(db) ?? new Map<string, Job.Recovery>()
    chats.set(db, held)
    work.set(db, jobs)
    for (const sessionID of sessionIDs) held.add(sessionID)
    for (const row of rows) if (row.status === "running") jobs.set(row.id, row.recovery)
  })

/** Drops what a start that was stopped midway still held. */
export const clear = (db: DB) =>
  Effect.sync(() => {
    chats.delete(db)
    work.delete(db)
  })

/** Lets the chats' turns start. */
export const release = (db: DB, sessionIDs: Iterable<SessionSchema.ID>) =>
  Effect.sync(() => {
    for (const sessionID of sessionIDs) chats.get(db)?.delete(sessionID)
  })

/** Forgets the work, once it runs again or its end was told. */
export const taken = (db: DB, rows: Iterable<{ readonly id: string }>) =>
  Effect.sync(() => {
    for (const row of rows) work.get(db)?.delete(row.id)
  })

/** The jobs with the held ones among those that run and those whose end wasn't told: a report waits for the latter. */
export const counting = (db: DB, jobs: Job.Interface): Job.Interface => ({
  ...jobs,
  runningBackground: Effect.map(jobs.runningBackground, (running) => [...running, ...(work.get(db)?.values() ?? [])]),
  unacknowledgedBackground: Effect.map(jobs.unacknowledgedBackground, (open) => [
    ...open,
    ...[...(work.get(db) ?? [])].map(([id, recovery]) => ({ id, recovery })),
  ]),
})

/** The jobs, where work that runs again is held no longer: counted on, its end would come while it still seems to run. */
export const letting = (db: DB, jobs: Job.Interface): Job.Interface => ({
  ...jobs,
  start: (input) => Effect.tap(jobs.start(input), () => taken(db, [input])),
  rehydrate: (input) => Effect.tap(jobs.rehydrate(input), () => taken(db, [input])),
})

/** `poke` for every chat but a held one that isn't running. */
export const heeding =
  (
    db: DB,
    coordinator: {
      readonly poke: (sessionID: SessionSchema.ID) => Effect.Effect<void>
      readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
    },
  ) =>
  (sessionID: SessionSchema.ID) =>
    Effect.suspend(() =>
      chats.get(db)?.has(sessionID)
        ? Effect.flatMap(coordinator.isActive(sessionID), (active) =>
            active ? coordinator.poke(sessionID) : Effect.void,
          )
        : coordinator.poke(sessionID),
    )
