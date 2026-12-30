/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview } from "@opencode/client"
import { hisFirst, othersIn, othersWords, partsIn } from "../../src/review/needs"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal } from "../fixture/image"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { barOf } from "./bar"

// Planner's words (agent), 30 Dec 2026 (workspace task epvxhxwka66v): "part 1 holds only what needs him. An entry opens on
// the first picture that needs him, ← → go only over those, and the count is of those. The rest of the entry stays one
// click away." On production 1,252 of the 2,816 items in that part needed nothing from him.

type Item = PacerReview["rounds"][number]["items"][number]
type Waiting = NonNullable<PacerReview["waiting"]>

const TASK = "m08pfywx4es4"
const NEXT = "ekc3k89yxff9"
const STEPS = ["s1rst0000001", "sec0nd000002", "th1rd0000003"]
const item = (n: number, needs?: string | null, extra: Partial<Item> = {}): Item => ({
  n,
  item: `it-${n}`,
  kind: "picture",
  name: `view-${n}.png`,
  file: { sha256: "a".repeat(64), mime: "image/png", width: 1200, height: 800 },
  judged: { answer: "pass", by: "Item reviewer" },
  ...(needs === undefined ? {} : { needs }),
  ...extra,
})
const review = (id: string, title: string, items: Item[], extra: Partial<PacerReview> = {}): PacerReview => ({
  task: { id, title, state: "review" },
  project: { id: "proj_1", name: "QuettaForge" },
  inTwo: true,
  rounds: [{ round: 1, opened: NOW - 3_600_000, by: "floris's lead", items, notes: [] }],
  ...extra,
})
const partOf = (task: string, items: Item[]): Waiting[number] => ({
  task,
  title: task,
  round: 1,
  items: items.map((one) => one.n),
  needs: items.flatMap((one) => (one.needs ? [{ n: one.n, item: one.item!, why: one.needs }] : [])),
  passed: items.flatMap((one) => (one.judged?.answer === "pass" ? [one.n] : [])),
})
const PNG = await new Bun.Image(diffImageFixture).resize(1200, 800, { filter: "nearest" }).png().bytes()

/** Six pictures, of which the second, the fourth and the last need him. */
const SIX = [item(1, null), item(2, "denied_before"), item(3, null), item(4, "handed"), item(5, null), item(6, "look")]

async function opened(reviews: PacerReview[], size: { width?: number; height?: number } = {}, item?: number) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true }
  fake.review.inTwo = reviews[0]!.inTwo === true
  const put = (...reviews: PacerReview[]) => reviews.forEach((one) => (fake.review.reviews[one.task.id] = one))
  put(...reviews)
  put(review(NEXT, "The next one", [item_("next")]))
  fake.review.files["a".repeat(64)] = PNG as Uint8Array<ArrayBuffer>
  const entry = { round: 1, items: 1, waiting: 1, part: "waiting" as const, needs: [{ why: "handed", items: 1 }] }
  fake.review.waiting[CHAT] = [
    { ...entry, task: { id: NEXT, title: "The next one" }, since: NOW - 3_600_000 },
    { ...entry, task: { id: TASK, title: "Paint the walls" }, since: NOW - 60_000 },
  ]
  const setup = await renderPacer({
    fake,
    imageTerminal: imageTerminal({ placeholders: true, cell: { width: 10, height: 21 } }).terminal,
    width: size.width ?? 127,
    height: size.height ?? 48,
    content: () => <ReviewKeys />,
  })
  await until(() => fake.calls.some((call) => call.path.endsWith("/review/waiting")), 5_000, "the list read")
  openReview(setup.dialog, { sessionID: CHAT, task: TASK, ...(item === undefined ? {} : { item }) })
  const press = setup.app.mockInput
  return {
    setup,
    fake,
    put,
    press,
    on: (n: number) => setup.frame((frame) => frame.includes(`Result · view-${n}.png `)),
  }
}
const item_ = (name: string) => item(1, "handed", { name: `${name}.png`, item: name })
/** The numbers in the row, the line between his and the others left out. */
const numbers = (frame: string) => barOf(frame.replaceAll("│", " ")).places.map((place) => place.n)
const writes = (fake: ReturnType<typeof pacerFake>) =>
  fake.calls
    .filter((call) => call.method !== "GET" && call.path.includes("/review/task/"))
    .map((call): [string, unknown] => [call.path.split("/review/task/")[1] ?? "", call.body])
const reads = (fake: ReturnType<typeof pacerFake>) =>
  fake.calls.filter((call) => call.method === "GET" && /review\/task\/\w+$/.test(call.path)).length

describe("the parts of a review that holds both kinds", () => {
  const read = (parts: Item[][], extra: Partial<PacerReview> = {}) =>
    review(TASK, "Paint the walls", [], { waiting: parts.map((items, at) => partOf(STEPS[at]!, items)), ...extra })
  const his = (read: PacerReview, was?: ReadonlySet<string>) =>
    partsIn(read, was).parts?.map((part) => [part.task, part.items, part.his])

  test("the steps with what needs him come first, the newest on top, then those its reviewer passed", () => {
    const steps = read([[item(1, null), item(2, "handed")], [item(3, null)], [item(4, "look")]])
    expect(his(steps)).toEqual([
      [STEPS[2], [4], [4]],
      [STEPS[0], [1, 2], [2]],
      [STEPS[1], [3], []],
    ])
    const { parts } = partsIn(steps)
    expect(othersIn(parts)).toEqual([
      { at: 1, n: 1 },
      { at: 2, n: 3 },
    ])
    expect(othersWords(parts!)).toEqual(["passed by", "the reviewer"])
  })

  test("where all or none of it needs him the newest step comes first too; in one list it is as it was", () => {
    const items = (needs?: string | null) => [[item(1, needs)], [item(2, needs)]]
    const plain = [
      [STEPS[0], [1], undefined],
      [STEPS[1], [2], undefined],
    ]
    for (const whole of [read(items("handed")), read(items(null)), read(items())])
      expect(his(whole)).toEqual(plain.toReversed() as never)
    expect(his(read([[item(1, "handed")], [item(2, null)]], { inTwo: undefined }))).toEqual(plain as never)
    expect(partsIn(review(TASK, "One", [item(1, "handed")])).parts).toBeUndefined()
  })

  test("an item that stands in two steps is two to judge: with both needing him, all of it does", () => {
    const twice = item(2, "handed", { item: "it-1" })
    expect(his(read([[item(1, "handed")], [twice]]))).toEqual([
      [STEPS[1], [2], undefined],
      [STEPS[0], [1], undefined],
    ])
  })

  test("one of the others that he answered stays among them until he opens the review anew", () => {
    const before = read([[item(1, null), item(2, "handed"), item(3, null)]])
    const { keys } = partsIn(before)
    const after = read([[item(1, "unsent"), item(2, "unsent"), item(3, null)]])
    expect(his(after, keys)).toEqual([[STEPS[0], [1, 2, 3], [2]]])
    expect(his(after)).toEqual([[STEPS[0], [1, 2, 3], [1, 2]]])
  })

  test("a review of one round is a part of its own; the others are named by what holds for all of them", () => {
    const { parts } = partsIn(
      review(TASK, "One", [item(1, null), item(2, "handed"), item(3, null, { judged: undefined })]),
    )
    expect(parts).toMatchObject([{ task: TASK, round: 1, items: [1, 2, 3], his: [2] }])
    expect(othersWords(parts!)).toEqual(["need nothing", "from you"])
    expect(hisFirst([item(1), item(2), item(3)], parts![0]).map((one) => one.n)).toEqual([2, 1, 3])
  })
})

describe("a review that holds both kinds", () => {
  test("opens on the first that needs him; the arrows and the count go over those alone", async () => {
    const { setup, press, on } = await opened([review(TASK, "Paint the walls", SIX)])
    await using _ = setup
    const first = await on(2)
    expect(barOf(first).counts(1, 3)).toBe(true)
    expect(numbers(first)).toEqual([2, 4, 6])
    expect(first).toContain("3  O")
    expect(first).toContain("passed by")
    expect(first).toContain("the reviewer")
    press.pressArrow("right")
    await on(4)
    press.pressArrow("right")
    expect(barOf(await on(6)).counts(3, 3)).toBe(true)
    press.pressArrow("right")
    await setup.settle()
    expect(setup.app.captureCharFrame()).toContain("view-6.png")
    press.pressArrow("left")
    await on(4)
  })

  test("an item says why it needs him beside its reviewer's answer; one that doesn't, or in one list, says only that", async () => {
    const { setup, press, on } = await opened([review(TASK, "Paint the walls", SIX)])
    await using _ = setup
    expect(await on(2)).toContain("view-2.png  You denied an earlier version · Passed")
    press.pressArrow("right")
    expect(await on(4)).toContain("view-4.png  Handed to you · Passed")
    press.pressArrow("right")
    expect(await on(6)).toContain("view-6.png  For your look · Passed")
    press.pressKey("p")
    await on(2)
    press.pressArrow("right")
    press.pressArrow("right")
    await setup.frame((frame) => frame.includes("view-6.png  Not sent yet · Passed"))
    press.pressKey("o")
    expect(await on(1)).toContain("view-1.png  Passed")
  })

  test("one that no reviewer answered says why beside who sent it, and a reason openforge doesn't know is left out", async () => {
    const { setup, press, on } = await opened([
      review(TASK, "Paint the walls", [
        item(1, "not_passed", { judged: undefined }),
        item(2, "his_own", { judged: undefined }),
        item(3, null),
      ]),
    ])
    await using _ = setup
    expect(await on(1)).toContain("view-1.png  No reviewer has passed it · sent by")
    press.pressArrow("right")
    expect(await on(2)).toContain("view-2.png  sent by")
  })

  test("a review that was open before he sees two parts follows, on the item he is on", async () => {
    const inOne = { inTwo: undefined }
    const { setup, fake, put, press, on } = await opened([review(TASK, "Paint the walls", SIX, inOne)])
    await using _ = setup
    await on(1)
    for (const n of [2, 3, 4]) {
      press.pressArrow("right")
      await on(n)
    }
    fake.review.inTwo = true
    put(review(TASK, "Paint the walls", SIX))
    setup.events.emit({ id: "evt_two", type: "pacer.reviews.updated", data: {} } as never)
    const frame = await setup.frame((frame) => frame.includes("3  O"))
    expect(frame).toContain("Result · view-4.png ")
    expect(numbers(frame)).toEqual([2, 4, 6])
    fake.review.inTwo = false
    put(review(TASK, "Paint the walls", SIX, inOne))
    setup.events.emit({ id: "evt_one", type: "pacer.reviews.updated", data: {} } as never)
    const back = await setup.frame((frame) => !frame.includes("3  O") && frame.includes("view-4.png"))
    expect(numbers(back)).toEqual([1, 2, 3, 4, 5, 6])
  })

  test("one he had answered before he sees two parts is among what needs him, not among the others", async () => {
    const some = [item(1, "unsent", { verdict: "pass" }), item(2, "handed"), item(3, null)]
    const { setup, fake, put, on } = await opened([review(TASK, "Paint the walls", some, { inTwo: undefined })])
    await using _ = setup
    await on(2)
    fake.review.inTwo = true
    put(review(TASK, "Paint the walls", some))
    setup.events.emit({ id: "evt_two", type: "pacer.reviews.updated", data: {} } as never)
    const frame = await setup.frame((frame) => frame.includes("1  O"))
    expect(numbers(frame)).toEqual([1, 2])
    expect(frame).toContain("Result · view-2.png ")
  })

  test("O goes on over the others, set apart in the same row; an arrow goes back to where he left his", async () => {
    const { setup, press, on } = await opened([review(TASK, "Paint the walls", SIX)])
    await using _ = setup
    await on(2)
    press.pressArrow("right")
    await on(4)
    press.pressKey("o")
    const other = await on(1)
    expect(other).toContain("1 / 3  O")
    expect(other).toContain("– / 3")
    press.pressKey("o")
    await on(3)
    expect(numbers(setup.app.captureCharFrame())).toEqual([4, 6, 1, 3, 5])
    press.pressKey("o", { shift: true })
    await on(1)
    press.pressArrow("left")
    expect(numbers(await on(4))).toEqual([2, 4, 6])
    press.pressKey("o")
    await on(1)
    press.pressArrow("right")
    await on(6)
    // The words under their number are clicked as the key is pressed.
    const rows = setup.app.captureCharFrame().split("\n")
    const row = rows.findIndex((line) => line.includes("passed by"))
    await setup.app.mockMouse.click(columnOf(rows[row]!, "passed by"), row)
    await on(1)
  })

  test("his end asks for what needs him alone, and goes on to the next review", async () => {
    const { setup, fake, put, press, on } = await opened([review(TASK, "Paint the walls", SIX)])
    await using _ = setup
    await on(2)
    for (const n of [4, 6]) {
      press.pressKey("p")
      await on(n)
    }
    press.pressKey("p")
    await setup.frame((frame) => frame.includes("whole review: Enter passes it"))
    put(review(TASK, "Paint the walls", [item(1, null), item(3, null), item(5, null)]))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("next.png") && frame.includes("Ctrl+Z takes it back"))
    expect(writes(fake)).toEqual([
      [`${TASK}/items/2`, { verdict: "pass" }],
      [`${TASK}/items/4`, { verdict: "pass" }],
      [`${TASK}/items/6`, { verdict: "pass" }],
      [`${TASK}/verdict`, { verdict: "pass", comment: "", needed: true }],
    ])
  })

  test("with all of his answered, words kept on one of them ask for the end", async () => {
    const answered = SIX.map((one) => (one.needs ? { ...one, needs: "unsent", verdict: "pass" as const } : one))
    const { setup, press, on } = await opened([review(TASK, "Paint the walls", answered)])
    await using _ = setup
    await on(2)
    press.pressKey("c")
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
    await press.typeText("Good")
    press.pressEnter()
    await setup.frame((frame) => frame.includes("whole review: Enter passes it"))
  })

  test("one of the others is denied as any: it stays among them, and he goes on with his", async () => {
    const { setup, fake, put, press, on } = await opened([review(TASK, "Paint the walls", SIX)])
    await using _ = setup
    await on(2)
    press.pressKey("o")
    await on(1)
    put(review(TASK, "Paint the walls", [item(1, "unsent", { verdict: "deny" }), ...SIX.slice(1)]))
    fake.review.withdrawn = 2
    const before = reads(fake)
    press.pressKey("d")
    await on(2)
    await until(() => reads(fake) > before, 5_000, "the review read again")
    await setup.settle()
    const frame = await setup.frame((frame) => frame.includes("view-2.png") && barOf(frame).counts(1, 3))
    expect(numbers(frame)).toEqual([2, 4, 6])
    fake.review.withdrawn = undefined
    for (const n of [4, 6]) {
      press.pressKey("p")
      await on(n)
    }
    press.pressKey("p")
    await setup.frame((frame) => frame.includes("Enter denies it (1 of 4 denied)"))
    expect(writes(fake)[0]).toEqual([`${TASK}/items/1`, { verdict: "deny" }])
  })

  test("the item on show stays when it no longer needs him, and stands among the others then", async () => {
    const { setup, fake, put, press, on } = await opened([review(TASK, "Paint the walls", SIX)])
    await using _ = setup
    await on(2)
    fake.review.withdrawn = 2
    put(
      review(TASK, "Paint the walls", [
        item(1, "handed"),
        item(2, "unsent", { verdict: "pass" }),
        item(3, null),
        item(4, null),
        item(5, null),
        item(6, "look"),
      ]),
    )
    const before = reads(fake)
    press.pressKey("p")
    await on(4)
    await until(() => reads(fake) > before, 5_000, "the review read again")
    await setup.frame((frame) => frame.includes("view-4.png") && frame.includes("2 / 3  O"))
    press.pressArrow("left")
    await setup.frame((frame) => frame.includes("view-1.png") || frame.includes("view-2.png"))
  })

  test("a link to one of the others opens on it", async () => {
    const { setup, press, on } = await opened([review(TASK, "Paint the walls", SIX)], {}, 5)
    await using _ = setup
    expect(await on(5)).toContain("3 / 3  O")
    press.pressArrow("left")
    await on(2)
  })

  test("in the smallest window the count, the others and the comment all have room", async () => {
    const { setup, press, on } = await opened([review(TASK, "Paint the walls", SIX)], { width: 80, height: 24 })
    await using _ = setup
    const frame = await on(2)
    expect(barOf(frame).counts(1, 3)).toBe(true)
    expect(numbers(frame)).toEqual([2, 4])
    for (const words of ["3  O", "the reviewer", "Comment on picture 2"]) expect(frame).toContain(words)
    press.pressKey("o")
    await on(1)
  })

  for (const [what, items, inTwo] of [
    ["one list", SIX, undefined],
    ["all of it needing him", SIX.map((one) => ({ ...one, needs: "handed" })), true],
    ["none of it needing him", SIX.map((one) => ({ ...one, needs: null })), true],
  ] as const)
    test(`with ${what} it is as it was`, async () => {
      const { setup, fake, press, on } = await opened([review(TASK, "Paint the walls", [...items], { inTwo })])
      await using _ = setup
      const frame = await on(1)
      expect(barOf(frame).counts(1, 6)).toBe(true)
      expect(frame).not.toContain("passed by")
      press.pressKey("o")
      press.pressArrow("right")
      await on(2)
      press.pressArrow("left")
      await on(1)
      for (const n of [2, 3, 4, 5, 6]) {
        press.pressKey("p")
        await on(n)
      }
      press.pressKey("p")
      await setup.frame((frame) => frame.includes("whole review: Enter passes it"))
      press.pressEnter()
      await until(() => writes(fake).length === 7, 5_000, "the end")
      expect(writes(fake).at(-1)).toEqual([`${TASK}/verdict`, { verdict: "pass", comment: "" }])
    })
})

describe("a task whose steps hold both kinds", () => {
  const steps = [
    [item(1, null), item(2, "handed"), item(3, null)],
    [item(4, null), item(5, null)],
    [item(6, null), item(7, "denied_before")],
  ]
  const entry = (steps: Item[][]) =>
    review(TASK, "Paint the walls", [], { waiting: steps.map((items, at) => partOf(STEPS[at]!, items)) })
  const step = (at: number, items = steps[at]!) => {
    const parent = { id: TASK, title: "Paint the walls" }
    return review(STEPS[at]!, `Wall ${at + 1}`, items, {
      task: { id: STEPS[at]!, title: `Wall ${at + 1}`, state: "review", parent },
    })
  }
  const all = () => opened([entry(steps), step(0), step(1), step(2)])

  test("opens on the newest step that has one; ↑ ↓ go over those that have one", async () => {
    const { setup, press, on } = await all()
    await using _ = setup
    const first = await on(7)
    expect(first).toContain("Review 1 of 2 · part 1 of 2")
    expect(first).toContain("5  O")
    expect(barOf(first).counts(1, 1)).toBe(true)
    press.pressArrow("down")
    expect(await on(2)).toContain("Review 1 of 2 · part 2 of 2")
    press.pressArrow("down")
    await setup.frame((frame) => frame.includes("next.png"))
  })

  test("O goes on into the steps its reviewer passed, and back to the item he left", async () => {
    const { setup, press, on } = await all()
    await using _ = setup
    await on(7)
    for (const [place, n] of [6, 1, 3, 4, 5].entries()) {
      press.pressKey("o")
      expect(await on(n)).toContain(`${place + 1} / 5  O`)
    }
    expect(setup.app.captureCharFrame()).toContain("Wall 2")
    press.pressArrow("left")
    expect(await on(7)).toContain("part 1 of 2")
  })

  test("with his ended, what its reviewer passed holds him up no more", async () => {
    const { setup, fake, put, press, on } = await all()
    await using _ = setup
    await on(7)
    press.pressKey("p")
    await setup.frame((frame) => frame.includes("whole review: Enter passes it"))
    put(entry([steps[0]!, steps[1]!, [item(6, null)]]))
    press.pressEnter()
    await on(2)
    press.pressKey("p")
    await setup.frame((frame) => frame.includes("whole review: Enter passes it"))
    put(entry([[item(1, null), item(3, null)], steps[1]!, [item(6, null)]]))
    press.pressEnter()
    await setup.frame((frame) => frame.includes("next.png"))
    expect(writes(fake).filter(([path]) => path.endsWith("/verdict"))).toEqual([
      [`${STEPS[2]}/verdict`, { verdict: "pass", comment: "", needed: true }],
      [`${STEPS[0]}/verdict`, { verdict: "pass", comment: "", needed: true }],
    ])
  })

  test("one denied in a step its reviewer passed ends that step, and he goes on with his", async () => {
    const { setup, fake, put, press, on } = await all()
    await using _ = setup
    await on(7)
    press.pressKey("o", { shift: true })
    await on(5)
    press.pressKey("d")
    await setup.frame((frame) => frame.includes("Enter denies it (1 of 1 denied)"))
    await press.typeText("Too dark")
    put(entry([steps[0]!, [item(4, null)], steps[2]!]))
    press.pressEnter()
    await on(7)
    expect(writes(fake)).toEqual([
      [`${STEPS[1]}/items/5`, { verdict: "deny" }],
      [`${STEPS[1]}/verdict`, { verdict: "deny", comment: "Too dark", needed: true }],
    ])
  })
})

/** The cell column of `text` in a frame's row: a placeholder cell is one column of several characters. */
const columnOf = (row: string, text: string) =>
  [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(row.slice(0, row.indexOf(text)))].length
