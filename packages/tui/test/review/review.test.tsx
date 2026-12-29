/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { crc32, deflateSync } from "node:zlib"
import type { PacerReview, PacerReviewWaiting } from "@opencode/client"
import { useToast, type ToastContext } from "../../src/ui/toast"
import { markBox } from "../../src/review/labels"
import { viewOf } from "../../src/review/marks"
import { openReview } from "../../src/review/open"
import { ReviewKeys, SidebarReview } from "../../src/review/sidebar"
import { AFTER_STEP_MS, AHEAD_AGAIN_MS, WAITING_MS } from "../../src/review/store"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { diffImageFixture } from "../fixture/diff-image"
import { imageTerminal, transmitted } from "../fixture/image"
import { barOf } from "./bar"

// The workspace's spec docs/specs/review-in-openforge.md: the review screen (section 1) at the owner's 127 × 48 and the
// smallest size, the sidebar's Review section (section 3), and nothing new without the capability (section 4).

const TASK = "m08pfywx4es4"
const OTHER = "ekc3k89yxff9"

function review(extra: Partial<PacerReview> = {}): PacerReview {
  return {
    task: { id: TASK, title: "Draw the counter on the badge card", state: "review" },
    project: { id: "proj_1", name: "QuettaForge" },
    goal: { id: "g1", title: "Badges on every card" },
    rounds: [
      {
        round: 1,
        opened: NOW - 2 * 3_600_000,
        by: "floris's lead",
        items: [
          {
            n: 1,
            kind: "picture",
            name: "after.png",
            comment: "The counter sits top right, white on the card's blue.",
            file: { sha256: "a".repeat(64), mime: "image/png", width: 1200, height: 800 },
            compare: { sha256: "b".repeat(64), mime: "image/png", width: 1200, height: 800 },
            compareName: "before.png",
            compareComment: "The counter must read from a metre away.",
          },
          {
            n: 2,
            kind: "decision",
            name: "Which size?",
            question: "Which size should the counter be?",
            comment: "The large one reads from a metre away.",
            options: ["Large", "Small"],
          },
          { n: 3, kind: "text", name: "summary.md", file: { sha256: "c".repeat(64), mime: "text/markdown", lines: 3 } },
        ],
        notes: [
          {
            id: "n1",
            item: 1,
            pane: "result",
            text: "make this bold",
            by: "Main",
            where: "box at 40,50 size 600×300",
            x: 40,
            y: 50,
            w: 600,
            h: 300,
          },
        ],
      },
    ],
    ...extra,
  }
}

const PNG = await new Bun.Image(diffImageFixture).resize(1200, 800, { filter: "nearest" }).png().bytes()

/** A PNG that says its size and is whole as a file, with pixels for half its rows only. */
function shortPicture(width: number, height: number) {
  const chunk = (name: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  // 8 bits a colour, RGB.
  head.set([8, 2], 8)
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", head),
      chunk("IDAT", deflateSync(Buffer.alloc((width * 3 + 1) * (height >> 1)))),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  )
}

async function screen(
  input: {
    width?: number
    height?: number
    offered?: boolean
    tmux?: boolean
    images?: boolean
    /** The terminal tmux names once asked again; until then it knows none. */
    later?: string
  } = {},
) {
  const cell = { width: 10, height: 21 }
  const images =
    input.images === false
      ? undefined
      : imageTerminal({
          placeholders: input.tmux ?? true,
          cell,
          ...(input.later && {
            client: { termtype: "", passthrough: true, cell },
            ask: async () => ({ termtype: input.later!, passthrough: true, cell }),
          }),
        })
  let toast!: ToastContext
  function Toasts() {
    toast = useToast()
    return null
  }
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = {
    identities: false,
    badges: false,
    review: input.offered ?? true,
    questions: false,
    reviewLinks: false,
  }
  fake.review.reviews[TASK] = review()
  fake.review.files["c".repeat(64)] = new TextEncoder().encode(
    "# Summary\n\nThe counter is drawn.",
  ) as Uint8Array<ArrayBuffer>
  fake.review.files["a".repeat(64)] = PNG as Uint8Array<ArrayBuffer>
  fake.review.files["b".repeat(64)] = PNG as Uint8Array<ArrayBuffer>
  // As CPP gives them: the one waiting longest first.
  fake.review.waiting[CHAT] = [
    { task: { id: OTHER, title: "Spec for approval" }, round: 2, since: NOW - 3_600_000, items: 1, waiting: 1 },
    {
      task: { id: TASK, title: "Draw the counter on the badge card" },
      round: 1,
      since: NOW - 60_000,
      items: 3,
      waiting: 3,
    },
  ]
  const setup = await renderPacer({
    fake,
    imageTerminal: images?.terminal,
    width: input.width ?? 127,
    height: input.height ?? 48,
    content: () => (
      <box flexDirection="row">
        <Toasts />
        <ReviewKeys />
        <box width={42}>
          <SidebarReview sessionID={CHAT} width={42} />
        </box>
      </box>
    ),
  })
  return { setup, fake, images, toast: () => toast.currentToast }
}

const writes = (fake: ReturnType<typeof pacerFake>) =>
  fake.calls
    .filter((call) => call.method !== "GET" && call.path.includes("/review/task/"))
    .map((call): [string, string, unknown] => [call.method, call.path.split("/review/task/")[1] ?? "", call.body])

// The result pane's first cell on the screen at 127 × 48: the full dialog's column 1 and row 1, the header's row, the
// panel's frame. At 127 × 48 a picture of 1200 × 800 beside its comparison has 61 × 38 cells, two of words over it.
const AT = { x: 2, y: 3 }
const cell = (column: number, row: number) => [AT.x + column, AT.y + row] as const

/** The cell column of `text` in a frame's row: a placeholder cell is one column of several characters. */
const columnOf = (row: string, text: string) =>
  [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(row.slice(0, row.indexOf(text)))].length

/** The person's note writes of the round, without the answers. */
const noteWrites = (fake: ReturnType<typeof pacerFake>) => writes(fake).filter(([, path]) => path.includes("/notes/"))

async function opened(input: Parameters<typeof screen>[0] = {}) {
  const made = await screen(input)
  openReview(made.setup.dialog, { sessionID: CHAT, task: TASK })
  await made.setup.frame((frame) => frame.includes("to go") && frame.includes("1 Main · make this bold"))
  return made
}

describe("the review screen", () => {
  // 0.0.167 ended there with "undefined is not an object (evaluating 'tile().item.file.width')".
  test("a decision or a text can take the place of a picture among the small ones, on every step there and back", async () => {
    const picture = { mime: "image/png", width: 1920, height: 1080 }
    for (const order of ["picture picture text decision text text", "picture picture text text text decision"]) {
      const made = await screen({ width: 127, height: 48 })
      await using setup = made.setup
      const { review: server } = made.fake
      const text = (n: number) => {
        const sha256 = String(n).repeat(64)
        server.files[sha256] = new TextEncoder().encode("a line\n".repeat(60)) as Uint8Array<ArrayBuffer>
        return { sha256, mime: "text/markdown", lines: 60 }
      }
      const [round] = review().rounds
      const items = order.split(" ").map((kind, at) => {
        if (kind === "decision") return { ...round!.items[1]!, n: at + 1 }
        if (kind === "text") return { n: at + 1, kind, name: `text-${at + 1}.md`, file: text(at + 1) }
        const [file, compare] = ["a", "b"].map((letter) => ({ ...picture, sha256: letter.repeat(64) }))
        return { ...round!.items[0]!, n: at + 1, name: `view-${at + 1}.png`, file: file!, compare: compare! }
      }) as PacerReview["rounds"][number]["items"]
      server.reviews[TASK] = review({ rounds: [{ ...round!, items, notes: [] }] })
      // Opened from the list and with every file there, as he does: only then did it end, and then each time.
      await setup.frame((frame) => frame.includes("Review 2 waiting"))
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame((frame) => barOf(frame).counts(1, 6))
      await setup.settle()
      for (const [step, n] of [2, 3, 4, 5, 6, 5, 4, 3, 2, 1].entries()) {
        setup.app.mockInput.pressArrow(step < 5 ? "right" : "left")
        expect(await setup.frame((frame) => barOf(frame).counts(n, 6))).toContain("Comment on")
      }
    }
  })

  test("at 127 × 48 the dashboard's parts all show: header, panel, count, strip, comment and keys", async () => {
    const { setup } = await opened()
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("sent by floris's lead"))
    const rows = frame.split("\n")
    const header = rows.find((row) => row.includes("Draw the counter"))!
    for (const word of [
      "Review 1 of 2",
      "● QuettaForge",
      "◌ Badges on every",
      " Deny D ",
      " Dismiss X ",
      " Pass P ",
      " ✕ ",
    ])
      expect(header).toContain(word)
    // Deny, Dismiss, Pass, in the dashboard's order.
    expect(header.indexOf("Deny D")).toBeLessThan(header.indexOf("Dismiss X"))
    expect(header.indexOf("Dismiss X")).toBeLessThan(header.indexOf("Pass P"))
    expect(frame).toContain("Result · after.png 1200×800 F")
    expect(frame).toContain("The counter sits top right, white on the card's blue.")
    expect(frame).toContain("Compared with · before.png 1200×800 F")
    expect(frame).toContain("The counter must read from a metre away.")
    // The agent's mark, its label over it with its name.
    expect(frame).toContain(" 1 Main · make this bold ")
    // The item's place among the round's large, three rows tall, and what is left.
    expect(barOf(frame).counts(1, 3)).toBe(true)
    expect(frame).toContain("3 to go")
    expect(frame).toContain("after.png  sent by floris's lead, 2 h ago")
    expect(frame).toContain("Comment on picture 1  C")
    expect(frame).toContain("What you think of this picture")
    const keys = rows.findLast((row) => row.trim().length > 0)!
    for (const word of [
      "← →  items",
      "↑ ↓  reviews",
      "Drag  box",
      "Click  outline",
      "N  note",
      "+ - 0  zoom",
      "Esc  back",
    ])
      expect(keys).toContain(word)
  })

  test("a video shows its first frame and a sound its wave, each with its sign and length", async () => {
    const { setup, fake } = await screen()
    const made = review()
    const item = made.rounds[0]!.items[0]!
    fake.review.reviews[TASK] = {
      ...made,
      rounds: [
        {
          ...made.rounds[0]!,
          items: [
            {
              ...item,
              name: "walk.mp4",
              file: { ...item.file!, mime: "video/mp4", clip: { kind: "video", ms: 65_000 } },
              compare: { ...item.compare!, mime: "audio/mpeg", clip: { kind: "sound", ms: 5240 } },
              compareName: `${"voice-".repeat(20)}.mp3`,
            },
          ],
          notes: [{ id: "n1", item: 1, pane: "result", text: "too fast", by: "Main", where: "at 0:02.46 (frame 61)" }],
        },
      ],
    }
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    const frame = await setup.frame((frame) => frame.includes("walk.mp4 ▶ 1:05") && !frame.includes("Loading"))
    // However long the name is.
    expect(frame).toMatch(/Compared with · voice-\S*… ♪ 0:05\.2/)
    expect(frame).toContain("Main: at 0:02.46 (frame 61): too fast")
  })

  test("at 80 × 24 a label that would fall under the words over the picture shows whole, below them", async () => {
    // The agent's mark starts near the picture's top, where the pane's name and words sit.
    const { setup } = await opened({ width: 80, height: 24 })
    await using _ = setup
    const rows = setup.app.captureCharFrame().split("\n")
    const label = rows.findIndex((row) => row.includes(" 1 Main · make this bold "))
    const words = rows.findIndex((row) => row.includes("The counter sits top right"))
    expect(words).toBeGreaterThan(0)
    expect(label).toBeGreaterThan(words)
    // Who sent it, cut, and then the comment, neither under the other.
    const sent = rows.find((row) => row.includes("after.png  sent by"))!
    expect(sent).toMatch(/after.png  sent by floris\S* \S*…\s{2,}Comment on picture 1/)
  })

  test("at 80 × 24, not zoomed, the picture fits wholly below the agent's words, cut to one line", async () => {
    const { setup, fake, images } = await screen({ width: 80, height: 24 })
    await using _ = setup
    // Words that take three lines at this width.
    const first = fake.review.reviews[TASK]!.rounds[0]!.items[0]!
    fake.review.reviews[TASK]!.rounds[0]!.items[0] = {
      ...first,
      comment:
        "The counter sits top right, white on the card's blue, and reads from a metre away; judge its size, its place and its colour against the card it sits on.",
    }
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    const frame = await setup.frame((frame) => frame.includes("to go") && frame.includes("1 Main · make this bold"))
    const rows = frame.split("\n")
    const title = rows.findIndex((row) => row.includes("Result · after.png"))
    // The words in one line ending in "…", and nothing of them on the next.
    expect(rows[title + 1]).toMatch(/The counter sits top right.*…/)
    expect(rows[title + 2]).not.toContain("judge")
    // The picture sent for the pane: nothing of it in the words' two rows, and it starts right under them.
    // The pane's picture: the widest sent (the strip's are 80 and 90 px wide).
    await until(() => transmitted(images!.sent).some((one) => Number(one.keys.s) > 90), 5_000)
    const sent = transmitted(images!.sent)
      .filter((one) => Number(one.keys.s) > 90)
      .at(-1)!
    const width = Number(sent.keys.s)
    const alpha = (y: number) => Array.from({ length: width }, (_, x) => sent.rgba[(y * width + x) * 4 + 3]!)
    for (let y = 0; y < 2 * 21; y++) expect(alpha(y).some((one) => one > 0)).toBe(false)
    expect(alpha(2 * 21).some((one) => one > 0)).toBe(true)
  })

  test("P, a decision's option and D answer each item in order, then the end asks why and sends the verdict", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    setup.app.mockInput.pressKey("2")
    await setup.frame((frame) => frame.includes("The counter is drawn."))
    setup.app.mockInput.pressKey("d")
    await setup.frame((frame) => frame.includes("Whole review: Enter denies it (1 of 3 denied)"))
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Why is text 3 denied?"))
    expect(writes(fake).some(([, path]) => path.endsWith("/verdict"))).toBe(false)
    setup.app.mockInput.pressEnter()
    await until(() => writes(fake).some(([, path]) => path.endsWith("/verdict")), 5_000)
    expect(writes(fake)).toEqual([
      ["PUT", `${TASK}/items/1`, { verdict: "pass" }],
      ["PUT", `${TASK}/items/2`, { verdict: "pass", choice: 2 }],
      ["PUT", `${TASK}/items/3`, { verdict: "deny" }],
      ["POST", `${TASK}/verdict`, { verdict: "deny", comment: "", unexplained: true }],
    ])
  })

  test("the last review ended goes back to the chat, where the toast's button takes it back, not Ctrl+Z", async () => {
    const { setup, fake, toast } = await screen()
    await using _ = setup
    fake.review.waiting[CHAT] = fake.review.waiting[CHAT]!.slice(1)
    openReview(setup.dialog, { sessionID: CHAT, task: TASK, list: [TASK] })
    await setup.frame((frame) => frame.includes("to go"))
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      ["p", "Comment on the whole review"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      await setup.frame((frame) => frame.includes(next))
    }
    setup.app.mockInput.pressEnter()
    await until(() => toast()?.message.startsWith("Passed") === true, 5_000)
    // In the chat Ctrl+Z is the terminal's (it suspends the TUI): the toast names no key, its button takes it back.
    expect(toast()?.message).not.toContain("Ctrl+Z")
    expect(toast()?.action?.label).toBe("Take back")
    await setup.frame((frame) => !frame.includes("answered"))
    // The round as CPP keeps it after the take-back: open again, with the whole comment given.
    fake.review.reviews[TASK] = review({
      rounds: fake.review.reviews[TASK]!.rounds.map((round) => ({ ...round, comment: "Kept words." })),
    })
    toast()!.action!.run()
    await until(() => writes(fake).some(([, path]) => path.endsWith("/undo")), 5_000)
    expect(writes(fake).at(-1)).toEqual(["POST", `${TASK}/undo`, { round: 1 }])
    await setup.frame((frame) => frame.includes("Draw the counter on the badge card") && frame.includes("to go"))
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      ["p", "Comment on the whole review"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      await setup.frame((frame) => frame.includes(next))
    }
    await setup.frame((frame) => frame.includes("Comment on the whole review") && frame.includes("Kept words."))
  })

  test("ended and gone on to the next review, Ctrl+Z takes the end back and shows it again", async () => {
    const { setup, fake, toast } = await screen()
    await using _ = setup
    fake.review.reviews[OTHER] = review({ task: { id: OTHER, title: "Spec for approval", state: "review" } })
    await setup.frame((frame) => frame.includes("Review 2 waiting"))
    setup.dispatch("pacer.review.open")
    await setup.frame((frame) => frame.includes("Review 1 of 2") && frame.includes("to go"))
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      ["p", "Comment on the whole review"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      await setup.frame((frame) => frame.includes(next))
    }
    setup.app.mockInput.pressEnter()
    // Said over the strip, not as a toast: that would cover the next review's answer buttons.
    const next = await setup.frame((frame) => frame.includes("Review 2 of 2") && frame.includes("Ctrl+Z takes it back"))
    expect(next).toContain("Passed: Draw the counter on")
    expect(next).toContain("Pass P")
    expect(toast()).toBeNull()
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await until(() => writes(fake).at(-1)?.[1] === `${TASK}/undo`, 5_000, "the end taken back")
    await setup.frame((frame) => frame.includes("Review 1 of 2"))
  })

  test("a decision is answered by its options: Send back, Dismiss and Take option 1, then the option taken lit", async () => {
    const { setup } = await opened()
    await using _ = setup
    const header = (frame: string) => frame.split("\n").find((row) => row.includes("Review 1 of 2"))!
    setup.app.mockInput.pressKey("p")
    const asked = await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    expect(asked).toContain("The large one reads from a metre away.")
    expect(header(asked)).toContain("Send back D")
    expect(header(asked)).toContain("Dismiss X")
    expect(header(asked)).toContain("Take option 1 P")
    expect(header(asked)).toContain("Draw the counter on the badge card")
    expect(header(asked)).not.toContain("Pass P")
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("Result · after.png"))
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    setup.app.mockInput.pressKey("2")
    await setup.frame((frame) => frame.includes("The counter is drawn."))
    setup.app.mockInput.pressArrow("left")
    const taken = await setup.frame((frame) => frame.includes("✓ Option 2 taken"))
    expect(header(taken)).not.toContain("Take option")
  })

  test("a decision's options are taken by their number keys, named in the key line, and by a click on one", async () => {
    for (const [width, height, taken] of [
      [127, 48, "✓ Option 2 taken"],
      [80, 24, "✓ Option 2"],
    ] as const) {
      const { setup, fake } = await screen({ width, height })
      await using _ = setup
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame((frame) => frame.includes("to go"))
      setup.app.mockInput.pressArrow("right")
      const asked = await setup.frame((frame) => frame.includes("Which size should the counter be?"))
      const rows = asked.split("\n")
      expect(rows.findLast((row) => row.trim().length > 0)).toContain("1 2  option")
      const y = rows.findIndex((row) => row.includes("2. Small"))
      await setup.app.mockMouse.click(rows[y]!.indexOf("2. Small") + 1, y)
      await until(
        () =>
          writes(fake).some(
            ([, path, body]) => path.endsWith("/items/2") && (body as { choice?: number }).choice === 2,
          ),
        5_000,
      )
      expect(writes(fake).at(-1)).toEqual(["PUT", `${TASK}/items/2`, { verdict: "pass", choice: 2 }])
      setup.app.mockInput.pressArrow("left")
      const back = await setup.frame(
        (frame) => frame.includes("Which size should the counter be?") && frame.includes(taken),
      )
      expect(back.split("\n").find((row) => row.includes("Review 1 of 2"))).toContain(taken)
    }
  })

  test("the strip and the comment box name an item by the board's number, the count its place in the round", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const first = fake.review.reviews[TASK]!.rounds[0]!
    // Numbers as a later round has them: items 1 and 2 passed before, these went on.
    fake.review.reviews[TASK] = review({
      rounds: [{ ...first, items: first.items.map((one) => ({ ...one, n: one.n + 2 })), notes: [] }],
    })
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    const frame = await setup.frame((frame) => barOf(frame).counts(1, 3))
    expect(frame).toContain("Comment on picture 3")
    expect(barOf(frame).places.map((one) => one.n)).toEqual([3, 4, 5])
    setup.app.mockInput.pressArrow("right")
    const next = await setup.frame((frame) => barOf(frame).counts(2, 3))
    expect(next).toContain("Comment on decision 4")
  })

  test("a decision's buttons show whole at 191 and 80 columns, shortened at 80", async () => {
    for (const [width, height, words] of [
      [191, 48, ["Send back D", "Dismiss X", "Take option 1 P", "Draw the counter on the badge card"]],
      [80, 24, ["↩ D", "– X", "Option 1 P"]],
    ] as const) {
      const { setup } = await screen({ width, height })
      await using _ = setup
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame((frame) => frame.includes("to go"))
      setup.app.mockInput.pressKey("p")
      const frame = await setup.frame((frame) => frame.includes("Which size should the counter be?"))
      const header = frame.split("\n").find((row) => row.includes("Review 1 of 2"))!
      for (const word of words) expect(header).toContain(word)
    }
  })

  test("the end names what Enter sends before it is pressed", async () => {
    const { setup } = await opened()
    await using _ = setup
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      ["d", "Enter  denies it (1 of 3 denied)"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      await setup.frame((frame) => frame.includes(next))
    }
    setup.app.mockInput.pressEscape()
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Enter  passes it"))
  })

  test("C opens the item's comment: what is typed there answers nothing, and Esc keeps it without closing", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("c")
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
    await setup.app.mockInput.typeText("pass deny dismiss")
    setup.app.mockInput.pressEscape()
    await until(() => writes(fake).length === 1, 5_000)
    const [method, path, body] = writes(fake)[0]!
    expect(method).toBe("PUT")
    expect(path).toMatch(new RegExp(`^${TASK}/notes/[0-9a-z]{12}$`))
    expect(body).toEqual({ item: 1, pane: "item", text: "pass deny dismiss" })
    const frame = await setup.frame((frame) => frame.includes("pass deny dismiss") && frame.includes("to go"))
    expect(frame).toContain("Draw the counter on the badge card")
  })

  test("Ctrl+X Shift+R opens the chat's newest review", async () => {
    const { setup } = await screen()
    await using _ = setup
    await setup.frame((frame) => frame.includes("Review 2 waiting"))
    setup.dispatch("pacer.review.open")
    const frame = await setup.frame((frame) => frame.includes("Review 1 of 2"))
    expect(frame).toContain("Draw the counter on the badge card")
  })

  test("the newest review comes first: down goes on to the older one, up back to the newer, and an end to the older", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const [round] = review().rounds
    const ages = { oldest: 26, middle: 3, newest: 1 }
    fake.review.waiting[CHAT] = Object.entries(ages).map(([id, hours]) => {
      fake.review.reviews[id] = review({
        task: { id, title: `The ${id} one`, state: "review" },
        rounds: [{ ...round!, items: [round!.items[2]!], notes: [] }],
      })
      return { task: { id, title: `The ${id} one` }, round: 1, since: NOW - hours * 3_600_000, items: 1, waiting: 1 }
    })
    const list = await setup.frame((frame) => frame.includes("Review 3 waiting"))
    expect(list.match(/The (?:oldest|middle|newest) one/g)).toEqual([
      "The newest one",
      "The middle one",
      "The oldest one",
    ])
    setup.dispatch("pacer.review.open")
    await setup.frame((frame) => frame.includes("Review 1 of 3") && frame.includes("The newest one"))
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Review 2 of 3") && frame.includes("The middle one"))
    setup.app.mockInput.pressArrow("up")
    await setup.frame((frame) => frame.includes("Review 1 of 3") && frame.includes("The newest one"))
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Review 2 of 3") && frame.includes("What you think of this text"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Comment on the whole review"))
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Review 3 of 3") && frame.includes("The oldest one"))
  })

  test("a review that can't be read ahead is not asked for again after every step, only once a while has passed", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    await setup.frame((frame) => frame.includes("Review 2 waiting"))
    const asked = (path: string) => fake.calls.filter((call) => call.path.endsWith(path)).length
    // CPP knows no review of OTHER.
    await until(() => asked(`/review/task/${OTHER}`) === 1, 5_000, "the first read ahead")
    const step = async (wait: number) => {
      const lists = asked("/review/waiting")
      setup.emit({ type: "session.step.ended", data: { sessionID: CHAT } })
      await until(
        () => {
          setup.clock.advance(wait)
          return asked("/review/waiting") > lists
        },
        5_000,
        "the list read again",
      )
      await setup.app.renderOnce()
    }
    for (let n = 0; n < 5; n++) await step(AFTER_STEP_MS)
    expect(asked(`/review/task/${OTHER}`)).toBe(1)
    await step(AHEAD_AGAIN_MS)
    await until(() => asked(`/review/task/${OTHER}`) === 2, 5_000, "the read ahead tried again")
  })

  test("opened again, a review shows what CLIProxyPacer keeps now: a note made elsewhere and a round handed in since", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => !frame.includes("to go"))
    const first = fake.review.reviews[TASK]!.rounds[0]!
    fake.review.reviews[TASK] = review({
      rounds: [{ ...first, notes: [...first.notes, { id: "n2", item: 1, pane: "result", text: "keep it here" }] }],
    })
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("keep it here"))
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => !frame.includes("to go"))
    fake.review.reviews[TASK] = review({
      rounds: [
        { ...first, verdict: "deny" },
        {
          round: 2,
          opened: NOW - 60_000,
          by: "floris's lead",
          items: [{ ...first.items[0]!, n: 4, name: "after3.png", comment: "The counter at 80%." }],
          notes: [],
        },
      ],
    })
    openReview(setup.dialog, { sessionID: CHAT, task: TASK, round: 2 })
    await setup.frame((frame) => frame.includes("after3.png") && frame.includes("The counter at 80%."))
  })

  test("an answer CLIProxyPacer refuses is put back, and says why", async () => {
    const { setup, fake, toast } = await opened()
    await using _ = setup
    fake.review.refuse = "This key is mapped to no person."
    setup.app.mockInput.pressKey("p")
    // On the screen itself, in the strip's place, where the answer was given, while the answer is put back; the next
    // move shows the strip again. No toast besides: one over the screen would cover its answer buttons.
    await setup.frame((frame) => frame.includes("Not saved: This key is mapped to no person."))
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("to go") && frame.includes("after.png  sent by"))
    fake.review.refuse = undefined
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("1 answered") && barOf(frame).signs(1)?.answer === "✓")
    fake.review.refuse = "CLIProxyPacer is restarting."
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("Result · after.png"))
    setup.app.mockInput.pressKey("d")
    await setup.frame((frame) => frame.includes("Not saved: CLIProxyPacer is restarting."))
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("1 answered") && barOf(frame).signs(1)?.answer === "✓")
    expect(toast()?.message ?? "").not.toContain("Not saved")
  })

  // Workspace task d930g1095e70: one whose pixels were short closed the whole program.
  test("a picture whose file is damaged says so in its place, and its item is answered like any other", async () => {
    // The first is found when it is decoded, the second, sound but for its pixels, only when they are drawn.
    for (const bytes of [PNG.slice(0, PNG.length >> 1), shortPicture(1200, 800)])
      for (const tmux of [true, false]) {
        const { setup, fake } = await screen({ tmux })
        await using _ = setup
        fake.review.files["a".repeat(64)] = bytes as Uint8Array<ArrayBuffer>
        openReview(setup.dialog, { sessionID: CHAT, task: TASK })
        // In the panel, and in few columns on its small copy in the strip.
        const frame = await setup.frame(
          (frame) => frame.includes("This picture can't be shown: its file is damaged.") && / Damaged /.test(frame),
        )
        expect(frame).toContain("Compared with · before.png")
        setup.app.mockInput.pressKey("d")
        await setup.frame((frame) => frame.includes("Which size should the counter be?"))
        await until(() => writes(fake).length === 1, 5_000)
        expect(writes(fake)).toEqual([["PUT", `${TASK}/items/1`, { verdict: "deny" }]])
      }
  })

  // Started in a tmux session nobody was attached to: the pictures drawn as blocks were gone, and no sharp ones came.
  test("once tmux names a terminal that shows them, the pictures on the screen turn sharp by themselves", async () => {
    const { setup, images } = await opened({ later: "ghostty 1.4.0" })
    await using _ = setup
    const sharp = (frame: string) => frame.split("\u{10EEEE}").length - 1
    const before = await setup.frame((frame) => /[▀▄█]{20}/.test(frame))
    expect(sharp(before)).toBe(0)
    expect(images!.sent).toEqual([])
    images!.renderer.emit("focus")
    // Both panes' pictures, 61 × 38 cells each but for the words over them, and the strip's.
    await setup.frame((frame) => sharp(frame) > 2 * 61 * 35)
    expect(transmitted(images!.sent).length).toBeGreaterThanOrEqual(3)
  })

  test("80 × 24 still shows every control, one pane at a time; smaller asks for a larger window", async () => {
    const small = await screen({ width: 80, height: 24 })
    {
      await using _ = small.setup
      openReview(small.setup.dialog, { sessionID: CHAT, task: TASK })
      const frame = await small.setup.frame((frame) => frame.includes("to go"))
      expect(frame).toContain("✕ D")
      expect(frame).toContain("✓ P")
      expect(frame).toContain("Result · after.png 1200×800 F")
      expect(frame).not.toContain("Compared with")
      expect(frame).toContain("Esc  back")
      small.setup.app.mockInput.pressKey("f")
      const compared = await small.setup.frame((frame) => frame.includes("Compared with"))
      expect(compared).not.toContain("Result ·")
      small.setup.app.mockInput.pressKey("f")
      await small.setup.frame((frame) => frame.includes("Result ·") && !frame.includes("Compared with"))
    }
    const tiny = await screen({ width: 79, height: 24 })
    await using _ = tiny.setup
    openReview(tiny.setup.dialog, { sessionID: CHAT, task: TASK })
    await tiny.setup.frame((frame) => frame.includes("Make the window at least 80 × 24 to review"))
  })
})

// Workspace task jjzyr1tdtp4q: until 23 Dec 2026 a blind round's words stood in the box for the person's own comment.
describe("what a round says to the person", () => {
  const BLIND = "Blind: a job has judged this round already. Give your verdict first; its answer shows after yours."
  /** The review, its round saying `notice`, or with the words in its comment as an older CLIProxyPacer has them. */
  const saying = (extra: { notice?: string; comment?: string }) =>
    review({ rounds: review().rounds.map((round) => ({ ...round, ...extra })) })
  const show = async (size: { width?: number; height?: number }, read: PacerReview) => {
    const made = await screen(size)
    made.fake.review.reviews[TASK] = read
    openReview(made.setup.dialog, { sessionID: CHAT, task: TASK })
    const frame = await made.setup.frame((frame) => frame.includes("to go") && frame.includes("make this bold"))
    return { ...made, frame }
  }
  const rowOf = (frame: string, words: string) => frame.split("\n").findIndex((row) => row.includes(words))
  const toEnd = async (setup: Awaited<ReturnType<typeof screen>>["setup"], each: (frame: string) => void) => {
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      ["p", "Comment on the whole review"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      each(await setup.frame((frame) => frame.includes(next)))
    }
  }

  test("it stands over the first item before any answer, over every other too, and never in his box", async () => {
    const plain = await show({}, saying({}))
    const place = rowOf(plain.frame, "Result · after.png")
    expect(plain.frame).not.toContain("Blind")
    await plain.setup[Symbol.asyncDispose]()

    const { setup, fake, frame } = await show({}, saying({ notice: BLIND }))
    await using _ = setup
    const over = (frame: string) => expect(rowOf(frame, BLIND)).toBe(rowOf(frame, "Review 1 of 2") + 1)
    over(frame)
    // The picture stands where it stood without it.
    expect(rowOf(frame, "Result · after.png")).toBe(place)
    await toEnd(setup, (frame) => {
      over(frame)
      expect(frame.split("Blind")).toHaveLength(2)
    })
    setup.app.mockInput.pressEnter()
    await until(() => writes(fake).some(([, path]) => path.endsWith("/verdict")), 5_000)
    expect(writes(fake).at(-1)).toEqual(["POST", `${TASK}/verdict`, { verdict: "pass", comment: "" }])
  })

  test("in a narrow and low window it wraps, whole, and every control still shows", async () => {
    const { setup, frame } = await show({ width: 80, height: 24 }, saying({ notice: BLIND }))
    await using _ = setup
    // The full dialog leaves the first column to what is behind it.
    const rows = frame.split("\n").map((row) => row.slice(1).trim())
    const first = rows.indexOf("Blind: a job has judged this round already. Give your verdict first; its")
    expect(first).toBe(rowOf(frame, "Review 1 of 2") + 1)
    expect(rows[first + 1]).toBe("answer shows after yours.")
    for (const word of ["✕ D", "✓ P", "Result · after.png", "Comment on picture 1", "Esc  back"])
      expect(frame).toContain(word)
  })

  test("it goes once CLIProxyPacer sends it no more", async () => {
    const { setup, fake } = await show({}, saying({ notice: BLIND }))
    await using _ = setup
    fake.review.reviews[TASK] = saying({})
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => !frame.includes("to go"))
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("to go") && !frame.includes("Blind"))
  })

  test("from an older CLIProxyPacer, which has the words in the comment, all stays as it was", async () => {
    const { setup, frame } = await show({}, saying({ comment: BLIND }))
    await using _ = setup
    expect(frame).not.toContain("Blind")
    await toEnd(setup, () => {})
    await setup.frame((frame) => rowOf(frame, "your verdict first") > rowOf(frame, "Comment on the whole review"))
  })
})

// Workspace task d930g1095e70, his words of 24 Dec 2026: "I can't pass anything, or move to a new item". A click on the
// picture had begun an outline, and until Esc no answer and no arrow did anything.
describe("whatever is in hand, an answer and a move do what they say", () => {
  const THREE = [
    [36, 13],
    [50, 13],
    [43, 21],
  ] as const
  type Setup = Awaited<ReturnType<typeof screen>>["setup"]
  const outline = async (setup: Setup, points: readonly (readonly [number, number])[]) => {
    for (const [column, row] of points) await setup.app.mockMouse.click(...cell(column, row))
    await setup.frame((frame) => frame.includes("Backspace  a point back"))
  }
  /** A click on the first of `words` on the screen. */
  const press = async (setup: Setup, words: string) => {
    const rows = setup.app.captureCharFrame().split("\n")
    const row = rows.findIndex((line) => line.includes(words))
    expect(row, words).toBeGreaterThan(-1)
    await setup.app.mockMouse.click(columnOf(rows[row]!, words) + 1, row)
  }
  const tile = async (setup: Setup, n: number) => {
    const place = barOf(setup.app.captureCharFrame()).places.find((one) => one.n === n)!
    await setup.app.mockMouse.click(place.left + 3, place.top + 1)
  }
  const answers = (fake: ReturnType<typeof pacerFake>) =>
    writes(fake).flatMap(([, path, body]) =>
      path.includes("/items/") ? [[Number(path.split("/").at(-1)), (body as { verdict: string | null }).verdict]] : [],
    )
  const typing = (setup: Setup) => until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000, "the box open")
  const DROPPED = "Outline dropped. Ctrl+Z brings it back."
  const toEnd = async (setup: Setup, last = "d") => {
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      [last, "hole review"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      await setup.frame((frame) => frame.includes(next))
    }
    await typing(setup)
  }

  for (const points of [1, 2, 3])
    for (const [key, verdict] of [
      ["p", "pass"],
      ["d", "deny"],
      ["x", "dismiss"],
    ] as const)
      test(`${key.toUpperCase()} with an outline of ${points} points drawn answers the item and keeps no note`, async () => {
        const { setup, fake } = await opened()
        await using _ = setup
        await outline(setup, THREE.slice(0, points))
        setup.app.mockInput.pressKey(key)
        const frame = await setup.frame((frame) => frame.includes("Which size should the counter be?"))
        await until(() => writes(fake).length > 0, 5_000)
        expect(answers(fake)).toEqual([[1, verdict]])
        expect(noteWrites(fake)).toEqual([])
        expect(frame.includes(DROPPED)).toBe(points === 3)
      })

  test("so do the header's buttons, the arrows and the small pictures", async () => {
    for (const [act, shows] of [
      [(setup: Setup) => press(setup, " Pass P "), "Which size should the counter be?"],
      [(setup: Setup) => press(setup, " Deny D "), "Which size should the counter be?"],
      [async (setup: Setup) => setup.app.mockInput.pressArrow("right"), "Which size should the counter be?"],
      [(setup: Setup) => tile(setup, 3), "The counter is drawn."],
      [async (setup: Setup) => setup.app.mockInput.pressArrow("down"), "Review 2 of 2"],
    ] as const) {
      const { setup, fake } = await screen()
      await using _ = setup
      fake.review.reviews[OTHER] = review({ task: { id: OTHER, title: "Spec for approval", state: "review" } })
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame((frame) => frame.includes("1 Main · make this bold"))
      await outline(setup, THREE)
      await act(setup)
      await setup.frame((frame) => frame.includes(shows) && frame.includes(DROPPED))
      expect(noteWrites(fake)).toEqual([])
    }
  })

  test("an arrow with nowhere to go drops the outline too, so the screen is as before", async () => {
    const { setup } = await opened()
    await using _ = setup
    await outline(setup, THREE.slice(0, 1))
    setup.app.mockInput.pressArrow("left")
    const frame = await setup.frame((frame) => frame.includes("Click  outline"))
    expect(frame).toContain("Result · after.png")
    expect(frame).not.toContain(DROPPED)
  })

  test("Ctrl+Z brings a dropped outline back on its item with the answer taken back, and Enter keeps it then", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await outline(setup, THREE)
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes(DROPPED))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    const back = await setup.frame((frame) => frame.includes("Backspace  a point back"))
    expect(back).toContain("Result · after.png")
    expect(back).toContain("3 to go")
    expect(back).not.toContain(DROPPED)
    await until(() => answers(fake).length === 2, 5_000)
    expect(answers(fake)).toEqual([
      [1, "pass"],
      [1, null],
    ])
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect((noteWrites(fake)[0]![2] as { points: unknown }).points).toEqual([
      [718, 173],
      [993, 173],
      [856, 503],
    ])
  })

  test("Ctrl+Z after a move brings the outline back too; on another review it first shows the one it was on", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    fake.review.reviews[OTHER] = review({ task: { id: OTHER, title: "Spec for approval", state: "review" } })
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("1 Main · make this bold"))
    await outline(setup, THREE)
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => frame.includes(DROPPED))
    // Said until the next move, answer or drawing.
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => frame.includes("The counter is drawn.") && !frame.includes(DROPPED))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await setup.frame((frame) => frame.includes("Result · after.png") && frame.includes("Backspace  a point back"))
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Review 2 of 2") && frame.includes(DROPPED))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await setup.frame((frame) => frame.includes("Review 1 of 2") && frame.includes(DROPPED))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await setup.frame((frame) => frame.includes("Backspace  a point back"))
    expect(writes(fake)).toEqual([])
  })

  test("Ctrl+Z while an outline is drawn takes its last point back, not the answer before it", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("make this bold"))
    await outline(setup, [...THREE, [36, 21]])
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await Bun.sleep(20)
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect((noteWrites(fake)[0]![2] as { points: unknown[] }).points).toHaveLength(3)
    expect(answers(fake)).toEqual([[1, "pass"]])
  })

  test("the last item answered over an outline: Ctrl+Z in the end's box takes typed words first, then brings it back", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const first = review().rounds[0]!
    fake.review.reviews[TASK] = review({ rounds: [{ ...first, items: first.items.slice(0, 1) }] })
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("1 Main · make this bold"))
    await outline(setup, [
      [36, 18],
      [50, 18],
      [43, 24],
    ])
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Comment on the whole review") && frame.includes(DROPPED))
    await typing(setup)
    await setup.app.mockInput.typeText("w")
    await setup.frame((frame) => /│w\s/.test(frame))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await setup.frame((frame) => !/│w\s/.test(frame))
    expect(answers(fake)).toEqual([[1, "pass"]])
    setup.app.mockInput.pressKey("z", { ctrl: true })
    const back = await setup.frame((frame) => frame.includes("Backspace  a point back"))
    expect(back).not.toContain("1 answered")
    expect(back).toContain("Comment on picture 1")
  })

  test("N's grid keeps its digits and arrows, and P answers there", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("n")
    await setup.frame((frame) => frame.includes("1–9  narrow"))
    setup.app.mockInput.pressKey("5")
    setup.app.mockInput.pressArrow("right")
    await Bun.sleep(20)
    expect(setup.app.captureCharFrame()).toContain("1–9  narrow")
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    await until(() => writes(fake).length > 0, 5_000)
    expect(writes(fake)).toEqual([["PUT", `${TASK}/items/1`, { verdict: "pass" }]])
  })

  test("a text's lines by keys keep their arrows, and D answers there", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await tile(setup, 3)
    await setup.frame((frame) => frame.includes("The counter is drawn."))
    setup.app.mockInput.pressKey("n")
    await setup.frame((frame) => frame.includes("Shift ↓  stretch"))
    setup.app.mockInput.pressArrow("down")
    await Bun.sleep(20)
    expect(setup.app.captureCharFrame()).toContain("Shift ↓  stretch")
    setup.app.mockInput.pressKey("d")
    await until(() => writes(fake).length > 0, 5_000)
    expect(writes(fake)).toEqual([["PUT", `${TASK}/items/3`, { verdict: "deny" }]])
  })

  test("a box just drawn stays selected, and P answers the item with the box kept", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
    await setup.frame((frame) => frame.includes("Del  remove"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    await until(() => writes(fake).length === 2, 5_000)
    expect(noteWrites(fake)).toHaveLength(1)
    expect(answers(fake)).toEqual([[1, "pass"]])
  })

  test("in the end's box Deny and Pass change the item on show: the end's line says the new outcome, the words stay", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await toEnd(setup)
    await setup.app.mockInput.typeText("good pd x")
    expect(answers(fake)).toHaveLength(3)
    await setup.frame((frame) => frame.includes("Enter  denies it (1 of 3 denied)"))
    await press(setup, " Pass P ")
    await setup.frame((frame) => frame.includes("Enter  passes it") && frame.includes("good pd x"))
    await typing(setup)
    await press(setup, " Deny D ")
    await setup.frame((frame) => frame.includes("Enter  denies it") && frame.includes("good pd x"))
    await typing(setup)
    await press(setup, " Pass P ")
    await setup.frame((frame) => frame.includes("Enter  passes it"))
    await typing(setup)
    setup.app.mockInput.pressEnter()
    await until(() => writes(fake).some(([, path]) => path.endsWith("/verdict")), 5_000)
    expect(writes(fake).at(-1)).toEqual(["POST", `${TASK}/verdict`, { verdict: "pass", comment: "good pd x" }])
  })

  test("in the end's box a small picture shows its item with its own comment; Enter then asks for the end again", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await toEnd(setup)
    await setup.app.mockInput.typeText("nearly")
    await tile(setup, 1)
    await setup.frame(
      (frame) =>
        frame.includes("Result · after.png") &&
        frame.includes("Comment on picture 1") &&
        frame.includes("Enter  end the review"),
    )
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Enter  denies it") && frame.includes("nearly"))
    // Kept by CLIProxyPacer as typed too: closing the screen here loses nothing.
    expect(writes(fake).at(-1)).toEqual(["PUT", `${TASK}/comment`, { text: "nearly" }])
  })

  test("✕ with words typed closes the screen and keeps them, for the item and for the whole review", async () => {
    for (const whole of [false, true]) {
      const { setup, fake } = await opened()
      await using _ = setup
      if (whole) await toEnd(setup)
      if (!whole) {
        setup.app.mockInput.pressKey("c")
        await typing(setup)
      }
      await setup.app.mockInput.typeText("too dark")
      await press(setup, " ✕ ")
      await setup.frame((frame) => !frame.includes("to go"))
      await until(() => (writes(fake).at(-1)?.[2] as { text?: string } | undefined)?.text === "too dark", 5_000)
      if (whole) expect(writes(fake).at(-1)).toEqual(["PUT", `${TASK}/comment`, { text: "too dark" }])
      if (!whole) expect(noteWrites(fake)).toHaveLength(1)
    }
  })

  test("in an item's comment Pass keeps the words and answers the item", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("c")
    await typing(setup)
    await setup.app.mockInput.typeText("too dark")
    await press(setup, " Pass P ")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    await until(() => writes(fake).length === 2, 5_000)
    expect(noteWrites(fake)[0]![2]).toEqual({ item: 1, pane: "item", text: "too dark" })
    expect(answers(fake)).toEqual([[1, "pass"]])
  })

  test("the pointer passing over the picture leaves a comment open: the letters typed next stay words", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("c")
    await typing(setup)
    await setup.app.mockInput.typeText("too ")
    await setup.app.mockMouse.moveTo(...cell(20, 20))
    await setup.app.mockMouse.moveTo(...cell(24, 22))
    await setup.app.mockInput.typeText("pale")
    await setup.frame((frame) => frame.includes("too pale"))
    expect(writes(fake)).toEqual([])
  })

  test("a refusal goes with the next answer that is taken, on the last item too", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const first = review().rounds[0]!
    fake.review.reviews[TASK] = review({ rounds: [{ ...first, items: first.items.slice(0, 1) }] })
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("1 Main · make this bold"))
    fake.review.refuse = "CLIProxyPacer is restarting."
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Not saved: CLIProxyPacer is restarting."))
    fake.review.refuse = undefined
    await press(setup, " Pass P ")
    await setup.frame((frame) => frame.includes("1 answered") && !frame.includes("Not saved"))
  })

  test("the keys named under an open field can be clicked, as every other", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("c")
    await typing(setup)
    await setup.app.mockInput.typeText("kept")
    await setup.frame((frame) => frame.includes("│kept"))
    await press(setup, " Esc  leave the field")
    await setup.frame((frame) => frame.includes("Click  outline"))
    await until(() => noteWrites(fake).length === 1, 5_000)
  })
})

// Workspace task 6txzfbw12bxg, his words of 24 Dec 2026: "a lot of wasted space at 1280 width [...] especially in the
// bottom left where the item thumbnails are supposed to be".
describe("the room of a round of pictures", () => {
  const pictures = async (
    count: number,
    input: Parameters<typeof screen>[0] = {},
    /** What an item has otherwise than a wide picture. */
    other: (at: number) => Partial<PacerReview["rounds"][number]["items"][number]> = () => ({}),
    /** The item it opens on. */
    on = 1,
  ) => {
    const made = await screen(input)
    const first = review().rounds[0]!
    made.fake.review.reviews[TASK] = review({
      rounds: [
        {
          ...first,
          items: Array.from({ length: count }, (_, at) => ({
            ...first.items[0]!,
            n: at + 1,
            name: `view-${at + 1}.png`,
            ...other(at),
          })),
        },
      ],
    })
    openReview(made.setup.dialog, { sessionID: CHAT, task: TASK })
    const frame = await made.setup.frame(
      (frame) => frame.includes(` view-${on}.png `) && (on > 1 || frame.includes("make this bold")),
    )
    return { ...made, frame }
  }
  const rowOf = (frame: string, words: string) => frame.split("\n").findIndex((row) => row.includes(words))
  /** Where the panel ends and the small pictures stand. */
  const barAt = (frame: string) => {
    const { panel, places, frames } = barOf(frame)
    return { panel, places, frames }
  }
  const SHAPES = [
    {},
    { file: { sha256: "a".repeat(64), mime: "image/png", width: 675, height: 900 } },
    { file: { sha256: "a".repeat(64), mime: "image/png", width: 1080, height: 2340 }, compare: undefined },
    { kind: "decision" as const, file: undefined, compare: undefined, question: "Which?", options: ["Large", "Small"] },
    {},
    { kind: "text" as const, file: { sha256: "c".repeat(64), mime: "text/markdown", lines: 3 }, compare: undefined },
    // Its size isn't known.
    { file: { sha256: "a".repeat(64), mime: "image/png" }, compare: undefined },
    {},
  ]

  // The owner, 25 Dec 2026 (workspace task 9z7bppq68wdy): the thumbnails are "wait too big as well, it should just look similar
  // to how the older review view from the web version looked".
  for (const [width, height, count, places] of [
    [127, 48, 1, 1],
    [127, 48, 3, 3],
    [127, 48, 12, 6],
    [127, 48, 30, 6],
    [127, 48, 120, 5],
    [80, 24, 12, 3],
    [80, 24, 120, 2],
    [191, 48, 12, 10],
  ] as const)
    test(`${count} items at ${width} × ${height}: five rows under the panel, the count whole, small pictures, the comment`, async () => {
      const { setup, images } = await pictures(
        count,
        { width, height },
        (at) => (at === 0 ? {} : { verdict: "pass" as const }),
        1,
      )
      await using _ = setup
      await setup.settle()
      const frame = setup.app.captureCharFrame()
      const rows = frame.split("\n")
      const bar = barOf(frame)
      expect(rows.findLastIndex((row) => row.includes("← →"))).toBe(bar.panel + 6)
      expect(bar.panel).toBe(height - 7)
      expect(bar.counts(1, count)).toBe(true)
      expect(bar.bar[0]).toContain("view-1.png")
      expect(bar.places.map((one) => one.n)).toEqual(Array.from({ length: places }, (_, at) => at + 1))
      expect(bar.frames.map((one) => one.left - bar.frames[0]!.left)).toEqual(
        Array.from({ length: places }, (_, at) => at * 9),
      )
      // Two fifths of the columns, to the right edge, and nothing on another part.
      expect(bar.comment).toBeGreaterThanOrEqual(bar.frames.at(-1)!.left + 8 + 2)
      expect(rows.slice(bar.panel + 2, bar.panel + 6).every((row) => /[┐│┘] ?$/.test(row))).toBe(true)
      expect(count === 1 || bar.signs(2)?.answer === "✓").toBe(true)
      // Each picture's pixels: 8 × 3 cells.
      await until(
        () => transmitted(images!.sent).filter((one) => one.keys.s === "80" && one.keys.v === "63").length >= places,
        5_000,
      )
      if (count === 1) return
      setup.app.mockInput.pressArrow("left")
      for (let n = 1; n < count; n++) setup.app.mockInput.pressArrow("right")
      const end = barOf(await setup.frame((frame) => barOf(frame).counts(count, count)))
      expect({ panel: end.panel, frames: end.frames }).toEqual({ panel: bar.panel, frames: bar.frames })
    })

  test("a small picture fills its place but for a clear edge, whose ground is bright on the one on show alone", async () => {
    const { setup, images } = await pictures(3)
    await using _ = setup
    const small = () => transmitted(images!.sent).filter((one) => one.keys.s === "80")
    await until(() => small().length === 3, 5_000)
    for (const one of small()) {
      const clear = (x: number, y: number) => one.rgba[(y * 80 + x) * 4 + 3] === 0
      for (const [x, y] of [
        [0, 0],
        [2, 30],
        [40, 2],
        [77, 30],
        [40, 60],
      ] as const)
        expect(clear(x, y)).toBe(true)
      for (const [x, y] of [
        [3, 3],
        [76, 3],
        [3, 59],
        [76, 59],
        [40, 30],
      ] as const)
        expect(clear(x, y)).toBe(false)
    }
    const ground = () => {
      const { places } = barOf(setup.app.captureCharFrame())
      const lines = setup.app.captureSpans().lines
      return places.map(({ left, top }) => {
        let column = 0
        const span = lines[top]!.spans.find((span) => (column += span.width) > left + 2)!
        return span.bg.toInts().join()
      })
    }
    const [first, second, third] = ground()
    expect(second).toBe(third!)
    expect(first).not.toBe(second!)
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => barOf(frame).counts(2, 3))
    expect(ground()).toEqual([second!, first!, third!])
  })

  test("the signs stand on the small picture: its number, its answer, how many notes are on show", async () => {
    const { setup } = await pictures(3)
    await using _ = setup
    await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
    await setup.frame((frame) => barOf(frame).signs(1)?.notes === "2")
    setup.app.mockInput.pressEscape()
    setup.app.mockInput.pressKey("d")
    const frame = await setup.frame((frame) => barOf(frame).counts(2, 3) && frame.includes("1 answered"))
    expect(barOf(frame).signs(1)).toEqual({ answer: "✕", notes: "2" })
    // Without the agents' notes, his alone.
    setup.app.mockInput.pressKey("a")
    await setup.frame((frame) => barOf(frame).signs(1)?.notes === "1")
    expect(barOf(frame).signs(2)).toEqual({ answer: undefined, notes: undefined })
    expect(frame).toContain("2 to go")
  })

  test("the signs of a round its reviewer went over: his softer, both once the person answered, a decision's option", async () => {
    const by = "Item reviewer, a job"
    const { setup, frame } = await pictures(4, {}, (at) =>
      at === 0
        ? { judged: { answer: "deny", by } }
        : at === 1
          ? { verdict: "pass", judged: { answer: "deny", by } }
          : at === 2
            ? { ...SHAPES[3]!, verdict: "pass", choice: 2 }
            : {},
    )
    await using _ = setup
    expect(barOf(frame).bar[0]).toContain("view-1.png  Denied by Item reviewer, a job")
    expect([1, 2, 3, 4].map((n) => barOf(frame).signs(n)?.answer)).toEqual(["✕", "✓✕", "2", undefined])
    // His own stands on its colour, the reviewer's is written in it.
    const row = setup.app.captureSpans().lines[barOf(frame).panel + 1 + 3]!
    const of = (text: string) =>
      row.spans
        .filter((span) => span.text.includes(text))
        .map((span) => span.fg.toInts().join() + "/" + span.bg.toInts().join())
    expect(new Set(of("✕")).size).toBe(1)
    expect(of("✓")[0]).not.toBe(of("✕")[0])
  })

  test("before the first answer the count's words say what the round holds", async () => {
    const { setup, frame } = await pictures(3, {}, (at) => (at === 0 ? {} : SHAPES[3]!))
    await using _ = setup
    expect(barOf(frame).bar[3]).toMatch(/^ +1 picture /)
    expect(barOf(frame).bar[4]).toMatch(/^ +2 decisions /)
  })

  for (const [width, height, count] of [
    [127, 48, 1],
    [127, 48, 3],
    [127, 48, 12],
    [127, 48, 30],
    [191, 48, 30],
    [80, 24, 30],
  ] as const)
    test(`${count} items of every kind and shape at ${width} × ${height}: no step changes a place's size or where the row stands`, async () => {
      const { setup, frame } = await pictures(count, { width, height }, (at) => SHAPES[at % SHAPES.length]!)
      await using _ = setup
      const start = barAt(frame)
      expect(start.places[0]).toMatchObject({ n: 1 })
      const parts = (frame: string) => {
        const row = rowOf(frame, "Comment on ")
        return [row, columnOf(frame.split("\n")[row]!, "Comment on ")]
      }
      const at = parts(frame)
      const fit = start.places.length
      let first = 0
      const items = [
        ...Array.from({ length: count - 1 }, (_, n) => n + 1),
        ...Array.from({ length: count - 1 }, (_, n) => count - 2 - n),
      ]
      for (const [step, index] of items.entries()) {
        const right = step < count - 1
        setup.app.mockInput.pressArrow(right ? "right" : "left")
        const shown = await setup.frame((frame) => barOf(frame).counts(index + 1, count))
        // The mark stands on the last place but one, or going back on the second, and the row moves by one.
        const place = right
          ? index === count - 1
            ? fit - 1
            : Math.max(0, fit - 2)
          : index === 0
            ? 0
            : Math.min(1, fit - 2)
        first = Math.max(
          0,
          Math.min(count - fit, right ? Math.max(first, index - place) : Math.min(first, index - place)),
        )
        const now = barAt(shown)
        expect({ step, index, panel: now.panel, frames: now.frames }).toEqual({
          step,
          index,
          panel: start.panel,
          frames: start.frames,
        })
        expect(now.places.map((one) => one.n)).toEqual(start.places.map((_, at) => first + at + 1))
        expect(parts(shown)).toEqual(at)
      }
    })

  // 0.0.167 ended with "undefined is not an object (evaluating 'item.file.width')" on such a step.
  test("where a picture stood a decision, a text or a picture of unknown size can stand after a step, and the screen lives", async () => {
    const kinds = [0, 3, 1, 5, 4, 6, 0]
    const { setup, fake } = await pictures(40, {}, (at) => SHAPES[kinds[at % kinds.length]!]!)
    await using _ = setup
    fake.review.reviews[OTHER] = review({
      task: { id: OTHER, title: "Spec for approval", state: "review" },
      rounds: [{ ...review().rounds[0]!, items: [review().rounds[0]!.items[1]!], notes: [] }],
    })
    for (const n of [
      ...Array.from({ length: 39 }, (_, at) => at + 2),
      ...Array.from({ length: 39 }, (_, at) => 39 - at),
    ]) {
      setup.app.mockInput.pressArrow(n > 1 && barOf(setup.app.captureCharFrame()).counts(n - 1, 40) ? "right" : "left")
      expect(await setup.frame((frame) => barOf(frame).counts(n, 40))).toContain("Comment on")
    }
    // From a picture to a review of a decision alone, and back.
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Spec for approval") && barOf(frame).counts(1, 1))
    setup.app.mockInput.pressArrow("up")
    await setup.frame((frame) => barOf(frame).counts(1, 40) && frame.includes("Result · view-1.png"))
  })

  test("a click on the last place in view moves the row by one, on the first one back; a held key ends at the last item", async () => {
    const { setup } = await pictures(12)
    await using _ = setup
    const numbers = (frame: string) => barAt(frame).places.map((one) => one.n)
    const click = async (n: number) => {
      const one = barAt(setup.app.captureCharFrame()).places.find((place) => place.n === n)!
      await setup.app.mockMouse.click(one.left + 4, one.top + 1)
      return numbers(await setup.frame((frame) => barOf(frame).counts(n, 12)))
    }
    expect(await click(6)).toEqual([2, 3, 4, 5, 6, 7])
    expect(await click(7)).toEqual([3, 4, 5, 6, 7, 8])
    expect(await click(4)).toEqual([3, 4, 5, 6, 7, 8])
    expect(await click(3)).toEqual([2, 3, 4, 5, 6, 7])
    for (let n = 0; n < 30; n++) setup.app.mockInput.pressArrow("right")
    const end = await setup.frame((frame) => barOf(frame).counts(12, 12))
    expect(numbers(end)).toEqual([7, 8, 9, 10, 11, 12])
    expect(end).toContain("‹")
    expect(end).not.toContain("›")
  })

  test("a round opens with its first unanswered item on the last place but one", async () => {
    const { setup, frame } = await pictures(12, {}, (at) => (at < 6 ? { verdict: "pass" as const } : {}), 7)
    await using _ = setup
    expect(barOf(frame).counts(7, 12)).toBe(true)
    expect(barAt(frame).places.map((one) => one.n)).toEqual([3, 4, 5, 6, 7, 8])
  })

  test("a step sends the pixels of no small picture that stays in view, and none comes in empty", async () => {
    // Each of its own size, so that what is sent says whose it is.
    const { setup, images } = await pictures(20)
    await using _ = setup
    const small = () => transmitted(images!.sent).filter((one) => one.keys.s === "80").length
    // The six in view and the six after them.
    await until(() => small() === 12, 5_000)
    for (const [index, sent] of [
      [2, 12],
      [5, 12],
      [6, 13],
      [7, 14],
      [8, 15],
      [12, 19],
      [13, 20],
      [14, 20],
    ] as const) {
      while (!barOf(setup.app.captureCharFrame()).counts(index, 20)) {
        const at = Array.from({ length: 20 }, (_, n) => n + 1).find((n) =>
          barOf(setup.app.captureCharFrame()).counts(n, 20),
        )!
        setup.app.mockInput.pressArrow("right")
        await setup.frame((frame) => barOf(frame).counts(at + 1, 20))
      }
      await until(() => small() >= sent, 5_000)
      await Bun.sleep(30)
      expect([index, small()]).toEqual([index, sent])
    }
  })

  test("items, notes and texts that come while he looks move nothing", async () => {
    const { setup, fake, frame } = await pictures(3)
    await using _ = setup
    const before = barAt(frame)
    const round = fake.review.reviews[TASK]!.rounds[0]!
    const tall = { file: { sha256: "a".repeat(64), mime: "image/png", width: 675, height: 900 } }
    fake.review.reviews[TASK] = review({
      rounds: [
        {
          ...round,
          items: [
            ...round.items,
            ...Array.from({ length: 9 }, (_, at) => ({
              ...round.items[0]!,
              n: at + 4,
              name: `view-${at + 4}.png`,
              ...tall,
            })),
          ],
          notes: [
            ...round.notes,
            { id: "n9", item: 1, pane: "item", text: "One more word on it. ".repeat(20), by: "Main" },
          ],
        },
      ],
    })
    // An answer it has withdrawn makes the screen read the round again.
    fake.review.withdrawn = NOW
    setup.app.mockInput.pressKey("d")
    const after = await setup.frame((frame) => barOf(frame).places.length === 3 && / \d+ \/ 12 /.test(frame))
    expect(barAt(after)).toMatchObject({ panel: before.panel, frames: before.frames })
    // An item withdrawn, and new versions of the others in another shape.
    const now = fake.review.reviews[TASK]!.rounds[0]!
    fake.review.reviews[TASK] = review({
      rounds: [
        {
          ...now,
          items: now.items.filter((one) => one.n !== 2).map((one) => ({ ...one, ...tall, name: `new-${one.n}.png` })),
        },
      ],
    })
    fake.review.withdrawn = NOW + 1
    setup.app.mockInput.pressKey("d")
    const fewer = await setup.frame((frame) => / \d+ \/ 11 /.test(frame) && frame.includes("new-"))
    expect(barAt(fewer)).toMatchObject({ panel: before.panel, frames: before.frames })
  })

  const LONG = `${"The warning light now reads at a glance, and nothing else is lit. ".repeat(7)}Look at the needle last.`

  test("a comment longer than its lines opens over the picture with W or a click and closes again, and nothing moves", async () => {
    const { setup, images, frame } = await pictures(3, {}, (at) =>
      at === 2 ? { comment: "Short." } : { ...SHAPES[at]!, comment: LONG, compareComment: "Before." },
    )
    await using _ = setup
    const still = barAt(frame)
    expect(frame).toMatch(/↓ \d+ more lines/)
    expect(frame).toContain(" W  whole text")
    const short = (frame: string) => /↓ \d+ more lines/.test(frame) && !frame.includes("the needle last")
    const whole = (frame: string) => frame.includes("the needle last") && !frame.includes("more lines")
    for (const n of [1, 2]) {
      const large = await setup.frame((frame) => barOf(frame).counts(n, 3) && short(frame))
      expect(barAt(large)).toEqual(still)
      await setup.settle()
      const sent = transmitted(images!.sent).length
      setup.app.mockInput.pressKey("w")
      const opened = await setup.frame((frame) => whole(frame) && frame.includes(" W  short text"))
      expect(barAt(opened)).toEqual(still)
      // Its ground is as wide as the pane: no strip of the picture shows beside a line of it.
      for (let row = 4; row <= rowOf(opened, "the needle last"); row++)
        expect(opened.split("\n")[row]!.slice(2, 63)).not.toMatch(/\u{10EEEE}/u)
      setup.app.mockInput.pressKey("w")
      const row = rowOf(await setup.frame(short), "more lines")
      await setup.app.mockMouse.click(4, row)
      await setup.frame(whole)
      // A click on the opened words closes them too, and begins no note on the picture under them.
      await setup.app.mockMouse.click(4, row)
      expect(await setup.frame(short)).not.toContain("a point back")
      // Esc closes the words, not the review.
      setup.app.mockInput.pressKey("w")
      await setup.frame(whole)
      setup.app.mockInput.pressEscape()
      await setup.frame(short)
      // T hides them opened too, and shows them again short.
      setup.app.mockInput.pressKey("w")
      await setup.frame(whole)
      setup.app.mockInput.pressKey("t")
      expect(await setup.frame((frame) => !frame.includes("The warning light"))).not.toContain(" W ")
      setup.app.mockInput.pressKey("t")
      await setup.frame(short)
      await setup.settle()
      // The words are over the picture: opening them sends none of it again. T gives it their rows, and takes them back.
      expect(transmitted(images!.sent).length - sent).toBeLessThanOrEqual(4)
      setup.app.mockInput.pressKey("w")
      await setup.frame(whole)
      setup.app.mockInput.pressArrow("right")
    }
    // A step closed them, and an item whose words all show has no W.
    const last = await setup.frame((frame) => barOf(frame).counts(3, 3) && frame.includes("Short."))
    expect(last).not.toContain(" W ")
    setup.app.mockInput.pressKey("w")
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => barOf(frame).counts(2, 3) && short(frame))
  })

  test("in the smallest window opened words scroll to their end by Space and the wheel", async () => {
    const { setup, frame } = await pictures(3, { width: 80, height: 24 }, () => ({ comment: LONG.repeat(3) }))
    await using _ = setup
    const still = barAt(frame)
    expect(frame).toMatch(/The warning light .*…  ↓ \d+ more lines/)
    setup.app.mockInput.pressKey("w")
    const opened = await setup.frame((frame) => frame.includes("short text"))
    expect(opened).toMatch(/↓ \d+ more lines/)
    for (let page = 0; page < 6; page++) setup.app.mockInput.pressKey(" ")
    const end = await setup.frame((frame) => /↑ \d+ lines above/.test(frame))
    expect(end).toContain("needle last")
    expect(barAt(end)).toEqual(still)
    await setup.app.mockMouse.scroll(6, 6, "up")
    const up = await setup.frame((frame) => /↓ \d+ more lines?/.test(frame))
    // The wheel over the words moves them, not the picture.
    expect(up).not.toContain("zoom 1.")
  })

  test("the words of a text open the same way; a decision's scroll above its options, which stay in sight", async () => {
    const options = ["The tyre in section", "The car from above", "The wheel alone", "None of them"]
    const other = [{}, SHAPES[5]!, { ...SHAPES[3]!, options }]
    const { setup, fake } = await pictures(3, { width: 80, height: 24 }, (at) => ({ ...other[at]!, comment: LONG }))
    await using _ = setup
    const more = (n: number) => (frame: string) => barOf(frame).counts(n, 3) && /↓ \d+ more lines?/.test(frame)
    setup.app.mockInput.pressArrow("right")
    const text = await setup.frame(more(2))
    setup.app.mockInput.pressKey("w")
    const opened = await setup.frame((frame) => frame.includes("short text") && frame.includes("needle last"))
    expect(barAt(opened)).toEqual(barAt(text))
    setup.app.mockInput.pressKey("w")
    await setup.frame((frame) => frame.includes("whole text"))
    setup.app.mockInput.pressArrow("right")
    const start = await setup.frame(more(3))
    expect(start).toContain(" W  more text")
    const optionRows = (frame: string) => options.map((option) => rowOf(frame, option))
    expect(optionRows(start).every((row) => row > 0 && row < barAt(start).panel)).toBe(true)
    // By W, by Space and by the wheel; the options stay where they are.
    for (const [on, back] of [
      [() => setup.app.mockInput.pressKey("w"), () => setup.app.mockInput.pressKey("w")],
      [() => setup.app.mockInput.pressKey(" "), () => setup.app.mockMouse.scroll(8, 6, "up")],
    ] as const) {
      let frame = start
      for (let page = 0; page < 9 && !frame.includes("needle last"); page++) {
        const before = frame
        await on()
        frame = await setup.frame((frame) => frame !== before && barOf(frame).counts(3, 3))
        expect(optionRows(frame)).toEqual(optionRows(start))
      }
      expect(frame).toMatch(/↑ \d+ lines? above/)
      await back()
      await setup.frame(more(3))
      for (let row = 0; row < 12; row++) await setup.app.mockMouse.scroll(8, 6, "up")
      await setup.frame((frame) => more(3)(frame) && frame.includes("The warning light now reads"))
    }
    // An option is still taken by a click on it.
    await setup.app.mockMouse.click(8, optionRows(start)[1]!)
    await until(() => writes(fake).some(([, path]) => path.endsWith("/items/3")), 5_000)
    expect(writes(fake).at(-1)?.[2]).toMatchObject({ verdict: "pass", choice: 2 })
  })

  test("a decision whose words all show offers no more of them", async () => {
    const comment =
      "The warning light now reads at a glance, and nothing else is lit on the whole of the dashboard. ".repeat(3)
    const { setup } = await pictures(2, { width: 80, height: 24 }, (at) => (at ? { ...SHAPES[3]!, comment } : {}))
    await using _ = setup
    setup.app.mockInput.pressArrow("right")
    const frame = await setup.frame((frame) => frame.includes("○ 1. Large") && frame.includes(" items"))
    expect(frame).not.toMatch(/more (lines?|text)|whole text| Space /)
  })

  for (const [height, top] of [
    [800, 196],
    [1600, 3 * 21],
  ] as const)
    test(`two pictures of 1200 × ${height} side by side stand level, in the middle or under the longer words`, async () => {
      const made = await screen()
      await using _ = made.setup
      const first = review().rounds[0]!
      const wide = first.items[0]!
      const items = [
        {
          ...wide,
          comment: "The counter sits top right, white on the card's blue, and reads from a metre away.",
          file: { ...wide.file!, height },
          compare: { ...wide.compare!, height },
        },
      ]
      made.fake.review.reviews[TASK] = review({ rounds: [{ ...first, items, notes: [] }] })
      openReview(made.setup.dialog, { sessionID: CHAT, task: TASK })
      await made.setup.frame((frame) => frame.includes("reads from a metre") && frame.includes("Compared with"))
      // Two lines of words on the left, one on the right.
      const large = () => transmitted(made.images!.sent).filter((one) => one.keys.s === "610")
      await until(() => large().length >= 2, 5_000)
      for (const one of large()) {
        const shown = (y: number) =>
          Array.from({ length: 610 }, (_, x) => one.rgba[(y * 610 + x) * 4 + 3]!).some(Boolean)
        expect(shown(top - 1)).toBe(false)
        expect(shown(top)).toBe(true)
      }
    })

  test("F, a zoom and words being typed move nothing, and the words stay", async () => {
    const { setup, frame } = await pictures(3, {}, (at) => (at === 1 ? { compare: undefined } : {}))
    await using _ = setup
    const small = barAt(frame)
    setup.app.mockInput.pressKey("+")
    expect(barAt(await setup.frame((frame) => frame.includes("zoom 1.3×")))).toEqual(small)
    setup.app.mockInput.pressKey("0")
    setup.app.mockInput.pressKey("c")
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
    await setup.app.mockInput.typeText("too ")
    await setup.app.mockMouse.scroll(...cell(20, 18), "up")
    await setup.app.mockInput.typeText("dark")
    expect(barAt(await setup.frame((frame) => frame.includes("too dark")))).toEqual(small)
    setup.app.mockInput.pressEscape()
    setup.app.mockInput.pressKey("0")
    setup.app.mockInput.pressKey("f")
    const large = await setup.frame((frame) => !frame.includes("Compared with"))
    expect(barAt(large)).toEqual(small)
    // It stays so from item to item, until F goes on or Esc.
    setup.app.mockInput.pressArrow("right")
    expect(barAt(await setup.frame((frame) => barOf(frame).counts(2, 3)))).toEqual(small)
    setup.app.mockInput.pressArrow("left")
    expect(await setup.frame((frame) => barOf(frame).counts(1, 3))).not.toContain("Compared with")
    setup.app.mockInput.pressEscape()
    expect(barAt(await setup.frame((frame) => frame.includes("Compared with")))).toEqual(small)
  })

  test("a refusal longer than its line takes the comment's title row, whole, until the next move", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    const why = "This key is mapped to no person: map it to its user on the Clients page to answer reviews."
    fake.review.refuse = why
    setup.app.mockInput.pressKey("d")
    await setup.frame((frame) => frame.includes(`Not saved: ${why}`))
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => !frame.includes("Not saved") && frame.includes("Comment on picture 1"))
  })
})

describe("notes on a picture", () => {
  // Hand-worked: inside tmux a cell is 10 × 21 px, the room 610 × 798 px, the picture shown at 0.5083 in its
  // middle, from 195.7 px; outside it this terminal tells no cell, so 9 × 20 px, at 0.4575 from 197 px.
  for (const [where, tmux, box] of [
    ["inside tmux", true, { x: 197, y: 359, w: 196, h: 206 }],
    ["outside tmux", false, { x: 197, y: 356, w: 196, h: 219 }],
  ] as const)
    test(`a drag keeps a box in the picture's pixels at once, without words, ${where}`, async () => {
      const { setup, fake } = await opened({ tmux })
      await using _ = setup
      await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
      await until(() => noteWrites(fake).length === 1, 5_000)
      const [method, path, body] = noteWrites(fake)[0]!
      expect(method).toBe("PUT")
      expect(path).toMatch(new RegExp(`^${TASK}/notes/[0-9a-z]{12}$`))
      expect(body).toEqual({ item: 1, pane: "result", text: "", ...box })
      // Its label, numbered after the agent's; nothing opens over the picture.
      const frame = await setup.frame((frame) => frame.includes(" 2 "))
      expect(frame).not.toContain("Note 2")
    })

  test("clicks draw an outline, point by point; a click on its first point closes it", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    for (const [column, row] of [
      [36, 13],
      [50, 13],
      [43, 21],
    ])
      await setup.app.mockMouse.click(...cell(column, row))
    await setup.frame((frame) => frame.includes("Enter  close it") && frame.includes("Backspace  a point back"))
    // While it is drawn every other note hides.
    expect(setup.app.captureCharFrame()).not.toContain("make this bold")
    await setup.app.mockMouse.click(...cell(36, 13))
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect(noteWrites(fake)[0]![2]).toEqual({
      item: 1,
      pane: "result",
      text: "",
      x: 718,
      y: 173,
      w: 275,
      h: 330,
      points: [
        [718, 173],
        [993, 173],
        [856, 503],
      ],
    })
  })

  test("an outline closes on Enter too; Backspace takes back its last point, Esc drops it", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    for (const [column, row] of [
      [36, 13],
      [50, 13],
      [55, 25],
      [43, 21],
    ])
      await setup.app.mockMouse.click(...cell(column, row))
    setup.app.mockInput.pressBackspace()
    await Bun.sleep(20)
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect((noteWrites(fake)[0]![2] as { points: unknown[] }).points).toHaveLength(3)
    await setup.app.mockMouse.click(...cell(36, 25))
    await setup.frame((frame) => frame.includes("Esc  drop it"))
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => frame.includes("Drag  box"))
    expect(noteWrites(fake)).toHaveLength(1)
  })

  test("a mark is edited in a box under it, removed with Delete, brought back with Ctrl+Z", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
    await until(() => noteWrites(fake).length === 1, 5_000)
    const [, path, made] = noteWrites(fake)[0]!
    // Selected once made: Enter opens its words.
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Note 2"))
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
    await setup.app.mockInput.typeText("too pale")
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 2, 5_000)
    expect(noteWrites(fake)[1]).toEqual(["PUT", path, { ...(made as object), text: "too pale" }])
    await setup.frame((frame) => frame.includes(" 2 · too pale "))
    setup.app.mockInput.pressKey("DELETE")
    await until(() => noteWrites(fake).length === 3, 5_000)
    expect(noteWrites(fake)[2]).toEqual(["DELETE", path, undefined])
    await setup.frame((frame) => !frame.includes("too pale"))
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await until(() => noteWrites(fake).length === 4, 5_000)
    expect(noteWrites(fake)[3]).toEqual(["PUT", path, { ...(made as object), text: "too pale" }])
    // A click on its label opens it again, as on the dashboard.
    const frame = await setup.frame((frame) => frame.includes(" 2 · too pale "))
    const row = frame.split("\n").findIndex((line) => line.includes(" 2 · too pale "))
    const column = columnOf(frame.split("\n")[row]!, " 2 · too pale ")
    await setup.app.mockMouse.click(column + 2, row)
    await setup.frame((frame) => frame.includes("Note 2"))
  })

  test("a right click on a mark opens its menu, whose Delete removes it", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
    await until(() => noteWrites(fake).length === 1, 5_000)
    setup.app.mockInput.pressEscape()
    await setup.app.mockMouse.click(...cell(14, 20), 2)
    const frame = await setup.frame((frame) => frame.includes(" Delete  Del "))
    const row = frame.split("\n").findIndex((line) => line.includes(" Delete  Del "))
    await setup.app.mockMouse.click(columnOf(frame.split("\n")[row]!, " Delete ") + 2, row)
    await until(() => noteWrites(fake).length === 2, 5_000)
    expect(noteWrites(fake)[1]![0]).toBe("DELETE")
  })

  test("by keys: N's grid narrows by digits, Enter places the box and opens its words", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("n")
    await setup.frame((frame) => frame.includes("1–9  narrow") && frame.includes(" 5 "))
    setup.app.mockInput.pressKey("5")
    await Bun.sleep(20)
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect(noteWrites(fake)[0]![2]).toEqual({ item: 1, pane: "result", text: "", x: 400, y: 267, w: 400, h: 266 })
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
    await setup.app.mockInput.typeText("centre")
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 2, 5_000)
    expect((noteWrites(fake)[1]![2] as { text: string }).text).toBe("centre")
  })

  test("Shift+arrows size a selected mark by one screen pixel, Alt+arrows move it", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
    await until(() => noteWrites(fake).length === 1, 5_000)
    setup.app.mockInput.pressArrow("right", { shift: true })
    await until(() => noteWrites(fake).length === 2, 5_000)
    // One screen pixel at 0.5083 is two of the picture's.
    expect(noteWrites(fake)[1]![2]).toMatchObject({ x: 197, y: 359, w: 198, h: 206 })
    setup.app.mockInput.pressArrow("down", { meta: true })
    await until(() => noteWrites(fake).length === 3, 5_000)
    expect(noteWrites(fake)[2]![2]).toMatchObject({ x: 197, y: 361, w: 198, h: 206 })
  })

  test("+ zooms both pictures in, so the same drag is finer; 0 fits them again", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressKey("+")
    await setup.frame((frame) => frame.includes("zoom 1.3×"))
    await setup.app.mockMouse.drag(...cell(10, 18), ...cell(19, 22))
    await until(() => noteWrites(fake).length === 1, 5_000)
    const zoomedBox = noteWrites(fake)[0]![2] as { w: number }
    expect(zoomedBox.w).toBeLessThan(196)
    setup.app.mockInput.pressEscape()
    setup.app.mockInput.pressKey("0")
    await setup.frame((frame) => frame.includes(" + - 0  zoom "))
  })

  test("the wheel zooms where the pointer is; a mark zoomed out of view shows no label", async () => {
    const { setup } = await opened()
    await using _ = setup
    // T hides the words over the pictures, which would cover a label left at the pane's corner.
    setup.app.mockInput.pressKey("t")
    await setup.frame((frame) => !frame.includes("Result · after.png"))
    // The pointer on the picture's bottom right: the agent's mark, top left, leaves the view.
    for (let turn = 0; turn < 8; turn++) await setup.app.mockMouse.scroll(...cell(58, 26), "up")
    await setup.frame((frame) => /zoom \d/.test(frame) && !frame.includes("make this bold"))
    setup.app.mockInput.pressKey("0")
    await setup.frame((frame) => frame.includes(" 1 Main · make this bold "))
  })

  test("inside tmux the picture goes again with its marks at most every 80 ms while one is dragged", async () => {
    const { setup, fake, images } = await opened()
    await using _ = setup
    // The picture and its comparison, each 610 × 798 px: only the one whose marks change goes again.
    const result = () => transmitted(images!.sent).filter((one) => one.keys.s === "610" && one.keys.v === "798")
    await until(() => result().length >= 2, 5_000)
    await Bun.sleep(50)
    const before = result().length
    // A drag of twelve moves on a clock that stands still: none goes until the clock moves on.
    await setup.app.mockMouse.pressDown(...cell(10, 18))
    for (let step = 1; step <= 12; step++)
      await setup.app.mockMouse.emitMouseEvent("drag", ...cell(10 + step, 18 + Math.floor(step / 3)), 0, { delayMs: 1 })
    await setup.app.mockMouse.release(...cell(22, 22))
    await until(() => noteWrites(fake).length === 1, 5_000)
    await Bun.sleep(50)
    expect(result().length).toBe(before)
    setup.clock.advance(80)
    await until(() => result().length === before + 1, 5_000)
    await Bun.sleep(50)
    expect(result().length).toBe(before + 1)
    // The last one has the new box drawn into its pixels, lit as the selected one, on its left side.
    const last = result().at(-1)!
    const body = noteWrites(fake)[0]![2] as { x: number; y: number; h: number }
    const scale = 610 / 1200
    const x = Math.round(body.x * scale + 1)
    const y = Math.round((body.y + body.h / 2) * scale + (798 - 800 * scale) / 2)
    const at = (y * 610 + x) * 4
    const lit = setup.theme.surface("dialog").text.base.toInts()
    expect(Array.from(last.rgba.subarray(at, at + 3))).toEqual(lit.slice(0, 3))
  })
})

// A task's items may wait on its steps' rounds, and a round may end without a verdict (its items went on elsewhere, its
// task ended, its lead took it back). The person clicked because something waits: he lands on exactly that.
describe("a task whose steps' items wait, and closed rounds", () => {
  const FIRST = "s1rst0000001"
  const SECOND = "sec0nd000002"
  const parent = { id: TASK, title: "Draw the counter on the badge card" }
  const text = (n: number, name: string) => ({
    n,
    kind: "text" as const,
    name,
    file: { sha256: "c".repeat(64), mime: "text/markdown", lines: 3 },
  })
  const round = (number: number, items: PacerReview["rounds"][number]["items"], extra = {}) => ({
    round: number,
    opened: NOW - 3_600_000,
    by: "floris's lead",
    items,
    notes: [],
    ...extra,
  })
  const step = (id: string, title: string, rounds: PacerReview["rounds"]) =>
    review({ task: { id, title, state: "review", parent }, rounds })
  const replaced = round(1, [text(1, "old-one.md"), text(2, "old-two.md")], {
    closed: { why: "replaced", task: FIRST, round: 2 },
  })
  const parts = [
    { task: FIRST, title: "Street cards", round: 2, items: [1, 2] },
    { task: SECOND, title: "Loose cards", round: 1, items: [4] },
  ]

  async function stepped(extra: Partial<PacerReview> = {}, size: { width?: number; height?: number } = {}) {
    const made = await screen(size)
    const { reviews, waiting } = made.fake.review
    reviews[TASK] = review({ rounds: [replaced], waiting: parts, ...extra })
    reviews[FIRST] = step(FIRST, "Street cards", [
      round(1, [text(1, "first-try.md")], { verdict: "deny" }),
      round(2, [text(1, "street-one.md"), text(2, "street-two.md"), text(3, "settled-before.md")]),
    ])
    reviews[SECOND] = step(SECOND, "Loose cards", [round(1, [text(4, "loose-four.md")])])
    waiting[CHAT] = [
      { task: { id: OTHER, title: "Spec for approval" }, round: 2, since: NOW - 3_600_000, items: 1, waiting: 1 },
      { task: { id: TASK, title: parent.title }, since: NOW - 60_000, items: 3, waiting: 3 },
    ]
    reviews[OTHER] = review({
      task: { id: OTHER, title: "Spec for approval", state: "review" },
      rounds: [round(2, [text(1, "spec.md")])],
    })
    if (size.width === undefined) await made.setup.frame((frame) => frame.includes("Review 2 waiting"))
    return made
  }
  /** The words in the comment box, the frame's last box on the right, over its rows. */
  const boxed = (frame: string) =>
    frame
      .split("\n")
      .flatMap((row) => row.match(/│([^│]*)│\s*$/)?.[1]?.trim() || [])
      .join(" ")
  const look = async (made: Awaited<ReturnType<typeof stepped>>, asked: { task: string; round?: number }) => {
    openReview(made.setup.dialog, { sessionID: CHAT, ...asked })
  }

  test("the list's first opens on the first part that waits, with only what waits, as many as the list says", async () => {
    const { setup, fake } = await stepped()
    await using _ = setup
    setup.dispatch("pacer.review.open")
    const first = await setup.frame((frame) => frame.includes("street-one.md") && frame.includes("2 texts"))
    expect(first).toContain("Review 1 of 2 · part 1 of 2")
    expect(first).toContain("Street cards")
    expect(first).toContain("in Draw the counter")
    expect(first).not.toContain("settled-before")
    expect(first).not.toContain("old-one")
    setup.app.mockInput.pressArrow("down")
    const second = await setup.frame((frame) => frame.includes("loose-four.md") && frame.includes("1 text"))
    expect(second).toContain("Review 1 of 2 · part 2 of 2")
    // Both parts together: what the list counted.
    expect(fake.review.waiting[CHAT]![1]!.waiting).toBe(2 + 1)
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("Review 2 of 2") && frame.includes("spec.md"))
  })

  test("answers go to the part's step; its end goes on to the next part, and Ctrl+Z there takes the end back", async () => {
    const made = await stepped()
    const { setup, fake, toast } = made
    await using _ = setup
    setup.dispatch("pacer.review.open")
    await setup.frame((frame) => frame.includes("street-one.md") && frame.includes("2 texts"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("1 answered") && frame.includes("street-two.md"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Comment on the whole review"))
    fake.review.reviews[TASK] = review({ rounds: [replaced], waiting: parts.slice(1) })
    setup.app.mockInput.pressEnter()
    const next = await setup.frame((frame) => frame.includes("loose-four.md") && frame.includes("1 text"))
    expect(next).toContain("Review 1 of 2")
    // Over the strip, where the answer buttons and the captions stay free.
    expect(next).toContain("Passed: Street cards. Ctrl+Z takes it back.")
    for (const button of ["Deny D", "Dismiss X", "Pass P"]) expect(next).toContain(button)
    expect(toast()).toBeNull()
    expect(writes(fake)).toEqual([
      ["PUT", `${FIRST}/items/1`, { verdict: "pass" }],
      ["PUT", `${FIRST}/items/2`, { verdict: "pass" }],
      ["POST", `${FIRST}/verdict`, { verdict: "pass", comment: "" }],
    ])
    setup.app.mockInput.pressKey("z", { ctrl: true })
    await until(() => writes(fake).length === 4, 5_000, "the end taken back")
    expect(writes(fake).at(-1)).toEqual(["POST", `${FIRST}/undo`, { round: 2 }])
    const back = await setup.frame((frame) => frame.includes("street-one.md"))
    // What offered it is gone with it: it would still say the part passed.
    expect(back).not.toContain("takes it back")
  })

  test("what was ended is said until the next answer, and in a narrow window with its way back whole", async () => {
    const made = await stepped({}, { width: 80, height: 24 })
    const { setup, fake } = made
    await using _ = setup
    await look(made, { task: TASK })
    for (const answered of ["1 answered", "Whole review: Enter"]) {
      await setup.frame((frame) => frame.includes("street-") && !frame.includes(answered))
      setup.app.mockInput.pressKey("p")
      await setup.frame((frame) => frame.includes(answered))
    }
    fake.review.reviews[TASK] = review({ rounds: [replaced], waiting: parts.slice(1) })
    setup.app.mockInput.pressEnter()
    const next = await setup.frame((frame) => frame.includes("Ctrl+Z") && frame.includes("1 text"))
    expect(next).toContain("Passed. Ctrl+Z undoes it.")
    setup.app.mockInput.pressKey("p")
    const after = await setup.frame((frame) => frame.includes("Whole review: Enter"))
    expect(after).not.toContain("undoes it")
  })

  // As Ctrl+Z leaves it, or a screen closed before its end: nothing is left to answer, so one Enter asks for the end.
  test("a part all answered but not ended: Enter opens its end, said in the line of keys, and Enter ends it", async () => {
    const made = await stepped()
    const { setup, fake } = made
    await using _ = setup
    const passed = [text(1, "street-one.md"), text(2, "street-two.md")].map((one) => ({
      ...one,
      verdict: "pass" as const,
    }))
    fake.review.reviews[FIRST] = step(FIRST, "Street cards", [round(2, passed)])
    await look(made, { task: TASK })
    const frame = await setup.frame((frame) => frame.includes("2 answered"))
    expect(frame).toContain("end the review")
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Comment on the whole review") && frame.includes("passes it"))
    expect(writes(fake)).toEqual([])
    setup.app.mockInput.pressEnter()
    await until(() => writes(fake).length === 1, 5_000, "the end")
    expect(writes(fake)).toEqual([["POST", `${FIRST}/verdict`, { verdict: "pass", comment: "" }]])
  })

  test("a blind step says so over its own items alone", async () => {
    const made = await stepped()
    await using _ = made.setup
    const first = made.fake.review.reviews[FIRST]!
    made.fake.review.reviews[FIRST] = {
      ...first,
      rounds: first.rounds.map((one) =>
        one.round === 2 ? { ...one, notice: "Blind: give your verdict first." } : one,
      ),
    }
    openReview(made.setup.dialog, { sessionID: CHAT, task: TASK })
    await made.setup.frame((frame) => frame.includes("part 1 of 2") && frame.includes("─ Blind: give your verdict"))
    made.setup.app.mockInput.pressArrow("down")
    await made.setup.frame((frame) => frame.includes("part 2 of 2") && !frame.includes("Blind"))
  })

  test("the last part ended goes on to the next review", async () => {
    const { setup, fake } = await stepped({ waiting: parts.slice(1) })
    await using _ = setup
    setup.dispatch("pacer.review.open")
    await setup.frame((frame) => frame.includes("loose-four.md") && frame.includes("1 text"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Comment on the whole review"))
    fake.review.reviews[TASK] = review({ rounds: [replaced] })
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Review 2 of 2") && frame.includes("spec.md"))
  })

  test("a task's own round that waits beside its steps' is a part too", async () => {
    const own = { task: TASK, title: parent.title, round: 2, items: [7] }
    const { setup } = await stepped({
      rounds: [replaced, round(2, [text(7, "own-seven.md")])],
      waiting: [own, parts[1]!],
    })
    await using _ = setup
    setup.dispatch("pacer.review.open")
    await setup.frame((frame) => frame.includes("part 1 of 2") && frame.includes("own-seven.md"))
    setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => frame.includes("part 2 of 2") && frame.includes("loose-four.md"))
    setup.app.mockInput.pressArrow("up")
    await setup.frame((frame) => frame.includes("part 1 of 2") && frame.includes("own-seven.md"))
  })

  test("with nothing waiting, a task whose round was replaced opens the step and round that have its items", async () => {
    const made = await stepped({ waiting: undefined })
    await using _ = made.setup
    await look(made, { task: TASK })
    const frame = await made.setup.frame((frame) => frame.includes("street-one.md"))
    expect(frame).toContain("Street cards")
    expect(frame).not.toContain("old-one")
  })

  test("rounds that replaced each other in a circle still show one", async () => {
    const made = await stepped({ waiting: undefined })
    await using _ = made.setup
    made.fake.review.reviews[FIRST] = step(FIRST, "Street cards", [
      round(2, [text(1, "circle.md")], { closed: { why: "replaced", task: TASK, round: 1 } }),
    ])
    await look(made, { task: TASK })
    await made.setup.frame((frame) => frame.includes("Closed round"))
  })

  test("the open round shows, not a later closed one nor an earlier one", async () => {
    const made = await stepped({
      waiting: undefined,
      rounds: [
        round(1, [text(1, "decided.md")], { verdict: "deny" }),
        round(2, [text(2, "still-open.md")]),
        round(3, [text(3, "taken-back.md")], { closed: { why: "taken" } }),
      ],
    })
    await using _ = made.setup
    await look(made, { task: TASK })
    await made.setup.frame((frame) => frame.includes("still-open.md") && frame.includes("1 text"))
  })

  test("a closed round asked for is looked at: it says why, takes no answer, and Enter goes where its items went", async () => {
    const made = await stepped()
    const { setup, fake } = made
    await using _ = setup
    fake.review.known[FIRST] = { id: FIRST, title: "Street cards", state: "review", parent, waiting: 2 }
    await look(made, { task: TASK, round: 1 })
    const frame = await setup.frame(
      (frame) =>
        frame.includes("old-one.md") && frame.includes("Closed round") && boxed(frame).includes("Street cards"),
    )
    // CPP names one round for them all: said so that it is true of each.
    expect(boxed(frame)).toContain("A newer round replaced it: round 2 of Street cards.")
    expect(barOf(frame).counts(1, 2)).toBe(true)
    // The header says it first: this is no review that waits, though its task has one.
    expect(frame.split("\n").find((row) => row.includes(parent.title))).toContain("Round 1, closed")
    for (const word of ["Review 1 of 2", "Pass P", "Deny D", "Dismiss X", "to go", "2 texts"])
      expect(frame).not.toContain(word)
    for (const key of ["p", "d", "x", "c", "n"]) setup.app.mockInput.pressKey(key)
    await setup.app.mockMouse.drag(...cell(4, 4), ...cell(20, 6))
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => frame.includes("old-two.md") && barOf(frame).counts(2, 2))
    expect(writes(fake)).toEqual([])
    setup.app.mockInput.pressEnter()
    // The round it leads to is a part that waits: he goes on from there to the task's next one, as from the sidebar.
    await setup.frame(
      (frame) => frame.includes("street-one.md") && frame.includes("Pass P") && frame.includes("part 1 of 2"),
    )
  })

  test("each item of a replaced round says where its own newer version waits, and Enter opens that one", async () => {
    const newer = (task: string, title: string, round: number, n: number) => ({ newer: { task, title, round, n } })
    const items = [
      { ...text(1, "old-one.md"), ...newer(FIRST, "Street cards", 2, 2) },
      { ...text(2, "old-two.md"), ...newer(SECOND, "Loose cards", 1, 5) },
    ]
    const made = await stepped({
      rounds: [round(1, items, { closed: { why: "replaced", task: FIRST, round: 2 } })],
      waiting: [parts[0]!, { ...parts[1]!, items: [4, 5] }],
    })
    const { setup, fake } = made
    await using _ = setup
    fake.review.reviews[SECOND] = step(SECOND, "Loose cards", [
      round(1, [text(4, "loose-four.md"), text(5, "loose-five.md")]),
    ])
    await look(made, { task: TASK, round: 1 })
    const first = await setup.frame((frame) => frame.includes("old-one.md") && frame.includes("Closed round"))
    expect(boxed(first)).toContain("This text's newer version is in round 2 of Street cards.")
    setup.app.mockInput.pressArrow("right")
    const second = await setup.frame((frame) => barOf(frame).counts(2, 2) && frame.includes("Closed round"))
    expect(boxed(second)).toContain("This text's newer version is in round 1 of Loose cards.")
    setup.app.mockInput.pressEnter()
    const open = await setup.frame((frame) => frame.includes("part 2 of 2") && frame.includes("Comment on text 5"))
    expect(open).toContain("loose-five.md")
    expect(open).toContain("Pass P")
  })

  test.each([
    ["task", "Its task ended before you judged it."],
    ["taken", "Its lead took it back before you judged it."],
    [undefined, "It ended without a verdict."],
  ])("a round closed by %s says so", async (why, words) => {
    const made = await stepped({
      waiting: undefined,
      rounds: [round(1, [text(1, "gone.md")], { closed: why ? { why } : {} })],
    })
    await using _ = made.setup
    await look(made, { task: TASK })
    const frame = await made.setup.frame((frame) => frame.includes("Closed round") && frame.includes("gone.md"))
    expect(boxed(frame)).toContain(words)
    expect(frame).not.toContain("Pass P")
  })

  test("at 80 × 24 a closed round still says it is closed and why", async () => {
    const made = await stepped({}, { width: 80, height: 24 })
    await using _ = made.setup
    await look(made, { task: TASK, round: 1 })
    await made.setup.frame((frame) => frame.includes("Closed round") && frame.includes("A newer round"))
  })
})

test("an answer sends no picture again: the strip's small pictures stay as they were", async () => {
  const { setup, images } = await opened()
  await using _ = setup
  const thumbs = () => transmitted(images!.sent).filter((one) => one.keys.s !== "610")
  await until(() => thumbs().length >= 1, 5_000)
  await Bun.sleep(50)
  const before = thumbs().length
  setup.app.mockInput.pressKey("p")
  await setup.frame(
    (frame) => frame.includes("Which size should the counter be?") && barOf(frame).signs(1)?.answer === "✓",
  )
  setup.app.mockInput.pressArrow("left")
  await setup.frame((frame) => frame.includes("Result · after.png"))
  await Bun.sleep(50)
  expect(thumbs().length).toBe(before)
})

describe("a review with nothing attached", () => {
  const NOTE = "s0te00000001"
  const bare = (extra: Partial<PacerReview> = {}) =>
    review({
      task: {
        id: NOTE,
        title: "Labels for pictures",
        state: "review",
        parent: { id: "t1", title: "Tools for drawing" },
      },
      rounds: [],
      unattached: {
        description: "Draw a label on every picture.",
        notes: [
          { text: "A label can be **drawn** on every picture.", by: "Main", at: NOW - 60_000 },
          { text: "Waits for the font.", by: "Main", at: NOW - 3_600_000 },
        ],
      },
      ...extra,
    })
  async function noted(extra: Partial<PacerReview> = {}, size: { width?: number; height?: number } = {}) {
    const made = await screen(size)
    made.fake.review.reviews[NOTE] = bare(extra)
    made.fake.review.waiting[CHAT] = [
      { task: { id: NOTE, title: "Labels for pictures" }, since: NOW - 60_000, items: 0, waiting: 0 },
    ]
    openReview(made.setup.dialog, { sessionID: CHAT, task: NOTE, list: [NOTE] })
    const frame = await made.setup.frame((frame) => frame.includes("A label can be"))
    return { ...made, frame }
  }

  test("opens on its note, with Pass and Deny; Pass asks for a comment and Enter ends it", async () => {
    const { setup, fake, frame } = await noted()
    await using _ = setup
    expect(frame).toContain("A label can be drawn on every picture.")
    expect(frame).toMatch(/Main, 1 \S+ ago/)
    expect(frame).toContain("What it asked for")
    expect(frame.indexOf("A label can be")).toBeLessThan(frame.indexOf("Waits for the font."))
    for (const words of ["Pass P", "Deny D", "Review 1 of 1", "in Tools for drawing"]) expect(frame).toContain(words)
    for (const words of ["Dismiss", "Nothing handed in", "to go", "0 of 0", "nothing to comment"])
      expect(frame).not.toContain(words)
    setup.app.mockInput.pressKey("x")
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Comment on the whole review: Enter passes it"))
    expect(writes(fake)).toEqual([])
    setup.app.mockInput.pressEnter()
    await until(() => writes(fake).length === 1, 5_000)
    expect(writes(fake)).toEqual([["POST", `${NOTE}/verdict`, { verdict: "pass", comment: "" }]])
    await setup.frame((frame) => !frame.includes("A label can be"))
  })

  test("a deny without words asks why once, and is taken back by the round it ended", async () => {
    const { setup, fake, toast } = await noted()
    await using _ = setup
    fake.review.ended = 4
    setup.app.mockInput.pressKey("d")
    await setup.frame((frame) => frame.includes("Enter denies it"))
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Why is it denied? Enter sends it anyway."))
    expect(writes(fake)).toEqual([])
    setup.app.mockInput.pressEnter()
    await until(() => writes(fake).length === 1, 5_000)
    expect(writes(fake)[0]).toEqual(["POST", `${NOTE}/verdict`, { verdict: "deny", comment: "", unexplained: true }])
    await until(() => toast()?.action !== undefined, 5_000)
    toast()!.action!.run()
    await until(() => writes(fake).length === 2, 5_000)
    expect(writes(fake)[1]).toEqual(["POST", `${NOTE}/undo`, { round: 4 }])
  })

  test("on the review after one just ended, what Enter does and why it is denied are asked in sight", async () => {
    const made = await screen()
    const { setup, fake } = made
    await using _ = setup
    const NEXT = "s0te00000002"
    fake.review.reviews[NOTE] = bare()
    fake.review.reviews[NEXT] = bare({ task: { id: NEXT, title: "Viewers on the desk", state: "review" } })
    fake.review.waiting[CHAT] = [NOTE, NEXT].map((id) => ({
      task: { id, title: id },
      since: NOW - 60_000,
      items: 0,
      waiting: 0,
    }))
    openReview(setup.dialog, { sessionID: CHAT, task: NOTE, list: [NOTE, NEXT] })
    await setup.frame((frame) => frame.includes("Review 1 of 2") && frame.includes("A label can be"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Enter passes it"))
    setup.app.mockInput.pressEnter()
    await setup.frame(
      (frame) =>
        frame.includes("Viewers on the desk") && frame.includes("Passed: Labels for pictures. Ctrl+Z takes it back."),
    )
    setup.app.mockInput.pressKey("d")
    const asked = await setup.frame((frame) => frame.includes("Comment on the whole review: Enter denies it"))
    expect(asked).not.toContain("takes it back")
    setup.app.mockInput.pressEnter()
    await setup.frame((frame) => frame.includes("Why is it denied? Enter sends it anyway."))
    expect(writes(fake)).toHaveLength(1)
  })

  test("a refusal goes with the answer after it, so what Enter does is in sight", async () => {
    const { setup, fake } = await noted()
    await using _ = setup
    fake.review.refuse = "CLIProxyPacer is restarting."
    setup.app.mockInput.pressKey("c")
    await setup.frame((frame) => frame.includes("Comment on the whole review"))
    await setup.app.mockInput.typeText("Larger, please.")
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => frame.includes("Not saved: CLIProxyPacer is restarting."))
    fake.review.refuse = undefined
    setup.app.mockInput.pressKey("d")
    const asked = await setup.frame((frame) => frame.includes("Comment on the whole review: Enter denies it"))
    expect(asked).not.toContain("Not saved")
  })

  test("its comment is the whole review's, kept as typed", async () => {
    const { setup, fake } = await noted()
    await using _ = setup
    setup.app.mockInput.pressKey("c")
    await setup.frame((frame) => frame.includes("Comment on the whole review"))
    await setup.app.mockInput.typeText("Larger, please.")
    setup.app.mockInput.pressEscape()
    await until(() => writes(fake).length === 1, 5_000)
    expect(writes(fake)).toEqual([["PUT", `${NOTE}/comment`, { text: "Larger, please." }]])
    expect(await setup.frame((frame) => !frame.includes("leave the field"))).toContain("Larger, please.")
  })

  test("back in review after a round he judged, it opens on its note, not on that round; the round asked for shows", async () => {
    const [first] = review().rounds
    const { setup, frame } = await noted({ rounds: [{ ...first!, verdict: "pass" }] })
    await using _ = setup
    expect(frame).toContain("Pass P")
    expect(frame).not.toContain("Round 1, passed")
    openReview(setup.dialog, { sessionID: CHAT, task: NOTE, round: 1 })
    expect(await setup.frame((frame) => frame.includes("Round 1, passed"))).not.toContain("Pass P")
  })

  test("at 80 × 24 its answers and its note show, and Space scrolls a longer one", async () => {
    const notes = [
      { text: Array.from({ length: 40 }, (_, at) => `Line ${at + 1} of it.`).join("\n\n"), by: "Main", at: NOW },
    ]
    const made = await screen({ width: 80, height: 24 })
    await using setup = made.setup
    made.fake.review.reviews[NOTE] = bare({ unattached: { notes } })
    openReview(setup.dialog, { sessionID: CHAT, task: NOTE, list: [NOTE] })
    const frame = await setup.frame((frame) => frame.includes("Line 1 of it."))
    expect(frame).toMatch(/✓ P/)
    expect(frame).not.toContain("Line 12 of it.")
    setup.app.mockInput.pressKey(" ")
    await setup.frame((frame) => !frame.includes("Line 1 of it.") && frame.includes("Line 6 of it."))
  })
})

describe("notes on a text's lines", () => {
  test("a drag down the lines keeps a note on them with their words", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressArrow("right")
    setup.app.mockInput.pressArrow("right")
    const frame = await setup.frame((frame) => frame.includes("The counter is drawn."))
    const rows = frame.split("\n")
    const first = rows.findIndex((row) => row.includes("# Summary"))
    const column = rows[first]!.indexOf("# Summary")
    await setup.app.mockMouse.drag(column, first, column + 4, first + 2)
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect(noteWrites(fake)[0]![2]).toEqual({
      item: 3,
      pane: "text",
      text: "",
      line: 1,
      to: 3,
      quote: "# Summary\n\nThe counter is drawn.",
    })
    // Its label, numbered, at the right of its first line.
    await setup.frame((frame) =>
      /# Summary.* 1 \s*│/.test(frame.split("\n").find((row) => row.includes("# Summary")) ?? ""),
    )
  })

  test("N lights the top line, Shift+↓ stretches it, Enter keeps it and opens its words", async () => {
    const { setup, fake } = await opened()
    await using _ = setup
    setup.app.mockInput.pressArrow("right")
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => frame.includes("The counter is drawn."))
    setup.app.mockInput.pressKey("n")
    await setup.frame((frame) => frame.includes("Shift ↓  stretch"))
    setup.app.mockInput.pressArrow("down", { shift: true })
    await Bun.sleep(20)
    setup.app.mockInput.pressEnter()
    await until(() => noteWrites(fake).length === 1, 5_000)
    expect(noteWrites(fake)[0]![2]).toMatchObject({ item: 3, pane: "text", line: 1, to: 2 })
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
  })
})

describe("the sidebar's Review section", () => {
  test("lists what waits for this chat's tree, the newest first, each with its count and age", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Review 2 waiting"))
    const rows = frame.split("\n")
    const first = rows.findIndex((row) => row.includes("Draw the counter"))
    const second = rows.findIndex((row) => row.includes("Spec for approval"))
    expect(first).toBeGreaterThan(-1)
    expect(second).toBeGreaterThan(first)
    expect(rows[first]).toContain("3 · 1m")
    expect(rows[second]).toContain("1 · 1h")
    expect(fake.calls.filter((call) => call.path === `chat/${CHAT}/review/waiting`).length).toBeGreaterThanOrEqual(1)
  })

  const HOUR = 3_600_000
  const entry = (id: string, title: string, extra: Partial<PacerReviewWaiting["items"][number]> = {}) => ({
    task: { id, title },
    since: NOW - 2 * HOUR,
    items: 1,
    waiting: 1,
    ...extra,
  })
  const row = (frame: string, words: string) =>
    frame
      .split("\n")
      .find((line) => line.includes(words))
      ?.trimEnd()

  test("a line is recognised by the step that alone waits, a task by how many of its steps do, a note by its word", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    fake.review.waiting[CHAT] = [
      entry("t1", "Caps", { step: { id: "s1", title: "Front cap" }, steps: 1, items: 2, waiting: 2 }),
      entry("t2", "Signs along the road", { steps: 3, items: 5, waiting: 5 }),
      entry("s3", "", {
        task: { id: "s3", title: "Labels", parent: { id: "t3", title: "Tools" } },
        items: 0,
        waiting: 0,
      }),
      entry("t4", "Folder tidied", { items: 0, waiting: 0 }),
      entry("t5", "Its own round", { round: 1 }),
    ]
    const frame = await setup.frame((frame) => frame.includes("Review 5 waiting"))
    expect(row(frame, "Front cap")).toMatch(/^Front cap Caps +2 · 2h$/)
    expect(row(frame, "Signs")).toMatch(/^Signs along the road 3 steps +5 · 2h$/)
    expect(row(frame, "Labels")).toMatch(/^Labels Tools +note · 2h$/)
    expect(row(frame, "Folder tidied")).toMatch(/^Folder tidied +note · 2h$/)
    expect(row(frame, "Its own round")).toMatch(/^Its own round +1 · 2h$/)
  })

  test("a review stands by its newest item that waits, and tells that one's age, though another waited longer", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    fake.review.waiting[CHAT] = [
      entry("t1", "Rear lamps", { since: NOW - 74 * HOUR, newest: NOW - 2 * HOUR, items: 3, waiting: 3 }),
      entry("t2", "Road signs", { since: NOW - 26 * HOUR, newest: NOW - 26 * HOUR }),
      entry("t3", "Kerb stones", { since: NOW - 5 * HOUR }),
      entry("t4", "Front cap", { since: NOW - 3 * HOUR, newest: NOW - 1 * HOUR }),
    ]
    const frame = await setup.frame((frame) => frame.includes("Review 4 waiting"))
    const names = /Rear lamps|Road signs|Kerb stones|Front cap/g
    expect(frame.match(names)).toEqual(["Front cap", "Rear lamps", "Kerb stones", "Road signs"])
    expect(row(frame, "Rear lamps")).toMatch(/3 · 2h$/)
    expect(row(frame, "Kerb stones")).toMatch(/1 · 5h$/)
  })

  test("in a narrow line the task gives way first, then the name is cut; the count, the steps and the age stay whole", async () => {
    const { lineOf } = await import("../../src/review/sidebar")
    const step = entry("t1", "Ambulances on call", { step: { id: "s1", title: "Front cap" }, steps: 1 })
    const text = (line: ReturnType<typeof lineOf>, width: number) => {
      const said = line.name + line.soft
      expect(said.length + line.tail.length).toBeLessThanOrEqual(width)
      return [said, line.tail, line.whole]
    }
    expect(text(lineOf(step, "2h", 40), 40)).toEqual(["Front cap Ambulances on call", " 1 · 2h", true])
    expect(text(lineOf(step, "2h", 27), 27)).toEqual(["Front cap Ambulance…", " 1 · 2h", false])
    expect(text(lineOf(step, "2h", 22), 22)).toEqual(["Front cap", " 1 · 2h", false])
    expect(text(lineOf(step, "2h", 14), 14)).toEqual(["Front …", " 1 · 2h", false])
    const steps = entry("t2", "Signs along the road", { steps: 12, waiting: 34 })
    expect(text(lineOf(steps, "11d", 28), 28)).toEqual(["Signs alo… 12 steps", " 34 · 11d", false])
  })

  test("names that are cut show whole over the list while the pointer is on their line", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const title = "Reference viewers on the desk open every file"
    fake.review.waiting[CHAT] = [
      entry("t2", "Caps"),
      entry("s1", "", {
        task: { id: "s1", title, parent: { id: "t1", title: "Tools for drawing" } },
        items: 0,
        waiting: 0,
      }),
    ]
    const frame = await setup.frame((frame) => frame.includes("Review 2 waiting"))
    expect(frame).not.toContain("in Tools for")
    const y = frame.split("\n").findIndex((line) => line.includes("Reference"))
    await setup.app.mockMouse.moveTo(3, y)
    const over = await setup.frame((frame) => frame.includes("in Tools for"))
    expect(over.replace(/\s+/g, " ")).toContain(`${title} in Tools for drawing`)
    // On to the line below, which the names lay over: it is that line's again, and a click opens its review.
    const below = frame.split("\n").findIndex((line) => line.includes("Caps"))
    expect(below).toBe(y + 1)
    await setup.app.mockMouse.moveTo(1, below)
    expect(await setup.frame((frame) => !frame.includes("in Tools for"), 1500)).toMatch(/Caps +1 · 2h/)
    fake.review.reviews.t2 = review({ task: { id: "t2", title: "Caps", state: "review" } })
    await setup.app.mockMouse.click(1, below)
    await setup.frame((frame) => frame.includes("Review 2 of 2  Caps"), 1500)
  })

  test("the whole names are those of the line the pointer is on, also once another review has taken its place", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const step = (id: string, title: string) =>
      entry(id, "", { task: { id, title, parent: { id: "t1", title: "Tools for drawing" } }, items: 0, waiting: 0 })
    const [first, second] = [
      "Reference viewers on the desk open every file",
      "Labels on pictures are kept beside each of them",
    ]
    fake.review.waiting[CHAT] = [entry("t2", "Caps"), step("s2", second), step("s1", first)]
    const frame = await setup.frame((frame) => frame.includes("Review 3 waiting"))
    const y = frame.split("\n").findIndex((line) => line.includes("Reference"))
    await setup.app.mockMouse.moveTo(3, y)
    await setup.frame((frame) => frame.includes("in Tools for"))
    // He passed the first elsewhere: the pointer is on the second now.
    fake.review.waiting[CHAT] = [entry("t2", "Caps"), step("s2", second)]
    await until(
      () => {
        setup.clock.advance(WAITING_MS)
        return setup.app.captureCharFrame().includes("Review 2 waiting")
      },
      5_000,
      "the list read again",
    )
    const next = (await setup.frame((frame) => frame.includes("Review 2 waiting"))).replace(/\s+/g, " ")
    expect(next).toContain(`${second} in Tools for drawing`)
    expect(next).not.toContain("every file")
  })

  test("a list that couldn't be read yet says so in one line, not as an empty list; one read before stays", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    fake.review.waitingDown = true
    const down = await setup.frame((frame) => frame.includes("Reviews couldn't be read"))
    expect(down).not.toContain("waiting")
    fake.review.waitingDown = false
    await until(
      () => {
        setup.clock.advance(WAITING_MS)
        return setup.app.captureCharFrame().includes("Review 2 waiting")
      },
      5_000,
      "the list read again",
    )
    expect(await setup.frame(() => true)).not.toContain("couldn't be read")
    fake.review.waitingDown = true
    setup.clock.advance(WAITING_MS)
    const stale = await setup.frame((frame) => frame.includes("2 waiting · as of"))
    expect(stale).toContain("Draw the counter")
    expect(stale).not.toContain("couldn't be read")
  })

  test("without CLIProxyPacer's review nothing is read or shown", async () => {
    const { setup, fake } = await screen({ offered: false })
    await using _ = setup
    await setup.frame(() => true)
    await Bun.sleep(50)
    expect(fake.calls.filter((call) => call.path.includes("review"))).toEqual([])
    expect(await setup.frame(() => true)).not.toContain("Review")
  })
})

// Workspace task nx3exdf85g10: labels of agents' notes covered each other (58.png at 191 × 48) and their own mark
// (14.png at 80 × 24).
describe("note labels on a picture", () => {
  const WIDE = { sha256: "a".repeat(64), mime: "image/png", width: 1350, height: 900 }
  const COMPARE = { sha256: "b".repeat(64), mime: "image/png", width: 1350, height: 900 }

  /** Where `text` stands on the drawn frame, or undefined if missing or partly covered. */
  const find = (frame: string, text: string) => {
    const rows = frame.split("\n")
    const row = rows.findIndex((line) => line.includes(text))
    if (row === -1) return undefined
    return { row, column: columnOf(rows[row]!, text) }
  }

  async function withNotes(size: { width: number; height: number }, notes: PacerReview["rounds"][number]["notes"]) {
    const made = await screen(size)
    const first = review().rounds[0]!
    made.fake.review.reviews[TASK] = review({
      rounds: [
        {
          ...first,
          items: [
            {
              n: 1,
              kind: "picture",
              name: "view-1.png",
              comment: "The warning light now reads at a glance, and the car behind it stays quiet.",
              file: WIDE,
              compare: COMPARE,
              compareName: "before-view-1.png",
              compareComment: "As it was before this change.",
            },
          ],
          notes,
        },
      ],
    })
    openReview(made.setup.dialog, { sessionID: CHAT, task: TASK })
    return made
  }

  for (const [width, height] of [
    [191, 48],
    [127, 48],
    [80, 24],
  ] as const)
    test(`two close notes side by side at ${width} × ${height}: both labels read whole, neither covers the other or its mark`, async () => {
      const { setup } = await withNotes({ width, height }, [
        { id: "n1", item: 1, pane: "result", text: "Look here, 1.", by: "Harbour streets", x: 60, y: 60, w: 80, h: 60 },
        {
          id: "n2",
          item: 1,
          pane: "result",
          text: "Look here, 2.",
          by: "Harbour streets",
          x: 150,
          y: 60,
          w: 80,
          h: 60,
        },
      ])
      await using _ = setup
      const one = " 1 Harbour streets · Look here… "
      const two = " 2 Harbour streets · Look here… "
      const frame = await setup.frame((frame) => frame.includes("view-1.png") && frame.includes("2 Harbour streets"))
      const first = find(frame, one)
      const second = find(frame, two)
      expect(first, `label 1 whole at ${width}×${height}`).toBeDefined()
      expect(second, `label 2 whole at ${width}×${height}`).toBeDefined()
      expect(
        first!.row !== second!.row ||
          first!.column + one.length <= second!.column ||
          second!.column + two.length <= first!.column,
      ).toBe(true)

      // Cycling through notes with Tab and hovering must not shift any label's cell.
      setup.app.mockInput.pressTab()
      await setup.frame((frame) => frame.includes("Enter  edit"))
      const afterTab1 = setup.app.captureCharFrame()
      expect(find(afterTab1, one)).toEqual(first)
      expect(find(afterTab1, two)).toEqual(second)
      setup.app.mockInput.pressTab()
      await setup.app.renderOnce()
      const afterTab2 = setup.app.captureCharFrame()
      expect(find(afterTab2, one)).toEqual(first)
      expect(find(afterTab2, two)).toEqual(second)
      await setup.app.mockMouse.moveTo(first!.column + 2, first!.row)
      await setup.app.renderOnce()
      const afterHover = setup.app.captureCharFrame()
      expect(find(afterHover, one)).toEqual(first)
      expect(find(afterHover, two)).toEqual(second)
    })

  test("at 80 × 24 a note near the picture's upper edge keeps its label off its own mark and below the words", async () => {
    const { setup } = await withNotes({ width: 80, height: 24 }, [
      { id: "n1", item: 1, pane: "result", text: "Look here, 1.", by: "Harbour streets", x: 60, y: 60, w: 80, h: 60 },
    ])
    await using _ = setup
    const text = " 1 Harbour streets · Look here… "
    const frame = await setup.frame((frame) => frame.includes("view-1.png") && frame.includes(text))
    const rows = frame.split("\n")
    const paneTop = rows.findIndex((line) => line.includes("Result · view-1.png"))
    const wordsEnd = paneTop + 2
    const label = find(frame, text)!
    expect(label.row).toBeGreaterThanOrEqual(wordsEnd)
    // Mark's own cells in the pane (76 × 14, 2 rows of words): must not overlap the label row.
    const cellSize = { width: 10, height: 21 }
    const view = viewOf(
      { width: 1350, height: 900 },
      { width: 76 * 10, height: 14 * 21 },
      1,
      { x: 0.5, y: 0.5 },
      2 * 21,
    )
    const box = markBox(view, cellSize, { x: 60, y: 60, w: 80, h: 60 })
    const labelPaneRow = label.row - paneTop
    const overlapsBoxRow = labelPaneRow >= box.top && labelPaneRow < box.top + box.height
    const labelPaneCol = label.column - AT.x
    const overlapsBoxCol = labelPaneCol < box.left + box.width && box.left < labelPaneCol + text.length
    expect(overlapsBoxRow && overlapsBoxCol).toBe(false)
  })

  test("when many notes crowd 80 × 24 none disappears silently, and selecting or hovering one shows it whole on top without shifting others", async () => {
    // 28 notes in a 76 × 14 pane (12 rows below words, at most 2 full 32-col labels per row = 24 slots): forces crowding.
    const notes = Array.from({ length: 28 }, (_, i) => ({
      id: `n${i + 1}`,
      item: 1,
      pane: "result",
      text: `note number ${i + 1} has words`,
      by: "Harbour streets",
      x: 60 + (i % 7) * 160,
      y: 60 + Math.floor(i / 7) * 200,
      w: 80,
      h: 60,
    }))
    const { setup } = await withNotes({ width: 80, height: 24 }, notes)
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("view-1.png") && frame.includes("1 Harbour streets"))
    // Every note's number is visible on the screen (nothing disappears silently).
    for (let i = 1; i <= 28; i++) expect(frame, `note ${i} visible`).toContain(` ${i}`)
    // Snapshot the first label's position, then Tab -> Shift+Tab to select note 28: label 1 stays put, and note 28 shows whole.
    const firstPos = find(frame, " 1 Harbour streets · note numb… ")
    expect(firstPos).toBeDefined()
    setup.app.mockInput.pressTab()
    await setup.frame((frame) => frame.includes("Enter  edit"))
    setup.app.mockInput.pressTab({ shift: true })
    const lastFull = " 28 Harbour streets · note num… "
    const afterSelect = await setup.frame((frame) => frame.includes(lastFull))
    expect(find(afterSelect, " 1 Harbour streets · note numb… ")).toEqual(firstPos)
    // Deselect (Esc), then hover note 28's badge: it shows whole on top again without shifting label 1.
    setup.app.mockInput.pressEscape()
    const unselected = await setup.frame((frame) => !frame.includes("Enter  edit"))
    const badge28 = find(unselected, " 28")
    expect(badge28).toBeDefined()
    await setup.app.mockMouse.moveTo(badge28!.column + 1, badge28!.row)
    const afterHover = await setup.frame((frame) => frame.includes(lastFull))
    expect(find(afterHover, " 1 Harbour streets · note numb… ")).toEqual(firstPos)
  })
})

// The workspace's task gncx2d9r4kfy.
describe("what to judge", () => {
  const PART = "Only the counter's size and its place on the card"
  type Item = PacerReview["rounds"][number]["items"][number]
  const judged = async (
    items: readonly Partial<Item>[],
    input: Parameters<typeof screen>[0] = {},
    round: Partial<PacerReview["rounds"][number]> = {},
  ) => {
    const made = await screen(input)
    const first = review().rounds[0]!
    made.fake.review.reviews[TASK] = review({
      rounds: [
        {
          ...first,
          notes: [],
          ...round,
          items: items.map((one, at) => ({ ...first.items[0]!, n: at + 1, name: `view-${at + 1}.png`, ...one })),
        },
      ],
    })
    openReview(made.setup.dialog, { sessionID: CHAT, task: TASK, list: [TASK] })
    const frame = await made.setup.frame((frame) => frame.includes("view-1.png") && barOf(frame).places.length > 0)
    return { ...made, frame }
  }
  const everything = { toJudge: { scope: "everything" } } as const
  const part = { toJudge: { scope: "part", text: PART, rest: "not_judged" } } as const
  const unchanged = { toJudge: { ...part.toJudge, rest: "unchanged" } } as const
  const unwritten = { toJudge: { scope: "not_written" } } as const
  const rowOf = (frame: string, words: string) => frame.split("\n").findIndex((row) => row.includes(words))
  /** The ground under `words` on the screen. */
  const ground = (setup: Awaited<ReturnType<typeof screen>>["setup"], words: string) =>
    setup.app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes(words))
      ?.bg.toInts()
      .join()

  for (const [width, height] of [
    [127, 48],
    [80, 24],
  ] as const)
    test(`stands first in the panel, once for the item and its comparison, each kind in a look of its own, at ${width} × ${height}`, async () => {
      const { setup, frame } = await judged([everything, part, unwritten], { width, height })
      await using _ = setup
      expect(rowOf(frame, " What to judge  Everything")).toBe(rowOf(frame, "┌") + 1)
      expect(rowOf(frame, "Result · view-1.png")).toBe(rowOf(frame, "What to judge") + 1)
      expect(frame.split("What to judge")).toHaveLength(2)
      const grounds = [ground(setup, "What to judge")]
      setup.app.mockInput.pressArrow("right")
      const second = await setup.frame((frame) => frame.includes("Result · view-2.png"))
      expect(second).toContain(` What to judge  ${PART}`)
      expect(second).toContain("The rest: not judged")
      expect(second.split("What to judge")).toHaveLength(2)
      grounds.push(ground(setup, "What to judge"))
      setup.app.mockInput.pressArrow("right")
      expect(await setup.frame((frame) => frame.includes("Result · view-3.png"))).toContain(
        " What to judge  Not written",
      )
      grounds.push(ground(setup, "What to judge"))
      expect(new Set(grounds).size).toBe(3)
    })

  test("it stays with the comparison alone on show, with the texts hidden, and over a text", async () => {
    const text = {
      kind: "text" as const,
      file: { sha256: "c".repeat(64), mime: "text/markdown", lines: 3 },
      compare: undefined,
    }
    const { setup } = await judged([part, { ...text, ...everything }])
    await using _ = setup
    setup.app.mockInput.pressKey("f")
    setup.app.mockInput.pressKey("f")
    const compared = await setup.frame((frame) => !frame.includes("Result ·") && frame.includes("Compared with"))
    expect(compared).toContain(PART)
    setup.app.mockInput.pressKey("t")
    expect(await setup.frame((frame) => !frame.includes("Compared with"))).toContain(PART)
    setup.app.mockInput.pressKey("t")
    setup.app.mockInput.pressArrow("right")
    const words = await setup.frame((frame) => frame.includes("The counter is drawn."))
    expect(rowOf(words, "What to judge  Everything")).toBeLessThan(rowOf(words, "Text · view-2.png"))
  })

  test("his pass says for what: on the item, on its small picture, and before Enter sends it", async () => {
    const { setup } = await judged([everything, part, unwritten])
    await using _ = setup
    for (const answered of [1, 2]) {
      setup.app.mockInput.pressKey("p")
      await setup.frame((frame) => frame.includes(`${answered} answered`))
    }
    setup.app.mockInput.pressKey("p")
    const end = await setup.frame((frame) => frame.includes("Enter passes it"))
    expect(end).toContain("Enter passes it, 1 of 3 only for a part")
    expect([1, 2, 3].map((n) => barOf(end).signs(n)?.answer)).toEqual(["✓", "◐", "✓"])
    expect(end).toContain("What to judge  Not written")
    setup.app.mockInput.pressEscape()
    setup.app.mockInput.pressArrow("left")
    const second = await setup.frame((frame) => frame.includes("Result · view-2.png"))
    expect(second).toContain(` ◐ Passed for:  ${PART}`)
    expect(second).toContain("The rest: not judged")
    setup.app.mockInput.pressArrow("left")
    expect(await setup.frame((frame) => frame.includes("Result · view-1.png"))).toContain("✓ Passed for everything")
  })

  for (const [items, words] of [
    [[everything], "Passed for everything: Draw the counter on the badge card."],
    [[part], `Passed for: ${PART} · Draw the counter on the badge card. The rest: not judged.`],
    [[unchanged], `Passed for: ${PART} · Draw the counter on the badge card. The rest: passed before, unchanged.`],
    [[everything, part], "Passed, 1 of 2 only for a part: Draw the counter on the badge card."],
    [[unwritten], "Passed: Draw the counter on the badge card."],
    [[{}], "Passed: Draw the counter on the badge card."],
  ] as const)
    test(`a review ended is told so: ${words}`, async () => {
      const { setup, toast } = await judged(items)
      await using _ = setup
      for (const at of items.keys()) {
        setup.app.mockInput.pressKey("p")
        await setup.frame((frame) =>
          at === items.length - 1 ? frame.includes("Enter passes it") : frame.includes("1 answered"),
        )
      }
      setup.app.mockInput.pressEnter()
      await until(() => toast() !== null, 5_000)
      expect(toast()?.message).toBe(words)
    })

  test("a pass of its reviewer and of a round decided before says for what", async () => {
    const by = "Item reviewer, a job"
    const pass = { verdict: "pass", judged: { answer: "pass", by } } as const
    const { setup, frame } = await judged([{ ...part, ...pass }], {}, { verdict: "pass", decided: NOW - 1000 })
    await using _ = setup
    expect(frame).toContain("Round 1, passed for: Only the counter's size…")
    expect(frame).toContain(`${by}: passed for: Only the counter's size`)
    expect(frame.split("The rest: not judged")).toHaveLength(3)
    expect(barOf(frame).bar[0]).toContain("Passed for: Only the counter's size")
    expect(barOf(frame).signs(1)?.answer).toBe("◐◐")
    expect(barOf(frame).bar.join("\n")).toMatch(/passed for[^]*a part/)
  })

  test("the rest that passed before and is unchanged since: said before he answers, and his pass is whole at once", async () => {
    const compared = { toJudge: { ...part.toJudge, rest: "not_compared" } } as const
    const { setup, frame } = await judged([unchanged, compared])
    await using _ = setup
    expect(frame).toContain(` What to judge  ${PART}   The rest: passed before, unchanged`)
    setup.app.mockInput.pressKey("p")
    const next = await setup.frame((frame) => frame.includes("Result · view-2.png"))
    expect(next).toContain("The rest: passed before, not compared yet")
    expect(barOf(next).signs(1)?.answer).toBe("✓")
    setup.app.mockInput.pressArrow("left")
    expect(await setup.frame((frame) => frame.includes("Result · view-1.png"))).toContain(` ✓ Passed for:  ${PART}`)
  })

  test("a server that doesn't send it: nothing of it shows, and a pass reads as before", async () => {
    const pass = { verdict: "pass", judged: { answer: "pass", by: "Main" } } as const
    const { setup, frame } = await judged([pass], {}, { verdict: "pass", decided: NOW - 1000 })
    await using _ = setup
    expect(frame).not.toContain("judge")
    expect(frame).toContain("Round 1, passed  ")
    expect(frame).toContain("Main: passed ")
    expect(barOf(frame).bar[0]).toContain("Passed by Main")
    expect(barOf(frame).signs(1)?.answer).toBe("✓✓")
    expect(rowOf(frame, "Result · view-1.png")).toBe(rowOf(frame, "┌") + 1)
  })

  test("in the smallest window a long part opens with W, scrolls to its end by Space, and moves nothing", async () => {
    const text = `${Array.from({ length: 90 }, (_, at) => `word-${at}`).join(" ")} the needle last`
    const { setup, frame } = await judged([{ toJudge: { scope: "part", text } }], { width: 80, height: 24 })
    await using _ = setup
    expect(frame).toMatch(/↓ \d+ more lines/)
    expect(frame).toContain("The rest: not judged")
    const title = rowOf(frame, "Result · view-1.png")
    setup.app.mockInput.pressKey("w")
    await setup.frame((frame) => !frame.includes("Result · view-1.png"))
    for (let page = 0; page < 5; page++) setup.app.mockInput.pressKey(" ")
    await setup.frame((frame) => frame.includes("the needle last"))
    setup.app.mockInput.pressKey("w")
    const closed = await setup.frame((frame) => frame.includes("Result · view-1.png"))
    expect(rowOf(closed, "Result · view-1.png")).toBe(title)
  })
})
