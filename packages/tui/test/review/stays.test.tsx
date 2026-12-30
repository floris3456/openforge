/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview } from "@opencode/client"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { WAITING_MS } from "../../src/review/store"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal } from "../fixture/image"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { barOf } from "./bar"

// The owner, 30 Dec 2026 (workspace task 98vrrrab8haj): "when I am reviewing an item, and when a new item comes in, for
// some reason the current item changes". Whatever comes in, leaves or is numbered anew while he is on an item, it stays
// on show with its zoom, its notes and what he is typing; only his own key, click or answer moves him.

type Round = PacerReview["rounds"][number]
type Item = Round["items"][number]

const TASK = "m08pfywx4es4"
const STEP = "s1rst0000001"
const picture = (letter: string) => ({ sha256: letter.repeat(64), mime: "image/png", width: 1200, height: 800 })
/** Item `name` of the task, in every round and version of it, under the number it has now. */
const item = (name: string, n: number, extra: Partial<Item> = {}): Item => ({
  n,
  item: `it-${name}`,
  kind: "picture",
  name: `${name}.png`,
  file: picture("a"),
  ...extra,
})
const round = (number: number, items: Item[], extra: Partial<Round> = {}): Round => ({
  round: number,
  opened: NOW - 3_600_000,
  by: "floris's lead",
  items,
  notes: [],
  ...extra,
})
const review = (rounds: Round[], extra: Partial<PacerReview> = {}): PacerReview => ({
  task: { id: TASK, title: "Draw the counter", state: "review" },
  project: { id: "proj_1", name: "QuettaForge" },
  rounds,
  ...extra,
})
const replaced = (number: number, items: Item[], task = TASK) =>
  round(number, items, { closed: { why: "replaced", task, round: number + 1 } })
const START = [item("roof", 1), item("door", 2), item("lamp", 3)]
const PNG = await new Bun.Image(diffImageFixture).resize(1200, 800, { filter: "nearest" }).png().bytes()

async function screen(first = review([round(1, START)]), more: Record<string, PacerReview> = {}) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true }
  Object.assign(fake.review.reviews, { [TASK]: first }, more)
  for (const letter of ["a", "b"]) fake.review.files[letter.repeat(64)] = PNG as Uint8Array<ArrayBuffer>
  const images = imageTerminal({ placeholders: true, cell: { width: 10, height: 21 } })
  const setup = await renderPacer({
    fake,
    imageTerminal: images.terminal,
    width: 127,
    height: 48,
    content: () => <ReviewKeys />,
  })
  return { setup, fake }
}
type Made = Awaited<ReturnType<typeof screen>>

/** The name over the picture: the item on show. */
const on = (name: string) => (frame: string) => frame.includes(`Result · ${name}.png `)
const writes = ({ fake }: Made) =>
  fake.calls
    .filter((call) => call.method !== "GET" && call.path.includes("/review/task/"))
    .map((call): [string, unknown] => [call.path.split("/review/task/")[1] ?? "", call.body])
const typing = ({ setup }: Made) => until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
const typed = ({ setup }: Made) => setup.app.renderer.currentFocusedEditor?.plainText

/**
 * He denies the roof and is on the door, zoomed in, with a comment half typed, as CLIProxyPacer answers that the round
 * has gone on: the screen reads the review again and finds `then`.
 */
async function meanwhile(made: Made, then: PacerReview, write: (made: Made) => Promise<unknown> = comment) {
  const { setup, fake } = made
  openReview(setup.dialog, { sessionID: CHAT, task: TASK })
  await setup.frame((frame) => on("roof")(frame) && frame.includes("3 pictures"))
  await setup.settle()
  let answer = () => {}
  fake.review.writeAnswered = new Promise<void>((resolve) => (answer = resolve))
  setup.app.mockInput.pressKey("d")
  await setup.frame(on("door"))
  setup.app.mockInput.pressKey("+")
  await setup.frame((frame) => /zoom 1\.\d×/.test(frame))
  await write(made)
  fake.review.reviews[TASK] = then
  fake.review.withdrawn = 2
  const reads = () => fake.calls.filter((call) => call.method === "GET" && /review\/task\/\w+$/.test(call.path)).length
  const before = reads()
  answer()
  await until(() => reads() > before, 5_000, "the review read again")
  fake.review.withdrawn = undefined
  await setup.settle()
}
async function comment(made: Made) {
  made.setup.app.mockInput.pressKey("c")
  await typing(made)
  await made.setup.app.mockInput.typeText("the handle is")
}
const keep = async (made: Made) => {
  await made.setup.app.mockInput.typeText(" too low")
  made.setup.app.mockInput.pressEnter()
}
const lastWrite = (made: Made, path: RegExp) => writes(made).findLast(([to]) => path.test(to))

const NEW = item("wall", 1)
/** `[what happens, the review then, how many items it has, the door's number and its place]`. */
const CASES: [string, PacerReview, number, number, number][] = [
  ["one comes in before it", review([round(1, [NEW, item("roof", 2), item("door", 3), item("lamp", 4)])]), 4, 3, 3],
  ["one comes in after it", review([round(1, [...START, item("wall", 4)])]), 4, 2, 2],
  ["one before it leaves", review([round(1, [item("door", 1), item("lamp", 2)])]), 2, 1, 1],
  [
    "a new round has them all, and a new one first",
    review([replaced(1, START), round(2, [NEW, item("roof", 2), item("lamp", 3), item("door", 4)])]),
    4,
    4,
    4,
  ],
]

describe("the item he is on stays while he judges", () => {
  for (const [what, then, count, number, place] of CASES)
    test(`${what}: it stays, zoomed, with the words half typed, and they are kept on it`, async () => {
      const made = await screen()
      await using _ = made.setup
      await meanwhile(made, then)
      const frame = await made.setup.frame((frame) => barOf(frame).counts(place, count))
      expect(on("door")(frame)).toBe(true)
      expect(typed(made)).toBe("the handle is")
      await keep(made)
      await until(() => lastWrite(made, /notes/) !== undefined, 5_000)
      expect(lastWrite(made, /notes/)![1]).toMatchObject({ item: number, text: "the handle is too low" })
      expect(await made.setup.frame((frame) => frame.includes("the handle is too low"))).toMatch(/zoom 1\.\d×/)
      // An answer is the door's, and his own move goes on from it.
      made.setup.app.mockInput.pressKey("p")
      await until(() => lastWrite(made, /items/)?.[0] === `${TASK}/items/${number}`, 5_000)
      await made.setup.frame((frame) => !on("door")(frame))
    })

  test("a note half typed on the picture stays open too, with its words", async () => {
    const made = await screen()
    await using _ = made.setup
    // The server has the box from when it was made.
    const kept = () => {
      const { path, body } = made.fake.calls.findLast((call) => call.path.includes("/notes/"))!
      return [{ ...(body as Omit<Round["notes"][number], "id">), item: 3, id: path.split("/").at(-1)! }]
    }
    const then = {
      ...CASES[0]![1].rounds[0]!,
      get notes() {
        return kept()
      },
    }
    await meanwhile(made, review([then]), async () => {
      made.setup.app.mockInput.pressKey("n")
      made.setup.app.mockInput.pressKey("5")
      made.setup.app.mockInput.pressEnter()
      await typing(made)
      await made.setup.app.mockInput.typeText("the handle is")
      const note = made.setup.app.renderer.currentFocusedEditor
      expect(note).not.toBeNull()
    })
    const frame = await made.setup.frame((frame) => barOf(frame).counts(3, 4))
    expect(on("door")(frame)).toBe(true)
    expect(typed(made)).toBe("the handle is")
    await keep(made)
    await until(() => (lastWrite(made, /notes/)![1] as { text: string }).text !== "", 5_000)
    expect(lastWrite(made, /notes/)![1]).toMatchObject({ item: 3, text: "the handle is too low" })
  })

  test("it leaves: it stays on show and says so, and goes with his own move", async () => {
    const made = await screen()
    await using _ = made.setup
    await meanwhile(made, review([round(1, [item("roof", 1), item("lamp", 2)])]))
    const { setup } = made
    const frame = await setup.frame((frame) => frame.includes("is no longer in the review"))
    expect(on("door")(frame)).toBe(true)
    expect(typed(made)).toBe("the handle is")
    const before = writes(made).length
    await keep(made)
    // Its words can't be kept there, which it says; they stay in sight.
    const said = await setup.frame((frame) => frame.includes("Not saved"))
    expect(said).toContain("the handle is too low")
    expect(on("door")(said)).toBe(true)
    // An answer has nowhere to go either: it goes on, to the next one.
    setup.app.mockInput.pressKey("p")
    const next = await setup.frame((frame) => on("lamp")(frame) && barOf(frame).counts(2, 2))
    expect(next).not.toContain("no longer")
    expect(writes(made)).toHaveLength(before)
    setup.app.mockInput.pressArrow("left")
    await setup.frame(on("roof"))
  })

  test.each(["Enter", "p"])(
    "it gets a new version: the old one stays and says so, and %s shows the new",
    async (key) => {
      const made = await screen()
      await using _ = made.setup
      const door = item("door", 1, { name: "door-2.png", file: picture("b") })
      await meanwhile(made, review([replaced(1, START), round(2, [door, item("lamp", 2)])]))
      const { setup } = made
      const frame = await setup.frame((frame) => frame.includes("has a new version"))
      expect(on("door")(frame)).toBe(true)
      expect(barOf(frame).counts(1, 2)).toBe(true)
      expect(typed(made)).toBe("the handle is")
      await keep(made)
      // His words are on the item, which is the new version by now.
      await until(() => lastWrite(made, /notes/) !== undefined, 5_000)
      expect(lastWrite(made, /notes/)![1]).toMatchObject({ item: 1, text: "the handle is too low" })
      // Nor an answer for a picture he hasn't seen: that one shows first, as with Enter.
      if (key === "p") setup.app.mockInput.pressKey("p")
      if (key === "Enter") setup.app.mockInput.pressEnter()
      const now = await setup.frame(on("door-2"))
      expect(writes(made).filter(([to]) => to.includes("/items/"))).toHaveLength(1)
      expect(now).toContain("the handle is too low")
      expect(now).not.toContain("has a new version")
      expect(now.includes("Not answered")).toBe(key === "p")
      setup.app.mockInput.pressKey("p")
      await until(() => writes(made).filter(([to]) => to.includes("/items/")).length === 2, 5_000)
      await setup.frame(on("lamp"))
    },
  )

  test("a step's round goes on: the item stays, and what came in stands beside it", async () => {
    const parts = (number: number, items: number[]) => [{ task: STEP, title: "Street", round: number, items }]
    const step = (rounds: Round[]) =>
      review(rounds, { task: { id: STEP, title: "Street", state: "review", parent: { id: TASK, title: "Draw" } } })
    const made = await screen(review([], { waiting: parts(1, [1, 2, 3]) }), { [STEP]: step([round(1, START)]) })
    await using _ = made.setup
    const later = [NEW, item("roof", 2), item("door", 3), item("lamp", 4), item("seen", 5, { verdict: "pass" })]
    await meanwhile(made, review([], { waiting: parts(2, [1, 2, 3, 4]) }), async () => {
      await comment(made)
      made.fake.review.reviews[STEP] = step([replaced(1, START, STEP), round(2, later)])
    })
    const frame = await made.setup.frame((frame) => barOf(frame).counts(3, 4))
    expect(on("door")(frame)).toBe(true)
    expect(typed(made)).toBe("the handle is")
    await keep(made)
    await until(() => lastWrite(made, /notes/) !== undefined, 5_000)
    expect(lastWrite(made, /notes/)![0]).toStartWith(`${STEP}/`)
    expect(lastWrite(made, /notes/)![1]).toMatchObject({ item: 3 })
  })

  test("Ctrl+Z takes back the answer of the item it was given to, whatever its number is now", async () => {
    const made = await screen()
    await using _ = made.setup
    await meanwhile(made, CASES[0]![1], async () => {})
    await made.setup.frame((frame) => barOf(frame).counts(3, 4))
    made.setup.app.mockInput.pressKey("z", { ctrl: true })
    await until(() => writes(made).length === 2, 5_000)
    expect(writes(made)[1]).toEqual([`${TASK}/items/2`, { verdict: null }])
  })

  test("one comes in while he only looks: the row and the count have it once the list does, and he stays", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, fake } = made
    const listed = (items: number, newest: number) =>
      (fake.review.waiting[CHAT] = [
        { task: { id: TASK, title: "Draw the counter" }, round: 1, since: NOW, newest, items, waiting: items },
      ])
    listed(3, NOW)
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame(on("roof"))
    setup.clock.advance(WAITING_MS)
    await setup.frame((frame) => frame.includes("Review 1 of 1"))
    // Opened with the list read already, as from the sidebar.
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => !on("roof")(frame))
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => on("roof")(frame) && frame.includes("Review 1 of 1"))
    await setup.settle()
    fake.review.reviews[TASK] = CASES[0]![1]
    listed(4, NOW + 1)
    setup.clock.advance(WAITING_MS)
    const frame = await setup.frame((frame) => barOf(frame).counts(2, 4))
    expect(on("roof")(frame)).toBe(true)
  })

  test("why it is still on show comes before what was said of the answer before it", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, fake } = made
    const door = item("door", 2, { name: "door-2.png", file: picture("b") })
    const lists = (newest: number) =>
      (fake.review.waiting[CHAT] = [
        { task: { id: TASK, title: "Draw the counter" }, round: 1, since: NOW, newest, items: 3, waiting: 3 },
      ])
    lists(NOW)
    await meanwhile(made, review([round(1, [START[0]!, door, START[2]!])]), async () => {})
    setup.clock.advance(WAITING_MS)
    await setup.frame((frame) => frame.includes("has a new version") && frame.includes("Review 1 of 1"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Not answered"))
    fake.review.reviews[TASK] = review([round(1, [START[0]!, START[2]!])])
    lists(NOW + 1)
    setup.clock.advance(WAITING_MS)
    const frame = await setup.frame((frame) => frame.includes("is no longer in the review"))
    expect(on("door-2")(frame)).toBe(true)
  })

  test("as it opens: what was read ahead gives way to the newest, unless he has begun", async () => {
    for (const begun of [false, true]) {
      const made = await screen()
      await using _ = made.setup
      const { setup, fake } = made
      fake.review.waiting[CHAT] = [
        { task: { id: TASK, title: "Draw the counter" }, round: 1, since: NOW, items: 3, waiting: 3 },
      ]
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame(on("roof"))
      setup.app.mockInput.pressEscape()
      await setup.frame((frame) => !on("roof")(frame))
      let answer = () => {}
      fake.review.readAnswered = new Promise<void>((resolve) => (answer = resolve))
      fake.review.reviews[TASK] = review([replaced(1, START), round(2, [NEW, item("roof", 2), item("door", 3)])])
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame(on("roof"))
      if (begun) {
        setup.app.mockInput.pressArrow("right")
        await setup.frame(on("door"))
      }
      answer()
      await setup.frame((frame) => barOf(frame).counts(begun ? 3 : 1, 3) && on(begun ? "door" : "wall")(frame))
    }
  })
})
