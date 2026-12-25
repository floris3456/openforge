import { describe, expect, test } from "bun:test"
import { ProcessSession } from "@opencode/util/process-session"
import { alive, ends, script, started, sweep } from "./fixture/process-session.js"
import { folder } from "./fixture/runner.js"

/** A command in a session of its own, held as whoever starts one holds it, with what it started. */
async function begin(directory: string, options: { readonly ignore?: boolean } = {}) {
  const child = Bun.spawn(["/bin/sh", "-c", script(directory, options)], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  })
  const held = ProcessSession.hold(child.pid)
  const pids = await started(directory)
  return { child, held, ...pids, [Symbol.dispose]: () => sweep(child.pid, pids.inner, pids.apart) }
}

describe("ProcessSession", () => {
  test("a signal reaches every group of the session, and not a session started from it", async () => {
    await using directory = await folder()
    using command = await begin(directory.path)
    expect(ProcessSession.signal(command.held, "SIGTERM")).toBe(true)
    await command.child.exited
    expect(await ends(command.inner)).toBe(true)
    expect(alive(command.apart)).toBe(true)
    // Nothing is left, so the number, which may go to somebody else now, isn't used again.
    expect(ProcessSession.signal(command.held, "SIGKILL")).toBe(false)
  })

  test("what outlives a SIGTERM is known as the command's once its leader is gone, and gets the SIGKILL", async () => {
    await using directory = await folder()
    using command = await begin(directory.path, { ignore: true })
    ProcessSession.end(command.held, 300)
    await command.child.exited
    expect(alive(command.inner)).toBe(true)
    expect(await ends(command.inner)).toBe(true)
    expect(alive(command.apart)).toBe(true)
  })

  test("a stranger with the command's number later is let be", async () => {
    await using directory = await folder()
    using stranger = await begin(directory.path)
    // Held by a command that had this number before: its leader began at another time.
    const earlier = { ...stranger.held, start: "another start", known: new Map<number, string>() }
    expect(ProcessSession.signal(earlier, "SIGKILL")).toBe(false)
    // The stranger's leader is gone too, and what it left was never the command's.
    stranger.child.kill("SIGKILL")
    await stranger.child.exited
    expect(ProcessSession.signal(earlier, "SIGKILL")).toBe(false)
    expect(alive(stranger.inner)).toBe(true)
  })

  test("a leader that ended this moment still has what it left ended, a long gone one doesn't", async () => {
    await using directory = await folder()
    using command = await begin(directory.path)
    command.child.kill("SIGKILL")
    await command.child.exited
    expect(ProcessSession.signal(command.held, "SIGTERM")).toBe(false)
    ProcessSession.ended(command.held)
    expect(ProcessSession.signal(command.held, "SIGTERM")).toBe(true)
    expect(await ends(command.inner)).toBe(true)
  })

  test("a number that is no command's is never signalled", async () => {
    for (const id of [0, 1, -1, Number.NaN])
      expect(ProcessSession.signal(ProcessSession.hold(id), "SIGTERM")).toBe(false)
  })
})
