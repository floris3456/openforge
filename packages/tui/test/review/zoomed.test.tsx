/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview } from "@opencode/client"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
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
