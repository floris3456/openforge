import { describe, expect, test } from "bun:test"
import { realpathSync } from "fs"
import fs from "fs/promises"
import os, { homedir } from "os"
import path from "path"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"

describe("Core test environment", () => {
  test("disables public npm security audits", () => {
    expect(process.env.NPM_CONFIG_AUDIT).toBe("false")
  })

  test("isolates global home and XDG roots", () => {
    const home = process.env.OPENCODE_TEST_HOME
    expect(home).toBeDefined()
    if (!home) return

    expect(os.homedir()).toBe(home)
    expect(Global.Path.home).toBe(home)
    expect(Global.Path.config).toBe(path.join(home, ".config", "openforge"))
    expect(Global.Path.data).toBe(path.join(home, ".local", "share", "openforge"))
    expect(Global.Path.cache).toBe(path.join(home, ".cache", "openforge"))
    expect(Global.Path.state).toBe(path.join(home, ".local", "state", "openforge"))
    expect(os.tmpdir()).toBe(path.join(home, "tmp"))
    expect(process.env.OPENCODE_CONFIG_DIR).toBe(Global.Path.config)
    expect(process.env.OPENCODE_CONFIG).toBeUndefined()
    expect(process.env.OPENCODE_CONFIG_CONTENT).toBeUndefined()
    expect(process.env.AWS_REGION).toBeUndefined()
    expect(process.env.GOOGLE_VERTEX_PROJECT).toBeUndefined()
    expect(process.env.NPM_CONFIG_REGISTRY).toBeUndefined()
    expect(process.env.UIDOTSH_AUTHORIZATION).toBeUndefined()
    if (process.env.RECORD !== "true") expect(process.env.OPENAI_API_KEY).toBeUndefined()
  })

  // openforge: Bun reads HOME for `os.homedir()` only as the process starts, so the test home must be HOME from the start
  // (workspace issue my7bhzrshbqz): code importing `homedir` by name reaches no other home.
  test("starts every test process with the test home as its HOME", () => {
    expect(homedir()).toBe(process.env.OPENCODE_TEST_HOME!)
    expect(process.env.HOME).toBe(process.env.OPENCODE_TEST_HOME!)
    // By its real path, which tests compare with: the system's temporary folder can be a link, as macOS's is.
    expect(realpathSync(homedir())).toBe(homedir())
  })

  test("a bun test started with another HOME runs again with the test home, or refuses", async () => {
    await using real = await tmpdir()
    await using temporary = await linked()
    const child = Bun.spawn({
      cmd: [process.execPath, "test", "test/preload.test.ts", "-t", "starts every test process"],
      cwd: path.resolve(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH,
        HOME: real.path,
        TMPDIR: temporary.link,
        ...(process.platform === "win32"
          ? { USERPROFILE: real.path, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP }
          : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const output = stdout + stderr
    if (process.platform === "linux") {
      expect(output).toContain("1 pass")
      expect(output).toContain(" 0 fail")
      expect(exitCode).toBe(0)
    } else {
      // After Bun's own header, and before any test.
      expect(output.trim()).toEndWith(
        "This test run's HOME isn't a test home: run `bun run test` in packages/core instead.",
      )
      expect(output).not.toMatch(/\d+ (pass|fail)/)
      expect(exitCode).not.toBe(0)
    }
    expect(await fs.readdir(real.path)).toEqual([])
  })

  test("preload isolates Global.Path when bun test runs without script/test.ts", async () => {
    await using temporary = await linked()
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--preload",
        "./test/preload.ts",
        "-e",
        'import { Global } from "@opencode/util/global"; console.log(JSON.stringify({ home: Global.Path.home, config: Global.Path.config, data: Global.Path.data, envHome: process.env.OPENCODE_TEST_HOME }))',
      ],
      cwd: path.resolve(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: temporary.link,
        ...(process.platform === "win32"
          ? { USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP }
          : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(exitCode).toBe(0)
    const result = JSON.parse(stdout.trim())
    expect(result.envHome).toBeDefined()
    if (process.platform !== "win32") expect(path.dirname(result.envHome)).toBe(temporary.path)
    expect(result.home).toBe(result.envHome)
    expect(result.config).toBe(path.join(result.envHome, ".config", "openforge"))
    expect(result.data).toBe(path.join(result.envHome, ".local", "share", "openforge"))
  })
})

/** A temporary folder and a link to it. */
async function linked() {
  const directory = await tmpdir()
  const real = path.join(directory.path, "real")
  const link = path.join(directory.path, "link")
  await fs.mkdir(real)
  await fs.symlink(real, link, "junction")
  return { path: real, link, [Symbol.asyncDispose]: () => directory[Symbol.asyncDispose]() }
}
