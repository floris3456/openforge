export * as SessionKept from "./kept-history.js"

import { EventLoop } from "@opencode/ai/openforge"
import { Effect, type Scope } from "effect"
import type { Event } from "@opencode/schema/event"
import type { SessionEvent } from "@opencode/schema/session-event"
import type { Database } from "../database/database.js"
import { StepReads } from "../database/step-reads.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"

// openforge (workspace task 22prhtnc2hy0): every step of a chat read its whole history from the database again, on a PC
// short of memory from the disk. A chat at work keeps what it read, and its next step reads only the rows changed since.
//
// What is kept decides what the model reads, so it is used only while it is known to be whole:
// - An event and what it changes are committed together with the chat's next number (`Bus.latestSequence`). What each
//   one changed is noted here as it is committed (CHANGES). The rows are taken from here when the notes reach exactly
//   the number the step reads; a number without its note, such as another process's event, leads to a full read.
// - A write without an event runs in `unrecorded`, which drops everything kept.
// - Rows are kept as the text the database holds, so nothing a step does to its messages reaches the next one.

type DatabaseService = Database.Interface["db"]

/**
 * The text all chats' kept rows may hold together, in characters. The 30 chats the owner used last held 24 million, 0.8
 * each in the middle and 1.3 at most; at the limit it takes 76 MB of memory.
 *
 * A chat for which there is no room takes the place only of those that read nothing since its own last step. Were the
 * one that read longest ago to go, chats that step in turn would each lose what they keep just before they need it: 30
 * chats a little over the limit gained nothing at all.
 */
export const LIMIT = 24_000_000

/** LIMIT, or OPENFORGE_KEPT_HISTORY_CHARS; with 0 every step reads its whole history, to measure one against the other. */
const limit = () => {
  const set = process.env.OPENFORGE_KEPT_HISTORY_CHARS
  return set === undefined || set === "" ? LIMIT : Number(set) || 0
}

/**
 * For tests: with OPENFORGE_KEPT_HISTORY_CHECK=1, which core's test preload sets, each window taken from what is kept is
 * held against a full read in the same transaction (`SessionHistory`). How many were, and the chats in which they
 * differed, which fails the test that ran (`test/preload.ts` finds them by this symbol).
 */
export const checked: { windows: number; differed: string[] } = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("@openforge/SessionKept/checked")
] ??= { windows: 0, differed: [] }) as never
export const checks = () => process.env.OPENFORGE_KEPT_HISTORY_CHECK === "1"

/**
 * The rows an event changed; `everything` when it doesn't name them exactly. `start`: a compaction, which changes one row
 * and with it where a step's history starts.
 */
type Change =
  | "nothing"
  | "everything"
  | "start"
  | {
      readonly messages?: ReadonlyArray<SessionMessage.ID>
      /**
       * The assistant messages that aren't complete as well, and the latest with a retry noted: a new step or the turn's
       * end settles the last of them, and clears the retry of the latest, complete or not.
       */
      readonly open?: true
      readonly shell?: string
    }

type DurableEvent = SessionEvent.DurableEvent
type Of<Type extends DurableEvent["type"]> = Extract<DurableEvent, { readonly type: Type }>

const nothing = () => "nothing" as const
const everything = () => "everything" as const
const start = () => "start" as const
const own = (event: { readonly id: Event.ID }) => ({ messages: [SessionMessage.ID.fromEvent(event.id)] })
const settles = (event: { readonly id: Event.ID }) => ({ ...own(event), open: true as const })
const reply = (event: { readonly data: { readonly assistantMessageID: SessionMessage.ID } }) => ({
  messages: [event.data.assistantMessageID],
})

/**
 * What each event changes in `session_message` and `session_part` (`SessionProjector`, `SessionMessageUpdater`). An
 * event without an entry fails the type check. Events that aren't durable have no projectors and change no row.
 */
const CHANGES: { readonly [Type in DurableEvent["type"]]: (event: Of<Type>) => Change } = {
  "session.agent.selected": own,
  "session.model.selected": own,
  "session.instructions.updated": own,
  "session.synthetic": own,
  "session.skill.activated": own,
  "session.shell.started": own,
  "session.inbox.delivered": (event) => ({ messages: [event.data.inboxID] }),
  "session.message.content.updated": (event) => ({ messages: [event.data.messageID] }),
  "session.shell.ended": (event) => ({ shell: event.data.shell.id }),
  "session.execution.succeeded": settles,
  "session.execution.failed": settles,
  "session.execution.interrupted": settles,
  "session.step.started": (event) => ({ ...reply(event), open: true }),
  "session.step.first-token": reply,
  "session.step.streamed": reply,
  "session.step.ended": reply,
  "session.step.failed": reply,
  "session.text.started": reply,
  "session.text.ended": reply,
  "session.reasoning.started": reply,
  "session.reasoning.ended": reply,
  "session.tool.input.started": reply,
  "session.tool.input.ended": reply,
  "session.tool.called": reply,
  "session.tool.durable": reply,
  "session.tool.success": reply,
  "session.tool.failed": reply,
  "session.retry.scheduled": reply,
  "session.archived": nothing,
  "session.execution.started": nothing,
  "session.inbox.cancelled": nothing,
  "session.inbox.delivery.changed": nothing,
  "session.inbox.enqueued": nothing,
  "session.metadata.updated": nothing,
  "session.permissions": nothing,
  "session.place.updated": nothing,
  "session.renamed": nothing,
  "session.revert.cleared": nothing,
  "session.revert.staged": nothing,
  "session.snoozed": nothing,
  "session.unarchived": nothing,
  "session.usage.recorded": nothing,
  "session.viewed": nothing,
  // An import writes the chat's messages in its commit (`SessionTransfer`).
  "session.created": everything,
  "session.deleted": everything,
  "session.forked": everything,
  "session.moved": everything,
  "session.revert.committed": everything,
  // Which messages a history starts from, and which it leaves out.
  "session.compaction.started": start,
  "session.compaction.writing": start,
  "session.compaction.ended": start,
  "session.compaction.failed": start,
}

const changeOf = (event: Event.Payload): Change => {
  if (!Object.hasOwn(CHANGES, event.type)) return "everything"
  return (CHANGES[event.type as DurableEvent["type"]] as (event: Event.Payload) => Change)(event)
}

/** What a chat keeps for its next step, as `SessionHistory` reads it. */
export interface Kept<Window> {
  /** The chat's number the window was read at. */
  readonly seq: number
  readonly window: Window
}

interface Entry {
  readonly kept: Kept<unknown>
  /** What the window was read for: another model may start from another compaction. */
  readonly key: string
  readonly chars: number
  /** The number up to which each event's change is noted. */
  through: number
  readonly messages: Set<SessionMessage.ID>
  readonly shells: Set<string>
  open: boolean
}

interface Working {
  /** How many turns of the chat run. */
  turns: number
  /** When its last step read, counted in all chats' steps (`Registry.reads`); 0 before its first. */
  read: number
}

/** What changed in a chat while all its messages are read ({@link watch}). */
export interface Watch {
  /** The chat's number up to which each event's change is noted. */
  through: number
  /** Whether the notes name every change: not once messages were replaced or an event came unnoted. */
  whole: boolean
  /** The messages changed. */
  readonly messages: Set<SessionMessage.ID>
  /** The commands that ended: each may end again, so its message may be settled already. */
  readonly shells: Set<string>
  /** Whether one that wasn't settled may be by now. */
  open: boolean
}

interface Registry {
  readonly watches: Map<string, Set<Watch>>
  /** The chats at work: only they keep anything. */
  readonly working: Map<string, Working>
  readonly entries: Map<string, Entry>
  reads: number
  /** Writes without an event running now, and how many there were. */
  writing: number
  writes: number
}

const registries = new WeakMap<object, Registry>()
const registry = (db: DatabaseService) => {
  const found = registries.get(db)
  if (found) return found
  const made: Registry = {
    watches: new Map(),
    working: new Map(),
    entries: new Map(),
    reads: 0,
    writing: 0,
    writes: 0,
  }
  registries.set(db, made)
  return made
}

/** Runs a chat's turn: the history its steps read is kept until the turn ends. */
export const during = <A, E, R>(db: DatabaseService, sessionID: SessionSchema.ID, turn: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const state = registry(db)
      const working = state.working.get(sessionID)
      if (working) working.turns++
      else state.working.set(sessionID, { turns: 1, read: 0 })
    }),
    () => turn,
    () =>
      Effect.sync(() => {
        const state = registry(db)
        const working = state.working.get(sessionID)
        if (working && --working.turns > 0) return
        state.working.delete(sessionID)
        state.entries.delete(sessionID)
      }),
  )

/**
 * Notes what an event changed, once its transaction committed as the chat's number `seq`. Only the very next number
 * counts: a number that comes twice was given back by a transaction undone, or by a chat deleted and made again. An
 * event inside a wider transaction may still be undone, so it isn't known to have happened.
 */
export const note = (db: DatabaseService, sessionID: string, seq: number, event: Event.Payload) =>
  Effect.map(EventLoop.Holding, (undoable) => {
    for (const watch of registries.get(db)?.watches.get(sessionID) ?? []) noteFor(watch, seq, event)
    const entries = registries.get(db)?.entries
    const entry = entries?.get(sessionID)
    if (!entries || !entry) return
    const change = undoable || seq !== entry.through + 1 ? "everything" : changeOf(event)
    if (change === "everything" || change === "start") return void entries.delete(sessionID)
    entry.through = seq
    if (change === "nothing") return
    for (const id of change.messages ?? []) entry.messages.add(id)
    if (change.shell !== undefined) entry.shells.add(change.shell)
    if (change.open) entry.open = true
  })

/** The rows are read again after the note, so one of an event still undone, or whose number comes twice, does no harm. */
const noteFor = (watch: Watch, seq: number, event: Event.Payload) => {
  const change = changeOf(event)
  if (change === "everything" || (watch.through >= 0 && seq > watch.through + 1)) watch.whole = false
  watch.through = Math.max(watch.through, seq)
  if (change === "start") watch.open = true
  if (typeof change === "string") return
  for (const id of change.messages ?? []) watch.messages.add(id)
  if (change.shell !== undefined) watch.shells.add(change.shell)
  if (change.open) watch.open = true
}

/**
 * Notes what each event changes in the chat for as long as the scope is open: for a reader of all its messages, who reads
 * in pieces while the chat goes on. `through` is -1 until an event is noted or the reader sets it to the number it reads
 * after this. A write without an event isn't noted: it moves a picture to a file, or clears those of a chat 30 days old.
 */
export const watch = (db: DatabaseService, sessionID: SessionSchema.ID): Effect.Effect<Watch, never, Scope.Scope> =>
  Effect.suspend(() => {
    const watches = registry(db).watches
    const made: Watch = { through: -1, whole: true, messages: new Set(), shells: new Set(), open: false }
    const found = watches.get(sessionID)
    if (found) found.add(made)
    else watches.set(sessionID, new Set([made]))
    return Effect.acquireRelease(Effect.succeed(made), () =>
      Effect.sync(() => {
        const found = watches.get(sessionID)
        found?.delete(made)
        if (found?.size === 0) watches.delete(sessionID)
      }),
    )
  })

/** How many readers have a chat's changes noted ({@link watch}): for tests, which show that none stays behind. */
export const watching = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  registries.get(db)?.watches.get(sessionID)?.size ?? 0

const begin = (state: Registry) =>
  Effect.sync(() => {
    state.writing++
    state.writes++
    state.entries.clear()
    // Also what a turn read ahead: the keeper writes on a connection of its own.
    StepReads.unseen()
  })
const finish = (state: Registry) =>
  Effect.sync(() => {
    state.writing--
    StepReads.unseen()
  })

/** Held for as long as a write without an event may run: nothing kept is used, and nothing is kept. */
export const holdUnrecorded = (db: DatabaseService): Effect.Effect<void, never, Scope.Scope> =>
  Effect.suspend(() => {
    const state = registry(db)
    return Effect.acquireRelease(begin(state), () => finish(state))
  })

/** Runs a write to chats' messages or their parts that has no event, and so raises no chat's number. */
export const unrecorded = <A, E, R>(db: DatabaseService, write: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const state = registry(db)
    return Effect.acquireUseRelease(
      begin(state),
      () => write,
      () => finish(state),
    )
  })

/** Whether a chat's turn runs, so that its steps may keep what they read. */
export const keeps = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  registries.get(db)?.working.has(sessionID) === true

/** What changed since a window was kept. */
export interface Since<Window> extends Kept<Window> {
  readonly messages: ReadonlySet<SessionMessage.ID>
  readonly shells: ReadonlySet<string>
  readonly open: boolean
}

export interface Reading<Window> {
  /** The window kept for `key` and what changed since: whole when the step reads the chat's number `since.through`. */
  readonly since: (Since<Window> & { readonly through: number }) | undefined
  /** Whether no write without an event ran since: what a step read meanwhile may show it by half. */
  readonly holds: () => boolean
  /** Keeps the window this step read at the chat's number `seq`. */
  readonly keep: (seq: number, window: Window, chars: number) => void
}

/**
 * A step's reading of a chat at work, from before it reads; undefined for one that keeps nothing. Events may be noted
 * until it keeps what it read: the next step then finds a number it has no note for and reads everything again.
 */
export const reading = <Window>(
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  key: string,
): Reading<Window> | undefined => {
  const state = registry(db)
  const most = limit()
  if (!state.working.has(sessionID) || state.writing > 0 || most <= 0) return undefined
  const writes = state.writes
  const entry = state.entries.get(sessionID)
  return {
    since:
      entry !== undefined && entry.key === key
        ? {
            ...(entry.kept as Kept<Window>),
            through: entry.through,
            messages: new Set(entry.messages),
            shells: new Set(entry.shells),
            open: entry.open,
          }
        : undefined,
    holds: () => state.writes === writes && state.writing === 0,
    keep: (seq, window, chars) => {
      const working = state.working.get(sessionID)
      if (state.writes !== writes || !working) return
      const last = working.read
      working.read = ++state.reads
      state.entries.delete(sessionID)
      const over = held(db).chars + chars - most
      // Those that read nothing since this chat's last step, as many as it takes.
      const gone: string[] = []
      let freed = 0
      for (const [id, item] of state.entries) {
        if (freed >= over) break
        if ((state.working.get(id)?.read ?? 0) >= last) continue
        gone.push(id)
        freed += item.chars
      }
      if (freed < over) return
      for (const id of gone) state.entries.delete(id)
      state.entries.set(sessionID, {
        kept: { seq, window },
        key,
        chars,
        through: seq,
        messages: new Set(),
        shells: new Set(),
        open: false,
      })
    },
  }
}

/** How much is kept for how many chats. */
export const held = (db: DatabaseService) => {
  const entries = [...(registries.get(db)?.entries.values() ?? [])]
  return { chats: entries.length, chars: entries.reduce((sum, entry) => sum + entry.chars, 0) }
}
