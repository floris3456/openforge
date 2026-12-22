import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { Database as Sqlite } from "bun:sqlite"
import { Worker } from "node:worker_threads"
import { expect, spyOn } from "bun:test"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/core/schema"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Checkpoints } from "@opencode/core/database/checkpoints"
import { Database } from "@opencode/core/database/database"
import { MediaFiles } from "@opencode/core/media/files"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionStats } from "@opencode/core/session/stats"
import { StatsThread } from "@opencode/core/session/stats-thread"
import { SessionTable } from "@opencode/core/session/sql"
import { Session } from "@opencode/schema/session"
import { Effect, Fiber, type Scope } from "effect"
import { Gate } from "./fixture/stats-worker-gate"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The statistics of a database file are read on a thread of their own (task v3jzs9gh7yvw): the service's thread stays
// free meanwhile, the numbers are those of one pass over the messages, and a caller that goes away ends the read.

const projects = [Project.ID.make("stats-one"), Project.ID.make("stats-two")]
const chats = 60
const start = Date.UTC(2026, 0, 1)
const day = 24 * 60 * 60 * 1_000
/** Two and a half of the windows of 31 days it reads by. */
const end = start + 80 * day

type Seeded = {
  readonly chat: number
  readonly time: number
  readonly user: boolean
  readonly cost: number
  readonly input: number
}

/** `messages` messages of 60 chats over `days` days, chat 0 with a third of them, two tool calls to each assistant's. */
const seed = Effect.fnUntraced(function* (file: string, messages: number, days: number) {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values(projects.map((id) => ({ id, worktree: AbsolutePath.make(`/${id}`), name: id, sandboxes: [] })))
    .run()
  yield* db
    .insert(SessionTable)
    .values(
      Array.from({ length: chats }, (_, chat) => ({
        // Ids in another order than the rows: neither may decide the other's.
        id: Session.ID.make(`ses_stats_${String((chat * 37) % chats).padStart(3, "0")}`),
        project_id: projects[chat % 2]!,
        parent_id: chat % 5 === 4 ? Session.ID.make("ses_stats_000") : null,
        slug: `chat-${chat}`,
        directory: "/stats",
        version: "test",
        time_created: start,
      })),
    )
    .run()
  const rows: Seeded[] = []
  yield* Effect.sync(() => {
    using store = new Sqlite(file)
    const message = store.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    const part = store.prepare(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, 'tool', ?, ?, ?, ?)",
    )
    const output = "x".repeat(200)
    store.transaction(() => {
      for (let index = 0; index < messages; index++) {
        const chat = index % 3 === 0 ? 0 : (index * 7) % chats
        const session = `ses_stats_${String((chat * 37) % chats).padStart(3, "0")}`
        // Every fifth message shares its time with the one before.
        const time = start + Math.floor(((index - (index % 5 === 4 ? 1 : 0)) / messages) * days * day)
        const user = index % 4 === 0
        const id = `msg_${index}`
        // Costs whose sum depends on the order they are added in.
        const cost = user ? 0 : Math.sqrt(index) / 7
        rows.push({ chat, time, user, cost, input: user ? 0 : index % 1_000 })
        const data = user
          ? { text: "hello", time: { created: time } }
          : {
              agent: "build",
              model: { id: `model-${index % 7}`, providerID: "test" },
              content: [],
              cost,
              tokens: { input: index % 1_000, output: 5, reasoning: 2, cache: { read: 4, write: 1 } },
              time: { created: time },
            }
        message.run(id, session, user ? "user" : "assistant", index, time, time, JSON.stringify(data))
        if (user) continue
        for (const ordinal of [0, 1])
          part.run(
            id,
            session,
            ordinal,
            `call_${index}_${ordinal}`,
            time,
            time,
            JSON.stringify({
              type: "tool",
              id: `call_${index}_${ordinal}`,
              name: ordinal === 0 ? "read" : "bash",
              state: {
                status: index % 11 === 0 ? "error" : "completed",
                input: {},
                content: [{ type: "text", text: output }],
              },
              time: { created: time, ran: time + 1, completed: time + 1 + (index % 50) },
            }),
          )
      }
    })()
  })
  return rows
})

const withStore = <A, E>(
  options: { readonly messages: number; readonly days: number },
  body: (rows: ReadonlyArray<Seeded>) => Effect.Effect<A, E, Database.Service | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const file = path.join((yield* tmpdirScoped("stats-thread-")).path, "store.db")
    return yield* seed(file, options.messages, options.days).pipe(
      Effect.flatMap(body),
      Effect.provide(AppNodeBuilder.build(Database.configured({ path: file }))),
    )
  })

/** The statements this thread's connections are asked for while `effect` runs. */
const statementsDuring = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const query = Sqlite.prototype.query
      const statements: string[] = []
      Sqlite.prototype.query = function (this: Sqlite, sql: string) {
        statements.push(sql.trim())
        return query.call(this, sql)
      } as typeof query
      return { query, statements }
    }),
    ({ statements }) => Effect.map(effect, (value) => ({ value, statements })),
    ({ query }) => Effect.sync(() => void (Sqlite.prototype.query = query)),
  )

const logSize = (db: Database.Interface["db"]) => statSync(`${MediaFiles.database(db)}-wal`).size
const automatic = (db: Database.Interface["db"]) =>
  Effect.map(db.get<{ wal_autocheckpoint: number }>("PRAGMA wal_autocheckpoint"), (row) => row?.wal_autocheckpoint)

it.live("the service's own connection reads nothing for the statistics", () =>
  withStore({ messages: 2_000, days: 30 }, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const own = yield* statementsDuring(db.get("SELECT count(*) FROM session_message"))
      expect(own.statements).toEqual(["SELECT count(*) FROM session_message"])
      const read = yield* statementsDuring(SessionStats.get({ to: end, tools: "detail" }))
      expect(read.value.steps).toBe(1_500)
      // Only its checkpoints, handed over and taken back.
      expect(read.statements).toEqual([
        "PRAGMA wal_autocheckpoint",
        "PRAGMA wal_autocheckpoint = 0",
        "PRAGMA wal_autocheckpoint = 1000",
      ])
    }),
  ),
)

it.live(
  "the numbers are those of one pass over the messages, in time order for all and chat by chat for a project",
  () =>
    withStore({ messages: 6_000, days: 80 }, (rows) =>
      Effect.gen(function* () {
        const window = 31 * day
        for (const project of [undefined, 0, 1]) {
          const from = start + 5 * day
          const counted = rows.filter(
            (row) => row.time >= from && row.time < end && (project === undefined || row.chat % 2 === project),
          )
          const ordered =
            project === undefined
              ? counted
              : counted.toSorted(
                  (a, b) =>
                    Math.floor((a.time - from) / window) - Math.floor((b.time - from) / window) || a.chat - b.chat,
                )
          const stats = yield* SessionStats.get({
            from,
            to: end,
            projectID: project === undefined ? undefined : projects[project],
            tools: "detail",
          })
          const steps = counted.filter((row) => !row.user)
          // To the last bit: the sum of the same costs in another order differs.
          expect(stats.cost as number).toBe(ordered.reduce((sum, row) => sum + row.cost, 0))
          expect(counted.toReversed().reduce((sum, row) => sum + row.cost, 0)).not.toBe(stats.cost as number)
          expect(stats.steps).toBe(steps.length)
          expect(stats.tokens.input).toBe(steps.reduce((sum, row) => sum + row.input, 0))
          expect(stats.prompts).toBe(counted.filter((row) => row.user && row.chat % 5 !== 4).length)
          expect(stats.sessions + stats.subagents).toBe(new Set(counted.map((row) => row.chat)).size)
          expect(stats.activity.map((active) => active.date)).toEqual([
            ...new Set(steps.map((row) => new Date(row.time).toISOString().slice(0, 10))),
          ])
          if (stats.tools.mode !== "detail") throw new Error("Expected detailed tool statistics")
          expect(stats.tools.totals.calls).toBe(steps.length * 2)
          expect(stats.tools.usage.map((tool) => tool.calls)).toEqual([steps.length, steps.length])
          const summary = yield* SessionStats.get({
            from,
            to: end,
            projectID: project === undefined ? undefined : projects[project],
          })
          expect(summary.tools).toEqual({ mode: "summary", totals: stats.tools.totals })
        }
      }),
    ),
)

it.live("a caller that goes away ends the read between two statements", () =>
  withStore({ messages: 6_000, days: 30 }, () =>
    Effect.gen(function* () {
      const database = MediaFiles.database((yield* Database.Service).db)!
      const gate = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT))
      const until = (what: () => boolean) =>
        Effect.suspend(() => (what() ? Effect.void : Effect.sleep(1))).pipe(Effect.repeat({ until: what }))
      const sent = yield* Effect.acquireRelease(
        Effect.sync(() => spyOn(Worker.prototype, "postMessage")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      )
      const start = { database, input: { to: end, tools: "detail" as const }, gate }
      const reading = yield* Effect.forkChild(
        StatsThread.read(start, Effect.void, new URL("./fixture/stats-worker-gate.ts", import.meta.url)),
      )
      // The thread stands still in its third statement; the stop reaches it there, and only then does it go on.
      yield* until(() => gate[Gate.waiting] === 1)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(reading))
      yield* until(() => sent.mock.calls.some(([message]) => message?._tag === "Stop"))
      Atomics.store(gate, Gate.open, 1)
      Atomics.notify(gate, Gate.open)
      yield* Fiber.join(stopping)
      expect(gate[Gate.ended]).toBe(1)
      // The whole read has over a hundred.
      expect(gate[Gate.statements]).toBeLessThan(10)
    }),
  ),
)

it.live("a write-ahead log past its limit starts over during the read, while the service's connection is held", () =>
  withStore({ messages: 2_000, days: 30 }, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* Checkpoints.handOver(db)
      yield* db.run("CREATE TABLE probe (value BLOB)")
      for (let written = 0; written < 20; written++) yield* db.run("INSERT INTO probe VALUES (zeroblob(1000000))")
      const before = logSize(db)
      expect(before).toBeGreaterThan(20_000_000)
      const held: number[] = []
      const hold = Effect.sync(() => held.push(logSize(db)))
      yield* StatsThread.read({ database: MediaFiles.database(db)!, input: { to: end } }, hold)
      // Once, and nothing was folded in before the connection was held.
      expect(held).toEqual([before])
      expect(logSize(db)).toBe(0)
    }),
  ),
)

it.live("the service's commits make checkpoints again once the last worker that took them over has ended", () =>
  withStore({ messages: 0, days: 1 }, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* db.run("PRAGMA wal_autocheckpoint = 700")
      yield* Effect.gen(function* () {
        yield* Checkpoints.handOver(db)
        expect(yield* automatic(db)).toBe(0)
        yield* Effect.scoped(Checkpoints.handOver(db))
        expect(yield* automatic(db)).toBe(0)
      }).pipe(Effect.scoped)
      expect(yield* automatic(db)).toBe(700)
    }),
  ),
)

it.live("a thread that can't open the database makes no file, and the statistics are read here", () =>
  withStore({ messages: 2_000, days: 30 }, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const missing = path.join((yield* tmpdirScoped("stats-thread-")).path, "missing.db")
      const error = yield* Effect.flip(StatsThread.read({ database: missing, input: { to: end } }, Effect.void))
      expect(error._tag).toBe("StatsThread.UnavailableError")
      MediaFiles.register(db, path.dirname(missing), missing)
      expect((yield* SessionStats.get({ to: end })).steps).toBe(1_500)
      expect(existsSync(missing)).toBe(false)
    }),
  ),
)
