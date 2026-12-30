/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview } from "@opencode/client"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { REDRAW_MS } from "../../src/review/marks"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal } from "../fixture/image"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { barOf } from "./bar"

// The owner, 30 Dec 2026 (workspace task b5ha2327st1p): "when I am reviewing and being zoomed in, I can't pass or deny or
// dismiss anything or move to a new item", and "it would also be nice if zooming in with the mouse and creating
// annotations at the same time experience would be a lot better". The rules are the website's (CLIProxyPacer's
// docs/pacer/UI.md, "The keys work on a zoomed picture" and "A mark on a zoomed picture").

const TASK = "m08pfywx4es4"
const LATER = "r5tn2k8c0w1p"
const PNG = await new Bun.Image(diffImageFixture).resize(1200, 800, { filter: "nearest" }).png().bytes()
const review = (id: string, title: string, beside: boolean): PacerReview => ({
  task: { id, title, state: "review" },
  project: { id: "proj_1", name: "QuettaForge" },
  rounds: [
    {
      round: 1,
      opened: NOW - 3_600_000,
      by: "floris's lead",
      items: ["one", "two", "three"].map((name, at) => ({
        n: at + 1,
        item: `it-${id}-${name}`,
        kind: "picture",
        name: `${name}.png`,
        file: { sha256: "a".repeat(64), mime: "image/png", width: 1200, height: 800 },
        ...(beside ? { compare: { sha256: "b".repeat(64), mime: "image/png", width: 1200, height: 800 } } : {}),
      })),
      notes: [],
    },
  ],
})

/** The first item's review, zoomed in by so many notches of a key: 3 are 2.3×, 5 are 4×, 10 are 16×. */
async function screen(notches: number, beside = false) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true }
  fake.review.reviews[TASK] = review(TASK, "Draw the counter", beside)
  fake.review.reviews[LATER] = review(LATER, "Draw the sign", beside)
  fake.review.waiting[CHAT] = [TASK, LATER].map((id, at) => ({
    task: { id, title: id },
    ...{ round: 1, since: NOW - at, items: 3, waiting: 3 },
  }))
  for (const letter of ["a", "b"]) fake.review.files[letter.repeat(64)] = PNG as Uint8Array<ArrayBuffer>
  const images = imageTerminal({ placeholders: true, cell: { width: 10, height: 21 } })
  const setup = await renderPacer({
    fake,
    imageTerminal: images.terminal,
    width: 127,
    height: 48,
    content: () => <ReviewKeys />,
  })
  openReview(setup.dialog, { sessionID: CHAT, task: TASK, list: [TASK, LATER] })
  await setup.frame(on("one"))
  for (let at = 0; at < notches; at++) setup.app.mockInput.pressKey("+")
  if (notches > 0) await setup.frame((frame) => frame.includes(`zoom ${ZOOM[notches as 3 | 5 | 10]}×`))
  await setup.settle()
  return { setup, fake }
}
type Made = Awaited<ReturnType<typeof screen>>
const ZOOM = { 3: "2.3", 5: "4", 10: "16" } as const
const on = (name: string) => (frame: string) => frame.includes(`Result · ${name}.png `)
const drawn = (frame: string) => frame.includes("Backspace  a point back")
const DROPPED = "Outline dropped. Ctrl+Z brings it back."

// The pane's first cell on the screen, and a cell of it: 123 columns by 38 rows alone, the first 61 columns beside one.
const click = ({ setup }: Made, column: number, row: number) => setup.app.mockMouse.click(2 + column, 3 + row)
const outline = async (made: Made, points: number) => {
  for (const [column, row] of [
    [20, 12],
    [40, 14],
    [30, 24],
  ].slice(0, points) as [number, number][])
    await click(made, column, row)
  await made.setup.frame(drawn)
}
const writes = ({ fake }: Made, path: string) =>
  fake.calls
    .filter((call) => call.method !== "GET" && call.path.includes(`/review/task/${TASK}/${path}/`))
    .map((call) => ({
      method: call.method,
      n: call.path.split("/").at(-1)!,
      body: call.body as Record<string, unknown>,
    }))
const answers = (made: Made) => writes(made, "items").map((one) => [Number(one.n), one.body["verdict"]])

describe("the keys on a zoomed picture, an outline begun too", () => {
  for (const notches of [3, 5, 10])
    for (const beside of [false, true])
      test(`at ${ZOOM[notches as 3 | 5 | 10]}×, ${beside ? "beside its comparison" : "alone"}: P, D and X answer and go on; Ctrl+Z brings the outline back as it was`, async () => {
        const made = await screen(notches, beside)
        await using _ = made.setup
        const { mockInput } = made.setup.app
        for (const [key, verdict, points] of [
          ["p", "pass", 1],
          ["d", "deny", 2],
          ["x", "dismiss", 3],
        ] as const) {
          await outline(made, points)
          mockInput.pressKey(key)
          const next = await made.setup.frame((frame) => on("two")(frame) && !drawn(frame))
          expect(next.includes(DROPPED)).toBe(true)
          await until(() => answers(made).at(-1)?.[1] === verdict, 5_000)
          mockInput.pressKey("z", { ctrl: true })
          // With the answer, in one press, as large as it was on show.
          await made.setup.frame((frame) => on("one")(frame) && drawn(frame))
          await until(() => answers(made).at(-1)?.[1] === null, 5_000)
          for (let left = points; left > 1; left--) mockInput.pressKey("z", { ctrl: true })
          await made.setup.settle()
          expect(drawn(made.setup.app.captureCharFrame())).toBe(true)
          mockInput.pressKey("z", { ctrl: true })
          await made.setup.frame((frame) => !drawn(frame) && frame.includes(`zoom ${ZOOM[notches as 3 | 5 | 10]}×`))
        }
        expect(writes(made, "notes")).toEqual([])
      })

  test("moving on by a small picture lets it go too, and Ctrl+Z brings it back", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await outline(made, 1)
    const place = barOf(made.setup.app.captureCharFrame()).places.find((one) => one.n === 3)!
    await made.setup.app.mockMouse.click(place.left + 3, place.top + 1)
    await made.setup.frame((frame) => on("three")(frame) && frame.includes(DROPPED))
    made.setup.app.mockInput.pressKey("z", { ctrl: true })
    await made.setup.frame((frame) => on("one")(frame) && drawn(frame))
  })

  test("what only looks leaves it: the zoom, the arrows, T, A and F", async () => {
    const made = await screen(3, true)
    await using _ = made.setup
    const { mockInput } = made.setup.app
    await outline(made, 2)
    for (const key of ["+", "-", "t", "t", "a", "f"]) mockInput.pressKey(key)
    for (const way of ["left", "right", "up", "down"] as const) mockInput.pressArrow(way)
    await made.setup.settle()
    expect(drawn(made.setup.app.captureCharFrame())).toBe(true)
    // Full screen shows the comparison alone next, where it isn't: it goes then, and comes back on Ctrl+Z.
    mockInput.pressKey("f")
    await made.setup.frame((frame) => !drawn(frame) && frame.includes(DROPPED))
    mockInput.pressKey("z", { ctrl: true })
    await made.setup.frame((frame) => on("one")(frame) && drawn(frame))
  })
})

describe("a mark on a zoomed picture", () => {
  const press = ({ setup }: Made, column: number, row: number) => setup.app.mockMouse.pressDown(2 + column, 3 + row)
  const move = ({ setup }: Made, column: number, row: number) => setup.app.mockMouse.moveTo(2 + column, 3 + row)
  const release = ({ setup }: Made, column: number, row: number) => setup.app.mockMouse.release(2 + column, 3 + row)
  /** The pointer rests where it is for so many redraws. */
  const rest = async ({ setup }: Made, redraws: number) => {
    for (let at = 0; at < redraws; at++) {
      setup.clock.advance(REDRAW_MS)
      await setup.settle()
    }
  }
  type Kept = { x: number; y: number; w: number; h: number; points?: [number, number][] }
  const kept = async (made: Made, count = 1) => {
    await until(() => writes(made, "notes").length === count, 5_000)
    return writes(made, "notes").at(-1)!.body as unknown as Kept
  }
  // At 4× the pane shows 308 of the picture's 1200 pixels across, from 446 to 754.
  const SHOWN = { from: 446, to: 754 }

  for (const notches of [3, 5, 10])
    for (const beside of [false, true])
      test(`at ${ZOOM[notches as 3 | 5 | 10]}×, ${beside ? "beside its comparison" : "alone"}: after one click a drag draws a box; Ctrl+Z takes the box back, then brings the outline back`, async () => {
        const made = await screen(notches, beside)
        await using _ = made.setup
        const { mockInput } = made.setup.app
        await outline(made, 1)
        await press(made, 25, 14)
        await move(made, 30, 17)
        await move(made, 45, 22)
        await release(made, 45, 22)
        const box = await kept(made)
        expect(box.points).toBeUndefined()
        expect(Math.min(box.w, box.h)).toBeGreaterThan(0)
        mockInput.pressKey("z", { ctrl: true })
        await until(() => writes(made, "notes").at(-1)!.method === "DELETE", 5_000)
        await made.setup.frame((frame) => !drawn(frame))
        mockInput.pressKey("z", { ctrl: true })
        await made.setup.frame(drawn)
        mockInput.pressKey("z", { ctrl: true })
        await made.setup.frame((frame) => !drawn(frame) && frame.includes(`zoom ${ZOOM[notches as 3 | 5 | 10]}×`))
      })

  test("from two points on it is an outline: a press held and moved is its next point", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await outline(made, 2)
    await press(made, 32, 20)
    await move(made, 30, 24)
    await release(made, 30, 24)
    made.setup.app.mockInput.pressEnter()
    expect((await kept(made)).points).toHaveLength(3)
  })

  for (const notches of [3, 5, 10])
    test(`at ${ZOOM[notches as 3 | 5 | 10]}× the wheel zooms while a box is drawn: its first corner stays on its spot, the other at the pointer`, async () => {
      const boxes: Kept[] = []
      for (const turns of [0, 2]) {
        const made = await screen(notches)
        await using _ = made.setup
        await press(made, 40, 15)
        await move(made, 60, 25)
        for (let turn = 0; turn < turns; turn++)
          await made.setup.app.mockMouse.scroll(62, 28, notches === 10 ? "down" : "up")
        await made.setup.settle()
        await release(made, 60, 25)
        boxes.push(await kept(made))
      }
      const [plain, wheeled] = boxes as [Kept, Kept]
      expect([wheeled.x, wheeled.y]).toEqual([plain.x, plain.y])
      expect(Math.abs(wheeled.x + wheeled.w - plain.x - plain.w)).toBeLessThan(6)
      expect(Math.abs(wheeled.y + wheeled.h - plain.y - plain.h)).toBeLessThan(12)
    })

  test("the wheel between an outline's clicks leaves its points on their spots", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await click(made, 60, 20)
    await made.setup.app.mockMouse.scroll(20, 10, "up")
    await click(made, 80, 20)
    await click(made, 70, 30)
    made.setup.app.mockInput.pressEnter()
    const [first] = (await kept(made)).points!
    // Where the pane's middle was before the turn.
    expect(first![0]).toBeCloseTo(597, -1)
  })

  test("near the pane's edge the picture slides along, so a box can be larger than what shows, to the picture's end", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await press(made, 60, 20)
    await move(made, 122, 20)
    await rest(made, 5)
    // Past the edge with the button held it goes on, down as well.
    await move(made, 124, 41)
    await rest(made, 60)
    await release(made, 124, 41)
    const box = await kept(made)
    expect(box.w).toBeGreaterThan(SHOWN.to - SHOWN.from)
    expect([box.x + box.w, box.y + box.h]).toEqual([1200, 800])
  })

  test("a press near the edge slides nothing by itself", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await press(made, 120, 20)
    await move(made, 119, 22)
    await rest(made, 10)
    await release(made, 119, 22)
    const box = await kept(made)
    expect(box.x + box.w).toBeLessThanOrEqual(SHOWN.to + 1)
    expect(box.w).toBeLessThan(10)
  })

  test("between an outline's clicks it stands still, slides near the edge too, and stops once the pointer has left", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await click(made, 60, 20)
    for (const column of [40, 90, 60]) await move(made, column, 12)
    await rest(made, 5)
    await click(made, 60, 25)
    await move(made, 121, 25)
    await rest(made, 10)
    await click(made, 121, 25)
    await move(made, 60, 44)
    await rest(made, 40)
    await click(made, 60, 15)
    made.setup.app.mockInput.pressEnter()
    const points = (await kept(made)).points!
    expect(points[1]![0]).toBe(points[0]![0])
    expect(points[2]![0]).toBeGreaterThan(SHOWN.to + 20)
    // The pane shows no more of the picture's right by now than it did at the click there.
    expect(points[3]![0]).toBeCloseTo(points[2]![0] - 153, -1)
  })
})

// Waits for the owner's yes: until then it is a setting that is off.
describe("the setting Arrows go on when zoomed", () => {
  const goOn = ({ setup }: Made) =>
    setup.configure((draft) => {
      draft.review = { arrows_go_on: true }
    })
  /** What of the picture shows on the left, ten rows down: where a mark made there begins, which is taken back again. */
  const corner = async (made: Made) => {
    const count = writes(made, "notes").length
    for (const [column, row] of [
      [0, 10],
      [10, 10],
      [5, 20],
    ] as const)
      await click(made, column, row)
    made.setup.app.mockInput.pressEnter()
    await until(() => writes(made, "notes").length === count + 1, 5_000)
    const { x, y } = writes(made, "notes").at(-1)!.body as { x: number; y: number }
    made.setup.app.mockInput.pressKey("z", { ctrl: true })
    await until(() => writes(made, "notes").length === count + 2, 5_000)
    await made.setup.settle()
    return { x, y }
  }

  test("off, the arrows move a zoomed picture and Shift with one does nothing", async () => {
    const made = await screen(5)
    await using _ = made.setup
    const { mockInput } = made.setup.app
    const before = await corner(made)
    mockInput.pressArrow("left", { shift: true })
    await made.setup.settle()
    expect(await corner(made)).toEqual(before)
    mockInput.pressArrow("left")
    await made.setup.settle()
    expect((await corner(made)).x).toBeLessThan(before.x)
    expect(on("one")(made.setup.app.captureCharFrame())).toBe(true)
  })

  for (const notches of [3, 5, 10])
    for (const beside of [false, true])
      test(`on, at ${ZOOM[notches as 3 | 5 | 10]}×, ${beside ? "beside its comparison" : "alone"}: they go to the next item and review, and Shift with one moves the picture`, async () => {
        const made = await screen(notches, beside)
        await using _ = made.setup
        const { mockInput } = made.setup.app
        // In force at once, with the review open.
        await goOn(made)
        await made.setup.frame((frame) => frame.includes("← →  items") && frame.includes("Shift ←→↑↓  move"))
        const before = await corner(made)
        mockInput.pressArrow("left", { shift: true })
        mockInput.pressArrow("up", { shift: true })
        await made.setup.settle()
        const after = await corner(made)
        expect([after.x < before.x, after.y < before.y]).toEqual([true, true])
        await outline(made, 1)
        mockInput.pressArrow("right")
        await made.setup.frame((frame) => on("two")(frame) && frame.includes(DROPPED))
        mockInput.pressKey("+")
        mockInput.pressArrow("left")
        await made.setup.frame(on("one"))
        mockInput.pressKey("+")
        mockInput.pressArrow("down")
        await made.setup.frame((frame) => frame.includes("Draw the sign"))
        mockInput.pressKey("+")
        mockInput.pressArrow("up")
        await made.setup.frame((frame) => frame.includes("Draw the counter"))
      })

  test("on, Shift with an arrow sizes a note that is selected, as before", async () => {
    const made = await screen(5)
    await using _ = made.setup
    await goOn(made)
    await made.setup.app.mockMouse.drag(42, 18, 52, 23)
    await until(() => writes(made, "notes").length === 1, 5_000)
    made.setup.app.mockInput.pressArrow("right", { shift: true })
    await until(() => writes(made, "notes").length === 2, 5_000)
    const [first, second] = writes(made, "notes").map((one) => one.body as { x: number; w: number })
    expect(second).toMatchObject({ x: first!.x, w: first!.w + 1 })
  })
})
