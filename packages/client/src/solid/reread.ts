export * as Reread from "./reread"

import { SessionMessage } from "@opencode/schema/session-message"
import { unwrap } from "solid-js/store"
import type { OpenCodeEvent, SessionMessageAssistant, SessionMessageInfo } from "../promise"

// openforge (workspace task j0taphhk2bt3): a chat's messages are read again whenever it is opened or its connection comes
// back. Until the answer is here, events change what the screen has, and the answer is older than the last of them. So the
// events of that time are kept and those the answer doesn't hold are applied to it, as `data.ts` applies any event.

// What waits on the person (workspace task 9y963kyfz8c7) is read the same way. Its events have no number and need none:
// a request asked is there until its end is told, and one that ended never comes back.

type SessionEvent = Extract<OpenCodeEvent, { type: `session.${string}` }>

/** What an event changes, named as its read is; undefined for what no read keeps events for. */
function subject(event: OpenCodeEvent) {
  if (ofSession(event)) return `session.message:${event.data.sessionID}`
  switch (event.type) {
    case "permission.asked":
    case "permission.replied":
    case "permission.cancelled":
      return `session.permission:${event.data.sessionID}`
    case "form.created":
      return `session.form:${event.data.form.sessionID}`
    case "form.replied":
    case "form.cancelled":
      return `session.form:${event.data.sessionID}`
  }
}

/** What came during a read of one or more subjects: each one's events, in their order. */
type Meanwhile = (key: string) => readonly OpenCodeEvent[]

/** Keeps the events that come while something is read, for each of the reads that run. */
export function keeper() {
  const reads = new Map<string, Set<OpenCodeEvent[]>>()
  return {
    async during<T>(keys: readonly string[], read: (meanwhile: Meanwhile) => Promise<T>) {
      const kept = new Map(keys.map((key) => [key, [] as OpenCodeEvent[]]))
      kept.forEach((events, key) => reads.set(key, (reads.get(key) ?? new Set()).add(events)))
      try {
        return await read((key) => kept.get(key) ?? [])
      } finally {
        kept.forEach((events, key) => {
          const all = reads.get(key)
          all?.delete(events)
          if (all?.size === 0) reads.delete(key)
        })
      }
    },
    keep(event: OpenCodeEvent) {
      if (reads.size === 0) return
      const key = subject(event)
      if (key === undefined) return
      // A copy: the store takes over what an event holds, and laying the read over it changes that in place.
      reads.get(key)?.forEach((events) => events.push(structuredClone(event)))
    },
  }
}

/** The older messages just read, without those that a revert took away meanwhile. */
export function withoutReverted(messages: readonly SessionMessageInfo[], events: readonly OpenCodeEvent[]) {
  return events.reduce((left, event) => {
    if (event.type !== "session.revert.committed") return left
    const at = left.findIndex((message) => message.id === event.data.to)
    // A boundary that isn't among them is among the newer ones, or older than all of these.
    const position = at === -1 ? left.findIndex((message) => message.id >= event.data.to) : at
    return position === -1 ? left : left.slice(0, position)
  }, messages)
}

/**
 * What each event does to a chat's messages: puts a new one at their end, changes one that is there, or neither. An event
 * without an entry fails the type check.
 */
const CHANGES = {
  "session.agent.selected": "adds",
  "session.model.selected": "adds",
  "session.moved": "adds",
  "session.inbox.delivered": "adds",
  "session.instructions.updated": "adds",
  "session.synthetic": "adds",
  "session.shell.started": "adds",
  "session.step.started": "adds",
  "session.compaction.started": "adds",
  "session.execution.succeeded": "adds",
  "session.execution.failed": "adds",
  "session.execution.interrupted": "adds",
  "session.shell.ended": "edits",
  "session.step.streamed": "edits",
  "session.step.first-token": "edits",
  "session.step.ended": "edits",
  "session.step.failed": "edits",
  "session.text.started": "edits",
  "session.text.delta": "edits",
  "session.text.ended": "edits",
  "session.reasoning.started": "edits",
  "session.reasoning.delta": "edits",
  "session.reasoning.ended": "edits",
  "session.tool.input.started": "edits",
  "session.tool.input.delta": "edits",
  "session.tool.input.ended": "edits",
  "session.tool.called": "edits",
  "session.tool.progress": "edits",
  "session.tool.durable": "neither",
  "session.tool.success": "edits",
  "session.tool.failed": "edits",
  "session.retry.scheduled": "edits",
  "session.compaction.writing": "edits",
  "session.compaction.delta": "edits",
  "session.compaction.ended": "edits",
  "session.compaction.failed": "edits",
  "session.revert.committed": "edits",
  "session.archived": "neither",
  "session.asset.added": "neither",
  "session.asset.removed": "neither",
  "session.asset.updated": "neither",
  "session.created": "neither",
  "session.deleted": "neither",
  "session.execution.started": "neither",
  "session.forked": "neither",
  "session.idle": "neither",
  // What waits in the inbox isn't among the messages read.
  "session.inbox.cancelled": "neither",
  "session.inbox.delivery.changed": "neither",
  "session.inbox.enqueued": "neither",
  // A screen shows it only from a read.
  "session.skill.activated": "neither",
  "session.metadata.updated": "neither",
  "session.permissions": "neither",
  "session.place.updated": "neither",
  "session.renamed": "neither",
  "session.revert.cleared": "neither",
  "session.revert.staged": "neither",
  "session.snoozed": "neither",
  "session.status": "neither",
  "session.step.thinking": "neither",
  "session.unarchived": "neither",
  "session.usage.updated": "neither",
  "session.viewed": "neither",
} as const satisfies Record<SessionEvent["type"], "adds" | "edits" | "neither">

type Adding = Extract<
  SessionEvent,
  {
    type: { [Type in keyof typeof CHANGES]: (typeof CHANGES)[Type] extends "adds" ? Type : never }[keyof typeof CHANGES]
  }
>
type PartEvent = Extract<SessionEvent, { type: `session.${"text" | "reasoning" | "tool"}.${string}` }>

const changes = (event: SessionEvent): "adds" | "edits" | "neither" => CHANGES[event.type]
const adds = (event: SessionEvent): event is Adding => changes(event) === "adds"
const ofPart = (event: SessionEvent): event is PartEvent => /^session\.(text|reasoning|tool)\./.test(event.type)
const seqOf = (event: SessionEvent) => ("durable" in event ? event.durable.seq : undefined)

/** Whether `event` belongs to a chat, by its type. */
export const ofSession = (event: OpenCodeEvent): event is SessionEvent => event.type.startsWith("session.")

/** The message an event puts into the chat. */
function added(event: Adding) {
  if (event.type === "session.step.started") return event.data.assistantMessageID
  if (event.type === "session.inbox.delivered") return event.data.inboxID
  if (event.type === "session.compaction.started" && event.data.inputID) return event.data.inputID
  return SessionMessage.ID.fromEvent(event.id)
}

type Part = SessionMessageAssistant["content"][number]
const PARTS = ["text", "reasoning", "tool"] as const
/** A part of a message as its events name it: a tool by its call, any other by its place among its kind. */
const partKey = (messageID: string, kind: string, name: string | number) => `${messageID} ${kind} ${name}`
const keyOf = (event: PartEvent) => {
  const kind = PARTS.find((kind) => event.type.startsWith(`session.${kind}.`))!
  return partKey(event.data.assistantMessageID, kind, "ordinal" in event.data ? event.data.ordinal : event.data.id)
}

/** What is written of a part so far: its text, or a call's input before the call. */
const textOf = (part: Part) =>
  part.type !== "tool" ? part.text : part.state.status === "streaming" ? part.state.input : undefined
/**
 * Whether nothing is written yet of a part read from the service. A thought, a call's input and a summary are read empty
 * until they are whole; a text is read as far as it is written, so the last one of a message may go on ({@link Held}).
 */
const open = (part: Part) => textOf(part) === "" && !(part.type === "reasoning" && part.time?.completed)

function eachPart(messages: readonly SessionMessageInfo[], visit: (key: string, part: Part) => void) {
  for (const message of messages) {
    if (message.type !== "assistant") continue
    const count = { text: 0, reasoning: 0 }
    for (const part of message.content)
      visit(partKey(message.id, part.type, part.type === "tool" ? part.id : count[part.type]++), part)
  }
}

type Metadata = Extract<Extract<Part, { type: "tool" }>["state"], { status: "running" }>["metadata"]
type Streamed = ReadonlyMap<string, string | Metadata>

/**
 * What a screen has of the parts still being written and of the calls still running, which only events bring. Taken as a
 * read begins.
 */
export function unfinished(messages: readonly SessionMessageInfo[]): Streamed {
  const streamed = new Map<string, string | Metadata>()
  eachPart(
    messages.filter((message) => message.type === "assistant" && message.time.completed === undefined),
    (key, part) => {
      const text = textOf(part)
      if (text) streamed.set(key, text)
      if (part.type === "tool" && part.state.status === "running")
        streamed.set(key, structuredClone(unwrap(part.state.metadata)))
    },
  )
  for (const message of messages)
    if (message.type === "compaction" && message.status === "running" && message.summary)
      streamed.set(message.id, message.summary)
  return streamed
}

/** What a read held of a chat, for the events it held that come after it. */
export interface Held {
  /** The newest event it held; undefined from a service that doesn't say, or for a chat that changed meanwhile. */
  readonly seq: number | undefined
  /** Of the messages that weren't complete: the parts it held, those whose text was whole, and the calls made. */
  readonly parts: ReadonlySet<string>
  readonly whole: ReadonlySet<string>
  /**
   * The last text of each and the thoughts without an end, which may still be written: a text's deltas say what of them
   * it lacks, and the end is all of it.
   */
  readonly growing: ReadonlySet<string>
  readonly called: ReadonlySet<string>
  readonly messages: ReadonlySet<string>
  /** The messages it held complete. */
  readonly complete: ReadonlySet<string>
}

/**
 * Whether the messages hold what `event` says of a part. They say so themselves where its number doesn't: a piece of a
 * text has none, and a message read by itself is newer than the number of the page before it.
 */
function holds(event: PartEvent, held: Held) {
  if (/\.(started|called|delta|ended)$/.test(event.type) && held.complete.has(event.data.assistantMessageID))
    return true
  const key = keyOf(event)
  if (event.type.endsWith(".started")) return held.parts.has(key)
  if (event.type === "session.tool.called") return held.called.has(key)
  if (event.type.endsWith(".ended") || (event.type === "session.text.delta" && event.data.offset !== undefined))
    return held.whole.has(key) && !held.growing.has(key)
  return /\.(delta|ended)$/.test(event.type) && held.whole.has(key)
}

/** Whether the chat's work is over by `event`, and with it the retry its last answer waited on. */
const endsExecution = (event: SessionEvent) => /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)

/** Whether the summary's text begins with `event`: what came before is an earlier try's, or an earlier compaction's. */
const beginsText = (event: SessionEvent) =>
  event.type === "session.compaction.started" || event.type === "session.compaction.writing"

/**
 * What an event that comes after the read may still do: all; all but change the messages, which hold it; the same, and
 * its input's row goes, since a revert the read holds took it back, or the running summary's text starts again; or
 * nothing.
 */
export function late(event: SessionEvent, held: Held): "all" | "no messages" | "taken back" | "text again" | "nothing" {
  if (ofPart(event) && holds(event, held)) return "nothing"
  const seq = seqOf(event)
  if (seq === undefined || held.seq === undefined || seq > held.seq) return "all"
  // An input shows from its admission on, and the read holds it once it was delivered.
  if (event.type === "session.inbox.enqueued") return held.messages.has(event.data.inboxID) ? "no messages" : "all"
  if (event.type === "session.inbox.delivered")
    return held.messages.has(event.data.inboxID) ? "no messages" : "taken back"
  if (beginsText(event)) return "text again"
  return changes(event) === "neither" ? "all" : "no messages"
}

/**
 * Applies to the messages just read what they are too old for, and gives those that began meanwhile, to stand after them.
 * An event with a number up to the read's is in it. Of any other, which an older service doesn't number, the messages
 * themselves say whether they hold it.
 */
export function replay(input: {
  /** All events of the chat since the read began, in their order. */
  readonly events: readonly SessionEvent[]
  readonly seq: number | undefined
  /** What the screen had as the read began ({@link unfinished}). */
  readonly streamed: Streamed
  /** A message as the events have made it on the screen. */
  readonly shown: (messageID: string) => SessionMessageInfo | undefined
  /** The messages read, as they are now. */
  readonly messages: () => readonly SessionMessageInfo[]
  readonly edit: (change: (messages: SessionMessageInfo[]) => void) => void
  /** Takes the messages from this one on away, and nothing else: what waits by now was sent after the revert. */
  readonly revert: (to: string) => void
  /** Empties the running summary's text, and nothing else: who writes it, and since when, the messages say. */
  readonly textAgain: () => void
  readonly apply: (event: SessionEvent) => void
}): { readonly began: readonly SessionMessageInfo[]; readonly held: Held } {
  const read = new Set(input.messages().map((message) => message.id))
  const parts = new Set<string>()
  const whole = new Set<string>()
  const growing = new Map<string, string>()
  const called = new Set<string>()
  eachPart(
    input.messages().filter((message) => message.type === "assistant" && !message.time.completed),
    (key, part) => {
      parts.add(key)
      if (!open(part)) whole.add(key)
      if (part.type === "text") growing.set(key.slice(0, key.indexOf(" ")), key)
      if (part.type === "reasoning" && !part.time?.completed) growing.set(key, key)
      if (part.type === "tool" && part.state.status !== "streaming") called.add(key)
    },
  )
  const complete = new Set(
    input.messages().flatMap((message) => (message.type === "assistant" && message.time.completed ? [message.id] : [])),
  )
  const held: Held = {
    seq: input.seq,
    messages: read,
    parts,
    whole,
    growing: new Set(growing.values()),
    called,
    complete,
  }
  if (input.streamed.size > 0)
    input.edit((messages) => {
      eachPart(messages, (key, part) => {
        const had = input.streamed.get(key)
        if (had === undefined || !parts.has(key)) return
        if (typeof had !== "string") {
          // The service's own is as new or newer; an older one reads none.
          if (
            part.type === "tool" &&
            part.state.status === "running" &&
            Object.keys(part.state.metadata ?? {}).length === 0
          )
            part.state.metadata = had
        } else if (whole.has(key)) return
        else if (part.type !== "tool") part.text = had
        else if (part.state.status === "streaming") part.state.input = had
      })
      for (const message of messages) {
        const had = input.streamed.get(message.id)
        if (typeof had === "string" && message.type === "compaction" && message.status === "running")
          message.summary = had
      }
    })

  // In their order, those no longer shown among them: a revert names the place of one it took from the screen already.
  let begun: string[] = []
  const began = () =>
    begun.flatMap((messageID) => {
      const row = input.shown(messageID)
      return row ? [row] : []
    })
  const begin = (messageID: string) => {
    if (!begun.includes(messageID)) begun.push(messageID)
  }
  // Until its own start, what the events say of a compaction is an earlier one's.
  const running = input.messages().find((message) => message.type === "compaction" && message.status === "running")?.id
  let started = !input.events.some((event) => event.type === "session.compaction.started" && added(event) === running)
  const compacting = () =>
    started &&
    !began().some((message) => message.type === "compaction") &&
    input.messages().some((message) => message.type === "compaction" && message.status === "running")

  const endedAt = (time: number) =>
    input
      .messages()
      .some(
        (message) => message.type === "compaction" && message.status !== "running" && message.time.completed === time,
      )

  for (const event of input.events) {
    const seq = seqOf(event)
    const inRead = seq !== undefined && input.seq !== undefined && seq <= input.seq
    if (changes(event) === "neither") continue
    if (adds(event)) {
      const id = added(event)
      if (!read.has(id)) {
        if (!inRead) begin(id)
      } else if (event.type === "session.step.started" && !inRead) input.apply(event)
      if (!inRead && endsExecution(event))
        input.edit((messages) => {
          const latest = messages.findLast((message) => message.type === "assistant")
          if (latest?.type === "assistant") latest.retry = undefined
        })
      if (id === running) started = true
      continue
    }
    if (event.type === "session.compaction.delta" || event.type === "session.compaction.writing") {
      if (!compacting()) continue
      if (inRead) input.textAgain()
      else input.apply(event)
      continue
    }
    if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
      if (inRead || endedAt(event.created)) {
        // The running one is a later one: the text so far wasn't its own.
        if (compacting()) input.textAgain()
        continue
      }
      if (compacting()) input.apply(event)
      // The end of one whose start this client never got.
      else begin(SessionMessage.ID.fromEvent(event.id))
      continue
    }
    if (inRead) continue
    if (event.type === "session.revert.committed") {
      // A chat that lost this message already holds only what came after the revert.
      if (seq === undefined || input.seq === undefined) if (!read.has(event.data.to)) continue
      const at = begun.indexOf(event.data.to)
      if (at !== -1) {
        begun = begun.slice(0, at)
        continue
      }
      begun = []
      input.revert(event.data.to)
      continue
    }
    if ("assistantMessageID" in event.data && !read.has(event.data.assistantMessageID)) continue
    if (ofPart(event) && holds(event, held)) continue
    input.apply(event)
  }
  return { began: began(), held }
}
