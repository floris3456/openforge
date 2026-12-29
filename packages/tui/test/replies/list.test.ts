import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { labelled, openQuestions } from "../../src/replies/list"
import { ageOf } from "../../src/util/age"

// The workspace's spec docs/specs/toolbar.md: a chat's labelled replies, and the one rule of which questions are open.

const user = (id: string) =>
  ({ type: "user", id, text: "words", time: { created: 1 } }) as unknown as SessionMessageInfo
const reply = (id: string, text: string, completed: number | undefined = 5) =>
  ({
    type: "assistant",
    id,
    time: { created: 1, completed },
    content: [
      { type: "reasoning", text: "thinking" },
      { type: "text", text },
    ],
  }) as unknown as SessionMessageInfo
const ids = (list: readonly { id: string }[]) => list.map((one) => one.id)
const top = { top: true }

test("the replies with a label, the newest first, each without its header", () => {
  const messages = [
    reply("a", "[person: done] Finished\nand more"),
    reply("b", "Nothing said of it"),
    reply("c", "[person: look]\n\nThe page is up"),
    { ...reply("d", "[person: question] Still being written"), time: { created: 1 } } as SessionMessageInfo,
  ]
  expect(labelled(messages, top)).toEqual([
    { id: "c", kind: "look", line: "The page is up", text: "The page is up", at: 5 },
    { id: "a", kind: "done", line: "Finished", text: "Finished\nand more", at: 5 },
  ])
  // A main chat's are for the person, a subagent's for the chat that started it.
  expect(labelled([reply("e", "[parent: done] Finished")], top)).toEqual([])
  expect(ids(labelled([reply("e", "[parent: done] Finished")], { top: false }))).toEqual(["e"])
  expect(labelled(messages, undefined)).toEqual([])
})

test("a question is open until the person writes in the chat", () => {
  const messages = [
    reply("q1", "[person: question] First?"),
    user("u1"),
    reply("q2", "[person: question] Second?"),
    reply("d1", "[person: decision] A choice"),
    reply("q3", "[person: question] Third?"),
    reply("p1", "Went on"),
  ]
  // An old Decision reads as a Question.
  expect(ids(openQuestions(messages, top))).toEqual(["q3", "d1", "q2"])
  expect(openQuestions([...messages, user("u2")], top)).toEqual([])
})

test("an age is in minutes, then hours, then days", () => {
  const minute = 60_000
  expect([0, 5, 59, 60, 47 * 60, 72 * 60].map((ago) => ageOf(0, ago * minute))).toEqual([
    "0m",
    "5m",
    "59m",
    "1h",
    "47h",
    "3d",
  ])
  expect(ageOf(10, 0)).toBe("0m")
})
