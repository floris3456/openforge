import { mkdir, utimes, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigGlobal } from "@opencode/core/config/global"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ImageTable } from "@opencode/core/image/sql"
import { KV } from "@opencode/core/kv"
import { MediaExpiry } from "@opencode/core/media/expiry"
import { MediaFiles } from "@opencode/core/media/files"
import type { MediaGate } from "@opencode/core/media/gate"
import { MediaKeeper } from "@opencode/core/media/keeper"
import { MediaClearedTable } from "@opencode/core/media/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import {
  LegacyBlobRefTable,
  LegacyBlobTable,
  SessionInboxTable,
  SessionMessageTable,
  SessionTable,
} from "@opencode/core/session/sql"
import { Document, type Entry, Event, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { PictureRemoved } from "@opencode/util/picture-removed"
import { useOwnThread } from "./fixture/own-thread"
import { tmpdirScoped } from "./fixture/tmpdir"
import { waitUntil } from "./lib/eventually"
import { testEffect } from "./lib/effect"

// Whose pictures go, and that nothing else does (the workspace's task tj7kntwz5n9a): what goes doesn't come back.

// As a service has it.
useOwnThread(true)

const it = testEffect(Layer.empty)
const DAY = 24 * 60 * 60 * 1000
const parent = Session.ID.make("ses_expiry_parent")
const ORDER = "You are a subagent spawned by another session.\nmodel a lamp"

/** What the global config holds and couldn't read, and what runs before each chat of the keeper's rounds. */
const service = {
  entries: [] as Entry[],
  refused: [] as Config.Refused[],
  before: Effect.void as Effect.Effect<void>,
}
const decodeInfo = Schema.decodeUnknownSync(Info)
const document = (info: unknown) => new Document({ type: "document", info: decodeInfo(info) })
const days = (subagent_picture_days: number) => [document({ media: { subagent_picture_days } })]

const layer = (file: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, KV.node, MediaKeeper.node]), [
    ConfigGlobal.node.replace(
      Layer.effect(
        ConfigGlobal.Service,
        Effect.map(Config.Service, (config) => ({
          ...config,
          entries: () => Effect.sync(() => service.entries),
          refused: () => Effect.sync(() => service.refused),
        })),
      ).pipe(Layer.provide(Config.testLayer())),
    ),
    Database.node.replace(Database.configured({ path: file })),
    SessionContinuity.node.replace(
      Layer.effect(
        SessionContinuity.Service,
        Effect.map(SessionContinuity.Service, (continuity) => ({
          ...continuity,
          awaitOpen: Effect.suspend(() => service.before),
        })),
      ).pipe(Layer.provide(SessionContinuity.noopLayer)),
    ),
  ])

const withDatabase = <A, E>(
  body: (folder: string) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layer>>>,
  memory = false,
) =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-media-expiry-")).path
    const program = Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      return yield* body(path.join(dir, "media"))
    })
    return yield* program.pipe(Effect.provide(layer(memory ? ":memory:" : path.join(dir, "opencode.db"))))
  }).pipe(Effect.ensuring(Effect.sync(() => Object.assign(service, { entries: [], refused: [], before: Effect.void }))))

const chat = Effect.fnUntraced(function* (id: string, updated: number, of: string | null = parent) {
  const db = (yield* Database.Service).db
  yield* db
    .insert(SessionTable)
    .values({
      id: Session.ID.make(id),
      parent_id: of === null ? null : Session.ID.make(of),
      project_id: Project.ID.global,
      slug: id,
      directory: "/project",
      title: id,
      version: "t",
      time_updated: updated,
    })
    .run()
    .pipe(Effect.orDie)
})

const hashOf = (name: string) => createHash("sha256").update(name).digest("hex")

/** A message of the chat, with a picture `name` whose file is there. */
const message = Effect.fnUntraced(function* (
  id: string,
  seq: number,
  input: { type?: "user" | "synthetic" | "skill" | "shell"; text?: string; sender?: string; picture?: string },
) {
  const db = (yield* Database.Service).db
  const folder = MediaFiles.folder(db)
  const messageID = SessionMessage.ID.make(`msg_${id}_${seq}`)
  const data = {
    text: input.text ?? "",
    ...(input.sender && { metadata: { openforge_sender: input.sender } }),
    ...(input.picture && {
      files: [{ uri: `media:${hashOf(input.picture)}`, mime: "image/png", source: { type: "inline" } }],
    }),
    time: { created: seq },
  }
  yield* db
    .insert(SessionMessageTable)
    .values({
      id: messageID,
      session_id: Session.ID.make(id),
      type: input.type ?? "user",
      seq,
      time_created: seq,
      time_updated: seq,
      data: data as never,
    })
    .run()
    .pipe(Effect.orDie)
  if (!input.picture) return
  const hash = hashOf(input.picture)
  yield* db
    .insert(LegacyBlobTable)
    .values({ hash, mime: "image/png", bytes: 1, data: Buffer.alloc(0), time_created: 1 })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(LegacyBlobRefTable)
    .values({ session_id: Session.ID.make(id), message_id: messageID, hash, seq })
    .run()
    .pipe(Effect.orDie)
  if (!folder) return
  yield* Effect.promise(async () => {
    const file = MediaFiles.file(folder, hash)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "x")
    await utimes(file, 1, 1)
  })
})

const cleared = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  return (yield* db.select({ id: MediaClearedTable.session_id }).from(MediaClearedTable).all().pipe(Effect.orDie))
    .map((row) => String(row.id))
    .toSorted()
})

/** The pictures the database's messages name, and those whose file is there. */
const pictures = Effect.fnUntraced(function* (folder: string, names: readonly string[]) {
  const db = (yield* Database.Service).db
  const rows = JSON.stringify(yield* db.select().from(SessionMessageTable).all().pipe(Effect.orDie))
  const files = new Set((yield* Effect.promise(() => MediaFiles.list(folder))).hashes)
  return {
    named: names.filter((name) => rows.includes(hashOf(name))),
    files: names.filter((name) => files.has(hashOf(name))),
  }
})

const wake = Effect.fnUntraced(function* (id: string, at: number) {
  const db = (yield* Database.Service).db
  yield* db
    .update(SessionTable)
    .set({ time_updated: at })
    .where(eq(SessionTable.id, Session.ID.make(id)))
    .run()
    .pipe(Effect.orDie)
})

const moved = Effect.gen(function* () {
  return (yield* (yield* KV.Service).get(MediaKeeper.MOVED)) !== undefined
})

const free: MediaGate.Interface = { between: Effect.void, write: (effect) => effect }

describe("MediaExpiry", () => {
  it.live("a chat that wakes up while a round runs keeps every picture it still has", () =>
    withDatabase((folder) =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const now = Date.now()
        yield* chat("ses_woken_at_work", now - 40 * DAY)
        yield* chat("ses_woken_before", now - 40 * DAY)
        yield* chat("ses_asleep", now - 40 * DAY)
        for (const id of ["ses_woken_at_work", "ses_woken_before", "ses_asleep"])
          for (const seq of [1, 2, 3]) yield* message(id, seq, { text: ORDER, picture: `${id} ${seq}` })
        yield* db
          .insert(ImageTable)
          .values({
            session_id: Session.ID.make("ses_woken_at_work"),
            number: 1,
            hash: hashOf("original"),
            name: "o",
            width: 1,
            height: 1,
            shown_width: 1,
            shown_height: 1,
          })
          .run()
          .pipe(Effect.orDie)
        const services = yield* Effect.context<Database.Service>()
        const seen = { chats: 0, writes: 0 }
        yield* MediaExpiry.run(db, folder, now, {
          // The second chat of the list wakes up before its turn, the first between two of its writes.
          between: Effect.suspend(() =>
            ++seen.chats === 1 ? wake("ses_woken_before", now).pipe(Effect.provide(services)) : Effect.void,
          ),
          write: (effect) =>
            Effect.suspend(() => {
              const write = ++seen.writes
              return write === 2
                ? wake("ses_woken_at_work", now).pipe(Effect.provide(services), Effect.andThen(effect))
                : effect
            }),
        })

        const names = ["ses_woken_at_work", "ses_woken_before", "ses_asleep"].flatMap((id) =>
          [1, 2, 3].map((seq) => `${id} ${seq}`),
        )
        const kept = names.slice(1, 6)
        expect(yield* pictures(folder, names)).toEqual({ named: kept, files: kept })
        expect(yield* cleared).toEqual(["ses_asleep"])
        expect(yield* db.select({ hash: ImageTable.hash }).from(ImageTable).all().pipe(Effect.orDie)).toEqual([
          { hash: hashOf("original") },
        ])
      }),
    ),
  )

  it.live("a subagent's chat in which a person may have written keeps its pictures for the 30 days", () =>
    withDatabase((folder) =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const now = Date.now()
        const his: Record<string, Parameters<typeof message>[2]> = {
          marked: { text: "and a taller one", sender: "person" },
          // Before 0.0.161 no message said who sent it.
          unmarked: { text: "and a taller one" },
          unknown: { type: "synthetic", text: "an answer", sender: "unknown" },
          command: { type: "shell" },
          skill: { type: "skill" },
        }
        const agents: Record<string, Parameters<typeof message>[2]> = {
          order: { text: ORDER },
          follow_up: { text: "go on", sender: "agent" },
          job: { text: "go on", sender: "script" },
          notice: { type: "synthetic", text: "a command ended" },
        }
        for (const [name, input] of Object.entries({ ...his, ...agents })) {
          yield* chat(`ses_${name}`, now - 8 * DAY)
          yield* message(`ses_${name}`, 1, { text: ORDER, picture: name })
          yield* message(`ses_${name}`, 2, input)
        }
        yield* chat("ses_queued", now - 8 * DAY)
        yield* message("ses_queued", 1, { text: ORDER, picture: "queued" })
        yield* db
          .insert(SessionInboxTable)
          .values({
            id: SessionMessage.ID.make("msg_queued"),
            session_id: Session.ID.make("ses_queued"),
            type: "user",
            payload: { text: "later", metadata: { openforge_sender: "person" } },
            delivery: "queue",
            enqueued_seq: 4,
            time_created: 4,
          })
          .run()
          .pipe(Effect.orDie)

        // One that changed since a round kept it is read again.
        const known = new Map([[Session.ID.make("ses_order"), now - 9 * DAY]])
        const { next, persons } = yield* MediaExpiry.run(db, folder, now, free, 7 * DAY, known)

        const kept = [...Object.keys(his), "queued"]
        const names = [...kept, ...Object.keys(agents)]
        expect(yield* pictures(folder, names)).toEqual({ named: kept, files: kept })
        expect(yield* cleared).toEqual(
          Object.keys(agents)
            .map((name) => `ses_${name}`)
            .toSorted(),
        )
        // They are next, at their 30 days, and then they go, though the round before kept them.
        expect(next).toBe(now + 22 * DAY)
        expect([...persons.keys()].toSorted()).toEqual(kept.map((name) => Session.ID.make(`ses_${name}`)).toSorted())
        yield* MediaExpiry.run(db, folder, now + 22 * DAY + 1, free, 7 * DAY, persons)
        expect(yield* pictures(folder, names)).toEqual({ named: [], files: [] })
      }),
    ),
  )

  it.live("a chat without a parent keeps its pictures for 30 days whatever the subagents' days are", () =>
    withDatabase((folder) =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const now = Date.now()
        yield* chat(parent, now - 29 * DAY, null)
        yield* message(parent, 1, { text: "hello", sender: "agent", picture: "shared" })
        yield* chat("ses_sub", now - 29 * DAY)
        yield* message("ses_sub", 1, { text: ORDER, picture: "own" })
        yield* message("ses_sub", 2, { text: "look", sender: "agent", picture: "shared" })

        yield* MediaExpiry.run(db, folder, now, free, DAY)

        expect(yield* cleared).toEqual(["ses_sub"])
        // The picture both show stays, as the parent still names it.
        expect((yield* pictures(folder, ["shared", "own"])).files).toEqual(["shared"])
      }),
    ),
  )
})

describe("MediaKeeper", () => {
  for (const memory of [false, true])
    it.live(
      `a changed setting ends the round under way before its next chat, ${memory ? "on the service's thread" : "on the worker"}`,
      () =>
        withDatabase(
          () =>
            Effect.gen(function* () {
              const bus = yield* Bus.Service
              const keeper = yield* MediaKeeper.Service
              const now = Date.now()
              for (let index = 0; index < 20; index++) {
                yield* chat(`ses_sub_${index}`, now - 8 * DAY)
                yield* message(`ses_sub_${index}`, 1, { text: ORDER, picture: `sub ${index}` })
              }
              service.entries = days(1)
              const seen = { chats: 0 }
              // Before the third chat somebody puts the days back.
              service.before = Effect.suspend(() => {
                if (++seen.chats !== 3) return Effect.void
                service.entries = days(30)
                return bus.publish(Event.Updated, {}).pipe(Effect.asVoid)
              })

              const running = yield* keeper.run.pipe(Effect.forkChild({ startImmediately: true }))
              yield* waitUntil(memory ? Effect.sync(() => seen.chats >= 3) : moved)
              yield* Effect.sleep("300 millis")
              expect((yield* cleared).length).toBe(2)

              // Lower again, and the rest goes.
              service.entries = days(7)
              yield* bus.publish(Event.Updated, {})
              yield* waitUntil(cleared.pipe(Effect.map((ids) => ids.length === 20)))
              yield* Fiber.interrupt(running)
            }),
          memory,
        ),
    )

  for (const memory of [false, true])
    it.live(
      `a chat kept as a person may have written in it isn't read again each round, ${memory ? "on the service's thread" : "on the worker"}`,
      () =>
        withDatabase(
          () =>
            Effect.gen(function* () {
              const keeper = yield* MediaKeeper.Service
              const now = Date.now()
              yield* chat("ses_his", now - 8 * DAY)
              yield* message("ses_his", 1, { text: "and a taller one", sender: "person", picture: "his" })
              service.entries = days(7)
              const seen = { asked: 0 }
              service.before = Effect.sync(() => void seen.asked++)

              const running = yield* keeper.run.pipe(Effect.forkChild({ startImmediately: true }))
              yield* waitUntil(memory ? Effect.sync(() => seen.asked === 1) : moved)
              yield* Effect.sleep("300 millis")
              seen.asked = 0
              // Other days start the next round, with one more chat to go.
              yield* chat("ses_next", now - 9 * DAY)
              service.entries = days(6)
              yield* (yield* Bus.Service).publish(Event.Updated, {})
              yield* waitUntil(cleared.pipe(Effect.map((ids) => ids.length > 0)))
              yield* Fiber.interrupt(running)

              expect(yield* cleared).toEqual(["ses_next"])
              // Once before the round, and once before the chat that was due.
              expect(seen.asked).toBe(2)
            }),
          memory,
        ),
    )

  it.effect("subagents' chats keep their pictures while the setting can't be read, and others go as ever", () =>
    withDatabase(() =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const keeper = yield* MediaKeeper.Service
        const now = Date.now() + 100 * DAY
        yield* TestClock.setTime(now)
        yield* chat("ses_sub", now - 40 * DAY)
        yield* message("ses_sub", 1, { text: ORDER, picture: "sub" })
        yield* chat("ses_own", now - 40 * DAY, null)

        service.refused = [{ source: "/config/opencode.jsonc", path: ["$"] }]
        const running = yield* keeper.run.pipe(Effect.forkChild({ startImmediately: true }))
        yield* waitUntil(moved)
        expect(yield* cleared).toEqual(["ses_own"])

        // A wrong value of its own holds them too; one of another setting doesn't.
        const set = Effect.fnUntraced(function* (refused: readonly string[], info: unknown) {
          service.refused = [{ source: "/config/opencode.jsonc", path: refused }]
          service.entries = [document({ media: { subagent_picture_days: 60 } }), document(info)]
          yield* bus.publish(Event.Updated, {})
        })
        yield* set(["media", "subagent_picture_days"], {})
        yield* TestClock.adjust(DAY)
        expect(yield* cleared).toEqual(["ses_own"])
        // A later document that sets another part of `media` leaves the days as they are.
        yield* set(["media", "image"], { media: { image: { optimize: true } } })
        yield* Effect.promise(() => Bun.sleep(100))
        expect(yield* cleared).toEqual(["ses_own"])
        yield* TestClock.adjust(19 * DAY + 1)
        yield* waitUntil(cleared.pipe(Effect.map((ids) => ids.length === 2)))
        yield* Fiber.interrupt(running)
      }),
    ),
  )

  // The store's thread may still run what the service sent it before the worker got the database: a slow write among that
  // locks it for longer than the worker waits, here 50 ms, and the round would end there.
  it.live("goes on while the service writes slowly on the store's own thread", () => {
    const busy = process.env.OPENFORGE_MEDIA_WORKER_BUSY_MS
    process.env.OPENFORGE_MEDIA_WORKER_BUSY_MS = "50"
    return withDatabase(() =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const keeper = yield* MediaKeeper.Service
        const ids = Array.from({ length: 5 }, (_, index) => `ses_sub_${index}`)
        for (const id of ids) {
          yield* chat(id, Date.now() - 40 * DAY)
          yield* message(id, 1, { text: ORDER, picture: id })
        }
        yield* db.run(sql`CREATE TABLE service_writes (n INTEGER)`).pipe(Effect.orDie)
        const writing = yield* db
          .run(
            sql`INSERT INTO service_writes WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 1000000) SELECT n FROM c WHERE n = 1000000`,
          )
          .pipe(Effect.orDie, Effect.andThen(Effect.sleep("1 millis")), Effect.forever, Effect.forkChild)

        const running = yield* keeper.run.pipe(Effect.forkChild({ startImmediately: true }))
        yield* waitUntil(moved)
        yield* Fiber.interrupt(running)
        yield* Fiber.interrupt(writing)
        expect(yield* cleared).toEqual(ids)
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (busy === undefined) delete process.env.OPENFORGE_MEDIA_WORKER_BUSY_MS
          else process.env.OPENFORGE_MEDIA_WORKER_BUSY_MS = busy
        }),
      ),
    )
  })

  it.live("waits for the next chat, however many days the setting says", () =>
    withDatabase(() =>
      Effect.gen(function* () {
        const keeper = yield* MediaKeeper.Service
        yield* chat("ses_sub", Date.now() - 40 * DAY)
        const rounds = { count: 0 }
        // Each round waits for the service once it woke up.
        service.before = Effect.sync(() => void rounds.count++)
        for (const value of [365, 100_000, Number.MAX_SAFE_INTEGER]) {
          service.entries = days(value)
          const running = yield* keeper.run.pipe(Effect.forkChild({ startImmediately: true }))
          yield* waitUntil(moved)
          yield* Effect.sleep("300 millis")
          expect(rounds.count).toBe(0)
          expect(yield* cleared).toEqual([])
          yield* Fiber.interrupt(running)
        }
      }),
    ),
  )
})

describe("PictureRemoved", () => {
  it.effect("says no number of days, and knows the text of earlier releases", () =>
    Effect.sync(() => {
      expect(PictureRemoved.text + PictureRemoved.shown("Image 3")).not.toMatch(/30|days/)
      const earlier = "[Picture removed: this chat was untouched for 30 days.]"
      for (const text of [PictureRemoved.text, earlier])
        expect([text, btoa(text)].map(PictureRemoved.line)).toEqual([text, text])
      expect(PictureRemoved.is("[Picture removed: something else]")).toBe(false)
    }),
  )
})
