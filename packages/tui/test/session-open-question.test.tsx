import { expect, test } from "bun:test"
import type { FormInfo, SessionInfo, SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

// Questions don't block (the workspace's spec docs/specs/questions-dont-block.md, section 2): once the chat's question
// call has returned without an answer and the chat went on, the question stays on the person's screen as it was, until
// it is answered; the answer then reaches the chat as a message, shown as a notice line.

const session = {
  id: "ses_open_question",
  title: "Open question",
  projectID: "proj_test",
  location: { directory },
  agent: "build",
  model: { providerID: "fixture", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 9 },
} satisfies SessionInfo

const form = {
  id: "frm_open_question",
  sessionID: session.id,
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg_ask", id: "call_question" } },
  fields: [
    {
      key: "q0",
      type: "string",
      title: "Continue",
      description: "Continue with the release?",
      options: [{ value: "Yes", label: "Yes", description: "Go on" }],
      custom: true,
    },
  ],
} satisfies FormInfo

const OPEN =
  'No answer yet: the report of subagent "review" arrived while your question waited. Your question stays on the person\'s screen and the answer will reach you as a message.'

const messages: SessionMessageInfo[] = [
  { type: "user", id: "msg_user", text: "Delegate, then ask", time: { created: 1 } },
  {
    type: "assistant",
    id: "msg_ask",
    agent: "build",
    model: session.model,
    time: { created: 2, completed: 3 },
    finish: "tool-calls",
    content: [
      {
        type: "tool",
        id: "call_question",
        name: "question",
        time: { created: 2, completed: 3 },
        state: {
          status: "completed",
          input: { questions: [{ question: "Continue with the release?", header: "Continue", options: [] }] },
          metadata: { open: true },
          content: [{ type: "text", text: OPEN }],
        },
      },
    ],
  },
  {
    type: "assistant",
    id: "msg_went_on",
    agent: "build",
    model: session.model,
    time: { created: 4, completed: 5 },
    finish: "stop",
    content: [{ type: "text", text: "Read the review and went on" }],
  },
]

test("a question whose call returned without an answer stays on screen while the chat goes on, until answered", async () => {
  await using state = await tmpdir()
  let pending = true
  await using setup = await createAppFixture({
    width: 100,
    height: 40,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/form`) return json({ data: pending ? [form] : [] })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })

  const shown = await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Read the review and went on") && frame.includes("Continue with the release?"),
  )
  // The transcript says it asked, the card asks: both at once.
  expect(shown).toContain("Asked 1 question")
  expect(shown).toContain("Yes")

  pending = false
  setup.events.emit({
    id: "evt_open_question_replied",
    created: 10,
    type: "form.replied",
    location: { directory },
    data: { id: form.id, sessionID: session.id, answer: { q0: "Yes" } },
  })
  const answered = await setup.waitForFrame(
    (frame) => frame.includes("Read the review and went on") && !frame.includes("Continue with the release?"),
  )
  expect(answered).toContain("Asked 1 question")
})
