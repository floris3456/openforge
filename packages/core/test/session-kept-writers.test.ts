import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { StatementWaits } from "@opencode/core/database/statement-waits"
import { StepReads } from "@opencode/core/database/step-reads"
import type { StoreSwitch } from "@opencode/core/database/store-switch"
import type { StoreUnit } from "@opencode/core/database/store-unit"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MediaKeeper } from "@opencode/core/media/keeper"
import { MediaClearedTable } from "@opencode/core/media/sql"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionKept } from "@opencode/core/session/kept-history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Event } from "@opencode/schema/event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { PictureRemoved } from "@opencode/util/picture-removed"
import { and, eq, sql } from "drizzle-orm"
import { DateTime, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import path from "node:path"
import { promptLocationNode } from "./fixture/prompt-location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { useOwnThread } from "./fixture/own-thread"
import { it } from "./lib/effect"
import { waitUntil } from "./lib/eventually"
import { KeptHistory } from "./lib/kept-history"
import { globalProjectNode } from "./lib/project"

// A chat at work keeps the history it read (`SessionKept`). What it could get wrong unseen is a write that commits while
// its number looks known. So everything that writes messages or their parts does it here once by its own way, on a
// database in a file, with the chat's history kept before and held against a full read after. The two imports of version
// 1 are in v1-migration.test.ts; the kinds of events, one by one and in random order, in session-kept-history.test.ts.

const { changes, model, numbers, png, reply, seed, sessionID, step, whole } = KeptHistory

/** The chat's next step reads what a full read does. */
const expectWhole = Effect.fnUntraced(function* (db: Database.Interface["db"], id = sessionID) {
  const messages = yield* step(db, model, id)
  expect(messages).toEqual(yield* whole(db, model, id))
  return JSON.stringify(messages)
})

/** Runs `effect` on a service's bus, projectors and media keeper over a database file of its own. */
const onFile = <A, E>(effect: Effect.Effect<A, E, Bus.Service | Database.Service | KV.Service | MediaKeeper.Service>) =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("kept-writers-")).path
    return yield* effect.pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Database.node, Bus.node, SessionProjector.node, KV.node, MediaKeeper.node]),
          [
            Database.node.replace(Database.configured({ path: path.join(directory, "opencode.db") })),
            SessionContinuity.node.replace(SessionContinuity.noopLayer),
          ],
        ),
      ),
    )
  }).pipe(Effect.scoped)

/** `work` beside steps of the chat that read again and again; each kept window is checked as it is read. */
const besideSteps = <A, E, R>(
  db: Database.Interface["db"],
  ids: ReadonlyArray<Session.ID>,
  work: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const windows = SessionKept.checked.windows
    const state = { done: false }
    const reader = yield* Effect.gen(function* () {
      while (!state.done) {
        for (const id of ids) yield* step(db, model, id)
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
      }
    }).pipe(Effect.forkChild({ startImmediately: true }))
    const result = yield* work
    state.done = true
    yield* Fiber.join(reader)
    expect(SessionKept.checked.differed).toEqual([])
    return { result, windows: SessionKept.checked.windows - windows }
  })

describe("a chat's whole history that was not read lately", () => {
  useOwnThread(true)

  it.live(
    "keeps no statement waiting on the store's own thread, and holds what was stored right before",
    () =>
      onFile(
        Effect.gen(function* () {
          const db = yield* seed
          const client = db.$client as unknown as StoreSwitch.Client
          yield* waitUntil(Effect.sync(() => client.reader !== undefined))
          yield* reply("first")
          yield* db.run(sql`
            with recursive n(i) as (select 1 union all select i + 1 from n where i < 20000)
            insert into session_message (id, session_id, type, seq, time_created, time_updated, data)
            select 'msg_old_' || i, ${sessionID}, 'synthetic', -i, 1, 1,
              json_object('text', printf('%.1000c', 'x'), 'time', json_object('created', 1)) from n
          `)
          const units = (client as unknown as Record<symbol, StoreUnit.Runner>)[Symbol.for("@openforge/StoreUnit")]!
          // Messages of three chats that wait, each for what its own turn asks the database.
          const waits = [sessionID, "ses_statement", "ses_behind"].map((id) => {
            const watch = StatementWaits.watch(id, `msg_of_${id}`, Date.now(), Date.now())
            watch.handed = true
            return watch
          })
          const history = (id: string) =>
            StepReads.during(id, units.run({ name: "session.history.whole", args: [id, "latest"] }))
          const order: string[] = []
          const long = yield* history(sessionID).pipe(
            Effect.tap((found) => Effect.sync(() => order.push(found ? "history" : "none"))),
            Effect.forkChild({ startImmediately: true }),
          )
          const behind = yield* history("ses_behind").pipe(Effect.forkChild({ startImmediately: true }))
          yield* StepReads.during("ses_statement", db.get(sql`select 1`))
          order.push("statement")
          yield* Fiber.join(long)
          yield* Fiber.join(behind)
          expect(order).toEqual(["statement", "history"])
          const [own, statement, other] = waits.map((watch) => StatementWaits.take(watch).longest)
          waits.forEach(StatementWaits.unwatch)
          // The service's record names the read for the chat it is for and for one whose history waits behind it.
          for (const named of [own, other])
            expect(named).toMatchObject({ chat: sessionID, sql: expect.stringContaining("session_message") })
          expect(statement).toBeUndefined()

          for (let n = 0; n < 50; n++) {
            const id = Session.ID.make(`ses_kept_${n}`)
            yield* db.insert(SessionTable).values({
              id,
              project_id: Project.ID.global,
              slug: id,
              directory: "/project",
              title: id,
              version: "test",
            })
            yield* reply(`of_${n}`, id)
            expect((yield* whole(db, model, id)).map((message) => String(message.id))).toEqual([`msg_of_${n}`])
          }
        }),
      ),
    60_000,
  )
})

for (const store of ["the main thread", "the store thread"])
  describe(`events written on ${store}`, () => {
    useOwnThread(store === "the store thread")

    it.live("each kind of change", () =>
      onFile(
        Effect.gen(function* () {
          const db = yield* seed
          const list = changes(db, yield* Bus.Service, numbers(11))
          yield* SessionKept.during(
            db,
            sessionID,
            Effect.gen(function* () {
              yield* reply("first")
              for (const change of Object.values(list)) {
                yield* list["session.step.started"]!
                yield* list["session.tool.input.started"]!
                yield* step(db)
                yield* change
                yield* expectWhole(db)
              }
            }),
          )
        }),
      ),
    )

    it.live("changes in a random order beside the chat's steps", () =>
      onFile(
        Effect.gen(function* () {
          const db = yield* seed
          const random = numbers(12)
          const list = Object.entries(changes(db, yield* Bus.Service, random)).filter(
            ([kind]) => !/compaction|revert|moved|pictures/.test(kind),
          )
          yield* reply("first")
          yield* SessionKept.during(
            db,
            sessionID,
            Effect.gen(function* () {
              const beside = yield* besideSteps(
                db,
                [sessionID],
                Effect.gen(function* () {
                  for (let round = 0; round < 400; round++) {
                    yield* list[Math.floor(random() * list.length)]![1]
                    if (round % 4 === 0) yield* Effect.promise(() => new Promise<void>((done) => setImmediate(done)))
                  }
                }),
              )
              // Most steps took theirs from what is kept: else nothing was tried here.
              expect(beside.windows).toBeGreaterThan(50)
              yield* expectWhole(db)
            }),
          )
        }),
      ),
    )

    // The comparison itself: a history that isn't the database's any more, as a write nobody noted leaves it.
    it.live("a wrong history kept on purpose is caught by the step that reads it, beside other changes too", () =>
      onFile(
        Effect.gen(function* () {
          const db = yield* seed
          const bus = yield* Bus.Service
          yield* reply("first")
          yield* reply("second")
          const base = { sessionID, assistantMessageID: SessionMessage.ID.make("msg_second") }
          yield* SessionKept.during(
            db,
            sessionID,
            Effect.gen(function* () {
              yield* step(db)
              yield* step(db)
              expect(SessionKept.checked.differed).toEqual([])
              const behind = (text: string) =>
                db
                  .update(SessionPartTable)
                  .set({ data: { type: "text", text } as never })
                  .where(
                    and(
                      eq(SessionPartTable.message_id, SessionMessage.ID.make("msg_first")),
                      eq(SessionPartTable.ordinal, 0),
                    ),
                  )
                  .run()
              yield* behind("behind its back")
              // A step that takes its history from what is kept is caught, and only such a step.
              const caught = Effect.gen(function* () {
                const windows = SessionKept.checked.windows
                const exit = yield* Effect.exit(step(db))
                const taken = SessionKept.checked.windows - windows
                expect(SessionKept.checked.differed.splice(0)).toEqual(Array(taken).fill(sessionID))
                expect(exit._tag).toBe(taken > 0 ? "Failure" : "Success")
                if (taken > 0) expect(String(exit)).toContain("isn't the one the database holds")
                return taken > 0
              })
              expect(yield* caught).toBe(true)
              // Beside other changes a step often reads everything, and then keeps the right history: before each one
              // the wrong one is put there again.
              const turn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
              const state = { done: false }
              const beside = yield* Effect.gen(function* () {
                for (let round = 0; !state.done; round++) {
                  yield* bus.publish(SessionEvent.Text.Ended, { ...base, ordinal: 0, text: `beside ${round}` })
                  for (let index = 0; index < 5; index++) yield* turn
                }
              }).pipe(Effect.forkChild({ startImmediately: true }))
              const found = { caught: 0 }
              for (let round = 0; round < 200 && found.caught < 3; round++) {
                if (yield* caught) found.caught++
                yield* behind(`behind its back ${round}`)
                yield* turn
              }
              state.done = true
              yield* Fiber.join(beside)
              expect(found.caught).toBe(3)
            }),
          )
        }),
      ),
    )

    it.live("an event with a commit hook of its own, one replayed, and one replayed again", () =>
      onFile(
        Effect.gen(function* () {
          const db = yield* seed
          const bus = yield* Bus.Service
          yield* reply("first")
          yield* reply("second")
          const base = { sessionID, assistantMessageID: SessionMessage.ID.make("msg_first") }
          yield* SessionKept.during(
            db,
            sessionID,
            Effect.gen(function* () {
              yield* step(db)
              yield* bus.publish(
                SessionEvent.Text.Ended,
                { ...base, ordinal: 0, text: "with a hook" },
                { commit: () => Effect.void },
              )
              expect(yield* expectWhole(db)).toContain("with a hook")
              const seq = (yield* Bus.latestSequence(db, sessionID)) + 1
              const event = {
                id: Event.ID.create(),
                type: Bus.versionedType(SessionEvent.Text.Ended.type, 1),
                seq,
                aggregateID: sessionID,
                data: { ...base, ordinal: 0, text: "replayed" },
              }
              yield* bus.replay(event)
              expect(yield* expectWhole(db)).toContain("replayed")
              yield* bus.replay(event)
              yield* expectWhole(db)
            }),
          )
        }),
      ),
    )
  })

describe("writes without an event", () => {
  const DAY = 24 * 60 * 60 * 1000
  const cold = Session.ID.make("ses_kept_cold")

  // The keeper's thread writes on a connection of its own: nothing of it passes the service's.
  it.effect("the keeper removes one chat's pictures and moves another's to files, beside the steps of both", () =>
    onFile(
      Effect.gen(function* () {
        const db = yield* seed
        const keeper = yield* MediaKeeper.Service
        const kv = yield* KV.Service
        const now = Date.now() + 40 * DAY
        yield* TestClock.setTime(now)
        yield* db
          .insert(SessionTable)
          .values({
            id: cold,
            project_id: Project.ID.global,
            slug: "c",
            directory: "/project",
            title: "c",
            version: "t",
          })
          .run()
        // Pictures inline in their rows, as a database from before files holds them.
        const picture = (id: Session.ID, name: string) =>
          reply(name, id).pipe(
            Effect.andThen(
              db
                .update(SessionPartTable)
                .set({
                  data: {
                    type: "tool",
                    id: `call_${name}`,
                    name: "read",
                    executed: false,
                    state: {
                      status: "completed",
                      input: {},
                      content: [{ type: "file", mime: "image/png", uri: png }],
                    },
                    time: { created: 1, ran: 1, completed: 1 },
                  },
                })
                .where(
                  and(
                    eq(SessionPartTable.message_id, SessionMessage.ID.make(`msg_${name}`)),
                    eq(SessionPartTable.type, "tool"),
                  ),
                )
                .run(),
            ),
          )
        for (let index = 0; index < 20; index++) {
          yield* picture(cold, `cold_${index}`)
          yield* picture(sessionID, `warm_${index}`)
        }
        yield* db
          .update(SessionTable)
          .set({ time_updated: now - 31 * DAY })
          .where(eq(SessionTable.id, cold))
          .run()
        yield* db
          .update(SessionTable)
          .set({ time_updated: now - DAY })
          .where(eq(SessionTable.id, sessionID))
          .run()
        yield* SessionKept.during(
          db,
          cold,
          SessionKept.during(
            db,
            sessionID,
            Effect.gen(function* () {
              expect(yield* step(db, model, cold)).toHaveLength(20)
              expect(yield* step(db)).toHaveLength(20)
              expect(SessionKept.held(db).chats).toBe(2)
              yield* besideSteps(
                db,
                [cold, sessionID],
                Effect.gen(function* () {
                  const running = yield* keeper.run.pipe(Effect.forkChild({ startImmediately: true }))
                  yield* waitUntil(kv.get(MediaKeeper.MOVED).pipe(Effect.map((value) => value !== undefined)))
                  yield* Fiber.interrupt(running)
                }),
              )
              expect((yield* db.select().from(MediaClearedTable).all()).map((row) => row.session_id)).toEqual([cold])
              const removed = yield* expectWhole(db, cold)
              expect(removed).toContain(PictureRemoved.text)
              expect(removed).not.toContain("data:image/png")
              expect(yield* expectWhole(db)).toContain("data:image/png")
              const texts = (yield* db.select().from(SessionPartTable).all()).map((row) => JSON.stringify(row.data))
              expect(texts.filter((text) => text.includes("data:image/png"))).toEqual([])
            }),
          ),
        )
      }),
    ),
  )
})

describe("a chat deleted, imported and forked", () => {
  const location = Location.Ref.make({ directory: AbsolutePath.make("/project") })
  const layer = AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, Session.node, SessionTransfer.node]),
    [
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  )

  it.effect("one imported under the same id at the same number is read whole", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessions = yield* Session.Service
      const transfer = yield* SessionTransfer.Service
      const info = yield* sessions.create({ location })
      yield* reply("first", info.id)
      yield* SessionKept.during(
        db,
        info.id,
        Effect.gen(function* () {
          yield* step(db, model, info.id)
          expect(SessionKept.held(db).chats).toBe(1)
          const number = yield* Bus.latestSequence(db, info.id)
          yield* sessions.remove(info.id)
          yield* transfer.import({
            location,
            data: {
              info,
              messages: Array.from({ length: number }, (_, index) => ({
                id: SessionMessage.ID.make(`msg_imported_${index}`),
                type: "user" as const,
                text: `imported ${index}`,
                time: { created: DateTime.makeUnsafe(index) },
              })),
            },
          })
          expect(yield* Bus.latestSequence(db, info.id)).toBe(number)
          expect(yield* expectWhole(db, info.id)).toContain("imported 0")
        }),
      )
    }).pipe(Effect.provide(layer)),
  )

  it.effect("one made again under the same id starts without what the old one held", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessions = yield* Session.Service
      const info = yield* sessions.create({ location })
      yield* reply("first", info.id)
      yield* SessionKept.during(
        db,
        info.id,
        Effect.gen(function* () {
          yield* step(db, model, info.id)
          expect(SessionKept.held(db).chats).toBe(1)
          yield* sessions.remove(info.id)
          yield* sessions.create({ id: info.id, location })
          expect(yield* expectWhole(db, info.id)).not.toContain("text of first")
        }),
      )
    }).pipe(Effect.provide(layer)),
  )

  it.effect("a fork reads its copy, and its parent's steps go on", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ location })
      yield* reply("first", parent.id)
      yield* reply("second", parent.id)
      yield* SessionKept.during(
        db,
        parent.id,
        Effect.gen(function* () {
          yield* step(db, model, parent.id)
          const fork = yield* sessions.fork({ sessionID: parent.id })
          yield* SessionKept.during(
            db,
            fork.id,
            Effect.gen(function* () {
              expect(yield* expectWhole(db, fork.id)).toContain("text of second")
              yield* reply("third", fork.id)
              expect(yield* expectWhole(db, fork.id)).toContain("text of third")
              yield* reply("fourth", parent.id)
              expect(yield* expectWhole(db, parent.id)).not.toContain("text of third")
            }),
          )
        }),
      )
    }).pipe(Effect.provide(layer)),
  )
})
