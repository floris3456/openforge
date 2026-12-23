import { afterAll, describe, expect, test } from "bun:test"
import path from "node:path"
import * as TestMachine from "./fixture/test-machine"

// A test run that is killed stops nothing itself: its machine has to end with it (two of 20 Dec 2026 ran on for days).

const names: string[] = []
afterAll(() => {
  if (names.length) Bun.spawnSync(["docker", "rm", "-f", ...names], { stdout: "ignore", stderr: "ignore" })
})

const exists = (name: string) =>
  Bun.spawnSync(["docker", "container", "inspect", name], { stdout: "ignore", stderr: "ignore" }).exitCode === 0

test("without a docker program no test machine is available, and the tests that need one are skipped", () => {
  const fixture = JSON.stringify(path.join(import.meta.dir, "fixture/test-machine.ts"))
  const run = Bun.spawnSync([process.execPath, "-e", `console.log((await import(${fixture})).available)`], {
    env: { ...process.env, PATH: "/nonexistent" },
  })
  expect([run.stdout.toString(), run.exitCode]).toEqual(["false\n", 0])
})

describe.skipIf(!TestMachine.available)("a test machine whose test run is killed", () => {
  test.each([
    ["alone", 1],
    ["with everything it started", -1],
  ])("ends when the run is killed %s", async (_, target) => {
    const fixture = JSON.stringify(path.join(import.meta.dir, "fixture/test-machine.ts"))
    const run = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const machine = await (await import(${fixture})).start(); console.log(machine.name); setInterval(() => {}, 1000)`,
      ],
      // A process group of its own, which -pid names.
      { stdout: "pipe", stderr: "inherit", detached: true },
    )
    const { value } = await run.stdout.getReader().read()
    const name = new TextDecoder().decode(value).trim()
    names.push(name)
    expect(name).toStartWith("openforge-test-")
    expect(exists(name)).toBe(true)
    process.kill(run.pid * target, "SIGKILL")
    await run.exited
    // Bounded by the test's timeout.
    while (exists(name)) await Bun.sleep(50)
  })
})
