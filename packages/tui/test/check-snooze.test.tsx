import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

// The snooze of an end-of-turn check (workspace spec `docs/specs/check-snooze.md`): the label on the check's line and
// the command open the choices, a typed time that can't be used saves nothing, and a snoozed chat says until when.
test.each([60, 140])("a check's line snoozes it, and the chat says until when, at width %s", async (width) => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width, height: 30, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = {
    id: "ses_snooze",
    title: "Snooze",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = [
    { id: "user-0", type: "user", text: "Fix the typo", time: { created: 0 } },
    {
      id: "check-0",
      type: "synthetic",
      text: "Task check: is this still the task?",
      description: "Task check",
      metadata: { source: "task-check", snooze: true },
      time: { created: 1 },
    },
  ]
  const snoozes: { source: string; until: number | null }[] = []
  const events = createEventStream()
  const calls = createFetch(async (url, request) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    if (url.pathname === `/api/experimental/session/${session.id}/snooze`) {
      snoozes.push(await request.json())
      return new Response(null, { status: 204 })
    }
    return undefined
  }, events)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({ animations: false, tabs: { mode: "off" } }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  const saved = async (count: number) => {
    const deadline = Date.now() + 5_000
    while (snoozes.length < count && Date.now() < deadline) await Bun.sleep(10)
    expect(snoozes).toHaveLength(count)
    return snoozes[count - 1]!
  }
  const snoozed = (until: number | null, seq: number) =>
    events.emit({
      id: `evt_snoozed_${seq}`,
      created: Date.now(),
      type: "session.snoozed",
      durable: { aggregateID: session.id, seq, version: 1 },
      data: { sessionID: session.id, source: "task-check", until },
    })
  const leaderZ = async () => {
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressKey("z")
    await setup.waitForFrame((frame) => frame.includes("Snooze Task check"))
  }
  try {
    await setup.waitForFrame((frame) => frame.includes("Task check · snooze"))
    await setup.waitForVisualIdle()

    // The label opens the choices; the first is an hour.
    const lines = setup.captureCharFrame().split("\n")
    const y = lines.findIndex((line) => line.includes("· snooze"))
    await setup.mockMouse.click(lines[y]!.indexOf("snooze") + 1, y)
    await setup.waitForFrame((frame) => frame.includes("Snooze Task check") && frame.includes("8 hours"))
    const frame = setup.captureCharFrame()
    expect(frame).toContain("1 hour")
    expect(frame).toContain("1 day")
    expect(frame).toContain("Custom…")
    expect(frame).not.toContain("End snooze")
    const before = Date.now()
    setup.mockInput.pressEnter()
    const hour = await saved(1)
    expect(hour.source).toBe("task-check")
    expect(hour.until! - before).toBeGreaterThanOrEqual(3_600_000)
    expect(hour.until! - Date.now()).toBeLessThanOrEqual(3_600_000)

    // The server's event: the line and the sidebar say until when.
    snoozed(hour.until, 2)
    await setup.waitForFrame((frame) => frame.includes("Task check · snoozed until"))

    // The command opens the choices too, End snooze first.
    await leaderZ()
    expect(setup.captureCharFrame()).toContain("End snooze")
    setup.mockInput.pressEnter()
    expect(await saved(2)).toEqual({ source: "task-check", until: null })
    snoozed(null, 3)
    await setup.waitForFrame((frame) => frame.includes("Task check · snooze") && !frame.includes("snoozed until"))

    // A typed time: one that can't be used keeps the field open and saves nothing.
    await leaderZ()
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressEnter()
    // The field takes focus on a timer; keys before it would be lost.
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Snooze Task check for") &&
        setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    )
    await setup.mockInput.typeText("1.5h")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Type a time such as 90m, 3h or 2d"))
    expect(snoozes).toHaveLength(2)
    for (const _ of "1.5h") setup.mockInput.pressBackspace()
    await setup.mockInput.typeText("2m")
    const typed = Date.now()
    setup.mockInput.pressEnter()
    const minutes = await saved(3)
    expect(minutes.until! - typed).toBeGreaterThanOrEqual(119_000)
    expect(minutes.until! - Date.now()).toBeLessThanOrEqual(120_000)
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
})
