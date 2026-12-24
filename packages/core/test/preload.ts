import fs from "fs"
import os from "os"
import path from "path"
import { TestIsolation } from "./isolation"

process.env.OPENCODE_DB = ":memory:"
// Git Bash exports SHELL=/usr/bin/bash. Windows tests expect the platform default shell, PowerShell.
if (process.platform === "win32") delete process.env.SHELL

// openforge: a test process starts with its test home as HOME, as `script/test.ts` starts `bun test`: Bun reads HOME for
// `os.homedir()` only as a process starts, so a home set here would not reach code importing `homedir` by name, which
// would then read and write the real home (workspace issue my7bhzrshbqz). A `bun test` begun with another HOME runs
// again as a child with the test home, its arguments and output passed through (on Linux, which keeps a process's
// arguments in /proc; elsewhere it refuses), and exits with the child's code before any test runs here.
if (!process.env.OPENCODE_TEST_HOME || process.env.HOME !== process.env.OPENCODE_TEST_HOME) {
  if (process.env.NODE_ENV === "test") {
    const command = process.platform === "linux" ? fs.readFileSync("/proc/self/cmdline", "utf8").split("\0") : []
    if (command.length < 2) {
      console.error("This test run's HOME isn't a test home: run `bun run test` in packages/core instead.")
      process.exit(1)
    }
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-")))
    fs.mkdirSync(path.join(home, "tmp"))
    const child = Bun.spawnSync({
      cmd: [process.execPath, ...command.slice(1, -1)],
      env: TestIsolation.environment(home),
      stdio: ["inherit", "inherit", "inherit"],
    })
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
    process.exit(child.exitCode ?? 1)
  }
  // Not a test run but a process a test starts with a home of its own, such as `bun --preload ./test/preload.ts -e`:
  // its folders follow that home.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-")))
  Object.assign(process.env, TestIsolation.environment(home, {}))
  delete process.env.OPENCODE_CONFIG
  delete process.env.OPENCODE_CONFIG_CONTENT
  fs.mkdirSync(path.join(home, "tmp"))

  process.once("exit", () => {
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
    } catch {}
  })
}

process.env.NPM_CONFIG_AUDIT = "false"

// openforge (workspace task 22prhtnc2hy0): a chat whose kept history wasn't the database's fails the test it ran in, also
// where the test expects its turn to fail.
if (process.env.NODE_ENV === "test") {
  const { afterEach } = await import("bun:test")
  afterEach(() => {
    const checked = (globalThis as Record<symbol, unknown>)[Symbol.for("@openforge/SessionKept/checked")] as
      | { differed: string[] }
      | undefined
    const differed = checked?.differed.splice(0) ?? []
    if (differed.length > 0) throw new Error(`The history kept for ${differed.join(", ")} wasn't the database's`)
  })
}
