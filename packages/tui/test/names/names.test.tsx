/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { PacerNamedPlace } from "@opencode/client"
import { RGBA, SyntaxStyle, TextAttributes, type MarkdownRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import { shownOf } from "../../src/names/shown"
import { asWritten } from "../../src/review/names"
import { FindText, useFindHighlight } from "../../src/routes/session/find-view"
import { context } from "../../src/routes/session/render-context"
import { useSessionLinks } from "../../src/ui/session-link"
import { openedAddresses } from "../fixture/browser"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

// Whatever a text holds for something CLIProxyPacer knows shows by its kind and name (its CLIENT-GUIDE 4.14a), in replies
// and in the person's own messages, and a click opens it where the setting says.

const TASK = "m08pfywx4es4"
const ISSUE = "ekc3k89yxff9"
const TWICE = "q7d2vk5m9xbt"
const NONE = "zzzzzzzzzzzz"
const OTHER = "ses_0123456789abcdefghijklmnop"
const AWAY = "ses_abcdefghijklmnopqrstuvwxyz"
const DASHBOARD = "https://cpp.example/management.html"
const ADDRESS = `${DASHBOARD}#/projects?project=p1&p=goal:g1`
const page = (what: string) => `${DASHBOARD}#/projects?project=p1&p=${what}`

type Known = Omit<PacerNamedPlace, "start" | "end">
const task: Known = { kind: "task", word: "Task", name: "Rear lamps", id: TASK, url: page(`task:${TASK}`) }
const issue: Known = { kind: "issue", word: "Issue", name: "Kerb ends open", id: ISSUE, url: page(`issue:${ISSUE}`) }
const KNOWN: Record<string, Known> = {
  [TASK]: task,
  [ISSUE]: issue,
  [TWICE]: { ...task, name: "Kerb stones", id: TWICE, item: 1, beside: true },
  [ADDRESS]: { kind: "goal", word: "Goal", name: "A town", id: "g1", url: ADDRESS },
  [OTHER]: { kind: "chat", word: "Chat", name: "Street lamps", chat: OTHER, url: page(`chat:${OTHER}`) },
  [AWAY]: { kind: "chat", word: "Chat", name: "On the laptop", chat: AWAY, url: page(`chat:${AWAY}`) },
  [`review:Garden/${ISSUE}/round-2/item-3`]: {
    ...{ kind: "review", word: "Review", name: "Park map", id: ISSUE, round: 2, item: 3, url: page("review") },
    project: { id: "p2", name: "Garden" },
  },
  "Project: Roads\nTask: Rear lamps (m08pfywx4es4)\nStep: its own review": { ...task, kind: "review", word: "Review" },
}

/** The places of a text as CPP gives them: the known words in it, the longest first, none in fenced code. */
function namesIn(text: string) {
  const places: PacerNamedPlace[] = []
  for (const word of Object.keys(KNOWN).sort((a, b) => b.length - a.length))
    for (let start = text.indexOf(word); start !== -1; start = text.indexOf(word, start + 1)) {
      const end = start + word.length
      const inCode = /`[^`]*$/.test(text.slice(0, start).replace(/`[^`]*`/g, "")) && text[start - 1] !== "`"
      if (inCode || places.some((place) => place.start < end && start < place.end)) continue
      places.push({ start, end, ...KNOWN[word]! })
    }
  return places.sort((a, b) => a.start - b.start)
}

function Reply(props: {
  text: string
  streaming?: boolean
  source?: boolean
  also?: (markdown: MarkdownRenderable) => void
}) {
  const renderer = useRenderer()
  const syntaxStyle = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, renderer.nativeScene)
  onCleanup(() => syntaxStyle.destroy())
  const links = useSessionLinks(() => props.streaming)
  return (
    <markdown
      ref={(markdown: MarkdownRenderable) => {
        links(markdown)
        props.also?.(markdown)
      }}
      syntaxStyle={syntaxStyle}
      content={props.text}
      streaming={props.streaming}
      conceal={!props.source}
    />
  )
}

/** A reply whose words the chat's Find paints. */
function Searched(props: { text: string; streaming?: boolean; pattern: RegExp | undefined }) {
  const find = {
    current: () => undefined,
    pattern: () => props.pattern,
    located: () => {},
    counted: () => {},
  }
  const Part = () => (
    <Reply {...props} also={useFindHighlight(() => ({ messageID: "m", partID: "text", text: props.text }))} />
  )
  return (
    <context.Provider value={{ sessionID: CHAT, find, markdownMode: () => "rendered" } as never}>
      <Part />
    </context.Provider>
  )
}

function Message(props: { text: string }) {
  const find = { current: () => undefined, pattern: () => undefined, located: () => {}, counted: () => {} }
  return (
    <context.Provider value={{ sessionID: CHAT, find } as never}>
      <FindText part={{ messageID: "m", partID: "message", text: props.text }} fg={RGBA.fromHex("#ffffff")} />
    </context.Provider>
  )
}

async function mounted(
  content: () => import("solid-js").JSX.Element,
  input: {
    offered?: boolean
    review?: boolean
    answered?: Promise<unknown>
    down?: boolean
    fetch?: Parameters<typeof renderPacer>[0]["fetch"]
  } = {},
) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = {
    ...{
      identities: false,
      badges: false,
      review: input.review ?? true,
      reviewLinks: true,
      questions: false,
      replies: false,
    },
    names: input.offered ?? true,
  }
  fake.names = namesIn
  if (input.answered) fake.namesAnswered = input.answered
  fake.namesDown = input.down ?? false
  fake.review.reviews[TASK] = {
    task: { id: TASK, title: "Rear lamps", state: "review" },
    project: { id: "p", name: "Roads" },
    rounds: [{ round: 1, opened: NOW, items: [{ n: 1, kind: "text", name: "summary.md" }], notes: [] }],
  }
  fake.review.reviews[TWICE] = {
    task: { id: TWICE, title: "Kerb stones", state: "review" },
    project: { id: "p", name: "Roads" },
    rounds: [
      {
        round: 1,
        opened: NOW - 60_000,
        closed: {},
        items: [{ n: 1, kind: "text", name: "first.md" }],
        notes: [],
      },
      { round: 2, opened: NOW, items: [{ n: 2, kind: "text", name: "second.md" }], notes: [] },
    ],
  }
  const setup = await renderPacer({
    fake,
    width: 120,
    height: 40,
    content,
    fetch: input.fetch,
    sessions: { [CHAT]: { providerID: "cliproxypacer" }, [OTHER]: { providerID: "cliproxypacer" } },
  })
  const plain = () => setup.app.captureCharFrame().replaceAll("\u00a0", " ")
  const linked = () =>
    setup.app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .filter((span) => span.attributes & TextAttributes.UNDERLINE)
      .map((span) => span.text.replaceAll("\u00a0", " ").trim())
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
  const reads = () => fake.calls.filter((call) => call.path === `chat/${CHAT}/names`)
  return { setup, fake, plain, linked, drawnUntil, click, reads }
}

test("a reply shows an id, a reference and an address by kind and name, all asked in one read as written", async () => {
  const blocks = [
    `See **${TASK}**, \`${ISSUE}\` and ${NONE}.`,
    `- Then review:Garden/${ISSUE}/round-2/item-3`,
    `Run \`show ${TASK} --all\`, then ${ADDRESS} or [the plan](${ADDRESS}).`,
  ]
  const { setup, fake, plain, linked, drawnUntil, reads } = await mounted(() => <Reply text={blocks.join("\n\n")} />)
  await using _ = setup
  await drawnUntil(() => plain().includes("Goal: A town"))
  expect(plain()).toContain(`See Task: Rear lamps, Issue: Kerb ends open and ${NONE}.`)
  expect(plain()).toContain("Then Review: Park map · round 2, item 3 · Garden")
  expect(plain()).toContain(`Run show ${TASK} --all, then Goal: A town or the plan (Goal: A town).`)
  expect(linked()).toContain("the plan")
  expect(reads()).toHaveLength(1)
  // The words of the ids' own links are asked of nobody.
  expect(fake.calls.filter((call) => /review\/(known|refs)$/.test(call.path))).toEqual([])
})

test("a word in a command and the same word beside it: only the one that is a place shows its name", async () => {
  const { setup, plain, drawnUntil } = await mounted(() => (
    <Reply text={`\`show ${TASK}\` prints ${TASK}, and so does \`${TASK}\`.`} />
  ))
  await using _ = setup
  await drawnUntil(() => plain().includes("Task:"))
  expect(plain()).toContain(`show ${TASK} prints Task: Rear lamps, and so does Task: Rear lamps.`)
})

test("until the answer comes the text stands as written, and in Markdown's source always", async () => {
  let answer!: () => void
  const answered = new Promise<void>((resolve) => (answer = resolve))
  const { setup, plain, drawnUntil, reads, linked } = await mounted(() => <Reply text={`See ${TASK}.`} />, { answered })
  await using _ = setup
  await until(() => reads().length === 1, 5_000)
  await drawnUntil(() => plain().includes(`See ${TASK}.`))
  expect(linked()).toEqual([])
  answer()
  await drawnUntil(() => plain().includes("See Task: Rear lamps."))
  expect(reads()).toHaveLength(1)

  const source = await mounted(() => <Reply text={`See ${TASK}.`} source />)
  await using __ = source.setup
  await source.drawnUntil(() => source.linked().length === 1)
  expect(source.linked()).toEqual([TASK])
})

test("a reply still being written is read a block at a time, each once it is closed, the last at its end", async () => {
  const [text, setText] = createSignal(`First ${TASK}`)
  const [streaming, setStreaming] = createSignal(true)
  const { setup, plain, drawnUntil, reads } = await mounted(() => <Reply text={text()} streaming={streaming()} />)
  await using _ = setup
  await drawnUntil(() => plain().includes(TASK))
  await Bun.sleep(50)
  expect(reads()).toEqual([])
  setText(`First ${TASK} is on.\n\nThen`)
  await drawnUntil(() => plain().includes("First Task: Rear lamps is on."))
  setText(`First ${TASK} is on.\n\nThen ${ISSUE}`)
  await drawnUntil(() => plain().includes(`Then ${ISSUE}`))
  setStreaming(false)
  await drawnUntil(() => plain().includes("Then Issue: Kerb ends open"))
  expect(reads().map((call) => (call.body as { texts: string[] }).texts.map((one) => one.trim()))).toEqual([
    [`First ${TASK} is on.`],
    [`Then ${ISSUE}`],
  ])
})

test("a read CLIProxyPacer didn't answer is asked again once it is back", async () => {
  const { setup, fake, plain, drawnUntil, reads } = await mounted(() => <Reply text={`See ${TASK}.`} />, { down: true })
  await using _ = setup
  await until(() => reads().length === 1, 5_000)
  fake.namesDown = false
  await Bun.sleep(20)
  setup.emit({ type: "pacer.status", data: { status: status("unreachable", { asOf: NOW }) } })
  setup.emit({ type: "pacer.status", data: { status: status("on", { since: NOW + 60_000 }) } })
  await drawnUntil(() => plain().includes("See Task: Rear lamps."))
})

test("a reply drawn before CLIProxyPacer stops serving reviews still shows the names it has once it is written", async () => {
  const [streaming, setStreaming] = createSignal(true)
  const { setup, fake, plain, drawnUntil } = await mounted(() => (
    <Reply text={`See ${TASK}.`} streaming={streaming()} />
  ))
  await using _ = setup
  await drawnUntil(() => plain().includes(`See ${TASK}.`) && setup.pacer.names() && setup.pacer.review())
  fake.features = { ...fake.features, review: false }
  setup.emit({ type: "config.updated", data: {} })
  await until(() => !setup.pacer.review(), 5_000)
  setStreaming(false)
  await drawnUntil(() => plain().includes("See Task: Rear lamps."))
})

test("a reply drawn before the names were offered shows them after a search in the chat ends", async () => {
  const [streaming, setStreaming] = createSignal(true)
  const [pattern, setPattern] = createSignal<RegExp>()
  const { setup, fake, plain, drawnUntil } = await mounted(
    () => <Searched text={`See ${TASK}.`} streaming={streaming()} pattern={pattern()} />,
    { offered: false, review: false },
  )
  await using _ = setup
  await drawnUntil(() => plain().includes(`See ${TASK}.`))
  fake.features = { ...fake.features, names: true }
  setup.emit({ type: "config.updated", data: {} })
  await until(() => setup.pacer.names(), 5_000)
  setPattern(/See/g)
  await setup.app.renderOnce()
  setPattern(undefined)
  setStreaming(false)
  await drawnUntil(() => plain().includes("See Task: Rear lamps."))
})

test("a reply that ends with a text already read shows its names, though no answer comes any more", async () => {
  const [streaming, setStreaming] = createSignal(true)
  const { setup, plain, drawnUntil, reads } = await mounted(() => (
    <box>
      <Reply text={`See ${TASK}.`} />
      <Reply text={`See ${TASK}.`} streaming={streaming()} />
    </box>
  ))
  await using _ = setup
  const named = () => plain().split("See Task: Rear lamps.").length - 1
  await drawnUntil(() => named() === 1)
  setStreaming(false)
  await drawnUntil(() => named() === 2)
  expect(reads()).toHaveLength(1)
})

test("the person's own message shows them too, the dashboard's copied lines as one", async () => {
  const lines = "Project: Roads\nTask: Rear lamps (m08pfywx4es4)\nStep: its own review"
  const { setup, plain, drawnUntil } = await mounted(() => (
    <Message text={`Look at ${ISSUE}:\n${lines}\nand ${NONE}`} />
  ))
  await using _ = setup
  await drawnUntil(() => plain().includes("Look at Issue: Kerb ends open:"))
  expect(plain()).toContain("Review: Rear lamps")
  expect(plain()).toContain(`and ${NONE}`)
  expect(plain()).not.toContain("Step:")
})

test("copied, a name is what was written", async () => {
  const { setup, plain, drawnUntil } = await mounted(() => <Reply text={`See ${TASK} soon.`} />)
  await using _ = setup
  await drawnUntil(() => plain().includes("Task: Rear lamps"))
  const drawn = setup.app
    .captureCharFrame()
    .split("\n")
    .find((line) => line.includes("Rear lamps"))!
  expect(asWritten(drawn.trim())).toBe(`See ${TASK} soon.`)
  expect(asWritten("Task: Rear lamps, typed by hand")).toBe("Task: Rear lamps, typed by hand")
})

test("a click opens a task's review here and an issue in the browser; set to the browser, both there", async () => {
  using opened = openedAddresses()
  const { setup, plain, drawnUntil, click } = await mounted(() => <Reply text={`See ${TASK} and ${ISSUE}.`} />, {
    fetch: opened.fetch,
  })
  await using _ = setup
  await drawnUntil(() => plain().includes("Issue: Kerb ends open"))
  await click("Issue: Kerb")
  await until(() => opened.urls.length === 1, 5_000)
  expect(opened.urls).toEqual([issue.url!])
  setup.configure((draft) => (draft.links = { open: "browser" }))
  await click("Task: Rear")
  await until(() => opened.urls.length === 2, 5_000)
  expect(opened.urls[1]).toBe(task.url!)
  setup.configure((draft) => (draft.links = { open: "openforge" }))
  await click("Task: Rear")
  await setup.frame((frame) => frame.includes("summary.md") && frame.includes("Deny"))
  expect(opened.urls).toHaveLength(2)
})

test("a click on a task with an item beside it opens the round the item stands in", async () => {
  const { setup, plain, drawnUntil, click } = await mounted(() => <Reply text={`See ${TWICE}, item 1.`} />)
  await using _ = setup
  await drawnUntil(() => plain().includes("See Task: Kerb stones, item 1."))
  await click("Task: Kerb")
  await setup.frame((frame) => frame.includes("first.md") && !frame.includes("second.md"))
})

test("while CLIProxyPacer reads no names, no text is sent and the links are those from before", async () => {
  const { setup, fake, linked, drawnUntil, reads } = await mounted(() => <Reply text={`See ${TASK}.`} />, {
    offered: false,
  })
  await using _ = setup
  fake.review.known[TASK] = { id: TASK, title: "Rear lamps", state: "review", round: 1, waiting: 1 }
  await drawnUntil(() => linked().length === 1)
  expect(linked()).toEqual([TASK])
  expect(reads()).toEqual([])
})

test("a chat openforge knows itself shows as before once CLIProxyPacer has named it, without its number there", () => {
  const known = shownOf({ word: "Chat", name: "Night shift", id: OTHER }, OTHER)
  expect(shownOf({ word: "Chat", name: "Night shift", id: "4821", chat: OTHER }, OTHER)).toBe(known)
  expect(shownOf({ word: "Chat", name: "Night shift", id: "4822", chat: AWAY }, AWAY)).not.toBe(known)
})

for (const offered of [true, false])
  test(`a click on a chat opens it here${offered ? ", and one this install doesn't have in the browser" : ", also while CLIProxyPacer reads no names"}`, async () => {
    using opened = openedAddresses()
    const { setup, plain, linked, drawnUntil, click } = await mounted(
      () => <Reply text={`Done in ${OTHER} and ${AWAY}.`} />,
      { offered, fetch: opened.fetch },
    )
    await using _ = setup
    await drawnUntil(() => linked().length === (offered ? 2 : 1))
    if (offered) {
      expect(plain()).toContain("Done in Chat: Street lamps and Chat: On the laptop.")
      await click("Chat: On the laptop")
      await until(() => opened.urls.length === 1, 5_000)
      expect(opened.urls).toEqual([page(`chat:${AWAY}`)])
    }
    await click(linked()[0]!)
    await until(() => setup.route.data.type === "session" && setup.route.data.sessionID === OTHER, 5_000)
  })
