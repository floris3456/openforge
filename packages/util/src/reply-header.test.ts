import { describe, expect, test } from "bun:test"
import { PersonReply } from "@opencode/schema/person-reply"
import { ReplyHeader } from "./reply-header.js"

const top = { top: true, writing: false }
const writing = { top: true, writing: true }

describe("ReplyHeader", () => {
  test("each kind of each side, no matter of case and spaces", () => {
    for (const kind of PersonReply.KINDS)
      expect(ReplyHeader.person(` [Person:  ${kind.toUpperCase()} ]  The outcome.\nMore.`)).toEqual({
        kind,
        text: "The outcome.\nMore.",
      })
    for (const kind of ReplyHeader.PARENT)
      expect(ReplyHeader.parent(`[parent: ${kind}] The outcome.`)).toEqual({ kind, text: "The outcome." })
  })

  // Replies from before the label Decision went, and those of chats that are told of labels anew at their next compaction.
  test("a decision for the person is a question; a subagent's for its parent stays one", () => {
    expect(PersonReply.KINDS).not.toContain("decision")
    expect(ReplyHeader.person("[Person: Decision ] Two ways.")).toEqual({ kind: "question", text: "Two ways." })
    expect(ReplyHeader.shown("[person: decision] Two ways.", top)).toEqual({ label: "question", text: "Two ways." })
    expect(ReplyHeader.shown("[parent: decision] Two ways.", { ...top, top: false })).toEqual({
      label: "decision",
      text: "Two ways.",
    })
  })

  test("one side's header is ordinary text to the other, and so is an unknown kind or one further on", () => {
    for (const text of ["[parent: done] x", "[person: ready] x", "First.\n[person: done] x", "Say [person: done]"])
      expect(ReplyHeader.person(text)).toEqual({ text })
    for (const text of ["[person: done] x", "[parent: look] x"]) expect(ReplyHeader.parent(text)).toEqual({ text })
  })

  test("the line is the first with words, cut by characters", () => {
    expect(ReplyHeader.line(ReplyHeader.person("[person: look] Here it is.\nMore.").text, 240)).toBe("Here it is.")
    expect(ReplyHeader.line(ReplyHeader.person("[person: look]\n\nHere it is.\nMore.").text, 240)).toBe("Here it is.")
    expect(ReplyHeader.line("😀😀😀", 2)).toBe("😀😀")
    expect(ReplyHeader.line("", 240)).toBe("")
  })

  test("a view drops either side's header in every chat, and labels the one for whom the chat reports to", () => {
    expect(ReplyHeader.shown("[person: question] Which one?", top)).toEqual({ label: "question", text: "Which one?" })
    expect(ReplyHeader.shown("\n\n[person: done]\n\nAll of it.", top)).toEqual({ label: "done", text: "All of it." })
    expect(ReplyHeader.shown("[person: question] Which one?", { ...top, top: false })).toEqual({ text: "Which one?" })
    expect(ReplyHeader.shown("[parent: done] All of it.", top)).toEqual({ text: "All of it." })
    expect(ReplyHeader.shown("[parent: done] All of it.", { ...top, top: false })).toEqual({
      label: "done",
      text: "All of it.",
    })
    expect(ReplyHeader.shown("[x] is a box", top)).toEqual({ text: "[x] is a box" })
  })

  test("while it is written, no part of a header shows at any character", () => {
    for (const header of ["[person: done]", "[PERSON:  blocked ]", "[person: decision]", "[parent: question]"]) {
      const reply = `${header} The outcome.`
      for (let end = 1; end <= reply.length; end++) {
        const { text } = ReplyHeader.shown(reply.slice(0, end), writing)
        expect("The outcome.".startsWith(text)).toBe(true)
      }
    }
  })

  test("while it is written, what can no longer become a header shows at once", () => {
    for (const text of ["[pe r", "[person: ready", "[person: done x", "[link](x)", "Then", "[parent: look"])
      expect(ReplyHeader.shown(text, writing).text).toBe(text)
    // A finished reply shows what it is, however much it looks like the start of one.
    expect(ReplyHeader.shown("[person: do", top).text).toBe("[person: do")
  })

  test("a title is the first line with words, and isn't said again under it", () => {
    expect(ReplyHeader.titled("The outcome.\n\nMore.\n- a")).toEqual({ title: "The outcome.", text: "More.\n- a" })
    expect(ReplyHeader.titled("\n\n## Two ways\nThe first.")).toEqual({ title: "Two ways", text: "The first." })
    expect(ReplyHeader.titled("Only this.")).toEqual({ title: "Only this.", text: "" })
    for (const text of [
      "",
      "- first\n- second",
      "1. one",
      "```ts\na\n```",
      "| a | b |\n|---|---|",
      "> said",
      "![](a.png)",
    ])
      expect(ReplyHeader.titled(text)).toEqual({ text })
  })
})
