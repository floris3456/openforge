import { describe, expect, test } from "bun:test"
import { ProviderShared } from "@opencode/ai/openforge"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { BackgroundResult } from "@opencode/core/session/background-result"
import { SessionMessage } from "@opencode/core/session/message"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { Location } from "@opencode/schema/location"
import { Base64, FileAttachment, SkillAttachment } from "@opencode/schema/prompt"
import { AbsolutePath } from "@opencode/schema/schema"
import { Shell } from "@opencode/schema/shell"
import { Skill } from "@opencode/schema/skill"
import { QuestionAnswer } from "@opencode/util/question-answer"
import { messageToText } from "@opencode/core/session/recent-text"
import { DateTime } from "effect"
import { readdirSync, readFileSync } from "fs"
import path from "path"

// openforge: what CLIProxyPacer lists as the person's earlier messages after a summary is every user text it can't tell
// is injected: a `<system-reminder>` span, or a text starting with an opening of its `WRAPPERS`
// (repos/cliproxypacer `crates/cpa-server/src/compaction_users.rs`). An injected text that is neither is listed as if
// the person typed it (the owner's list of 2026-12-13 held ten subagent reports). These tests fail when openforge adds
// such a text: mark it as a reminder, or give it a fixed opening and add a row for that opening there and here.

/** The openings of `WRAPPERS` that openforge's own renders start with. */
const OPENINGS = [
  "The working directory has been changed to ",
  "The following shell command was executed by the user:",
  "<conversation-checkpoint>",
  "<subagents> lists this session's",
  "<background-work> lists this session's",
  "The skills you used before this checkpoint, as loading them again gives them:",
  "Attached file: ",
  "Attached directory: ",
  "<skill_content ",
  "[Image ",
  "<system-update>",
  // Reports stored unmarked before reports were marked.
  "<background-result ",
]

/** Closed openings whose text after the close CLIProxyPacer reads again. */
const CLOSES: Record<string, string> = {
  "<conversation-checkpoint>": "</conversation-checkpoint>",
  "<system-update>": "</system-update>",
  "<skill_content ": "</skill_content>",
}

const dropped = (text: string): boolean => {
  const trimmed = text.trim()
  if (trimmed === "") return true
  if (trimmed.startsWith("<system-reminder>") && trimmed.endsWith("</system-reminder>")) return true
  const opening = OPENINGS.find((open) => trimmed.startsWith(open))
  if (opening === undefined) return false
  const close = CLOSES[opening]
  if (close === undefined) return true
  const end = trimmed.indexOf(close)
  return end === -1 || dropped(trimmed.slice(end + close.length))
}

const created = DateTime.makeUnsafe(0)
const id = (value: string) => SessionMessage.ID.make(`msg_${value}`)
const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") })
const TYPED = "Typed by the person."
const skill = SkillAttachment.make({
  id: Skill.ID.make("rust"),
  name: Skill.Name.make("rust"),
  text: '<skill_content name="rust">\n# Skill: rust\n\nUse cargo.\n</skill_content>',
})
const metadata = {
  subagents: [{ id: "ses_child", agent: "explore", title: "Search", status: "running" }],
  background: [{ kind: "shell", sessionID: "ses_parent", shellID: "sh_dev", command: "bun dev" }],
  skills: [{ id: "rust", content: '<skill_content name="rust">\nUse cargo.\n</skill_content>' }],
}
const report = (state: string) =>
  BackgroundResult.render(`kind="subagent" sessionID="ses_child" state="${state}" description="Search"`, "Found it.")

/** One of each history entry `to-llm-message.ts` renders as a user text. */
const history: SessionMessage.Info[] = [
  SessionMessage.LocationSwitched.make({
    id: id("location"),
    type: "location-switched",
    location: Location.Ref.make({ directory: AbsolutePath.make("/destination") }),
    previous: { location: Location.Ref.make({ directory: AbsolutePath.make("/project") }) },
    time: { created },
  }),
  SessionMessage.User.make({
    id: id("user"),
    type: "user",
    text: TYPED,
    skills: [skill],
    files: [
      FileAttachment.make({
        data: Base64.make(Buffer.from("notes").toString("base64")),
        mime: "text/plain",
        source: { type: "inline" },
        name: "notes.txt",
      }),
      FileAttachment.make({
        data: Base64.make(Buffer.from("a.ts").toString("base64")),
        mime: "application/x-directory",
        source: { type: "uri", uri: "file:///project/src" },
        name: "src/",
      }),
      FileAttachment.make({
        data: Base64.make("aGVsbG8="),
        mime: "image/png",
        source: { type: "uri", uri: "file:///project/a.png" },
        name: "a.png",
      }),
    ],
    metadata: { imageLines: [null, null, "[Image 1: a.png, 5×5, shown at 5×5; see it again with image]"] },
    time: { created },
  }),
  SessionMessage.Synthetic.make({
    id: id("marked"),
    type: "synthetic",
    text: "Memory: a block",
    reminder: true,
    time: { created },
  }),
  SessionMessage.Synthetic.make({
    id: id("report"),
    type: "synthetic",
    text: report("completed"),
    reminder: true,
    metadata: { source: "subagent", reply: "done" },
    time: { created },
  }),
  // A line an earlier release stored to open a run of reports, which reaches the model as nothing.
  SessionMessage.Synthetic.make({
    id: id("earlier-opening"),
    type: "synthetic",
    text: "they waited 15 minutes",
    metadata: { source: "digest" },
    time: { created },
  }),
  SessionMessage.Shell.make({
    id: id("shell"),
    type: "shell",
    shellID: Shell.ID.make("sh_test"),
    status: "exited",
    command: "pwd",
    exit: 0,
    output: { output: "/project", cursor: 8, size: 8, truncated: false },
    time: { created, completed: created },
  }),
  SessionMessage.Compaction.make({
    id: id("checkpoint"),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: "Earlier work",
    metadata: { ...metadata, recent: "Recent work" },
    time: { created },
  }),
  SessionMessage.Compaction.make({
    id: id("native"),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: "",
    native: { messages: [{ role: "assistant", content: [{ type: "text", text: "kept" }] }] },
    metadata,
    time: { created },
  }),
  SessionMessage.Compaction.make({
    id: id("native-skills"),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: "",
    native: { messages: [{ role: "assistant", content: [{ type: "text", text: "kept" }] }] },
    metadata: { skills: metadata.skills },
    time: { created },
  }),
]

const userTexts = (messages: ReturnType<typeof toLLMMessages>) =>
  messages.flatMap((message) =>
    message.role !== "user"
      ? []
      : message.content.flatMap((part) => (part.type === "text" && part.text !== TYPED ? [part.text] : [])),
  )

const source = path.join(import.meta.dir, "../src")
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(path.join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [path.join(dir, entry.name)]
        : [],
  )

/** The argument of each call of `name` in `text`, up to its closing parenthesis. */
const calls = (text: string, name: string) => {
  const found: string[] = []
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    let depth = 0
    for (let i = at + name.length - 1; i < text.length; i++) {
      if (text[i] === "(") depth++
      if (text[i] === ")" && --depth === 0) {
        found.push(text.slice(at, i + 1))
        break
      }
    }
  }
  return found
}

describe("openforge's injected texts are what CLIProxyPacer leaves out of the person's messages", () => {
  test("every user text to-llm-message.ts renders itself is a reminder or starts with a dropped opening", () => {
    const texts = userTexts(toLLMMessages(history, model))
    // Every kind above renders: a new one in this list makes this test fail until its text is checked.
    expect(texts.length).toBe(12)
    expect(texts.filter((text) => !dropped(text))).toEqual([])
  })

  test("a system update on a route without native ones, and a background result, start with a dropped opening", () => {
    expect(dropped(ProviderShared.wrapSystemUpdate([{ text: "Instructions changed." }]))).toBe(true)
    expect(dropped(BackgroundResult.render('kind="shell" id="job_1" state="completed"', "done"))).toBe(true)
    expect(dropped(`${ProviderShared.wrapSystemUpdate([{ text: "x" }])}\n\n${TYPED}`)).toBe(false)
  })

  test("to-llm-message.ts renders no user text this test doesn't know of", () => {
    const text = readFileSync(path.join(source, "session/runner/to-llm-message.ts"), "utf8")
    // A new place that makes a user message or text part: add it to the history above, then change the count.
    expect({ users: text.split('role: "user"').length - 1, texts: text.split("TextPart.make(").length - 1 }).toEqual({
      users: 7,
      texts: 5,
    })
  })

  test("the question an answer was given to stays with the person's words: a short answer says nothing without it", () => {
    const answers = { [QuestionAnswer.KEY]: { question: "a.1", line: "Which wood?" } }
    const [message] = toLLMMessages(
      [SessionMessage.User.make({ id: id("answer"), type: "user", text: TYPED, metadata: answers, time: { created } })],
      model,
    )
    const texts = message!.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
    expect(texts).toEqual(['The person\'s answer to your question "Which wood?":\n', TYPED])
    expect(texts.filter(dropped)).toEqual([])
  })

  test("what a message is about stays with the person's words too, in the history and in a summary's recent part", () => {
    const says = (metadata: Record<string, unknown>) => {
      const message = SessionMessage.User.make({ id: id("about"), type: "user", text: TYPED, metadata, time: { created } })
      const texts = toLLMMessages([message], model)[0]!.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      expect(texts.filter(dropped)).toEqual([])
      expect(messageToText(message, false)).toBe(`[User]: ${texts.join("")}`)
      return texts
    }
    const about = { message: "msg_floor", line: "The floor is laid" }
    expect(says({ [QuestionAnswer.ABOUT]: about })).toEqual(['The person writes about your reply "The floor is laid":\n', TYPED])
    expect(says({ [QuestionAnswer.ABOUT]: { line: "Oak everywhere", what: "decision" } })).toEqual([
      'The person writes about the decision "Oak everywhere":\n',
      TYPED,
    ])
    // An answer to a question says so, whatever else stands on the message; one without a line names nothing.
    expect(says({ [QuestionAnswer.KEY]: { question: "a.1", line: "Which wood?" }, [QuestionAnswer.ABOUT]: about })).toEqual([
      'The person\'s answer to your question "Which wood?":\n',
      TYPED,
    ])
    expect(says({ [QuestionAnswer.ABOUT]: { message: "msg_floor", line: " " } })).toEqual([TYPED])
  })

  test("every synthetic message admitted to an inbox is marked as a reminder", () => {
    const unmarked = files(source).flatMap((file) =>
      calls(readFileSync(file, "utf8"), "SyntheticPayload.make(")
        // A copy of a stored item keeps its mark.
        .filter((call) => !/reminder: (true|message\.reminder)/.test(call))
        .map((call) => `${path.relative(source, file)}: ${call.slice(0, 120)}`),
    )
    expect(unmarked).toEqual([])
  })
})
