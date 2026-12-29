export * as RestartFamilies from "./restart-families.js"

import { or, sql } from "drizzle-orm"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { Database } from "../../database/database.js"
import type { Instance } from "../../instance/service.js"
import type { Job } from "../../job.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import type { MachineCommand } from "../../machine/command.js"
import { MachinePlacePath } from "../../machine/place-path.js"
import { MachineReach } from "../../machine/reach.js"
import { Plugin } from "../../plugin/service.js"
import type { ShellRunner } from "../../shell/runner.js"
import { SessionDoorbell } from "../doorbell.js"
import { SessionHistory } from "../history.js"
import type { SessionSchema } from "../schema.js"
import { SessionTable } from "../sql.js"
import type { SessionStore } from "../store.js"
import { RestartHold } from "./restart-hold.js"

// openforge (workspace task n4dh51mtejwp): no chat waits for another chat's folder after a restart. What the sweep does
// for a chat can open the chat's folder: to list the commands that still run there, to follow one, to read a setting. A
// folder can take long, or, on a machine that can't be reached, never open, and in one sweep over all chats every chat
// then waited for it. So each family of chats is taken up by itself, side by side. The order the sweep keeps matters
// within a family: a script waits for its commands and its agents, a parent for its subagents, and one chat of each
// family hears of lost work. A family opens the folders it needs first, all at once. A chat whose folder isn't open in
// time is taken up apart from its family once it is, and only its own work waits for that (`RestartHold`). A script and
// the agents and subagents it may wait for stay together even then.
//
// A family is a top chat with all chats below it. Two whose job rows name each other's chats are taken up as one.

/** The part of what a restart finds that is taken up together, under the names the sweep reads it by. */
export interface Family {
  readonly store: SessionStore.Interface
  readonly jobs: Job.Interface
  readonly ringing: (options?: { readonly includeMuted?: boolean }) => Effect.Effect<ReadonlyArray<SessionSchema.ID>>
  readonly has: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Follows its `!` commands a stop left running. */
  readonly recoverShells: Effect.Effect<void>
  /** To run once what the last run left is settled and turns may start. */
  readonly settled: Effect.Effect<void>
}

type Command = { readonly sessionID: SessionSchema.ID; readonly recover: Effect.Effect<void> }

export interface Deps {
  readonly db: Database.Interface["db"]
  readonly store: SessionStore.Interface
  readonly jobs: Job.Interface
  readonly instances: Pick<Instance.Interface, "provide">
  /** The machines' links; without them a folder on a machine that can't be reached counts as one that can't be opened. */
  readonly machines?: Pick<MachineCommand.Interface, "reached">
  readonly runner: Pick<ShellRunner.Interface, "runners" | "runsFor">
  /** The `!` commands a stop left running. */
  readonly shells: Effect.Effect<ReadonlyArray<Command>>
  /** openforge: chats an older release left a question open in. */
  readonly asked: Effect.Effect<ReadonlyArray<SessionSchema.ID>>
  /** Looks again whether a chat that kept its report for work below it can give it. */
  readonly recheck: Effect.Effect<void>
}

/** How long a family waits for the folders its chats need, before it goes on without the chats whose folder isn't open. */
const PATIENCE = "5 seconds"

/** How long a pause's mark waits for a chat whose folder doesn't open. */
const SETTLED_AFTER = "1 minute"

const chatsOf = ({ recovery }: Job.Background): ReadonlyArray<SessionSchema.ID> =>
  recovery.kind === "subagent" ? [recovery.parentSessionID, recovery.childSessionID] : [recovery.sessionID]

/** The chat whose own work a row is: the one that started a command, the subagent itself. */
const workerOf = ({ recovery }: Job.Background) =>
  recovery.kind === "subagent" ? recovery.childSessionID : recovery.sessionID

/** Takes up all a restart finds. What fails for one family leaves the others to go on, and is the outcome in the end. */
export const each = Effect.fn("RestartFamilies.each")(function* (
  deps: Deps,
  recover: (family: Family) => Effect.Effect<void>,
) {
  const { db, store, jobs } = deps
  yield* RestartHold.clear(db)
  // Chats to their top one, and top ones to the family they are taken up with.
  const tops = new Map<SessionSchema.ID, SessionSchema.ID>()
  const joined = new Map<SessionSchema.ID, SessionSchema.ID>()
  const topOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const path: SessionSchema.ID[] = []
    let current = sessionID
    while (!tops.has(current) && !path.includes(current)) {
      path.push(current)
      const parentID: SessionSchema.ID | undefined = (yield* store.get(current))?.parentID
      // A parent that is gone leaves its child the top one.
      if (!parentID || !(tops.has(parentID) || (yield* store.get(parentID)))) break
      current = parentID
    }
    const top = tops.get(current) ?? current
    for (const id of path) tops.set(id, top)
    return top
  })
  const familyOf = (top: SessionSchema.ID): SessionSchema.ID => {
    const next = joined.get(top)
    return next === undefined ? top : familyOf(next)
  }

  const pending = yield* jobs.pendingBackground
  const shells = yield* deps.shells
  const marked = yield* db
    .select({ id: SessionTable.id, claimed: sql<number>`${SessionTable.time_suspended} IS NOT NULL` })
    .from(SessionTable)
    .where(
      or(
        sql`${SessionTable.time_suspended} IS NOT NULL`,
        sql`${SessionTable.doorbell} = 1`,
        sql`${SessionTable.resume_attempts} <> 0`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const claimed = new Set(marked.flatMap((row) => (row.claimed ? [row.id] : [])))
  for (const background of pending) {
    const [first, ...rest] = yield* Effect.forEach(chatsOf(background), topOf)
    for (const other of rest) {
      const [to, from] = [familyOf(first!), familyOf(other)]
      if (to !== from) joined.set(from, to)
    }
  }
  const found = new Set([
    ...pending.flatMap(chatsOf),
    ...marked.map((row) => row.id),
    ...shells.map((shell) => shell.sessionID),
    ...(yield* deps.asked),
  ])
  yield* Effect.forEach(found, topOf, { discard: true })

  /** The part of everything found that `has` says, with the job rows and `!` commands in it. */
  const part = (input: {
    readonly has: Family["has"]
    readonly chats: ReadonlySet<SessionSchema.ID>
    readonly rows: ReadonlyArray<Job.Background>
    readonly shells: ReadonlyArray<Command>
    readonly settled: Effect.Effect<void>
  }): Family => {
    const own = (list: Effect.Effect<ReadonlyArray<SessionSchema.ID>>) =>
      Effect.flatMap(list, (found) => Effect.filter(found, input.has))
    const ids = new Set(input.rows.map((background) => background.notificationID))
    return {
      has: input.has,
      store: {
        ...store,
        listSuspended: () => own(store.listSuspended()),
        abandonSubtrees: (options) => store.abandonSubtrees({ ...options, within: input.chats }),
      },
      jobs: {
        ...RestartHold.letting(db, jobs),
        // The rows found at the start that are still there: one a chat adds while the sweep runs is no leftover.
        pendingBackground:
          ids.size === 0
            ? Effect.succeed([])
            : Effect.map(jobs.pendingBackground, (rows) => rows.filter((row) => ids.has(row.notificationID))),
      },
      ringing: (options) => own(SessionDoorbell.listRinging(db, options)),
      recoverShells: Effect.forEach(input.shells, (shell) => shell.recover, { discard: true }),
      settled: input.settled,
    }
  }

  const scripted = new Map<SessionSchema.ID, boolean>()
  /** Whether a script of the chat was cut off. One in the foreground has no job row, only its call. */
  const runsScript = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const cached = scripted.get(sessionID)
    if (cached !== undefined) return cached
    const runs =
      pending.some(({ recovery }) => recovery.kind === "codemode" && recovery.sessionID === sessionID) ||
      (yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(Effect.orElseSucceed(() => []))).some(
        (message) =>
          message.type === "assistant" &&
          message.content.some(
            (part) => part.type === "tool" && part.name === "execute" && part.state.status === "running",
          ),
      )
    scripted.set(sessionID, runs)
    return runs
  })

  /** What of the chat's folder taking it up waits for: its plugins too for what a script or a `!` command left. */
  const waitsFor = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    rows: ReadonlyArray<Job.Background>,
    commands: ReadonlyArray<Command>,
  ) {
    if (commands.some((shell) => shell.sessionID === sessionID)) return "plugins" as const
    if (yield* runsScript(sessionID)) return "plugins" as const
    const own = rows.filter((background) => workerOf(background) === sessionID)
    if (
      own.some(({ recovery, status }) =>
        recovery.kind === "subagent"
          ? // Its folder says how a subagent at rest, or a report naming work still running, is taken up.
            (recovery.outstanding?.length ?? 0) > 0 || (status === "running" && !claimed.has(sessionID))
          : recovery.kind !== "image",
      )
    )
      return "folder" as const
    const session = yield* store.get(sessionID)
    return session && (yield* mayRun(deps.runner, session)) ? ("folder" as const) : undefined
  })

  /** Whether the chat is an agent a script waits for, or works for one: only that script says if it lives on. */
  const worksForScript = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen = new Set<SessionSchema.ID>()
    let session = yield* store.get(sessionID)
    while (session && !seen.has(session.id)) {
      seen.add(session.id)
      const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
      if (marker) return marker.kind === "agent" && marker.closed !== true
      session = session.parentID ? yield* store.get(session.parentID) : undefined
    }
    return false
  })

  /** The chat that stands for all that are taken up together when a folder is late: a script's, or the chat itself. */
  const unitOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen = new Set<SessionSchema.ID>()
    let current = sessionID
    while (!seen.has(current)) {
      seen.add(current)
      const parentID: SessionSchema.ID | undefined = (yield* store.get(current))?.parentID
      if (!parentID || !((yield* runsScript(parentID)) || (yield* worksForScript(current)))) break
      current = parentID
    }
    return current
  })

  const takeUp = Effect.fnUntraced(function* (family: SessionSchema.ID, chats: ReadonlySet<SessionSchema.ID>) {
    const inFamily: Family["has"] = (sessionID) => Effect.map(topOf(sessionID), (top) => familyOf(top) === family)
    const rows = pending.filter((background) => chats.has(workerOf(background)))
    const commands = shells.filter((shell) => chats.has(shell.sessionID))
    const opening = new Map<SessionSchema.ID, Fiber.Fiber<unknown>>()
    for (const sessionID of chats) {
      const awaited = found.has(sessionID) ? yield* waitsFor(sessionID, rows, commands) : undefined
      const session = awaited && (yield* store.get(sessionID))
      if (!session) continue
      // What needs a folder that can't be opened finds that out itself.
      // One whose machine can't be reached is late until the machine answers: what runs there runs on.
      const open = MachineReach.opening(
        deps.machines,
        (awaited === "plugins" ? Plugin.awaitActivation : Effect.void).pipe(deps.instances.provide(session)),
      )
      opening.set(sessionID, yield* open.pipe(Effect.exit, Effect.forkChild))
    }
    yield* Effect.forEach(opening.values(), Fiber.await, { discard: true }).pipe(Effect.timeoutOption(PATIENCE))
    const unopened = new Set([...opening].flatMap(([id, fiber]) => (fiber.pollUnsafe() === undefined ? [id] : [])))
    const units = new Map<SessionSchema.ID, Set<SessionSchema.ID>>()
    if (unopened.size > 0) {
      yield* Effect.logWarning("chats wait for their folder after the restart; the others go on", {
        sessions: [...unopened],
      })
      for (const sessionID of chats) {
        const unit = yield* unitOf(sessionID)
        units.set(unit, (units.get(unit) ?? new Set<SessionSchema.ID>()).add(sessionID))
      }
    }
    const apart = [...units.values()].filter((unit) => !unit.isDisjointFrom(unopened))
    const late = new Set(apart.flatMap((unit) => [...unit]))
    yield* RestartHold.hold(
      db,
      late,
      rows.filter((background) => late.has(workerOf(background))),
    )
    return yield* all([
      recover(
        part({
          has: (sessionID) => (late.has(sessionID) ? Effect.succeed(false) : inFamily(sessionID)),
          chats: chats.difference(late),
          rows: rows.filter((background) => !late.has(workerOf(background))),
          shells: commands.filter((shell) => !late.has(shell.sessionID)),
          settled: Effect.void,
        }),
      ),
      ...apart.map((unit) =>
        Effect.forEach(unit, (id) => (opening.has(id) ? Fiber.await(opening.get(id)!) : Effect.void), {
          discard: true,
        }).pipe(
          Effect.andThen(
            recover(
              part({
                has: (id) => Effect.succeed(unit.has(id)),
                chats: unit,
                rows: rows.filter((background) => unit.has(workerOf(background))),
                shells: commands.filter((shell) => unit.has(shell.sessionID)),
                // Its commands and pictures are followed or told by then; its agents and scripts run again after.
                settled: Effect.andThen(
                  RestartHold.taken(
                    db,
                    rows.filter(
                      ({ recovery }) =>
                        recovery.kind !== "subagent" && recovery.kind !== "codemode" && unit.has(recovery.sessionID),
                    ),
                  ),
                  RestartHold.release(db, unit),
                ),
              }),
            ),
          ),
          Effect.onExit((exit) =>
            // A stop of the service took nothing up: the next start does.
            Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              ? Effect.void
              : RestartHold.release(db, unit).pipe(
                  Effect.andThen(
                    RestartHold.taken(
                      db,
                      rows.filter((background) => unit.has(workerOf(background))),
                    ),
                  ),
                  // Work that ended before this still counted as open when its end was looked at.
                  Effect.andThen(deps.recheck),
                ),
          ),
        ),
      ),
    ])
  })

  const families = Map.groupBy(tops.keys(), (id) => familyOf(tops.get(id)!))
  yield* all([...families].map(([family, chats]) => takeUp(family, new Set(chats))))
})

/** Runs all side by side to their end; then fails as the first that did. */
const all = (effects: ReadonlyArray<Effect.Effect<void>>) =>
  Effect.gen(function* () {
    const exits = yield* Effect.forEach(effects, Effect.exit, { concurrency: "unbounded" })
    const failed = exits.find(Exit.isFailure)
    if (failed) return yield* failed
  })

/**
 * Runs `settle` once `recovery` is through, or while it still waits for a folder: a mark left standing would make the
 * next start take chats that a crash cuts off meanwhile for ones that rested.
 */
export const settling = (recovery: Effect.Effect<void>, settle: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const early = yield* Effect.sleep(SETTLED_AFTER).pipe(
      Effect.andThen(settle),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* recovery.pipe(Effect.ensuring(Fiber.interrupt(early)))
    yield* settle
  })

/**
 * Whether a command of the chat may still run, asked of the tool runner: without one the chat's folder needn't open. A
 * machine's commands are known only once its folder is open.
 */
export const mayRun = Effect.fnUntraced(function* (
  runner: Pick<ShellRunner.Interface, "runners" | "runsFor">,
  session: SessionSchema.Info,
) {
  if (MachinePlacePath.isMachinePath(session.location.directory)) return true
  yield* runner.runners
  return yield* runner.runsFor(session.id)
})
