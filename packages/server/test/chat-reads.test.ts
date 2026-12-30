import path from "node:path"
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Worker } from "node:worker_threads"
import { OwnThread } from "@opencode/core/database/own-thread"
import { Effect, Exit, Scope } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { CASES, longChat, ONCE, type Case, type LongChat } from "./fixture/reads/chat"
import { startCounter, statement, type Counter } from "./fixture/reads/counter"
import { growing, told, type Growing, type Ran } from "./fixture/reads/growth"
import { LONG, SHORT } from "./fixture/reads/long-chat"
import { followSites, sites } from "./fixture/reads/sites"

// openforge (workspace task d2c89yvdv19h): no turn of a chat reads more the longer the chat is. The same turns run in a
// chat of 40,000 messages and in one of a quarter of that, both with the same history since their latest compaction, and
// SQLite itself counts what each statement reads, also one that finds nothing. It goes by what is read and never by time.
// When it fails, a statement looks through the chat's whole past: take what it needs from an index or from what is kept
// small, or confine it to what came after the latest compaction.

/**
 * Reads known to grow and not mended yet, each by the file it is written in and words of its SQL. One that no longer
 * grows fails too, until it is taken out here.
 */
const UNMENDED: ReadonlyArray<{
  readonly file: string
  readonly words: string
}> = []

/**
 * How much more of a count is growth, from the compactions the long chat has more, the rarest thing in it: a run or a page
 * for every second one, and the two steps that looking at a row takes at least for each. A statement that ran in the long
 * chat alone, by chance, reads far less.
 */
const MORE = LONG.compactions - SHORT.compactions
const LEAST: Ran = { runs: MORE / 2, pages: MORE / 2, steps: MORE * 2 }

// Bun's SQLite is the system's own elsewhere, which can't be asked.
describe.skipIf(process.platform !== "linux")("what a turn reads", () => {
  const scope = Effect.runSync(Scope.make())
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Scope.provide(effect, scope))
  const switched = {
    // The tests' comparison of a kept history with a full read is off: a service doesn't make it.
    OPENFORGE_KEPT_HISTORY_CHECK: process.env.OPENFORGE_KEPT_HISTORY_CHECK,
    // On a busy machine a slower turn would read again what a quick one reuses.
    OPENFORGE_STEP_READS_MAX_AGE_MS: process.env.OPENFORGE_STEP_READS_MAX_AGE_MS,
  }
  const before = { start: OwnThread.start.on, usual: OwnThread.usual.on }
  let counter: Counter
  // By whether memory was there all along: then what it left is all through the history.
  const chats = new Map<boolean, { readonly short: LongChat; readonly long: LongChat }>()
  const found = new Map<string, { growing: Growing; cases: string[] }>()

  beforeAll(async () => {
    // The chats are made on the main thread: no connection of theirs opens while something is counted.
    OwnThread.start.on = OwnThread.usual.on = false
    Object.assign(process.env, {
      OPENFORGE_KEPT_HISTORY_CHECK: "0",
      OPENFORGE_STEP_READS_MAX_AGE_MS: "60000",
    })
    followSites()
    counter = await startCounter((await run(tmpdirScoped("reads-counter-"))).path)
    for (const remembering of [false, true])
      chats.set(remembering, {
        short: await run(longChat(SHORT, remembering)),
        long: await run(longChat(LONG, remembering)),
      })
  }, 240_000)

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    OwnThread.start.on = before.start
    OwnThread.usual.on = before.usual
    for (const [name, value] of Object.entries(switched))
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  }, 60_000)

  test("SQLite counts every row a search looks at, and all of a large one, on every thread and cached or not", async () => {
    const file = path.join((await run(tmpdirScoped("reads-counted-"))).path, "store.db")
    using db = new Database(file)
    db.run("pragma journal_mode = wal")
    db.run("create table message (id integer primary key, chat text, data text)")
    db.run("create index message_chat on message (chat)")
    db.run(`with recursive n(i) as (select 1 union all select i + 1 from n where i < 1000)
      insert into message select i, iif(i % 2, 'odd', 'even'), json_object('text', hex(zeroblob(8192))) from n`)
    const search = "select id from message where chat = 'odd' and json_extract(data, '$.gone') is not null"
    const one = "select data from message where id = 7"
    const reads = async (body: () => unknown) => (await counter.during(async () => void (await body()))).reads
    const [searched] = await reads(() => db.query(search).all())
    expect(searched).toMatchObject({ sql: search, rows: 0 })
    expect(searched!.steps).toBeGreaterThanOrEqual(500)
    // 500 texts of 16 KB each.
    expect(searched!.pages).toBeGreaterThanOrEqual(2_000)
    const [large] = await reads(() => db.query(one).all())
    expect(large!.rows).toBe(1)
    expect(large!.pages).toBeGreaterThanOrEqual(4)
    db.run("pragma wal_checkpoint(truncate)")
    expect(await reads(() => db.query(search).all())).toEqual([searched!])
    const elsewhere = await reads(async () => {
      const code = `import { Database } from "bun:sqlite"; new Database(${JSON.stringify(file)}).query(${JSON.stringify(search)}).all()`
      const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`))
      await new Promise((resolve, reject) => worker.once("exit", resolve).once("error", reject))
    })
    expect(elsewhere).toEqual([searched!])
  })

  test("a read of every row, one of more rows by turns and one of larger rows grow, and one run more doesn't", () => {
    const read = (sql: string, steps: number, pages = 1) => ({
      sql,
      steps,
      pages,
      rows: 0,
    })
    const times = (count: number, sql: string) => Array.from({ length: count }, () => read(sql, 9))
    const before = [read("all", 6_000), ...times(60, "each"), read("large", 9, 60), read("same", 9), read("less", 900)]
    const after = [
      ...[read("all", 24_000), ...times(240, "each"), read("large", 9, 240), read("same", 9), read("same", 9, 2)],
      ...[read("less", 10), read("by chance", 115, 4)],
    ]
    expect(growing(before, after, LEAST).map((one) => one.sql)).toEqual(["all", "each", "large"])
  })

  test("a statement is the same one however long its lists are", () => {
    const [few, many] = [3, 300].map((n) => Array.from({ length: n }, () => "?").join(", "))
    expect(statement(`select 1 from a where b = ? and c in (${few})`)).toBe(
      statement(`select 1 from a where b = ? and c in (${many})`),
    )
    expect(statement("insert into a values (?, ?), (?, ?), (?, ?)")).toBe(statement("insert into a values (?, ?)"))
    expect(statement("select 1 from a where c in (?, ?)")).not.toBe(statement("select 1 from b where c in (?, ?)"))
  })

  test("a statement that ran in one of the two chats alone, by chance, is held against what it reads at other times", () => {
    const read = (steps: number) => [{ sql: "beside", steps, pages: 229, rows: 0 }]
    expect(growing([], read(927), LEAST, read(919))).toEqual([])
    expect(growing([], read(3_600), LEAST, read(919)).map((one) => one.sql)).toEqual(["beside"])
    expect(growing([], read(927), LEAST).map((one) => one.sql)).toEqual(["beside"])
  })

  test("both chats hold rows in every table that keeps those of a chat", () => {
    // What a chat has one row of, or none once its turn is over.
    const few = [
      ...["session_prompt_start", "instruction_state", "instruction_entry", "session_media_cleared", "event_sequence"],
      ...["codemode_repl_session", "codemode_repl_blob_ref", "session_rest", "pending_request", "session_inbox"],
      ...["memory_held", "memory_prompt", "automation", "artifact"],
      // Its rows are written only where events are kept, and `blob_ref` by builds before `blob_ref_v2`.
      ...["event", "blob_ref"],
    ]
    const rows = (chat: LongChat) => {
      using db = new Database(chat.file, { readonly: true })
      const tables = db
        .query<{ name: string; key: string }, []>(
          `select m.name as name, c.name as key from sqlite_master as m join pragma_table_info(m.name) as c
          where m.type = 'table' and c.name in ('session_id', 'aggregate_id', 'parent_id', 'lead_id')`,
        )
        .all()
      return new Map(
        tables.map(({ name, key }) => [
          name,
          db.query<{ n: number }, [string]>(`select count(*) as n from "${name}" where "${key}" = ?`).get(chat.chat)!.n,
        ]),
      )
    }
    const { short, long } = chats.get(true)!
    const [less, more] = [rows(short), rows(long)]
    expect([...more].filter(([name, n]) => !few.includes(name) && n < 3 * Math.max(1, less.get(name)!))).toEqual([])
    expect(more.get("session_message")).toBeGreaterThan(LONG.messages)
  })

  for (const own of [false, true])
    for (const telling of [false, true]) {
      const place = own
        ? "on a thread of its own, memory there all along"
        : "on the main thread, memory new to the chat"
      const said = telling ? "CLIProxyPacer has something to tell" : "CLIProxyPacer has nothing to tell"
      // The chats that were told nothing come first: what was told once is found again.
      test(`no read grows with the chat: the database ${place}, ${said}`, async () => {
        OwnThread.start.on = OwnThread.usual.on = own
        const { short, long } = chats.get(own)!
        short.cpp.state.telling = long.cpp.state.telling = telling
        const names = (Object.keys(CASES) as Case[]).filter((name) => !telling || !ONCE.includes(name))
        const [less, more] = [await short.count(counter, names), await long.count(counter, names)]
        const elsewhere = [...less.values()].flat()
        const here = new Map<string, { growing: Growing; cases: string[] }>()
        for (const name of names)
          for (const one of growing(less.get(name)!, more.get(name)!, LEAST, elsewhere)) {
            const known = here.get(one.sql)
            if (known) known.cases.push(CASES[name])
            else here.set(one.sql, { growing: one, cases: [CASES[name]] })
          }
        for (const [sql, one] of here) found.set(sql, one)
        const unmended = (sql: string) =>
          UNMENDED.some((one) => sql.includes(one.words) && sites.get(sql)?.includes(one.file))
        const failures = [...here].filter(([sql]) => !unmended(sql))
        if (failures.length > 0)
          throw new Error(
            `${failures.length} read(s) grow with the chat (${SHORT.messages} -> ${LONG.messages} messages):\n${failures
              .map(([sql, one]) => told(one.growing, sites.get(sql), one.cases))
              .join("\n")}`,
          )
      }, 240_000)
    }

  test("openforge asked the stand-in for nothing it has no answer for, and every read left unmended still grows", () => {
    const unanswered = [...chats.values()].flatMap(({ short, long }) =>
      [short, long].map((chat) => chat.cpp.state.unanswered),
    )
    expect(unanswered.flatMap((routes) => [...routes])).toEqual([])
    const gone = UNMENDED.filter(
      (one) => ![...found.keys()].some((sql) => sql.includes(one.words) && sites.get(sql)?.includes(one.file)),
    )
    expect(gone).toEqual([])
  })
})
