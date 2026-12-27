import { describe, expect, jest, spyOn, test } from "bun:test"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pidIn } from "./fixture/pid-file"
import { MachineExtension } from "../src/machine/extension"
import { createStdioFrameDecoder, encodeStdioFrame } from "../src/machine/worker-client"
import { type Hello, ProcessID } from "../src/machine/wire"
import { WorkerPaths } from "../src/machine/worker/paths"
import { WorkerServe } from "../src/machine/worker/serve"
import type { CommandPath } from "../src/shell/command-path"
import { Cause, Effect, Exit, Queue, Result, Scope, Stream } from "effect"
import { Environment } from "../src/environment/index"
import { Machine } from "../src/machine/index"
import { Link } from "../src/machine/link"
import { environmentConformance } from "./lib/environment-conformance"
import { tmpdir } from "./fixture/tmpdir"
import { service, start } from "../../runner/test/fixture/admission"
import { alive, ends, script, started as begun, sweep } from "../../runner/test/fixture/process-session"

type Message = MachineExtension.FromWorkerAny | Hello

// Spec, section 2: the worker does the chat's file work, runs its commands and terminals, watches files, and keeps its
// processes when the link drops. These drive it in-process through a link of plain callbacks.

const link = () => {
  const messages: Message[] = []
  const state = { closed: false }
  return {
    messages,
    state,
    end: { send: (message: Message) => void messages.push(message), close: () => void (state.closed = true) },
    /** Waits, by a deadline, for a message that `match` accepts after `from`. */
    until: async <T extends Message>(match: (message: Message) => message is T, from = 0) => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const found = messages.slice(from).find(match)
        if (found) return found
        await Bun.sleep(5)
      }
      throw new Error(`no matching message; got ${JSON.stringify(messages.map((message) => message.type))}`)
    },
  }
}

const is =
  <K extends Message["type"]>(type: K, where: (message: Extract<Message, { type: K }>) => boolean = () => true) =>
  (message: Message): message is Extract<Message, { type: K }> =>
    message.type === type && where(message as Extract<Message, { type: K }>)

const text = (messages: Message[], id: ProcessID) =>
  Buffer.concat(
    messages.flatMap((message) => (message.type === "output" && message.id === id ? [message.data] : [])),
  ).toString()

const id = () => ProcessID.make(crypto.randomUUID())

describe("worker", () => {
  test("says hello with protocol 3 and the machine it runs on", () => {
    const worker = WorkerServe.make()
    const wire = link()
    worker.connect(wire.end)
    const hello = wire.messages[0] as Hello
    expect(hello).toMatchObject({ type: "hello", protocol: 3, os: process.platform, arch: process.arch })
    expect(hello.home).toBe(os.homedir())
    expect(hello.processes).toEqual([])
  })

  // A collection holds the thread for as long as the whole process's heap takes: 1.7 s in a test run, where one from a
  // worker of an earlier test fell into another's measure (task g6bva2f743r4).
  test("leaves the heap of the process it runs in alone", async () => {
    jest.useFakeTimers()
    const gc = spyOn(Bun, "gc").mockImplementation(() => {})
    try {
      const worker = WorkerServe.make()
      worker.connect(link().end).receive({ type: "kill", id: id(), signal: "SIGTERM" })
      jest.advanceTimersByTime(60_000)
      expect(gc).not.toHaveBeenCalled()
      await worker.stop()
    } finally {
      gc.mockRestore()
      jest.useRealTimers()
    }
  })

  test("does the file calls with the local file code", async () => {
    await using tmp = await tmpdir()
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    let req = 0
    const call = async (message: object) => {
      const sent = ++req
      served.receive({ type: "fs", req: sent, ...message } as MachineExtension.ToWorkerAny)
      return wire.until(is("fs", (reply) => reply.req === sent))
    }
    const file = path.join(tmp.path, "a", "b.txt")
    expect(await call({ call: "write", path: file, bytes: new TextEncoder().encode("hello") })).toMatchObject({
      ok: true,
    })
    expect(await call({ call: "append", path: file, bytes: new TextEncoder().encode(" there") })).toMatchObject({
      ok: true,
    })
    const read = await call({ call: "read", path: file })
    expect(read.ok && new TextDecoder().decode((read.result as { bytes: Uint8Array }).bytes)).toBe("hello there")
    expect(await call({ call: "stat", path: file })).toMatchObject({ ok: true, result: { type: "file", size: 11 } })
    expect(await call({ call: "list", path: path.dirname(file) })).toMatchObject({
      ok: true,
      result: [{ name: "b.txt", type: "file" }],
    })
    expect(await call({ call: "read", path: path.join(tmp.path, "missing") })).toMatchObject({
      ok: false,
      error: { kind: "not_found" },
    })
    expect(await call({ call: "list", path: file })).toMatchObject({
      ok: false,
      error: { kind: "wrong_kind", actual: "file" },
    })
    await call({ call: "move", from: file, to: path.join(tmp.path, "c.txt") })
    expect(await fs.readFile(path.join(tmp.path, "c.txt"), "utf8")).toBe("hello there")
    await call({ call: "remove", path: path.join(tmp.path, "a") })
    expect(await fs.exists(path.join(tmp.path, "a"))).toBe(false)
  })

  test("answers realpath and glob on the machine", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "src"))
    await fs.writeFile(path.join(tmp.path, "src", "x.ts"), "")
    await fs.symlink(path.join(tmp.path, "src"), path.join(tmp.path, "link"))
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    served.receive({ type: "x-call", req: 1, call: "realpath", path: path.join(tmp.path, "link") })
    expect(await wire.until(is("x-reply", (reply) => reply.req === 1))).toMatchObject({
      ok: true,
      result: path.join(tmp.path, "src"),
    })
    served.receive({ type: "x-call", req: 2, call: "realpath", path: path.join(tmp.path, "nope") })
    expect(await wire.until(is("x-reply", (reply) => reply.req === 2))).toMatchObject({ ok: false, kind: "not_found" })
    served.receive({ type: "x-call", req: 3, call: "glob", pattern: "**/*.ts", options: { cwd: tmp.path } })
    expect(await wire.until(is("x-reply", (reply) => reply.req === 3))).toMatchObject({
      ok: true,
      result: ["src/x.ts"],
    })
  })

  test("runs a command, its output in order with offsets, then its exit", async () => {
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    served.receive({
      type: "start",
      id: run,
      argv: ["sh", "-c", "printf one; printf two >&2; printf three; exit 3"],
      cwd: os.tmpdir(),
      env: {},
      stdin: false,
    })
    expect(await wire.until(is("started", (message) => message.id === run))).toMatchObject({ pid: expect.any(Number) })
    const exit = await wire.until(is("exit", (message) => message.id === run))
    expect(exit).toMatchObject({ code: 3, bytes: 11 })
    // Two pipes: the order between them is the OS's, the order within each and the offsets are the worker's.
    const chunks = wire.messages.flatMap((message) =>
      message.type === "output" && message.id === run ? [message] : [],
    )
    expect(chunks.map((chunk) => chunk.offset)).toEqual(
      chunks.map((_, index) => chunks.slice(0, index).reduce((sum, chunk) => sum + chunk.data.length, 0)),
    )
    const stream = (name: string) =>
      Buffer.concat(chunks.flatMap((chunk) => (chunk.stream === name ? [chunk.data] : []))).toString()
    expect(stream("stdout")).toBe("onethree")
    expect(stream("stderr")).toBe("two")
  })

  // openforge: when memory runs out the kernel ends the command first, never the worker with every other one.
  test.skipIf(process.platform !== "linux")(
    "a command ranks above the worker, and says when the system ended it for memory",
    async () => {
      await using dir = await tmpdir()
      const machine = path.join(dir.path, "vmstat")
      await fs.writeFile(machine, "oom_kill 1\n")
      const worker = WorkerServe.make({ memory: { groups: dir.path, machine } })
      const wire = link()
      const served = worker.connect(wire.end)
      const start = async (argv: string[]) => {
        const run = id()
        served.receive({ type: "start", id: run, argv, cwd: os.tmpdir(), env: {}, stdin: false })
        await wire.until(is("exit", (message) => message.id === run))
        return text(wire.messages, run)
      }
      const own = Number(fsSync.readFileSync("/proc/self/oom_score_adj", "utf8"))
      expect(await start(["sh", "-c", "cat /proc/$$/oom_score_adj"])).toBe(`${Math.max(500, own)}\n`)
      expect(await start(["sh", "-c", "kill -9 $$"])).toBe("")
      expect(await start(["sh", "-c", `echo "oom_kill 2" > ${machine}; printf part; kill -9 $$`])).toBe(
        "part\n[the system probably ended this command because memory ran out; the same command will probably end the same way here]\n",
      )
      expect(await start(["env", "sh", "-c", `echo "oom_kill 3" > ${machine}; kill -9 $$`])).toBe(
        "[the system probably ended this command because memory ran out; the same command will probably end the same way here]\n",
      )
    },
  )

  test.skipIf(process.platform !== "linux")(
    "says that memory ended a command that nothing holds at its start, also when the worker is slow to go on",
    async () => {
      await using dir = await tmpdir()
      const machine = path.join(dir.path, "vmstat")
      await fs.writeFile(machine, "oom_kill 1\n")
      let slow = 0
      const worker = WorkerServe.make({
        memory: {
          groups: dir.path,
          // Asked for as the count is about to be read: by then a command that was started already has ended.
          get machine() {
            Bun.sleepSync(slow)
            return machine
          },
        },
      })
      const wire = link()
      const served = worker.connect(wire.end)
      const run = id()
      slow = 300
      served.receive({
        type: "start",
        id: run,
        argv: ["env", "sh", "-c", `echo "oom_kill 2" > ${machine}; kill -9 $$`],
        cwd: os.tmpdir(),
        env: {},
        stdin: false,
      })
      await wire.until(is("exit", (message) => message.id === run))
      expect(text(wire.messages, run)).toContain("ended this command because memory ran out")
    },
  )

  test("writes a copy of a command's output where x-output says, and removes week-old copies there", async () => {
    await using tmp = await tmpdir()
    const folder = path.join(tmp.path, "shell")
    await fs.mkdir(folder)
    const old = path.join(folder, "sh_old.out")
    const recent = path.join(folder, "sh_recent.out")
    await fs.writeFile(old, "old")
    await fs.writeFile(recent, "recent")
    const weekAgo = new Date(Date.now() - WorkerServe.OUTPUT_KEPT - 60_000)
    await fs.utimes(old, weekAgo, weekAgo)
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    const file = path.join(folder, "sh_new.out")
    served.receive({ type: "x-output", id: run, path: file })
    served.receive({
      type: "start",
      id: run,
      argv: ["sh", "-c", "printf one; printf two >&2; sleep 0.2; printf three"],
      cwd: os.tmpdir(),
      env: {},
      stdin: false,
    })
    await wire.until(is("started", (message) => message.id === run))
    // Written as it runs, as the tool runner writes its output file.
    const deadline = Date.now() + 10_000
    while (!(await fs.readFile(file, "utf8").catch(() => "")).includes("two") && Date.now() < deadline)
      await Bun.sleep(5)
    expect(await fs.readFile(file, "utf8")).not.toContain("three")
    await wire.until(is("exit", (message) => message.id === run))
    expect(await fs.readFile(file, "utf8")).toBe(text(wire.messages, run))
    expect((await fs.readFile(file, "utf8")).length).toBe(11)
    // Looked for in the background when the copy was asked for.
    while ((await fs.exists(old)) && Date.now() < deadline) await Bun.sleep(5)
    expect(await fs.exists(old)).toBe(false)
    expect(await fs.exists(recent)).toBe(true)

    // A process started without one writes no copy.
    const plain = id()
    served.receive({ type: "start", id: plain, argv: ["true"], cwd: os.tmpdir(), env: {}, stdin: false })
    await wire.until(is("exit", (message) => message.id === plain))
    expect((await fs.readdir(folder)).toSorted()).toEqual(["sh_new.out", "sh_recent.out"])
  })

  test("asks the admission service x-admission names, runs a started process once placed, and fails a refused one", async () => {
    await using tmp = await tmpdir()
    const socket = path.join(tmp.path, "admission.sock")
    const marker = path.join(tmp.path, "ran")
    const parked: boolean[] = []
    let jobs = 0
    await using fake = await service(socket, {
      onAsk: (asked) => {
        const job = ++jobs
        if (asked.ask.session === "ses_refused") return asked.reply({ op: "refused", job, code: 73, why: "no room" })
        asked.reply({ op: "wait", job, why: "a slot is busy", ahead: 1 })
        asked.reply(start(job))
      },
      onPlace: () => {
        parked.push(!fsSync.existsSync(marker))
        return true
      },
    })
    // Generous answer times: a loaded host's late answer would otherwise let the command run without the service.
    const worker = WorkerServe.make({ admission: { answer: 30_000, placed: 30_000 } })
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    const script = `touch ${marker}; printf done`
    served.receive({
      type: "x-admission",
      id: run,
      socket,
      command: ["sh", "-c", script],
      session: "ses_a",
      chat: "Fix the parser",
      project: "proj-a",
      top: "ses_top",
      topAgent: "lead",
    })
    served.receive({ type: "start", id: run, argv: ["sh", "-c", script], cwd: tmp.path, env: {}, stdin: false })
    const started = await wire.until(is("started", (message) => message.id === run))
    expect(await wire.until(is("exit", (message) => message.id === run))).toMatchObject({ code: 0 })
    expect(text(wire.messages, run)).toMatch(
      /^\[waiting for admission: a slot is busy; 1 ahead\]\n\[admitted after [\d.]+ s\]\ndone$/,
    )
    expect(parked).toEqual([true])
    // The worker tells the service the command's end as it exits, and closes its connection after: what the service
    // heard is read once that close came (on a loaded host the process's exit reaches the wire first).
    await fake.heardOf("closed")
    expect(fake.heard.slice(0, 3)).toEqual([
      {
        op: "ask",
        ask: {
          cmd: ["sh", "-c", script],
          cwd: tmp.path,
          session: "ses_a",
          chat: "Fix the parser",
          project: "proj-a",
          top: "ses_top",
          top_agent: "lead",
          lock: "auto",
          place: "later",
          say: true,
        },
      },
      { op: "place", job: 1, pid: started.pid },
      { op: "end", job: 1, exit: 0 },
    ])

    const refused = id()
    await fs.rm(marker)
    served.receive({ type: "x-admission", id: refused, socket, command: ["touch", marker], session: "ses_refused" })
    served.receive({ type: "start", id: refused, argv: ["touch", marker], cwd: tmp.path, env: {}, stdin: false })
    expect(await wire.until(is("exit", (message) => message.id === refused))).toMatchObject({ code: 73 })
    expect(text(wire.messages, refused)).toBe("[refused by admission (exit 73): no room]\n")
    expect(await fs.exists(marker)).toBe(false)
  })

  // The workspace's spec `docs/specs/command-path.md`.
  test("x-path puts a project's folder first for one process, where it is on this machine", async () => {
    await using tmp = await tmpdir()
    const tool = path.join(tmp.path, "project", "bin", "own-tool")
    await fs.mkdir(path.dirname(tool), { recursive: true })
    await fs.writeFile(tool, "#!/bin/sh\necho own\n", { mode: 0o755 })
    const tools = path.join(tmp.path, "process-tools")
    const worker = WorkerServe.make({ tools })
    const wire = link()
    const served = worker.connect(wire.end)
    const run = async (named?: CommandPath.Asked) => {
      const process = id()
      if (named) served.receive({ type: "x-path", id: process, ...named })
      const argv = ["sh", "-c", "command -v own-tool || echo none; echo $PATH"]
      served.receive({ type: "start", id: process, argv, cwd: tmp.path, env: {}, stdin: false })
      await wire.until(is("exit", (message) => message.id === process))
      const [found, search] = text(wire.messages, process).split("\n")
      return { found, first: search!.split(":").filter((folder) => folder !== tools)[0] }
    }
    const base = path.join(tmp.path, "project")
    expect(await run({ base, within: "", folders: ["gone", "bin"] })).toEqual({
      found: tool,
      first: path.dirname(tool),
    })
    // Only for the process it names, and only where the folder is.
    expect((await run()).found).toBe("none")
    expect((await run({ base: path.join(tmp.path, "elsewhere"), within: "", folders: ["bin"] })).found).toBe("none")
    expect((await run({ within: "", folders: ["bin"] })).found).toBe("none")
    await worker.stop()
  })

  test("runs a process at once when the admission service is absent, warning once", async () => {
    await using tmp = await tmpdir()
    const warnings: string[] = []
    const worker = WorkerServe.make({ log: (line) => void warnings.push(line) })
    const wire = link()
    const served = worker.connect(wire.end)
    const socket = path.join(tmp.path, "absent.sock")
    for (const word of ["one", "two"]) {
      const run = id()
      served.receive({ type: "x-admission", id: run, socket, command: ["echo", word] })
      served.receive({ type: "start", id: run, argv: ["echo", word], cwd: tmp.path, env: {}, stdin: false })
      expect(await wire.until(is("exit", (message) => message.id === run))).toMatchObject({ code: 0 })
      expect(text(wire.messages, run)).toBe(`${word}\n`)
    }
    expect(warnings).toEqual([
      `the admission service at ${socket} is absent; commands run without it, and this is said only once`,
    ])
  })

  test("an ask names the track, task and agent x-admission gives", async () => {
    await using tmp = await tmpdir()
    const socket = path.join(tmp.path, "admission.sock")
    await using fake = await service(socket, { onAsk: (asked) => asked.reply(start(1)) })
    const worker = WorkerServe.make({ admission: { answer: 30_000, placed: 30_000 } })
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    served.receive({
      type: "x-admission",
      id: run,
      socket,
      command: ["true"],
      chat: "Fix the parser",
      track: "qf: Fix the parser",
      task: "t1",
      agent: "build",
    })
    served.receive({ type: "start", id: run, argv: ["true"], cwd: tmp.path, env: {}, stdin: false })
    expect(await wire.until(is("exit", (message) => message.id === run))).toMatchObject({ code: 0 })
    expect(fake.heard[0]).toMatchObject({
      op: "ask",
      ask: { chat: "Fix the parser", track: "qf: Fix the parser", task: "t1", agent: "build" },
    })
  })

  test("writes stdin and closes it", async () => {
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    served.receive({ type: "start", id: run, argv: ["cat"], cwd: os.tmpdir(), env: {}, stdin: true })
    await wire.until(is("started"))
    served.receive({ type: "stdin", id: run, req: 1, data: new TextEncoder().encode("abc") })
    expect(await wire.until(is("stdin", (message) => message.req === 1))).toMatchObject({ ok: true })
    served.receive({ type: "stdin", id: run, req: 2, data: null })
    expect(await wire.until(is("exit", (message) => message.id === run))).toMatchObject({ code: 0 })
    expect(text(wire.messages, run)).toBe("abc")
  })

  test("keeps a process through a dropped link and gives it back to the next one", async () => {
    await using tmp = await tmpdir()
    const release = path.join(tmp.path, "go")
    const worker = WorkerServe.make()
    const first = link()
    const served = worker.connect(first.end)
    const run = id()
    served.receive({
      type: "start",
      id: run,
      argv: ["sh", "-c", `printf before; while [ ! -e ${release} ]; do sleep 0.02; done; printf after`],
      cwd: tmp.path,
      env: {},
      stdin: false,
    })
    await first.until(is("output", (message) => message.id === run))
    served.closed()
    expect(worker.idle()).toBe(false)
    await fs.writeFile(release, "")
    await Bun.sleep(200)

    const second = link()
    const again = worker.connect(second.end)
    const hello = second.messages[0] as Hello
    expect(hello.instance).toBe((first.messages[0] as Hello).instance)
    expect(hello.processes).toMatchObject([{ id: run, bytes: 11 }])
    again.receive({ type: "attach", id: run, from: 6 })
    expect(await second.until(is("exit", (message) => message.id === run))).toMatchObject({ code: 0, bytes: 11 })
    expect(text(second.messages, run)).toBe("after")
    again.receive({ type: "release", id: run })
    again.closed()
    expect(worker.idle()).toBe(true)
  })

  test("a new link replaces the one it served", () => {
    const worker = WorkerServe.make()
    const first = link()
    worker.connect(first.end)
    worker.connect(link().end)
    expect(first.state.closed).toBe(true)
  })

  test("signals a command's process group", async () => {
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    served.receive({ type: "start", id: run, argv: ["sh", "-c", "sleep 30"], cwd: os.tmpdir(), env: {}, stdin: false })
    await wire.until(is("started"))
    served.receive({ type: "kill", id: run, signal: "SIGTERM" })
    expect(await wire.until(is("exit", (message) => message.id === run))).toMatchObject({
      code: null,
      signal: "SIGTERM",
    })
  })

  test.skipIf(process.platform === "win32")(
    "passes a signal that killed a command's leader on to the rest of its group",
    async () => {
      const worker = WorkerServe.make()
      const wire = link()
      const served = worker.connect(wire.end)
      const run = id()
      const argv = ["sh", "-c", "sleep 30 | sleep 31"]
      served.receive({ type: "start", id: run, argv, cwd: os.tmpdir(), env: {}, stdin: false })
      const started = await wire.until(is("started", (message) => message.id === run))
      try {
        const members = () =>
          Bun.spawnSync(["ps", "-A", "-o", "pgid=,stat="])
            .stdout.toString()
            .split("\n")
            .map((line) => line.trim().split(/\s+/))
            .filter(([pgid, stat]) => pgid === String(started.pid) && !stat?.startsWith("Z")).length
        while (members() < 3) await Bun.sleep(10)
        process.kill(started.pid, "SIGTERM")
        expect(await wire.until(is("exit", (message) => message.id === run))).toMatchObject({ signal: "SIGTERM" })
        const deadline = Date.now() + 5_000
        while (members() > 0 && Date.now() < deadline) await Bun.sleep(20)
        expect(members()).toBe(0)
      } finally {
        // Whatever the test left of the group; none, once it passed.
        Bun.spawnSync(["kill", "-s", "KILL", "--", `-${started.pid}`], { stderr: "ignore" })
      }
    },
  )

  // `timeout` makes a process group of its own, so a signal to the command's group alone leaves it running with all it
  // started (workspace task 0evh5178982s). The home's service sends the same for a stop and at a command's own limit.
  for (const way of ["a `kill` of its number from outside", "the home's stop"])
    for (const ignore of [false, true])
      test.skipIf(process.platform === "win32")(
        `${way} ends what a command started in a group of its own${ignore ? ", even what ignores a SIGTERM" : ""}, and not what has a session of its own`,
        async () => {
          await using tmp = await tmpdir()
          const worker = WorkerServe.make({ killAfter: 200 })
          const wire = link()
          const served = worker.connect(wire.end)
          const run = id()
          const argv = ["sh", "-c", script(tmp.path, { ignore })]
          served.receive({ type: "start", id: run, argv, cwd: os.tmpdir(), env: {}, stdin: false })
          const started = await wire.until(is("started", (message) => message.id === run))
          const { inner, apart } = await begun(tmp.path)
          try {
            if (way === "the home's stop") served.receive({ type: "kill", id: run, signal: "SIGTERM" })
            else process.kill(started.pid, "SIGTERM")
            await wire.until(is("exit", (message) => message.id === run))
            expect(await ends(inner)).toBe(true)
            expect(alive(apart)).toBe(true)
          } finally {
            sweep(inner, apart, started.pid)
          }
        },
      )

  test("runs a terminal", async () => {
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    const run = id()
    served.receive({
      type: "pty",
      id: run,
      argv: ["sh", "-c", 'printf "%s %s" "$TERM" "$(stty size)"'],
      cwd: os.tmpdir(),
      env: {},
      cols: 91,
      rows: 17,
    })
    await wire.until(is("exit", (message) => message.id === run))
    expect(text(wire.messages, run)).toContain("xterm-256color 17 91")
  })

  test("answers a ping and watches a folder", async () => {
    await using tmp = await tmpdir()
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    served.receive({ type: "ping", n: 7 })
    expect(await wire.until(is("pong"))).toEqual({ type: "pong", n: 7 })
    served.receive({ type: "watch", id: "w", target: tmp.path, kind: "directory", names: [], ignore: [] })
    // The subscription starts asynchronously; a file written until an event arrives proves it is live.
    const deadline = Date.now() + 10_000
    while (!wire.messages.some(is("watched")) && Date.now() < deadline) {
      await fs.writeFile(path.join(tmp.path, "seen.txt"), String(Date.now()))
      await Bun.sleep(50)
    }
    const watched = await wire.until(is("watched"))
    expect(watched.events.some((event) => event.path === path.join(tmp.path, "seen.txt"))).toBe(true)
    served.receive({ type: "unwatch", id: "w" })
    await worker.stop()
  })

  test("keeps a folder watch alive when the link that comes back sends it again", async () => {
    // A link that comes back sends every watch again, and the worker ends each and starts it anew. Parcel could let its
    // backend go under the new subscription, which then saw nothing, without an error: in about one resend in ten, so
    // the watch is sent again many times, and each round waits, by a deadline, for a change to reach the new link.
    await using tmp = await tmpdir()
    const worker = WorkerServe.make()
    const watch = {
      type: "watch" as const,
      id: "w",
      target: tmp.path,
      kind: "directory" as const,
      names: [],
      ignore: [],
    }
    let served = worker.connect(link().end)
    for (let round = 0; round < 60; round++) {
      served.closed()
      const wire = link()
      served = worker.connect(wire.end)
      served.receive(watch)
      const file = path.join(tmp.path, `round-${round}.txt`)
      const seen = () =>
        wire.messages.some(is("watched", (message) => message.events.some((event) => event.path === file)))
      // A lost watch never sees it. A slow one does: 10 s at most in 180 rounds on a host that gave the test almost no CPU.
      const deadline = Date.now() + 30_000
      while (!seen() && Date.now() < deadline) {
        await fs.writeFile(file, String(Date.now()))
        await Bun.sleep(20)
      }
      expect({ round, seen: seen() }).toEqual({ round, seen: true })
    }
    await worker.stop()
    // Its own rounds' deadlines bound it: on a Mac, where a change takes about half a second to reach a watch, its 60
    // rounds take about 30 s alone and longer beside other tests (0.0.137's gate: over the 30 s default every time).
  }, 240_000)

  // openforge: a daemon that kept its watches after its link closed never went idle, so the workers of releases long
  // gone ran on (workspace task vctsfyhv37qh).
  test("lets its watches go with the link that asked for them, closed or replaced", async () => {
    await using tmp = await tmpdir()
    const worker = WorkerServe.make()
    const watch = async (wire: ReturnType<typeof link>, served: ReturnType<typeof worker.connect>) => {
      for (const kind of ["directory", "file", "entries"] as const)
        served.receive({
          type: "watch",
          id: `${kind}-${crypto.randomUUID()}`,
          target: kind === "file" ? path.join(tmp.path, "seen.txt") : tmp.path,
          kind,
          names: kind === "entries" ? ["seen.txt"] : [],
          ignore: [],
        })
      const kinds = () =>
        new Set(wire.messages.flatMap((message) => (message.type === "watched" ? [message.id.split("-")[0]] : [])))
      const deadline = Date.now() + 10_000
      while (kinds().size < 3 && Date.now() < deadline) {
        await fs.writeFile(path.join(tmp.path, "seen.txt"), String(Date.now()))
        await Bun.sleep(50)
      }
      expect(kinds().size).toBe(3)
    }
    const first = link()
    await watch(first, worker.connect(first.end))
    // A service that started again asks for watches of its own on the link that replaces the old one.
    const second = link()
    const served = worker.connect(second.end)
    await fs.writeFile(path.join(tmp.path, "seen.txt"), "after the first link")
    await Bun.sleep(300)
    expect(second.messages.filter(is("watched"))).toEqual([])
    await watch(second, served)
    expect(worker.idle()).toBe(false)
    served.closed()
    expect(worker.idle()).toBe(true)
    await worker.stop()
  })

  test("says when a watched folder went away, and starts again once asked", async () => {
    await using tmp = await tmpdir()
    const worker = WorkerServe.make()
    const wire = link()
    const served = worker.connect(wire.end)
    for (const kind of ["directory", "file", "entries"] as const)
      for (const how of ["deleted", "moved", "made again"] as const) {
        const folder = path.join(tmp.path, `${kind} ${how}`)
        const watch = {
          type: "watch" as const,
          id: `${kind} ${how}`,
          target: kind === "file" ? path.join(folder, "a.txt") : folder,
          kind,
          names: kind === "entries" ? ["a.txt"] : [],
          ignore: [],
        }
        const live = async () => {
          const from = wire.messages.length
          const seen = () => wire.messages.slice(from).some(is("watched", (message) => message.id === watch.id))
          const deadline = Date.now() + 5_000
          while (!seen() && Date.now() < deadline) {
            await fs.writeFile(path.join(folder, "a.txt"), String(Date.now()))
            await Bun.sleep(20)
          }
          expect({ watch: watch.id, seen: seen() }).toEqual({ watch: watch.id, seen: true })
        }
        await fs.mkdir(folder)
        served.receive(watch)
        await live()
        // The last write's own events are over, so what follows is of the folder going.
        await Bun.sleep(200)
        const from = wire.messages.length
        // In one go, so the worker looks at the folder once this is done.
        if (how === "moved") fsSync.renameSync(folder, `${folder} away`)
        else fsSync.rmSync(folder, { recursive: true })
        if (how === "made again") fsSync.mkdirSync(folder)
        // macOS watches a path, not the folder standing there: only a whole folder that stays away ends its watch.
        if (process.platform === "darwin" && (kind !== "directory" || how === "made again")) {
          await Bun.sleep(300)
          if (how !== "made again") await fs.mkdir(folder)
          await live()
          continue
        }
        const failed = await wire.until(is("watch-failed", (message) => message.id === watch.id))
        // Its reader hears that what it watched is gone, also while the folder stays away.
        const gone = wire.messages
          .slice(from)
          .flatMap((message) => (message.type === "watched" && message.id === watch.id ? message.events : []))
          .map((event) => event.path)
        expect({ watch: watch.id, gone }).toEqual({
          watch: watch.id,
          gone: expect.arrayContaining([kind === "directory" ? folder : path.join(folder, "a.txt")]),
        })
        expect({ watch: watch.id, missing: failed.missing === true }).toEqual({
          watch: watch.id,
          missing: how !== "made again",
        })
        if (how !== "made again") await fs.mkdir(folder)
        served.receive(watch)
        await live()
      }
    await worker.stop()
  }, 60_000)

  test("gives a watch a mark of what stands there, and says when a new link's watch finds the same", async () => {
    await using tmp = await tmpdir()
    const root = path.join(tmp.path, "config")
    const worker = WorkerServe.make()
    await fs.mkdir(path.join(root, "agent"), { recursive: true })
    await fs.mkdir(path.join(root, "node_modules", "x"), { recursive: true })
    await fs.writeFile(path.join(root, "agent", "a.md"), "one")
    const watches = (["directory", "file", "entries"] as const).map((kind) => ({
      type: "watch" as const,
      id: kind as string,
      target: kind === "file" ? path.join(root, "agent", "a.md") : root,
      kind,
      names: kind === "entries" ? ["agent", "opencode.json"] : [],
      ignore: kind === "directory" ? ["node_modules", "**/{node_modules}/**"] : [],
    }))
    const marks = new Map<string, string>()
    // Asks for the watches with the marks known, and takes the marks that come.
    const ask = async (change?: () => Promise<unknown>) => {
      const wire = link()
      const served = worker.connect(wire.end)
      for (const watch of watches)
        served.receive({ ...watch, ...(marks.has(watch.id) ? { mark: marks.get(watch.id)! } : {}) })
      const same: string[] = []
      for (const watch of watches)
        if ((await wire.until(is("watch-started", (message) => message.id === watch.id))).same) same.push(watch.id)
      const from = wire.messages.length
      await change?.()
      for (const watch of watches)
        if (!same.includes(watch.id) || change)
          marks.set(
            watch.id,
            (
              await wire.until(
                is("watch-marked", (message) => message.id === watch.id),
                change ? from : 0,
              )
            ).mark,
          )
      served.closed()
      return same
    }
    expect(await ask()).toEqual([])
    expect(await ask()).toEqual(["directory", "file", "entries"])
    // What is ignored doesn't count.
    await fs.writeFile(path.join(root, "node_modules", "x", "y.js"), "")
    expect(await ask()).toEqual(["directory", "file", "entries"])
    await fs.writeFile(path.join(root, "agent", "a.md"), "two")
    expect(await ask()).toEqual(["entries"])
    await fs.writeFile(path.join(root, "opencode.json"), "{}")
    expect(await ask()).toEqual(["file"])
    // A folder made again is another one, though it holds the same.
    fsSync.cpSync(root, path.join(tmp.path, "copy"), { recursive: true, preserveTimestamps: true })
    fsSync.rmSync(root, { recursive: true })
    fsSync.renameSync(path.join(tmp.path, "copy"), root)
    expect(await ask()).toEqual([])
    // A change its reader was told of moves the mark on.
    expect(
      await ask(async () => {
        await fs.writeFile(path.join(root, "agent", "a.md"), "three")
        await fs.writeFile(path.join(root, "opencode.json"), "{ }")
      }),
    ).toEqual(["directory", "file", "entries"])
    expect(await ask()).toEqual(["directory", "file", "entries"])
    await worker.stop()
  }, 60_000)

  test("lets an ended command no service releases go some time after its link closed, never a running one", async () => {
    await using tmp = await tmpdir()
    const worker = WorkerServe.make({ kept: 100 })
    const wire = link()
    const served = worker.connect(wire.end)
    const start = (process: ProcessID, script: string) =>
      served.receive({ type: "start", id: process, argv: ["sh", "-c", script], cwd: tmp.path, env: {}, stdin: false })
    const [ended, running, copied] = [id(), id(), id()]
    start(ended, "exit 3")
    start(running, "while [ ! -e go ]; do sleep 0.02; done")
    served.receive({ type: "x-output", id: copied, path: path.join(tmp.path, "shell", "copied.out") })
    start(copied, "echo kept")
    for (const process of [ended, copied]) await wire.until(is("exit", (message) => message.id === process))
    served.closed()
    await Bun.sleep(500)
    const again = link()
    const back = worker.connect(again.end)
    // A shell command's end stays as long as its copy: a later service asks for it.
    expect((again.messages[0] as Hello).processes.map((process) => process.id).toSorted()).toEqual(
      [running, copied].toSorted(),
    )
    back.receive({ type: "release", id: copied })
    back.closed()
    expect(worker.idle()).toBe(false)
    await fs.writeFile(path.join(tmp.path, "go"), "")
    const deadline = Date.now() + 10_000
    while (!worker.idle() && Date.now() < deadline) await Bun.sleep(20)
    expect(worker.idle()).toBe(true)
    await worker.stop()
  })

  test("runs the terminal program for the TUI's terminals, carries connections to it and keeps it through a lost link", async () => {
    await using tmp = await tmpdir()
    const before = process.env.OPENFORGE_WORKER_DIR
    process.env.OPENFORGE_WORKER_DIR = path.join(tmp.path, "w")
    const worker = WorkerServe.make()
    try {
      let req = 0
      const call = async (wire: ReturnType<typeof link>, served: ReturnType<typeof worker.connect>, start: boolean) => {
        const sent = ++req
        served.receive({ type: "x-call", req: sent, call: "pty-daemon", start })
        const reply = await wire.until(is("x-reply", (reply) => reply.req === sent))
        if (!reply.ok) throw new Error(reply.message)
        return reply.result as string
      }
      const ping = async (
        wire: ReturnType<typeof link>,
        served: ReturnType<typeof worker.connect>,
        sid: string,
        registration: { socket: string; token: string },
      ) => {
        served.receive({ type: "x-socket", sid, path: registration.socket })
        await wire.until(is("x-socket-open", (message) => message.sid === sid))
        served.receive({
          type: "x-socket-data",
          sid,
          data: ptyFrame({ token: registration.token, request: { op: "ping" } }),
        })
        return await frameOn(wire, sid)
      }

      const first = link()
      const served = worker.connect(first.end)
      // None runs until a terminal is asked for.
      expect(await call(first, served, false)).toBe("")
      const text = await call(first, served, true)
      const registration = JSON.parse(text)
      expect(registration.protocol).toBe(9)
      expect(await call(first, served, false)).toBe(text)
      // A link opens the program's socket and no other.
      served.receive({ type: "x-socket", sid: "elsewhere", path: path.join(tmp.path, "other.sock") })
      expect(await first.until(is("x-socket-closed", (message) => message.sid === "elsewhere"))).toMatchObject({
        message: "not the terminal program's socket",
      })
      expect(await ping(first, served, "a", registration)).toMatchObject({
        type: "pong",
        instance_id: registration.instance_id,
      })

      // The daemon owns it, not the link: it outlives the link and the seconds an unowned one gets.
      served.closed()
      await Bun.sleep(6_500)
      expect(worker.idle()).toBe(false)
      const second = link()
      const again = worker.connect(second.end)
      expect(await call(second, again, false)).toBe(text)
      expect(await ping(second, again, "b", registration)).toMatchObject({
        type: "pong",
        instance_id: registration.instance_id,
      })

      // Stopping the daemon stops it.
      await worker.stop()
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && (await fs.exists(registration.socket))) await Bun.sleep(20)
      expect(await fs.exists(registration.socket)).toBe(false)
    } finally {
      await worker.stop()
      if (before === undefined) delete process.env.OPENFORGE_WORKER_DIR
      else process.env.OPENFORGE_WORKER_DIR = before
    }
  }, 30_000)
})

/**
 * The first whole frame of the terminal program's protocol a link carried on `sid`, however its bytes came split: the
 * program writes a frame's length and its payload apart, so under load the length can come alone (0.0.135's and
 * 0.0.141's suites).
 */
const frameOn = async (wire: ReturnType<typeof link>, sid: string) => {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const bytes = Buffer.concat(
      wire.messages.flatMap((message) =>
        message.type === "x-socket-data" && message.sid === sid ? [Buffer.from(message.data)] : [],
      ),
    )
    if (bytes.length >= 4 && bytes.length >= bytes.readUInt32BE(0) + 4)
      return JSON.parse(bytes.subarray(4, bytes.readUInt32BE(0) + 4).toString("utf8"))
    await Bun.sleep(5)
  }
  throw new Error(`no whole frame on ${sid}`)
}

/** A request frame of the terminal program's protocol. */
const ptyFrame = (value: unknown) => {
  const payload = Buffer.from(JSON.stringify(value))
  const frame = Buffer.alloc(4 + payload.length)
  frame.writeUInt32BE(payload.length)
  payload.copy(frame, 4)
  return new Uint8Array(frame)
}

describe("worker over its socket", () => {
  test("a link's relay starts its service's daemon, a second link finds it, and another service's gets its own", async () => {
    await using tmp = await tmpdir()
    const entry = path.resolve(import.meta.dir, "../../cli/src/index.ts")
    const env = { ...process.env, OPENFORGE_WORKER_DIR: path.join(tmp.path, "w") }
    const open = async (service: string) => {
      const child = Bun.spawn([process.execPath, entry, "worker", "stdio", "--for", service], {
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
      const decoder = createStdioFrameDecoder()
      const reader = child.stdout.getReader()
      const frames: Message[] = []
      const next = async () => {
        while (frames.length === 0) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error(`relay ended: ${await new Response(child.stderr).text()}`)
          const decoded = decoder.push(chunk.value)
          if (Result.isFailure(decoded)) throw new Error("bad frame")
          frames.push(...decoded.success.map((frame) => JSON.parse(new TextDecoder().decode(frame)) as Message))
        }
        return frames.shift()!
      }
      const ping = async (n: number) => {
        const frame = encodeStdioFrame(new TextEncoder().encode(JSON.stringify({ type: "ping", n })))
        if (Result.isFailure(frame)) throw new Error("frame")
        child.stdin.write(frame.success)
        child.stdin.flush()
        expect(await next()).toEqual({ type: "pong", n })
      }
      return { child, next, ping }
    }
    const first = await open("service-a")
    const hello = (await first.next()) as Hello
    expect(hello.type).toBe("hello")
    // Another service's link while the first is up: a daemon of its own, and the first link stays.
    const other = await open("service-b")
    const theirs = (await other.next()) as Hello
    expect(theirs.instance).not.toBe(hello.instance)
    await first.ping(1)
    first.child.kill()
    await first.child.exited
    const second = await open("service-a")
    const again = (await second.next()) as Hello
    expect(again.instance).toBe(hello.instance)
    await second.ping(2)
    await other.ping(3)
    for (const link of [second, other]) {
      link.child.stdin.end()
      await link.child.exited
    }
    // A daemon outlives its links until it has been idle a while; these are stopped by the test.
    for (const service of ["service-a", "service-b"]) {
      const files = WorkerPaths.files("local", service)
      const socket = path.join(env.OPENFORGE_WORKER_DIR, path.basename(files.socket))
      process.kill(await pidIn(path.join(env.OPENFORGE_WORKER_DIR, path.basename(files.pid))), "SIGTERM")
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && (await fs.exists(socket))) await Bun.sleep(20)
      expect(await fs.exists(socket)).toBe(false)
    }
  })

  test("its daemon, a process of its own, collects its heap once it has been quiet", async () => {
    await using tmp = await tmpdir()
    const env = { ...process.env, HOME: tmp.path, OPENFORGE_WORKER_DIR: path.join(tmp.path, "w") }
    const serve = path.resolve(import.meta.dir, "../src/machine/worker/serve.ts")
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Bun.gc = (force) => console.log("collected", force)
        const { WorkerServe } = await import(${JSON.stringify(serve)}); process.exit(await WorkerServe.main({ version: "test", service: "quiet" }))`,
      ],
      { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" },
    )
    try {
      const file = path.join(env.OPENFORGE_WORKER_DIR, path.basename(WorkerPaths.files("test", "quiet").socket))
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && !(await fs.exists(file))) await Bun.sleep(10)
      const socket = net.connect(file)
      await new Promise((resolve, reject) => socket.once("data", resolve).once("error", reject))
      const frame = encodeStdioFrame(
        new TextEncoder().encode(JSON.stringify({ type: "kill", id: id(), signal: "SIGTERM" })),
      )
      if (Result.isFailure(frame)) throw new Error("frame")
      socket.write(frame.success)
      const { value } = await child.stdout.getReader().read()
      expect(new TextDecoder().decode(value)).toBe("collected true\n")
      socket.destroy()
    } finally {
      child.kill()
      await child.exited
    }
  }, 60_000)

  test("its daemon exits once its link has closed, watches or not, and lives on with a command running", async () => {
    await using tmp = await tmpdir()
    const env = { ...process.env, HOME: tmp.path, OPENFORGE_WORKER_DIR: path.join(tmp.path, "w") }
    const serve = path.resolve(import.meta.dir, "../src/machine/worker/serve.ts")
    const daemon = async (service: string, message: (id: ProcessID) => MachineExtension.ToWorkerAny) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { WorkerServe } = await import(${JSON.stringify(serve)}); process.exit(await WorkerServe.main({ version: "test", service: ${JSON.stringify(service)}, idle: 300 }))`,
        ],
        { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
      )
      const file = path.join(env.OPENFORGE_WORKER_DIR, path.basename(WorkerPaths.files("test", service).socket))
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && !(await fs.exists(file))) await Bun.sleep(10)
      const socket = net.connect(file)
      await new Promise((resolve, reject) => socket.once("data", resolve).once("error", reject))
      const answered = new Promise((resolve) => socket.once("data", resolve))
      const frame = encodeStdioFrame(new TextEncoder().encode(JSON.stringify(message(id()))))
      if (Result.isFailure(frame)) throw new Error("frame")
      const writing = setInterval(() => void fs.writeFile(path.join(tmp.path, "seen.txt"), String(Date.now())), 50)
      socket.write(frame.success)
      await answered
      clearInterval(writing)
      socket.destroy()
      return child
    }
    const watching = await daemon("watching", (id) => ({
      type: "watch",
      id,
      target: tmp.path,
      kind: "directory",
      names: [],
      ignore: ["w"],
    }))
    const busy = await daemon("busy", (id) => ({
      type: "start",
      id,
      argv: ["sleep", "60"],
      cwd: tmp.path,
      env: {},
      stdin: false,
    }))
    const code = await Promise.race([watching.exited, Bun.sleep(10_000).then(() => "still running")])
    // The other had at least as long since its link closed as the first took, and more than the idle time.
    await Bun.sleep(1_000)
    const lives = busy.exitCode === null
    watching.kill()
    busy.kill()
    await busy.exited
    expect({ code, lives }).toEqual({ code: 0, lives: true })
  }, 60_000)
})

// openforge: an upgraded service links to its own release's daemon; the commands the earlier release's daemon still runs
// for it are taken up by id and relayed, the earlier daemon serving them until they end (task gta1kpk48peq).
describe("a worker taking up an earlier release's commands", () => {
  const SERVICE = "0123456789ab"

  /** A daemon on `file`, as `WorkerServe.main` serves one, with a command started by its own (now gone) service. */
  const earlier = async (file: string, argv: ReadonlyArray<string>) => {
    const worker = WorkerServe.make()
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      WorkerServe.serveSocket(worker, socket)
    })
    await new Promise<void>((resolve) => server.listen(file, resolve))
    const own = link()
    const served = worker.connect(own.end)
    const run = ProcessID.make(`shell-${crypto.randomUUID()}`)
    served.receive({ type: "start", id: run, argv: [...argv], cwd: os.tmpdir(), env: {}, stdin: false })
    await own.until(is("output", (message) => message.id === run))
    served.closed()
    return {
      worker,
      run,
      linked: () => sockets.size,
      close: () => {
        sockets.forEach((socket) => socket.destroy())
        server.close()
      },
    }
  }

  /** Runs `body` with the daemons' folder in a temp folder of its own. */
  const inFolder = async (body: (folder: string, tmp: string) => Promise<void>) => {
    await using tmp = await tmpdir()
    const folder = path.join(tmp.path, "w")
    await fs.mkdir(folder, { mode: 0o700 })
    const before = process.env.OPENFORGE_WORKER_DIR
    process.env.OPENFORGE_WORKER_DIR = folder
    try {
      await body(folder, tmp.path)
    } finally {
      if (before === undefined) delete process.env.OPENFORGE_WORKER_DIR
      else process.env.OPENFORGE_WORKER_DIR = before
    }
  }

  const waitFor = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 10_000
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await Bun.sleep(10)
    }
  }

  test("takes up the same service's command, relays its output and end, and through a dropped link, then lets go", async () => {
    await inFolder(async (_folder, tmp) => {
      const go = path.join(tmp, "go")
      const old = await earlier(WorkerPaths.files("1.0.0", SERVICE).socket, [
        "sh",
        "-c",
        `printf before; while [ ! -e ${go} ]; do sleep 0.02; done; printf after`,
      ])
      const worker = WorkerServe.make({ version: "2.0.0", service: SERVICE })
      const wire = link()
      const served = worker.connect(wire.end)
      expect((wire.messages[0] as Hello).processes).toEqual([])
      const missing = ProcessID.make("shell-nowhere")
      served.receive({ type: "x-adopt", req: 7, ids: [old.run, missing] })
      expect(await wire.until(is("x-adopted", (message) => message.req === 7))).toMatchObject({
        processes: [{ id: old.run, state: "running", bytes: 6 }],
      })
      expect(worker.idle()).toBe(false)
      served.receive({ type: "attach", id: old.run, from: 0 })
      await wire.until(is("output", (message) => message.id === old.run))
      expect(text(wire.messages, old.run)).toBe("before")

      // The link drops; the next one finds the command in the hello and is served from where it asks.
      served.closed()
      const next = link()
      const again = worker.connect(next.end)
      expect((next.messages[0] as Hello).processes).toMatchObject([{ id: old.run, state: "running", bytes: 6 }])
      again.receive({ type: "attach", id: old.run, from: 6 })
      await fs.writeFile(go, "")
      expect(await next.until(is("exit", (message) => message.id === old.run))).toMatchObject({ code: 0, bytes: 11 })
      expect(text(next.messages, old.run)).toBe("after")

      // Released, it is gone from both, and the earlier daemon's link is given back.
      again.receive({ type: "release", id: old.run })
      await waitFor(() => old.linked() === 0, "the earlier daemon's link to end")
      await waitFor(() => old.worker.idle(), "the earlier daemon to be idle")
      again.closed()
      expect(worker.idle()).toBe(true)
      old.close()
    })
  })

  test("looks through the daemon every service shared before workers were per service, never another service's", async () => {
    await inFolder(async (folder) => {
      const shared = await earlier(path.join(folder, "0.0.109.sock"), ["sh", "-c", "printf shared; sleep 30"])
      const theirs = await earlier(WorkerPaths.files("1.0.0", "ba9876543210").socket, [
        "sh",
        "-c",
        "printf theirs; sleep 30",
      ])
      const worker = WorkerServe.make({ version: "2.0.0", service: SERVICE })
      const wire = link()
      const served = worker.connect(wire.end)
      served.receive({ type: "x-adopt", req: 1, ids: [shared.run, theirs.run] })
      const adopted = await wire.until(is("x-adopted", (message) => message.req === 1))
      expect(adopted.processes.map((listed) => listed.id)).toEqual([shared.run])
      expect(theirs.linked()).toBe(0)
      served.receive({ type: "kill", id: shared.run, signal: "SIGTERM" })
      served.receive({ type: "attach", id: shared.run, from: 0 })
      expect(await wire.until(is("exit", (message) => message.id === shared.run))).toMatchObject({
        code: null,
        signal: "SIGTERM",
      })
      served.receive({ type: "release", id: shared.run })
      await waitFor(() => shared.linked() === 0, "the shared daemon's link to end")
      for (const daemon of [shared, theirs]) {
        await daemon.worker.stop()
        daemon.close()
      }
    })
  })

  // Each machine of a service has a daemon of its own (task kt9dnz2bzkz5); releases before had one per service, which
  // every machine of it shared.
  test("looks through the same machine's daemon and the service's shared one, never another machine's", async () => {
    await inFolder(async () => {
      const mine = await earlier(WorkerPaths.files("1.0.0", SERVICE, "box").socket, [
        "sh",
        "-c",
        "printf mine; sleep 30",
      ])
      const shared = await earlier(WorkerPaths.files("0.9.0", SERVICE).socket, ["sh", "-c", "printf shared; sleep 30"])
      const alias = await earlier(WorkerPaths.files("1.0.0", SERVICE, "alias").socket, [
        "sh",
        "-c",
        "printf alias; sleep 30",
      ])
      const worker = WorkerServe.make({ version: "2.0.0", service: SERVICE, machine: "box" })
      const wire = link()
      const served = worker.connect(wire.end)
      served.receive({ type: "x-adopt", req: 1, ids: [mine.run, shared.run, alias.run] })
      const adopted = await wire.until(is("x-adopted", (message) => message.req === 1))
      expect(adopted.processes.map((listed) => listed.id).toSorted()).toEqual([mine.run, shared.run].toSorted())
      expect(alias.linked()).toBe(0)
      served.closed()
      await worker.stop()
      for (const daemon of [mine, shared, alias]) {
        await daemon.worker.stop()
        daemon.close()
      }
    })
  })

  test("tells the service when the earlier daemon goes while it still runs the command", async () => {
    await inFolder(async () => {
      const old = await earlier(WorkerPaths.files("1.0.0", SERVICE).socket, ["sh", "-c", "printf up; sleep 30"])
      const worker = WorkerServe.make({ version: "2.0.0", service: SERVICE })
      const wire = link()
      const served = worker.connect(wire.end)
      served.receive({ type: "x-adopt", req: 1, ids: [old.run] })
      await wire.until(is("x-adopted", (message) => message.req === 1))
      served.receive({ type: "attach", id: old.run, from: 0 })
      await wire.until(is("output", (message) => message.id === old.run))
      old.close()
      expect(await wire.until(is("failed", (message) => message.id === old.run))).toMatchObject({ request: "attach" })
      expect(worker.idle()).toBe(false)
      served.closed()
      expect(worker.idle()).toBe(true)
      await old.worker.stop()
    })
  })
})

// The worker's file calls keep the environment's contract, through the real frames and the home's own decoding.
environmentConformance("worker environment", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const machine = Machine.make(Environment.ID.make("box"))
    const worker = WorkerServe.make()
    const messages = yield* Queue.unbounded<Exclude<Machine.FromWorker, Hello>, Cause.Done>()
    const frames: Uint8Array[] = []
    const served = worker.connect({
      send: (message) => {
        const frame = WorkerServe.encode(message).subarray(4)
        if (message.type === "hello") return void frames.push(frame)
        Effect.runFork(
          MachineExtension.homeCodec
            .decode(frame)
            .pipe(
              Effect.flatMap((decoded) =>
                MachineExtension.isExtension(decoded) || decoded.type === "hello"
                  ? Effect.void
                  : Queue.offer(messages, decoded),
              ),
            ),
        )
      },
      close: () => undefined,
    })
    const parsed = Link.parseHello(frames[0]!)
    if (parsed._tag === "Rejected") throw new Error("the worker's hello was refused")
    yield* machine
      .connect({
        hello: parsed.hello,
        send: (message) =>
          Effect.runFork(
            MachineExtension.homeCodec
              .encode(message)
              .pipe(Effect.map((bytes) => served.receive(WorkerServe.decode(bytes)))),
          ),
        messages: Stream.fromQueue(messages),
      })
      .pipe(Effect.forkIn(scope, { startImmediately: true }))
    const root = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "worker-conformance-")))
    return {
      files: machine.environment.files,
      root: path.join(root, "root"),
      symlink: (target: string, link: string) => Effect.promise(() => fs.symlink(target, link)),
      dispose: Scope.close(scope, Exit.void).pipe(
        Effect.andThen(Effect.promise(() => fs.rm(root, { recursive: true, force: true }))),
      ),
    }
  }),
)
