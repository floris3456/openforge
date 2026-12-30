/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerReview, PacerReviewRound } from "@opencode/client"
import { RGBA, SyntaxStyle, TextAttributes, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { asWritten, namesOf } from "../../src/review/names"
import { openReview } from "../../src/review/open"
import { wantedOf } from "../../src/review/screen"
import { useReview } from "../../src/review/store"
import { FindText } from "../../src/routes/session/find-view"
import { context } from "../../src/routes/session/render-context"
import { useSessionLinks } from "../../src/ui/session-link"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"
import { barOf } from "./bar"

// The workspace's spec docs/specs/links-to-review-items.md: a reference to a review shows by its names, of the chat's
// project and any other; a click opens exactly that round and item over the chat; what leads nowhere stays as written.

const OWN = "m08pfywx4es4"
const AWAY = "np9qsz1eh6j2"
const TWIN = "ekc3k89yxff9"
const NONE = "zzzzzzzzzzzz"
const to = (project: string, task: string, more = "") => `review:${project}/${task}${more}`

const round = (n: number, items: number[], more: Partial<PacerReviewRound> = {}): PacerReviewRound => ({
  round: n,
  opened: NOW,
  items: items.map((item) => ({ n: item, kind: "text", name: `round-${n}-item-${item}.md` })),
  notes: [],
  ...more,
})
const reviewOf = (id: string, title: string, project: string, rounds: PacerReviewRound[], more = {}): PacerReview => ({
  task: { id, title, state: "review" },
  project: { id: project, name: project },
  rounds,
  ...more,
})

function fakeOf(offered = true, references = true) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = {
    identities: false,
    badges: false,
    review: offered,
    reviewLinks: references,
    questions: false,
    replies: false,
    names: false,
  }
  fake.review.refs[OWN] = { id: OWN, title: "Badge card", state: "review" }
  fake.review.refs[AWAY] = {
    id: AWAY,
    title: "Draw the kerb",
    state: "review",
    project: { id: "ts", name: "TheorySnap" },
  }
  fake.review.refs[TWIN] = { ...fake.review.refs[AWAY], id: TWIN }
  fake.review.known[OWN] = { id: OWN, title: "Badge card", state: "review", round: 1, waiting: 1 }
  fake.review.reviews[OWN] = reviewOf(OWN, "Badge card", "QuettaForge", [round(1, [1, 2])])
  fake.review.reviews[AWAY] = reviewOf(AWAY, "Draw the kerb", "TheorySnap", [
    round(1, [1, 2], { verdict: "deny" }),
    round(2, [1, 2, 3]),
  ])
  return fake
}

async function mounted(
  content: () => import("solid-js").JSX.Element,
  input: { offered?: boolean; references?: boolean; width?: number; answered?: Promise<unknown> } = {},
) {
  const fake = fakeOf(input.offered, input.references)
  if (input.answered) fake.review.refsAnswered = input.answered
  const setup = await renderPacer({ fake, width: input.width ?? 100, height: 40, content })
  const plain = () => setup.app.captureCharFrame()
  const linked = () =>
    setup.app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .filter((span) => span.attributes & TextAttributes.UNDERLINE)
      .map((span) => span.text.trim())
  const drawnUntil = async (ok: () => boolean) => {
    const deadline = Date.now() + 5_000
    for (;;) {
      await setup.app.renderOnce()
      if (ok()) return
      if (Date.now() > deadline) throw new Error(`not drawn within 5 s:\n${plain()}`)
      await Bun.sleep(10)
    }
  }
  const click = async (words: string) => {
    const rows = plain().split("\n")
    const row = rows.findIndex((line) => line.includes(words))
    setup.app.renderer.clearSelection()
    await setup.app.mockMouse.click(rows[row]!.indexOf(words) + 1, row)
  }
  return { setup, fake, plain, linked, drawnUntil, click }
}

let markdown: MarkdownRenderable | undefined
function Reply(props: { text: string; streaming?: boolean }) {
  const renderer = useRenderer()
  const syntaxStyle = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.link.url": { fg: "#00ff00" } },
    renderer.nativeScene,
  )
  onCleanup(() => syntaxStyle.destroy())
  const links = useSessionLinks()
  return (
    <box flexDirection="column">
      <markdown
        ref={(node) => {
          markdown = node
          links(node)
        }}
        syntaxStyle={syntaxStyle}
        content={props.text}
        streaming={props.streaming}
        conceal={true}
      />
      <text>BELOW</text>
    </box>
  )
}

function Message(props: { text: string; pattern?: RegExp }) {
  const find = {
    current: () => undefined,
    pattern: () => props.pattern,
    located: () => {},
    counted: () => {},
  }
  return (
    <context.Provider value={{ sessionID: CHAT, find } as never}>
      <FindText part={{ messageID: "m", partID: "message", text: props.text }} fg={RGBA.fromHex("#ffffff")} />
      <text>BELOW</text>
    </context.Provider>
  )
}

const LINES = [
  "Project: TheorySnap",
  `Task: Draw the kerb (${AWAY})`,
  "Step: its own review",
  "Dashboard: ‹url:cpp.example/s3nl2rs›",
].join("\n")

describe("a reference in an agent's text", () => {
  test("shows its names, the project only when it isn't the chat's own; one to nothing stays as written", async () => {
    const text = [
      `See ${to("QuettaForge", OWN, "/round-1/item-2")}.`,
      `And \`${to("TheorySnap", AWAY, "/round-2/item-3")}\`, not ${to("TheorySnap", NONE)}.`,
      `Nor \`open ${to("TheorySnap", AWAY)}\`.`,
    ].join("\n\n")
    const { setup, linked, plain, drawnUntil } = await mounted(() => <Reply text={text} streaming />)
    await using _ = setup
    await drawnUntil(() => linked().length === 2)
    expect(linked()).toEqual(["▣ Badge card · round 1, item 2", "▣ TheorySnap · Draw the kerb · round 2, item 3"])
    expect(plain()).toContain(`not ${to("TheorySnap", NONE)}.`)
    expect(plain()).toContain(`open ${to("TheorySnap", AWAY)}`)
  })

  test("a click opens that round on that item; one that stands alone says so, and ↑ ↓ go nowhere", async () => {
    const { setup, fake, linked, plain, drawnUntil, click } = await mounted(() => (
      <Reply text={`See ${to("TheorySnap", AWAY, "/round-1/item-2")}`} />
    ))
    await using _ = setup
    await drawnUntil(() => linked().length === 1)
    await click("Draw the")
    await drawnUntil(() => plain().includes("round-1-item-2.md"))
    expect(plain()).toContain("by itself")
    expect(plain()).toContain("TheorySnap")
    expect(plain()).not.toContain("↑ ↓")
    const reads = () => fake.calls.filter((call) => call.path.includes("/review/task/")).length
    const before = reads()
    setup.app.mockInput.pressArrow("down")
    await setup.settle()
    expect(reads()).toBe(before)
    expect(plain()).toContain("round-1-item-2.md")
    setup.app.mockInput.pressEscape()
    await drawnUntil(() => plain().includes("BELOW"))
  })

  test("the names of a text that stood there as written add no line and move nothing under it", async () => {
    const whole = "/round-2/item-3"
    const lead = (words: number, more = "") => `${"abcde ".repeat(words)}${more} `
    for (const [width, before, more] of [
      [60, "", whole],
      [60, lead(7), whole],
      [60, lead(19), ""],
      // As wide as the text they replace, names took a line more here: they wrap in other places.
      [44, lead(11, "x"), whole],
      [83, lead(12, "xx"), ""],
      [71, lead(8, "xxxx"), ""],
    ] as const) {
      const answer = Promise.withResolvers<void>()
      const text = `${before}${to("TheorySnap", AWAY, more)}, and then some more words after it, to the very end of it.`
      const { setup, linked, plain, drawnUntil } = await mounted(() => <Reply text={text} />, {
        answered: answer.promise,
        width,
      })
      await using _ = setup
      await drawnUntil(() => plain().includes("BELOW") && plain().includes("review:"))
      const row = () =>
        plain()
          .split("\n")
          .findIndex((line) => line.includes("BELOW"))
      const was = row()
      answer.resolve()
      await drawnUntil(() => linked().length > 0)
      await setup.app.renderOnce()
      expect([width, before, row()]).toEqual([width, before, was])
    }
  })

  test("names that come late stand whole where the paragraph keeps its lines, and are cut only where it wouldn't", async () => {
    const third = to("TheorySnap", AWAY, "/round-2/item-3")
    const first = to("TheorySnap", AWAY, "/round-2/item-1")
    const whole = (item: number) => `▣ TheorySnap · Draw the kerb · round 2, item ${item}`
    const cut = (item: number) => `▣ Theo… · Draw the kerb · round 2, item ${item}`
    for (const Text of [Reply, Message])
      for (const [width, text, names, lines] of [
        [60, `Look at ${third}.`, [whole(3)], 1],
        // As written it fills the line, and the whole names are a cell wider.
        [54, `Look at ${third}.`, [cut(3)], 1],
        // Room in the line for one of the two.
        [96, `${third} and ${first}`, [whole(3), cut(1)], 1],
        [97, `${third} and ${first}`, [whole(3), whole(1)], 1],
        // Room in the paragraph's last line.
        [54, `Look at ${third}, and tell me what you think of it.`, [whole(3)], 2],
      ] as const) {
        const answer = Promise.withResolvers<void>()
        const { setup, linked, plain, drawnUntil } = await mounted(() => <Text text={text} />, {
          answered: answer.promise,
          width,
        })
        await using _ = setup
        await drawnUntil(() => plain().includes("BELOW") && plain().includes("review:"))
        const row = () =>
          plain()
            .split("\n")
            .findIndex((line) => line.includes("BELOW"))
        expect([Text.name, width, text, row()]).toEqual([Text.name, width, text, lines])
        answer.resolve()
        await drawnUntil(() => linked().length > 0)
        await setup.app.renderOnce()
        expect([Text.name, width, text, row()]).toEqual([Text.name, width, text, lines])
        const flat = plain().replace(/\s+/g, " ")
        for (const shown of names) expect(flat).toContain(shown)
      }
  })

  test("with too little room the project's name gives way first, then the title; with enough both stand whole", () => {
    const task = (title: string) => ({ title, project: { name: "TheorySnap" } })
    const names = (title: string, more: { round?: number; item?: number }, replaces: boolean) => {
      const at = `${more.round ? `/round-${more.round}` : ""}${more.item ? `/item-${more.item}` : ""}`
      return namesOf(task(title), { id: AWAY, ...more }, to("TheorySnap", AWAY, at), replaces)
    }
    expect(names("Draw the kerb", { round: 2, item: 3 }, true)).toBe("▣ Theo… · Draw the kerb · round 2, item 3")
    expect(names("Draw the kerb", {}, true)).toBe("▣ TheoryS… · Draw the kerb")
    expect(names("Links to review items, wherever they are", { round: 2 }, true)).toBe(
      "▣ Theo… · Links to revi… · round 2",
    )
    expect(names("Draw the kerb", { round: 2, item: 3 }, false)).toBe("▣ TheorySnap · Draw the kerb · round 2, item 3")
  })

  test("a block that is drawn again on its own as the answer comes leaves none of the others as written", async () => {
    const answer = Promise.withResolvers<void>()
    const away = (more = "") => to("TheorySnap", AWAY, more)
    const text = `First ${away("/round-2/item-3")} and ${OWN}.\n\n- Last ${away("/round-7")} and ${OWN}.`
    // As the chat's own Markdown draws a list's blocks: in an effect, which follows whatever the draw reads.
    const Redrawn = () => {
      const review = useReview()!
      createEffect(() => review.on() && markdown!.rerunInlineHook((source) => source.startsWith("Last")))
      return null
    }
    const { setup, fake, linked, plain, drawnUntil } = await mounted(
      () => (
        <>
          <Reply text={text} />
          <Redrawn />
        </>
      ),
      { answered: answer.promise },
    )
    await using _ = setup
    fake.review.knownAnswered = answer.promise
    await drawnUntil(() => plain().includes("BELOW") && fake.calls.some((call) => call.path.endsWith("/review/refs")))
    answer.resolve()
    await drawnUntil(() => linked().length === 4)
    expect(plain()).not.toContain("review:")
  })

  test("copied, it is what was written", async () => {
    const written = to("TheorySnap", AWAY, "/round-2/item-3")
    const { setup, linked, drawnUntil } = await mounted(() => <Reply text={`Look at ${written}, please.`} streaming />)
    await using _ = setup
    await drawnUntil(() => linked().length === 1)
    const shown = markdown!.blocks[0]!.renderable as unknown as { plainText: string }
    expect(shown.plainText).toContain("▣")
    expect(asWritten(shown.plainText)).toBe(`Look at ${written}, please.`)
    // A part of the names is what he sees of them.
    expect(asWritten("Draw the kerb")).toBe("Draw the kerb")
  })

  test("two tasks of one title are told apart, and each copies as it was written", async () => {
    const text = `${to("TheorySnap", AWAY)} or ${to("TheorySnap", TWIN)}?`
    const { setup, linked, drawnUntil } = await mounted(() => <Reply text={text} streaming />)
    await using _ = setup
    await drawnUntil(() => linked().length === 2)
    expect(new Set(linked()).size).toBe(2)
    const shown = markdown!.blocks[0]!.renderable as unknown as { plainText: string }
    expect(asWritten(shown.plainText)).toBe(text)
  })

  test("without CLIProxyPacer's review all stays as written, and nothing is asked", async () => {
    const text = to("TheorySnap", AWAY, "/round-2")
    const { setup, fake, linked, plain } = await mounted(() => <Reply text={text} />, { offered: false })
    await using _ = setup
    await setup.frame((frame) => frame.includes("BELOW"))
    await Bun.sleep(50)
    expect(linked()).toEqual([])
    expect(plain()).toContain(text)
    expect(fake.calls.filter((call) => call.path.includes("review"))).toEqual([])
  })
})

describe("switched off", () => {
  const text = `is ${OWN} done? and ${to("QuettaForge", OWN, "/round-1/item-2")} or ${to("TheorySnap", AWAY, "/round-2")}`
  const refsRead = (fake: ReturnType<typeof fakeOf>) => fake.calls.filter((call) => call.path.endsWith("/review/refs"))

  for (const [where, shown] of [
    ["an agent's text", () => <Reply text={text} />],
    ["his own message", () => <Message text={text} />],
  ] as const)
    test(`in ${where} a reference stays as written and nothing is asked about it; a task's id is a link`, async () => {
      const { setup, fake, linked, plain, drawnUntil, click } = await mounted(shown, { references: false, width: 160 })
      await using _ = setup
      await drawnUntil(() => linked().length > 0)
      expect(linked()).toEqual([OWN])
      expect(plain()).toContain(text)
      expect(refsRead(fake)).toEqual([])
      await click(OWN)
      await drawnUntil(() => plain().includes("round-1-item-1.md"))
      expect(plain()).not.toContain("by itself")
    })

  test("lines copied from the dashboard stand as he pasted them, their id a link when it is a task of this project", async () => {
    const pasted = LINES.replace(AWAY, OWN)
    const { setup, fake, linked, plain, drawnUntil } = await mounted(() => <Message text={pasted} />, {
      references: false,
    })
    await using _ = setup
    await drawnUntil(() => linked().includes(OWN))
    expect(plain()).toContain(`Task: Draw the kerb (${OWN})`)
    expect(plain()).toContain("Step: its own review")
    expect(refsRead(fake)).toEqual([])
  })

  test("on again, the references already on screen become links", async () => {
    const { setup, fake, linked, drawnUntil } = await mounted(() => <Reply text={text} />, {
      references: false,
      width: 160,
    })
    await using _ = setup
    await drawnUntil(() => linked().length === 1)
    fake.features = { ...fake.features, reviewLinks: true }
    setup.emit({ type: "pacer.models.updated", data: { models: null } })
    await drawnUntil(() => linked().length === 3)
  })

  test("switched in the service's config, they change on screen without a reconnect, both ways", async () => {
    const { setup, fake, linked, drawnUntil } = await mounted(() => <Reply text={text} />, {
      references: false,
      width: 160,
    })
    await using _ = setup
    await drawnUntil(() => linked().length === 1)
    fake.features = { ...fake.features, reviewLinks: true }
    setup.emit({ type: "config.updated", data: {} })
    await drawnUntil(() => linked().length === 3)
    fake.features = { ...fake.features, reviewLinks: false }
    setup.emit({ type: "config.updated", data: {} })
    await drawnUntil(() => linked().length === 1)
  })
})

describe("in his own message", () => {
  test("a task's id and a reference are links, and a click opens them", async () => {
    const text = `is ${OWN} done? and ${to("TheorySnap", AWAY, "/round-2/item-3")} or ${NONE}`
    const { setup, linked, plain, drawnUntil, click } = await mounted(() => <Message text={text} />)
    await using _ = setup
    await drawnUntil(() => linked().length === 2)
    expect(linked()[0]).toBe(OWN)
    expect(linked()[1]).toContain(" · Draw the kerb · ")
    expect(plain()).toContain(NONE)
    await click(OWN)
    await drawnUntil(() => plain().includes("round-1-item-1.md"))
    setup.app.mockInput.pressEscape()
    await drawnUntil(() => plain().includes("BELOW"))
    await click("Draw the")
    await drawnUntil(() => plain().includes("round-2-item-3.md"))
  })

  test("the dashboard's copied lines with his item are one link from the start, and copy as he pasted them", async () => {
    const answer = Promise.withResolvers<void>()
    const text = `Item 3:\n${LINES}\nThis one is too dark.`
    const { setup, linked, plain, drawnUntil, click } = await mounted(() => <Message text={text} />, {
      answered: answer.promise,
    })
    await using _ = setup
    const names = "▣ TheorySnap · Draw the kerb · item 3"
    await drawnUntil(() => plain().includes("BELOW"))
    const rows = () =>
      plain()
        .split("\n")
        .map((line) => line.trimEnd())
        .slice(0, 3)
    expect(rows()).toEqual([names, "This one is too dark.", "BELOW"])
    expect(linked()).toEqual([])
    answer.resolve()
    await drawnUntil(() => linked().length === 1)
    expect(rows()).toEqual([names, "This one is too dark.", "BELOW"])
    expect(asWritten(rows()[0]!)).toBe(`Item 3:\n${LINES}`)
    await click("Draw the")
    // No round was said: the newest that has it.
    await drawnUntil(() => plain().includes("round-2-item-3.md"))
  })

  test("the copied lines of a task that isn't there stand as he pasted them", async () => {
    const text = LINES.replaceAll(AWAY, NONE)
    const { setup, linked, plain, drawnUntil } = await mounted(() => <Message text={text} />)
    await using _ = setup
    await drawnUntil(() => plain().includes(`Task: Draw the kerb (${NONE})`))
    expect(linked()).toEqual([])
  })

  test("Find shows a reference with a match as it was written", async () => {
    const [pattern, setPattern] = createSignal<RegExp>()
    const text = `see ${to("TheorySnap", AWAY)} there`
    const { setup, linked, plain, drawnUntil } = await mounted(() => <Message text={text} pattern={pattern()} />)
    await using _ = setup
    await drawnUntil(() => linked().length === 1)
    expect(plain()).not.toContain(AWAY)
    setPattern(new RegExp(AWAY, "g"))
    await drawnUntil(() => plain().includes(to("TheorySnap", AWAY)))
    setPattern(undefined)
    await drawnUntil(() => plain().includes("▣"))
  })
})

describe("what a reference opens", () => {
  const read = reviewOf(AWAY, "Draw the kerb", "TheorySnap", [
    round(1, [1, 2], { verdict: "deny" }),
    round(2, [2, 3], { verdict: "pass" }),
    round(3, [4]),
  ])
  const at = (shown: Parameters<typeof wantedOf>[1], more: Partial<PacerReview> = {}) => {
    const { round, missing, newest } = wantedOf({ ...read, ...more }, shown)
    return missing ? [missing, newest] : round?.round
  }

  test("the round it names, else the one CLIProxyPacer says is ready for him, else the open one", () => {
    expect(at({ round: 1 })).toBe(1)
    expect(at({})).toBe(3)
    expect(at({}, { opens: 2 })).toBe(2)
    expect(at({}, { rounds: [] })).toBeUndefined()
  })

  test("an item without a round: the newest round that has it, by the number people know it by", () => {
    expect(at({ item: 4 })).toBe(3)
    expect(at({ item: 2 })).toBe(2)
    expect(at({ item: 1 })).toBe(1)
    const old = round(1, [], { items: [{ n: 1, place: 571, kind: "text", name: "old.md" }] })
    expect(at({ item: 571 }, { rounds: [old, round(2, [1])] })).toBe(1)
  })

  test("a round or an item that isn't there says so, and which round there is", () => {
    expect(at({ round: 9 })).toEqual(["There is no round 9 of this review.", 3])
    expect(at({ round: 1, item: 9 })).toEqual(["There is no item 9 in round 1.", 3])
    expect(at({ item: 9 })).toEqual(["There is no item 9 in this review.", 3])
    // A round CLIProxyPacer went on to, not he.
    expect(at({ round: 9, from: ["x:"] })).toBe(3)
  })

  test("the screen says that a round isn't there, opens nothing in its place, and goes on with Enter", async () => {
    const { setup, plain, drawnUntil } = await mounted(() => <text>BELOW</text>)
    await using _ = setup
    openReview(setup.dialog, { sessionID: CHAT, task: AWAY, round: 7, linked: true })
    await drawnUntil(() => plain().includes("There is no round 7 of this review."))
    expect(plain()).toContain("Draw the kerb")
    expect(plain()).not.toContain("round-2-item-1.md")
    setup.app.mockInput.pressKey("p")
    setup.app.mockInput.pressEnter()
    await drawnUntil(() => plain().includes("round-2-item-1.md"))
  })

  test("an item far along the row stands in view among the small ones", async () => {
    const { setup, fake, plain, drawnUntil } = await mounted(() => <text>BELOW</text>)
    await using _ = setup
    const many = Array.from({ length: 12 }, (_, at) => at + 1)
    fake.review.reviews[AWAY]!.rounds[1] = round(2, many)
    openReview(setup.dialog, { sessionID: CHAT, task: AWAY, round: 2, item: 9, linked: true })
    await drawnUntil(() => plain().includes("round-2-item-9.md"))
    const shown = many.filter((n) => barOf(plain()).places.some((place) => place.n === n))
    expect(shown).toContain(9)
    expect(shown).toContain(10)
    expect(shown).not.toContain(1)
  })

  test("a round that was decided says how, and takes no answer: CLIProxyPacer would keep it for the open one", async () => {
    const { setup, fake, plain, drawnUntil } = await mounted(() => <text>BELOW</text>)
    await using _ = setup
    fake.review.reviews[AWAY]!.rounds[0] = round(1, [1, 2], { verdict: "deny", comment: "Higher, please." })
    openReview(setup.dialog, { sessionID: CHAT, task: AWAY, round: 1, item: 2, linked: true })
    await drawnUntil(() => plain().includes("round-1-item-2.md"))
    expect(plain()).toContain("Round 1, denied")
    expect(barOf(plain()).counts(2, 2)).toBe(true)
    expect(plain()).not.toContain("closed")
    expect(plain()).toContain("Higher, please.")
    expect(plain()).not.toContain("Pass P")
    const reads = fake.calls.length
    for (const key of ["p", "d", "x", "1", "n", "c"]) setup.app.mockInput.pressKey(key)
    setup.app.mockInput.pressEnter()
    await setup.settle()
    expect(fake.calls.slice(reads).filter((call) => call.method !== "GET")).toEqual([])
    expect(plain()).toContain("Round 1, denied")
    expect(plain()).toContain("round-1-item-2.md")
  })

  test("a task with nothing handed in yet says so, and offers no answer and no comment, which would be kept nowhere", async () => {
    const { setup, fake, plain, drawnUntil } = await mounted(() => <text>BELOW</text>)
    await using _ = setup
    fake.review.reviews[AWAY] = reviewOf(AWAY, "Draw the kerb", "TheorySnap", [], {
      task: { id: AWAY, title: "Draw the kerb", state: "todo" },
    })
    openReview(setup.dialog, { sessionID: CHAT, task: AWAY, linked: true })
    await drawnUntil(() => plain().includes("Nothing handed in for review."))
    expect(plain()).toContain("In todo")
    expect(plain()).toContain("There is nothing to comment on yet.")
    expect(barOf(plain()).places).toEqual([])
    for (const words of ["Pass P", "to go", "answered", "What you think"]) expect(plain()).not.toContain(words)
    expect(plain()).not.toMatch(/ C +comment/)
    // Nothing to go through either, and the box stands under its title.
    expect(plain()).not.toContain("items")
    const rows = plain().split("\n")
    const title = rows.findIndex((line) => /^ *Comment *$/.test(line))
    expect(rows[title + 1]!.indexOf("┌")).toBe(rows[title]!.indexOf("Comment"))
    const reads = fake.calls.length
    for (const key of ["c", "h", "i", "p", "d"]) setup.app.mockInput.pressKey(key)
    setup.app.mockInput.pressEnter()
    await setup.settle()
    expect(setup.app.renderer.currentFocusedEditor).toBeNull()
    expect(fake.calls.slice(reads).filter((call) => call.method !== "GET")).toEqual([])
    expect(plain()).toContain("Nothing handed in for review.")
  })

  test("a round its lead is to judge first says so, and he can answer it", async () => {
    const { setup, fake, plain, drawnUntil } = await mounted(() => <text>BELOW</text>)
    await using _ = setup
    fake.review.reviews[AWAY] = reviewOf(AWAY, "Kerb", "TheorySnap", [round(4, [1], { lead: true })])
    openReview(setup.dialog, { sessionID: CHAT, task: AWAY, round: 4, linked: true })
    await drawnUntil(() => plain().includes("Round 4, its lead's to judge"))
    setup.app.mockInput.pressKey("p")
    await setup.settle()
    expect(fake.calls.some((call) => call.method === "PUT" && call.path.endsWith(`${AWAY}/items/1`))).toBe(true)
  })
})
