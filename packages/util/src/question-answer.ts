export * as QuestionAnswer from "./question-answer.js"

// The person's answer to a chat's question, given in place (the workspace's `docs/specs/questions.md`): his words are the
// message's text, and its metadata names the question they answer. The service tells the model and CLIProxyPacer, and a
// view quotes it over his words.

/** The metadata key a message names the question it answers under. */
export const KEY = "openforge_answers"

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

/** What stands above the person's words for the model, its line break with it; nothing for a message that answers no question. */
export const quote = (metadata: Readonly<Record<string, unknown>> | undefined) => {
  const line = read(metadata)?.line
  return line ? `The person's answer to your question "${line}":\n` : undefined
}
