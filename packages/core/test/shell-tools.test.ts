import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { Effect } from "effect"
import { Shell } from "@opencode/core/shell"
import { ShellTools } from "@opencode/core/shell/tools"
import type { FromWorkerAny } from "../src/machine/extension"
import { type Hello, ProcessID } from "../src/machine/wire"
import { WorkerServe } from "../src/machine/worker/serve"
import { eventually, machine } from "./fixture/runner"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The process tools an agent's commands get: `pgrep -f` and `pkill -f` don't match the shells that run them. Each
// command has a deadline of its own, so a wait that finds itself is stopped and fails its test instead of hanging it.

// Below the 30 s a test gets, so that such a wait still tells of itself. A single `pgrep -f` reads every process of the
// computer: 0.45 s of processor time beside 1,500. In 40 rounds with six busy loops on the tests' two threads (23 Dec
// 2026, task g6bva2f743r4) all 320 waits ended by themselves, the longest after 8.8 s, 52 of them after more than 5 s.
const LIMIT = 20_000
const posix = Bun.which("pgrep") ? it.live : it.live.skip
const linux = Bun.which("pgrep") && process.platform === "linux" ? it.live : it.live.skip

/** A pattern nothing else on this computer has in its command line. */
const unique = () => `openforge-shell-tools-${crypto.randomUUID()}`

const run = (command: string, shell = "/bin/sh", env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const service = yield* Shell.Service
    const info = yield* service.create({ shell, command, timeout: LIMIT }, (invocation) =>
      Effect.sync(() => void Object.assign(invocation.env, env)),
    )
    const result = yield* service.result(info)
    return { status: result.info.status, exit: result.info.exit, output: result.capture?.output }
  })

const ended = (output: string) => ({ status: "exited" as const, exit: 0, output })

/** A process of the test's own whose command line holds `mark`. */
const target = (folder: string, mark: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const file = path.join(folder, `${mark}.sh`)
      fs.writeFileSync(file, "while :; do sleep 0.05; done\n")
      return Bun.spawn(["/bin/sh", file], { stdio: ["ignore", "ignore", "ignore"] })
    }),
    (child) =>
      Effect.promise(() => {
        child.kill("SIGKILL")
        return child.exited
      }),
  )

const waits: Record<string, (mark: string) => string> = {
  "a quoted pattern": (mark) => `while pgrep -f "${mark}" >/dev/null; do sleep 0.05; done; echo done`,
  "a pattern in a variable": (mark) => `P='${mark}'; while pgrep -f "$P" >/dev/null; do sleep 0.05; done; echo done`,
  "a regular expression": (mark) => `while pgrep -f '${mark}|${mark}.*x' >/dev/null; do sleep 0.05; done; echo done`,
  "a substitution": (mark) => `while [ -n "$(pgrep -af ${mark})" ]; do sleep 0.05; done; echo done`,
  "a pipe": (mark) => `while pgrep -f ${mark} | grep -q .; do sleep 0.05; done; echo done`,
  "a shell in the shell": (mark) => `sh -c 'while pgrep -f ${mark} >/dev/null; do sleep 0.05; done; echo done'; true`,
  "a loop in the background": (mark) => `(while pgrep -f ${mark} >/dev/null; do sleep 0.05; done; echo done) & wait`,
}

describe("a command's process tools", () => {
  posix("a wait on a pattern only its own command line holds ends", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        const results = yield* Effect.forEach(
          Object.entries(waits),
          ([name, wait]) => run(wait(unique())).pipe(Effect.map((result) => [name, result] as const)),
          { concurrency: "unbounded" },
        )
        expect(Object.fromEntries(results)).toEqual(
          Object.fromEntries(Object.keys(waits).map((name) => [name, ended("done\n")])),
        )
      }).pipe(Effect.provide(host.service()))
    }),
  )

  for (const shell of ["bash", "zsh"])
    (Bun.which(shell) ? posix : it.live.skip)(`such a wait ends in ${shell}`, () =>
      Effect.gen(function* () {
        const host = yield* machine
        expect(yield* run(waits["a quoted pattern"]!(unique()), shell).pipe(Effect.provide(host.service()))).toEqual(
          ended("done\n"),
        )
      }),
    )

  posix("a kill by a pattern its own command line holds leaves its shell running", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        for (const signal of ["", "-9", "-KILL"])
          expect(yield* run(`pkill ${signal} -f "${unique()}"; echo "after $?"`)).toEqual(ended("after 1\n"))
        const mark = unique()
        const child = yield* target(host.tmp, mark)
        expect(yield* run(`pkill -9 -f "${mark}"; echo "after $?"`)).toEqual(ended("after 0\n"))
        yield* Effect.promise(() => child.exited)
        expect(child.signalCode).toBe("SIGKILL")
      }).pipe(Effect.scoped, Effect.provide(host.service()))
    }),
  )

  posix("a wait on another process lasts until that process ends", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        for (const bracketed of [false, true]) {
          const mark = unique()
          const child = yield* target(host.tmp, mark)
          const pattern = bracketed ? `[${mark[0]}]${mark.slice(1)}` : mark
          const info = yield* shell.create({
            shell: "/bin/sh",
            command: `while pgrep -f "${pattern}"; do sleep 0.05; done; echo done`,
            timeout: LIMIT,
          })
          // Found more than once, and by its own pid alone: the wait goes round while the process runs.
          yield* eventually(() => fs.readFileSync(info.file, "utf8").split("\n").length > 3, "the wait's rounds")
          expect((yield* shell.get(info.id)).status).toBe("running")
          child.kill("SIGKILL")
          const result = yield* shell.result(info)
          expect(result.info).toMatchObject({ status: "exited", exit: 0 })
          expect(new Set(result.capture?.output.split("\n"))).toEqual(new Set([String(child.pid), "done", ""]))
        }
      }).pipe(Effect.scoped, Effect.provide(host.service()))
    }),
  )

  posix("another command's shell is still found by what its command line holds", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const mark = unique()
        const other = yield* shell.create({ shell: "/bin/sh", command: `: ${mark}; sleep 30; :`, timeout: LIMIT })
        yield* Effect.addFinalizer(() => shell.stop(other.id).pipe(Effect.ignore))
        expect(yield* run(`pgrep -f ${mark}`)).toEqual(ended(`${other.pid}\n`))
      }).pipe(Effect.scoped, Effect.provide(host.service()))
    }),
  )

  posix("a command that only names the tools runs as it is", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        const wait = `while pgrep -f "${unique()}"; do sleep 1; done; pkill -f x`
        expect(yield* run(`printf '%s' '${wait}'`)).toEqual(ended(wait))
        expect(yield* run(`cat <<'END'\n${wait}\nEND`)).toEqual(ended(`${wait}\n`))
        expect(yield* run(`echo '${wait}' | grep -c 'pgrep -f'`)).toEqual(ended("1\n"))
      }).pipe(Effect.provide(host.service()))
    }),
  )

  linux("without -f, and for what doesn't match, the tools are the system's own", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        expect(yield* run(`pgrep -x sh | grep -cx $$`)).toEqual(ended("1\n"))
        expect(yield* run(`pgrep -v -f ${unique()} | grep -cx $PPID`)).toEqual(ended("1\n"))
      }).pipe(Effect.provide(host.service()))
    }),
  )

  linux("a command that finds no such tool on its PATH still finds none", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const empty = path.join(host.tmp, "empty")
      fs.mkdirSync(empty)
      expect(
        yield* run("command -v pgrep || echo none", "/bin/sh", { PATH: empty }).pipe(Effect.provide(host.service())),
      ).toEqual(ended("none\n"))
    }),
  )

  posix("on a machine, a wait that finds itself ends and a kill leaves its shell", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const worker = WorkerServe.make({ tools: path.join(host.tmp, "tools") })
      yield* Effect.addFinalizer(() => Effect.promise(() => worker.stop()))
      const messages: Array<FromWorkerAny | Hello> = []
      const served = worker.connect({ send: (message) => void messages.push(message), close: () => {} })
      const id = ProcessID.make(crypto.randomUUID())
      const command = `pkill -f ${unique()}; ${waits["a quoted pattern"]!(unique())}`
      served.receive({ type: "start", id, argv: ["/bin/sh", "-c", command], cwd: host.tmp, env: {}, stdin: false })
      const limit = setTimeout(() => served.receive({ type: "kill", id, signal: "SIGKILL" }), LIMIT)
      yield* eventually(() => messages.some((message) => message.type === "exit"), "the command's end")
      clearTimeout(limit)
      expect(messages.find((message) => message.type === "exit")).toMatchObject({ code: 0 })
      expect(
        Buffer.concat(messages.flatMap((message) => (message.type === "output" ? [message.data] : []))).toString(),
      ).toBe("done\n")
    }),
  )
})

describe("the process tools' folder", () => {
  /** A folder with a pgrep that prints its arguments, and says it can leave out its ancestors when `able`. */
  const fake = (folder: string, able: boolean) => {
    fs.mkdirSync(folder)
    fs.writeFileSync(
      path.join(folder, "pgrep"),
      `#!/bin/sh\nif [ "$1" = --help ]; then echo "${able ? " -A, --ignore-ancestors" : "Usage"}"; exit; fi\necho "$@"\n`,
      { mode: 0o755 },
    )
    return folder
  }
  const pgrep = (env: Record<string, string>, args: string[]) =>
    Bun.spawnSync(["/bin/sh", "-c", 'pgrep "$@"', "sh", ...args], { env })
      .stdout.toString()
      .trim()
  const only = process.platform === "win32" ? test.skip : test

  only("leaves out the ancestors only for a match on whole command lines", async () => {
    await using tmp = await tmpdir()
    const env = ShellTools.make(
      path.join(tmp.path, "tools"),
      "linux",
    )({ PATH: fake(path.join(tmp.path, "real"), true) })
    for (const args of ["-f x", "-af x", "-fu me x", "-u me -f x", "x -f", "--full x", "-9 -f x", "-f -- -v"])
      expect(pgrep(env, args.split(" "))).toBe(`--ignore-ancestors ${args}`)
    for (const args of ["x", "-x x", "-u me x", "-- -f", "--signal KILL x", "-vf x", "-f --inverse x"])
      expect(pgrep(env, args.split(" "))).toBe(args)
  })

  only("runs a pgrep without that option as it is", async () => {
    await using tmp = await tmpdir()
    const env = ShellTools.make(
      path.join(tmp.path, "tools"),
      "linux",
    )({ PATH: fake(path.join(tmp.path, "real"), false) })
    expect(pgrep(env, ["-f", "a  b"])).toBe("-f a  b")
  })

  /**
   * A pkill that only writes down what it is given, beside a pgrep that lists `$MATCHES` for a pattern, `$OUTSIDE` for
   * parent 0 and `$OPENFORGE` for the programs of that name: nothing here can signal.
   */
  const tools = (folder: string) => {
    const real = path.join(folder, "real")
    fs.mkdirSync(real)
    const list = `case "$*" in "-P 0") echo $OUTSIDE ;; "-x openforge") echo $OPENFORGE ;; *) echo "$@" >>"$LISTED"; [ -n "$MATCHES" ] || exit 1; echo $MATCHES ;; esac`
    for (const [name, script] of [
      ["pkill", 'echo "$@"'],
      ["pgrep", list],
    ])
      fs.writeFileSync(
        path.join(real, name!),
        `#!/bin/sh\nif [ "$1" = --help ]; then echo " -A, --ignore-ancestors"; exit; fi\n${script}\n`,
        { mode: 0o755 },
      )
    const listed = path.join(folder, "listed")
    const env = {
      ...ShellTools.make(path.join(folder, "tools"), "linux")({ PATH: `${real}:/usr/bin:/bin`, LISTED: listed }),
      OUTSIDE: "1 11",
      MATCHES: "4242 4243",
      TMPDIR: fs.realpathSync(os.tmpdir()),
    }
    const pkill = (args: string[], matches: Record<string, string> = {}) => {
      fs.rmSync(listed, { force: true })
      const ran = Bun.spawnSync(["/bin/sh", "-c", 'pkill "$@"', "sh", ...args], { env: { ...env, ...matches } })
      return {
        code: ran.exitCode,
        signalled: ran.stdout.toString().trim(),
        said: ran.stderr.toString().trim(),
        listed: fs.existsSync(listed) ? fs.readFileSync(listed, "utf8").trim() : undefined,
      }
    }
    return Object.assign(pkill, { env })
  }

  only(
    "a pkill of the first process's children, of parent 1 or of no number is refused before anything is signalled",
    async () => {
      await using tmp = await tmpdir()
      const pkill = tools(tmp.path)
      for (const args of [
        ["-P", "0"],
        ["-P", "1"],
        ["-P", ""],
        ["-P0"],
        ["-P", "4242,0"],
        ["-P", ",4242"],
        ["-P", "4242", "-P", "0", "node"],
        ["-TERM", "-P", "0"],
        ["-9", "-P", "1", "-x", "sleep"],
        ["-SIGKILL", "-fP", "0", "node"],
        ["-u", "me", "-P", "0"],
        ["--parent", "0"],
        ["--parent=1"],
        ["--par=0"],
        ["--signal", "KILL", "--parent", "0"],
        ["node", "-P", "0"],
      ]) {
        const ran = pkill(args)
        expect([args, ran.code, ran.signalled]).toEqual([args, 3, ""])
        expect(ran.said).toStartWith("pkill: refused by openforge, nothing was signalled: ")
        expect(ran.said).toEndWith("Stop your own by its number: kill <pid>")
        expect(ran.said).not.toContain("\n")
      }
    },
  )

  only("a pkill that would also hit the first process, or one opened from outside, is refused", async () => {
    await using tmp = await tmpdir()
    const pkill = tools(tmp.path)
    for (const [matches, pid] of [
      ["4242 1", 1],
      ["11 4242", 11],
    ] as const)
      for (const args of [
        ["-f", "e"],
        ["-g", "1"],
        ["-9", "-s", "1"],
        ["-9", "-F", "file"],
      ]) {
        const ran = pkill(args, { MATCHES: matches })
        expect([args, ran.code, ran.signalled]).toEqual([args, 3, ""])
        expect(ran.said).toContain(`it also matches ${pid}, the first process or one opened from outside`)
      }
  })

  linux("an installed openforge is spared, and one of the agent's own is not", () =>
    Effect.promise(async () => {
      await using tmp = await tmpdir()
      const pkill = tools(tmp.path)
      // Beside this file: in a temporary folder no openforge counts as installed.
      const root = fs.mkdtempSync(path.join(import.meta.dir, ".fixture-tools-"))
      /** An openforge released into `home`: a shell under its name, whose `serve` and `runner` are scripts. */
      const release = (home: string, runner = "") => {
        const folder = path.join(home, ".local/share/openforge/releases/1")
        fs.mkdirSync(folder, { recursive: true })
        fs.copyFileSync(fs.realpathSync("/bin/sh"), path.join(folder, "openforge"))
        fs.writeFileSync(path.join(folder, "serve"), "while :; do sleep 0.1; done\n")
        fs.writeFileSync(path.join(folder, "runner"), runner)
        return folder
      }
      const installed = release(path.join(root, "home"))
      const temporary = release(path.join(tmp.path, "home"))
      const serve = (cwd: string, home: string) =>
        Bun.spawn([path.join(cwd, "openforge"), "serve"], {
          cwd,
          env: { PATH: "/usr/bin:/bin", HOME: home },
          stdio: ["ignore", "ignore", "ignore"],
        })
      const started = [
        serve(installed, path.join(root, "home")),
        serve(installed, path.join(root, "isolated")),
        serve(temporary, path.join(tmp.path, "home")),
      ]
      try {
        const [service, isolated, throwaway] = started.map((child) => String(child.pid))
        // Its program is there a moment after its number is.
        await eventually(
          () => started.every((child) => fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf8").includes("serve")),
          "the services' start",
        )
        const OPENFORGE = [service, isolated, throwaway].join(" ")
        // Each under a runner of its own, as a chat's commands are: the services beside it are none of the command's.
        const own = release(path.join(tmp.path, "own"), 'sh -c "$SCRIPT"; code=$?; exit $code\n')
        const under = (script: string, env: Record<string, string> = {}) => {
          const ran = Bun.spawnSync([path.join(own, "openforge"), "runner"], {
            cwd: own,
            env: { ...pkill.env, OPENFORGE, SCRIPT: script, ...env },
          })
          return { code: ran.exitCode, signalled: ran.stdout.toString().trim(), said: ran.stderr.toString().trim() }
        }
        const refused = under("pkill -g 4242", { MATCHES: `4242 ${service}` })
        expect(refused).toMatchObject({ code: 3, signalled: "" })
        expect(refused.said).toContain(`it also matches ${service}, an installed openforge's service or runner`)
        for (const other of [isolated, throwaway])
          expect(under(`pkill -g ${other}`, { MATCHES: other! })).toEqual({
            code: 0,
            signalled: `-g ${other}`,
            said: "",
          })
        // The same installed program, started by the command that stops it.
        const below = `cd "${installed}"; HOME="${path.join(root, "home")}" ./openforge serve >/dev/null 2>&1 & own=$!; sleep 0.2
          MATCHES=$own OPENFORGE=$own pkill -P $$; kill $own`
        expect(under(below)).toEqual({ code: 0, signalled: expect.stringMatching(/^-P \d+$/), said: "" })
        // The runner a command runs under, wherever that one is installed.
        const runner = under("export MATCHES=$PPID; pkill -u me; exit $?")
        expect(runner).toMatchObject({ code: 3, signalled: "" })
        expect(runner.said).toMatch(/it also matches \d+, an installed openforge's service or runner/)
      } finally {
        for (const child of started) child.kill("SIGKILL")
        fs.rmSync(root, { recursive: true, force: true })
      }
    }),
  )

  only("any other pkill gets what it was given, and what it matches is asked without its signal", async () => {
    await using tmp = await tmpdir()
    const pkill = tools(tmp.path)
    for (const [args, listed] of [
      [["-P", "4242"], "-P 4242"],
      [["-TERM", "-P", "4242"], "-P 4242"],
      [["-sigterm", "-P", "1042"], "-P 1042"],
      [["-STOP", "1"], "1"],
      [["-9", "-g", "1042,10"], "-g 1042,10"],
      [["-P", "4242", "-KILL", "-x", "a b"], "-P 4242 -x a b"],
      [["-exP", "4242", "node"], "-xP 4242 node"],
      [["--signal", "INT", "--parent=4242"], "--parent=4242"],
      [["--signal=INT", "-s", "4242"], "-s 4242"],
      [["-q", "7", "-e", "node"], "node"],
      [["-u", "0", "-x", "node"], "-u 0 -x node"],
      [["-HUP", "--", "-P"], "-- -P"],
    ] as const) {
      const ran = pkill([...args])
      expect([args, ran]).toEqual([args, { code: 0, signalled: args.join(" "), said: "", listed }])
    }
    expect(pkill(["-ef", "node"])).toMatchObject({
      signalled: "--ignore-ancestors -ef node",
      listed: "--ignore-ancestors -f node",
    })
    expect(pkill(["-P", "4242"], { MATCHES: "" })).toMatchObject({ signalled: "-P 4242", said: "" })
    // Signal 0 and a question about the tool reach nobody.
    expect(pkill(["-0", "-f", "e"], { MATCHES: "1" }).signalled).toBe("--ignore-ancestors -0 -f e")
    expect(pkill(["--version"], { MATCHES: "1" }).signalled).toBe("--version")
  })

  only("two of them on one PATH, in any order and twice, reach the system's tool", async () => {
    await using tmp = await tmpdir()
    const [one, two] = ["one", "two"].map((name) => ShellTools.make(path.join(tmp.path, name), "linux"))
    const env = one!(two!(one!(two!({ PATH: fake(path.join(tmp.path, "real"), true) }))))
    expect(pgrep(env, ["-f", "x"])).toEndWith("-f x")
    expect(pgrep(env, ["x"])).toBe("x")
  })

  only("is written again when it goes, and leaves alone what it can't help", async () => {
    await using tmp = await tmpdir()
    const folder = path.join(tmp.path, "tools")
    const real = fake(path.join(tmp.path, "real"), true)
    const tools = ShellTools.make(folder, "linux")
    tools({ PATH: real })
    // Only what the system has: there is no pkill beside this pgrep.
    expect(fs.readdirSync(folder)).toEqual(["pgrep"])
    fs.rmSync(folder, { recursive: true })
    expect(pgrep(tools({ PATH: real }), ["-f", "x"])).toBe("--ignore-ancestors -f x")

    expect(tools({ HOME: "/" })).toEqual({ HOME: "/" })
    expect(ShellTools.make(folder, "darwin")({ PATH: real })).toEqual({ PATH: real })
    const file = path.join(tmp.path, "file")
    fs.writeFileSync(file, "")
    expect(ShellTools.make(path.join(file, "tools"), "linux")({ PATH: real })).toEqual({ PATH: real })
  })
})
