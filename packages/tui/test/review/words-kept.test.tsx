/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview } from "@opencode/client"
import stringWidth from "string-width"
import { openReview } from "../../src/review/open"
import { ReviewKeys } from "../../src/review/sidebar"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal } from "../fixture/image"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

// The owner's planner, 30 Dec 2026 (workspace task y7spq6trwn4h): "what he wrote or drew may never be lost. So: his words
// and marks stay on the screen, and one tap takes them along to the new version, where he answers. For an item that has
// left, his words stay too, to copy or to send as a note on its task." And nothing lands on a version he hasn't seen. The
// rules are the website's (CLIProxyPacer's docs/pacer/UI.md, "What he wrote is never lost").

type Round = PacerReview["rounds"][number]
type Item = Round["items"][number]
type Body = { item: number; text: string; version?: number; verdict?: string | null; x?: number }

const [TASK, LATER] = ["m08pfywx4es4", "r5tn2k8c0w1p"]
const PNG = await new Bun.Image(diffImageFixture).resize(1200, 800, { filter: "nearest" }).png().bytes()
const picture = (letter: string) => ({ sha256: letter.repeat(64), mime: "image/png", width: 1200, height: 800 })
const item = (name: string, n: number, extra: Partial<Item> = {}): Item => ({
  ...{ n, item: `it-${name}`, version: 1, kind: "picture", name: `${name}.png`, file: picture("a") },
  ...extra,
})

/** CLIProxyPacer as it answers a client that names the version he saw; what it took is in the next read. */
function server(knowsVersions = true) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true, taskNote: true }
  const round: Round = {
    ...{ round: 1, opened: NOW - 3_600_000, by: "floris's lead", notes: [] },
    items: [item("roof", 1), item("door", 2), item("lamp", 3)],
  }
  const state = {
    items: round.items,
    notes: [] as Round["notes"],
    tasks: [] as string[],
    comment: undefined as string | undefined,
  }
  /** Set, every write is refused so. */
  const down: { by?: "no answer" | { message: string } } = {}
  const read = (id: string, title: string, the: () => Round): PacerReview => ({
    task: { id, title, state: "review" },
    project: { id: "proj_1", name: "QuettaForge" },
    get rounds() {
      return [the()]
    },
  })
  fake.review.reviews[TASK] = read(TASK, "Draw the counter", () => ({
    ...round,
    items: state.items,
    notes: state.notes,
    ...(state.comment === undefined ? {} : { comment: state.comment }),
  }))
  fake.review.reviews[LATER] = read(LATER, "Draw the sign", () => ({ ...round, items: [item("sign", 1)] }))
  fake.review.waiting[CHAT] = [TASK, LATER].map((id, at) => ({
    ...{ task: { id, title: id }, round: 1, since: NOW - at, items: 3, waiting: 3 },
  }))
  for (const letter of ["a", "b"]) fake.review.files[letter.repeat(64)] = PNG as Uint8Array<ArrayBuffer>
  fake.review.refusal = (call) => {
    if (down.by) return down.by
    const [, what, id] = /review\/task\/\w+\/(\w+)\/?(.*)$/.exec(call.path) ?? []
    const body = call.body as Body
    if (what === "note") return void state.tasks.push((call.body as unknown as { note: string }).note)
    if (what === "comment") return void (state.comment = body.text)
    if (what === "notes" && call.method === "DELETE") {
      if (!state.notes.some((note) => note.id === id)) return { message: "no such note" }
      return void (state.notes = state.notes.filter((note) => note.id !== id))
    }
    if (what !== "notes" && what !== "items") return
    const n = what === "items" ? Number(id) : body.item
    const now = state.items.find((one) => one.n === n)
    if (knowsVersions && body.version !== undefined) {
      if (!now) return { message: `Nothing was saved: item ${n} is no longer in the review.`, kind: "review.left" }
      if (now.version !== body.version)
        return { message: `Nothing was saved: item ${n} is at version ${now.version} now.`, kind: "review.newer" }
    }
    if (what === "items")
      state.items = state.items.map((one) =>
        one.n === n ? { ...one, verdict: (body.verdict ?? undefined) as Item["verdict"] } : one,
      )
    if (what === "notes") {
      const { version: _, ...note } = body
      state.notes = [
        ...state.notes.filter((one) => one.id !== id),
        { ...(note as unknown as Round["notes"][number]), id: id! },
      ]
    }
  }
  return {
    fake,
    state,
    down,
    /** The door's next version comes, another picture. */
    newer: (extra: Partial<Item> = {}) => {
      state.items = state.items.map((one) =>
        one.item === "it-door"
          ? item("door", one.n, { version: 2, name: "door-2.png", file: picture("b"), ...extra })
          : one,
      )
      state.notes = state.notes.filter((note) => note.item !== 2)
    },
    /** The door is taken out. */
    leaves: () => {
      state.items = state.items.filter((one) => one.item !== "it-door")
      state.notes = state.notes.filter((note) => note.item !== 2)
    },
  }
}

async function screen(made = server(), width = 127) {
  const copied: string[] = []
  const images = imageTerminal({ placeholders: true, cell: { width: 10, height: 21 } })
  const setup = await renderPacer({
    ...{ fake: made.fake, imageTerminal: images.terminal, width, height: 48, content: () => <ReviewKeys /> },
    clipboard: { read: async () => undefined, write: async (text) => void copied.push(text) },
  })
  openReview(setup.dialog, { sessionID: CHAT, task: TASK })
  await setup.frame(on("roof"))
  await setup.settle()
  setup.app.mockInput.pressArrow("right")
  await setup.frame(on("door"))
  await setup.settle()
  return { ...made, setup, copied }
}
type Made = Awaited<ReturnType<typeof screen>>

const on = (name: string) => (frame: string) => frame.includes(`Result · ${name}.png `)
const press = ({ setup }: Made, key: string) => setup.app.mockInput.pressKey(key)
const writes = ({ fake }: Made, path: RegExp) =>
  fake.calls.filter((call) => call.method !== "GET" && path.test(call.path)).map((call) => call.body as Body)
/** The screen reads the review again, as once the list says that it changed. */
async function reads({ setup, fake }: Made) {
  const count = () => fake.calls.filter((call) => call.method === "GET" && call.path.endsWith(`task/${TASK}`)).length
  const before = count()
  fake.review.waiting[CHAT] = fake.review.waiting[CHAT]!.map((one) => ({
    ...one,
    newest: (one.newest ?? one.since) + 1,
  }))
  setup.clock.advance(30_000)
  await until(() => count() > before, 5_000, "the review read again")
  await setup.settle()
}
async function typed(made: Made, text: string) {
  await until(() => made.setup.app.renderer.currentFocusedEditor !== null, 5_000)
  await made.setup.app.mockInput.typeText(text)
}
async function comments(made: Made, text: string) {
  press(made, "c")
  await typed(made, text)
}
/** A mark on the picture, its field open with `text` in it. */
async function marks(made: Made, text: string) {
  press(made, "n")
  press(made, "5")
  made.setup.app.mockInput.pressEnter()
  await typed(made, text)
}
const enter = ({ setup }: Made) => setup.app.mockInput.pressEnter()

describe("the server doesn't take it", () => {
  for (const [how, by, said] of [
    ["refused by a rule", { message: "text: too long" }, "text: too long"],
    ["without an answer", "no answer", "no answer came"],
  ] as const)
    test(`${how}: his words and mark stay, on every item and in the next opening, and K sends them again`, async () => {
      const made = await screen()
      await using _ = made.setup
      const { setup, down, state } = made
      await marks(made, "")
      await until(() => state.notes.length === 1, 5_000)
      down.by = by
      await typed(made, "the handle is low")
      enter(made)
      const kept = (frame: string) => frame.includes("Not saved") && frame.includes("the handle is low")
      expect(await setup.frame(kept)).toContain(said)
      press(made, "p")
      await setup.frame((frame) => on("lamp")(frame))
      setup.app.mockInput.pressArrow("left")
      setup.app.mockInput.pressArrow("left")
      await setup.frame((frame) => on("roof")(frame) && kept(frame))
      setup.app.mockInput.pressEscape()
      await setup.frame((frame) => !on("roof")(frame))
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame((frame) => on("roof")(frame) && kept(frame))
      setup.app.mockInput.pressArrow("right")
      // The mark has his words, not those the server has.
      await setup.frame((frame) => on("door")(frame) && frame.split("the handle is low").length === 3)
      down.by = undefined
      press(made, "k")
      await setup.frame((frame) => !frame.includes("Not saved") && frame.includes("the handle is low"))
      expect(state.notes).toMatchObject([{ item: 2, text: "the handle is low" }])
    })

  test("a comment without an answer stays in its box; typed on and saved, the line goes by itself", async () => {
    const made = await screen()
    await using _ = made.setup
    made.down.by = "no answer"
    await comments(made, "too dark")
    enter(made)
    const kept = await made.setup.frame((frame) => frame.includes("Not saved"))
    expect(kept.split("too dark")).toHaveLength(3)
    made.down.by = undefined
    await comments(made, " and flat")
    enter(made)
    await made.setup.frame((frame) => !frame.includes("Not saved") && frame.includes("too dark and flat"))
    expect(made.state.notes).toMatchObject([{ item: 2, pane: "item", text: "too dark and flat" }])
  })

  test("the comment on the whole review is kept too, and what got no answer goes before the end", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, down, state } = made
    for (const _ of [1, 2]) press(made, "p")
    setup.app.mockInput.pressArrow("left")
    setup.app.mockInput.pressArrow("left")
    await setup.frame(on("roof"))
    down.by = "no answer"
    await comments(made, "too steep")
    enter(made)
    await setup.frame((frame) => frame.includes("Not saved") && frame.includes("too steep"))
    down.by = undefined
    press(made, "d")
    await typed(made, "do it over")
    await until(() => writes(made, /items\/1$/).length > 0, 5_000)
    down.by = "no answer"
    enter(made)
    // He is at the next one by then.
    await setup.frame(
      (frame) =>
        on("sign")(frame) && frame.includes("Not saved: “Draw the counter”") && frame.includes("open that review"),
    )
    expect(state.notes).toHaveLength(0)
    down.by = undefined
    press(made, "k")
    await setup.frame((frame) => on("roof")(frame) && frame.includes("too steep"))
    enter(made)
    await setup.frame((frame) => frame.includes("Enter denies it") && frame.includes("do it over"))
    enter(made)
    await until(() => writes(made, /verdict$/).length === 2, 5_000)
    expect(state.notes).toMatchObject([{ item: 1, text: "too steep" }])
    expect(writes(made, /verdict$/)).toMatchObject([{ comment: "do it over" }, { comment: "do it over" }])
  })

  test("closed before the answer came: a word on the screen says it is kept, and opens it", async () => {
    const made = await screen()
    await using _ = made.setup
    let answer = () => {}
    made.fake.review.writeAnswered = new Promise<void>((resolve) => (answer = resolve))
    made.down.by = "no answer"
    await comments(made, "too dark")
    enter(made)
    made.setup.app.mockInput.pressEscape()
    await made.setup.frame((frame) => !on("door")(frame))
    answer()
    const said = await made.setup.frame((frame) => frame.includes("what you wrote is kept"))
    expect(said).toContain("too dark")
  })
})

describe("a new version comes while he writes", () => {
  test("nothing lands on it: his words and marks stay on the picture he sees, and one key takes them along", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state, newer } = made
    await marks(made, "the hinge")
    enter(made)
    await until(() => state.notes[0]?.text === "the hinge", 5_000)
    await comments(made, "the handle is")
    newer()
    await reads(made)
    await typed(made, " low")
    enter(made)
    const kept = await setup.frame(
      (frame) => frame.includes("has a new version") && frame.includes("the handle is low"),
    )
    expect(on("door")(kept)).toBe(true)
    expect(kept).toContain("kept")
    expect(kept).toContain("the hinge")
    expect(kept).toContain("take it to the new version")
    expect(state.notes).toEqual([])
    const before = writes(made, /notes/).length
    press(made, "k")
    await setup.frame(
      (frame) => on("door-2")(frame) && frame.includes("the handle is low") && frame.includes("the hinge"),
    )
    await until(() => state.notes.length === 2, 5_000)
    expect(state.notes).toMatchObject([
      { item: 2, pane: "result", text: "the hinge", w: 400 },
      { item: 2, pane: "item", text: "the handle is low" },
    ])
    expect(
      writes(made, /notes/)
        .slice(before)
        .every((body) => body.version === 2),
    ).toBe(true)
    // Each is taken back with Ctrl+Z.
    for (const left of [["the hinge"], []]) {
      setup.app.mockInput.pressKey("z", { ctrl: true })
      await until(() => JSON.stringify(state.notes.map((note) => note.text)) === JSON.stringify(left), 5_000)
    }
  })

  test("Enter shows it without them, and they stay kept, to take along from there or from another item", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state, newer } = made
    await comments(made, "too dark")
    newer()
    await reads(made)
    enter(made)
    await setup.frame((frame) => frame.includes("kept, not saved") || frame.includes("yours is kept"))
    enter(made)
    const shown = await setup.frame((frame) => on("door-2")(frame) && frame.includes("yours is kept"))
    expect(shown).toContain("What you think of this picture")
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => on("lamp")(frame) && frame.includes("yours is kept"))
    expect(state.notes).toEqual([])
    press(made, "k")
    await setup.frame((frame) => on("door-2")(frame) && !frame.includes("yours is kept"))
    await until(() => state.notes.length === 1, 5_000)
    expect(state.notes).toMatchObject([{ item: 2, text: "too dark" }])
  })

  test("the screen hasn't heard of it: neither his words nor his answer land on it, and it says so", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state, newer } = made
    newer()
    await comments(made, "too dark")
    enter(made)
    const kept = await setup.frame((frame) => frame.includes("has a new version") && frame.includes("kept"))
    expect(on("door")(kept)).toBe(true)
    expect(kept).toContain("too dark")
    expect(writes(made, /notes/).at(-1)).toMatchObject({ version: 1 })
    expect(state.notes).toEqual([])
    // Answered before the screen knew.
    enter(made)
    await setup.frame(on("door-2"))
    newer({ version: 3, name: "door-3.png", file: picture("a") })
    press(made, "p")
    await setup.frame((frame) => frame.includes("Nothing was answered: “door-2.png” has a new version"))
    expect(state.items[1]!.verdict).toBeUndefined()
    // The newer news shows: what he writes next isn't saved.
    made.down.by = "no answer"
    await comments(made, "too low")
    enter(made)
    await setup.frame((frame) => frame.includes("Not saved") && !frame.includes("Nothing was answered"))
    setup.app.mockInput.pressArrow("left")
    await setup.frame(on("door-3"))
  })

  test("Ctrl+Z takes back nothing on a version he hasn't seen", async () => {
    const made = await screen()
    await using _ = made.setup
    press(made, "d")
    await made.setup.frame(on("lamp"))
    made.newer({ verdict: "deny" })
    await reads(made)
    const before = writes(made, /items/).length
    made.setup.app.mockInput.pressKey("z", { ctrl: true })
    await made.setup.frame((frame) => frame.includes("Nothing to take back"))
    expect(writes(made, /items/)).toHaveLength(before)
  })
})

describe("the item leaves the review", () => {
  test("his words stay with him gone on too; Y copies them, K sends them as a note on its task", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state, leaves, copied } = made
    await marks(made, "the hinge")
    leaves()
    await reads(made)
    await typed(made, " is low")
    enter(made)
    const kept = await setup.frame(
      (frame) => frame.includes("is no longer in the review") && frame.includes("the hinge is low"),
    )
    expect(on("door")(kept)).toBe(true)
    expect(kept).toContain("kept")
    // What he writes on joins it.
    setup.app.mockInput.pressEscape()
    await comments(made, "too dark")
    enter(made)
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => on("lamp")(frame) && frame.includes("left the review"))
    press(made, "y")
    await setup.frame((frame) => frame.includes("Copied"))
    expect(copied[0]).toMatch(/^- the hinge is low \(at 400, 267, 400 × 266 px\)\n- too dark$/)
    press(made, "k")
    await setup.frame((frame) => frame.includes("Sent as a note on its task"))
    expect(state.tasks).toEqual([`On “door.png” (item 2, version 1):\n${copied[0]}`])
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => on("roof")(frame) && !frame.includes("kept"))
  })

  test("taken out while he is on another: what he wrote on it is kept, in every review; Del and Ctrl+Z", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state, leaves } = made
    await comments(made, "too dark")
    enter(made)
    await until(() => state.notes.length === 1, 5_000)
    setup.app.mockInput.pressArrow("right")
    await setup.frame(on("lamp"))
    leaves()
    await reads(made)
    await setup.frame((frame) => on("lamp")(frame) && frame.includes("left the review") && frame.includes("too dark"))
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => on("sign")(frame) && frame.includes("left the review") && frame.includes("too dark"))
    setup.app.mockInput.pressKey("DELETE")
    await setup.frame((frame) => frame.includes("Thrown away"))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await setup.frame((frame) => frame.includes("left the review") && frame.includes("too dark"))
  })

  test("nothing of the review is left: what he had written and was typing is kept", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state } = made
    await marks(made, "the hinge")
    enter(made)
    await until(() => state.notes[0]?.text === "the hinge", 5_000)
    await comments(made, "too dark")
    state.items = []
    made.fake.review.reviews[TASK] = { ...made.fake.review.reviews[TASK]!, rounds: [] }
    await reads(made)
    setup.app.mockInput.pressKey("y")
    await until(() => made.copied.length === 1, 5_000)
    expect(made.copied[0]).toContain("the hinge")
    expect(made.copied[0]).toContain("too dark")
  })

  test("a review that ended with his answers elsewhere keeps nothing", async () => {
    const made = await screen()
    await using _ = made.setup
    const { setup, state } = made
    await comments(made, "too dark")
    enter(made)
    await until(() => state.notes.length === 1, 5_000)
    const { rounds } = made.fake.review.reviews[TASK]!
    made.fake.review.reviews[TASK] = {
      ...made.fake.review.reviews[TASK]!,
      rounds: [{ ...rounds[0]!, verdict: "pass" }],
    }
    await reads(made)
    await setup.frame((frame) => frame.includes("passed"))
    expect(setup.app.captureCharFrame()).not.toContain("kept")
  })
})

test("a server from before takes a word without looking at its version, as it did", async () => {
  const made = await screen(server(false))
  await using _ = made.setup
  await comments(made, "too dark")
  enter(made)
  await until(() => made.state.notes.length === 1, 5_000)
  expect(made.setup.app.captureCharFrame()).not.toContain("kept")
})

test("at 80 columns the way on is on the line of keys, and a click on it does it", async () => {
  const made = await screen(server(), 80)
  await using _ = made.setup
  const { setup, newer, state } = made
  await comments(made, "too dark")
  newer()
  await reads(made)
  enter(made)
  const frame = await setup.frame((frame) => frame.includes("take it to the new version"))
  const row = frame.split("\n").findIndex((line) => line.includes("take it to the new version"))
  await setup.app.mockMouse.click(frame.split("\n")[row]!.indexOf("take it"), row)
  await until(() => state.notes.length === 1, 5_000)
  await setup.frame(on("door-2"))
})

test("a round that closed as an agent passed it takes his answers and words while its items wait for him", async () => {
  const made = server()
  const step = "s1rst0000001"
  const { reviews } = made.fake.review
  const { rounds } = reviews[TASK]!
  reviews[step] = { ...reviews[TASK]!, rounds: [{ ...rounds[0]!, closed: { why: "task" } }] }
  reviews[TASK] = {
    ...reviews[TASK]!,
    rounds: [],
    waiting: [{ task: step, title: "Doors", round: 1, items: [1, 2, 3] }],
  }
  const shown = await screen(made)
  await using _ = shown.setup
  expect(shown.setup.app.captureCharFrame()).not.toContain("closed")
  await comments(shown, "too dark")
  enter(shown)
  await until(() => made.state.notes.length === 1, 5_000)
  press(shown, "d")
  await until(() => writes(shown, /items\/2$/).length === 1, 5_000)
  await shown.setup.frame(on("lamp"))
})

/** Presses the keys of `text` in one go, with nothing between two of them: as when he types faster than the screen draws. */
const burst = (made: Made, text: string) => [...text].forEach((letter) => press(made, letter))
const words = ({ state }: Made) => state.notes.map((note) => [note.item, note.text] as const).toSorted()

describe("he types faster than the screen draws", () => {
  test("a comment opened, typed and kept in one go is whole, on each item its own", async () => {
    const made = await screen()
    await using _ = made.setup
    burst(made, "clow")
    enter(made)
    made.setup.app.mockInput.pressArrow("right")
    burst(made, "cdark")
    enter(made)
    made.setup.app.mockInput.pressArrow("left")
    burst(made, "c and flat")
    enter(made)
    await until(() => words(made).some(([, text]) => text === "low and flat"), 5_000)
    expect(words(made)).toEqual([
      [2, "low and flat"],
      [3, "dark"],
    ])
    await made.setup.frame((frame) => on("door")(frame) && frame.includes("│low and flat "))
  })

  test("a mark's note and the comment on the whole review too", async () => {
    const made = await screen()
    await using _ = made.setup
    burst(made, "n5")
    enter(made)
    burst(made, "hinge")
    enter(made)
    burst(made, "ppp")
    burst(made, "fine")
    enter(made)
    await until(() => writes(made, /verdict$/).length === 1, 5_000)
    expect(words(made)).toEqual([[2, "hinge"]])
    expect(writes(made, /verdict$/)).toMatchObject([{ verdict: "pass", comment: "fine" }])
  })

  test("what he types right before the screen closes is kept", async () => {
    const made = await screen()
    await using _ = made.setup
    burst(made, "clow")
    made.setup.dialog.clear()
    await until(() => words(made).length === 1, 5_000)
    expect(words(made)).toEqual([[2, "low"]])
  })
})

test("another note clicked while he types keeps his words with the one they are on", async () => {
  const made = await screen()
  await using _ = made.setup
  const { setup } = made
  for (const [key, text] of [
    ["1", "hinge"],
    ["9", "sill"],
  ] as const) {
    burst(made, `n${key}`)
    enter(made)
    await typed(made, text)
    enter(made)
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => frame.includes(`· ${text}`))
    await setup.settle()
  }
  const click = async (text: string) => {
    const rows = (await setup.frame((frame) => frame.includes(`· ${text}`))).split("\n")
    const y = rows.findIndex((row) => row.includes(`· ${text}`))
    await setup.app.mockMouse.click(stringWidth(rows[y]!.split(`· ${text}`)[0]!), y)
  }
  await click("hinge")
  await typed(made, " bent")
  await click("sill")
  await typed(made, " wet")
  enter(made)
  setup.app.mockInput.pressEscape()
  await comments(made, "door")
  await click("hinge")
  await typed(made, "!")
  enter(made)
  await until(() => words(made).some(([, text]) => text.endsWith("!")), 5_000)
  expect(words(made)).toEqual([
    [2, "door"],
    [2, "hinge bent!"],
    [2, "sill wet"],
  ])
})

test("a window too small for the screen for a moment, or a note that comes in, leaves his words in the field", async () => {
  const made = await screen()
  await using _ = made.setup
  const { setup, state } = made
  await marks(made, "hinge")
  setup.app.resize(30, 8)
  await setup.settle()
  setup.app.resize(100, 40)
  await setup.settle()
  await typed(made, " bent")
  state.notes = [
    ...state.notes,
    { id: "agent", item: 2, pane: "result", text: "look", by: "a job", x: 1, y: 1, w: 20, h: 20 },
  ]
  await reads(made)
  await typed(made, " low")
  setup.app.resize(127, 48)
  await setup.settle()
  enter(made)
  await until(() => words(made).some(([, text]) => text === "hinge bent low"), 5_000)
})
