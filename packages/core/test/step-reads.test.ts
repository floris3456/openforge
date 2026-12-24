import path from "node:path"
import { afterAll, beforeAll, expect } from "bun:test"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { sqliteLayer } from "#sqlite"
import { StepReads } from "@opencode/core/database/step-reads"
import { StoreThread } from "@opencode/core/database/store-thread"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// Within one step a read the store thread answered is answered again without a round trip, while nothing it read from
// was written since; nothing carries from one step to the next.

const switched = { before: process.env.OPENFORGE_STORE_THREAD }
beforeAll(() => void (process.env.OPENFORGE_STORE_THREAD = "1"))
afterAll(() => {
  if (switched.before === undefined) delete process.env.OPENFORGE_STORE_THREAD
  else process.env.OPENFORGE_STORE_THREAD = switched.before
})

type Store = Effect.Success<typeof open>

/** A store file with a chat row and a credential, and a count of what is sent to its thread. */
const open = Effect.gen(function* () {
  const client = yield* SqlClient.SqlClient
  yield* client`CREATE TABLE chat (id TEXT PRIMARY KEY, directory TEXT)`
  yield* client`CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT)`
  yield* client`INSERT INTO chat VALUES ('c1', '/here')`
  yield* client`INSERT INTO credential VALUES ('k1', 'one')`
  const thread = (client as StoreThread.Client).thread
  const post = thread.postMessage
  const sent = { count: 0 }
  thread.postMessage = (...args: Parameters<typeof post>) => {
    sent.count++
    return post.apply(thread, args)
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => void (thread.postMessage = post)))
  const chat = client<{ directory: string }>`SELECT directory FROM chat WHERE id = ${"c1"}`.pipe(
    Effect.map((rows) => rows[0]!.directory),
  )
  const credential = client<{ value: string }>`SELECT value FROM credential WHERE id = ${"k1"}`.pipe(
    Effect.map((rows) => rows[0]!.value),
  )
  return { client, sent, chat, credential }
})

/** Runs `f` on a fresh store. */
const withStore = <A, E>(f: (s: Store) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped("step-reads-")
    return yield* Effect.flatMap(open, f).pipe(
      Effect.provide(sqliteLayer({ filename: path.join(dir.path, "store.db") })),
    )
  }).pipe(Effect.scoped)

it.live("a step's repeated read goes to the store once", () =>
  withStore((s) =>
    Effect.gen(function* () {
      const before = s.sent.count
      const reads = yield* StepReads.step(Effect.all([s.chat, s.chat, s.chat]))
      expect(reads).toEqual(["/here", "/here", "/here"])
      expect(s.sent.count - before).toBe(1)
    }),
  ),
)

it.live("a write mid-step to what a read read clears it: the next read sees the change", () =>
  withStore((s) =>
    Effect.gen(function* () {
      const seen = yield* StepReads.step(
        Effect.gen(function* () {
          const first = yield* s.chat
          // A tool enters another folder mid-step: the chat's row changes.
          yield* s.client`UPDATE chat SET directory = ${"/there"} WHERE id = ${"c1"}`
          return [first, yield* s.chat]
        }),
      )
      expect(seen).toEqual(["/here", "/there"])
    }),
  ),
)

it.live("a write to another table leaves a step's read reused; any write to its own clears it", () =>
  withStore((s) =>
    Effect.gen(function* () {
      const counted = yield* StepReads.step(
        Effect.gen(function* () {
          yield* s.credential
          const before = s.sent.count
          yield* s.client`UPDATE chat SET directory = ${"/elsewhere"} WHERE id = ${"c1"}`
          const reused = yield* s.credential
          const afterOther = s.sent.count - before - 1
          yield* s.client`UPDATE credential SET value = ${"two"} WHERE id = ${"k1"}`
          return { reused, afterOther, changed: yield* s.credential }
        }),
      )
      expect(counted).toEqual({ reused: "one", afterOther: 0, changed: "two" })
    }),
  ),
)

it.live("nothing carries from one step to the next, nor outside a step", () =>
  withStore((s) =>
    Effect.gen(function* () {
      const before = s.sent.count
      yield* StepReads.step(s.chat)
      yield* StepReads.step(s.chat)
      yield* s.chat
      yield* s.chat
      expect(s.sent.count - before).toBe(4)
    }),
  ),
)

it.live("work a turn leaves behind reads for itself once the turn ended", () =>
  withStore((s) =>
    Effect.gen(function* () {
      const counted = yield* StepReads.during(
        "ses_left_behind",
        Effect.gen(function* () {
          yield* s.chat
          const before = s.sent.count
          yield* s.chat
          const reused = s.sent.count - before
          yield* StepReads.ended("ses_left_behind")
          yield* s.chat
          yield* s.chat
          return { reused, after: s.sent.count - before }
        }),
      )
      expect(counted).toEqual({ reused: 0, after: 2 })
    }),
  ),
)

it.live(
  "a request's first read takes along what such requests asked for before, and shows what was written since",
  () =>
    withStore((s) =>
      Effect.gen(function* () {
        const request = StepReads.request("test", ["c1"], Effect.all([s.chat, s.credential, s.chat]))
        const count = <A, E>(work: Effect.Effect<A, E>) =>
          Effect.suspend(() => {
            const before = s.sent.count
            return Effect.map(work, (rows) => ({ rows, sent: s.sent.count - before }))
          })
        expect((yield* count(request)).sent).toBe(2)
        expect((yield* count(request)).sent).toBe(2)
        expect(yield* count(request)).toEqual({ rows: ["/here", "one", "/here"], sent: 1 })
        yield* s.client`UPDATE credential SET value = ${"two"} WHERE id = ${"k1"}`
        expect(yield* count(request)).toEqual({ rows: ["/here", "two", "/here"], sent: 1 })
        const between = StepReads.request(
          "test",
          ["c1"],
          Effect.gen(function* () {
            const chat = yield* s.chat
            yield* s.client`UPDATE credential SET value = ${"three"} WHERE id = ${"k1"}`
            return [chat, yield* s.credential, yield* s.chat]
          }),
        )
        expect(yield* count(between)).toEqual({ rows: ["/here", "three", "/here"], sent: 3 })
      }),
    ),
)

it.live("a read older than its limit goes to the store again", () =>
  withStore((s) =>
    Effect.gen(function* () {
      const before = s.sent.count
      yield* StepReads.step(
        Effect.gen(function* () {
          yield* s.chat
          yield* Effect.sleep(StepReads.MAX_AGE_MS + 50)
          yield* s.chat
        }),
      )
      expect(s.sent.count - before).toBe(2)
    }),
  ),
)

it.effect("names what a statement reads and writes", () =>
  Effect.sync(() => {
    expect(StepReads.readTables(`select "a" from "session_v2" left join "kv" on 1`)).toEqual(["session_v2", "kv"])
    expect(StepReads.readTables(`update "kv" set "value" = ?`)).toBeUndefined()
    expect(StepReads.writtenTable(`update "session_v2" set "title" = ?`)).toBe("session_v2")
    expect(StepReads.writtenTable(`insert or replace into kv values (?)`)).toBe("kv")
    expect(StepReads.writtenTable(`delete from "credential" where id = ?`)).toBe("credential")
    expect(StepReads.writtenTable("COMMIT")).toBeUndefined()
    expect(StepReads.writtenTable("CREATE TABLE x (a)")).toBe("*")
  }),
)

it.effect("knows whose rows a read reads, and whose a statement writes", () =>
  Effect.sync(() => {
    const own = `select "a" from "session_message" where ("session_message"."type" = ? and "session_message"."session_id" = ?)`
    expect(StepReads.readsOf(own)).toEqual({ tables: ["session_message"], owners: [1] })
    expect(StepReads.readsOf(`select "a" from "session_v2" where "session_v2"."id" = ?`)?.owners).toEqual([0])
    // The rows of another table that belong to the chat's own row.
    const joined = `select (select 1 from "session_message" where "session_message"."session_id" = "session_v2"."id") from "session_v2" where "session_v2"."id" = ?`
    expect(StepReads.readsOf(joined)?.owners).toEqual([0])
    // Any chat's: by a message's key, a parent's children, a choice, a table without a chat.
    expect(
      StepReads.readsOf(`select 1 from "session_message" where "session_message"."id" = ?`)?.owners,
    ).toBeUndefined()
    expect(StepReads.readsOf(`select 1 from "session_v2" where "session_v2"."parent_id" = ?`)?.owners).toBeUndefined()
    expect(StepReads.readsOf(`${own} or 1`)?.owners).toBeUndefined()
    expect(StepReads.readsOf(`${own.replace(" where", ` join "kv" on 1 where`)}`)?.owners).toBeUndefined()

    const update = `update "session_v2" set "title" = ? where "session_v2"."id" = ?`
    expect(StepReads.writtenBy(update, ["new", "ses_a"])).toEqual([["session_v2", "ses_a"]])
    expect(StepReads.writtenBy(`insert into "session_v2" values (?, ?)`, ["ses_a", "ses_b"])).toEqual([
      ["session_v2", "ses_a"],
      ["session_v2", "ses_b"],
    ])
    expect(StepReads.writtenBy(`delete from "session_part" where "message_id" = ?`, ["msg_a"])).toEqual([
      ["session_part"],
    ])
    expect(StepReads.writtenBy(`delete from "session_part" where "message_id" = ?`, ["msg_a"], "ses_a")).toEqual([
      ["session_part", "ses_a"],
    ])
    expect(StepReads.writtenBy(`delete from "session_v2" where "session_v2"."id" <> ?`, ["ses_a"], "ses_a")).toEqual([
      ["session_v2"],
    ])
    expect(StepReads.writtenBy(own, ["a", "ses_a"])).toBeUndefined()
  }),
)
