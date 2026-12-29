import { createHash } from "node:crypto"
import { describe, expect, test } from "bun:test"
import { Media, Message, TextPart } from "@opencode/ai/effect"
import { SessionSender } from "@opencode/core/session/sender"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { FileAttachment } from "@opencode/schema/prompt"
import { Model } from "@opencode/schema/model"
import { Base64 } from "@opencode/schema/prompt"
import { SessionMessage } from "@opencode/schema/session-message"
import { Provider } from "@opencode/schema/provider"
import { DateTime } from "effect"

// What the messages since a chat was last idle say about its turn; `turn-sender.test.ts` in the server package runs
// each way a turn starts through the routes.

const user = (sender: string | null, after: number | null = null, ended = false) => ({
  type: "user",
  sender,
  after,
  ended,
})
const note = (sender: string | null, after: number | null = null, ended = false) => ({
  type: "synthetic",
  sender,
  after,
  ended,
})

describe("SessionSender.fold", () => {
  test("a note openforge injects is an agent's; one with a person's answer in it is unknown", () => {
    expect(SessionSender.fold([note(null)]).sender).toBe("agent")
    expect(SessionSender.fold([note("unknown")]).sender).toBeUndefined()
  })

  test("what openforge adds beside a prompt changes nothing", () => {
    for (const sender of ["person", "script", "agent"])
      expect(SessionSender.fold([note(null), user(sender), note(null), note(null, 5)]).sender).toBe(sender as never)
    expect(SessionSender.fold([user(null), note(null)]).sender).toBeUndefined()
  })

  test("a mark no release wrote is unknown, never a person", () => {
    expect(SessionSender.fold([user("someone")]).sender).toBeUndefined()
    expect(SessionSender.fold([note("someone")]).sender).toBeUndefined()
  })

  test("a loop's round after the person's turn is the agent's, until the person writes", () => {
    const rounds = [user("person"), note(null, 3, true), note(null, 6, true)]
    expect(SessionSender.fold(rounds.slice(0, 1)).sender).toBe("person")
    expect(SessionSender.fold(rounds).sender).toBe("agent")
    expect(SessionSender.fold([...rounds, user("person", 9)]).sender).toBe("person")
    // It stays the person's to the turn's end, whatever arrives.
    expect(SessionSender.fold([...rounds, user("person", 9), user("agent", 12), user(null, 15)]).sender).toBe("person")
  })

  test("a skill activated over the API, or a turn resumed without a message, can't be told", () => {
    expect(SessionSender.fold([{ type: "skill", sender: null, after: null, ended: false }]).sender).toBeUndefined()
    expect(SessionSender.fold([]).sender).toBeUndefined()
    expect(SessionSender.fold([note(null, 3)]).sender).toBeUndefined()
    expect(SessionSender.fold([note(null, 3), user("person", 6)]).sender).toBe("person")
    expect(SessionSender.fold([note(null, 3), user("agent", 6, true)]).sender).toBe("agent")
  })
})

describe("the questions a turn answers", () => {
  const answer = (question: string, after: number | null = null, ended = false) => ({
    ...user("person", after, ended),
    answers: JSON.stringify({ question, message: "msg_1", line: "Which wood?" }),
  })

  test("those of all its messages, and none of the turn before", () => {
    expect(SessionSender.fold([answer("q1"), user("person"), answer("q2", 3)], 3).answers).toEqual(["q1", "q2"])
    expect(SessionSender.fold([answer("q1"), user("person", 3, true)], 3).answers).toEqual([])
    expect(SessionSender.fold([{ ...answer("q1"), answers: '{"question":4}' }]).answers).toEqual([])
  })

  test("a turn starts until its first step has run", () => {
    expect(SessionSender.fold([user("person")], null).starts).toBe(true)
    expect(SessionSender.fold([user("person")], 3).starts).toBe(false)
    expect(SessionSender.fold([user("person"), user("person", 3, true)], 3).starts).toBe(true)
    expect(SessionSender.fold([user("person"), user("person", 3)], 3).starts).toBe(false)
    expect(SessionSender.fold([], null).starts).toBe(false)
  })
})

describe("SessionSender.list", () => {
  const time = { created: DateTime.makeUnsafe(0) }
  const id = (name: string) => SessionMessage.ID.make(`msg_${name}`)
  const sent = (name: string, text: string, sender?: string, more: object = {}) =>
    SessionMessage.User.make({
      id: id(name),
      type: "user",
      text,
      time,
      ...(sender === undefined ? {} : { metadata: { openforge_sender: sender } }),
      ...more,
    })
  const injected = (name: string, text: string, metadata?: Record<string, unknown>) =>
    SessionMessage.Synthetic.make({ id: id(name), type: "synthetic", text, reminder: true, time, metadata })
  const model = Model.Ref.make({ id: Model.ID.make("claude-opus-5-6"), providerID: Provider.ID.make("cliproxypacer") })
  const request = (stored: ReadonlyArray<SessionMessage.Info>) => toLLMMessages(stored, model)
  const list = (stored: ReadonlyArray<SessionMessage.Info>, messages = request(stored)) =>
    SessionSender.list(messages, stored)
  // As a server finds an entry: by the text's own bytes, wherever it stands.
  const print = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16)

  test("names each text of the request by the first 16 digits of its SHA-256", () => {
    expect(
      list([sent("1", "go on", "person"), sent("2", "a report", "agent"), sent("3", "nightly", "script")]),
    ).toEqual(["person:b5013eb1c1b2db1f", `agent:${print("a report")}`, `script:${print("nightly")}`])
    expect(list([sent("1", "Größe 👍", "person")])).toEqual([`person:${print("Größe 👍")}`])
  })

  test("a message without a mark, or with one nobody knows, is unknown; openforge's own is an agent's", () => {
    expect(list([sent("1", "older client"), sent("2", "newer client", "robot"), injected("3", "a job ended")])).toEqual(
      [
        `unknown:${print("older client")}`,
        `unknown:${print("newer client")}`,
        `agent:${print("<system-reminder>\na job ended\n</system-reminder>")}`,
      ],
    )
  })

  test("a person's are only the words he sent: no text made for him, nor what came with it", () => {
    const paste = "log line"
    const skill = { id: "s", name: "S", text: "the skill's text" }
    const file = FileAttachment.make({
      data: Base64.make(Buffer.from("a file's text").toString("base64")),
      mime: "text/plain",
      name: "a.txt",
      source: { type: "inline" },
    })
    const stored = [
      injected("1", "A goal is now active", { openforge_sender: "person" }),
      sent("2", "Please analyze this codebase", undefined, {
        metadata: { ...SessionSender.mark("person"), ...SessionSender.MADE },
      }),
      sent("3", `see ${paste}`, "person", {
        pastes: [{ start: 4, end: 4 + paste.length }],
        skills: [skill],
        files: [file],
      }),
    ]
    const texts = request(stored).flatMap((message) =>
      message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
    )
    expect(texts).toHaveLength(5)
    expect(texts[3]).toBe("see <paste>log line</paste>")
    expect(list(stored)).toEqual(texts.map((text, index) => `${index === 3 ? "person" : "unknown"}:${print(text)}`))
  })

  test("a text of two senders is unknown, wherever the two stand; one sent twice by one sender is his once", () => {
    const go = print("go on")
    expect(list([sent("1", "go on", "agent"), sent("2", "go on", "person")])).toEqual([`unknown:${go}`])
    expect(list([sent("1", "go on", "person"), sent("2", "go on")])).toEqual([`unknown:${go}`])
    expect(list([sent("1", "go on", "person"), sent("2", "go on", "agent"), sent("3", "go on", "person")])).toEqual([
      `unknown:${go}`,
    ])
    expect(list([sent("1", "go on", "person"), sent("2", "yes", "person"), sent("3", "go on", "person")])).toEqual([
      `person:${print("yes")}`,
      `person:${go}`,
    ])
    // Also where the other one is older than the list reaches.
    const between = Array.from({ length: 80 }, (_, index) => sent(`b${index}`, `note ${index}`, "agent"))
    expect(list([sent("1", "go on", "agent"), ...between, sent("2", "go on", "person")]).at(-1)).toBe(`unknown:${go}`)
  })

  test("what a hook changed or added is unknown, and so is a message of no stored one", () => {
    const stored = [sent("1", "deploy it", "person")]
    const changed = [
      Message.make({ id: "msg_1", role: "user", content: "deploy it all" }),
      Message.make({ role: "user", content: "deploy it" }),
      Message.make({ role: "assistant", content: "deploy it, then" }),
    ]
    expect(list(stored, changed)).toEqual([`unknown:${print("deploy it all")}`, `unknown:${print("deploy it")}`])
  })

  test("the newest 64 texts are listed, in less than 2 KB however long the chat; blank ones and pictures aren't", () => {
    const many = Array.from({ length: 500 }, (_, index) => sent(`${index}`, `message ${index}`, "unknown"))
    const listed = list(many)
    expect(listed).toEqual(many.slice(-64).map((message) => `unknown:${print(message.text)}`))
    expect(listed.join(", ").length).toBeLessThan(2_000)
    const picture = { type: "media" as const, media: Media.base64("AAAA", "image/png") }
    expect(list([], [Message.make({ role: "user", content: [TextPart.make(" \n"), picture] })])).toEqual([])
  })
})
