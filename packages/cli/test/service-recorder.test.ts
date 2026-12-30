import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ServiceRecorder } from "../src/service-recorder"

const linuxTest = process.platform === "linux" ? test : test.skip

test("names how the service before ended when it left no exit line", () => {
  const dead = Bun.spawnSync(["true"]).pid
  const line = (pid: number, event: string, text: string) => `2026-12-06T00:00:00.000Z ${pid} ${event}: ${text}`
  const start = line(dead, "start", "0.0.115: none registered")
  const self = line(1, "start", "0.0.116: none registered")

  expect(ServiceRecorder.ended(start, 1)).toEqual({
    pid: dead,
    text: "without an exit line or any after its start: a crash, an out-of-memory kill or a SIGKILL from outside (see the kernel's log)",
  })
  expect(
    ServiceRecorder.ended(
      [start, line(dead, "stall", "the event loop has not run for 5.0 s"), line(dead, "killing", "SIGKILL")].join("\n"),
      1,
    ),
  ).toEqual({ pid: dead, text: "without an exit line; its last line: killing: SIGKILL" })
  expect(ServiceRecorder.ended([start, line(dead, "exit", "code 0 after 5s up")].join("\n"), 1)).toBeUndefined()
  expect(ServiceRecorder.ended([start, line(dead, "ended", "without an exit line")].join("\n"), 1)).toBeUndefined()
  expect(ServiceRecorder.ended(line(process.pid, "start", "0.0.115: none registered"), 1)).toBeUndefined()
  expect(ServiceRecorder.ended(self, 1)).toBeUndefined()
  expect(ServiceRecorder.ended("", 1)).toBeUndefined()
})

linuxTest("records a stall of the event loop with what the main thread did", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "openforge-service-recorder-"))
  const file = path.join(directory, "service-record.log")
  const stop = ServiceRecorder.watch(file, 200)
  try {
    // The watcher starts on its own thread; give it the time to see the loop beat before the loop stops.
    await Bun.sleep(300)
    const before = process.cpuUsage()
    while (cpu(process.cpuUsage(before)) < 1_000_000) {}
    await resumed(file, 1)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000)
    const lines = await resumed(file, 2)

    const stalls = lines.filter((line) => line.includes(` ${process.pid} stall: `))
    expect(stalls, lines.join("\n")).toHaveLength(2)
    // One look can meet a computing thread in a short wait of the engine's own; the looks below say what it did.
    expect(stalls[0]).toMatch(/main thread [RS] \(/)
    expect(stalls[1]).toContain("main thread S (asleep")
    // What it did at each look, not only at the first.
    const looks = lines.flatMap((line) => / resumed: .*; (\d+) looks: (\d+)% (\S+)/.exec(line)?.slice(1) ?? [])
    expect(looks, lines.join("\n")).toHaveLength(6)
    expect(looks[2]).toBe("computing")
    expect(looks[5]).toMatch(/^_*futex/)
    for (const [count, share] of [looks.slice(0, 2), looks.slice(3, 5)]) {
      expect(Number(count)).toBeGreaterThanOrEqual(5)
      expect(Number(share)).toBeGreaterThanOrEqual(60)
    }
    const [computed, slept] = lines.flatMap((line) => {
      const match =
        / resumed: the event loop ran again after ([\d.]+) s; meanwhile the main thread used ([\d.]+) s CPU/.exec(line)
      return match ? [{ wall: Number(match[1]), cpu: Number(match[2]) }] : []
    })
    expect(computed!.wall).toBeGreaterThanOrEqual(0.9)
    expect(computed!.cpu).toBeGreaterThanOrEqual(0.8)
    expect(slept!.wall).toBeGreaterThanOrEqual(0.9)
    expect(slept!.cpu).toBeLessThan(0.3)
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test("names what the main thread ran in a stall", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "openforge-service-recorder-"))
  const file = path.join(directory, "service-record.log")
  const stop = ServiceRecorder.watch(file, 200)
  try {
    await Bun.sleep(300)
    spinWithoutYielding(800)
    const deadline = Date.now() + 10_000
    const line = await (async () => {
      while (Date.now() < deadline) {
        const found = (await readFile(file, "utf8").catch(() => ""))
          .split("\n")
          .find((line) => line.includes(` ${process.pid} stalled in: `))
        if (found) return found
        await Bun.sleep(50)
      }
      throw new Error("no stalled in line")
    })()
    expect(line).toMatch(/stalled in: \d+\.\d s, \d+ samples; \d+% /)
    expect(line).toContain("spinWithoutYielding test/service-recorder.test.ts:")
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test("names the statement that held the database in a stall, without a value in it", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "openforge-service-recorder-"))
  const file = path.join(directory, "service-record.log")
  const stop = ServiceRecorder.watch(file, 200)
  try {
    await Bun.sleep(300)
    // The driver wraps every connection's statements (sqlite.bun.ts), so a plain one is timed as the service's are. It is
    // Core's, which the CLI reaches through Server alone.
    await import("@opencode/server/options")
    const db = new Database(":memory:")
    const counted =
      "with recursive n(i) as (select 1 union all select i + 1 from n where i < ?) select 'a secret', count(*) from n"
    let rows = 1_000_000
    for (;;) {
      const began = performance.now()
      db.query(counted).values(rows)
      if (performance.now() - began > 400) break
      rows *= 2
      await Bun.sleep(300)
    }
    const line = await found(file, "stalled in", (line) => line.includes("database statement"))
    expect(line).toContain(
      "with recursive n(i) as (select ? union all select i + ? from n where i < ?) select ?, count(*) from n",
    )
    expect(line).not.toContain("a secret")
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test("says how many slow statements a stall had, and cuts a long one", () => {
  const longest = { sql: `select\n  "a1" from t where x = 12 and y = 'it''s' ${"z ".repeat(300)}`, took: 900 }
  expect(ServiceRecorder.statementsIn({ count: 1, took: 900, longest })).toStartWith(
    'a database statement took 0.9 s: select "a1" from t where x = ? and y = ? z z',
  )
  const said = ServiceRecorder.statementsIn({ count: 3, took: 1500, longest })
  expect(said).toStartWith("3 database statements took 1.5 s, the longest 0.9 s: select")
  expect(said.length).toBeLessThan(470)
})

test("writes how long a person's message waited, and what for", () => {
  const times = {
    chat: "ses_a",
    message: "msg_b",
    chatWas: "at rest" as const,
    recorded: 4_080,
    words: 5_100,
    parts: [
      { what: "the way here", ms: 10, database: 0 },
      { what: "plugins", ms: 2, database: 0 },
      { what: "memory", ms: 4_070, database: 3_900 },
      { what: "the model", ms: 1_018, database: 1 },
    ],
  }
  const statement = { sql: "select 'a secret'\n from t where x = 12", took: 3_800, during: "memory" }
  const said = ServiceRecorder.fromEnter({ ...times, statement: { ...statement, chat: "ses_a" } })
  expect(said).toBe(
    "ses_a msg_b at rest: recorded 4.08 s, first words 5.10 s; the way here 0.01 s, memory 4.07 s (database 3.90 s), the model 1.02 s; longest statement 3.80 s in memory, this chat's: select ? from t where x = ?",
  )
  expect(ServiceRecorder.fromEnter({ ...times, statement: { ...statement, chat: "ses_c" } })).toContain(
    "in memory, another chat's (ses_c): select",
  )
  expect(ServiceRecorder.fromEnter({ ...times, statement })).toContain("in memory, of no chat: select")
  expect(ServiceRecorder.fromEnter({ ...times, chatWas: "at work", words: undefined, parts: [] })).toBe(
    "ses_a msg_b at work: recorded 4.08 s, no words",
  )

  // How a service ended isn't read from it, and it goes with the stalls when the record is cut.
  const dead = Bun.spawnSync(["true"]).pid
  const line = (event: string, text: string) => `2026-12-06T00:00:00.000Z ${dead} ${event}: ${text}`
  const record = [line("start", "0.0.1: first"), line("stall", "for 5.0 s"), line("from Enter", said)]
  expect(ServiceRecorder.ended(record.join("\n"), 1)?.text).toEndWith("its last line: stall: for 5.0 s")
  const many = [record[0], ...Array.from({ length: 100 }, () => record[2]), line("exit", "code 0")].join("\n")
  expect(ServiceRecorder.trimmed(many, 2_000)).toContain("start: 0.0.1: first")
})

test("writes how long a step waited before its request, and what for, also where no person wrote", () => {
  const parts = [
    { what: "the chat's context", ms: 300, database: 250 },
    { what: "building the request", ms: 4, database: 0 },
    { what: "the .env files", ms: 201_500, database: 0 },
  ]
  expect(ServiceRecorder.stepWaited({ chat: "ses_a", waited: 201_804, parts }, 118_700)).toBe(
    "ses_a 201.8 s before its request: the .env files 201.5 s, the chat's context 0.3 s (database 0.3 s)" +
      "; file calls waited up to 118.7 s for a free thread meanwhile",
  )
  const statement = { sql: "select 'secret' from session where id = 'ses_b'", took: 1_200, chat: "ses_b" }
  expect(
    ServiceRecorder.stepWaited({ chat: "ses_a", waited: 1_300, parts, statement: { ...statement, during: "news" } }),
  ).toContain("; longest statement 1.2 s in news, another chat's (ses_b): select ? from session where id = ?")
  expect(ServiceRecorder.folderWaited({ folder: "/work", took: 118_749, statement }, 118_700)).toBe(
    "/work 118.7 s to load; longest statement meanwhile 1.2 s: select ? from session where id = ?" +
      "; file calls waited up to 118.7 s for a free thread meanwhile",
  )
})

test("sees that file calls find no free thread, while it lasts and after", async () => {
  const told: number[] = []
  const call = Promise.withResolvers<void>()
  const files = ServiceRecorder.fileCalls(
    "registration",
    (took) => told.push(took),
    () => call.promise,
  )
  expect(files.longest(60_000)).toBeUndefined()
  while (files.longest(60_000) === undefined) await Bun.sleep(20)
  expect(told).toEqual([])
  call.resolve()
  while (told.length === 0) await Bun.sleep(1)
  expect(files.longest(60_000)).toBe(told[0]!)
  files.stop()
})

test("keeps the record bounded while it runs: its starts and ends, and the newest stalls", async () => {
  const at = "2026-12-06T00:00:00.000Z 1"
  const stalls = Array.from({ length: 2_000 }, (_, index) => `${at} stall: number ${index}\n`)
  const text = `${at} start: 0.0.1: first\n${stalls.join("")}${at} exit: code 0\n`
  const kept = ServiceRecorder.trimmed(text, 10_000)
  expect(kept.length).toBeLessThanOrEqual(10_000)
  expect(kept.split("\n").at(0)).toBe(`${at} start: 0.0.1: first`)
  expect(kept).toEndWith(`${at} stall: number 1999\n${at} exit: code 0\n`)

  const directory = await mkdtemp(path.join(os.tmpdir(), "openforge-service-recorder-"))
  const file = path.join(directory, "service-record.log")
  await writeFile(file, text)
  const stop = ServiceRecorder.watch(file, 200, { limit: 20_000, kept: 10_000, every: 100 })
  try {
    const deadline = Date.now() + 10_000
    while ((await stat(file)).size > 10_000 && Date.now() < deadline) await Bun.sleep(50)
    expect(await readFile(file, "utf8")).toBe(kept)
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
  }
})

async function found(file: string, event: string, match: (line: string) => boolean) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const line = (await readFile(file, "utf8").catch(() => ""))
      .split("\n")
      .find((line) => line.includes(` ${process.pid} ${event}: `) && match(line))
    if (line) return line
    await Bun.sleep(50)
  }
  throw new Error(`no ${event} line`)
}

function spinWithoutYielding(ms: number) {
  const end = performance.now() + ms
  while (performance.now() < end) {}
}

function cpu(usage: NodeJS.CpuUsage) {
  return usage.user + usage.system
}

async function resumed(file: string, count: number) {
  const deadline = Date.now() + 10_000
  while (true) {
    const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean)
    if (lines.filter((line) => line.includes(" resumed: ")).length >= count) return lines
    if (Date.now() >= deadline) throw new Error(`no ${count} resumed lines in: ${lines.join("\n")}`)
    await Bun.sleep(50)
  }
}
