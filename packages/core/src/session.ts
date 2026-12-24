export * as Session from "./session.js"
export * from "./session/schema.js"

import { AI } from "@opencode/ai/effect"
import { DateTime, Effect, Layer, Context, Option, Stream } from "effect"
import { ListAnchor, ListCursor, ListFilter } from "@opencode/schema/session"
import { and, desc, eq } from "drizzle-orm"
import { Project } from "./project.js"
import { Model } from "@opencode/schema/model"
import { Location } from "./location.js"
import type { FileSystem } from "./filesystem.js"
import { SessionMessage } from "./session/message.js"
import { PromptInput } from "@opencode/schema/prompt-input"
import { Bus } from "./bus.js"
import { Instance } from "./instance/service.js"
import { Plugin } from "./plugin/service.js"
import { PluginHooks } from "./plugin/hooks.js"
import { Database } from "./database/database.js"
import { SessionProjector } from "./session/projector.js"
import { SessionMessageTable } from "./session/sql.js"
import { SessionSchema } from "./session/schema.js"
import { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import { App } from "./app.js"
import { Slug } from "./util/slug.js"
import { SessionPlacement } from "./session/placement.js"
import { SessionRunner } from "./session/runner/index.js"
import { SessionStore } from "./session/store.js"
import { SessionExecution } from "./session/execution.js"
import {
  AttachmentError,
  BusyError,
  ClosedError,
  CompactionConflictError,
  FolderNotFoundError,
  ForkEmptyError,
  InboxConflictError,
  InvalidListCursorError,
  EnterRefusedError,
  HomeRequiredError,
  MachineFolderUnavailableError,
  MessageDecodeError,
  MessageNotFoundError,
  NotFoundError,
  PromptConflictError,
  ReadUnsettledError,
  ShellStartError,
  SkillNotFoundError,
  SyntheticConflictError,
} from "./session/error.js"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { CodeModeRepl } from "./codemode/repl.js"
import { SessionEvent } from "./session/event.js"
import { SessionInbox } from "./session/inbox.js"
import { InstructionState } from "./session/instruction-state.js"
import { SessionGenerate } from "./session/generate.js"
import { SessionCommand } from "./session/command.js"
import {
  SessionMove,
  DestinationNotFoundError,
  DestinationNotDirectoryError,
  DestinationUnavailableError,
} from "./session/move.js"
import { SessionModelTransport } from "./session/model-transport.js"
import { aiClient } from "./effect/app-node-platform.js"
import { Snapshot } from "./snapshot.js"
import { Session } from "./session/session.js"
import { SessionDiff, TurnRangeError } from "./session/diff.js"
import { LocationServiceMap } from "./location-service-map.js"
import { MachinePlace } from "./machine/place.js"
import { MachineCommand } from "./machine/command.js"
import { Machines } from "./machine/machines.js"
import { MachinePlacePath } from "./machine/place-path.js"
import { SessionEnter } from "./session/enter.js"
import { SessionSender } from "./session/sender.js"
import { FSUtil } from "@opencode/util/fs-util"
import type { EventLog } from "@opencode/schema/event-log"
import type { FileDiff } from "@opencode/schema/file-diff"
import { Job } from "./job.js"
import type { Command } from "./command.js"
import type { SessionPlace } from "./session/place.js"
import { SessionPlaceStore } from "./session/place-store.js"
import { Environment } from "./environment/index.js"
import { Environments } from "./environments.js"
import { SessionEnvironment } from "./session/environment.js"
import { InstructionEntry } from "./session/instruction-entry.js"
import { ContinuityCommand } from "./continuity/command.js"
import { KV } from "./kv.js"

// get project -> project.locations
//
// get all sessions
//

// - by project
//   - by subpath
// - by workspace (home is special)

export { ListAnchor, ListCursor }

export const ListInput = SessionStore.ListInput
export type ListInput = SessionStore.ListInput

const DefaultListLimit = 50

type CreateBaseInput = {
  id?: SessionSchema.ID
  title?: string
  agent?: Agent.ID
  model?: Model.Ref
  metadata?: SessionSchema.Metadata
  permissions?: Permission.Ruleset
  /** The folder on a machine it starts inside; a child starts where its parent is when omitted. */
  inside?: SessionPlace.Inside
}
type CreateInput = CreateBaseInput &
  ({ location: Location.Ref; parentID?: never } | { parentID: SessionSchema.ID; location?: never })

type CompactInput = Parameters<Session.Handle["compact"]>[0] & { sessionID: SessionSchema.ID }

type ForkInput = {
  sessionID: SessionSchema.ID
  before?: SessionMessage.ID
}

export {
  AttachmentError,
  BusyError,
  ClosedError,
  CompactionConflictError,
  FolderNotFoundError,
  ForkEmptyError,
  InboxConflictError,
  InvalidListCursorError,
  HomeRequiredError,
  MachineFolderUnavailableError,
  MessageDecodeError,
  MessageNotFoundError,
  NotFoundError,
  PromptConflictError,
  ReadUnsettledError,
  ShellStartError,
  SkillNotFoundError,
  SyntheticConflictError,
}
type InboxItemRef = { readonly sessionID: SessionSchema.ID; readonly inboxID: SessionMessage.ID }

export { DestinationNotFoundError, DestinationNotDirectoryError, DestinationUnavailableError }
export { TurnRangeError }

/** What a read gives, with the chat's newest event it holds. */
export interface AsOf<A> {
  readonly value: A
  readonly seq?: number
}

export interface Interface {
  /** A cursor carries the filters of the request that produced it, so filters passed with a cursor are ignored. */
  readonly list: (input?: ListFilter & { readonly limit?: number; readonly cursor?: ListCursor }) => Effect.Effect<
    {
      readonly data: SessionSchema.Info[]
      readonly cursor: { readonly previous?: ListCursor; readonly next?: ListCursor }
    },
    InvalidListCursorError
  >
  readonly create: (
    input: CreateInput,
  ) => Effect.Effect<
    SessionSchema.Info,
    NotFoundError | FolderNotFoundError | HomeRequiredError | MachineFolderUnavailableError
  >
  readonly fork: (
    input: ForkInput,
  ) => Effect.Effect<SessionSchema.Info, NotFoundError | MessageNotFoundError | ForkEmptyError>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info, NotFoundError>
  readonly environment: (input: {
    readonly sessionID: SessionSchema.ID
    readonly variables?: SessionEnvironment.Variables
  }) => Effect.Effect<SessionEnvironment.Variables | undefined, NotFoundError>
  readonly view: (input: { sessionID: SessionSchema.ID; idle: number }) => Effect.Effect<void, NotFoundError>
  readonly remove: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly messages: (
    input: SessionStore.MessagesInput,
  ) => Effect.Effect<SessionMessage.Info[], NotFoundError | MessageDecodeError>
  readonly message: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionMessage.Info | undefined>
  /**
   * openforge: what `read` gives of the chat, and the number of its newest event (`durable.seq`) that this holds. Without
   * the number when events kept coming while it was read: some of it may then be older than the rest.
   */
  readonly asOf: <A, E>(sessionID: SessionSchema.ID, read: Effect.Effect<A, E>) => Effect.Effect<AsOf<A>, E>
  /** Experimental: {@link Interface.messages} with files stored in `blob` left as `media:` refs. */
  readonly messagesWithRefs: (
    input: SessionStore.MessagesInput,
  ) => Effect.Effect<SessionMessage.MediaInfo[], NotFoundError | MessageDecodeError>
  /** Experimental: {@link Interface.message} with files stored in `blob` left as `media:` refs. */
  readonly messageWithRefs: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionMessage.MediaInfo | undefined>
  readonly context: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionMessage.Info[], NotFoundError | MessageDecodeError>
  /** Structured diffs of the files changed by a turn or range of turns; see `SessionDiff.turn`. */
  readonly diff: (input: {
    readonly sessionID: SessionSchema.ID
    readonly from?: SessionMessage.ID
    readonly to?: SessionMessage.ID
    readonly context?: number
  }) => Effect.Effect<
    readonly FileDiff.Info[],
    | NotFoundError
    | MessageNotFoundError
    | TurnRangeError
    | Snapshot.Error
    | FileSystem.DirectoryNotFoundError
    | Location.UnavailableError
  >
  /**
   * Durable admitted session work not yet visible in projected history,
   * ordered by admission. Includes unpromoted user and synthetic inputs and
   * unhandled compaction barriers.
   */
  readonly inbox: (sessionID: SessionSchema.ID) => Effect.Effect<SessionInbox.Info[], NotFoundError>
  /** Experimental: {@link Interface.inbox} with files stored in `blob` left as `media:` refs. */
  readonly inboxWithRefs: (sessionID: SessionSchema.ID) => Effect.Effect<SessionInbox.MediaInfo[], NotFoundError>
  readonly cancelInbox: (input: InboxItemRef) => Effect.Effect<void, NotFoundError | InboxConflictError>
  readonly steerInbox: (input: InboxItemRef) => Effect.Effect<void, NotFoundError | InboxConflictError>
  readonly queueInbox: (input: InboxItemRef) => Effect.Effect<void, NotFoundError | InboxConflictError>
  /**
   * Durable, ordered session log read. Replays durable session bus after
   * the exclusive `after` cursor, emits a `Synced` marker at the captured
   * replay watermark, then continues live when `follow` is set.
   * The marker's seq may exceed the last emitted event because other durable
   * bus share the aggregate's sequence space.
   */
  readonly log: (input: {
    sessionID: SessionSchema.ID
    after?: number
    follow?: boolean
  }) => Stream.Stream<SessionEvent.DurableEvent | EventLog.Synced, NotFoundError>
  readonly switchAgent: (input: { sessionID: SessionSchema.ID; agent: Agent.ID }) => Effect.Effect<void, NotFoundError>
  readonly switchModel: (input: { sessionID: SessionSchema.ID; model: Model.Ref }) => Effect.Effect<void, NotFoundError>
  readonly rename: (input: { sessionID: SessionSchema.ID; title: string }) => Effect.Effect<void, NotFoundError>
  readonly archive: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly unarchive: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly setMetadata: (input: {
    sessionID: SessionSchema.ID
    metadata: SessionSchema.Metadata
  }) => Effect.Effect<void, NotFoundError>
  /** Experimental: snooze one end-of-turn check (its `metadata.source`) in the Session until a time; null ends it. */
  readonly snooze: (input: {
    sessionID: SessionSchema.ID
    source: string
    until: number | null
  }) => Effect.Effect<void, NotFoundError>
  readonly setPermissions: (input: {
    sessionID: SessionSchema.ID
    permissions: Permission.Ruleset
  }) => Effect.Effect<void, NotFoundError>
  /** The folder on a machine the Session has entered; undefined while it is home. */
  readonly place: (sessionID: SessionSchema.ID) => Effect.Effect<SessionPlace.Inside | undefined, NotFoundError>
  /**
   * The person's /enter: checks the folder as the agent's enter tool does, records it, and steers the person's message
   * into the chat with what changed, so the agent reads it at its next step.
   */
  readonly enter: (input: {
    sessionID: SessionSchema.ID
    folder: string
    /** false: the enter waits for the person's next message, and the chat answers both at once. */
    resume?: boolean
    sender?: SessionInbox.Sender
  }) => Effect.Effect<SessionEnter.Entered, NotFoundError | EnterRefusedError>
  /** The person's /leave: goes home, and says so in the chat as the person's message. */
  readonly leave: (sessionID: SessionSchema.ID, sender?: SessionInbox.Sender) => Effect.Effect<void, NotFoundError>
  /** Enters a folder on a machine (`inside`) or goes home (undefined), from the Session's next step. */
  readonly setPlace: (input: {
    sessionID: SessionSchema.ID
    inside: SessionPlace.Inside | undefined
  }) => Effect.Effect<void, NotFoundError>
  readonly move: SessionMove.Interface["move"]
  readonly prompt: (
    input: Parameters<Session.Handle["prompt"]>[0] & { sessionID: SessionSchema.ID },
    /** A bounded durability step after successful admission and wake, in the same interruption mask. */
    onAccepted?: Effect.Effect<void>,
  ) => ReturnType<Session.Handle["prompt"]>
  /** Generates text from current Session context without admitting input or mutating history. Its usage counts toward the Session's totals. */
  readonly generate: (
    input: Omit<SessionGenerate.Input, "session"> & { sessionID: SessionSchema.ID },
  ) => Effect.Effect<SessionGenerate.Result, NotFoundError | SessionGenerate.Error>
  readonly command: (input: {
    sessionID: SessionSchema.ID
    /** Runs the command once: a command already run with this id is not run again. */
    id?: SessionMessage.ID
    command: string
    text: string
    files?: PromptInput.Prompt["files"]
    agents?: PromptInput.Prompt["agents"]
    skills?: PromptInput.Prompt["skills"]
    delivery?: SessionInbox.Delivery
    sender?: SessionInbox.Sender
  }) => Effect.Effect<
    void,
    | NotFoundError
    | Command.NotFoundError
    | Command.ExecutionError
    | FileSystem.DirectoryNotFoundError
    | Location.UnavailableError
  >
  readonly shell: (
    input: Parameters<Session.Handle["shell"]>[0] & { sessionID: SessionSchema.ID },
  ) => ReturnType<Session.Handle["shell"]>
  /** The `!` commands an earlier service started and could not report; `recover` reports one once it ends. */
  readonly recoverShells: () => Effect.Effect<
    ReadonlyArray<{ readonly sessionID: SessionSchema.ID; readonly recover: Effect.Effect<void> }>
  >
  readonly skill: (
    input: Parameters<Session.Handle["skill"]>[0] & { sessionID: SessionSchema.ID },
  ) => ReturnType<Session.Handle["skill"]>
  readonly compact: (
    input: CompactInput,
  ) => Effect.Effect<SessionInbox.Compaction, NotFoundError | ClosedError | CompactionConflictError>
  readonly wait: (id: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  readonly background: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly resume: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<void, NotFoundError | ClosedError | SessionRunner.RunError>
  readonly interrupt: (
    sessionID: SessionSchema.ID,
    options?: { readonly resume?: boolean; readonly parent?: boolean },
  ) => Effect.Effect<boolean>
  readonly synthetic: (
    input: Parameters<Session.Handle["synthetic"]>[0] & { sessionID: SessionSchema.ID },
  ) => ReturnType<Session.Handle["synthetic"]>
  readonly revert: {
    readonly stage: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      files?: boolean
    }) => Effect.Effect<
      SessionSchema.Revert,
      | NotFoundError
      | MessageNotFoundError
      | BusyError
      | Snapshot.Error
      | FileSystem.DirectoryNotFoundError
      | Location.UnavailableError
    >
    readonly clear: (
      sessionID: SessionSchema.ID,
    ) => Effect.Effect<
      void,
      NotFoundError | BusyError | Snapshot.Error | FileSystem.DirectoryNotFoundError | Location.UnavailableError
    >
    readonly commit: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | BusyError>
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Session") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const app = yield* App.Service
    const database = yield* Database.Service
    const fs = yield* FSUtil.Service
    const db = database.db
    const bus = yield* Bus.Service
    const projects = yield* Project.Service
    const execution = yield* SessionExecution.Service
    const llm = yield* AI.Service
    const transport = yield* SessionModelTransport.Service
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const moves = yield* SessionMove.Service
    const jobs = yield* Job.Service
    const repl = yield* CodeModeRepl.Service
    const environments = yield* SessionEnvironment.Service
    const locations = yield* LocationServiceMap.Service
    const places = yield* MachinePlace.Service
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const kv = yield* KV.Service
    const environmentLookup = yield* Environments.Service
    const sessions = yield* Session.make()
    // An unreachable environment, such as an offline machine or a cold sandbox, doesn't count as missing.
    const folderMissing = (location: Location.Ref) =>
      Effect.gen(function* () {
        // openforge: a chat an earlier release placed on a machine has a path only that machine's own services read.
        if (MachinePlacePath.isMachinePath(location.directory)) return false
        const id = Environment.ID.make(location.workspaceID ?? Environment.localID)
        if ((yield* environmentLookup.availability(id))._tag !== "Ready") return false
        const environment = yield* environmentLookup.get(id)
        return !(yield* Environment.exists(environment.files, location.directory))
      }).pipe(Effect.orElseSucceed(() => false))
    const isDurableSessionEvent = (item: Bus.LogItem): item is SessionEvent.DurableEvent =>
      Object.hasOwn(SessionEvent.Durable.cases, item.type)

    const result = Service.of({
      create: Effect.fn("Session.create")(function* (input) {
        const sessionID = input.id ?? SessionSchema.ID.create()
        const recorded = yield* store.get(sessionID)
        if (recorded) return recorded
        const parent = input.parentID ? yield* store.get(input.parentID) : undefined
        if (input.parentID && parent === undefined) return yield* new NotFoundError({ sessionID: input.parentID })
        if (parent && (yield* folderMissing(parent.location)))
          return yield* new FolderNotFoundError({ directory: parent.location.directory })
        const location = parent?.location ?? (input.location && LocationServiceMap.canonical(input.location))
        if (location === undefined)
          return yield* Effect.die(new Error("Session.create requires either location or an existing parentID"))
        // openforge: a chat starts at a home; a subagent of a chat an earlier release placed on a machine starts there.
        if (!parent && MachinePlacePath.isMachinePath(location.directory))
          return yield* new HomeRequiredError({ directory: location.directory })
        const placed = yield* SessionPlacement.resolve({ projects, places }, location)
        const projected = yield* bus
          .publish(
            SessionEvent.Created,
            {
              sessionID,
              slug: Slug.create(),
              version: app.version,
              projectID: placed.projectID,
              parentID: input.parentID,
              location,
              subpath: placed.subpath,
              title: input.title,
              agent: input.agent,
              // Children inherit metadata and permissions the way they inherit
              // location, so host policies that read them treat the family uniformly.
              metadata: input.metadata ?? parent?.metadata,
              permissions: input.permissions ?? parent?.permissions,
              model: input.model,
            },
            { location },
          )
          .pipe(
            Effect.as({ type: "created" } as const),
            Effect.catchDefect((defect) => {
              if (!(defect instanceof SessionProjector.SessionAlreadyProjected)) {
                return Effect.die(defect)
              }
              // Concurrent creation lost the projection race. The existing Session identity wins.
              return store
                .get(sessionID)
                .pipe(
                  Effect.flatMap((session) =>
                    session ? Effect.succeed({ type: "existing", session } as const) : Effect.die(defect),
                  ),
                )
            }),
          )
        if (projected.type === "existing") return projected.session
        const inside = input.inside ?? (input.parentID ? yield* SessionPlaceStore.read(db, input.parentID) : undefined)
        if (inside) yield* bus.publish(SessionEvent.PlaceUpdated, { sessionID, inside })
        // TODO: Restore recorded sessions onto replacement synchronized workspaces in a future API slice.
        return yield* result.get(sessionID).pipe(Effect.orDie)
      }),
      fork: Effect.fn("Session.fork")(function* (input) {
        const parent = yield* result.get(input.sessionID)
        const boundary = yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, input.sessionID),
              input.before ? eq(SessionMessageTable.id, input.before) : undefined,
            ),
          )
          .orderBy(desc(SessionMessageTable.seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (!boundary && input.before)
          return yield* new MessageNotFoundError({
            sessionID: input.sessionID,
            messageID: input.before,
          })
        if (!boundary) return yield* new ForkEmptyError({ sessionID: input.sessionID })
        const sessionID = SessionSchema.ID.create()
        const inherited = yield* db
          .transaction(() =>
            Effect.all({
              instructions: InstructionState.current(db, parent.id),
              instructionEntries: InstructionEntry.snapshot(db, parent.id),
            }),
          )
          .pipe(Effect.orDie)
        // The projector seeds the fork from the parent's instruction state at the boundary when it can; these newest
        // values are its fallback.
        yield* bus.publish(SessionEvent.Forked, {
          sessionID,
          parentID: parent.id,
          boundary: { type: input.before ? "before" : "through", messageID: boundary.id },
          ...inherited,
        })
        const forked = yield* result.get(sessionID).pipe(Effect.orDie)
        yield* Effect.gen(function* () {
          yield* Plugin.awaitActivation
          const hooks = yield* PluginHooks.Service
          yield* hooks.trigger("session", "fork", { sessionID })
        }).pipe(
          instances.provide(forked),
          Effect.catchCause((cause) => Effect.logWarning("fork hook failed", { sessionID, cause })),
        )
        return forked
      }),
      get: sessions.operations.get,
      environment: Effect.fn("Session.environment")(function* (input) {
        yield* result.get(input.sessionID)
        if (input.variables !== undefined) yield* environments.set(input.sessionID, input.variables)
        return yield* environments.get(input.sessionID)
      }),
      view: (input) => sessions.operations.view(input.sessionID, input),
      remove: Effect.fn("Session.remove")(function* (sessionID) {
        yield* result.get(sessionID)
        yield* execution.interrupt(sessionID)
        yield* execution.awaitIdle(sessionID)
        yield* jobs.cancelSession(sessionID)
        yield* transport.close(sessionID)
        const children = yield* store.list({ parentID: sessionID })
        // Delete the parent before its children: an interrupted child settles through the report
        // path, and a report admitted just before the parent's deletion wakes an execution whose
        // lifecycle write then fails on the deleted row.
        yield* environments.clear(sessionID)
        yield* bus.publish(SessionEvent.Deleted, { sessionID })
        yield* bus.remove(sessionID)
        yield* Effect.forEach(children, (child) => result.remove(child.id), { concurrency: 1, discard: true })
      }),
      list: Effect.fn("Session.list")(function* (input = {}) {
        const filter =
          input.cursor === undefined
            ? input
            : yield* ListCursor.parse(input.cursor).pipe(Effect.mapError(() => new InvalidListCursorError()))
        const data = yield* store.list({ ...filter, limit: input.limit ?? DefaultListLimit })
        const first = data[0]
        const last = data.at(-1)
        return {
          data,
          cursor: {
            previous: first
              ? ListCursor.make({
                  ...filter,
                  anchor: { id: first.id, time: DateTime.toEpochMillis(first.time.updated), direction: "previous" },
                })
              : undefined,
            next: last
              ? ListCursor.make({
                  ...filter,
                  anchor: { id: last.id, time: DateTime.toEpochMillis(last.time.updated), direction: "next" },
                })
              : undefined,
          },
        }
      }),
      messages: Effect.fn("Session.messages")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* store.messages(input)
      }),
      message: (input) => sessions.operations.message(input.sessionID, input.messageID),
      // An event and what it changes are committed together, so the same number before and after says nothing came between.
      asOf: Effect.fnUntraced(function* (sessionID, read) {
        const attempt = Effect.gen(function* () {
          const seq = yield* Bus.latestSequence(db, sessionID)
          const value = yield* read
          return (yield* Bus.latestSequence(db, sessionID)) === seq ? { value, seq } : { value }
        })
        const first = yield* attempt
        return first.seq === undefined ? yield* attempt : first
      }),
      messagesWithRefs: Effect.fn("Session.messagesWithRefs")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* store.messagesWithRefs(input)
      }),
      messageWithRefs: Effect.fn("Session.messageWithRefs")(function* (input) {
        const session = yield* result.get(input.sessionID).pipe(Effect.option)
        if (Option.isNone(session)) return undefined
        const stored = yield* store.messageWithRefs(input.messageID)
        return stored?.sessionID === input.sessionID ? stored.message : undefined
      }),
      context: Effect.fn("Session.context")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* store.context(sessionID)
      }),
      diff: Effect.fn("Session.diff")(function* (input) {
        const session = yield* result.get(input.sessionID)
        const active = yield* execution.isActive(input.sessionID)
        return yield* SessionDiff.turn(db, locations, {
          session,
          active,
          from: input.from,
          to: input.to,
          context: input.context,
        })
      }),
      inbox: sessions.operations.inbox,
      inboxWithRefs: Effect.fn("Session.inboxWithRefs")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* SessionInbox.listWithRefs(db, sessionID)
      }),
      cancelInbox: (input) => sessions.operations.cancelInbox(input.sessionID, input.inboxID),
      steerInbox: (input) => sessions.operations.steerInbox(input.sessionID, input.inboxID),
      queueInbox: (input) => sessions.operations.queueInbox(input.sessionID, input.inboxID),
      log: (input) =>
        Stream.unwrap(
          result
            .get(input.sessionID)
            .pipe(Effect.as(bus.log({ aggregateID: input.sessionID, after: input.after, follow: input.follow }))),
        ).pipe(
          Stream.filter(
            (item): item is SessionEvent.DurableEvent | EventLog.Synced =>
              Bus.isSynced(item) || isDurableSessionEvent(item),
          ),
        ),
      prompt: (input, onAccepted) => sessions.operations.prompt(input.sessionID, input, onAccepted),
      generate: Effect.fn("Session.generate")(function* (input) {
        const session = yield* result.get(input.sessionID)
        const { sessionID: _, ...rest } = input
        return yield* SessionGenerate.generate({ ...rest, session }).pipe(
          Effect.provideService(FSUtil.Service, fs),
          Effect.provideService(Instance.Service, instances),
          Effect.provideService(Database.Service, database),
          Effect.provideService(AI.Service, llm),
          Effect.provideService(Bus.Service, bus),
        )
      }),
      command: Effect.fn("Session.command")(function* (input) {
        const session = yield* result.get(input.sessionID)
        return yield* SessionCommand.execute({ ...input, session }).pipe(
          Effect.provideService(Instance.Service, instances),
          Effect.provideService(LocationServiceMap.Service, locations),
          ContinuityCommand.once(kv, input.id),
        )
      }),
      shell: (input) => sessions.operations.shell(input.sessionID, input),
      recoverShells: sessions.recoverShells,
      skill: (input) => sessions.operations.skill(input.sessionID, input),
      switchAgent: (input) => sessions.operations.switchAgent(input.sessionID, input),
      switchModel: (input) => sessions.operations.switchModel(input.sessionID, input),
      rename: (input) => sessions.operations.rename(input.sessionID, input),
      archive: sessions.operations.archive,
      unarchive: sessions.operations.unarchive,
      setMetadata: (input) => sessions.operations.setMetadata(input.sessionID, input),
      snooze: (input) => sessions.operations.snooze(input.sessionID, input),
      setPermissions: (input) => sessions.operations.setPermissions(input.sessionID, input),
      place: Effect.fn("Session.place")(function* (sessionID) {
        return (yield* result.get(sessionID)).inside
      }),
      enter: Effect.fn("Session.enter")(function* (input) {
        const session = yield* result.get(input.sessionID)
        const entered = yield* SessionEnter.check({
          sessionID: input.sessionID,
          folder: input.folder,
          home: session.location.directory,
          where: session.inside,
        }).pipe(
          Effect.provideService(Machines.Service, machines),
          Effect.provideService(MachineCommand.Service, commands),
          Effect.provideService(MachinePlace.Service, places),
          instances.provide(session),
          Effect.catch((error) => (error instanceof EnterRefusedError ? Effect.fail(error) : Effect.die(error))),
        )
        // The chat goes there as his message is delivered, so the folder's instructions come after it (spec section 4).
        yield* result
          .prompt({
            sessionID: input.sessionID,
            text: `/enter ${entered.place}\n\n${entered.content}`,
            metadata: { [SessionInbox.PLACE]: { inside: entered.inside }, ...SessionSender.MADE },
            ...(input.resume === false ? { resume: false } : {}),
            sender: input.sender,
          })
          .pipe(Effect.catchIf((error) => error._tag !== "Session.NotFoundError", Effect.die))
        return entered
      }),
      leave: Effect.fn("Session.leave")(function* (sessionID, sender) {
        const session = yield* result.get(sessionID)
        yield* result
          .prompt({
            sessionID,
            text: `/leave\n\n${SessionEnter.left(session.location.directory, session.inside)}`,
            metadata: { ...(session.inside ? { [SessionInbox.PLACE]: {} } : {}), ...SessionSender.MADE },
            sender,
          })
          .pipe(Effect.catchIf((error) => error._tag !== "Session.NotFoundError", Effect.die))
      }),
      setPlace: Effect.fn("Session.setPlace")(function* (input) {
        const session = yield* result.get(input.sessionID)
        if (session.inside === undefined && input.inside === undefined) return
        yield* bus.publish(SessionEvent.PlaceUpdated, { sessionID: input.sessionID, inside: input.inside })
      }),
      move: moves.move,
      compact: (input) => sessions.operations.compact(input.sessionID, input),
      wait: sessions.operations.wait,
      active: execution.active,
      background: Effect.fn("Session.background")(function* (sessionID) {
        yield* result.get(sessionID)
        const backgrounded = yield* jobs.backgroundAll({ sessionID })
        if (backgrounded.length === 0) return
        const active = new Set(repl.activeRuns(sessionID))
        for (const job of backgrounded) {
          if (job.type === "codemode" && active.has(job.id)) repl.markBackground(sessionID, job.id)
        }
        yield* result
          .synthetic({
            sessionID,
            text: [
              "User requested that active blocking work be moved to the background.",
              "",
              "Backgrounded work:",
              ...backgrounded.map((job) => `- ${job.type}: ${job.title && job.title.length > 0 ? job.title : job.id}`),
              "",
              "The backgrounded work is still unfinished. Move on to other work if you can. If there is nothing else useful to do, finish your response. Do not wait, sleep, poll, or report the backgrounded work as complete until a later completion notification is added to the conversation.",
            ].join("\n"),
          })
          .pipe(Effect.catchTag("Session.SyntheticConflictError", Effect.die))
      }),
      resume: sessions.operations.resume,
      synthetic: (input) => sessions.operations.synthetic(input.sessionID, input),
      interrupt: sessions.operations.interrupt,
      revert: {
        stage: (input) =>
          sessions.operations.revert.stage(input.sessionID, {
            messageID: input.messageID,
            files: input.files,
            beforeRestore: Effect.gen(function* () {
              const active = new Set(repl.activeRuns(input.sessionID))
              const ids = new Set(repl.backgroundRuns(input.sessionID))
              for (const recovery of yield* jobs.runningBackground) {
                if (
                  recovery.kind === "codemode" &&
                  recovery.sessionID === input.sessionID &&
                  active.has(recovery.jobID)
                )
                  ids.add(recovery.jobID)
              }
              yield* Effect.forEach(ids, (runID) => jobs.cancel(runID), { discard: true })
            }),
          }),
        clear: sessions.operations.revert.clear,
        commit: sessions.operations.revert.commit,
      },
    })

    return result
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [
    CodeModeRepl.node,
    Job.node,
    SessionEnvironment.node,
    Database.node,
    KV.node,
    Bus.node,
    Project.node,
    SessionExecution.node,
    SessionModelTransport.node,
    aiClient,
    SessionStore.node,
    Instance.node,
    SessionInbox.node,
    SessionMove.node,
    SessionProjector.node,
    LocationServiceMap.node,
    MachinePlace.node,
    Machines.node,
    MachineCommand.node,
    Environments.node,
    FSUtil.node,
    App.node,
  ],
})
