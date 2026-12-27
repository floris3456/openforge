import { describe, expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { CodeModeSnapshotFile } from "@opencode/core/codemode/snapshot-file"
import { CodeModeSnapshots } from "@opencode/core/codemode/snapshots"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import type { FileSystem } from "@opencode/core/filesystem"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionDoorbell } from "@opencode/core/session/doorbell"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionShell } from "@opencode/core/session/shell"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Shell } from "@opencode/core/shell"
import { ShellRunner } from "@opencode/core/shell/runner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Clock, Context, DateTime, Deferred, Effect, Exit, Layer, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import * as TestMachine from "./fixture/test-machine"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionInbox.node,
      Job.node,
      KV.node,
      CodeModeRepl.node,
      CodeModeSnapshotFile.node,
      Session.node,
      SessionContinuity.node,
      ShellRunner.node,
    ]),
    [CodeModeSnapshotFile.node.replace(CodeModeSnapshots.memoryLayer)],
  ),
)

const chat = (name: string) => SessionSchema.ID.make(`ses_family_${name}`)
const HOME = "/project"
const STUCK = "/stuck"
const MACHINE = "devbox:/work"
/** A folder on a machine opens before its chat is taken up, whatever runs there. This one opens as `STUCK` does. */
const FAR = "devbox:/stuck"
/** How long an unreachable machine's folder takes to give up here. */
const GIVES_UP = 60_000

const shellInfo = (id: string): Shell.Info => ({
  id: Shell.ID.make(id),
  status: "running",
  command: "sleep 600",
  cwd: STUCK,
  shell: "sh",
  file: "/tmp/unused",
  metadata: {},
  time: { started: 0 },
})

const pause = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

/** Waits in real time, at most 10 seconds: what then isn't so fails where the test looks at it. */
const until = Effect.fnUntraced(function* (holds: Effect.Effect<boolean>) {
  for (let tries = 0; tries < 1_000 && !(yield* holds); tries++) yield* pause(10)
})

const answers = { count: 0 }
/** An answer at the chat's end that says its work is done. */
const answered = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(
    SessionMessage.Assistant.make({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.ID.make("general"),
      model: Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") }),
      content: [SessionMessage.AssistantText.make({ type: "text", text: "[parent: done] ready" })],
      time: { created: DateTime.makeUnsafe(1), completed: DateTime.makeUnsafe(2) },
    }),
  )
  yield* db
    .insert(SessionMessageTable)
    .values({
      id: SessionMessage.ID.make(id),
      session_id: sessionID,
      type,
      seq: 10_000 + answers.count++,
      time_created: 1,
      data,
    })
    .run()
    .pipe(Effect.orDie)
})

/** A restart whose chats' turns are noted with the clock's time; the folder `STUCK` opens once `open` is told to. */
const restarted = Effect.fnUntraced(function* (options?: {
  readonly flags?: string
  /** Each turn ends with an answer for the chat above it. */
  readonly answers?: boolean
}) {
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  const jobs = yield* Job.Service
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const open = yield* Deferred.make<void>()
  /** Told once the machine of `MACHINE` answers again; until then its folder gives up each time it is asked for. */
  const back = yield* Deferred.make<void>()
  const asked = yield* Deferred.make<void>()
  const followed: SessionSchema.ID[] = []
  const turns = new Map<SessionSchema.ID, { readonly at: number; readonly jobs: ReadonlyArray<string> }>()
  const runner = Layer.succeed(
    SessionRunner.Service,
    SessionRunner.Service.of({
      drain: (input) =>
        Effect.gen(function* () {
          turns.set(input.sessionID, {
            at: yield* Clock.currentTimeMillis,
            jobs: (yield* jobs.runningBackground).flatMap((row) => (row.kind === "shell" ? [row.shellID] : [])),
          })
          yield* inbox.promote(input.sessionID, "input")
          if (options?.answers) yield* answered(database.db, input.sessionID)
          return SessionRunner.DrainResult.Complete()
        }).pipe(Effect.provideService(SessionInbox.Service, inbox)),
    }),
  )
  const plugin = Layer.succeed(
    Plugin.Service,
    Plugin.Service.of({
      activate: () => Effect.void,
      list: () => Effect.succeed([]),
      gui: () => Effect.succeed(undefined),
      close: () => Effect.void,
      awaitActivation: Effect.void,
      hold: () => Effect.succeed(Effect.void),
    }),
  )
  const shell = Layer.succeed(
    Shell.Service,
    // The sweep only looks commands up and follows them.
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    {
      get: (id: Shell.ID) => Effect.succeed(shellInfo(id)),
      list: () => Effect.succeed([]),
      wait: () => Effect.never,
      result: () => Effect.never,
      stop: (id: Shell.ID) => Effect.succeed(shellInfo(id)),
    } as unknown as Shell.Interface,
  )
  const opening = (directory: string): Effect.Effect<void, Location.UnavailableError> => {
    if (directory === STUCK || directory === FAR)
      return Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(open)))
    if (directory !== MACHINE || Deferred.isDoneUnsafe(back)) return Effect.void
    return Deferred.succeed(asked, undefined).pipe(
      Effect.andThen(Effect.sleep(GIVES_UP)),
      Effect.andThen(
        Effect.fail(
          new Location.UnavailableError({
            directory: AbsolutePath.make(MACHINE),
            machine: "devbox",
            reason: "it did not answer",
            cause: new Error("it did not answer"),
          }),
        ),
      ),
    )
  }
  const locations = Layer.effect(
    LocationServiceMap.Service,
    makeLocationServiceMap(
      (ref) =>
        // The sweep only needs these of a folder's services.
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        Layer.unwrap(
          Effect.as(
            opening(ref.directory),
            Layer.mergeAll(runner, Flag.testLayer([], { overrides: options?.flags ?? "" }), plugin, shell),
          ),
        ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      // One that failed to open is asked for again, as the service does.
      { idleTimeToLive: (ref) => (ref.directory === MACHINE ? 0 : "1 day") },
    ),
  )
  const instances = AppNodeBuilder.build(Instance.node, [LocationServiceMap.node.replace(locations)]).pipe(Layer.fresh)
  const sessionLayer = Layer.effect(
    Session.Service,
    Effect.gen(function* () {
      const execution = yield* SessionExecution.Service
      return Session.Service.of({
        ...sessions,
        synthetic: (input) =>
          sessions
            .synthetic({ ...input, resume: false })
            .pipe(Effect.tap(() => (input.resume === false ? Effect.void : execution.wake(input.sessionID)))),
        // Following one takes its folder's whole services, which these folders don't have.
        recoverShells: () =>
          Effect.map(sessions.recoverShells(), (found) =>
            found.map(({ sessionID }) => ({ sessionID, recover: Effect.sync(() => void followed.push(sessionID)) })),
          ),
      })
    }),
  )
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const context = yield* Layer.buildWithScope(
    SessionRestart.layer().pipe(
      Layer.provideMerge(sessionLayer),
      Layer.provideMerge(Layer.fresh(SessionExecution.layer)),
      Layer.provide(Layer.succeed(Database.Service, database)),
      Layer.provide(Layer.succeed(Bus.Service, bus)),
      Layer.provide(Layer.succeed(SessionStore.Service, store)),
      Layer.provide(Layer.succeed(Job.Service, jobs)),
      Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
      Layer.provide(instances),
      Layer.provide(TestMachine.away(back)),
    ),
    scope,
  )
  const sweep = yield* Effect.forkIn(Context.get(context, SessionRestart.Service).resumeSuspendedSessions, scope)
  /** Waits in real time until that many chats had a turn, and a while for one more; then says which had. Fails as the
   *  restart did. */
  const went = Effect.fnUntraced(function* (count: number) {
    const failed = () => {
      const ended = sweep.pollUnsafe()
      return ended && Exit.isFailure(ended) ? ended : undefined
    }
    yield* until(Effect.sync(() => turns.size >= count || failed() !== undefined))
    yield* pause(100)
    yield* failed() ?? Effect.void
    return [...turns.keys()].sort()
  })
  /** Waits until the sweep asks for the folder that doesn't open, and what it does beside that is at rest. */
  const waits = Deferred.await(asked).pipe(Effect.andThen(pause(100)))
  const execution = Context.get(context, SessionExecution.Service)
  return { open, back, turns, went, waits, followed, execution }
})

const seed = Effect.fnUntraced(function* (
  id: SessionSchema.ID,
  input: {
    readonly directory?: string
    readonly parent?: SessionSchema.ID
    readonly rests?: boolean
    readonly metadata?: SessionSchema.Metadata
  } = {},
) {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id,
      project_id: Project.ID.global,
      slug: id,
      directory: input.directory ?? HOME,
      title: id,
      version: "test",
      ...(input.parent ? { parent_id: input.parent } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.rests ? {} : { time_suspended: 1 }),
    })
    .run()
    .pipe(Effect.orDie)
})

const seedJob = Effect.fnUntraced(function* (
  owner: SessionSchema.ID,
  recovery: Extract<Job.Recovery, { kind: "shell" | "subagent" }>,
) {
  const { db } = yield* Database.Service
  const child = recovery.kind === "subagent" ? recovery.childSessionID : null
  yield* db
    .insert(JobTable)
    .values({
      notification_id: SessionMessage.ID.create(),
      id: recovery.kind === "subagent" ? recovery.childSessionID : recovery.shellID,
      session_id: owner,
      child_session_id: child,
      kind: recovery.kind,
      title: "work",
      status: "running",
      output: null,
      error: null,
      recovery,
      time_created: 1,
      time_updated: 1,
    })
    .run()
    .pipe(Effect.orDie)
})

const command = (owner: SessionSchema.ID) =>
  seedJob(owner, { kind: "shell", sessionID: owner, shellID: `sh_${owner}`, command: "sleep 600" })

const helper = (parent: SessionSchema.ID, child: SessionSchema.ID) =>
  seedJob(parent, {
    kind: "subagent",
    parentSessionID: parent,
    childSessionID: child,
    agent: "general",
    description: "work",
  })

const told = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
  const store = yield* SessionStore.Service
  return (yield* store.messages({ sessionID })).flatMap((message) =>
    message.type === "synthetic" ? [message.text] : [],
  )
})

describe("a restart with a folder that doesn't open", () => {
  const [stuck, second, third] = [chat("a_stuck"), chat("b_second"), chat("c_third")]

  it.effect("lets the other chats go on when nothing runs in it", () =>
    Effect.gen(function* () {
      yield* seed(stuck, { directory: STUCK })
      yield* seed(second)
      yield* seed(third)
      const { open, went } = yield* restarted()
      expect(yield* went(2)).toEqual([second, third])
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(3)).toEqual([stuck, second, third])
    }),
  )

  it.effect("lets the other chats go on when a command runs in it, which its own chat waits for", () =>
    Effect.gen(function* () {
      yield* seed(stuck, { directory: STUCK })
      yield* command(stuck)
      yield* seed(second)
      yield* command(second)
      const { open, turns, went } = yield* restarted()
      expect(yield* went(1)).toEqual([second])
      expect(turns.get(second)?.jobs).toContain(`sh_${second}`)
      yield* TestClock.adjust("2 minutes")
      expect(yield* went(1)).toEqual([second])
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(2)).toEqual([stuck, second])
      expect(turns.get(stuck)?.jobs).toContain(`sh_${stuck}`)
    }),
  )

  it.effect("lets the other chats go on when a `!` command runs in it", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      yield* seed(stuck, { directory: STUCK })
      const shell = shellInfo(`sh_${stuck}`)
      yield* kv.set(
        SessionShell.key(shell.id),
        SessionShell.encode({ sessionID: stuck, notificationID: SessionMessage.ID.create(), shell }),
      )
      yield* seed(second)
      const { open, went, followed } = yield* restarted()
      expect(yield* went(1)).toEqual([second])
      expect(followed).toEqual([])
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(2)).toEqual([stuck, second])
      expect(followed).toEqual([stuck])
    }),
  )

  it.effect(
    "lets the other chats go on at once when its machine can't be reached, and takes up its command later",
    () =>
      Effect.gen(function* () {
        yield* seed(stuck, { directory: MACHINE })
        yield* command(stuck)
        yield* seed(second)
        const { back, turns, went, waits } = yield* restarted()
        const started = yield* Clock.currentTimeMillis
        expect(yield* went(1)).toEqual([second])
        expect(turns.get(second)?.at).toBe(started)
        yield* waits
        yield* TestClock.adjust(GIVES_UP)
        expect(yield* went(1)).toEqual([second])
        const { db } = yield* Database.Service
        expect(yield* SessionInbox.list(db, stuck)).toEqual([])
        expect(yield* told(stuck)).toEqual([])
        yield* Deferred.succeed(back, undefined)
        expect(yield* went(2)).toEqual([stuck, second])
        expect(turns.get(stuck)?.jobs).toContain(`sh_${stuck}`)
        expect(yield* SessionInbox.list(db, stuck)).toEqual([])
      }),
  )

  it.effect("wakes a chat with something unread once its machine is back", () =>
    Effect.gen(function* () {
      yield* seed(stuck, { directory: MACHINE, rests: true })
      const inbox = yield* SessionInbox.Service
      yield* inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: stuck,
        item: {
          type: "synthetic",
          payload: SessionInbox.SyntheticPayload.make({ text: "the build ended" }),
          delivery: "steer",
        },
      })
      const { db } = yield* Database.Service
      yield* SessionDoorbell.ring(db, stuck)
      const { back, went, waits } = yield* restarted()
      yield* waits
      yield* TestClock.adjust(GIVES_UP)
      expect(yield* went(0)).toEqual([])
      yield* Deferred.succeed(back, undefined)
      expect(yield* went(1)).toEqual([stuck])
    }),
  )

  it.effect("lets a lead go on without its helper's folder after a few seconds, and takes the helper up later", () =>
    Effect.gen(function* () {
      const [lead, beside] = [second, third]
      yield* seed(lead)
      yield* seed(stuck, { directory: STUCK, parent: lead })
      yield* helper(lead, stuck)
      yield* command(stuck)
      yield* seed(beside, { parent: lead })
      yield* helper(lead, beside)
      const { open, turns, went, waits } = yield* restarted()
      const started = yield* Clock.currentTimeMillis
      yield* waits
      yield* TestClock.adjust("5 seconds")
      expect(yield* went(2)).toEqual([lead, beside])
      expect(turns.get(lead)?.at).toBe(started + 5_000)
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(3)).toEqual([stuck, lead, beside])
      expect(turns.get(stuck)?.jobs).toContain(`sh_${stuck}`)
      const { db } = yield* Database.Service
      const attempts = yield* db
        .select({ id: SessionTable.id, attempts: SessionTable.resume_attempts })
        .from(SessionTable)
        .all()
        .pipe(Effect.orDie)
      expect(attempts.every((row) => row.attempts <= 1)).toBe(true)
    }),
  )

  it.effect("doesn't let a lead wait longer for a helper at rest there, whose folder says how it is taken up", () =>
    Effect.gen(function* () {
      const lead = second
      yield* seed(lead)
      yield* seed(stuck, { directory: STUCK, parent: lead, rests: true })
      yield* helper(lead, stuck)
      const { went, waits } = yield* restarted({ flags: "subagent_join" })
      yield* waits
      yield* TestClock.adjust("5 seconds")
      expect(yield* went(1)).toEqual([lead])
    }),
  )

  it.effect("keeps a chat that waits for its folder from a turn before its command is taken up", () =>
    Effect.gen(function* () {
      const other = second
      yield* seed(stuck, { directory: STUCK })
      yield* command(stuck)
      yield* seed(other, { parent: stuck })
      yield* helper(stuck, other)
      const { execution, open, turns, went, waits } = yield* restarted()
      yield* waits
      yield* TestClock.adjust("5 seconds")
      expect(yield* went(1)).toEqual([other])
      yield* execution.wake(stuck)
      expect(yield* execution.isActive(stuck)).toBe(false)
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(2)).toEqual([stuck, other])
      expect(turns.get(stuck)?.jobs).toContain(`sh_${stuck}`)
      yield* execution.awaitIdle(stuck)
      expect(yield* SessionDoorbell.peek((yield* Database.Service).db, stuck)).toBe(false)
    }),
  )

  it.effect("holds a helper's report while a helper of its own waits for its folder", () =>
    Effect.gen(function* () {
      const [lead, middle] = [second, third]
      yield* seed(lead)
      yield* seed(middle, { parent: lead })
      yield* helper(lead, middle)
      yield* seed(stuck, { directory: FAR, parent: middle })
      yield* helper(middle, stuck)
      const jobs = yield* Job.Service
      const { open, went, waits } = yield* restarted({ flags: "subagent_join", answers: true })
      yield* waits
      yield* TestClock.adjust("5 seconds")
      expect(yield* went(2)).toEqual([lead, middle])
      expect((yield* jobs.get(middle))?.status).toBe("running")
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(3)).toEqual([stuck, lead, middle])
      yield* until(Effect.map(jobs.get(middle), (job) => job?.status !== "running"))
      expect((yield* jobs.get(middle))?.status).not.toBe("running")
    }),
  )

  it.effect("lets a lead go on when its helper there was in the middle of a script", () =>
    Effect.gen(function* () {
      const lead = second
      yield* seed(lead)
      yield* seed(stuck, { directory: STUCK, parent: lead })
      yield* helper(lead, stuck)
      const runID = "run_family"
      const snapshots = yield* CodeModeSnapshots.Service
      yield* snapshots.write(runID, { fingerprint: "test", runID, sessionID: stuck, state: null }, new Uint8Array())
      const { db } = yield* Database.Service
      const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(
        SessionMessage.Assistant.make({
          id: SessionMessage.ID.create(),
          type: "assistant",
          agent: Agent.ID.make("general"),
          model: Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") }),
          content: [
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "call_script",
              name: "execute",
              state: { status: "running", input: { code: "1" }, metadata: {}, data: { runID } },
              time: { created: DateTime.makeUnsafe(1) },
            }),
          ],
          time: { created: DateTime.makeUnsafe(1) },
        }),
      )
      yield* Bus.reserveSequence(db, stuck, 1)
      yield* db
        .insert(SessionMessageTable)
        .values({ id: SessionMessage.ID.make(id), session_id: stuck, type, seq: 1, time_created: 1, data })
        .run()
        .pipe(Effect.orDie)
      const { open, went, waits } = yield* restarted()
      yield* waits
      yield* TestClock.adjust("5 seconds")
      expect(yield* went(1)).toEqual([lead])
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(2)).toEqual([stuck, lead])
    }),
  )

  it.effect("keeps a script and the agent it waits for together, so that the agent isn't taken for an orphan", () =>
    Effect.gen(function* () {
      const [script, beside] = [second, third]
      yield* seed(script)
      yield* seed(stuck, {
        directory: STUCK,
        parent: script,
        metadata: {
          [CodeModeAgents.METADATA_KEY]: { childID: stuck, kind: "agent", runID: "run_family", structured: false },
        },
      })
      yield* command(stuck)
      yield* seed(beside)
      const store = yield* SessionStore.Service
      const { open, went, waits } = yield* restarted()
      yield* waits
      yield* TestClock.adjust("1 minute")
      expect(yield* went(1)).toEqual([beside])
      const marker = CodeModeAgents.sessionMarker(stuck, (yield* store.get(stuck))?.metadata)
      expect(marker?.closed).toBeUndefined()
      yield* Deferred.succeed(open, undefined)
      expect(yield* went(2)).toEqual([script, beside])
    }),
  )
})
