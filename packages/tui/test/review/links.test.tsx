/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { SyntaxStyle, TextAttributes, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, onCleanup } from "solid-js"
import { useReview } from "../../src/review/store"
import { useSessionLinks } from "../../src/ui/session-link"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

// The workspace's spec docs/specs/review-in-openforge.md, section 2: a task id, or a task and its round, in a chat's
// text links to that review once CLIProxyPacer says the word is a task, the words asked in one read; a word that is
// none, and every word without the capability, stays plain.

const TASK = "m08pfywx4es4"
const SPEC = "ekc3k89yxff9"
const TEXT = `See ${TASK} and round 2 of ${SPEC}; not strengthened, nor \`${TASK} --flag\`.`

function Transcript(props: { text?: string; redrawn?: string }) {
  const renderer = useRenderer()
  const syntaxStyle = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.link.url": { fg: "#00ff00" } },
    renderer.nativeScene,
  )
  onCleanup(() => syntaxStyle.destroy())
  const links = useSessionLinks()
  const review = useReview()!
  let markdown!: MarkdownRenderable
  // As a chat's Markdown draws the blocks of a list: in an effect, which follows whatever the draw reads.
  createEffect(() => {
    const block = props.redrawn
    if (review.on() && block) markdown.rerunInlineHook((source) => source.startsWith(block))
  })
  return (
    <markdown
      ref={(node) => {
        markdown = node
        links(node)
      }}
      syntaxStyle={syntaxStyle}
      content={props.text ?? TEXT}
    />
  )
}

async function transcript(offered: boolean, show: { text?: string; redrawn?: string } = {}) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = {
    identities: false,
    badges: false,
    review: offered,
    reviewLinks: false,
    questions: false,
    replies: false,
    names: false,
  }
  fake.review.known[TASK] = { id: TASK, title: "Review inside openforge", state: "active", round: 1, waiting: 0 }
  fake.review.known[SPEC] = { id: SPEC, title: "Spec for approval", state: "done", round: 2, waiting: 0 }
  fake.review.reviews[SPEC] = {
    task: { id: SPEC, title: "Spec for approval", state: "done" },
    project: { id: "p", name: "QuettaForge" },
    rounds: [
      { round: 1, opened: NOW, items: [{ n: 1, kind: "text", name: "old.md" }], notes: [] },
      { round: 2, opened: NOW, items: [{ n: 1, kind: "text", name: "summary.md" }], notes: [] },
    ],
  }
  const setup = await renderPacer({ fake, width: 100, height: 30, content: () => <Transcript {...show} /> })
  const linked = () =>
    setup.app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .filter((span) => span.attributes & TextAttributes.UNDERLINE)
      .map((span) => span.text.trim())
  /** Draws a frame, then looks: a look while a requested frame is drawn fails ("OutputBusy"; 20 Dec 2026, on the 5090). */
  const drawnUntil = async (ok: () => boolean, timeout = 5_000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      await setup.app.renderOnce()
      if (ok()) return
      if (Date.now() > deadline) throw new Error(`the links did not show within ${timeout} ms`)
      await Bun.sleep(10)
    }
  }
  return { setup, fake, linked, drawnUntil }
}

describe("task links", () => {
  test("only the words CLIProxyPacer knows as tasks link, all asked in one read; a click opens that round", async () => {
    const { setup, fake, linked, drawnUntil } = await transcript(true)
    await using _ = setup
    await drawnUntil(() => linked().length === 2)
    expect(linked()).toEqual([TASK, `round 2 of ${SPEC}`])
    const asked = fake.calls.filter((call) => call.path === `chat/${CHAT}/review/known`)
    expect(asked).toHaveLength(1)
    expect((asked[0]!.body as { ids: string[] }).ids.toSorted()).toEqual([SPEC, TASK, "strengthened"].toSorted())

    const rows = setup.app.captureCharFrame().split("\n")
    const row = rows.findIndex((line) => line.includes(`round 2 of ${SPEC}`))
    setup.app.renderer.clearSelection()
    await setup.app.mockMouse.click(rows[row]!.indexOf(SPEC) + 2, row)
    const frame = await setup.frame((frame) => frame.includes("Spec for approval") && frame.includes("summary.md"))
    expect(frame).toContain("In done")
  })

  test("a task named in two blocks links in both, though one of them draws again by itself as the answer comes", async () => {
    const text = `First ${TASK}.\n\n- Last ${TASK}.`
    const { setup, linked, drawnUntil } = await transcript(true, { text, redrawn: "Last" })
    await using _ = setup
    await drawnUntil(() => linked().length === 2)
    expect(linked()).toEqual([TASK, TASK])
  })

  test("a draw while the words' read is under way asks them no second time", async () => {
    const { setup, fake, linked, drawnUntil } = await transcript(true)
    await using _ = setup
    let answer!: () => void
    fake.review.knownAnswered = new Promise<void>((resolve) => (answer = resolve))
    const reads = () => fake.calls.filter((call) => call.path === `chat/${CHAT}/review/known`)
    await until(() => reads().length === 1, 5_000)
    for (let draw = 0; draw < 5; draw++) {
      setup.app.renderer.requestRender()
      await Bun.sleep(20)
    }
    expect(reads()).toHaveLength(1)
    answer()
    await drawnUntil(() => linked().length === 2)
    expect(reads()).toHaveLength(1)
  })

  test("without CLIProxyPacer's review no word is asked about or linked", async () => {
    const { setup, fake, linked } = await transcript(false)
    await using _ = setup
    await setup.frame((frame) => frame.includes(TASK))
    await Bun.sleep(50)
    expect(linked()).toEqual([])
    expect(fake.calls.filter((call) => call.path.includes("review"))).toEqual([])
  })
})
