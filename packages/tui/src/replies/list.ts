import type { SessionMessageInfo } from "@opencode/client"
import type { PersonReply } from "@opencode/schema/person-reply"
import { ReplyHeader } from "@opencode/util/reply-header"

// openforge (the workspace's spec `docs/specs/toolbar.md`): a chat's replies that carry a label, and which of them wait
// for the person.

export type Reply = {
  /** The message that carries it. */
  readonly id: string
  readonly kind: PersonReply.Kind
  /** Its first line with words, without the header. */
  readonly line: string
  readonly text: string
  readonly at: number
}

/** The labelled replies among `messages`, the newest first; none where `chat` says replies take no header. */
export function labelled(
  messages: readonly SessionMessageInfo[],
  chat: { readonly top: boolean } | undefined,
): Reply[] {
  if (!chat) return []
  return messages
    .flatMap((message): Reply[] => {
      if (message.type !== "assistant" || message.time.completed === undefined) return []
      const first = message.content.find((part) => part.type === "text" && part.text.trim() !== "")
      if (first?.type !== "text") return []
      const shown = ReplyHeader.shown(first.text, { top: chat.top, writing: false })
      if (!shown.label) return []
      return [
        {
          id: message.id,
          kind: shown.label,
          line: ReplyHeader.line(shown.text, shown.text.length),
          text: shown.text,
          at: message.time.completed,
        },
      ]
    })
    .toReversed()
}

/**
 * The one place that says which questions are open, the newest first: for now a main chat's replies labelled Question
 * after which the person has written nothing in that chat. The owner's answer on when a question is dealt with, and the
 * server's log of replies, take this rule's place (workspace task cawdxnt6gyt3).
 */
export function openQuestions(messages: readonly SessionMessageInfo[], chat: { readonly top: boolean } | undefined) {
  const wrote = messages.findLastIndex((message) => message.type === "user")
  return labelled(messages.slice(wrote + 1), chat).filter((reply) => reply.kind === "question")
}
