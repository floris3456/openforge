/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { SessionMessageUser } from "@opencode/client"
import { LinkedLine } from "../../src/replies/quote"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer, status } from "../pacer/fixture"

const answer = (metadata?: SessionMessageUser["metadata"]) =>
  ({ id: "msg_1", type: "user", text: "Oak.", time: { created: NOW }, metadata }) as SessionMessageUser

// The workspace's spec docs/specs/questions.md: an answer given in place has its question over it.
test("an answer shows the question over it, and a click goes to the message that asked", async () => {
  const app = await renderPacer({
    fake: pacerFake(),
    content: () => (
      <box>
        <LinkedLine
          sessionID={CHAT}
          message={answer({ openforge_answers: { question: "q", message: "msg_asked", line: "Which wood?" } })}
        />
        <LinkedLine sessionID={CHAT} message={answer()} />
      </box>
    ),
  })
  await app.app.renderOnce()
  expect(app.app.captureCharFrame().trim()).toBe("↳ Which wood?")
  await app.app.mockMouse.click(3, 0)
  await until(() => app.route.data.type === "session" && app.route.data.messageID === "msg_asked")
  app.app.renderer.destroy()
})

test("a message about a reply shows that reply's line, and a click goes to it", async () => {
  const app = await renderPacer({
    fake: pacerFake(),
    content: () => (
      <LinkedLine
        sessionID={CHAT}
        message={answer({ openforge_about: { message: "msg_floor", line: "The floor is laid" } })}
      />
    ),
  })
  await app.app.renderOnce()
  expect(app.app.captureCharFrame().trim()).toBe("↳ The floor is laid")
  await app.app.mockMouse.click(3, 0)
  await until(() => app.route.data.type === "session" && app.route.data.messageID === "msg_floor")
  app.app.renderer.destroy()
})

test("the question over an answer names a task as the texts do", async () => {
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = { ...fake.features, names: true }
  fake.names = (text) => [
    { start: text.indexOf("7rm9"), end: text.indexOf("7rm9") + 12, kind: "task", word: "Task", name: "Previews" },
  ]
  const app = await renderPacer({
    fake,
    content: () => (
      <LinkedLine
        sessionID={CHAT}
        message={answer({ openforge_answers: { question: "q", line: "May 7rm9fa7ctm35 go?" } })}
      />
    ),
  })
  await app.frame((frame) => /↳ May Task:.Previews go\?/.test(frame))
  app.app.renderer.destroy()
})
