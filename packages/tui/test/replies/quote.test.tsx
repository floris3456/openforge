/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { SessionMessageUser } from "@opencode/client"
import { AnsweredQuestion } from "../../src/replies/quote"
import { until } from "../fixture/wait"
import { CHAT, NOW, pacerFake, renderPacer } from "../pacer/fixture"

const answer = (metadata?: SessionMessageUser["metadata"]) =>
  ({ id: "msg_1", type: "user", text: "Oak.", time: { created: NOW }, metadata }) as SessionMessageUser

// The workspace's spec docs/specs/questions.md: an answer given in place has its question over it.
test("an answer shows the question over it, and a click goes to the message that asked", async () => {
  const app = await renderPacer({
    fake: pacerFake(),
    content: () => (
      <box>
        <AnsweredQuestion
          sessionID={CHAT}
          message={answer({ openforge_answers: { question: "q", message: "msg_asked", line: "Which wood?" } })}
        />
        <AnsweredQuestion sessionID={CHAT} message={answer()} />
      </box>
    ),
  })
  await app.app.renderOnce()
  expect(app.app.captureCharFrame().trim()).toBe("↳ Which wood?")
  await app.app.mockMouse.click(3, 0)
  await until(() => app.route.data.type === "session" && app.route.data.messageID === "msg_asked")
  app.app.renderer.destroy()
})
