import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionEvent } from "../src/session-event.js"

test("the end of a turn stored with the label Decision, from before it went, reads as a question", () => {
  const decode = Schema.decodeUnknownSync(SessionEvent.Execution.Succeeded.data)
  const ended = (kind: string) => ({
    sessionID: "ses_reply",
    reply: { kind, messageID: "msg_reply", line: "Two ways, I'd take the first" },
  })
  expect(decode(ended("decision"))).toMatchObject(ended("question"))
  expect(decode(ended("look"))).toMatchObject(ended("look"))
})
