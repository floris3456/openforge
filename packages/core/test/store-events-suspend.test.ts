import path from "node:path"
import { Database as SqliteDatabase } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { Event } from "@opencode/schema/event"
import { Bus } from "@opencode/core/bus"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { Database } from "@opencode/core/database/database"
import { load } from "@opencode/core/database/store-events"
import { VALUES } from "@opencode/core/database/store-protocol"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// An event sent whole to the store thread whose transaction can't finish at once (a picture's file is written there,
// which waits) is declined and runs on the main thread. Its abandoned run must touch the store no more: its later
// statements, or the ROLLBACK of its transaction, would land in another transaction on the thread's connection (19 Dec
// 2026: a queued picture's blob row undone on the loaded 5090, read back as "media unavailable").

const sessionID = Session.ID.make("ses_store_events_suspend")
// A picture's bytes need not be a real picture here: only their file is written.
const png = Buffer.from("the bytes of a picture, written to its file").toString("base64")

/** A store file with the service's schema and one chat, closed again. */
const storeFile = Effect.gen(function* () {
  const directory = (yield* tmpdirScoped("store-events-suspend-")).path
  const file = path.join(directory, "opencode.db")
  yield* Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "s", directory: "/project", version: "test" })
      .run()
      .pipe(Effect.orDie)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Database.node]), [
        Global.node.replace(
          Global.layerWith({
            data: directory,
            cache: directory,
            config: directory,
            state: directory,
            tmp: directory,
            bin: directory,
            log: directory,
            repos: directory,
          }),
        ),
        Database.node.replace(Database.configured({ path: file })),
      ]),
    ),
    Effect.scoped,
  )
  return file
})

/** How many session projectors an event type has, as the store thread counts them. */
const projectorsOf = (definition: Event.Definition) =>
  Effect.gen(function* () {
    const counted = new Map<string, number>()
    const bus = {
      project: (event: Event.Definition) =>
        Effect.sync(() => {
          const key = event.durable ? Event.versionedType(event.type, event.durable.version) : event.type
          counted.set(key, (counted.get(key) ?? 0) + 1)
        }),
      subscribe: () => Stream.never,
    } as unknown as Bus.Interface
    yield* Layer.build(
      SessionProjector.layer.pipe(
        Layer.provide(Layer.succeed(CodeModeRepl.Service, {} as never)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(Database.Service, { db: undefined } as unknown as Database.Interface)),
      ),
    ).pipe(Effect.scoped, Effect.ignore)
    return counted.get(Event.versionedType(definition.type, definition.durable!.version)) ?? 0
  })

it.live("an event declined because its transaction waits touches the store no more once declined", () =>
  Effect.gen(function* () {
    const file = yield* storeFile
    const connection = new SqliteDatabase(file)
    yield* Effect.addFinalizer(() => Effect.sync(() => connection.close()))
    const state = { declined: false, after: [] as string[] }
    const events = yield* Effect.promise(() =>
      load(connection, file, (sql, params, flags) => {
        if (state.declined) state.after.push(sql)
        const statement = connection.prepare(sql)
        return (
          flags & VALUES ? statement.values(...(params as never[])) : statement.all(...(params as never[]))
        ) as Array<unknown>
      }),
    )
    const inboxID = SessionMessage.ID.create()
    const answer = events.run([
      {
        type: Event.versionedType(SessionEvent.InboxEnqueued.type, SessionEvent.InboxEnqueued.durable!.version),
        id: Event.ID.create(),
        created: Date.now(),
        data: Schema.encodeUnknownSync(SessionEvent.InboxEnqueued.data)({
          sessionID,
          inboxID,
          item: {
            type: "user",
            payload: {
              text: "Look",
              files: [{ data: png, mime: "image/png", source: { type: "inline" }, name: "a.png" }],
            },
            delivery: "queue",
          },
        }),
        aggregateID: sessionID,
        persist: true,
        projectors: yield* projectorsOf(SessionEvent.InboxEnqueued),
      },
    ])
    state.declined = true
    // Declined: nothing of it committed, and the main thread runs it.
    expect(answer).toEqual([[], false])
    expect(connection.inTransaction).toBe(false)
    // The picture's file is written by now; whatever its abandoned run would do next, it would have done.
    yield* Effect.sleep("500 millis")
    expect(state.after).toEqual([])
    expect(connection.query("SELECT count(*) AS n FROM session_inbox").get()).toEqual({ n: 0 })
  }),
)
