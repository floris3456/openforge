import type { OpenCodeClient, PacerEntry, PacerQuestion, PacerReply, SessionMessageInfo } from "@opencode/client"
import { ReplyHeader } from "@opencode/util/reply-header"
import { createSignal } from "solid-js"

// openforge (the workspace's spec `docs/specs/questions.md`): what the Replies screen lists, each part a page at a time.

/** One row of the screen, and what shows of it whole. */
export type Written = {
  readonly key: string
  readonly part: "question" | "reply" | "decision" | "memory"
  readonly label?: ReplyHeader.Label
  /** Its first line or its headline, and what stands under that in the row. */
  readonly name: string
  readonly more: string
  /** Markdown. */
  readonly text: string
  readonly by?: string
  readonly at: number
  readonly sessionID?: string
  readonly messageID?: string
  readonly question?: PacerQuestion
  /** What became of a question the reply asked, as CLIProxyPacer's log has it. */
  readonly asked?: PacerReply["question"]
  /** A standing rule: all of them come with the first page, however old. */
  readonly rule?: true
}

type Page<Item> = { readonly items: readonly Item[]; readonly next?: string }

/** A list read a page at a time, the newest first; what comes in later stands on top. */
export function createPages<Item extends { readonly key: string }>(read: (cursor?: string) => Promise<Page<Item>>) {
  const [held, setHeld] = createSignal<{ items: readonly Item[]; next?: string }>()
  const [failed, setFailed] = createSignal(false)
  let reading = false
  const get = async (cursor: string | undefined, keep: (page: Page<Item>) => void) => {
    if (reading) return
    reading = true
    await read(cursor).then(
      (page) => {
        keep(page)
        setFailed(false)
      },
      () => setFailed(true),
    )
    reading = false
  }
  return {
    /** Undefined until the first page is there. */
    items: () => held()?.items,
    failed,
    whole: () => held() !== undefined && held()!.next === undefined,
    refresh: () =>
      get(undefined, (page) =>
        setHeld((was) => {
          if (!was) return page
          const fresh = new Set(page.items.map((item) => item.key))
          return { items: [...page.items, ...was.items.filter((item) => !fresh.has(item.key))], next: was.next }
        }),
      ),
    more: async () => {
      const next = held()?.next
      if (next === undefined) return
      await get(next, (page) =>
        setHeld((was) => {
          const known = new Set(was!.items.map((item) => item.key))
          return { items: [...was!.items, ...page.items.filter((item) => !known.has(item.key))], next: page.next }
        }),
      )
    },
  }
}

const PAGE = 50

/** The chat's replies: each message that ended a turn, not those between two tools. */
export async function readReplies(
  api: OpenCodeClient,
  sessionID: string,
  chat: { readonly top: boolean } | undefined,
  cursor?: string,
): Promise<Page<Written>> {
  const page = await api.message.list(
    cursor === undefined
      ? { sessionID, type: "assistant", order: "desc", limit: PAGE }
      : { sessionID, cursor, limit: PAGE },
  )
  const next = page.data.length > 0 ? (page.cursor.next ?? undefined) : undefined
  return { items: page.data.flatMap((message) => replyOf(message, chat, sessionID)), next }
}

function replyOf(
  message: SessionMessageInfo,
  chat: { readonly top: boolean } | undefined,
  sessionID: string,
): Written[] {
  if (message.type !== "assistant" || message.time.completed === undefined || message.finish === "tool-calls") return []
  const said = message.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : []))
  if (said.length === 0) return []
  const first = chat ? ReplyHeader.shown(said[0]!, { top: chat.top, writing: false }) : { text: said[0]!.trim() }
  const text = [first.text, ...said.slice(1)].join("\n\n")
  return [
    {
      key: message.id,
      part: "reply",
      ...("label" in first && first.label ? { label: first.label } : {}),
      ...parted(text),
      text,
      at: message.time.completed,
      sessionID,
      messageID: message.id,
    },
  ]
}

export function questionOf(question: PacerQuestion, chat: string | undefined): Written {
  const { review } = question
  const where = review
    ? [review.step?.title ?? review.title, review.item === undefined ? undefined : `item ${review.item}`]
    : [chat]
  return {
    key: question.id,
    part: "question",
    label: "question",
    name: parted(question.line).name || question.line,
    more: where.filter(Boolean).join(", "),
    text: question.options
      ? `${question.text}\n\n${question.options.map((option, index) => `${index + 1}. ${option}`).join("\n")}`
      : question.text,
    at: question.at,
    ...(question.sessionID ? { sessionID: question.sessionID } : {}),
    ...(question.messageID ? { messageID: question.messageID } : {}),
    question,
  }
}

/** A reply of the project's; `chat` is its chat's title, where that is another than the shown one. */
export function projectReplyOf(reply: PacerReply, chat: string | undefined): Written {
  const line = parted(reply.text)
  return {
    key: reply.messageID ?? `reply.${reply.id}`,
    part: "reply",
    ...(reply.label ? { label: reply.label } : {}),
    name: line.name,
    more: chat ?? line.more,
    text: reply.text,
    ...(chat ? { by: chat } : {}),
    at: reply.at,
    ...(reply.sessionID ? { sessionID: reply.sessionID } : {}),
    ...(reply.messageID ? { messageID: reply.messageID } : {}),
    ...(reply.question ? { asked: reply.question } : {}),
  }
}

export function entryOf(entry: PacerEntry): Written {
  const parts = parted(entry.text)
  return {
    key: entry.id,
    part: entry.kind === "memory" ? "memory" : "decision",
    ...(entry.headline ? { name: entry.headline, more: plain(entry.text) } : parts),
    text: [
      ...(entry.headline ? [`**${entry.headline}**`] : []),
      entry.text,
      ...(entry.basis ? [`---\n\n${entry.basis}`] : []),
    ].join("\n\n"),
    ...(entry.by ? { by: entry.by } : {}),
    ...(entry.kind === "rule" ? { rule: true as const } : {}),
    at: entry.at,
    ...(entry.sessionID ? { sessionID: entry.sessionID } : {}),
  }
}

const LEAD = /^\s*(?:#{1,6}\s+|[-*+>]\s+|\d+\.\s+)/
const FENCE = /^\s*(?:```|~~~)/
const MARKS =
  /\*\*(.+?)\*\*|~~(.+?)~~|(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\p{L}\p{N}*])|`([^`]+)`|\[([^\]]+)\]\([^)]*\)/gu

/** Whether a line says something: a code block's opening names only its language. */
const worded = (line: string) => /[\p{L}\p{N}]/u.test(line.replace(LEAD, "")) && !FENCE.test(line)

const unmarked = (text: string): string =>
  text.replace(MARKS, (_, bold, struck, slanted, code, link) => code ?? unmarked(bold ?? struck ?? slanted ?? link))

/** A text as one line of running words. */
const plain = (text: string) =>
  unmarked(
    text
      .split("\n")
      .filter(worded)
      .map((line) => line.replace(LEAD, "").trim())
      .join(" "),
  )

/** A text's first line with words, and what follows it, both as running words. */
export function parted(text: string) {
  const lines = text.split("\n")
  const first = lines.findIndex(worded)
  return first === -1
    ? { name: text.trim(), more: "" }
    : { name: plain(lines[first]!), more: plain(lines.slice(first + 1).join("\n")) }
}

/** Whether a row holds all of the words. */
export function holds(one: Written, words: string) {
  const text = `${one.name} ${one.text}`.toLowerCase()
  return words
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word))
}
