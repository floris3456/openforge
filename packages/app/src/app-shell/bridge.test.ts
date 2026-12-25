import { expect, test } from "bun:test"
import { Option } from "effect"
import { decodeShellMessage } from "./bridge"

const read = (data: Parameters<typeof decodeShellMessage>[0]) => Option.getOrUndefined(decodeShellMessage(data))

const hear = (message: Parameters<typeof decodeShellMessage>[0]) => read(JSON.stringify(message))

test("the shell's messages come through", () => {
  expect(hear({ type: "back" })).toEqual({ type: "back" })
  expect(hear({ type: "open", chat: "ses_abc123" })).toEqual({ type: "open", chat: "ses_abc123" })
  expect(hear({ type: "shown", active: false })).toEqual({ type: "shown", active: false })
  expect(hear({ type: "insets", top: 24, bottom: 16, keyboard: 0 })).toEqual({
    type: "insets",
    top: 24,
    bottom: 16,
    keyboard: 0,
  })
})

test("a chat is only ever an id, never a way to another page", () => {
  const chats = ["../settings", "ses_a/../../x", "https://example.com", "", 7]
  chats.forEach((chat) => expect(hear({ type: "open", chat })).toBeUndefined())
})

test("a message of a later shell or another shape is left alone", () => {
  const strange = [{ type: "later" }, { type: "shown" }, null, 3, "back", []]
  strange.forEach((message) => expect(hear(message)).toBeUndefined())
  expect(read("{")).toBeUndefined()
  expect(read({ type: "back" })).toBeUndefined()
})

test("a measure that is no height counts as none", () => {
  expect(hear({ type: "insets", top: -5, bottom: "20", keyboard: null })).toEqual({
    type: "insets",
    top: 0,
    bottom: 0,
    keyboard: 0,
  })
})
