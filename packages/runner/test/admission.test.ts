import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerAdmission } from "../src/admission.js"
import { RunnerPaths } from "../src/paths.js"
import { RunnerProtocol } from "../src/protocol.js"
import { service, start } from "./fixture/admission.js"
import { command, folder, run, served, until } from "./fixture/runner.js"

/** Starts `script` through a runner that asks the service at `socket`, and returns its output and exit. */
const admitted = (
  directory: string,
  runner: string,
  socket: string,
  script: string,
  extra: Partial<RunnerProtocol.Admission> = {},
) =>
  run(
    Effect.gen(function* () {
      const connection = yield* RunnerClient.connect(runner)
      const input = command(directory, script, {
        admission: {
          socket,
          command: ["sh", "-c", script],
          session: "ses_test",
          chat: "Fix the parser",
          project: "proj-a",
          ...extra,
        },
      })
      const started = yield* connection.start(input)
      const events = yield* connection.watch(input.id, { offset: 0, output: true }).pipe(Stream.runCollect)
      const output = Buffer.concat(events.flatMap((event) => (event.type === "output" ? [event.data] : []))).toString()
      const last = events.at(-1)
      if (last?.type !== "exit") throw new Error("the watch did not end with the exit")
      return { pid: started.command.pid, output, exit: last.exit }
    }),
  )

// Generous answer times where a test isn't about them: a loaded host's late answer would otherwise let the command run
// without the service.
const patient = { admission: { answer: 30_000, placed: 30_000 } }

describe("admission", () => {
  test("a started command is placed while parked, then runs, and its end is told", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const marker = path.join(host.path, "ran")
    const parked: boolean[] = []
    await using fake = await service(socket, {
      onAsk: (asked) => asked.reply(start(7)),
      onPlace: () => {
        parked.push(!fs.existsSync(marker))
        return true
      },
    })
    const result = await admitted(host.path, host.runner.directory, socket, `touch ${marker}; echo hello; exit 4`)
    expect(result.output).toBe("hello\n")
    expect(result.exit).toMatchObject({ status: "exited", code: 4 })
    expect(parked).toEqual([true])
    await until(() => fake.heard.some((request) => request.op === "closed"), "the connection's close")
    expect(fake.heard).toEqual([
      {
        op: "ask",
        ask: {
          cmd: ["sh", "-c", `touch ${marker}; echo hello; exit 4`],
          cwd: host.path,
          session: "ses_test",
          chat: "Fix the parser",
          project: "proj-a",
          lock: "auto",
          place: "later",
          say: true,
        },
      },
      { op: "place", job: 7, pid: result.pid },
      { op: "end", job: 7, exit: 4 },
      { op: "closed" },
    ])
  })

  test("an ask names the command's track, its chat's task, its agent and the chat at the top of its tree when the client gives them", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    await using fake = await service(socket, { onAsk: (asked) => asked.reply(start(3)) })
    await admitted(host.path, host.runner.directory, socket, "true", {
      track: "qf: Fix the parser",
      task: "t1",
      agent: "build",
      top: "ses_top",
      topAgent: "lead",
    })
    expect(fake.heard[0]).toMatchObject({
      op: "ask",
      ask: {
        session: "ses_test",
        chat: "Fix the parser",
        track: "qf: Fix the parser",
        task: "t1",
        agent: "build",
        top: "ses_top",
        top_agent: "lead",
      },
    })
  })

  test("a shell's script reads the gate itself; anything else runs under a shell that does", () => {
    const [gate] = RunnerAdmission.gated(["/bin/bash", "-c", ""]).slice(2)
    expect(RunnerAdmission.gated(["/bin/bash", "-c", "make"])).toEqual(["/bin/bash", "-c", `${gate}make`])
    expect(RunnerAdmission.gated(["/bin/zsh", "+o", "nomatch", "-c", "ls *.x"])).toEqual([
      "/bin/zsh",
      "+o",
      "nomatch",
      "-c",
      `${gate}ls *.x`,
    ])
    // A script file's argument named -c is no script of the shell's.
    const wrapped = RunnerAdmission.gated(["bash", "build.sh", "-c", "x"])
    expect(wrapped.slice(1, 2)).toEqual(["-c"])
    expect(wrapped.slice(-4)).toEqual(["bash", "build.sh", "-c", "x"])
    expect(RunnerAdmission.gated(["env", "make"]).slice(-3)).toEqual(["sh", "env", "make"])
  })

  test("a command that isn't a shell's script is parked all the same", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const marker = path.join(host.path, "ran")
    const parked: boolean[] = []
    await using _fake = await service(socket, {
      onAsk: (asked) => asked.reply(start(8)),
      onPlace: () => {
        parked.push(!fs.existsSync(marker))
        return true
      },
    })
    const result = await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, "", {
          argv: ["touch", marker],
          admission: { socket, command: ["touch", marker] },
        })
        yield* connection.start(input)
        const events = yield* connection.watch(input.id, { offset: 0, output: false }).pipe(Stream.runCollect)
        return events.at(-1)
      }),
    )
    expect(result).toMatchObject({ type: "exit", exit: { status: "exited", code: 0 } })
    expect(parked).toEqual([true])
    expect(fs.existsSync(marker)).toBe(true)
  })

  test("a waiting command says why in its output, then runs once started", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const marker = path.join(host.path, "ran")
    await using _fake = await service(socket, {
      onAsk: (asked) => {
        asked.reply({ op: "wait", job: 3, why: "memory is short", ahead: 2 })
        asked.reply({ op: "wait", job: 3, why: "a slot is free soon", ahead: 0, moves_to: "elsewhere" })
        // Started only once the test has seen that the command did not run while it waited.
        void until(() => fs.existsSync(path.join(host.path, "go"))).then(() => asked.reply(start(3)))
      },
    })
    const result = admitted(host.path, host.runner.directory, socket, `touch ${marker}; echo done`)
    await Bun.sleep(100)
    expect(fs.existsSync(marker)).toBe(false)
    fs.writeFileSync(path.join(host.path, "go"), "")
    const ended = await result
    expect(ended.output).toMatch(
      /^\[waiting for admission: memory is short; 2 ahead\]\n\[waiting for admission: a slot is free soon; about to move to elsewhere\]\n\[admitted after [\d.]+ s\]\ndone\n$/,
    )
    expect(ended.exit).toMatchObject({ status: "exited", code: 0 })
  })

  test("a refused command never runs and ends with the service's code and reason", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const marker = path.join(host.path, "ran")
    await using fake = await service(socket, {
      onAsk: (asked) => asked.reply({ op: "refused", job: 5, code: 75, why: "it would not fit in memory" }),
    })
    const result = await admitted(host.path, host.runner.directory, socket, `touch ${marker}`)
    expect(result.output).toBe("[refused by admission (exit 75): it would not fit in memory]\n")
    expect(result.exit).toMatchObject({ status: "exited", code: 75 })
    expect(fs.existsSync(marker)).toBe(false)
    expect(fake.heard.map((request) => request.op)).toEqual(["ask", "closed"])
  })

  test("a running command the service stops ends with its code", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    await using _fake = await service(socket, {
      onAsk: (asked) => asked.reply(start(9)),
      onPlace: (_pid, asked) => {
        setTimeout(() => asked.reply({ op: "stop", job: 9, code: 74, why: "it passed its memory cap" }), 50)
        return true
      },
    })
    const result = await admitted(host.path, host.runner.directory, socket, "echo started; sleep 30")
    expect(result.output).toBe("started\n[stopped by admission (exit 74): it passed its memory cap]\n")
    expect(result.exit).toMatchObject({ status: "exited", code: 74 })
  })

  test("a line the service says stands in a running command's output, and the command goes on to its own end", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const said = path.join(host.path, "said")
    await using _fake = await service(socket, {
      onAsk: (asked) => asked.reply(start(9)),
      onPlace: (_pid, asked) => {
        void until(() => fs.existsSync(said), "the command's first half").then(() =>
          asked.reply({ op: "say", job: 9, why: "a process of it was ended" }),
        )
        return true
      },
    })
    const result = await admitted(
      host.path,
      host.runner.directory,
      socket,
      `printf half; touch ${said}; while ! grep -q 'was ended' ${host.path}/*.out ${host.path}/*/*.out 2>/dev/null; do sleep 0.05; done; echo on; exit 3`,
    )
    expect(result.output).toBe("half\n[admission: a process of it was ended]\non\n")
    expect(result.exit).toMatchObject({ status: "exited", code: 3 })
  })

  test("without a service the command runs as without admission, and the runner warns once", async () => {
    const warnings: string[] = []
    await using host = await served({ log: (line) => warnings.push(line) })
    const socket = path.join(host.path, "absent.sock")
    const first = await admitted(host.path, host.runner.directory, socket, "echo one")
    const second = await admitted(host.path, host.runner.directory, socket, "echo two")
    expect([first.output, second.output]).toEqual(["one\n", "two\n"])
    expect(second.exit).toMatchObject({ status: "exited", code: 0 })
    expect(warnings).toEqual([
      `the admission service at ${socket} is absent; commands run without it, and this is said only once`,
    ])
  })

  test("a service that is down (its socket left behind) lets the command run", async () => {
    const warnings: string[] = []
    await using host = await served({ log: (line) => warnings.push(line) })
    // A path nothing listens on refuses the connection, as the socket a dead service left behind does.
    const socket = path.join(host.path, "down.sock")
    fs.writeFileSync(socket, "")
    const result = await admitted(host.path, host.runner.directory, socket, "echo ran")
    expect(result.output).toBe("ran\n")
    expect(warnings).toHaveLength(1)
  })

  test("a slow service lets the command run after the answer timeout, and its late start goes unheeded", async () => {
    const warnings: string[] = []
    await using host = await served({ log: (line) => warnings.push(line), admission: { answer: 100 } })
    const socket = path.join(host.path, "admission.sock")
    await using fake = await service(socket, {
      onAsk: (asked) => setTimeout(() => asked.reply(start(11)), 500),
    })
    const result = await admitted(host.path, host.runner.directory, socket, "echo ran")
    expect(result.output).toBe("ran\n")
    expect(warnings).toEqual([
      `the admission service at ${socket} did not answer in time; commands run without it, and this is said only once`,
    ])
    await until(() => fake.heard.some((request) => request.op === "closed"), "the connection's close")
    expect(fake.heard.map((request) => request.op)).toEqual(["ask", "closed"])
  })

  test("a service that does not place the command in time lets it run all the same", async () => {
    const warnings: string[] = []
    await using host = await served({ log: (line) => warnings.push(line), admission: { answer: 30_000, placed: 100 } })
    const socket = path.join(host.path, "admission.sock")
    await using _fake = await service(socket, { onAsk: (asked) => asked.reply(start(12)), onPlace: () => false })
    const result = await admitted(host.path, host.runner.directory, socket, "echo ran")
    expect(result.output).toBe("ran\n")
    expect(warnings[0]).toContain("did not place a command in time")
  })

  test("a place the service refuses lets the command run", async () => {
    const warnings: string[] = []
    await using host = await served({ ...patient, log: (line) => warnings.push(line) })
    const socket = path.join(host.path, "admission.sock")
    await using _fake = await service(socket, {
      onAsk: (asked) => asked.reply(start(13)),
      onPlace: (pid, asked) => {
        asked.reply({ op: "error", why: `${pid} does not descend from the asker` })
        return false
      },
    })
    const result = await admitted(host.path, host.runner.directory, socket, "echo ran")
    expect(result.output).toBe("ran\n")
    expect(warnings[0]).toContain("does not descend from the asker")
  })

  test("a running command's job is taken back from a service that restarted, and its end is told there", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const go = path.join(host.path, "go")
    const before = await service(socket, { onAsk: (asked) => asked.reply(start(21)) })
    const result = admitted(
      host.path,
      host.runner.directory,
      socket,
      `while [ ! -e ${go} ]; do sleep 0.02; done; exit 3`,
    )
    await before.heardOf("place")
    await before.stop()
    await using after = await service(socket, { onAsk: () => {} })
    await after.heardOf("resume")
    fs.writeFileSync(go, "")
    expect((await result).exit).toMatchObject({ status: "exited", code: 3 })
    await after.heardOf("closed")
    expect(after.heard).toEqual([{ op: "resume", job: 21 }, { op: "end", job: 21, exit: 3 }, { op: "closed" }])
  })

  test("a command that ended while the service was away is told ended once it is back", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const go = path.join(host.path, "go")
    const before = await service(socket, { onAsk: (asked) => asked.reply(start(22)) })
    const result = admitted(
      host.path,
      host.runner.directory,
      socket,
      `while [ ! -e ${go} ]; do sleep 0.02; done; exit 5`,
    )
    await before.heardOf("place")
    await before.stop()
    fs.writeFileSync(go, "")
    expect((await result).exit).toMatchObject({ status: "exited", code: 5 })
    await using after = await service(socket, { onAsk: () => {} })
    await after.heardOf("closed")
    expect(after.heard).toEqual([{ op: "resume", job: 22 }, { op: "end", job: 22, exit: 5 }, { op: "closed" }])
  })

  test("a waiting command keeps waiting while the service restarts, and runs once the service starts it", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const marker = path.join(host.path, "ran")
    const before = await service(socket, {
      onAsk: (asked) => asked.reply({ op: "wait", job: 23, why: "memory is short", ahead: 1 }),
    })
    const result = admitted(host.path, host.runner.directory, socket, `touch ${marker}; echo done`)
    await before.heardOf("ask")
    await Bun.sleep(100)
    await before.stop()
    const ran: boolean[] = []
    await using after = await service(socket, {
      onAsk: () => {},
      onResume: (_job, reply) => {
        ran.push(fs.existsSync(marker))
        reply({ op: "resumed", job: 23 })
        reply(start(23))
        return false
      },
    })
    const ended = await result
    expect(ran).toEqual([false])
    expect(ended.output).toMatch(
      /^\[waiting for admission: memory is short; 1 ahead\]\n\[admitted after [\d.]+ s\]\ndone\n$/,
    )
    await after.heardOf("closed")
    expect(after.heard.map((request) => request.op)).toEqual(["resume", "place", "end", "closed"])
  })

  test("a waiting command runs without a service that came back without its job, or not in time", async () => {
    for (const back of [true, false]) {
      const warnings: string[] = []
      await using host = await served({
        admission: { ...patient.admission, back: back ? 30_000 : 200 },
        log: (line) => warnings.push(line),
      })
      const socket = path.join(host.path, "admission.sock")
      const before = await service(socket, {
        onAsk: (asked) => asked.reply({ op: "wait", job: 24, why: "busy", ahead: 0 }),
      })
      const result = admitted(host.path, host.runner.directory, socket, "echo ran")
      await before.heardOf("ask")
      await Bun.sleep(100)
      await before.stop()
      const after = back
        ? await service(socket, {
            onAsk: () => {},
            onResume: (job, reply) => {
              reply({ op: "error", why: `job ${job} was not left by a restart` })
              return false
            },
          })
        : undefined
      expect((await result).output).toBe("[waiting for admission: busy]\nran\n")
      expect(warnings[0]).toContain(back ? "was not left by a restart" : "did not come back")
      await after?.[Symbol.asyncDispose]()
    }
  })

  test("a waiting command runs without a service that came back and never answers", async () => {
    const warnings: string[] = []
    await using host = await served({
      admission: { ...patient.admission, back: 1_000 },
      log: (line) => warnings.push(line),
    })
    const socket = path.join(host.path, "admission.sock")
    const before = await service(socket, {
      onAsk: (asked) => asked.reply({ op: "wait", job: 25, why: "busy", ahead: 0 }),
    })
    const result = admitted(host.path, host.runner.directory, socket, "echo ran")
    await before.heardOf("ask")
    await Bun.sleep(100)
    await before.stop()
    await using after = await service(socket, { onAsk: () => {}, onResume: () => false })
    await after.heardOf("resume")
    expect((await result).output).toBe("[waiting for admission: busy]\nran\n")
    expect(warnings[0]).toContain("did not come back")
    await after.heardOf("closed")
    expect(after.heard).toEqual([{ op: "resume", job: 25 }, { op: "closed" }])
  })

  test("a command being placed runs without a service that came back and never answers", async () => {
    const warnings: string[] = []
    await using host = await served({
      admission: { ...patient.admission, back: 1_000 },
      log: (line) => warnings.push(line),
    })
    const socket = path.join(host.path, "admission.sock")
    const before = await service(socket, { onAsk: (asked) => asked.reply(start(26)), onPlace: () => false })
    const result = admitted(host.path, host.runner.directory, socket, "echo ran")
    await before.heardOf("place")
    await before.stop()
    await using after = await service(socket, { onAsk: () => {}, onResume: () => false })
    await after.heardOf("resume")
    expect((await result).output).toBe("ran\n")
    expect(warnings[0]).toContain("did not come back")
    await after.heardOf("closed")
    expect(after.heard).toEqual([{ op: "resume", job: 26 }, { op: "closed" }])
  })

  test("a running command goes on without a service that came back and never answers", async () => {
    await using host = await served({ admission: { ...patient.admission, back: 1_000 } })
    const socket = path.join(host.path, "admission.sock")
    const go = path.join(host.path, "go")
    const before = await service(socket, { onAsk: (asked) => asked.reply(start(27)) })
    const result = admitted(
      host.path,
      host.runner.directory,
      socket,
      `while [ ! -e ${go} ]; do sleep 0.02; done; exit 6`,
    )
    await before.heardOf("place")
    await before.stop()
    await using after = await service(socket, { onAsk: () => {}, onResume: () => false })
    await after.heardOf("closed")
    fs.writeFileSync(go, "")
    expect((await result).exit).toMatchObject({ status: "exited", code: 6 })
    expect(after.heard).toEqual([{ op: "resume", job: 27 }, { op: "closed" }])
  })

  test.each(["gone", "back and silent"])(
    "a process that hosts a runner ends with it, though the end of a command waits for its service (%s)",
    async (state) => {
      await using directory = await folder()
      const runner = path.join(directory.path, "runner")
      const socket = path.join(directory.path, "admission.sock")
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture", "hosted.ts"), runner], {
        stdio: ["ignore", "ignore", "inherit"],
      })
      try {
        await until(() => fs.existsSync(RunnerPaths.socket(runner)))
        const before = await service(socket, { onAsk: (asked) => asked.reply(start(28)) })
        await run(
          Effect.gen(function* () {
            const connection = yield* RunnerClient.connect(runner)
            yield* connection.start(
              command(directory.path, "sleep 60", { admission: { socket, command: ["sleep", "60"] } }),
            )
            yield* Effect.promise(() => before.heardOf("place"))
            yield* Effect.promise(() => before.stop())
          }),
        )
        const after = state === "gone" ? undefined : await service(socket, { onAsk: () => {}, onResume: () => false })
        await after?.heardOf("resume")
        child.kill("SIGTERM")
        expect(await child.exited).toBe(0)
        await after?.[Symbol.asyncDispose]()
      } finally {
        child.kill("SIGKILL")
      }
    },
  )

  test("a parked command that is stopped ends without running, and its job ends with the connection", async () => {
    await using host = await served(patient)
    const socket = path.join(host.path, "admission.sock")
    const marker = path.join(host.path, "ran")
    await using fake = await service(socket, {
      onAsk: (asked) => asked.reply({ op: "wait", job: 14, why: "busy", ahead: 1 }),
    })
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, `touch ${marker}`, {
          admission: { socket, command: ["touch", marker] },
        })
        yield* connection.start(input)
        yield* Effect.promise(() => until(() => fake.heard.length > 0, "the ask"))
        yield* connection.signal(input.id, "SIGTERM")
        const events = yield* connection.watch(input.id, { offset: 0, output: false }).pipe(Stream.runCollect)
        expect(events.at(-1)).toMatchObject({ type: "exit", exit: { status: "killed" } })
      }),
    )
    await until(() => fake.heard.some((request) => request.op === "closed"), "the connection's close")
    expect(fake.heard.map((request) => request.op)).toEqual(["ask", "closed"])
    expect(fs.existsSync(marker)).toBe(false)
  })
})
