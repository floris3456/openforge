import path from "node:path"
import { Database as BunDatabase } from "bun:sqlite"
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Schema, Stream } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import type { StoreSwitch } from "@opencode/core/database/store-switch"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import type { Event } from "@opencode/schema/event"
import { EventSequenceTable } from "@opencode/core/event/sql"
import { StoredCommit } from "@opencode/core/event/stored-commit"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionDoorbell } from "@opencode/core/session/doorbell"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStoreCommits } from "@opencode/core/session/store-commits"
import { Flag } from "@opencode/core/flag"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Global } from "@opencode/util/global"
import { StepReads } from "@opencode/core/database/step-reads"
import { KVTable } from "@opencode/core/kv/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { useOwnThread } from "./fixture/own-thread"
import { it } from "./lib/effect"
import { waitUntil } from "./lib/eventually"

// A store opens on the main thread: these tests open theirs with a thread of its own.
useOwnThread(true)

// An event of this process sent whole to the store thread (EventCall): its transaction, its session projectors and its
// store-only commit steps in one round trip; an event the thread declines or fails runs on the main thread, as before.

const sessionID = Session.ID.make("ses_store_events")

/** The service's bus, its session projectors and its store, on a store file of its own. */
const onStoreFile = <A, E>(effect: Effect.Effect<A, E, Bus.Service | Database.Service>) =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("store-events-")).path
    const layer = AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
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
      Bus.node.replace(Bus.configured({ persist: true })),
      Database.node.replace(Database.configured({ path: path.join(directory, "opencode.db") })),
    ])
    return yield* effect.pipe(Effect.provide(layer))
  }).pipe(Effect.scoped)

const seedSession = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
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
    .pipe(Effect.orDie)
  return db
})

/** What `effect` sent to the store thread: statements, and events sent whole. */
const sentDuring = <A, E, R>(db: Database.Interface["db"], effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const thread = (db.$client as StoreSwitch.Client).thread!
      const post = thread.postMessage
      const sent = { statements: 0, events: 0 }
      thread.postMessage = (...args: Parameters<typeof post>) => {
        const message = args[0] as unknown
        if (message && typeof message === "object" && "events" in message) sent.events++
        else sent.statements++
        return post.apply(thread, args)
      }
      return { thread, post, sent }
    }),
    ({ sent }) => Effect.map(effect, (value) => ({ value, ...sent })),
    ({ thread, post }) => Effect.sync(() => void (thread.postMessage = post)),
  )

const row = (db: Database.Interface["db"]) =>
  db
    .select({ busy: SessionTable.time_busy, suspended: SessionTable.time_suspended })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)

const sequence = (db: Database.Interface["db"]) =>
  db
    .select({ seq: EventSequenceTable.seq })
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((found) => found?.seq),
    )

it.live("a session's event and its store-only commit step go to the store thread in one round trip", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      // The bus reads where a session lives once, for its first event's routes: here, before the one counted.
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
      const started = yield* sentDuring(
        db,
        bus.publish(
          SessionEvent.Execution.Started,
          { sessionID },
          {
            commit: StoredCommit.make([SessionStoreCommits.claim(sessionID)], () =>
              Effect.die(new Error("the main thread ran the hook")),
            ),
          },
        ),
      )
      expect({ events: started.events, statements: started.statements }).toEqual({ events: 1, statements: 0 })
      expect(started.value.durable).toMatchObject({ aggregateID: sessionID, seq: 1 })
      const after = yield* row(db)
      expect(after?.busy).toBe(started.value.created)
      expect(after?.suspended).toBeNumber()
      expect(yield* sequence(db)).toBe(1)
    }),
  ),
)

class HookFailed extends Error {}
const failing = StoredCommit.define("test.store-events.failing", () => Effect.die(new HookFailed("on the thread")))

it.live("an event whose commit step fails there runs here and fails as before, leaving nothing of it", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      // The thread doesn't know this test's step: it fails there, is rolled back, and runs here.
      const exit = yield* sentDuring(
        db,
        bus
          .publish(
            SessionEvent.Execution.Started,
            { sessionID },
            { commit: StoredCommit.make([failing()], () => Effect.die(new HookFailed("here"))) },
          )
          .pipe(Effect.exit),
      )
      expect(exit.events).toBe(1)
      expect(exit.statements).toBeGreaterThan(0)
      expect(Exit.isFailure(exit.value)).toBe(true)
      const defect = Exit.isFailure(exit.value) ? Cause.squash(exit.value.cause) : undefined
      expect(defect).toBeInstanceOf(HookFailed)
      expect((defect as Error).message).toBe("here")
      expect(yield* row(db)).toEqual({ busy: null, suspended: null })
      expect(yield* sequence(db)).toBeUndefined()
    }),
  ),
)

it.live("a hook is asked as its event is sent, after a transaction it waited for: no runs the event here", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
      const state = { live: true }
      const inside = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // As a stop does: it takes the claim's leave in a transaction that a start already waits behind.
      const stopping = yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* SessionDoorbell.silence(db, sessionID)
            yield* Deferred.succeed(inside, undefined)
            yield* Deferred.await(release)
            state.live = false
          }),
        )
        .pipe(Effect.orDie, Effect.forkChild)
      yield* Deferred.await(inside)
      const ran: Array<string> = []
      const started = yield* sentDuring(
        db,
        Effect.gen(function* () {
          const start = yield* bus
            .publish(
              SessionEvent.Execution.Started,
              { sessionID },
              {
                commit: StoredCommit.make(
                  [SessionStoreCommits.claim(sessionID)],
                  () => Effect.sync(() => void ran.push("here")),
                  () => state.live,
                ),
              },
            )
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(stopping)
          return yield* Fiber.join(start)
        }),
      )
      expect(ran).toEqual(["here"])
      expect(started.events).toBe(0)
      expect((yield* row(db))?.suspended).toBeNull()
    }),
  ),
)

const Noted = Bus.durable({
  type: "test.store-events.noted",
  durable: { version: 1, aggregate: "id" },
  schema: { id: Schema.String },
})

it.live("an event the thread has no projectors for runs here with its own", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      const seen: Array<string> = []
      yield* bus.project(Noted, (event) => Effect.sync(() => void seen.push(event.data.id)))
      const noted = yield* sentDuring(db, bus.publish(Noted, { id: "agg_noted" }))
      expect(seen).toEqual(["agg_noted"])
      expect(Number(noted.value.durable?.seq)).toBe(0)
      expect(noted.statements).toBeGreaterThan(0)
    }),
  ),
)

it.live("an event published with part rows turned off runs here, where that setting is", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      const settings = (part_rows: boolean) =>
        Flag.testLayer([
          new Document({
            type: "document",
            info: new Info({ experimental: new ConfigExperimental.Info({ part_rows }) }),
          }),
        ])
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
      const published = (part_rows: boolean) =>
        sentDuring(db, bus.publish(SessionEvent.Execution.Started, { sessionID })).pipe(
          Effect.provide(settings(part_rows)),
        )
      expect((yield* published(true)).events).toBe(1)
      const off = yield* published(false)
      expect(off.events).toBe(0)
      expect(off.statements).toBeGreaterThan(0)
      expect((yield* row(db))?.busy).toBe(off.value.created)
    }),
  ),
)

it.live("an event whose check fails there runs here, and its check's failure publishes nothing", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
      const passed = yield* sentDuring(
        db,
        bus.publish(
          SessionEvent.Renamed,
          { sessionID, title: "renamed" },
          {
            check: StoredCommit.make([SessionStoreCommits.titleIs(sessionID, "test")], () =>
              Effect.die(new Error("the main thread ran the check")),
            ),
          },
        ),
      )
      expect({ events: passed.events, statements: passed.statements }).toEqual({ events: 1, statements: 0 })
      const failed = yield* sentDuring(
        db,
        bus
          .publish(
            SessionEvent.Renamed,
            { sessionID, title: "again" },
            {
              check: StoredCommit.make([SessionStoreCommits.titleIs(sessionID, "test")], () =>
                Effect.die(new HookFailed("here")),
              ),
            },
          )
          .pipe(Effect.exit),
      )
      expect(failed.events).toBe(1)
      const defect = Exit.isFailure(failed.value) ? Cause.squash(failed.value.cause) : undefined
      expect(defect).toBeInstanceOf(HookFailed)
      const title = yield* db
        .select({ title: SessionTable.title })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(title?.title).toBe("renamed")
      expect(yield* sequence(db)).toBe(1)
    }),
  ),
)

it.live("within a step, an event sent whole clears the reads of the tables it wrote, and only those", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
      const seen = yield* sentDuring(
        db,
        StepReads.step(
          Effect.gen(function* () {
            const before = yield* row(db)
            yield* sequence(db)
            // Writes the session's row and its event sequence, on the thread.
            yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
            const after = yield* row(db)
            const kv = db.select().from(KVTable).all().pipe(Effect.orDie)
            yield* kv
            yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
            yield* kv
            return { before, after }
          }),
        ),
      )
      expect(seen.value.before?.busy).toBeNull()
      expect(seen.value.after?.busy).toBeNumber()
      // Three reads of rows and the sequence, the kv table read once: no event writes it.
      expect({ events: seen.events, statements: seen.statements }).toEqual({ events: 2, statements: 4 })
    }),
  ),
)

/** A chat's turn as the runner makes it, as far as the store sees it: it starts, reads, and ends. */
const turnOf = <A, E, R>(bus: Bus.Interface, id: Session.ID, reads: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const read = yield* StepReads.during(
      id,
      bus.publish(SessionEvent.Execution.Started, { sessionID: id }).pipe(Effect.andThen(reads)),
    )
    yield* StepReads.during(id, bus.publish(SessionEvent.Execution.Interrupted, { sessionID: id, reason: "shutdown" }))
    yield* StepReads.ended(id)
    return read
  })

const other = Session.ID.make("ses_store_events_other")
const seedOther = (db: Database.Interface["db"]) =>
  db
    .insert(SessionTable)
    .values({
      id: other,
      project_id: Project.ID.global,
      slug: "other",
      directory: "/project",
      title: "other",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)

const titleOf = (db: Database.Interface["db"], id: Session.ID) =>
  db
    .select({ title: SessionTable.title, busy: SessionTable.time_busy })
    .from(SessionTable)
    .where(eq(SessionTable.id, id))
    .get()
    .pipe(Effect.orDie)

it.live("the reads that follow a turn's event go with it, for every chat, and show what the event wrote", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      yield* seedOther(db)
      const bus = yield* Bus.Service
      const reads = (id: Session.ID) =>
        Effect.all([titleOf(db, id), db.select().from(KVTable).all().pipe(Effect.orDie)])
      const first = yield* sentDuring(db, turnOf(bus, sessionID, reads(sessionID)))
      expect(first.statements).toBeGreaterThanOrEqual(2)
      yield* turnOf(bus, sessionID, reads(sessionID))
      yield* turnOf(bus, other, Effect.void)
      // Learned from the first chat's two turns; the second chat's own row comes with its event.
      const learned = yield* sentDuring(db, turnOf(bus, other, reads(other)))
      expect({ events: learned.events, statements: learned.statements }).toEqual({ events: 2, statements: 0 })
      expect(learned.value[0]?.title).toBe("other")
      expect(learned.value[0]?.busy).toBeNumber()
    }),
  ),
)

it.live("a write to a chat clears what was read ahead of it, and another chat's leaves it", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      yield* seedOther(db)
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Renamed, { sessionID: other, title: "other" })
      yield* turnOf(bus, sessionID, titleOf(db, sessionID))
      yield* turnOf(bus, sessionID, titleOf(db, sessionID))
      const others = yield* sentDuring(
        db,
        turnOf(
          bus,
          sessionID,
          bus
            .publish(SessionEvent.Renamed, { sessionID: other, title: "renamed" })
            .pipe(Effect.andThen(titleOf(db, sessionID))),
        ),
      )
      expect({ events: others.events, statements: others.statements }).toEqual({ events: 3, statements: 0 })
      const own = yield* sentDuring(
        db,
        turnOf(
          bus,
          sessionID,
          db
            .update(SessionTable)
            .set({ title: "changed" })
            .where(eq(SessionTable.id, sessionID))
            .run()
            .pipe(Effect.orDie, Effect.andThen(titleOf(db, sessionID))),
        ),
      )
      expect(own.value?.title).toBe("changed")
      expect(own.statements).toBe(2)
    }),
  ),
)

it.live("events published together go in one round trip, and are stored all or none", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "first" })
      const heard: string[] = []
      yield* bus.listen((event) => Effect.sync(() => void heard.push(event.type)))
      const pair = (id?: Event.ID) =>
        bus.publishAll([
          [SessionEvent.Renamed, { sessionID, title: "together" }],
          [SessionEvent.Execution.Started, { sessionID }, id ? { id } : undefined],
        ])
      const before = yield* sequence(db)
      const together = yield* sentDuring(db, pair())
      expect({ events: together.events, statements: together.statements }).toEqual({ events: 1, statements: 0 })
      expect(together.value.map((event) => Number(event.durable.seq))).toEqual([before! + 1, before! + 2])
      expect(yield* sequence(db)).toBe(before! + 2)
      expect((yield* titleOf(db, sessionID))?.title).toBe("together")
      expect(heard).toEqual(["session.renamed", "session.execution.started"])

      // The second is stored already: neither of the two is stored again, and nobody hears of either.
      yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "alone" })
      heard.length = 0
      const refused = yield* pair(together.value[1].id).pipe(Effect.exit)
      expect(Exit.isFailure(refused) && String(Cause.squash(refused.cause))).toContain("already exists")
      expect(yield* sequence(db)).toBe(before! + 3)
      expect((yield* titleOf(db, sessionID))?.title).toBe("alone")
      expect(heard).toEqual([])
    }),
  ),
)

it.live("an event reaches only the subscribers of its chat's folder", () =>
  onStoreFile(
    Effect.gen(function* () {
      yield* seedSession
      const bus = yield* Bus.Service
      const heard = (directory: string) =>
        Effect.gen(function* () {
          const types: string[] = []
          yield* bus.subscribe([SessionEvent.Renamed, SessionEvent.Viewed]).pipe(
            Stream.runForEach((event) => Effect.sync(() => void types.push(event.type))),
            Effect.provideService(
              Location.Service,
              Location.Service.of({ directory: AbsolutePath.make(directory) } as Location.Interface),
            ),
            Effect.forkScoped({ startImmediately: true }),
          )
          return types
        })
      const here = yield* heard("/project")
      const elsewhere = yield* heard("/elsewhere")
      yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "one" })
      yield* bus.publishAll([
        [SessionEvent.Renamed, { sessionID, title: "two" }],
        [SessionEvent.Renamed, { sessionID, title: "three" }],
      ])
      yield* waitUntil(Effect.sync(() => here.length === 3))
      expect(elsewhere).toEqual([])
    }).pipe(Effect.scoped),
  ),
)

it.live("what reacts to a turn's event finds its reads with the event, also after the turn's last one", () =>
  onStoreFile(
    Effect.gen(function* () {
      const db = yield* seedSession
      const bus = yield* Bus.Service
      yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "first" })
      const reads: Array<string | undefined> = []
      yield* bus.subscribe([SessionEvent.Execution.Interrupted]).pipe(
        Stream.runForEach((event) =>
          StepReads.beside(
            event.id,
            titleOf(db, event.data.sessionID).pipe(Effect.map((row) => void reads.push(row?.title ?? undefined))),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      const turn = Effect.gen(function* () {
        const before = reads.length
        yield* turnOf(bus, sessionID, Effect.void)
        yield* waitUntil(Effect.sync(() => reads.length > before))
      })
      const counts: number[] = []
      for (let n = 0; n < 5; n++) counts.push((yield* sentDuring(db, turn)).statements)
      expect(counts[0]).toBe(1)
      // Seen twice, it goes with the event, and stays there.
      expect(counts.slice(-2)).toEqual([0, 0])
      yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "last" })
      yield* turn
      expect(reads.at(-1)).toBe("last")
      // Of no turn, it reads for itself.
      const alone = yield* sentDuring(
        db,
        Effect.gen(function* () {
          yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
          yield* waitUntil(Effect.sync(() => reads.length === 7))
        }),
      )
      expect(alone.statements).toBe(1)
    }).pipe(Effect.scoped),
  ),
)

for (const switching of [false, true])
  it.live(
    `what an event's answer told is stored, though the service is killed right after it${switching ? ", while its store moves to a thread of its own and back" : ""}`,
    () =>
      Effect.gen(function* () {
        const directory = (yield* tmpdirScoped("store-killed-")).path
        const child = Bun.spawn(
          [
            process.execPath,
            path.join(import.meta.dir, "fixture/store-killed.ts"),
            directory,
            ...(switching ? ["switching"] : []),
          ],
          {
            env: process.env,
            stdout: "pipe",
            stderr: "inherit",
          },
        )
        const told = yield* Effect.promise(() => new Response(child.stdout).text())
        yield* Effect.promise(() => child.exited)
        expect(child.signalCode).toBe("SIGKILL")
        if (switching) expect(told.match(/^on (true|false)$/gm)!.length).toBeGreaterThan(3)
        const seqs = [...told.matchAll(/^told (\d+)$/gm)].map((line) => Number(line[1]))
        expect(seqs.length).toBeGreaterThan(5)
        const stored = new BunDatabase(path.join(directory, "opencode.db"), { readonly: true })
          .query("select seq from event_sequence where aggregate_id = ?")
          .get(sessionID) as { seq: number }
        // The last one told may be followed by one that was stored and not told.
        expect(stored.seq).toBeGreaterThanOrEqual(seqs.at(-1)!)
        expect(stored.seq).toBeLessThanOrEqual(seqs.at(-1)! + 2)
        // Those published together are both there or neither: a number between two told would be half a pair.
        expect(seqs.every((seq, index) => seq === seqs[0]! + index * 2)).toBe(true)
        expect((stored.seq - seqs[0]!) % 2).toBe(0)
      }).pipe(Effect.scoped),
    30_000,
  )
