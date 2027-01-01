/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview, PacerReviewEarlier, PacerReviewRound } from "@opencode/client"
import { wordsThen } from "../../src/review/earlier"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal } from "../fixture/image"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { barOf } from "./bar"

// The workspace's page docs/reference/review-screen.md, "The version before, with his answer" (the owner, 6 Dec 2026: "make
// this toggle button r"): R shows what the item on show was, what he answered to it and when, with his note and marks, and
// nothing he presses there reaches the version he can answer.

const TASK = "m08pfywx4es4"
const NEXT = "r5tn2k8c0w1p"
const HOUR = 3_600_000
const PNG = (await new Bun.Image(diffImageFixture)
  .resize(1200, 800, { filter: "nearest" })
  .png()
  .bytes()) as Uint8Array<ArrayBuffer>
const sha = (letter: string) => letter.repeat(64)
const picture = (letter: string) => ({ sha256: sha(letter), mime: "image/png", width: 1200, height: 800 })
const box = { x: 500, y: 500, w: 200, h: 120, where: "box at 500,500 size 200×120" }

const review = (id: string): PacerReview => ({
  task: { id, title: id === TASK ? "Kerb at the quay" : "Signs", state: "review" },
  project: { id: "proj_1", name: "Harbour" },
  rounds: [
    {
      round: 3,
      opened: NOW - HOUR,
      by: "a lead",
      items: [
        { n: 1, kind: "picture", name: "kerb.png", version: 3, comment: "The kerb, now whole.", file: picture("a") },
        { n: 2, kind: "picture", name: "lamp.png", file: picture("a") },
        { n: 3, kind: "decision", name: "?", question: "Which stone?", options: ["Grey", "Red"] },
        { n: 4, kind: "picture", name: "new.png", file: picture("a") },
      ],
      notes: [{ id: "now", item: 1, pane: "result", text: "look here", by: "Main", ...box }],
    },
  ],
})
const version = (
  round: number,
  items: PacerReviewRound["items"],
  more: Partial<PacerReviewRound> = {},
  own = true,
): PacerReviewEarlier["versions"][number] => ({
  task: own ? TASK : "elsewhere",
  title: own ? "Kerb at the quay" : "Quay, a first look",
  own,
  answered: NOW - 5 * HOUR,
  round: { round, opened: NOW - 6 * HOUR, by: "a lead", items, notes: [], ...more },
})
const EARLIER: Record<string, PacerReviewEarlier> = {
  [`${TASK}/3/1`]: {
    likely: false,
    versions: [
      version(
        2,
        [
          {
            ...{ n: 5, kind: "picture", name: "kerb-old.png", version: 2, verdict: "deny", file: picture("b") },
            // Longer than the words of the version on show.
            comment: "The kerb as it was first made, with the gap. ".repeat(8),
          },
        ],
        {
          verdict: "deny",
          comment: "Not one of these is done.",
          notes: [
            { id: "c", item: 5, pane: "item", text: "The edge is broken" },
            { id: "m", item: 5, pane: "result", text: "this gap", ...box },
          ],
        },
      ),
      version(1, [{ n: 1, kind: "picture", name: "sketch.png", verdict: "pass", file: picture("c") }], {}, false),
    ],
  },
  [`${TASK}/3/2`]: {
    likely: false,
    versions: [version(1, [{ n: 2, kind: "picture", name: "lamp.png", verdict: "pass", file: picture("b") }])],
  },
  [`${TASK}/3/3`]: {
    likely: false,
    versions: [
      version(2, [
        {
          ...{ n: 1, kind: "decision", name: "?", question: "Which stone first?", options: ["Sand", "Slate"] },
          ...{ verdict: "pass", choice: 2 },
        },
      ]),
    ],
  },
  [`${TASK}/3/4`]: { likely: false, versions: [] },
}

async function screen(input: { offered?: boolean; width?: number; height?: number } = {}) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = {
    ...fake.features,
    review: true,
    ...(input.offered === false ? {} : { reviewEarlier: true }),
  }
  for (const id of [TASK, NEXT]) fake.review.reviews[id] = review(id)
  fake.review.earlier = { ...EARLIER }
  fake.review.waiting[CHAT] = [NEXT, TASK].map((id, at) => ({
    task: { id, title: id },
    ...{ round: 3, since: NOW - at * HOUR, items: 4, waiting: 4 },
  }))
  for (const letter of ["a", "b", "c"]) fake.review.files[sha(letter)] = PNG
  const images = imageTerminal({ placeholders: true, cell: { width: 10, height: 21 } })
  const setup = await renderPacer({
    fake,
    imageTerminal: images.terminal,
    width: input.width ?? 127,
    height: input.height ?? 48,
    content: () => <ReviewKeys />,
  })
  openReview(setup.dialog, { sessionID: CHAT, task: TASK, list: [TASK, NEXT] })
  await setup.frame((frame) => frame.includes("Result · kerb.png") && frame.includes("look here"))
  const asked = () => fake.calls.filter((call) => call.path.endsWith("/earlier")).map((call) => call.path)
  return {
    setup,
    fake,
    asked,
    press: setup.app.mockInput,
    writes: () => fake.calls.filter((call) => call.method !== "GET" && call.path.includes("review")),
    async click(words: string) {
      await setup.app.renderOnce()
      const rows = setup.app
        .captureCharFrame()
        .split("\n")
        .map((row) =>
          [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(row)]
            .map((one) => one.segment[0])
            .join(""),
        )
      const y = rows.findIndex((row) => row.includes(words))
      if (y === -1) throw new Error(`"${words}" isn't on the screen:\n${rows.join("\n")}`)
      await setup.app.mockMouse.click(rows[y]!.indexOf(words) + 1, y)
    },
  }
}
const MARK = " Earlier version "
const shows =
  (...words: string[]) =>
  (frame: string) =>
    words.every((word) => frame.includes(word))
const now = (frame: string) => !frame.includes(MARK) && frame.includes(" Pass P ")
const READ_ONLY = "An earlier version is read only. R or Esc goes back to where you can answer."
/** The cell where a label stands, by columns. */
const spot = (frame: string, words: string) => {
  const rows = frame.split("\n")
  const y = rows.findIndex((row) => row.includes(words))
  const before = rows[y]!.slice(0, rows[y]!.indexOf(words))
  return [y, [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(before)].length]
}

describe("R, the version before", () => {
  test("says which one it is, what he answered and when, with his note, his mark and his words; R goes back", async () => {
    const { setup, press } = await screen()
    await using _ = setup
    const before = setup.app.captureCharFrame()
    expect(before).toContain("R  earlier version")
    press.pressKey("r")
    const then = await setup.frame(shows(MARK, "Result · kerb-old.png", "this gap"))
    expect(then).toContain(" v2 · Round 2 ")
    expect(then).toContain(" ✕ You denied it 5 h ago ")
    expect(then).toContain("Your comment on it then")
    expect(then).toContain("The edge is broken")
    expect(then).toContain("You, on the whole review: Not one of these is done.")
    expect(then).toContain("R  current version")
    expect(then).toContain("Shift R  next earlier one")
    // Nothing of the version he can answer stands on it, nor a way to answer.
    for (const word of ["look here", " Deny D ", " Pass P ", "N  note", "C  comment"]) expect(then).not.toContain(word)
    // In the same place: the same spot of both pictures is the same cell, though its words are longer.
    expect(spot(then, " 1 · this gap ")).toEqual(spot(before, " 1 Main · look here "))
    press.pressKey("r")
    expect(await setup.frame(shows("Result · kerb.png", "look here", "Comment on picture 1"))).not.toContain(MARK)
  })

  test("on a narrow line its words give way before the answer and the way back are covered", async () => {
    const { setup, fake, press } = await screen({ width: 80, height: 24 })
    await using _ = setup
    const one = (own: boolean) =>
      version(
        12,
        [{ n: 1, kind: "picture", name: "kerb-old.png", version: 11, verdict: "dismiss", file: picture("b") }],
        {},
        own,
      )
    fake.review.earlier[`${TASK}/3/2`] = { likely: true, versions: [one(true), one(false), one(true)] }
    press.pressArrow("right")
    await setup.frame(shows("Result · lamp.png"))
    press.pressKey("r")
    expect(await setup.frame(shows("You dismissed it"))).toMatch(
      /─ Earlier version  Round 12 · 1 of 3  – You dismissed it 5 h ago ─* ?Back R ─/,
    )
    press.pressKey("R", { shift: true })
    expect(await setup.frame(shows("2 of 3"))).toMatch(
      /─ Earlier version  Round 12 · 2 of 3  – You dismissed it 5 h ago ─* ?Back R ─/,
    )
  })

  test("Shift+R goes on through the best three and round to the first; another task's is named", async () => {
    const { setup, press } = await screen()
    await using _ = setup
    press.pressKey("r")
    await setup.frame(shows("kerb-old.png"))
    press.pressKey("r", { shift: true })
    const second = await setup.frame(shows("Result · sketch.png"))
    expect(second).toContain(" Round 1 of Quay, a first look · 2 of 2 ")
    expect(second).toContain(" ✓ You passed it 5 h ago ")
    expect(second).toContain("You wrote none.")
    press.pressKey("r", { shift: true })
    await setup.frame(shows("Result · kerb-old.png"))
    // On another item it begins with the best again.
    press.pressKey("r", { shift: true })
    await setup.frame(shows("Result · sketch.png"))
    press.pressArrow("right")
    await setup.frame(shows(MARK, "Result · lamp.png"))
    press.pressKey("r", { shift: true })
    await setup.frame(shows("This is its only earlier version."))
    press.pressArrow("left")
    await setup.frame(shows("Result · kerb-old.png"))
  })

  test("← → keep it on, an item without one says so, Esc goes back to where he was; another review starts with it off", async () => {
    const { setup, press } = await screen()
    await using _ = setup
    press.pressKey("r")
    await setup.frame(shows(MARK, "kerb-old.png"))
    press.pressArrow("right")
    await setup.frame(shows(MARK, "Result · lamp.png", "You passed it"))
    press.pressArrow("right")
    const decision = await setup.frame(shows(MARK, "Which stone first?"))
    expect(decision).toContain("● 2. Slate")
    expect(decision).toContain("✓ You took option 2 5 h ago")
    press.pressArrow("right")
    const none = await setup.frame(shows("No earlier version: nothing earlier has a name or a picture like it."))
    expect(none).toContain("R or Esc goes back to where you can answer.")
    expect(barOf(none).counts(4, 4)).toBe(true)
    press.pressEscape()
    await setup.frame((frame) => now(frame) && frame.includes("Result · new.png"))
    press.pressKey("r")
    await setup.frame(shows("No earlier version"))
    press.pressArrow("down")
    await setup.frame((frame) => now(frame) && frame.includes("Signs"))
  })

  test("every key and click that would answer, write, draw, take back or end says it is read only and sends nothing", async () => {
    const made = await screen()
    const { setup, press, writes } = made
    await using _ = setup
    press.pressKey("p")
    await setup.frame(shows("Result · lamp.png"))
    press.pressArrow("left")
    await setup.frame(shows("Result · kerb.png"))
    await until(() => writes().length === 1, 5_000)
    press.pressKey("r")
    const said = async (act: () => unknown, what: string) => {
      // Off and on again takes the words away.
      press.pressKey("r")
      await setup.frame((frame) => !frame.includes(MARK))
      press.pressKey("r")
      await setup.frame((frame) => frame.includes("kerb-old.png") && !frame.includes(READ_ONLY))
      await act()
      const frame = await setup.frame(shows(READ_ONLY)).catch((error) => {
        throw new Error(`${what}: ${error.message}`)
      })
      expect(frame).toContain("Result · kerb-old.png")
    }
    for (const key of ["p", "d", "x", "1", "2", "3", "4", "c", "n", "k"]) await said(() => press.pressKey(key), key)
    await said(() => press.pressEnter(), "Enter")
    await said(() => press.pressKey("z", { ctrl: true }), "Ctrl+Z")
    await said(() => press.pressBackspace(), "Backspace")
    await said(() => setup.app.mockMouse.click(40, 30), "a click on the picture")
    await said(() => setup.app.mockMouse.drag(30, 30, 50, 36), "a drag on the picture")
    await said(() => made.click("The edge is broken"), "a click on the comment")
    // His own mark of then, picked and moved by its keys.
    press.pressTab()
    press.pressArrow("right", { shift: true })
    press.pressArrow("down", { meta: true })
    press.pressKey("DELETE")
    await setup.settle()
    expect(writes()).toHaveLength(1)
    // Back, the same key answers the version on show.
    press.pressKey("r")
    await setup.frame((frame) => now(frame) && frame.includes("Result · kerb.png"))
    press.pressKey("d")
    await until(() => writes().length === 2, 5_000)
    expect(writes().at(-1)!.path).toEndWith(`/task/${TASK}/items/1`)
    expect(writes().at(-1)!.body).toMatchObject({ verdict: "deny", version: 3 })
  })

  test("a decision's option of then can't be taken by a click", async () => {
    const { setup, press, click, writes } = await screen()
    await using _ = setup
    press.pressArrow("right")
    press.pressArrow("right")
    await setup.frame(shows("Which stone?"))
    press.pressKey("r")
    await setup.frame(shows("Which stone first?"))
    await click("1. Sand")
    await setup.frame(shows(READ_ONLY))
    expect(writes()).toEqual([])
  })

  test("by mouse: its words in the line of keys show it, Back leaves it", async () => {
    const { setup, click } = await screen()
    await using _ = setup
    await click("earlier version")
    await setup.frame(shows(MARK, "kerb-old.png"))
    await click("next earlier one")
    await setup.frame(shows("sketch.png"))
    await click("Back R")
    await setup.frame((frame) => now(frame) && frame.includes("Result · kerb.png"))
  })

  test("the zoom and the place in the picture stay on a flip", async () => {
    const { setup, press } = await screen()
    await using _ = setup
    for (let at = 0; at < 3; at++) press.pressKey("+")
    press.pressArrow("right")
    const before = await setup.frame((frame) => frame.includes("zoom 2.3×") && frame.includes("look here"))
    press.pressKey("r")
    const then = await setup.frame(shows("zoom 2.3×", "this gap"))
    expect(spot(then, " 1 · this gap ")).toEqual(spot(before, " 1 Main · look here "))
    press.pressKey("r")
    expect(await setup.frame(shows("zoom 2.3×", "look here"))).not.toContain(MARK)
  })

  test("letters typed in a comment stay words, and R leaves an outline begun to Ctrl+Z", async () => {
    const { setup, press, writes } = await screen()
    await using _ = setup
    press.pressKey("c")
    await setup.frame(shows("leave the field"))
    await press.typeText("r R")
    expect(await setup.frame(shows("r R"))).not.toContain(MARK)
    press.pressEscape()
    await until(() => writes().length === 1, 5_000)
    await setup.app.mockMouse.click(40, 30)
    await setup.frame(shows("Backspace  a point back"))
    press.pressKey("r")
    expect(await setup.frame(shows(MARK, "kerb-old.png"))).not.toContain("a point back")
    press.pressKey("r")
    await setup.frame(shows("Outline dropped. Ctrl+Z brings it back."))
    press.pressKey("z", { ctrl: true })
    await setup.frame(shows("Backspace  a point back"))
    expect(writes()).toHaveLength(1)
  })

  test("it is read once the item is on the screen, for that one alone, and a flip then asks nothing more", async () => {
    const { setup, press, asked } = await screen()
    await using _ = setup
    await until(() => asked().length === 1, 5_000)
    expect(asked()[0]).toEndWith(`/review/task/${TASK}/rounds/3/items/1/earlier`)
    await setup.settle()
    press.pressKey("r")
    await setup.frame(shows("kerb-old.png"))
    press.pressKey("r")
    await setup.frame(now)
    expect(asked()).toHaveLength(1)
  })

  test("one that can't be read says so, and is asked again on the next R", async () => {
    const { setup, fake, press } = await screen()
    await using _ = setup
    delete fake.review.earlier[`${TASK}/3/2`]
    press.pressArrow("right")
    await setup.frame(shows("Result · lamp.png"))
    press.pressKey("r")
    await setup.frame(shows("The earlier versions couldn't be read"))
    press.pressKey("r")
    await setup.frame(now)
    fake.review.earlier[`${TASK}/3/2`] = EARLIER[`${TASK}/3/2`]!
    press.pressKey("r")
    await setup.frame(shows(MARK, "You passed it"))
  })

  test("a newer version that comes in meanwhile changes nothing on show", async () => {
    const { setup, fake, press } = await screen()
    await using _ = setup
    press.pressKey("r")
    await setup.frame(shows(MARK, "kerb-old.png"))
    const read = review(TASK)
    const [round] = read.rounds
    fake.review.reviews[TASK] = {
      ...read,
      rounds: [
        {
          ...round!,
          items: round!.items.map((one) => (one.n === 1 ? { ...one, version: 4, file: picture("c") } : one)),
        },
      ],
    }
    fake.review.waiting[CHAT] = fake.review.waiting[CHAT]!.map((one) => ({ ...one, newest: NOW }))
    const reads = () => fake.calls.filter((call) => call.path.endsWith(`/task/${TASK}`)).length
    const before = reads()
    setup.emit({ type: "pacer.reviews.updated", data: {} })
    await until(() => reads() > before, 5_000)
    await setup.settle()
    expect(setup.app.captureCharFrame()).toContain("Result · kerb-old.png")
    press.pressKey("r")
    await setup.frame(shows("has a new version", "Result · kerb.png"))
  })

  test("at 80 × 24 it still says which one, his answer and the way back, and that it is read only", async () => {
    const { setup, press } = await screen({ width: 80, height: 24 })
    await using _ = setup
    expect(setup.app.captureCharFrame()).toContain("R  earlier version")
    press.pressKey("r")
    const then = await setup.frame(shows(MARK, "kerb-old.png"))
    expect(then).toContain(" v2 · Round 2 ")
    expect(then).toContain(" ✕ You denied it 5 h ago ")
    expect(then).toContain(" Back R ")
    press.pressKey("p")
    await setup.frame(shows("Read only: R or Esc goes back"))
    press.pressKey("r", { shift: true })
    expect(await setup.frame(shows("sketch.png"))).toContain(" ✓ You passed it 5 h ago ")
  })

  test("from a CLIProxyPacer that gives none nothing of it shows or is asked", async () => {
    const { setup, press, asked } = await screen({ offered: false })
    await using _ = setup
    await setup.frame(shows("Comment on picture 1", "kerb.png  sent by"))
    await setup.settle()
    const before = setup.app.captureCharFrame()
    expect(before).not.toContain("earlier version")
    press.pressKey("r")
    press.pressKey("r", { shift: true })
    await setup.settle()
    expect(now(setup.app.captureCharFrame())).toBe(true)
    expect(asked()).toEqual([])
  })
})

test("what he wrote then: on the item, else on the whole review; what has no room in the box goes over the picture", () => {
  const long = "The kerb has to be whole. ".repeat(8).trim()
  expect(wordsThen({ own: "Too dark", whole: "" }, 50)).toMatchObject({ text: "Too dark", rest: [] })
  expect(wordsThen({ own: "", whole: "Not done" }, 50)).toEqual({
    title: "Your comment on that whole review",
    text: "Not done",
    rest: [],
  })
  expect(wordsThen({ own: long, whole: "Not done" }, 50).rest).toEqual([
    `You: ${long}`,
    "You, on the whole review: Not done",
  ])
  expect(wordsThen({ own: "", whole: "" }, 50)).toMatchObject({ text: "You wrote none.", rest: [] })
})
