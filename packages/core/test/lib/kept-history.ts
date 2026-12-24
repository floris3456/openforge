export * as KeptHistory from "./kept-history"

import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { MediaExpiry } from "@opencode/core/media/expiry"
import { MediaGate } from "@opencode/core/media/gate"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { Money } from "@opencode/schema/money"
import { Shell } from "@opencode/schema/shell"
import { and, asc, eq } from "drizzle-orm"
import { Effect } from "effect"

// A chat for the tests of the history a chat at work keeps (`SessionKept`), and every kind of change to it.

export const sessionID = Session.ID.make("ses_kept")
export const agent = Agent.defaultID
export const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
export const other = { id: Model.ID.make("other"), providerID: Provider.ID.make("provider") }
export const usage = {
  cost: Money.USD.make(0.01),
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
}
export const png = `data:image/png;base64,${Buffer.from(new Uint8Array(200).map((_, index) => index)).toString("base64")}`

export const seed = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "kept",
      directory: "/project",
      title: "kept",
      version: "test",
    })
    .run()
  return db
})

/** What a step of the chat reads. The runner prepares the instructions before it, which a revert may have cleared. */
export const step = (
  db: Database.Interface["db"],
  boundary: SessionHistory.Boundary = model,
  id: Session.ID = sessionID,
) =>
  Effect.gen(function* () {
    if (!(yield* InstructionState.row(db, id))) yield* InstructionState.initialize(db, id, 0, {})
    const history = yield* SessionHistory.entriesForRunner(db, id, [], boundary)
    return history.entries.map((entry) => entry.message)
  })

/** The same history read whole. */
export const whole = (
  db: Database.Interface["db"],
  boundary: SessionHistory.Boundary = model,
  id: Session.ID = sessionID,
) => SessionHistory.load(db, id, boundary)

/** Without the comparison of every kept window with a full read (`test/isolation.ts`), whose statements a count sees. */
export const unchecked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = process.env.OPENFORGE_KEPT_HISTORY_CHECK
      process.env.OPENFORGE_KEPT_HISTORY_CHECK = "0"
      return before
    }),
    () => effect,
    (before) => Effect.sync(() => void (process.env.OPENFORGE_KEPT_HISTORY_CHECK = before ?? "1")),
  )

/** One finished step of the chat: a reply with a tool call. */
export const reply = Effect.fnUntraced(function* (name: string, id: Session.ID = sessionID) {
  const bus = yield* Bus.Service
  const base = { sessionID: id, assistantMessageID: SessionMessage.ID.make(`msg_${name}`) }
  yield* bus.publish(SessionEvent.Step.Started, { ...base, agent, model, started: 1 })
  yield* bus.publish(SessionEvent.Text.Started, { ...base, ordinal: 0 })
  yield* bus.publish(SessionEvent.Text.Ended, { ...base, ordinal: 0, text: `text of ${name}` })
  yield* bus.publish(SessionEvent.Tool.Input.Started, { ...base, id: `call_${name}`, name: "read" })
  yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...base, id: `call_${name}`, text: "{}" })
  yield* bus.publish(SessionEvent.Tool.Called, { ...base, id: `call_${name}`, input: { path: name }, executed: false })
  yield* bus.publish(SessionEvent.Tool.Success, {
    ...base,
    id: `call_${name}`,
    content: [{ type: "text", text: `result of ${name}` }],
    executed: false,
  })
  yield* bus.publish(SessionEvent.Step.Ended, { ...base, finish: "tool-calls", ...usage })
})

/** Numbers from 0 to 1 in an order that `start` decides, so that a failure can be run again. */
export const numbers = (start: number) => {
  const state = { at: start }
  return () => {
    state.at = (state.at + 0x6d2b79f5) | 0
    const a = Math.imul(state.at ^ (state.at >>> 15), 1 | state.at)
    const b = (a + Math.imul(a ^ (a >>> 7), 61 | a)) ^ a
    return ((b ^ (b >>> 14)) >>> 0) / 4294967296
  }
}

const shellInfo = (id: string, status: "running" | "exited") =>
  Shell.Info.make({
    id: Shell.ID.make(id),
    status,
    command: "pwd",
    cwd: "/project",
    shell: "/bin/sh",
    file: `/tmp/${id}.out`,
    metadata: {},
    time: { started: 0 },
  })

/** One change to the chat of each kind, on a message, call or shell picked by `random` among all there are. */
export const changes = (db: Database.Interface["db"], bus: Bus.Interface, random: () => number) => {
  const count = { next: 0 }
  const name = () => String(count.next++).padStart(5, "0")
  const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(random() * items.length)]
  const rows = db
    .select({ id: SessionMessageTable.id, type: SessionMessageTable.type })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
  const calls = db
    .select({ id: SessionPartTable.call_id, message: SessionPartTable.message_id })
    .from(SessionPartTable)
    .where(and(eq(SessionPartTable.session_id, sessionID), eq(SessionPartTable.type, "tool")))
    .all()
  const shells: string[] = []
  // Mostly the newest reply, as a step's events are; now and then an older one, as a late tool's are.
  const onReply = <A, E, R>(
    act: (base: { sessionID: Session.ID; assistantMessageID: SessionMessage.ID }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const replies = (yield* rows).filter((row) => row.type === "assistant")
      const row = random() < 0.6 ? replies.at(-1) : pick(replies)
      if (row) yield* act({ sessionID, assistantMessageID: row.id })
    })
  const onCall = <A, E, R>(
    act: (base: { sessionID: Session.ID; assistantMessageID: SessionMessage.ID; id: string }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const all = yield* calls
      const call = random() < 0.6 ? all.at(-1) : pick(all)
      if (call?.id) yield* act({ sessionID, assistantMessageID: call.message, id: call.id })
    })
  const enqueue = (item: "user" | "synthetic") =>
    Effect.gen(function* () {
      const inboxID = SessionMessage.ID.make(`msg_inbox_${name()}`)
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID,
        inboxID,
        item:
          item === "user"
            ? {
                type: "user",
                payload: {
                  text: `prompt ${inboxID}`,
                  files: [{ mime: "image/png", data: png.split(",")[1]!, source: { type: "inline" }, name: "a.png" }],
                },
                delivery: "steer",
              }
            : { type: "synthetic", payload: { text: `note ${inboxID}` }, delivery: "steer" },
      })
      return inboxID
    })
  const start = Effect.suspend(() =>
    bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: SessionMessage.ID.make(`msg_reply_${name()}`),
      agent,
      model,
      started: 1,
    }),
  )
  const list: Record<string, Effect.Effect<unknown, unknown>> = {
    "session.agent.selected": bus.publish(SessionEvent.AgentSelected, { sessionID, agent }),
    "session.model.selected": bus.publish(SessionEvent.ModelSelected, { sessionID, model }),
    "session.moved": bus.publish(SessionEvent.Moved, {
      sessionID,
      projectID: Project.ID.global,
      location: { directory: AbsolutePath.make("/project") },
    }),
    "session.renamed": bus.publish(SessionEvent.Renamed, { sessionID, title: "another" }),
    "session.place.updated": bus.publish(SessionEvent.PlaceUpdated, { sessionID }),
    "session.metadata.updated": bus.publish(SessionEvent.MetadataUpdated, { sessionID, metadata: {} }),
    "session.snoozed": bus.publish(SessionEvent.Snoozed, { sessionID, source: "test", until: null }),
    "session.permissions": bus.publish(SessionEvent.Permissions, { sessionID, permissions: [] }),
    "session.viewed": bus.publish(SessionEvent.Viewed, { sessionID, idle: 1 }),
    "session.archived": bus.publish(SessionEvent.Archived, { sessionID }),
    "session.unarchived": bus.publish(SessionEvent.Unarchived, { sessionID }),
    "session.message.content.updated": onReply(({ assistantMessageID }) =>
      bus.publish(SessionEvent.MessageContentUpdated, {
        sessionID,
        messageID: assistantMessageID,
        content: [{ type: "text", text: `rewritten ${name()}` }],
      }),
    ),
    "session.usage.recorded": bus.publish(SessionEvent.UsageRecorded, { sessionID, source: "title", ...usage }),
    "session.inbox.enqueued": enqueue("synthetic"),
    "session.inbox.cancelled": enqueue("synthetic").pipe(
      Effect.flatMap((inboxID) => bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID })),
    ),
    "session.inbox.delivery.changed": enqueue("synthetic").pipe(
      Effect.flatMap((inboxID) =>
        bus.publish(SessionEvent.InboxDeliveryChanged, { sessionID, inboxID, delivery: "queue" }),
      ),
    ),
    "session.inbox.delivered": Effect.suspend(() => enqueue(random() < 0.5 ? "user" : "synthetic")).pipe(
      Effect.flatMap((inboxID) => bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })),
    ),
    "session.execution.started": bus.publish(SessionEvent.Execution.Started, { sessionID }),
    "session.execution.succeeded": bus.publish(SessionEvent.Execution.Succeeded, { sessionID }),
    "session.execution.failed": bus.publish(SessionEvent.Execution.Failed, {
      sessionID,
      error: { type: "unknown", message: "failed" },
    }),
    "session.execution.interrupted": Effect.suspend(() =>
      bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: random() < 0.5 ? "user" : "shutdown" }),
    ),
    "session.instructions.updated": Effect.suspend(() =>
      bus.publish(SessionEvent.InstructionsUpdated, {
        sessionID,
        delta: {},
        ...(random() < 0.5 ? { text: `instructions ${name()}` } : { baseline: true }),
      }),
    ),
    "session.synthetic": Effect.suspend(() =>
      bus.publish(SessionEvent.Synthetic, { sessionID, text: `note ${name()}` }),
    ),
    "session.skill.activated": bus.publish(SessionEvent.Skill.Activated, {
      sessionID,
      id: "skill" as never,
      name: "skill" as never,
      text: "a skill",
    }),
    "session.shell.started": Effect.suspend(() => {
      const id = `sh_${name()}`
      shells.push(id)
      return bus.publish(SessionEvent.Shell.Started, { sessionID, shell: shellInfo(id, "running") })
    }),
    "session.shell.ended": Effect.suspend(() => {
      const id = pick(shells)
      return id === undefined
        ? Effect.void
        : bus.publish(SessionEvent.Shell.Ended, {
            sessionID,
            shell: shellInfo(id, "exited"),
            output: { output: `output ${name()}`, cursor: 1, size: 1, truncated: false },
          })
    }),
    // Now and then an earlier step's message again, as a retry after a restart does.
    "session.step.started": Effect.suspend(() =>
      random() < 0.8
        ? start
        : onReply((base) => bus.publish(SessionEvent.Step.Started, { ...base, agent, model, started: 2 })),
    ),
    "session.step.first-token": onReply((base) => bus.publish(SessionEvent.Step.FirstToken, base)),
    "session.step.streamed": onReply((base) => bus.publish(SessionEvent.Step.Streamed, base)),
    "session.step.ended": onReply((base) =>
      bus.publish(SessionEvent.Step.Ended, { ...base, finish: "stop", ...usage }),
    ),
    "session.step.failed": onReply((base) =>
      bus.publish(SessionEvent.Step.Failed, { ...base, error: { type: "unknown", message: "failed" } }),
    ),
    "session.text.started": onReply((base) => bus.publish(SessionEvent.Text.Started, { ...base, ordinal: 0 })),
    "session.text.ended": onReply((base) =>
      bus.publish(SessionEvent.Text.Ended, { ...base, ordinal: 0, text: `text ${name()}` }),
    ),
    "session.reasoning.started": onReply((base) =>
      bus.publish(SessionEvent.Reasoning.Started, { ...base, ordinal: 0 }),
    ),
    "session.reasoning.ended": onReply((base) =>
      bus.publish(SessionEvent.Reasoning.Ended, { ...base, ordinal: 0, text: `thought ${name()}` }),
    ),
    "session.tool.input.started": onReply((base) =>
      bus.publish(SessionEvent.Tool.Input.Started, { ...base, id: `call_${name()}`, name: "read" }),
    ),
    "session.tool.input.ended": onCall((base) => bus.publish(SessionEvent.Tool.Input.Ended, { ...base, text: "{}" })),
    "session.tool.called": onCall((base) =>
      bus.publish(SessionEvent.Tool.Called, { ...base, input: { path: name() }, executed: false }),
    ),
    "session.tool.durable": onCall((base) => bus.publish(SessionEvent.Tool.Durable, { ...base, data: name() })),
    "session.tool.success": onCall((base) =>
      bus.publish(SessionEvent.Tool.Success, {
        ...base,
        content: [
          { type: "text", text: `result ${name()}` },
          { type: "file", mime: "image/png", uri: png },
        ],
        executed: false,
      }),
    ),
    "session.tool.failed": onCall((base) =>
      bus.publish(SessionEvent.Tool.Failed, { ...base, error: { type: "unknown", message: name() }, executed: false }),
    ),
    "session.retry.scheduled": onReply((base) =>
      bus.publish(SessionEvent.RetryScheduled, {
        ...base,
        attempt: 1,
        at: 1,
        error: { type: "unknown", message: "again" },
      }),
    ),
    "session.compaction.started": bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "auto" }),
    "session.compaction.writing": bus.publish(SessionEvent.Compaction.Writing, { sessionID, model }),
    "session.compaction.ended": Effect.gen(function* () {
      const kept = pick(yield* rows)
      yield* bus.publish(
        SessionEvent.Compaction.Ended,
        {
          sessionID,
          reason: "auto",
          text: `summary ${name()}`,
          model: random() < 0.5 ? model : other,
          ...(random() < 0.3 ? { native: { messages: [] } } : {}),
        },
        kept ? { metadata: { keepID: kept.id, ...(random() < 0.5 ? { unsentID: kept.id } : {}) } } : {},
      )
    }),
    "session.compaction.failed": bus.publish(SessionEvent.Compaction.Failed, {
      sessionID,
      reason: "auto",
      error: { type: "unknown", message: "failed" },
    }),
    "session.revert.staged": Effect.gen(function* () {
      const row = pick(yield* rows)
      if (row) yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: row.id } })
    }),
    "session.revert.cleared": bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID }),
    // Near the end, so that the chat still grows.
    "session.revert.committed": Effect.gen(function* () {
      const row = pick((yield* rows).slice(-4))
      if (row) yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: row.id })
    }),
    "two events in one commit": Effect.suspend(() =>
      bus.publishAll([
        [SessionEvent.Synthetic, { sessionID, text: `both ${name()}` }],
        [SessionEvent.AgentSelected, { sessionID, agent }],
      ]),
    ),
    "a chat's old pictures removed": Effect.suspend(() =>
      MediaExpiry.run(db, undefined, Date.now() + 2 * MediaExpiry.AGE, MediaGate.here(db, Effect.void)),
    ),
  }
  return list
}
