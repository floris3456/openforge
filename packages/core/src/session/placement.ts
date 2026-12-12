export * as SessionPlacement from "./placement.js"

import path from "path"
import { and, eq, isNull, like, sql } from "drizzle-orm"
import { Effect, Layer, Queue } from "effect"
import { Worktree } from "@opencode/schema/worktree"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { MachinePlace } from "../machine/place.js"
import { MachinePlacePath } from "../machine/place-path.js"
import type { Project } from "../project.js"
import { ProjectTable } from "../project/sql.js"
import { AbsolutePath, RelativePath } from "../schema.js"
import { MachineFolderUnavailableError } from "./error.js"
import { SessionTable } from "./sql.js"

/**
 * The project a chat in `location` is stored under, and its subpath in it. openforge: a folder on a machine
 * (`devbox:/root/x`) takes the project its Location has, worked out on the machine as the Location does it, which the
 * TUI lists the folder's chats by; this computer's lookup would take the path for a folder of its own under the
 * service's working folder. A folder the machine hasn't, or a machine that can't be reached, fails with
 * `MachineFolderUnavailableError`.
 */
export const resolve = Effect.fnUntraced(function* (
  services: { readonly projects: Project.Interface; readonly places: MachinePlace.Interface },
  location: Location.Ref,
) {
  const place = MachinePlacePath.parse(location.directory)
  if (place) {
    const unavailable = (reason: "missing" | "unreachable", detail?: string) =>
      new MachineFolderUnavailableError({ directory: location.directory, machine: place.machine, reason, detail })
    const placed = yield* services.places
      .resolve(Environment.ID.make(place.machine), place.path)
      .pipe(Effect.mapError((error) => unavailable("unreachable", error.reason)))
    if (!placed) return yield* unavailable("missing")
    return {
      projectID: placed.project.id,
      subpath: RelativePath.make(path.posix.relative(placed.project.directory, placed.directory)),
    }
  }
  const project = yield* services.projects.resolve(location.directory)
  return {
    projectID: project.id,
    subpath: RelativePath.make(path.relative(project.directory, location.directory).replaceAll("\\", "/")),
  }
})

/**
 * The chats in folders on `machine` (on any machine when omitted) that releases before `resolve` stored under a
 * project made up from their path: this computer's lookup took `devbox:/root/x` for a folder under the service's
 * working folder, so their project's folder and their subpath in it end in `/devbox:/root/x`. That made-up project is
 * `<working folder>/devbox:/root/x`, or the working folder's repository when it is in one. One row per folder and
 * project, with how many chats it has.
 */
export const misplaced = (db: Database.Interface["db"], machine?: string) =>
  db
    .select({
      directory: SessionTable.directory,
      projectID: SessionTable.project_id,
      sessions: sql<number>`count(*)`,
    })
    .from(SessionTable)
    .innerJoin(ProjectTable, eq(ProjectTable.id, SessionTable.project_id))
    .where(
      and(
        isNull(SessionTable.workspace_id),
        like(SessionTable.directory, `${machine ?? "%"}:/%`),
        sql`substr(case when coalesce(${SessionTable.path}, '') = '' then ${ProjectTable.worktree} else ${ProjectTable.worktree} || '/' || ${SessionTable.path} end, -length(${SessionTable.directory}) - 1) = '/' || ${SessionTable.directory}`,
      ),
    )
    .groupBy(SessionTable.directory, SessionTable.project_id)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) =>
        rows.filter((row) => {
          const place = MachinePlacePath.parse(row.directory)
          return place !== undefined && (machine === undefined || place.machine === machine)
        }),
      ),
    )

/**
 * openforge: gives the chats `misplaced` finds their folder's project on the machine, as its Location has it, once the
 * machine is reached: when a folder on it is opened. A start with none (every start after the one that repaired them)
 * costs one query. Each made-up project and folder gets one durable `worktree.resolved`, whose projection re-homes them
 * as when a local folder gets a new identity: they stay in their folder, get no message and no new activity. A machine
 * that can't be reached is tried again when a folder on it is opened next; a folder that is gone keeps its chats.
 */
export const repairNode = makeGlobalNode({
  name: "session-machine-project-repair",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const places = yield* MachinePlace.Service
      const locations = yield* LocationServiceMap.Service
      const onBoot = locations.onBoot
      if (!onBoot) return
      const pending = new Set<string>()
      const reached = yield* Queue.unbounded<string>()
      const wake = (ref: Location.Ref) => {
        const machine = MachinePlacePath.parse(ref.directory)?.machine
        if (machine && pending.has(machine)) Queue.offerUnsafe(reached, machine)
      }
      const unwatch = onBoot(wake)
      yield* Effect.addFinalizer(() => Effect.sync(unwatch))

      const repair = Effect.fnUntraced(function* (machine: string) {
        const found = yield* Effect.forEach(yield* misplaced(db, machine), (stray) =>
          places
            .resolve(Environment.ID.make(machine), MachinePlacePath.parse(stray.directory)!.path)
            .pipe(Effect.map((resolved) => ({ stray, resolved }))),
        )
        const gone = found.filter((item) => !item.resolved).map((item) => item.stray)
        if (gone.length) yield* Effect.logWarning("chats in folders gone from a machine keep their project", { gone })
        const placed = found.flatMap((item) =>
          item.resolved
            ? [
                {
                  projectID: item.resolved.project.id,
                  directory: AbsolutePath.make(MachinePlacePath.format(machine, item.resolved.project.directory)),
                  previous: item.stray.projectID,
                  sessions: item.stray.sessions,
                },
              ]
            : [],
        )
        // The deepest project folders first: a chat in a nested repository goes to its own project before the
        // enclosing folder's event takes the made-up project's other chats there.
        const moves = [
          ...Map.groupBy(placed, (move) => [move.projectID, move.directory, move.previous].join("\u0000")).values(),
        ]
          .map((same) => ({ ...same[0]!, sessions: same.reduce((sum, move) => sum + move.sessions, 0) }))
          .toSorted((a, b) => b.directory.length - a.directory.length)
        yield* Effect.forEach(
          moves,
          (move) =>
            bus
              .publish(Worktree.Event.Resolved, {
                projectID: move.projectID,
                directory: move.directory,
                previous: move.previous,
              })
              .pipe(Effect.andThen(Effect.logInfo("chats on a machine given their folder's project", move))),
          { discard: true },
        )
      })

      yield* Effect.gen(function* () {
        for (const stray of yield* misplaced(db)) pending.add(MachinePlacePath.parse(stray.directory)!.machine)
        if (pending.size === 0) return unwatch()
        // A folder opened before the query ended was not seen by `wake`.
        for (const ref of yield* locations.keys) wake(ref)
        while (pending.size > 0) {
          const machine = yield* Queue.take(reached)
          if (!pending.has(machine)) continue
          const done = yield* repair(machine).pipe(
            Effect.as(true),
            Effect.catchTag("Machine.Unreachable", () => Effect.succeed(false)),
          )
          if (done) pending.delete(machine)
        }
        unwatch()
      }).pipe(
        Effect.ignoreCause({ log: "Error", message: "Repair of chats stored under a made-up project failed" }),
        Effect.forkScoped,
      )
    }),
  ),
  deps: [Database.node, Bus.node, MachinePlace.node, LocationServiceMap.node],
})
