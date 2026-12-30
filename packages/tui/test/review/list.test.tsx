/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview, PacerReviewWaiting } from "@opencode/client"
import { createSignal } from "solid-js"
import { lineOf } from "../../src/review/lines"
import { openReview } from "../../src/review/open"
import { WAITING_MS } from "../../src/review/store"
import { Composer } from "../../src/routes/session/composer"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

// The workspace's spec docs/specs/review-in-openforge.md, section 3: the toolbar's Review tab, what waits for the
// person's review of this chat's work, the newest first.

const HOUR = 3_600_000
const entry = (id: string, title: string, extra: Partial<PacerReviewWaiting["items"][number]> = {}) => ({
  task: { id, title },
  since: NOW - 2 * HOUR,
  items: 1,
  waiting: 1,
  ...extra,
})
const review = (id: string, title: string): PacerReview => ({
  task: { id, title, state: "review" },
  project: { id: "p", name: "QuettaForge" },
  rounds: [
    {
      round: 1,
      opened: NOW,
      by: "a lead",
      items: [{ n: 1, kind: "decision", name: "?", question: `About ${title}?`, options: ["Yes", "No"] }],
      notes: [],
    },
  ],
})

async function tab(items: PacerReviewWaiting["items"], width = 90, inTwo = false) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true }
  fake.review.waiting[CHAT] = items
  fake.review.inTwo = inTwo
  items.forEach((item) => (fake.review.reviews[item.task.id] = review(item.task.id, item.task.title)))
  const [open, setOpen] = createSignal(true)
  const setup = await renderPacer({
    fake,
    width,
    height: 24,
    content: () => <Composer sessionID={CHAT} open={open()} defaultTab="review" onClose={() => setOpen(false)} />,
  })
  return { setup, fake, open }
}

/** The list's rows, without the toolbar's border. */
const rows = (frame: string) =>
  frame
    .split("\n")
    .filter((line) => line.includes("┃"))
    .slice(2, -1)
    .map((line) => line.slice(line.indexOf("┃") + 1).trim())
    .filter(Boolean)
const row = (frame: string, words: string) => rows(frame).find((line) => line.includes(words))
/** The name under the cursor. */
const selected = (setup: Awaited<ReturnType<typeof tab>>["setup"]) =>
  setup.app
    .captureSpans()
    .lines.slice(2, -1)
    .flatMap((line) => line.spans)
    .find((span) => span.attributes & 1)
    ?.text.trim()

describe("the toolbar's Review tab", () => {
  test("lists what waits, the newest first by its newest item, each with its count and age", async () => {
    const { setup } = await tab([
      entry("t1", "Rear lamps", { since: NOW - 74 * HOUR, newest: NOW - 2 * HOUR, items: 3, waiting: 3 }),
      entry("t2", "Kerb stones", { since: NOW - 5 * HOUR }),
      entry("t3", "Front cap", { since: NOW - 3 * HOUR, newest: NOW - 1 * HOUR }),
    ])
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Front cap"))
    expect(rows(frame)).toEqual([
      expect.stringMatching(/^Front cap +1 · 1h$/),
      expect.stringMatching(/^Rear lamps +3 · 2h$/),
      expect.stringMatching(/^Kerb stones +1 · 5h$/),
    ])
  })

  test("a line is recognised by the step that alone waits, a task by how many of its steps do, a note by its word", async () => {
    const { setup } = await tab([
      entry("t1", "Caps", { step: { id: "s1", title: "Front cap" }, steps: 1, items: 2, waiting: 2 }),
      entry("t2", "Signs along the road", { steps: 3, items: 5, waiting: 5 }),
      entry("s3", "", {
        task: { id: "s3", title: "Labels", parent: { id: "t3", title: "Tools" } },
        items: 0,
        waiting: 0,
      }),
    ])
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Front cap"))
    expect(row(frame, "Front cap")).toMatch(/^Front cap Caps +2 · 2h$/)
    expect(row(frame, "Signs")).toMatch(/^Signs along the road 3 steps +5 · 2h$/)
    expect(row(frame, "Labels")).toMatch(/^Labels Tools +note · 2h$/)
  })

  test("one that asks something says so, its label whole in a narrow line", async () => {
    const { setup } = await tab([
      entry("t1", "Front cap", { items: 3, waiting: 2, questions: 1 }),
      entry("t2", "Kerb stones", { questions: 0 }),
    ])
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Front cap"))
    expect(row(frame, "Front cap")).toMatch(/^Front cap +Question · 2 · 2h$/)
    expect(row(frame, "Kerb stones")).toMatch(/^Kerb stones +1 · 2h$/)
    expect(lineOf(entry("t1", "Front cap", { questions: 1 }), "2h", 24)).toMatchObject({
      name: "Front…",
      label: "Question",
      tail: " 1 · 2h",
    })
  })

  test("another main chat's says whose it is, softly; its name goes after the task's, and ? says it whole", async () => {
    const chat = { sessionID: "ses_floors", title: "Floors and stairs" }
    const step = entry("t1", "Caps", { step: { id: "s1", title: "Front cap" }, steps: 1, questions: 1, chat })
    const { setup } = await tab([step, entry("t2", "Kerb stones")])
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Front cap"))
    expect(row(frame, "Front cap")).toMatch(/^Front cap Caps +Floors and stairs · Question · 1 · 2h$/)
    expect(row(frame, "Kerb stones")).toMatch(/^Kerb stones +1 · 2h$/)
    const parts = (width: number) => {
      const line = lineOf(step, "2h", width)
      const said = [line.name + line.soft, line.chat, line.label].filter(Boolean).join(" · ") + line.tail
      expect(said.length).toBeLessThanOrEqual(width)
      return [line.name + line.soft, line.chat]
    }
    expect(parts(52)).toEqual(["Front cap Caps", "Floors and stairs"])
    expect(parts(47)).toEqual(["Front cap", "Floors and stairs"])
    expect(parts(40)).toEqual(["Front cap", "Floors an…"])
    expect(parts(34)).toEqual(["Front cap Caps", undefined])
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressKey("?")
    await setup.frame((frame) => frame.includes("From Floors and stairs"))
  })

  test("in a narrow line the task gives way first, then the name is cut; the count, the steps and the age stay whole", async () => {
    const step = entry("t1", "Ambulances on call", { step: { id: "s1", title: "Front cap" }, steps: 1 })
    const text = (line: ReturnType<typeof lineOf>, width: number) => {
      const said = line.name + line.soft
      expect(said.length + line.tail.length).toBeLessThanOrEqual(width)
      return [said, line.tail]
    }
    expect(text(lineOf(step, "2h", 40), 40)).toEqual(["Front cap Ambulances on call", " 1 · 2h"])
    expect(text(lineOf(step, "2h", 27), 27)).toEqual(["Front cap Ambulance…", " 1 · 2h"])
    expect(text(lineOf(step, "2h", 22), 22)).toEqual(["Front cap", " 1 · 2h"])
    expect(text(lineOf(step, "2h", 14), 14)).toEqual(["Front …", " 1 · 2h"])
    const steps = entry("t2", "Signs along the road", { steps: 12, waiting: 34 })
    expect(text(lineOf(steps, "11d", 28), 28)).toEqual(["Signs alo… 12 steps", " 34 · 11d"])
  })

  test("Enter opens the one under the cursor and a click the one it is on, each with the others after it", async () => {
    const { setup } = await tab(
      ["Caps", "Lamps", "Signs"].map((title, at) => entry(`t${at}`, title, { since: NOW - at * HOUR })),
    )
    await using _ = setup
    await setup.frame((frame) => frame.includes("Signs"))
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Review 2 of 3") && frame.includes("About Lamps?"))
    setup.app.mockInput.pressEscape()
    const back = await setup.frame((frame) => !frame.includes("About Lamps?") && frame.includes("Signs"))
    const at = back.split("\n").findIndex((line) => line.includes("Signs"))
    await setup.app.mockMouse.click(5, at)
    await setup.frame((frame) => frame.includes("Review 3 of 3") && frame.includes("About Signs?"))
  })

  test("? says a cut name whole, with its task", async () => {
    const title = "Reference viewers on the desk open every file"
    const task = { id: "s1", title, parent: { id: "t1", title: "Tools for drawing" } }
    const { setup } = await tab([entry("s1", "", { task, items: 0, waiting: 0 })], 44)
    await using _ = setup
    const cut = await setup.frame((frame) => frame.includes("Reference"))
    expect(cut).not.toContain("every file")
    expect(row(cut, "Reference")).toMatch(/^Reference viewers[^…]*… +note · 2h$/)
    setup.app.mockInput.pressKey("?")
    const help = await setup.frame((frame) => frame.includes("In Tools for drawing"))
    expect(help.replace(/\s+/g, " ")).toContain("every file")
    expect(help).toContain("A note to read")
  })

  test("the cursor stays with its review when a newer one comes in, and on the newest while it is there", async () => {
    const { setup, fake } = await tab([entry("t1", "Lamps", { since: NOW - HOUR }), entry("t2", "Signs")])
    await using _ = setup
    await setup.frame((frame) => frame.includes("Signs"))
    const add = async (id: string, title: string, since: number) => {
      fake.review.waiting[CHAT] = [...fake.review.waiting[CHAT]!, entry(id, title, { since })]
      await until(
        () => {
          setup.clock.advance(WAITING_MS)
          return setup.app.captureCharFrame().includes(title)
        },
        5_000,
        title,
      )
      await setup.app.renderOnce()
    }
    await add("t3", "Caps", NOW - 60_000)
    expect(selected(setup)).toBe("Caps")
    setup.app.mockInput.pressArrow("down")
    await setup.app.renderOnce()
    expect(selected(setup)).toBe("Lamps")
    await add("t4", "Kerbs", NOW)
    expect(selected(setup)).toBe("Lamps")
  })

  test("↑ on the top row closes the toolbar", async () => {
    const { setup, open } = await tab([entry("t1", "Lamps")])
    await using _ = setup
    await setup.frame((frame) => frame.includes("Lamps"))
    setup.app.mockInput.pressArrow("up")
    await until(() => !open(), 5_000, "the toolbar closed")
  })

  test("with none waiting it says so, and when the list couldn't be read", async () => {
    const { setup, fake } = await tab([])
    await using _ = setup
    fake.review.waitingDown = true
    await setup.frame((frame) => frame.includes("Reviews couldn't be read"))
    fake.review.waitingDown = false
    await until(
      () => {
        setup.clock.advance(WAITING_MS)
        return setup.app.captureCharFrame().includes("No reviews waiting")
      },
      5_000,
      "the empty list",
    )
  })
})

describe("the Review tab in two parts, by CLIProxyPacer's setting", () => {
  const caps = entry("t1", "Caps", { since: NOW - 4 * HOUR, part: "passed", needs: [] })
  const lamps = entry("t2", "Lamps", {
    ...{ since: NOW - 3 * HOUR, items: 5, waiting: 5, part: "waiting" as const },
    needs: [
      { why: "denied_before", items: 1 },
      { why: "handed", items: 2 },
    ],
  })
  const signs = entry("t3", "Signs", { since: NOW - 2 * HOUR, part: "passed", needs: [] })
  const kerbs = entry("t4", "Kerbs", { questions: 1, part: "waiting", needs: [{ why: "question", items: 1 }] })
  const later = entry("t5", "Walls", { since: NOW - 5 * HOUR, part: "waiting", needs: [{ why: "his_own", items: 1 }] })
  const all = [caps, lamps, signs, kerbs, later]

  test("while it is off nothing of the parts shows, whatever the entries say", async () => {
    const { setup } = await tab(all)
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Walls"))
    expect(rows(frame)).toEqual([
      expect.stringMatching(/^Kerbs +Question · 1 · 2h$/),
      expect.stringMatching(/^Signs +1 · 2h$/),
      expect.stringMatching(/^Lamps +5 · 3h$/),
      expect.stringMatching(/^Caps +1 · 4h$/),
      expect.stringMatching(/^Walls +1 · 5h$/),
    ])
  })

  test("what needs him is listed with why, the newest first; what the reviewer passed is its number", async () => {
    const { setup } = await tab(all, 90, true)
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Waiting for you"))
    expect(rows(frame)).toEqual([
      expect.stringMatching(/^Waiting for you 3 +Passed by the reviewer 2$/),
      expect.stringMatching(/^Kerbs +Question · 1 · 2h$/),
      // Of its five items the three that need him.
      expect.stringMatching(/^Lamps +You denied an earlier version · 3 · 3h$/),
      // A reason yet to come has no words.
      expect.stringMatching(/^Walls +1 · 5h$/),
    ])
    expect(frame).toMatch(/open enter +help \? +passed tab/)
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressKey("?")
    const help = await setup.frame((frame) => frame.includes("You denied an earlier version: 1"))
    expect(help).toContain("Handed to you: 2")
  })

  test("Tab or a click shows the other part, and a review opened there goes on within it", async () => {
    const { setup, fake } = await tab(all, 90, true)
    await using _ = setup
    await setup.frame((frame) => frame.includes("Kerbs"))
    setup.app.mockInput.pressTab()
    const passed = await setup.frame((frame) => frame.includes("Caps"))
    expect(rows(passed)).toEqual([
      expect.stringMatching(/^Waiting for you 3 +Passed by the reviewer 2$/),
      expect.stringMatching(/^Signs +1 · 2h$/),
      expect.stringMatching(/^Caps +1 · 4h$/),
    ])
    setup.app.mockInput.pressTab()
    const back = await setup.frame((frame) => frame.includes("Kerbs"))
    const at = back.split("\n").findIndex((line) => line.includes("Passed by the reviewer"))
    await setup.app.mockMouse.click(back.split("\n")[at]!.indexOf("Passed") + 1, at)
    await setup.frame((frame) => frame.includes("Caps"))
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Passed 1 of 2") && frame.includes("About Signs?"))
    // It needs him meanwhile: he stays where he was.
    fake.review.waiting[CHAT] = [caps, lamps, { ...signs, part: "waiting" }, kerbs, later]
    setup.events.emit({ id: "evt_two", type: "pacer.reviews.updated", data: {} } as never)
    await until(() => fake.calls.filter((call) => call.path.endsWith("/waiting")).length > 1)
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Passed 2 of 2") && frame.includes("About Caps?"))
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => frame.includes("Passed by the reviewer 1") && frame.includes("Caps"))
  })

  test("a review opened by a link goes on within the part it stood in", async () => {
    const { setup, fake } = await tab(all, 90, true)
    await using _ = setup
    await setup.frame((frame) => frame.includes("Kerbs"))
    openReview(setup.dialog, { sessionID: CHAT, task: "t3", linked: true })
    await setup.frame((frame) => frame.includes("Passed 1 of 2") && frame.includes("About Signs?"))
    fake.review.waiting[CHAT] = [caps, lamps, { ...signs, part: "waiting" }, kerbs, later]
    setup.events.emit({ id: "evt_two", type: "pacer.reviews.updated", data: {} } as never)
    await until(() => fake.calls.filter((call) => call.path.endsWith("/waiting")).length > 1)
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Passed 2 of 2") && frame.includes("About Caps?"))
  })

  test("a review opened from the first part goes on among those that need him", async () => {
    const { setup } = await tab(all, 90, true)
    await using _ = setup
    await setup.frame((frame) => frame.includes("Waiting for you"))
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Review 1 of 3") && frame.includes("About Kerbs?"))
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Review 2 of 3") && frame.includes("About Lamps?"))
  })

  test("with nothing for him it says so beside what the reviewer passed; without that there is no second part", async () => {
    const { setup, fake } = await tab([caps], 90, true)
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Passed by the reviewer"))
    expect(rows(frame)).toEqual([
      expect.stringMatching(/^Waiting for you 0 +Passed by the reviewer 1$/),
      "Nothing waits for you",
    ])
    fake.review.waiting[CHAT] = [kerbs]
    setup.events.emit({ id: "evt_two", type: "pacer.reviews.updated", data: {} } as never)
    const one = await setup.frame((frame) => frame.includes("Kerbs"))
    expect(rows(one)).toEqual(["Waiting for you 1", expect.stringMatching(/^Kerbs +Question · 1 · 2h$/)])
  })

  test("in a narrow line the reason gives way before the name", () => {
    const line = lineOf(lamps, "3h", 40, true)
    expect(line.name).toBe("Lamps")
    expect(line.label!.length).toBeLessThanOrEqual(16)
    expect(lineOf(kerbs, "2h", 24, true).label).toBe("Question")
  })

  test("in a narrow toolbar the parts keep their numbers under shorter names", async () => {
    const { setup } = await tab(all, 44, true)
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Kerbs"))
    expect(rows(frame)[0]).toMatch(/^For you 3 +Passed 2$/)
  })
})
