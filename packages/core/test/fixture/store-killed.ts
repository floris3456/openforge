import { writeSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { OwnThread } from "@opencode/core/database/own-thread"
import { StepReads } from "@opencode/core/database/step-reads"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"

// Runs turns on a store file with its thread and tells the number of each event it was answered, until it kills itself
// while the next ones are under way (store-events.test.ts).
OwnThread.start.on = true
const directory = process.argv[2]!
// With "switching" its store moves between its own thread and this one all the while, a few times before the kill.
const switching = process.argv[3] === "switching"
const sessionID = Session.ID.make("ses_store_events")

await Effect.runPromise(
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "test",
        directory: "/project",
        title: "test",
        version: "test",
      })
      .run()
    const read = db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
    const store = OwnThread.of(db.$client)!
    let moves = 0
    if (switching)
      yield* Effect.forkChild(
        Effect.gen(function* () {
          while (true) {
            yield* store.use(!store.on())
            writeSync(1, `on ${store.on()}\n`)
            moves++
          }
        }),
      )
    let killing: Timer | undefined
    while (true) {
      const [, last] = yield* StepReads.during(
        sessionID,
        bus
          .publishAll([
            [SessionEvent.Renamed, { sessionID, title: "again" }],
            [SessionEvent.Renamed, { sessionID, title: "and again" }],
          ])
          .pipe(Effect.tap(() => read)),
      )
      // The log goes to the same output.
      writeSync(1, `told ${last.durable.seq}\n`)
      if (!killing && (!switching || moves >= 8))
        killing = setTimeout(() => process.kill(process.pid, "SIGKILL"), switching ? 100 : 300)
      // The timer that kills it gets its turn.
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
    }
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
        Database.node.replace(Database.configured({ path: path.join(directory, "opencode.db") })),
      ]),
    ),
  ),
)
