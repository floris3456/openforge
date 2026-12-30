/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { PacerQuestions } from "@opencode/client"
import { SidebarQuestions } from "../../src/replies/sidebar"
import { SidebarReview } from "../../src/review/sidebar"
import { Composer } from "../../src/routes/session/composer"
import { openedAddresses } from "../fixture/browser"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

// What the toolbar and the sidebar open goes where the setting `links.open` says too, as a name in a text does.

const TASK = "m08pfywx4es4"
const OTHER = "ses_0123456789abcdefghijklmnop"
const page = (text: string) => `https://cpp.example/management.html#/${encodeURIComponent(text)}`

async function shown(
  content: () => import("solid-js").JSX.Element,
  input: { fetch: Parameters<typeof renderPacer>[0]["fetch"]; questions?: PacerQuestions["items"]; named?: boolean },
) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, review: true, questions: true, names: true }
  fake.names = (text) =>
    input.named === false
      ? []
      : [{ start: 0, end: 12, kind: "review", word: "Review", name: "Rear lamps", id: TASK, url: page(text) }]
  fake.questions = { open: input.questions?.length ?? 0, unread: 0, items: input.questions ?? [] }
  fake.review.waiting[CHAT] = [{ task: { id: TASK, title: "Rear lamps" }, round: 2, since: NOW, items: 1, waiting: 1 }]
  fake.review.reviews[TASK] = {
    task: { id: TASK, title: "Rear lamps", state: "review" },
    project: { id: "p", name: "Roads" },
    rounds: [{ round: 2, opened: NOW, items: [{ n: 1, kind: "text", name: "summary.md" }], notes: [] }],
  }
  const setup = await renderPacer({
    fake,
    width: 120,
    height: 40,
    content,
    fetch: input.fetch,
    sessions: { [CHAT]: { providerID: "cliproxypacer" }, [OTHER]: { providerID: "cliproxypacer" } },
  })
  const click = async (words: RegExp) => {
    const frame = await setup.frame((frame) => words.test(frame))
    const lines = frame.split("\n")
    const row = lines.findIndex((line) => words.test(line))
    await setup.app.mockMouse.click(lines[row]!.search(words) + 1, row)
  }
  return { setup, click }
}

for (const [where, content, words] of [
  [
    "the toolbar's Review tab",
    () => <Composer sessionID={CHAT} open defaultTab="review" onClose={() => {}} />,
    /Rear lamps/,
  ],
  ["the sidebar's Review line", () => <SidebarReview sessionID={CHAT} />, /Review +1 open/],
] as const)
  test(`${where} opens a review on the dashboard once the setting says browser, else here`, async () => {
    using opened = openedAddresses()
    const { setup, click } = await shown(content, { fetch: opened.fetch })
    await using _ = setup
    setup.configure((draft) => (draft.links = { open: "browser" }))
    await click(words)
    await until(() => opened.urls.length === 1, 5_000)
    expect(opened.urls).toEqual([page(`${TASK}, round 2`)])
    setup.configure((draft) => (draft.links = { open: "openforge" }))
    await click(words)
    await setup.frame((frame) => frame.includes("summary.md"))
    expect(opened.urls).toHaveLength(1)
  })

const asked = { at: NOW, line: "Which lamps?", text: "Which lamps?" }

test("the sidebar's Questions line opens a review's question on the dashboard, and here without a page", async () => {
  const questions = [{ ...asked, id: "q1", review: { task: TASK, title: "Rear lamps", item: 1 } }]
  for (const named of [true, false]) {
    using opened = openedAddresses()
    const { setup, click } = await shown(() => <SidebarQuestions sessionID={CHAT} />, {
      fetch: opened.fetch,
      questions,
      named,
    })
    await using _ = setup
    setup.configure((draft) => (draft.links = { open: "browser" }))
    await click(/Questions +1 open/)
    if (named) await until(() => opened.urls.length === 1, 5_000)
    else await setup.frame((frame) => frame.includes("summary.md"))
    expect(opened.urls).toEqual(named ? [page(`${TASK}, item 1`)] : [])
  }
})

test("a chat's question opens on the Replies screen whatever the setting says, and a review's from there follows it", async () => {
  using opened = openedAddresses()
  const { setup, click } = await shown(() => <SidebarQuestions sessionID={CHAT} />, {
    fetch: opened.fetch,
    questions: [
      { ...asked, id: "q2", sessionID: OTHER as never, title: "Floors", messageID: "msg_1" },
      { ...asked, id: "q1", line: "Which side?", review: { task: TASK, title: "Rear lamps", item: 1 } },
    ],
  })
  await using _ = setup
  setup.configure((draft) => (draft.links = { open: "browser" }))
  await click(/Questions +2 open/)
  await setup.frame((frame) => frame.includes("Your answer to Floors"))
  expect(opened.urls).toEqual([])
  setup.app.mockInput.pressArrow("down")
  await setup.frame((frame) => frame.includes("QUESTION IN A REVIEW"))
  setup.app.mockInput.pressEnter()
  await until(() => opened.urls.length === 1, 5_000)
  expect(opened.urls).toEqual([page(`${TASK}, item 1`)])
})
