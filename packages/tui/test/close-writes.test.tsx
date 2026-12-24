import { afterEach, expect, spyOn, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { Flock } from "@opencode/util/flock"
import { OpenWrites } from "../src/util/open-writes"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// openforge (workspace task rs8ygya3dc9h): a window that closes while it saves its tabs.

afterEach(() => {
  spyOn(Flock, "withLock").mockRestore()
})

const session = {
  id: "ses_closing",
  title: "Closing",
  projectID: "project",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

const answer = (url: URL) => {
  if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
  if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
  if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
  if (url.pathname.startsWith(`/api/session/${session.id}/`)) return json({ data: [] })
  return undefined
}

// Stops the first save of `file` in its middle, with its lock taken, until `resume`.
function heldSave(file = "tabs.json") {
  const begun = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const withLock = Flock.withLock
  spyOn(Flock, "withLock").mockImplementation((key, fn, input) =>
    withLock(
      key,
      async () => {
        if (path.basename(key) === file) {
          begun.resolve()
          await gate.promise
        }
        return fn()
      },
      input,
    ),
  )
  return { begun: begun.promise, resume: gate.resolve }
}

const locks = (state: string) => readdir(path.join(state, "test", "locks"))
const tabs = (state: string) =>
  readFile(path.join(state, "test", "tui", "tabs.json"), "utf8").then(
    (text) => JSON.parse(text).cwd[process.cwd()]?.tabs.map((tab: { sessionID: string }) => tab.sessionID),
    () => undefined,
  )

test.each(["person", "signal"] as const)(
  "a window closed by a %s in the middle of a save loses nothing and leaves no lock",
  async (by) => {
    await using state = await tmpdir()
    const save = heldSave()
    // The limit is not what this test is about, and the machine may be busy.
    await using app = await createAppFixture({
      state: state.path,
      args: { sessionID: session.id },
      fetch: answer,
      closeLimit: 20_000,
    })
    await save.begun
    expect(await locks(state.path)).toHaveLength(1)
    const closed = app.close(by)
    // The save goes on only once the screen is gone, and a while later: the run may not be over by then.
    await app.renderer.closed.catch(() => undefined)
    expect(await Promise.race([closed.then(() => "over"), Bun.sleep(200).then(() => "waiting")])).toBe("waiting")
    save.resume()
    await closed
    expect(await tabs(state.path)).toEqual([session.id])
    expect(await locks(state.path)).toEqual([])
  },
)

// Every window takes the lock of the stashed prompts as it opens, and all of this computer's windows share it.
test("a window closed while it holds the lock of the stashed prompts leaves none", async () => {
  await using state = await tmpdir()
  const save = heldSave("prompt-stash.jsonl")
  await using app = await createAppFixture({
    state: state.path,
    args: { sessionID: session.id },
    fetch: answer,
    closeLimit: 20_000,
  })
  await save.begun
  const closed = app.close("person")
  await app.renderer.closed.catch(() => undefined)
  expect(await Promise.race([closed.then(() => "over"), Bun.sleep(200).then(() => "waiting")])).toBe("waiting")
  save.resume()
  await closed
  expect(await readdir(path.join(state.path, "locks"))).toEqual([])
})

test("a window closes after its limit though its save never ends, and says so in the log", async () => {
  await using state = await tmpdir()
  const save = heldSave()
  const warnings: unknown[] = []
  {
    await using app = await createAppFixture({
      state: state.path,
      args: { sessionID: session.id },
      fetch: answer,
      closeLimit: 50,
      log: (level, message) => void (level === "warn" && warnings.push(message)),
    })
    await save.begun
    await app.close("person")
    expect(warnings).toEqual(["closed with writes still open"])
    save.resume()
    // The rest of the save needs the state folder, which goes with this test.
    expect(await OpenWrites.settle(20_000)).toBe(0)
  }
})
