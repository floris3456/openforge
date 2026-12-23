import type { SessionMessageAssistant, SessionMessageAssistantReasoning, SessionMessageInfo } from "@opencode/client"
import { useData } from "../../context/data"

// openforge: which of a step's thoughts have a row, for the live rows, a rebuild and the row itself alike. A thought shows
// from its first moment, with or without text; one that ended without any keeps its row when the step's tokens count it.

/** The part ID of a thought nothing came of but its time: on a route whose thinking comes after the fact. */
export const UNSEEN_THOUGHT = "thinking"

export function reasoningContent(part: SessionMessageAssistantReasoning) {
  // OpenRouter encrypts some reasoning blocks; drop the placeholder.
  return part.text.replace("[REDACTED]", "").trim()
}

/**
 * The thought of a step whose route shows it after the fact, until its text comes, or for good when none does. `goes`:
 * whether a step without an end still goes on (`stepGoes`).
 */
export function unseenThought(
  message: SessionMessageAssistant,
  goes = true,
): SessionMessageAssistantReasoning | undefined {
  const { thinking, firstToken } = message.time
  if (thinking === undefined || message.retry || message.content[0]?.type === "reasoning") return
  if ((ended(message) || !goes) && (firstToken === undefined || !message.tokens?.reasoning)) return
  return { type: "reasoning", text: "", time: { created: thinking, completed: firstToken } }
}

/** Whether a reasoning part has a row. */
export function thoughtShows(part: SessionMessageAssistantReasoning, message: SessionMessageAssistant, goes = true) {
  if (reasoningContent(part)) return true
  if (part.time === undefined) return false
  if (!ended(message) && goes) return true
  return part.time.completed !== undefined && Boolean(message.tokens?.reasoning)
}

/**
 * Whether a step without an end still goes on. A service that stopped in the middle leaves one that never ends: a step
 * goes on only while its chat does, and only in the run that goes on now.
 */
export function stepGoes(data: ReturnType<typeof useData>, sessionID: string, message: SessionMessageAssistant) {
  if (ended(message) || data.session.status(sessionID) !== "running") return false
  const live = data.session.thinking(sessionID)
  if (live && live.assistantMessageID !== message.id) return false
  return message.time.created >= (data.session.get(sessionID)?.time.busy ?? 0)
}

function ended(message: SessionMessageAssistant) {
  return message.time.completed !== undefined
}

/** A step that thinks before it has a message, as one: what its row reads until `session.step.started`. */
export function thinkingStep(
  live: { readonly assistantMessageID: string; readonly since: number } | undefined,
): SessionMessageAssistant | undefined {
  if (!live) return
  return {
    id: live.assistantMessageID,
    type: "assistant",
    agent: "",
    model: { id: "", providerID: "" },
    content: [],
    time: { created: live.since, thinking: live.since },
  }
}

/** Reads the chat's messages, the step that thinks before it has one among them: also a retried one, over its wait. */
export function useStepMessage(sessionID: () => string) {
  const data = useData()
  return (messageID: string): SessionMessageInfo | undefined => {
    const live = data.session.thinking(sessionID())
    if (live?.assistantMessageID === messageID) return thinkingStep(live)
    return data.session.message.get(sessionID(), messageID)
  }
}

/**
 * Since when a thought that goes on counts. A step's first one may have a row since its request went, and turn out to
 * have begun later; that time never goes back while it runs, and its end puts it right.
 */
export function useThoughtSince(sessionID: () => string) {
  const data = useData()
  return (part: SessionMessageAssistantReasoning, message: SessionMessageAssistant) => {
    const created = part.time?.created
    const shown = data.session.thought(sessionID())
    if (created === undefined || shown?.assistantMessageID !== message.id) return created
    if (message.content.indexOf(part) > 0) return created
    return Math.min(created, shown.since)
  }
}

/** Whether a thought still goes on. */
export function useThoughtRuns(sessionID: () => string) {
  const data = useData()
  return (part: SessionMessageAssistantReasoning, message: SessionMessageAssistant) =>
    part.time?.completed === undefined && !message.retry && stepGoes(data, sessionID(), message)
}
