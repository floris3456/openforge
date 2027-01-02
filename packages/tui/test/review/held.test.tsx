/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { TextRenderable, type Renderable } from "@opentui/core"
import type { PacerReview, PacerReviewHeld } from "@opencode/client"
import { answersWords, endWords, heldLine, sentWords } from "../../src/review/held"
import { CommandPaletteDialog } from "../../src/component/command-palette"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { Composer } from "../../src/routes/session/composer"
import { useToast, type ToastContext } from "../../src/ui/toast"
import { until } from "../fixture/wait"
import { CHAT, colorOf, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { heldFake } from "../pacer/held"
import { barOf } from "./bar"

// The workspace's spec docs/specs/review-in-openforge.md, "Held reviews" (the owner, 31 Dec 2026: "There should be a toggle
// to not notify the designated agent when reviewing tasks for me"): turned on and off, what is held seen, opened, changed
// and taken back, and sent, each by key and by mouse, at his list and on an open review.

const HOUR = 3_600_000
const TITLES = ["Caps", "Lamps", "Signs"]
const review = (id: string, title: string): PacerReview => ({
  task: { id, title, state: "review" },
  project: { id: "proj_1", name: "Harbour" },
  rounds: [
    {
      round: 1,
      opened: NOW - HOUR,
      by: "a lead",
      items: [{ n: 1, kind: "decision", name: "?", question: `About ${title}?`, options: ["Yes", "No"] }],
      notes: [],
    },
  ],
})

async function list(input: { width?: number; height?: number; holds?: boolean; held?: readonly string[] } = {}) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true }
  fake.review.waiting[CHAT] = TITLES.map((title, at) => ({
    task: { id: `t${at}`, title },
    since: NOW - (at + 1) * HOUR,
    round: 1,
    items: 1,
    waiting: 1,
  })).toReversed()
  TITLES.forEach((title, at) => (fake.review.reviews[`t${at}`] = review(`t${at}`, title)))
  const held = heldFake(fake.review, CHAT, () => NOW)
  if (input.holds !== false) fake.review.held = held
  if (input.held) {
    held.on = true
    input.held.forEach((task) => {
      held.answer(task, 1, "pass")
      held.end(task, "pass")
    })
  }
  let toast!: ToastContext
  function Toasts() {
    toast = useToast()
    return null
  }
  const setup = await renderPacer({
    fake,
    width: input.width ?? 100,
    height: input.height ?? 30,
    content: () => (
      <>
        <Toasts />
        <ReviewKeys />
        <Composer sessionID={CHAT} open defaultTab="review" />
      </>
    ),
  })
  const calls = () =>
    fake.calls
      .filter((call) => call.method !== "GET" && call.path.includes("review"))
      .map((call): [string, unknown] => [call.path.replace(/^.*review\//, ""), call.body])
  return {
    setup,
    fake,
    held,
    calls,
    press: setup.app.mockInput,
    toast: () => toast.currentToast,
    /** Takes the message off, which lies over the list here. */
    dismiss: () => toast.dismiss(),
    /** Clicks the first place where `words` stand. */
    async click(words: string) {
      await setup.app.renderOnce()
      const rows = setup.app.captureCharFrame().split("\n")
      const y = rows.findIndex((row) => row.includes(words))
      if (y === -1) throw new Error(`"${words}" isn't on the screen:\n${rows.join("\n")}`)
      await setup.app.mockMouse.click(rows[y]!.indexOf(words) + 1, y)
    },
  }
}
type Made = Awaited<ReturnType<typeof list>>

const rows = (frame: string) =>
  frame
    .split("\n")
    .filter((line) => line.includes("┃"))
    .slice(2, -1)
    .map((line) => line.slice(line.indexOf("┃") + 1).trim())
    .filter(Boolean)
/** What draws the text `words` now. */
function textAt({ app }: Made["setup"], words: string) {
  const all = (one: Renderable): Renderable[] => [one, ...one.getChildren().flatMap(all)]
  return all(app.renderer.root).find((one) => one instanceof TextRenderable && one.plainText.trim() === words)
}
/** Both ways to a thing: its key, and a click on its words. */
const WAYS = ["key", "mouse"] as const
const by = ({ press, click }: Made, way: (typeof WAYS)[number], key: string, words: string) =>
  way === "key" ? press.pressKey(key) : click(words)

/** Until the keys before it are no part of a word any more, or of a key held down. */
const quiet = () => Bun.sleep(200)
/** A key as it comes while it is held down: nothing of it says that it repeats, as in tmux. */
const repeat = ({ press }: Made, key: "s" | "l" | "enter") => {
  for (let n = 0; n < 6; n++) key === "enter" ? press.pressEnter() : press.pressKey(key)
}
/** A key that sends, which is pressed twice at his list. */
async function twice({ setup, press }: Made, key: "s" | "l") {
  press.pressKey(key)
  await setup.frame((frame) => frame.includes(`${key.toUpperCase()} again: `))
  press.pressKey(key)
}

/** Answers the decision on show with `key` and ends the review. */
async function judge({ setup, press }: Made, title: string, key: string, count = "1 decision") {
  await setup.frame((frame) => frame.includes(`About ${title}?`) && frame.includes(count))
  press.pressKey(key)
  await setup.frame((frame) => /Comment on the whole review|Whole review:|Enter denies it/.test(frame))
  if (key === "d") await press.typeText("Too dark")
  press.pressEnter()
}

describe("his reviews held, at his list", () => {
  test("from a CLIProxyPacer that holds none nothing of it shows or is asked, and its keys do nothing", async () => {
    const { setup, fake, press, calls } = await list({ holds: false })
    await using _ = setup
    const before = await setup.frame((frame) => frame.includes("Signs"))
    expect(rows(before)).toEqual([
      expect.stringMatching(/^Caps +1 · 1h$/),
      expect.stringMatching(/^Lamps +1 · 2h$/),
      expect.stringMatching(/^Signs +1 · 3h$/),
    ])
    for (const key of ["l", "v", "s", "b"]) press.pressKey(key)
    await setup.settle()
    expect(setup.app.captureCharFrame()).toBe(before)
    press.pressEnter()
    const open = await setup.frame((frame) => frame.includes("About Caps?") && frame.includes("1 decision"))
    expect(open).not.toMatch(/Hold|held/)
    for (const key of ["l", "v", "s", "b"]) press.pressKey(key)
    await setup.settle()
    expect(setup.app.captureCharFrame()).toBe(open)
    expect(calls()).toEqual([])
    expect(fake.calls.some((call) => call.path.startsWith("review/held"))).toBe(false)
  })

  test.each(WAYS)("turned on and off by %s: one line over the list, tinted while it is on", async (way) => {
    const made = await list()
    const { setup, held, calls } = made
    await using _ = setup
    const off = await setup.frame((frame) => frame.includes("Hold reviews"))
    expect(rows(off)[0]).toMatch(/^●━ Hold reviews +L$/)
    await by(made, way, "l", "Hold reviews")
    await setup.frame((frame) => frame.includes("━● Hold reviews"))
    await until(() => held.on)
    expect(colorOf(setup.app, "━●")).toEqual(setup.theme.text.feedback.info.base.toInts())
    await setup.settle()
    await by(made, way, "l", "Hold reviews")
    await setup.frame((frame) => frame.includes("●━ Hold reviews"))
    await until(() => !held.on)
    expect(calls()).toEqual([
      ["held", { on: true }],
      ["held", { on: false }],
    ])
    await setup.settle()
    // Nothing was held: there is nothing to say of it.
    expect(made.toast()).toBeNull()
  })

  test("turned on, the list keeps its rows: a click meets what it was aimed at", async () => {
    const { setup, held, press } = await list()
    await using _ = setup
    await setup.frame((frame) => frame.includes("●━ Hold reviews"))
    const row = () => textAt(setup, "Lamps")
    const before = row()
    expect(before).toBeDefined()
    press.pressKey("l")
    await until(() => held.on)
    await setup.settle()
    await setup.frame((frame) => frame.includes("━● Hold reviews"))
    expect(row() === before).toBe(true)
  })

  test("pressed again before the answer is in it turns back: no press is lost", async () => {
    const { setup, fake, held, press, calls } = await list()
    await using _ = setup
    await setup.frame((frame) => frame.includes("●━ Hold reviews"))
    const answered = Promise.withResolvers<void>()
    fake.review.writeAnswered = answered.promise
    for (const shows of ["━●", "●━", "━●"]) {
      press.pressKey("l")
      await setup.frame((frame) => frame.includes(`${shows} Hold reviews`))
    }
    answered.resolve()
    await until(() => calls().length === 3)
    await setup.settle()
    expect(held.on).toBe(true)
    expect(calls().map(([, body]) => body)).toEqual([{ on: true }, { on: false }, { on: true }])
    expect(setup.app.captureCharFrame()).toContain("━● Hold reviews")
  })

  test.each(WAYS)("what is held shows in the list's place by %s, the one ended last first, and back", async (way) => {
    const made = await list({ held: ["t0", "t2"] })
    const { setup } = made
    await using _ = setup
    const waits = await setup.frame((frame) => frame.includes("2 reviews held"))
    expect(rows(waits)[0]).toMatch(/^Waiting for you 1 +━● Hold reviews +L +2 reviews held +V +Send now S$/)
    expect(rows(waits)[1]).toMatch(/^Lamps +1 · 2h$/)
    // The line of keys names none that a button names.
    expect(waits).toMatch(/open enter +help \? +held tab/)
    await by(made, way, "v", "2 reviews held")
    const shown = await setup.frame((frame) => frame.includes("✓ Signs"))
    expect(rows(shown).slice(1)).toEqual([
      expect.stringMatching(/^✓ Signs +1 decision passed · Harbour · 1m$/),
      expect.stringMatching(/^✓ Caps +1 decision passed · Harbour · 1m$/),
    ])
    await by(made, way, "v", way === "key" ? "" : "Waiting for you")
    await setup.frame((frame) => frame.includes("Lamps") && !frame.includes("✓ Signs"))
    made.press.pressTab()
    await setup.frame((frame) => frame.includes("✓ Signs"))
    made.press.pressTab()
    await setup.frame((frame) => frame.includes("Lamps") && !frame.includes("✓ Signs"))
  })

  test.each(WAYS)("Send now by %s sends all of them and says to how many; holding stays on", async (way) => {
    const made = await list({ held: ["t0", "t2"] })
    const { setup, held, toast } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("2 reviews held"))
    await (way === "key" ? twice(made, "s") : made.click("Send now"))
    await until(() => toast() !== null, 5_000, "the message")
    expect(toast()).toMatchObject({ title: "2 reviews sent", message: "1 chat hears of them now.", variant: "success" })
    expect(held.sent).toEqual(["t2", "t0"])
    made.dismiss()
    const after = await setup.frame((frame) => frame.includes("━● Hold reviews") && !frame.includes("reviews held"))
    expect(after).not.toContain("Send now")
  })

  test("one that stays says why: in the message, with the way there, and in its row; the group takes a warning's colour", async () => {
    const made = await list({ held: ["t0", "t2"] })
    const { setup, held, toast, press } = made
    await using _ = setup
    held.stays["t2"] = "A newer round came after you answered."
    await setup.frame((frame) => frame.includes("2 reviews held"))
    await twice(made, "s")
    await until(() => toast() !== null, 5_000, "the message")
    expect(toast()).toMatchObject({
      title: "1 review sent",
      message: "1 chat hears of it now. Still held: Signs. A newer round came after you answered.",
      variant: "warning",
    })
    const { action } = toast()!
    made.dismiss()
    await setup.frame((frame) => frame.includes("1 review held"))
    const warning = setup.theme.text.feedback.warning.base.toInts()
    expect(colorOf(setup.app, "━●")).toEqual(warning)
    action!.run()
    const shown = await setup.frame((frame) => frame.includes("✓ Signs"))
    expect(rows(shown)[1]).toMatch(
      /^✓ Signs +A newer round came after you answered\. · 1 decision passed · Harbour · 1m$/,
    )
    press.pressArrow("down")
    press.pressKey("?")
    const help = await setup.frame((frame) => frame.includes("Passed, still held: A newer round came"))
    expect(help).toContain("Project: Harbour")
  })

  test("turned off it sends what is held, and says so", async () => {
    const made = await list({ held: ["t1"] })
    const { setup, held, toast, dismiss } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("1 review held"))
    await twice(made, "l")
    await until(() => toast() !== null, 5_000, "the message")
    expect(toast()).toMatchObject({ title: "1 review sent", message: "1 chat hears of it now." })
    expect(held.sent).toEqual(["t1"])
    dismiss()
    await setup.frame((frame) => frame.includes("●━ Hold reviews") && !frame.includes("review held"))
  })

  test("a refusal says what wasn't done and why, and the switch shows what the server has", async () => {
    const made = await list({ held: ["t1"] })
    const { setup, fake, held, toast } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("1 review held"))
    held.refuse = "This key may not change that."
    await twice(made, "s")
    await until(() => toast()?.title === "Not sent", 5_000, "the refusal")
    expect(toast()).toMatchObject({ message: "This key may not change that.", variant: "error" })
    await setup.settle()
    await twice(made, "l")
    await until(() => toast()?.title === "Not turned off", 5_000, "the refusal")
    await setup.frame((frame) => frame.includes("━● Hold reviews"))
    expect(fake.review.held!.on).toBe(true)
  })

  test("a change on another device shows at once", async () => {
    const { setup, held } = await list()
    await using _ = setup
    await setup.frame((frame) => frame.includes("●━ Hold reviews"))
    held.on = true
    held.answer("t0", 1, "deny")
    held.end("t0", "deny")
    setup.emit({ type: "pacer.reviews.updated", data: {} })
    await setup.frame((frame) => frame.includes("━● Hold reviews") && frame.includes("1 review held"))
  })

  test("in a narrow window its words are the shorter ones, each with its key", async () => {
    const { setup, press } = await list({ held: ["t0", "t2"], width: 60 })
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("2 held"))
    expect(rows(frame)[0]).toMatch(/^For you 1 +━● Hold +L +2 held +V +Send S$/)
    press.pressKey("v")
    await setup.frame((frame) => frame.includes("✓ Signs"))
  })

  test("the list of commands has each with its key", async () => {
    const { setup, held } = await list({ held: ["t0"] })
    await using _ = setup
    await setup.frame((frame) => frame.includes("1 review held"))
    setup.dispatch("pacer.review.send")
    await until(() => held.sent.length === 1, 5_000, "sent")
  })
})

describe("nothing is sent by one press of a key", () => {
  const OFF = "L again: switch off and send 2 reviews"
  const SEND = "S again: send 2 reviews"
  const ready = async (input: Parameters<typeof list>[0] = {}) => {
    const made = await list({ held: ["t0", "t2"], ...input })
    await made.setup.frame((frame) => /2 (reviews )?held/.test(frame))
    return made
  }

  test("S at his list asks for S again and says what goes out; the second S sends", async () => {
    const made = await ready()
    const { setup, held, press, calls } = made
    await using _ = setup
    press.pressKey("s")
    const asks = await setup.frame((frame) => frame.includes(SEND))
    expect(rows(asks)[0]).toMatch(/^Waiting for you 1 +━● Hold reviews +L +2 reviews held +V +S again: send 2 reviews$/)
    expect(calls()).toEqual([])
    press.pressKey("s")
    await until(() => held.sent.length === 2, 5_000, "sent")
    await setup.frame((frame) => !frame.includes("again:"))
    expect(held.on).toBe(true)
  })

  test("L where it would send asks for L again and says both that happens; turning on stays one press", async () => {
    const made = await ready()
    const { setup, held, press, calls, toast, dismiss } = made
    await using _ = setup
    press.pressKey("l")
    const asks = await setup.frame((frame) => frame.includes(OFF))
    expect(asks).toContain(`━● ${OFF}`)
    expect(held.on).toBe(true)
    held.stays["t0"] = "A newer round came after you answered."
    press.pressKey("l")
    await until(() => toast() !== null, 5_000, "the message")
    dismiss()
    await setup.frame((frame) => frame.includes("●━ Hold reviews") && frame.includes("1 review held"))
    // Off with one that stayed: on again sends nothing, so it asks nothing.
    press.pressKey("l")
    await until(() => held.on, 5_000, "turned on")
    expect(calls().map(([, body]) => body)).toEqual([{ on: false }, { on: true }])
  })

  test.each(["s", "l"] as const)("%s held down asks and goes no further", async (key) => {
    const made = await ready()
    const { setup, press, calls } = made
    await using _ = setup
    press.pressKey(key)
    repeat(made, key)
    await quiet()
    await setup.frame((frame) => frame.includes(key === "s" ? SEND : OFF))
    repeat(made, key)
    await quiet()
    expect(setup.app.captureCharFrame()).toContain(key === "s" ? SEND : OFF)
    expect(calls()).toEqual([])
  })

  test("any other key drops it and does what it always does", async () => {
    const made = await ready()
    const { setup, press, calls } = made
    await using _ = setup
    const ask = async () => {
      press.pressKey("s")
      await setup.frame((frame) => frame.includes(SEND))
    }
    const dropped = (also: (frame: string) => boolean) =>
      setup.frame((frame) => !frame.includes("again:") && frame.includes("Send now") && also(frame))
    await ask()
    press.pressKey("v")
    await dropped((frame) => frame.includes("✓ Signs"))
    await ask()
    press.pressTab()
    await dropped((frame) => !frame.includes("✓ Signs"))
    await ask()
    press.pressKey("d")
    await dropped(() => true)
    // Each of the two asks for itself.
    await ask()
    press.pressKey("l")
    await setup.frame((frame) => frame.includes(OFF) && !frame.includes(SEND))
    press.pressKey("s")
    await setup.frame((frame) => frame.includes(SEND) && !frame.includes(OFF))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Lamps?"))
    press.pressEscape()
    await dropped((frame) => frame.includes("Lamps") && !frame.includes("About Lamps?"))
    await ask()
    press.pressEscape()
    await dropped(() => true)
    expect(calls()).toEqual([])
  })

  test("it says the number that would go out now, and is dropped once nothing would or a click lands elsewhere", async () => {
    const made = await ready()
    const { setup, held, press, calls } = made
    await using _ = setup
    press.pressKey("s")
    await setup.frame((frame) => frame.includes(SEND))
    held.back("t0")
    setup.emit({ type: "pacer.reviews.updated", data: {} })
    await setup.frame((frame) => frame.includes("S again: send 1 review") && !frame.includes("reviews held"))
    held.back("t2")
    setup.emit({ type: "pacer.reviews.updated", data: {} })
    await setup.frame((frame) => !frame.includes("again:") && !frame.includes("held"))
    held.answer("t2", 1, "pass")
    held.end("t2", "pass")
    setup.emit({ type: "pacer.reviews.updated", data: {} })
    const back = await setup.frame((frame) => frame.includes("1 review held"))
    expect(back).not.toContain("again:")
    press.pressKey("s")
    await setup.frame((frame) => frame.includes("S again:"))
    await made.click("Waiting for you")
    await setup.frame((frame) => !frame.includes("again:"))
    expect(calls()).toEqual([])
  })

  test.each([
    [80, "s", /━● Hold +L +2 held +V +S again: send 2 reviews/],
    [60, "s", /For you 1 +S again: send 2 reviews/],
    [60, "l", /━● L again: switch off and send 2 reviews/],
  ] as const)("at %i columns %s keeps its words whole", async (width, key, words) => {
    const { setup, press } = await ready({ width })
    await using _ = setup
    press.pressKey(key)
    await setup.frame((frame) => words.test(frame))
  })

  test("on an open review S and L do nothing and aren't named, nor over the held ones or on one of them", async () => {
    const made = await ready()
    const { setup, press, calls } = made
    await using _ = setup
    const nothing = async () => {
      const before = setup.app.captureCharFrame()
      expect(before).toMatch(/━● Hold reviews {2,}2 reviews held +V +Send now ─/)
      for (const key of ["s", "s", "l", "l"]) press.pressKey(key)
      repeat(made, "s")
      await quiet()
      expect(setup.app.captureCharFrame()).toBe(before)
    }
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Lamps?") && frame.includes("1 decision"))
    await setup.settle()
    await nothing()
    press.pressKey("v")
    await setup.frame((frame) => frame.includes("✓ Signs"))
    await nothing()
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Signs?") && frame.includes("Take back B"))
    await setup.settle()
    await nothing()
    expect(calls()).toEqual([])
  })

  describe("in the list of commands", () => {
    const open = async (query: string) => {
      const made = await ready()
      made.setup.dialog.replace(() => <CommandPaletteDialog />)
      await made.setup.frame((frame) => frame.includes("Commands") || frame.includes("Search"))
      await made.press.typeText(query)
      await quiet()
      return made
    }

    test("Enter asks for Enter again in the row, held down too; the second one sends", async () => {
      const made = await open("send the held")
      const { setup, held, press, calls } = made
      await using _ = setup
      await setup.frame((frame) => frame.includes("Send the held reviews now"))
      press.pressEnter()
      const asks = await setup.frame((frame) => frame.includes("Enter again: send 2 reviews"))
      expect(asks).not.toContain("Send the held reviews now")
      repeat(made, "enter")
      await quiet()
      expect(calls()).toEqual([])
      press.pressEnter()
      await until(() => held.sent.length === 2, 5_000, "sent")
      await setup.frame((frame) => !frame.includes("again:"))
    })

    test("Hold reviews asks where it would switch off and send", async () => {
      const { setup, held, press } = await open("hold reviews")
      await using _ = setup
      await setup.frame((frame) => frame.includes("Now on"))
      press.pressEnter()
      await setup.frame((frame) => frame.includes("Enter again: switch off and send 2 reviews"))
      expect(held.on).toBe(true)
      press.pressEnter()
      await until(() => !held.on && held.sent.length === 2, 5_000, "turned off")
    })

    test("typing on or moving drops it", async () => {
      const { setup, press, calls } = await open("held")
      await using _ = setup
      const ask = async () => {
        press.pressEnter()
        await setup.frame((frame) => frame.includes("Enter again: "))
      }
      await setup.frame((frame) => frame.includes("Send the held reviews now"))
      const first = setup.app.captureCharFrame()
      if (first.indexOf("Show the held") < first.indexOf("Send the held")) press.pressArrow("down")
      await ask()
      await press.typeText(" ")
      await setup.frame((frame) => !frame.includes("again:") && frame.includes("Send the held reviews now"))
      press.pressBackspace()
      await setup.settle()
      if (first.indexOf("Show the held") < first.indexOf("Send the held")) press.pressArrow("down")
      await ask()
      press.pressArrow("down")
      await setup.frame((frame) => !frame.includes("again:") && frame.includes("Send the held reviews now"))
      expect(calls()).toEqual([])
    })
  })
})

describe("after the last review", () => {
  const begin = async (input: Parameters<typeof list>[0] = {}) => {
    const made = await list(input)
    await made.setup.frame((frame) => frame.includes("Caps") && frame.includes("Hold reviews"))
    made.press.pressEnter()
    return made
  }

  test.each([true, false])(
    "held: %p, it stops and says that nothing is left; a key pressed on answers nothing",
    async (on) => {
      const made = await begin()
      const { setup, held, press, toast, calls } = made
      await using _ = setup
      held.on = on
      await judge(made, "Caps", "p")
      await judge(made, "Lamps", "p")
      await judge(made, "Signs", "p")
      await until(() => toast() !== null, 5_000, "the message")
      expect(toast()!.message).toBe(`Passed${on ? ", held" : ""}: Signs. Nothing is left to review.`)
      await until(() => calls().some(([path]) => path === "task/t2/verdict"), 5_000, "its end")
      const answers = calls().length
      press.pressKey("p")
      await setup.settle()
      expect(setup.app.captureCharFrame()).not.toContain("About ")
      expect(calls()).toHaveLength(answers)
    },
  )

  test("those he skipped come after those after it, and none that he ended or that no longer waits", async () => {
    const made = await begin()
    const { setup, press, toast } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("About Caps?"))
    press.pressArrow("down")
    await judge(made, "Lamps", "p")
    await setup.frame((frame) => frame.includes("About Signs?"))
    await judge(made, "Signs", "p")
    // Round to the one he skipped.
    await setup.frame((frame) => frame.includes("About Caps?"))
    press.pressArrow("down")
    await setup.frame((frame) => frame.includes("About Lamps?"))
    press.pressArrow("up")
    await judge(made, "Caps", "p")
    await until(() => toast() !== null, 5_000, "the message")
    expect(toast()!.message).toBe("Passed: Caps. Nothing is left to review.")
  })

  test("the next one comes at once, by the list as it is known, and so does his list after the last", async () => {
    const made = await begin()
    const { setup, fake, toast, calls } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("About Caps?"))
    await setup.settle()
    fake.review.listAnswered = new Promise(() => {})
    await judge(made, "Caps", "p")
    await judge(made, "Lamps", "p")
    await judge(made, "Signs", "p")
    await until(() => toast() !== null, 5_000, "the message")
    await until(() => calls().some(([path]) => path === "task/t2/verdict"), 5_000, "its end")
    expect(toast()!.message).toBe("Passed: Signs. Nothing is left to review.")
  })

  test("one answered elsewhere is passed over once that is known", async () => {
    const made = await begin()
    const { setup, fake } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("About Caps?"))
    fake.review.waiting[CHAT] = fake.review.waiting[CHAT]!.filter((one) => one.task.id !== "t1")
    const reads = () => fake.calls.filter((call) => call.path.endsWith("review/waiting")).length
    const before = reads()
    setup.emit({ type: "pacer.reviews.updated", data: {} })
    await until(() => reads() > before, 5_000, "the list read anew")
    await setup.settle()
    await judge(made, "Caps", "p")
    await setup.frame((frame) => frame.includes("About Signs?"))
  })

  test("among the held ones the next held one comes, then what waits for him, and then it stops", async () => {
    const made = await list({ held: ["t0", "t2"] })
    const { setup, held, press, toast, calls } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("2 reviews held"))
    press.pressKey("v")
    await setup.frame((frame) => frame.includes("✓ Signs"))
    press.pressEnter()
    await judge(made, "Signs", "d", "1 answered")
    await judge(made, "Caps", "d", "1 answered")
    await setup.frame((frame) => frame.includes("Review 1 of 1") && frame.includes("Denied, held: Caps"))
    await judge(made, "Lamps", "p")
    await until(() => toast() !== null, 5_000, "the message")
    expect(toast()!.message).toBe("Passed, held: Lamps. Nothing is left to review.")
    await until(() => held.items.length === 3, 5_000, "all three held")
    const answers = calls().length
    press.pressKey("p")
    await setup.settle()
    expect(calls()).toHaveLength(answers)
  })

  test("its end on its way, the next one stands there, and a key pressed on does nothing to the one he ended", async () => {
    const made = await begin()
    const { setup, fake, press, calls } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("About Caps?") && frame.includes("1 decision"))
    press.pressKey("p")
    await setup.frame((frame) => /Enter decides it/.test(frame))
    await until(() => calls().length === 1, 5_000, "the answer")
    const answered = Promise.withResolvers<void>()
    fake.review.writeAnswered = answered.promise
    press.pressEnter()
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Lamps?"))
    press.pressKey("d")
    await setup.frame((frame) => frame.includes("Enter denies it"))
    answered.resolve()
    await until(() => calls().length === 3, 5_000, "the answer on the next one")
    expect(calls().map(([path]) => path)).toEqual(["task/t0/items/1", "task/t0/verdict", "task/t1/items/1"])
  })
})

describe("his reviews held, on an open review", () => {
  test("ended while it is on, each says it is held and the next one comes; the last one says so in the chat", async () => {
    const made = await list()
    const { setup, held, press, toast, calls } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("●━ Hold reviews"))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("Review 1 of 3") && frame.includes("Hold reviews"))
    await made.click("Hold reviews")
    await until(() => held.on)
    await judge(made, "Caps", "p")
    await setup.frame(
      (frame) => frame.includes("Passed, held: Caps. Ctrl+Z takes it back.") && frame.includes("1 review held"),
    )
    await judge(made, "Lamps", "d")
    await setup.frame((frame) => frame.includes("Denied, held: Lamps.") && frame.includes("2 reviews held"))
    await judge(made, "Signs", "p")
    // Not round to the first again, which is held.
    await until(() => toast() !== null, 5_000, "the message")
    expect(toast()!.message).toBe("Passed, held: Signs. Nothing is left to review.")
    await until(() => held.items.length === 3, 5_000, "the last end")
    expect(held.items.map((one) => one.task.id)).toEqual(["t2", "t1", "t0"])
    toast()!.action!.run()
    await until(() => held.items.length === 2, 5_000, "taken back")
    expect(calls().at(-1)).toEqual(["task/t2/undo", { round: 1 }])
  })

  test("read again as it shows, the review keeps its buttons: a click meets what it was aimed at", async () => {
    const { setup, fake, press } = await list()
    await using _ = setup
    await setup.frame((frame) => frame.includes("Caps"))
    await setup.settle()
    const answered = Promise.withResolvers<void>()
    fake.review.readAnswered = answered.promise
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Caps?") && frame.includes("1 decision"))
    const before = textAt(setup, "Take option 1 P")
    expect(before).toBeDefined()
    answered.resolve()
    await setup.settle()
    expect(textAt(setup, "Take option 1 P") === before).toBe(true)
  })

  test("Ctrl+Z takes an end that is held back", async () => {
    const made = await list()
    const { setup, held, press } = made
    await using _ = setup
    held.on = true
    await setup.frame((frame) => frame.includes("Caps"))
    press.pressEnter()
    await judge(made, "Caps", "p")
    await setup.frame((frame) => frame.includes("Passed, held: Caps"))
    press.pressKey("z", { ctrl: true })
    await setup.frame((frame) => frame.includes("About Caps?") && frame.includes("1 answered"))
    expect(held.items).toEqual([])
  })

  test.each(WAYS)(
    "a held one opened by %s says so; changed it stays held, and ended again the next held one comes",
    async (way) => {
      const made = await list({ held: ["t0", "t2"] })
      const { setup, held, press } = made
      await using _ = setup
      await setup.frame((frame) => frame.includes("2 reviews held"))
      press.pressKey("v")
      await setup.frame((frame) => frame.includes("✓ Signs"))
      if (way === "key") press.pressEnter()
      if (way === "mouse") await made.click("✓ Signs")
      const open = await setup.frame((frame) => frame.includes("About Signs?") && frame.includes("Passed, held"))
      expect(open).toContain("Held 1 of 2")
      expect(open).toContain("Take back B")
      expect(made.fake.calls.filter((call) => call.path.endsWith("/task/t2")).at(-1)!.query).toEqual({ held: "1" })
      await by(made, way, "d", "Send back D")
      await setup.frame((frame) => frame.includes("Denied, held"))
      expect(held.items.find((one) => one.task.id === "t2")!.held.verdict).toBe("deny")
      await setup.frame((frame) => /Comment on the whole review|Whole review:|Enter denies it/.test(frame))
      await press.typeText("Too dark")
      press.pressEnter()
      await setup.frame((frame) => frame.includes("Held 2 of 2") && frame.includes("About Caps?"))
      expect(held.items.map((one) => [one.task.id, one.held.verdict])).toEqual([
        ["t2", "deny"],
        ["t0", "pass"],
      ])
      expect(setup.app.captureCharFrame()).toContain("Denied, held: Signs")
    },
  )

  test.each(WAYS)("Take back by %s opens it again among his reviews, his answers in it", async (way) => {
    const made = await list({ held: ["t0", "t2"] })
    const { setup, held, press, calls } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("2 reviews held"))
    press.pressKey("v")
    await setup.frame((frame) => frame.includes("✓ Signs"))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("Take back B"))
    await by(made, way, "b", "Take back")
    const open = await setup.frame((frame) => frame.includes("Review 2 of 2") && frame.includes("About Signs?"))
    expect(calls().at(-1)).toEqual(["task/t2/undo", { held: true }])
    await setup.frame((frame) => frame.includes("1 answered") && !frame.includes("Passed, held"))
    expect(open).toContain("1 review held")
    expect(held.items.map((one) => one.task.id)).toEqual(["t0"])
  })

  test.each(WAYS)("the held ones are listed over the panel by %s, and one of them opens", async (way) => {
    const made = await list({ held: ["t0", "t2"] })
    const { setup, press } = made
    await using _ = setup
    await setup.frame((frame) => frame.includes("2 reviews held"))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Lamps?") && frame.includes("2 reviews held"))
    await by(made, way, "v", "2 reviews held")
    await setup.frame(
      (frame) => frame.includes("Nobody hears of these until you send them.") && frame.includes("✓ Caps"),
    )
    // The review's own keys wait meanwhile.
    press.pressKey("p")
    press.pressEscape()
    await setup.frame((frame) => !frame.includes("Nobody hears"))
    await setup.settle()
    // Esc left the list alone: the review is still there.
    expect(setup.app.captureCharFrame()).toContain("About Lamps?")
    expect(made.calls()).toEqual([])
    await by(made, way, "v", "2 reviews held")
    await setup.frame((frame) => frame.includes("✓ Caps"))
    if (way === "key") {
      press.pressArrow("down")
      press.pressEnter()
    }
    if (way === "mouse") await made.click("✓ Caps")
    await setup.frame((frame) => frame.includes("Held 2 of 2") && frame.includes("About Caps?"))
  })

  test("a click on Send now says what it did over the small pictures; one that stayed says why", async () => {
    const made = await list({ held: ["t0", "t2"], width: 140 })
    const { setup, held, press, toast } = made
    await using _ = setup
    held.stays["t2"] = "A newer round came after you answered."
    await setup.frame((frame) => frame.includes("2 reviews held"))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("About Lamps?") && frame.includes("Send now"))
    await made.click("Send now")
    await setup.frame((frame) =>
      frame.includes(
        "1 review sent. 1 chat hears of it now. Still held: Signs. A newer round came after you answered.",
      ),
    )
    expect(toast()).toBeNull()
    await setup.frame((frame) => frame.includes("1 review held"))
    press.pressKey("v")
    await setup.frame((frame) => frame.includes("✓ Signs"))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("Passed, still held: A newer round came after you answered."))
  })

  test.each([
    [127, 48],
    [80, 24],
  ])("at %i × %i it takes no row and covers nothing", async (width, height) => {
    const open = async (holds: boolean) => {
      const made = await list({ width, height, holds, ...(holds ? { held: ["t0"] } : {}) })
      openReview(made.setup.dialog, { sessionID: CHAT, task: "t1" })
      const frame = await made.setup.frame(
        (frame) =>
          frame.includes("About Lamps?") && frame.includes("1 decision") && frame.includes("1 review held") === holds,
      )
      await made.setup[Symbol.asyncDispose]()
      return frame.split("\n")
    }
    const [without, held] = [await open(false), await open(true)]
    const panel = without.findIndex((row) => row.startsWith(" └"))
    expect(barOf(held.join("\n")).panel).toBe(panel)
    // The header says how many reviews there are, which one less is.
    const same = (frame: string[]) => frame.filter((_, at) => at !== panel && !frame[at]!.includes(" of "))
    expect(same(held)).toEqual(same(without))
    expect(held[panel]).toMatch(/─ ━● Hold reviews +1 review held +V +Send now ─+┘/)
  })

  test("beside what a round says to him a held end has its place, and neither is cut", async () => {
    const made = await list({ held: ["t0"], width: 80, height: 24 })
    const { setup, fake, press } = made
    await using _ = setup
    const notice = "Blind: a job has judged this round already."
    const read = fake.review.reviews["t0"]!
    fake.review.reviews["t0"] = { ...read, rounds: read.rounds.map((round) => ({ ...round, notice })) }
    await setup.frame((frame) => frame.includes("1 review held") || frame.includes("1 held"))
    press.pressKey("v")
    await setup.frame((frame) => frame.includes("✓ Caps"))
    press.pressEnter()
    const frame = await setup.frame((frame) => frame.includes("About Caps?") && frame.includes("Take back B"))
    expect(frame).toContain(notice)
    expect(frame).toContain("Passed, held")
  })
})

describe("the words of held reviews", () => {
  const left = (title: string) => ({ task: title, title, why: "The task was closed after you answered." })
  const one = (held: Partial<PacerReviewHeld["items"][number]["held"]>, title = "Mend the door") => ({
    task: { id: "t", title },
    since: NOW,
    items: 5,
    waiting: 0,
    project: { id: "p", name: "Shop" },
    kinds: { picture: 5, video: 2, decision: 1, text: 0 },
    held: { at: NOW, verdict: "pass" as const, passed: 0, denied: 0, dismissed: 0, ...held },
  })

  test("what a sending says: how many went, who hears, and what stayed", () => {
    expect(sentWords({ sent: 0, chats: 0, left: [] })).toBeUndefined()
    expect(sentWords({ sent: 2, chats: 1, left: [] })).toMatchObject({
      title: "2 reviews sent",
      text: "1 chat hears of them now.",
      as: "sent",
    })
    expect(sentWords({ sent: 1, chats: 2, left: [left("A"), left("B")] })).toMatchObject({
      title: "1 review sent",
      text: "2 chats hear of it now. 2 are still held.",
      as: "stayed",
    })
    expect(sentWords({ sent: 0, chats: 0, left: [left("A")] })).toMatchObject({
      title: "Nothing was sent",
      text: "Still held: A. The task was closed after you answered.",
    })
  })

  test("his answers, the denials first; where all passed, what it holds", () => {
    expect(answersWords(one({ verdict: "deny", denied: 2, passed: 5 }))).toBe("2 denied, 5 passed")
    expect(answersWords(one({ passed: 4, dismissed: 1 }))).toBe("4 passed, 1 dismissed")
    expect(answersWords(one({ passed: 6 }))).toBe("3 pictures · 2 clips · 1 decision passed")
    expect(answersWords(one({ verdict: "deny" }))).toBe("Denied")
    expect(endWords({ verdict: "deny" })).toBe("Denied, held")
    expect(endWords({ verdict: "pass", why: "Why." })).toBe("Passed, still held: Why.")
  })

  test("a line that gets narrower loses its project, his answers, then its name's end; the age stays", () => {
    const review = one({ verdict: "deny", denied: 2, why: "A newer round came after you answered." })
    const said = (width: number) => {
      const { name, why, soft, age } = heldLine(review, "5m", width)
      const words = `${name}  ${[why, soft, age].filter(Boolean).join(" · ")}`
      expect(words.length).toBeLessThanOrEqual(width)
      return words
    }
    expect(said(90)).toBe("Mend the door  A newer round came after you answered. · 2 denied · Shop · 5m")
    expect(said(72)).toBe("Mend the door  A newer round came after you answered. · 2 denied · 5m")
    expect(said(60)).toBe("Mend the door  A newer round came after you answered. · 5m")
    expect(said(57)).toBe("Mend the do…  A newer round came after you answered. · 5m")
    expect(said(40)).toBe("Mend the do…  A newer round came a… · 5m")
  })
})
