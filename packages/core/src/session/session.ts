export * as Session from "./session.js"

import { DateTime, Effect, Fiber, Option, Scope } from "effect"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Permission } from "@opencode/schema/permission"
import { Event } from "@opencode/schema/event"
import { FSUtil } from "@opencode/util/fs-util"
import { Bus } from "../bus.js"
import { CodeModeAgents } from "../codemode/agents.js"
import { Database } from "../database/database.js"
import { StepReads } from "../database/step-reads.js"
import { Instance } from "../instance/service.js"
import { KV } from "../kv.js"
import { ShellResult } from "../shell/result.js"
import type { Skill } from "../skill.js"
import {
  BusyError,
  ClosedError,
  CompactionConflictError,
  InboxConflictError,
  NotFoundError,
  PromptConflictError,
  ShellStartError,
} from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionPrompt } from "./prompt.js"
import { PromptTimes } from "./prompt-times.js"
import { SessionQuestions } from "./questions.js"
import { CodeModeRepl } from "../codemode/repl.js"
import { SessionRevert } from "./revert.js"
import { SessionShell } from "./shell.js"
import { SessionSkill } from "./skill.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SessionSynthetic } from "./synthetic.js"

export const requireOpen = (session: SessionSchema.Info) =>
  CodeModeAgents.isClosedWorker(session.id, session.metadata) || CodeModeAgents.isStopping(session.id)
    ? Effect.fail(new ClosedError({ sessionID: session.id }))
    : Effect.succeed(session)

type PromptRequest = SessionPrompt.Input & {
  id?: SessionMessage.ID
  resume?: boolean
}

/**
 * Build once in the host Scope: `const sessions = yield* Session.make()`.
 * Use `sessions.forSession(id)` for handles that share host services and reload current state.
 */
export const make = Effect.fn("Session.make")(function* () {
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  const repl = yield* CodeModeRepl.Service
  const store = yield* SessionStore.Service
  const instances = yield* Instance.Service
  const execution = yield* SessionExecution.Service
  const admission = yield* SessionInbox.Service
  const fs = yield* FSUtil.Service
  const kv = yield* KV.Service
  const scope = yield* Scope.Scope

  const get = Effect.fn("Session.get")(function* (sessionID: SessionSchema.ID) {
    const session = yield* store.get(sessionID)
    if (!session) return yield* new NotFoundError({ sessionID })
    return session
  })
  const message = Effect.fn("Session.message")(function* (sessionID: SessionSchema.ID, messageID: SessionMessage.ID) {
    const stored = yield* store.message(messageID)
    return stored?.sessionID === sessionID ? stored.message : undefined
  })
  const view = Effect.fn("Session.view")(function* (sessionID: SessionSchema.ID, input: { idle: number }) {
    const session = yield* get(sessionID)
    if (
      session.time.idle === undefined ||
      input.idle > DateTime.toEpochMillis(session.time.idle) ||
      (session.time.viewed !== undefined && DateTime.toEpochMillis(session.time.viewed) >= input.idle)
    )
      return
    yield* bus.publish(SessionEvent.Viewed, { sessionID, idle: input.idle })
  })
  const rename = Effect.fn("Session.rename")(function* (sessionID: SessionSchema.ID, input: { title: string }) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Renamed, { sessionID, title: input.title })
  })
  const archive = Effect.fn("Session.archive")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (session.time.archived) return
    yield* bus.publish(SessionEvent.Archived, { sessionID })
  })
  const unarchive = Effect.fn("Session.unarchive")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (!session.time.archived) return
    yield* bus.publish(SessionEvent.Unarchived, { sessionID })
  })
  const setMetadata = Effect.fn("Session.setMetadata")(function* (
    sessionID: SessionSchema.ID,
    input: { metadata: SessionSchema.Metadata },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.MetadataUpdated, { sessionID, metadata: input.metadata })
  })
  const snooze = Effect.fn("Session.snooze")(function* (
    sessionID: SessionSchema.ID,
    input: { source: string; until: number | null },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Snoozed, { sessionID, source: input.source, until: input.until })
  })
  const setPermissions = Effect.fn("Session.setPermissions")(function* (
    sessionID: SessionSchema.ID,
    input: { permissions: Permission.Ruleset },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Permissions, { sessionID, permissions: input.permissions })
  })
  const switchAgent = Effect.fn("Session.switchAgent")(function* (
    sessionID: SessionSchema.ID,
    input: { agent: Agent.ID },
  ) {
    const session = yield* get(sessionID)
    // Without a stored agent the Session runs as its Location's default, which its last step records.
    const current =
      session.agent ??
      (yield* store.lastAssistantAfter({ sessionID }).pipe(Effect.orElseSucceed(() => undefined)))?.agent
    if (current === input.agent) return
    yield* bus.publish(SessionEvent.AgentSelected, { sessionID, agent: input.agent, previous: session.agent })
  })
  const switchModel = Effect.fn("Session.switchModel")(function* (
    sessionID: SessionSchema.ID,
    input: { model: Model.Ref },
  ) {
    const session = yield* get(sessionID)
    if (
      session.model?.providerID === input.model.providerID &&
      session.model.id === input.model.id &&
      (session.model.variant ?? "default") === (input.model.variant ?? "default")
    )
      return
    yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model: input.model, previous: session.model })
  })
  const mutatePending = (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
    mutation: (input: {
      readonly id: SessionMessage.ID
      readonly sessionID: SessionSchema.ID
    }) => Effect.Effect<void, SessionInbox.LifecycleConflict>,
  ) =>
    mutation({ sessionID, id: inboxID }).pipe(
      Effect.catchTag("SessionInbox.LifecycleConflict", () =>
        Effect.gen(function* () {
          yield* get(sessionID)
          return yield* new InboxConflictError({ sessionID, inboxID })
        }),
      ),
    )

  const inbox = Effect.fn("Session.inbox")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    return yield* admission.list(sessionID)
  })
  const cancelInbox = Effect.fn("Session.cancelInbox")(
    (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) =>
      mutatePending(sessionID, inboxID, admission.cancel).pipe(
        Effect.tap(() => execution.recheckSubagentReports?.() ?? Effect.void),
      ),
    Effect.uninterruptible,
  )
  const steerInbox = Effect.fn("Session.steerInbox")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
  ) {
    yield* mutatePending(sessionID, inboxID, admission.steer)
    yield* execution.poke(sessionID)
  }, Effect.uninterruptible)
  const queueInbox = Effect.fn("Session.queueInbox")(
    (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) => mutatePending(sessionID, inboxID, admission.queue),
    Effect.uninterruptible,
  )
  const prompt = Effect.fn("Session.prompt")(
    (sessionID: SessionSchema.ID, input: PromptRequest, onAccepted?: Effect.Effect<void>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const messageID = input.id ?? SessionMessage.ID.create()
          const poked = { already: false }
          // openforge (task rtnfxfdc42c5): how long a person's message waits is measured from here to the answer.
          const measured =
            input.sender === "person" &&
            PromptTimes.came(
              sessionID,
              messageID,
              !(yield* execution.isActive(sessionID))
                ? "at rest"
                : input.delivery === "queue"
                  ? "at work, queued"
                  : "at work",
            )
          const unmeasured = () => {
            if (measured) PromptTimes.forget(messageID)
          }
          // openforge (task hwhy5dzpn3xr): the chat's row and whether the message is there are asked for several times.
          const admitted = yield* Effect.gen(function* () {
            const session = yield* get(sessionID)
            yield* requireOpen(session)
            const existing = yield* admission.reconcile({
              id: messageID,
              sessionID: session.id,
              type: "user",
              delivery: input.delivery ?? "steer",
            })
            PromptTimes.part(messageID, "looking the chat up")
            if (existing) {
              unmeasured()
              return existing
            }
            // Preparation, the staged revert commit and admission share one acquisition of the session's location
            // services, so projections see its config whoever called prompt.
            return yield* Effect.gen(function* () {
              const item = yield* restore(SessionPrompt.prepare({ session, messageID, input }))
              PromptTimes.part(messageID, "preparing it")
              // Commit a staged revert only after preparation succeeds, before admitting new work.
              if (session.revert) yield* SessionRevert.commit(bus, session)
              // openforge (task e6satmz6yr7f): at rest, the prompt is stored in one commit with its turn's start and its
              // delivery. A subagent's turn starts bound to its job, which is read as that start is stored.
              const rests = input.resume !== false && !session.parentID && !(yield* execution.isActive(sessionID))
              PromptTimes.handed(messageID)
              const admitted = yield* admission.admit({
                id: messageID,
                sessionID: session.id,
                item,
                wake: input.resume === false ? undefined : true,
                ...(rests
                  ? {
                      begin: Effect.suspend(() => {
                        poked.already = true
                        return Effect.andThen(execution.poke(sessionID), execution.isActive(sessionID))
                      }),
                    }
                  : {}),
              })
              const questions = yield* Effect.serviceOption(SessionQuestions.Service)
              if (Option.isSome(questions)) yield* questions.value.taken(session, item)
              return admitted
            }).pipe(
              instances.provide(session),
              Effect.provideService(Database.Service, database),
              Effect.provideService(FSUtil.Service, fs),
            )
          }).pipe(
            Effect.catchTag("SessionInbox.LifecycleConflict", () => new PromptConflictError({ sessionID, messageID })),
            (work) => StepReads.request("session.prompt", [sessionID, messageID], work),
            Effect.onError(() => Effect.sync(unmeasured)),
          )
          if (input.resume !== false && !poked.already) yield* execution.poke(sessionID)
          // Checkpoint an accepted handoff before observing cancellation. Prompt preparation above stays interruptible.
          if (onAccepted) yield* onAccepted
          return admitted
        }),
      ),
  )
  const shell = Effect.fn("Session.shell")(function* (
    sessionID: SessionSchema.ID,
    input: { id?: SessionMessage.ID; command: string },
  ) {
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    // Its message exists once it started: the same id again, as a client resends it when the connection dropped
    // (a release switch stops the service while the command runs), is not started a second time. Whichever service
    // follows the command reports its end once.
    if (input.id && (yield* message(sessionID, input.id))) return
    // The server owns completion recording even if the submitting client disconnects.
    const running = yield* Effect.gen(function* () {
      const started = yield* SessionShell.start({ session, command: input.command }).pipe(
        Effect.provideService(Instance.Service, instances),
        Effect.tapError((error) =>
          synthetic(sessionID, {
            text: `User shell command failed to start:\n${input.command}\n\n${error.message}`,
            description: input.command,
            metadata: { source: "shell", state: "error" },
            resume: false,
          }).pipe(
            Effect.catchTag("Session.NotFoundError", () => Effect.void),
            Effect.orDie,
          ),
        ),
        Effect.mapError((error) => new ShellStartError({ sessionID, message: error.message })),
      )
      const pending = { sessionID, notificationID: SessionMessage.ID.create(), shell: started.info }
      yield* bus.publish(
        SessionEvent.Shell.Started,
        {
          sessionID,
          shell: started.info,
        },
        {
          id: input.id ? Event.ID.make(input.id.replace(/^msg_/, "evt_")) : undefined,
          commit: () => kv.set(SessionShell.key(started.info.id), SessionShell.encode(pending)),
        },
      )
      return { pending, started }
    }).pipe(
      // A command that runs outlives this service in the tool runner, and only its record (the Started event and its
      // key) lets the next service report it: a stop that lands once it runs waits for the record. Only the wait for
      // plugins before the start can be stopped (see SessionShell.start).
      Effect.uninterruptible,
      Effect.flatMap((recorded) => report(recorded.pending, recorded.started)),
      Effect.forkIn(scope, { startImmediately: true }),
    )
    yield* Fiber.join(running)
  })
  // Shows a `!` command's end and admits its result for the model, then forgets it.
  const report = Effect.fnUntraced(function* (
    pending: SessionShell.Pending,
    started: Effect.Success<ReturnType<typeof SessionShell.start>>,
  ) {
    const terminal = yield* started.result
    const preview = yield* started.output
    yield* bus.publish(SessionEvent.Shell.Ended, {
      sessionID: pending.sessionID,
      shell: terminal.info,
      output: preview,
    })
    yield* synthetic(pending.sessionID, {
      id: pending.notificationID,
      ...ShellResult.userNotification(terminal),
      resume: false,
    }).pipe(
      Effect.catchTag("Session.NotFoundError", () => Effect.void),
      Effect.orDie,
    )
    yield* kv.remove(SessionShell.key(pending.shell.id))
  })
  // `!` commands an earlier service started and could not report: each is reported once it ends, as it would have been.
  const recoverShells = Effect.fn("Session.recoverShells")(function* () {
    const found: { readonly sessionID: SessionSchema.ID; readonly recover: Effect.Effect<void> }[] = []
    for (const entry of yield* KV.scanAll(kv, SessionShell.PREFIX)) {
      const pending = SessionShell.decode(entry.value)
      if (pending._tag === "None") {
        yield* kv.remove(entry.key)
        continue
      }
      const session = yield* store.get(pending.value.sessionID)
      if (!session) {
        yield* kv.remove(entry.key)
        continue
      }
      found.push({
        sessionID: session.id,
        recover: Effect.gen(function* () {
          const started = yield* SessionShell.resume({ session, shell: pending.value.shell }).pipe(
            Effect.provideService(Instance.Service, instances),
          )
          // One that finished while no service ran is admitted now; a running one when it ends.
          if (started.info.status === "running") yield* report(pending.value, started).pipe(Effect.forkIn(scope))
          else yield* report(pending.value, started)
        }).pipe(Effect.catch((error) => Effect.logWarning("cannot follow a `!` command after the restart", { error }))),
      })
    }
    return found
  })
  const skill = Effect.fn("Session.skill")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID?: SessionMessage.ID; skill: Skill.ID; resume?: boolean },
  ) {
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    const skill = yield* SessionSkill.get({ session, skill: input.skill }).pipe(
      Effect.provideService(Instance.Service, instances),
    )
    yield* bus.publish(
      SessionEvent.Skill.Activated,
      {
        sessionID,
        id: skill.id,
        name: skill.name,
        text: skill.content,
      },
      { id: input.messageID ? Event.ID.make(input.messageID.replace(/^msg_/, "evt_")) : undefined },
    )
    if (input.resume !== false)
      yield* execution
        .resume(sessionID)
        .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
  })
  const compact = Effect.fn("Session.compact")(function* (
    sessionID: SessionSchema.ID,
    input: {
      id?: SessionMessage.ID
      delivery?: SessionInbox.Delivery
      /** The models to write the summary, first choice first, in place of the compaction agent's. */
      models?: ReadonlyArray<Model.Ref>
    },
  ) {
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    if (session.revert) yield* SessionRevert.commit(bus, session)
    const inputID = input.id ?? SessionMessage.ID.create()
    const admitted = yield* admission
      .admitCompaction({
        id: inputID,
        sessionID,
        delivery: input.delivery ?? "steer",
        ...(input.models ? { models: input.models } : {}),
      })
      .pipe(
        Effect.catchTag("SessionInbox.LifecycleConflict", () => new CompactionConflictError({ sessionID, inputID })),
      )
    yield* execution.poke(sessionID)
    return admitted
  })
  const wait = Effect.fn("Session.wait")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    yield* execution.awaitIdle(sessionID)
  })
  const resume = Effect.fn("Session.resume")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    yield* execution.resume(sessionID)
  })
  const admitSynthetic = SessionSynthetic.make(store, admission, execution.poke)
  const synthetic = (sessionID: SessionSchema.ID, input: Omit<Parameters<typeof admitSynthetic>[0], "sessionID">) =>
    admitSynthetic({ ...input, sessionID })
  const interrupt = Effect.fn("Session.interrupt")(
    (sessionID: SessionSchema.ID, options?: { readonly resume?: boolean; readonly parent?: boolean }) =>
      Effect.uninterruptible(execution.interrupt(sessionID, options)),
  )
  const stage = Effect.fn("Session.revert.stage")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID: SessionMessage.ID; files?: boolean; beforeRestore?: Effect.Effect<void> },
  ) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.stage({
      session,
      messageID: input.messageID,
      files: input.files,
      beforeRestore: (input.beforeRestore ?? Effect.void).pipe(
        Effect.andThen(Effect.sync(() => repl.forget(sessionID))),
      ),
    }).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Database.Service, database),
      Effect.provideService(Bus.Service, bus),
    )
  })
  const clear = Effect.fn("Session.revert.clear")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    yield* SessionRevert.clear(session).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Bus.Service, bus),
    )
    // Work that arrived while reverted rang a muted doorbell; clearing the revert unmutes it.
    return yield* execution.poke(sessionID)
  })
  const commit = Effect.fn("Session.revert.commit")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.commit(bus, session)
  })
  const revert = { stage, clear, commit }
  const operations = {
    get,
    message,
    view,
    rename,
    archive,
    unarchive,
    setMetadata,
    snooze,
    setPermissions,
    switchAgent,
    switchModel,
    inbox,
    prompt,
    synthetic,
    shell,
    skill,
    compact,
    wait,
    resume,
    interrupt,
    cancelInbox,
    steerInbox,
    queueInbox,
    revert,
  }

  const forSession = (sessionID: SessionSchema.ID) => {
    const get = operations.get.bind(undefined, sessionID)
    const message = operations.message.bind(undefined, sessionID)
    const view = operations.view.bind(undefined, sessionID)
    const rename = operations.rename.bind(undefined, sessionID)
    const archive = operations.archive.bind(undefined, sessionID)
    const unarchive = operations.unarchive.bind(undefined, sessionID)
    const setMetadata = operations.setMetadata.bind(undefined, sessionID)
    const snooze = operations.snooze.bind(undefined, sessionID)
    const setPermissions = operations.setPermissions.bind(undefined, sessionID)
    const switchAgent = operations.switchAgent.bind(undefined, sessionID)
    const switchModel = operations.switchModel.bind(undefined, sessionID)
    const inbox = operations.inbox.bind(undefined, sessionID)
    const prompt = operations.prompt.bind(undefined, sessionID)
    const synthetic = operations.synthetic.bind(undefined, sessionID)
    const shell = operations.shell.bind(undefined, sessionID)
    const skill = operations.skill.bind(undefined, sessionID)
    const compact = operations.compact.bind(undefined, sessionID)
    const wait = operations.wait.bind(undefined, sessionID)
    const resume = operations.resume.bind(undefined, sessionID)
    const interrupt = operations.interrupt.bind(undefined, sessionID)
    const cancelInbox = operations.cancelInbox.bind(undefined, sessionID)
    const steerInbox = operations.steerInbox.bind(undefined, sessionID)
    const queueInbox = operations.queueInbox.bind(undefined, sessionID)
    const stage = operations.revert.stage.bind(undefined, sessionID)
    const clear = operations.revert.clear.bind(undefined, sessionID)
    const commit = operations.revert.commit.bind(undefined, sessionID)
    const revert = { stage, clear, commit }

    return {
      id: sessionID,
      get,
      message,
      view,
      rename,
      archive,
      unarchive,
      setMetadata,
      snooze,
      setPermissions,
      switchAgent,
      switchModel,
      inbox,
      prompt,
      synthetic,
      shell,
      skill,
      compact,
      wait,
      resume,
      interrupt,
      cancelInbox,
      steerInbox,
      queueInbox,
      revert,
    }
  }
  return { forSession, operations, recoverShells }
})

export type Handle = ReturnType<Effect.Success<ReturnType<typeof make>>["forSession"]>

// Mirrors the shell tool's in-memory preview safety limit.
