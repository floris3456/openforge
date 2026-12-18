/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview } from "@opencode/client"
import { useToast, type ToastContext } from "../../src/ui/toast"
import { openReview } from "../../src/review/open"
import { ReviewKeys, SidebarReview } from "../../src/review/sidebar"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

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
            file: { sha256: "a".repeat(64), mime: "image/png", width: 2400, height: 1600 },
            compare: { sha256: "b".repeat(64), mime: "image/png", width: 2400, height: 1600 },
            compareName: "before.png",
            compareComment: "The counter must read from a metre away.",
          },
          {
            n: 2,
            kind: "decision",
            name: "Which size?",
            question: "Which size should the counter be?",
            options: ["Large", "Small"],
          },
          { n: 3, kind: "text", name: "summary.md", file: { sha256: "c".repeat(64), mime: "text/markdown", lines: 3 } },
        ],
        notes: [
          { id: "n1", item: 1, pane: "result", text: "make this bold", by: "Main", where: "box at 4,5 size 6×7" },
        ],
      },
    ],
    ...extra,
  }
}

async function screen(input: { width?: number; height?: number; offered?: boolean } = {}) {
  let toast!: ToastContext
  function Toasts() {
    toast = useToast()
    return null
  }
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { identities: false, badges: false, review: input.offered ?? true }
  fake.review.reviews[TASK] = review()
  fake.review.files["c".repeat(64)] = new TextEncoder().encode(
    "# Summary\n\nThe counter is drawn.",
  ) as Uint8Array<ArrayBuffer>
  fake.review.waiting[CHAT] = [
    {
      task: { id: TASK, title: "Draw the counter on the badge card" },
      round: 1,
      since: NOW - 3_600_000,
      items: 3,
      waiting: 3,
    },
    { task: { id: OTHER, title: "Spec for approval" }, round: 2, since: NOW - 60_000, items: 1, waiting: 1 },
  ]
  const setup = await renderPacer({
    fake,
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
  return { setup, fake, toast: () => toast.currentToast }
}

const writes = (fake: ReturnType<typeof pacerFake>) =>
  fake.calls
    .filter((call) => call.method !== "GET" && call.path.includes("/review/task/"))
    .map((call): [string, string, unknown] => [call.method, call.path.split("/review/task/")[1] ?? "", call.body])

describe("the review screen", () => {
  test("at 127 × 48 the header, the panes, the strip, the comment box and the keys all show whole", async () => {
    const { setup } = await screen()
    await using _ = setup
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    const frame = await setup.frame(
      (frame) => frame.includes("Draw the counter on the badge card") && frame.includes("to go"),
    )
    const rows = frame.split("\n")
    const header = rows.find((row) => row.includes("Draw the counter"))!
    expect(header).toContain("Review 1 of 2")
    expect(header).toContain("✓ Pass P")
    expect(header).toContain("✕ Deny D")
    expect(header).toContain("– Dismiss X")
    expect(frame).toContain("QuettaForge · Goal: Badges on every card")
    expect(frame).toContain("sent by floris's lead, 2 h ago")
    expect(frame).toContain("Result · after.png 2400×1600")
    expect(frame).toContain("Compared with · before.png 2400×1600")
    expect(frame).toContain("The counter must read from a metre away.")
    expect(frame).toContain("Main: box at 4,5 size 6×7: make this bold")
    expect(frame).toContain("1 / 3")
    expect(frame).toContain("0 answered · 3 to go")
    expect(frame).toContain("Comment on picture 1 (C)")
    expect(frame).toContain("Esc back")
  })

  test("P, a decision's option and D answer each item in order, then the end asks why and sends the verdict", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("0 answered"))
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    setup.app.mockInput.pressKey("2")
    await setup.frame((frame) => frame.includes("The counter is drawn."))
    setup.app.mockInput.pressKey("d")
    await setup.frame((frame) => frame.includes("Why is") || frame.includes("Comment on the whole review"))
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
    fake.review.waiting[CHAT] = fake.review.waiting[CHAT]!.slice(0, 1)
    openReview(setup.dialog, { sessionID: CHAT, task: TASK, list: [TASK] })
    await setup.frame((frame) => frame.includes("0 answered"))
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

  test("a decision is answered by its options: Send back, Dismiss and Take option 1, then the option taken lit", async () => {
    const { setup } = await screen()
    await using _ = setup
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("0 answered"))
    const header = (frame: string) => frame.split("\n").find((row) => row.includes("Review 1 of 2"))!
    expect(header(await setup.frame((frame) => frame.includes("✓ Pass P")))).toContain("✕ Deny D")
    setup.app.mockInput.pressKey("p")
    const asked = await setup.frame((frame) => frame.includes("Which size should the counter be?"))
    expect(header(asked)).toContain("↩ Send back D")
    expect(header(asked)).toContain("– Dismiss X")
    expect(header(asked)).toContain("Take option 1 P")
    // At 127 columns the whole header fits: the title is not cut for the longer button.
    expect(header(asked)).toContain("Draw the counter on the badge card")
    expect(header(asked)).not.toContain("Pass")
    expect(header(asked)).not.toContain("Deny")
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("1 / 3"))
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => frame.includes("2 / 3"))
    setup.app.mockInput.pressKey("2")
    await setup.frame((frame) => frame.includes("3 / 3"))
    setup.app.mockInput.pressArrow("left")
    const taken = await setup.frame((frame) => frame.includes("2 / 3"))
    expect(header(taken)).toContain("✓ Option 2 taken")
    expect(header(taken)).not.toContain("Take option")
  })

  test("a decision's buttons show whole at 191 and 80 columns, shortened at 80", async () => {
    for (const [width, height, words] of [
      [191, 48, ["↩ Send back D", "– Dismiss X", "Take option 1 P", "Draw the counter on the badge card"]],
      [80, 24, ["↩ D", "– X", "1 P"]],
    ] as const) {
      const { setup } = await screen({ width, height })
      await using _ = setup
      openReview(setup.dialog, { sessionID: CHAT, task: TASK })
      await setup.frame((frame) => frame.includes("0 answered"))
      setup.app.mockInput.pressKey("p")
      const frame = await setup.frame((frame) => frame.includes("Which size should the counter be?"))
      const header = frame.split("\n").find((row) => row.includes("Review 1 of 2"))!
      for (const word of words) expect(header).toContain(word)
    }
  })

  test("the end names what Enter sends before it is pressed", async () => {
    const { setup } = await screen()
    await using _ = setup
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("0 answered"))
    for (const [key, next] of [
      ["p", "Which size should the counter be?"],
      ["2", "The counter is drawn."],
      ["d", "Enter denies it (1 of 3 denied)"],
    ] as const) {
      setup.app.mockInput.pressKey(key)
      await setup.frame((frame) => frame.includes(next))
    }
    setup.app.mockInput.pressEscape()
    setup.app.mockInput.pressKey("p")
    await setup.frame((frame) => frame.includes("Enter passes it"))
  })

  test("C opens the item's comment: what is typed there answers nothing, and Esc keeps it without closing", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("0 answered"))
    setup.app.mockInput.pressKey("c")
    await until(() => setup.app.renderer.currentFocusedEditor !== null, 5_000)
    await setup.app.mockInput.typeText("pass deny dismiss")
    setup.app.mockInput.pressEscape()
    await until(() => writes(fake).length === 1, 5_000)
    const [method, path, body] = writes(fake)[0]!
    expect(method).toBe("PUT")
    expect(path).toMatch(new RegExp(`^${TASK}/notes/[0-9a-z]{12}$`))
    expect(body).toEqual({ item: 1, pane: "item", text: "pass deny dismiss" })
    const frame = await setup.frame((frame) => frame.includes("pass deny dismiss") && frame.includes("0 answered"))
    expect(frame).toContain("Draw the counter on the badge card")
  })

  test("Ctrl+X Shift+R opens the review waiting longest for the chat", async () => {
    const { setup } = await screen()
    await using _ = setup
    await setup.frame((frame) => frame.includes("Review 2 waiting"))
    setup.dispatch("pacer.review.open")
    const frame = await setup.frame((frame) => frame.includes("Review 1 of 2"))
    expect(frame).toContain("Draw the counter on the badge card")
  })

  test("an answer CLIProxyPacer refuses is put back, and says why", async () => {
    const { setup, fake, toast } = await screen()
    await using _ = setup
    fake.review.refuse = "This key is mapped to no person."
    openReview(setup.dialog, { sessionID: CHAT, task: TASK })
    await setup.frame((frame) => frame.includes("0 answered"))
    setup.app.mockInput.pressKey("p")
    await until(() => toast()?.message.startsWith("Not saved") === true, 5_000)
    expect(toast()?.message).toContain("This key is mapped to no person.")
    // On the screen itself, in the strip's place (the screen covers the window, a toast's place too), while the
    // answer is put back; the next move shows the strip again.
    await setup.frame(
      (frame) => frame.includes("Not saved: This key is mapped to no person.") && !frame.includes("to go"),
    )
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("0 answered · 3 to go") && frame.includes("1· 2· 3·"))
    // A later refusal puts back what was there before it, an answer taken earlier included.
    fake.review.refuse = undefined
    setup.app.mockInput.pressKey("p")
    await setup.frame(
      (frame) => frame.includes("1 answered · 2 to go") && frame.includes("1✓") && frame.includes("2 / 3"),
    )
    fake.review.refuse = "CLIProxyPacer is restarting."
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("1 / 3"))
    setup.app.mockInput.pressKey("d")
    await setup.frame((frame) => frame.includes("Not saved: CLIProxyPacer is restarting."))
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => frame.includes("1 answered · 2 to go") && frame.includes("1✓"))
  })

  test("80 × 24 still shows every control, one pane at a time; smaller asks for a larger window", async () => {
    const small = await screen({ width: 80, height: 24 })
    {
      await using _ = small.setup
      openReview(small.setup.dialog, { sessionID: CHAT, task: TASK })
      const frame = await small.setup.frame((frame) => frame.includes("to go"))
      expect(frame).toContain("✓ P")
      expect(frame).toContain("✕ D")
      expect(frame).toContain("Result · after.png 2400×1600 (F: comparison)")
      expect(frame).not.toContain("Compared with")
      expect(frame).toContain("1 / 3")
      // The line of keys whole, its words shortened to fit.
      expect(frame).toContain("←→ items  F comparison  Enter zoom  C comment  ^Z undo  ↑↓ reviews  Esc back")
      // F shows the comparison at the first press, and the result again at the next.
      small.setup.app.mockInput.pressKey("f")
      const compared = await small.setup.frame((frame) => frame.includes("Compared with"))
      expect(compared).toContain("Compared with · before.png 2400×1600 (F: result)")
      expect(compared).not.toContain("Result ·")
      expect(compared).toContain("F result")
      small.setup.app.mockInput.pressKey("f")
      await small.setup.frame((frame) => frame.includes("(F: comparison)") && !frame.includes("Compared with"))
    }
    const tiny = await screen({ width: 79, height: 24 })
    await using _ = tiny.setup
    openReview(tiny.setup.dialog, { sessionID: CHAT, task: TASK })
    await tiny.setup.frame((frame) => frame.includes("Make the window at least 80 × 24 to review"))
  })
})

describe("the sidebar's Review section", () => {
  test("lists what waits for this chat's tree, the longest waiting first, each with its count and age", async () => {
    const { setup, fake } = await screen()
    await using _ = setup
    const frame = await setup.frame((frame) => frame.includes("Review 2 waiting"))
    const rows = frame.split("\n")
    const first = rows.findIndex((row) => row.includes("Draw the counter"))
    const second = rows.findIndex((row) => row.includes("Spec for approval"))
    expect(first).toBeGreaterThan(-1)
    expect(second).toBeGreaterThan(first)
    expect(rows[first]).toContain("3 · 1h")
    expect(fake.calls.filter((call) => call.path === `chat/${CHAT}/review/waiting`).length).toBeGreaterThanOrEqual(1)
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
