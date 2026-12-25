import { describe, expect, test } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerLinks } from "@opencode/core/pacer/links"
import { Provider } from "@opencode/core/provider"

// Put together from parts: a whole one in this file would be read, and perhaps changed, by the server on its way.
const link = (name: string) => "\u2039" + "url:" + name + "\u203a"
const one = link("github.com/f7d4htd")
const two = link("5g6sys9")
const pacer = Provider.ID.make(String(PacerEndpoint.id))
const note = (tool: string, input: unknown) => PacerLinks.note(pacer, tool, input)
const ONE = `The short link ${one} stands for no address this chat was given, so this call ran with it as it is. Write the address in full.`

describe("a short link the model made up", () => {
  test("is named for any tool that asks for it, wherever in the input it stands", () => {
    expect(note("webfetch", { url: one })).toBe(ONE)
    expect(note("shell", { command: `git ls-remote ${one}.git HEAD 2>&1 | head -3` })).toBe(ONE)
    expect(note("web_extract", { urls: ["https://example.com/a", one] })).toBe(ONE)
    expect(note("a_tool_server_open", { page: { at: [{ link: one }] } })).toBe(ONE)
    expect(note("webfetch", { url: two })).toContain(two)
  })

  test("is named once, and several in one sentence", () => {
    expect(note("shell", { command: `curl -s "${one}"; curl -s "${one}$L/"` })).toBe(ONE)
    expect(note("shell", { command: `for u in "${one}" "${two}"; do curl -s "$u"; done` })).toBe(
      `The short links ${one} and ${two} stand for no address this chat was given, so this call ran with them as they are. Write each address in full.`,
    )
  })

  test("is named where a Code Mode script asks for it, by itself or by a tool", () => {
    expect(note("execute", { code: `const r = await fetch("${one}")` })).toBe(ONE)
    expect(note("execute", { code: `return tools.web_extract({ urls: ["${one}"] })` })).toBe(ONE)
  })

  test("is not named where nothing asks for it: a full address, a hidden secret, other brackets", () => {
    expect(note("webfetch", { url: "https://github.com/anomalyco/opencode" })).toBeUndefined()
    expect(
      note("shell", { command: `echo ${"\u2039" + "secret:abc1234" + "\u203a"} \u2039url:\u203a <url:a/b>` }),
    ).toBeUndefined()
    expect(note("shell", undefined)).toBeUndefined()
  })

  test("means nothing in a chat that doesn't go through CLIProxyPacer", () => {
    expect(PacerLinks.note(Provider.ID.make("anthropic"), "webfetch", { url: one })).toBeUndefined()
  })
})

describe("a short link that is only written or quoted", () => {
  test("is no failed call for the tools that keep, look for or hand on text", () => {
    expect(note("write", { path: "a.test.ts", content: `const link = "${one}"` })).toBeUndefined()
    expect(note("edit", { path: "a.ts", oldString: one, newString: two })).toBeUndefined()
    expect(note("patch", { patchText: `+const link = "${one}"` })).toBeUndefined()
    expect(note("grep", { pattern: one })).toBeUndefined()
    expect(note("question", { questions: [{ question: `Is ${one} right?` }] })).toBeUndefined()
    expect(note("subagent", { prompt: `Look into ${one}` })).toBeUndefined()
  })

  // Every other form that stood in a day's calls: an agent's search for such links.
  test("nor is a search for the form itself, or its description", () => {
    const [open, close] = ["\u2039" + "url:", "\u203a"]
    for (const text of [
      `${open}[^${close}]{1,120}${close}`,
      `${open}([^${close}\\s]{1,128})${close}`,
      `${open}(?:[^/]*/)?[a-z2-7]{4,52}${close}`,
      `${open}host/${close}`,
      `${open}host/name${close}`,
      `${open}\u2026${close}`,
    ])
      expect(note("shell", { command: `python3 -c "re.compile(r'${text}')"` })).toBeUndefined()
  })
})
