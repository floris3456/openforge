/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerActiveTasks } from "@opencode/client"
import { createSignal, Show } from "solid-js"
import { SidebarReview } from "../../src/review/sidebar"
import { AFTER_STEP_MS, WAITING_MS } from "../../src/review/store"
import { SidebarTasks } from "../../src/review/tasks"
import { until } from "../fixture/wait"
import { CHAT, colorOf, pacerFake, renderPacer, status } from "../pacer/fixture"

// The sidebar's Tasks (the workspace's task kndbbxemjtaq): every active task of the chat and the chats under it with its
// number, or what the person will see, or its steps, and the meter only when much went in and nothing came out.

type Task = PacerActiveTasks["items"][number]
const task = (id: string, title: string, extra: Partial<Task> = {}): Task => ({
  id,
  title,
  steps: { done: 0, total: 0 },
  ...extra,
})
const number = (from: number, now: number, good: number, reached = false) => ({
  counts: "passed cards not on the site",
  ...{ from, now, good, reached },
})
const TASKS = [
  task("t1", "Passed cards onto the site", {
    number: number(299, 120, 20),
    steps: { done: 1, total: 4 },
    step: { id: "s2", title: "Check the rest" },
  }),
  task("t2", "Flaws in the streets", { number: number(0, 12, 12, true) }),
  task("t3", "Town clips prepared", { number: number(0, 92.5, 1095), meter: { times: 14.9 } }),
  task("t4", "Lamps along the street", { shows: "the town street with its new lamps, as a picture" }),
  task("t5", "Prompts carry his words", { steps: { done: 1, total: 3 } }),
  task("t6", "Names replace links"),
]

/** The sidebar's lines at the right of a window, in the room the sidebar leaves them. */
async function sidebar(items: Task[] | null, input: { width?: number; window?: number; review?: boolean } = {}) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: input.review ?? true }
  fake.tasks[CHAT] = items
  const [shown, setShown] = createSignal(true)
  const setup = await renderPacer({
    fake,
    width: input.window ?? 120,
    height: 40,
    content: () => (
      <box flexDirection="row" width="100%" height="100%">
        <box flexGrow={1} />
        <Show when={shown()}>
          <box width={input.width ?? 42} paddingLeft={2} paddingRight={3} gap={1}>
            <SidebarReview sessionID={CHAT} />
            <SidebarTasks sessionID={CHAT} />
          </box>
        </Show>
      </box>
    ),
  })
  return { setup, fake, setShown, asked: () => fake.calls.filter((call) => call.path.endsWith("/tasks/active")).length }
}

const rows = (frame: string) =>
  frame
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
const under = (frame: string) => rows(frame).slice(rows(frame).findIndex((line) => line.startsWith("Tasks")))
const find = (frame: string, words: string) => {
  const lines = frame.split("\n")
  const y = lines.findIndex((line) => line.includes(words))
  return { y, x: lines[y]!.indexOf(words) + 1 }
}

describe("the sidebar's Tasks", () => {
  test("each task stands with its number, what will be seen, or its steps; the meter only where there is one", async () => {
    const { setup } = await sidebar(TASKS)
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Names replace links"))
    const shown = under(frame)
    expect(shown.slice(0, 9).map((line) => line.replace(/ {2,}/g, " | "))).toEqual([
      "Tasks | now → good enough",
      "Passed cards onto the site | 120 → 20",
      "Flaws in the streets | ✓ 12 → 12",
      "Town clips prepared | 92.5 → 1,095",
      "14× a normal result,",
      "nothing shown yet",
      "Lamps along the street",
      "the town street with its new lamps…",
      "Prompts carry his words | 1 of 3 steps",
    ])
    expect(find(frame, "Tasks").y).toBeGreaterThan(find(frame, "Review").y)
    const success = setup.theme.text.feedback.success.base.toInts()
    expect(colorOf(setup.app, "✓ ")).toEqual(success)
    expect(colorOf(setup.app, "120")).not.toEqual(success)
  })

  test("a narrow sidebar cuts names, and no number; a wide one has the meter in one line", async () => {
    const narrow = await sidebar(TASKS, { width: 30 })
    await using _ = narrow.setup
    const frame = await narrow.setup.frame((frame) => frame.includes("Names replace"))
    expect(frame).toContain("now → good enough")
    expect(frame).toContain("120 → 20")
    expect(frame).toContain("92.5 → 1,095")
    expect(frame).not.toContain("Town clips prepared")
    const wide = await sidebar(TASKS, { width: 60 })
    await using __ = wide.setup
    expect(await wide.setup.frame((frame) => frame.includes("Names replace"))).toContain(
      "14× a normal result, nothing shown yet",
    )
  })

  test("the mouse on a task shows all of it beside the sidebar, whose lines stay where they are", async () => {
    const { setup } = await sidebar(TASKS)
    await using _ = setup
    const before = await setup.frame((frame) => frame.includes("Names replace links"))
    const at = find(before, "Passed cards")
    await setup.app.mockMouse.moveTo(at.x, at.y)
    const over = await setup.frame((frame) => frame.includes("299 → 120, good enough at 20"))
    expect(over).toContain("passed cards not on the site")
    expect(over).toContain("1 of 4 steps done · now: Check the rest")
    expect(find(over, "299 → 120").x).toBeLessThan(at.x)
    expect(find(over, "Names replace links")).toEqual(find(before, "Names replace links"))
    const lamps = find(before, "Lamps along")
    await setup.app.mockMouse.moveTo(lamps.x, lamps.y)
    await setup.frame((frame) => frame.includes("as a picture") && !frame.includes("299 → 120"))
    await setup.app.mockMouse.moveTo(2, 2)
    await setup.frame((frame) => !frame.includes("as a picture"))
  })

  test("a click opens the task", async () => {
    const { setup, fake } = await sidebar(TASKS)
    await using _ = setup
    const at = find(await setup.frame((frame) => frame.includes("Names replace links")), "Flaws in")
    await setup.app.mockMouse.click(at.x, at.y)
    await setup.frame(() => setup.dialog.stack.length === 1)
    await setup.settle()
    expect(fake.calls.some((call) => call.method === "GET" && call.path.endsWith("/review/task/t2"))).toBe(true)
  })

  test("without an active task there is no list, and without reviews nothing is asked", async () => {
    const none = await sidebar([])
    await using _ = none.setup
    await none.setup.frame((frame) => frame.includes("Review"))
    await none.setup.settle()
    expect(none.setup.app.captureCharFrame()).not.toContain("Tasks")
    const off = await sidebar(TASKS, { review: false })
    await using __ = off.setup
    await off.setup.settle()
    expect(off.asked()).toBe(0)
    expect(off.setup.app.captureCharFrame()).not.toContain("Tasks")
  })

  test("they are read when what waits for the person is, only while the sidebar shows, and kept when a read fails", async () => {
    const { setup, fake, setShown, asked } = await sidebar(TASKS)
    await using _ = setup
    await setup.frame((frame) => frame.includes("Names replace links"))
    await setup.settle()
    const waiting = () => fake.calls.filter((call) => call.path.endsWith("/review/waiting")).length
    const first = { asked: asked(), waiting: waiting() }
    expect(first.asked).toBe(1)
    fake.tasks[CHAT] = [task("t1", "Passed cards onto the site", { number: number(299, 20, 20, true) })]
    setup.clock.advance(WAITING_MS)
    await setup.frame((frame) => frame.includes("✓ 20 → 20") && !frame.includes("Names replace links"))
    await setup.settle()
    expect(asked() - first.asked).toBe(waiting() - first.waiting)
    fake.tasks[CHAT] = null
    const again = asked()
    setup.emit({ type: "session.step.ended", data: { sessionID: CHAT } })
    await until(() => {
      setup.clock.advance(AFTER_STEP_MS)
      return asked() > again
    }, 5_000)
    await setup.settle()
    expect(setup.app.captureCharFrame()).toContain("✓ 20 → 20")
    setShown(false)
    await setup.settle()
    const hidden = asked()
    setup.clock.advance(WAITING_MS)
    await setup.settle()
    expect(asked()).toBe(hidden)
  })
})
