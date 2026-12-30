export * as QuestionAnswer from "./question-answer.js"

// What a message of the person's belongs to (the workspace's `docs/specs/questions.md`): the question he answers in place,
// or the reply he writes about. His words are the message's text, and its metadata names the other. The service tells the
// model, and CLIProxyPacer of an answer alone; a view quotes the line over his words.

/** The metadata key a message names the question it answers under. */
export const KEY = "openforge_answers"

/** The metadata key a message names what it is about under, where he answers no open question. */
export const ABOUT = "openforge_about"

export interface About {
  /** The message that is the reply, when it is known. */
  readonly message?: string
  /** The reply's first line in plain words, or the decision's headline. */
  readonly line: string
  /** Set for what is no reply. */
  readonly what?: "decision"
}

export interface Answer {
  /** The question's id on CLIProxyPacer, handed back as it came. */
  readonly question: string
  /** The message that asked, when it is known. */
  readonly message?: string
  /** The question in one line. */
  readonly line: string
}

/** The question a message's metadata names; undefined for none, or for one that isn't whole. */
export const read = (metadata: Readonly<Record<string, unknown>> | undefined): Answer | undefined => {
  const found = metadata?.[KEY]
  if (typeof found !== "object" || found === null) return undefined
  const { question, message, line } = found as Readonly<Record<string, unknown>>
  if (typeof question !== "string" || question === "" || typeof line !== "string") return undefined
  return { question, line: line.trim(), ...(typeof message === "string" && message !== "" ? { message } : {}) }
}

/** What a message that answers no question is about; undefined for none, or without a line. */
export const about = (metadata: Readonly<Record<string, unknown>> | undefined): About | undefined => {
  const found = metadata?.[ABOUT]
  if (typeof found !== "object" || found === null || read(metadata)) return undefined
  const { message, line, what } = found as Readonly<Record<string, unknown>>
  if (typeof line !== "string" || line.trim() === "") return undefined
  return {
    line: line.trim(),
    ...(typeof message === "string" && message !== "" ? { message } : {}),
    ...(what === "decision" ? { what } : {}),
  }
}

/** What stands above the person's words for the model, its line break with it; nothing for a message that names nothing. */
export const quote = (metadata: Readonly<Record<string, unknown>> | undefined) => {
  const answered = read(metadata)?.line
  if (answered) return `The person's answer to your question "${answered}":\n`
  const written = about(metadata)
  if (written === undefined) return undefined
  return `The person writes about ${written.what === "decision" ? "the decision" : "your reply"} "${written.line}":\n`
}
