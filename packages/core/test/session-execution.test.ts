import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect, test } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { CodeModeSnapshotFile } from "@opencode/core/codemode/snapshot-file"
import { CodeModeSnapshots } from "@opencode/core/codemode/snapshots"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionDoorbell } from "@opencode/core/session/doorbell"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Shell } from "@opencode/core/shell"
import { ShellRunaway } from "@opencode/core/shell/runaway"
import { ShellRunner } from "@opencode/core/shell/runner"
import { BlobStore } from "@opencode/core/blob-store"
import { Environments } from "@opencode/core/environments"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { Permission } from "@opencode/core/permission"
import { Tool } from "@opencode/core/tool"
import { VideoGeneration } from "@opencode/core/video-generation"
import { VideoID } from "@opencode/schema/generate"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { Agent } from "@opencode/core/agent"
import { ID } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import fs from "fs"
import path from "path"
import { machine } from "./fixture/runner"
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
    ]),
  ),
)

describe("SessionExecution lifecycle", () => {
  test("classifies success and typed failure terminals", () => {
    expect(SessionExecution.terminal(Exit.succeed(undefined))).toEqual({ type: "succeeded" })
    expect(
      SessionExecution.terminal(
        Exit.fail(
          new AIError({
            reason: new AIError.Network({ message: "Disconnected", transport: "http", operation: "request" }),
          }),
        ),
      ),
    ).toEqual({ type: "failed", error: { type: "provider.transport", message: "Disconnected" } })
  })

  test("defaults owner-scope interruption to shutdown and preserves explicit reasons", () => {
    const interrupted = Effect.runSyncExit(Effect.interrupt)
    expect(SessionExecution.terminal(interrupted)).toEqual({ type: "interrupted", reason: "shutdown" })
    expect(SessionExecution.terminal(interrupted, "user")).toEqual({ type: "interrupted", reason: "user" })
  })

  it.effect("resumes a directly driven child after execution teardown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_recover_parent")
      const child = Session.ID.make("ses_recover_child")
      const idle = Session.ID.make("ses_recover_idle")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child, idle], { parent_id: parent })
      yield* seedCutStep(database, child)
      const scope = yield* Scope.fork(yield* Effect.scope)
      const running = yield* Deferred.make<void>()
      const before = yield* buildExecution(scope, () =>
        Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never)),
      )
      yield* Context.get(before, SessionExecution.Service).resume(child).pipe(Effect.forkIn(scope))
      yield* Deferred.await(running)
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[child]).toBe(true)

      const drained: Session.ID[] = []
      const resumed = yield* Deferred.make<void>()
      const after = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)).pipe(Effect.andThen(Deferred.succeed(resumed, undefined))),
      )
      const restart = Context.get(after, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toMatchObject([
        { metadata: { notice: "restart" } },
      ])
      yield* Deferred.await(resumed)
      yield* Context.get(after, SessionExecution.Service).awaitIdle(child)
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([child])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false, [idle]: false })
    }),
  )

  it.effect("leaves a child parked when its parent is gone or its restart budget is exhausted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_child_budget_parent")
      const exhausted = Session.ID.make("ses_child_budget_exhausted")
      const orphan = Session.ID.make("ses_child_budget_orphan")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [exhausted], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 2 })
      yield* seedSessions(database, [orphan], { parent_id: Session.ID.make("ses_deleted"), time_suspended: Date.now() })
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        yield* Scope.fork(yield* Effect.scope),
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        { maxAttempts: 2 },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Effect.forEach([exhausted, orphan], Context.get(context, SessionExecution.Service).awaitIdle)
      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [exhausted]: false, [orphan]: false })
      expect(yield* attempts(database, exhausted)).toBe(0)
    }),
  )

  it.effect("claims at execution start, releases on completion, and preserves through teardown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const interrupted = Session.ID.make("ses_claim_interrupted")
      const completed = Session.ID.make("ses_claim_completed")
      yield* seedSessions(database, [interrupted, completed])

      // Each drain signals once it runs; the claim commits before the drain starts.
      const interruptedRunning = yield* Deferred.make<void>()
      const completedRunning = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID === completed
          ? Deferred.succeed(completedRunning, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Deferred.succeed(interruptedRunning, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const completedActive = execution.isActive(completed)
      expect(yield* completedActive).toBe(false)
      yield* execution.resume(interrupted).pipe(Effect.forkScoped)
      const completing = yield* execution.resume(completed).pipe(Effect.forkIn(scope))
      yield* Deferred.await(interruptedRunning)
      yield* Deferred.await(completedRunning)

      // The write-ahead claim exists WHILE the turns run — no shutdown hook involved.
      expect(yield* claims(database)).toEqual({ [interrupted]: true, [completed]: true })
      expect(yield* completedActive).toBe(true)
      expect(yield* execution.isActive(interrupted)).toBe(true)

      // A drain that finishes on its own releases its claim.
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(completing)
      yield* execution.awaitIdle(completed)
      expect((yield* claims(database))[completed]).toBe(false)
      expect(yield* completedActive).toBe(false)
      expect(yield* execution.isActive(interrupted)).toBe(true)

      // Teardown interruption (graceful twin of an unclean death) preserves the claim
      // for the next server start.
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[interrupted]).toBe(true)
      expect(yield* execution.isActive(interrupted)).toBe(false)
    }),
  )

  it.effect("a user interrupt releases the claim so the turn never resurrects", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_claim_user_cancel")
      yield* seedSessions(database, [sessionID])

      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      expect((yield* claims(database))[sessionID]).toBe(true)

      expect(yield* execution.interrupt(sessionID)).toBeTrue()
      yield* execution.awaitIdle(sessionID)
      expect((yield* claims(database))[sessionID]).toBe(false)
    }),
  )

  it.effect("a drain that stops itself for the user (a declined tool call) releases the claim", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_claim_declined")
      yield* seedSessions(database, [sessionID])

      const drained: Session.ID[] = []
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), (input) =>
        Effect.sync(() => void drained.push(input.sessionID)).pipe(
          Effect.andThen(input.stopReason?.("user") ?? Effect.void),
          Effect.andThen(Effect.interrupt),
        ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.exit)
      yield* execution.awaitIdle(sessionID)
      expect((yield* claims(database))[sessionID]).toBe(false)

      // Nothing is left for the next server start to resume.
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* execution.awaitIdle(sessionID)
      expect(drained).toEqual([sessionID])
    }),
  )

  it.effect("tells the drain once the user stopped it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_interruption_user")
      yield* seedSessions(database, [sessionID])
      const draining = yield* Deferred.make<(() => string | undefined) | undefined>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Deferred.succeed(draining, input.interruption).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      const reason = yield* Deferred.await(draining)
      // Teardown interrupts without a reason, so only a user's stop reads as one.
      expect(reason?.()).toBeUndefined()
      yield* execution.interrupt(sessionID)
      expect(reason?.()).toBe("user")
      yield* execution.awaitIdle(sessionID)
    }),
  )

  it.effect("reports an idle interrupt as a no-op", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_idle_cancel")
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.never)
      const execution = Context.get(context, SessionExecution.Service)

      expect(yield* execution.interrupt(sessionID)).toBeFalse()
      expect(yield* execution.active).not.toContain(sessionID)
      expect(yield* execution.isActive(sessionID)).toBe(false)
    }),
  )

  describe("a turn whose folder's machine can't be reached", () => {
    const pause = (ms: number) => Effect.promise(() => Bun.sleep(ms))
    const waiting = Effect.fnUntraced(function* (sessionID: Session.ID) {
      const database = yield* Database.Service
      yield* seedSessions(database, [sessionID])
      const back = yield* Deferred.make<void>()
      const drained: SessionRunner.Position[] = []
      const build = Effect.fnUntraced(function* (scope: Scope.Closeable) {
        const context = yield* buildExecution(
          scope,
          (input) => Effect.sync(() => void drained.push(input.at!)),
          undefined,
          undefined,
          undefined,
          undefined,
          { back },
        )
        return {
          execution: Context.get(context, SessionExecution.Service),
          continuity: Context.get(context, SessionContinuity.Service),
          restart: Context.get(context, SessionRestart.Service),
        }
      })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const service = yield* build(scope)
      yield* service.execution.wake(sessionID)
      const rests = Effect.map(service.continuity.status, (status) => status.rested.includes(sessionID))
      for (let tries = 0; tries < 1_000 && !(yield* rests); tries++) yield* pause(5)
      expect(yield* rests).toBe(true)
      return { database, back, drained, build, scope, ...service }
    })

    it.effect("waits for it at rest, and goes on once it is back", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_away_woken")
        const { database, back, drained, execution, continuity } = yield* waiting(sessionID)
        expect((yield* claims(database))[sessionID]).toBe(true)
        // A switch isn't held up by it, and what comes back while the service rests starts no turn.
        expect((yield* continuity.pause()).paused).toBe(true)
        yield* Deferred.succeed(back, undefined)
        yield* pause(50)
        expect(drained).toEqual([])
        yield* continuity.resume
        yield* execution.awaitIdle(sessionID)
        expect(drained).toEqual([{ _tag: "Fresh", forced: false }])
        const store = yield* SessionStore.Service
        expect((yield* store.get(sessionID))?.outcome).toBe("completed")
        expect((yield* claims(database))[sessionID]).toBe(false)
      }),
    )

    it.effect("begins in the next process when this one stops meanwhile", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_away_stopped")
        const { database, back, drained, build, scope } = yield* waiting(sessionID)
        yield* Scope.close(scope, Exit.void)
        expect((yield* claims(database))[sessionID]).toBe(true)
        const next = yield* build(yield* Scope.fork(yield* Effect.scope))
        // Where the turn stood, which its runner takes it up from.
        expect((yield* next.continuity.restored(sessionID)).rest).toEqual({ kind: "boundary", force: false })
        const sweep = yield* next.restart.resumeSuspendedSessions.pipe(Effect.forkChild({ startImmediately: true }))
        yield* pause(50)
        expect(drained).toEqual([])
        yield* Deferred.succeed(back, undefined)
        yield* Fiber.join(sweep)
        yield* next.execution.awaitIdle(sessionID)
        expect(drained.length).toBe(1)
      }),
    )

    it.effect("ends when the person stops it", () =>
      Effect.gen(function* () {
        const sessionID = Session.ID.make("ses_away_cancelled")
        const { database, back, drained, execution } = yield* waiting(sessionID)
        expect(yield* execution.interrupt(sessionID)).toBe(true)
        yield* execution.awaitIdle(sessionID)
        yield* Deferred.succeed(back, undefined)
        yield* pause(50)
        expect(drained).toEqual([])
        expect((yield* claims(database))[sessionID]).toBe(false)
      }),
    )
  })

  it.effect("does not resume a user-cancelled background child whose notification was not admitted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_cancelled_background_parent")
      const child = Session.ID.make("ses_cancelled_background_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })

      const running = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const jobs = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        () => Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never)),
        undefined,
        jobs,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "general",
          description: "Cancelled inspection",
        },
        run: execution.resume(child).pipe(Effect.as("unused")),
      })
      yield* jobs.background(child)
      yield* Deferred.await(running)
      expect(yield* execution.interrupt(child)).toBeTrue()
      yield* execution.awaitIdle(child)
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      // Wave 2 reports a user cancel as soon as the busy period settles and acknowledges it.
      const immediate = (yield* SessionInbox.list(database.db, parent)).find((item) => item.type === "synthetic")
      expect(immediate).toMatchObject({
        payload: { text: expect.stringContaining("Subagent cancelled"), metadata: { state: "cancelled" } },
      })
      expect(yield* jobs.pendingBackground).toEqual([])
      yield* Scope.close(scope, Exit.void)

      // Reproduce a crash after the terminal commit but before admission: the child is idle,
      // the admitted notice is gone, and only the durable marker remains.
      if (!immediate) return yield* Effect.die("cancelled report missing")
      yield* database.db
        .delete(SessionInboxTable)
        .where(eq(SessionInboxTable.id, immediate.id))
        .run()
        .pipe(Effect.orDie)
      yield* database.db
        .insert(JobTable)
        .values({
          notification_id: immediate.id,
          id: child,
          session_id: parent,
          child_session_id: child,
          kind: "subagent",
          title: "Cancelled inspection",
          status: "cancelled",
          recovery: {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: child,
            agent: "general",
            description: "Cancelled inspection",
          },
        })
        .run()
        .pipe(Effect.orDie)

      const restartedScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(restartedScope, Exit.void))
      const restartedJobs = yield* Job.make.pipe(Scope.provide(restartedScope))
      const drained: Session.ID[] = []
      const restarted = yield* buildExecution(
        restartedScope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restartedJobs,
      )
      yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(restarted, SessionExecution.Service).awaitIdle(parent)
      // The recovered report rang the doorbell while the parent was suspended; continuing its
      // interrupted turn keeps that doorbell, so a follow-up drain takes it.
      expect(drained).toEqual([parent, parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { text: expect.stringContaining("Subagent cancelled"), metadata: { state: "cancelled" } } },
      ])
      expect(yield* restartedJobs.pendingBackground).toEqual([])
    }),
  )

  it.effect("settles a subagent a declined permission interrupted instead of treating it as a shutdown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_declined_child_parent")
      const child = Session.ID.make("ses_declined_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })

      const started = yield* Deferred.make<void>()
      const declined = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const jobs = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        (input) =>
          // SessionStep records the stop a decline causes before it interrupts the step.
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(declined)),
            Effect.andThen(input.stopReason?.("user") ?? Effect.void),
            Effect.andThen(Effect.interrupt),
          ),
        undefined,
        jobs,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "general",
          description: "Declined inspection",
        },
        run: execution.resume(child).pipe(Effect.as("unused")),
      })
      yield* Deferred.await(started)
      yield* jobs.background(child)
      expect((yield* claims(database))[child]).toBe(true)

      yield* Deferred.succeed(declined, undefined)
      yield* execution.awaitIdle(child)
      yield* jobs.wait({ id: child })

      // The parent must still learn the child stopped, and no durable row may stay running.
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { text: expect.stringContaining("Subagent cancelled"), metadata: { state: "cancelled" } } },
      ])
      expect(yield* jobs.pendingBackground).toEqual([])
      expect((yield* claims(database))[child]).toBe(false)
    }),
  )

  it.effect("honors a job cancellation persisted before its child could release the claim", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_cancel_parent")
      const child = Session.ID.make("ses_cancel_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 1 })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          childSessionID: child,
          parentSessionID: parent,
          agent: "general",
          description: "Inspect",
        },
        background: true,
        run: Effect.never,
      })
      yield* jobs.cancel(child)
      const scope = yield* Scope.fork(yield* Effect.scope)
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(parent)
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { metadata: { state: "cancelled" } } },
      ])
      expect((yield* claims(database))[child]).toBe(false)
      expect(yield* attempts(database, child)).toBe(0)
    }),
  )

  it.effect("starts every claimed execution without waiting for earlier drains to finish", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionIDs = Array.from({ length: 5 }, (_, index) => Session.ID.make(`ses_resume_concurrent_${index}`))
      yield* seedSessions(database, sessionIDs, { time_suspended: Date.now() })

      const fourStarted = yield* Deferred.make<void>()
      const started: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          started.push(sessionID)
          if (started.length === 4) Deferred.doneUnsafe(fourStarted, Effect.void)
        }).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions.pipe(Effect.forkIn(scope))
      yield* Deferred.await(fourStarted)

      expect([...(yield* execution.active)].toSorted()).toEqual(sessionIDs.toSorted())
    }),
  )

  it.effect("resumes each claimed Session at most once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const first = Session.ID.make("ses_resume_first")
      const second = Session.ID.make("ses_resume_second")
      yield* seedSessions(database, [first, second], { time_suspended: Date.now() })
      yield* Effect.forEach([first, second], (sessionID) => seedCutStep(database, sessionID), { discard: true })

      const drained: string[] = []
      const bothDraining = yield* Deferred.make<void>()
      const continued: SessionEvent.Synthetic[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          drained.push(sessionID)
          if (drained.length === 2) Deferred.doneUnsafe(bothDraining, Effect.void)
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

      // The sweep forks resumed drains, so completion is observed through the executions.
      yield* restart.resumeSuspendedSessions
      yield* Deferred.await(bothDraining)
      yield* Effect.forEach([first, second], execution.awaitIdle, { discard: true })
      expect(drained.toSorted()).toEqual([first, second])
      expect(continued.map((event) => event.data).toSorted((a, b) => a.sessionID.localeCompare(b.sessionID))).toEqual(
        [first, second].map((sessionID) => ({
          sessionID,
          text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
          description: "Continuing after restart",
          metadata: { notice: "restart" },
          // Marked when published, so the model gets it inside `<system-reminder>` (spec checkpoint).
          reminder: true,
        })),
      )
      // Drains completed naturally, so claims are released and counters reset.
      expect(yield* claims(database)).toEqual({ [first]: false, [second]: false })
      expect(yield* attempts(database, first)).toBe(0)

      yield* restart.resumeSuspendedSessions
      expect(drained.length).toBe(2)
      expect(continued.length).toBe(2)
      yield* Scope.close(scope, Exit.void)
    }),
  )

  // openforge (task apmvv0k2x7qw): a step cut before it wrote anything the model sees goes again as it was sent, so its
  // provider reads that request's cache whole; the note would only change its end.
  it.effect("adds the restart note only when the model sees something of the step the restart cut", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const chats = {
        // Thinking is replayed only once the model moved on to output.
        thinking: { messages: [prompt(), ranStep(), cutStep([thought()])], note: false },
        // Cut before its first token, or between two steps.
        unstarted: { messages: [prompt(), ranStep()], note: false },
        // Its call was still streaming: a call that never ran is dropped.
        streaming: { messages: [prompt(), cutStep([thought(), streamingCall()])], note: false },
        wrote: { messages: [prompt(), ranStep(), cutStep([thought(), said("Half of the fix")])], note: true },
        stopped: { messages: [prompt(), stoppedStep()], note: true },
        // A second restart before the step went again: the model already has its note.
        noted: { messages: [prompt(), cutStep([said("Half of the fix")]), restartNote()], note: false },
      }
      const sessionIDs = Object.keys(chats).map((name) => Session.ID.make(`ses_note_${name}`))
      yield* seedSessions(database, sessionIDs, { time_suspended: Date.now() })
      yield* Effect.forEach(Object.values(chats), (chat, index) =>
        Effect.forEach(chat.messages, (message) => record(database, sessionIDs[index]!, message), { discard: true }),
      )
      const requests = Effect.forEach(sessionIDs, (sessionID) =>
        store.context(sessionID).pipe(
          Effect.orDie,
          Effect.map((messages) => toLLMMessages(messages, stepModel)),
        ),
      )
      const before = yield* requests

      const drained: Session.ID[] = []
      const allDraining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          drained.push(sessionID)
          if (drained.length === sessionIDs.length) Deferred.doneUnsafe(allDraining, Effect.void)
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(allDraining)
      yield* Effect.forEach(sessionIDs, execution.awaitIdle, { discard: true })

      // Every cut step goes again, with or without the note; `noted` keeps the one it had.
      expect(drained.toSorted()).toEqual(sessionIDs.toSorted())
      const notes = yield* Effect.forEach(sessionIDs, (sessionID) =>
        store.context(sessionID).pipe(
          Effect.orDie,
          Effect.map(
            (messages) =>
              messages.filter((message) => message.type === "synthetic" && message.metadata?.notice === "restart")
                .length,
          ),
        ),
      )
      expect(Object.fromEntries(Object.keys(chats).map((name, index) => [name, notes[index]]))).toEqual({
        thinking: 0,
        unstarted: 0,
        streaming: 0,
        wrote: 1,
        stopped: 1,
        noted: 1,
      })
      // Without the note the model is sent what the cut step was sent.
      const after = yield* requests
      Object.values(chats).forEach((chat, index) => {
        if (!chat.note) expect(after[index]).toEqual(before[index]!)
      })
    }),
  )

  it.effect("keeps a queued prompt parked while restart continues the interrupted turn", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_resume_queued")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now() })
      yield* seedInbox(database, sessionID, ["queue"])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const drained = yield* Deferred.make<void>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })).pipe(
          Effect.andThen(Deferred.succeed(drained, undefined)),
        ),
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(drained)
      yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

      // Entering mid-turn reaches only steers and a queued control, so the queued prompt waits
      // for the turn's idle boundary instead of joining the continuation.
      expect(drains).toEqual([{ at: { _tag: "Continue", step: 1 }, promotable: "input" }])
    }),
  )

  it.effect("terminalizes a turn that exhausts its resume budget instead of crash-looping", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = Session.ID.make("ses_resume_exhausted")
      // A claim from a dead process, already resumed twice without completing.
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })

      const drained: string[] = []
      const failures: SessionEvent.Execution.Failed[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID: id }) => Effect.sync(() => void drained.push(id)), {
        maxAttempts: 2,
      })
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Execution.Failed, (event) => Effect.sync(() => void failures.push(event)))

      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(failures.map((event) => event.data.error.type)).toEqual(["aborted"])
      // The terminal released the claim and reset the counter atomically.
      expect(yield* claims(database)).toEqual({ [sessionID]: false })
      expect(yield* attempts(database, sessionID)).toBe(0)
    }),
  )

  it.effect("a turn that exhausts its resume budget leaves nothing to resume, so the next prompt starts afresh", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const kv = yield* KV.Service
      const sessionID = Session.ID.make("ses_resume_exhausted_rest")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const continuity = Context.get(
        yield* Layer.buildWithScope(
          SessionContinuity.layer().pipe(
            Layer.provide(Layer.succeed(Database.Service, database)),
            Layer.provide(Layer.succeed(Bus.Service, bus)),
            Layer.provide(Layer.succeed(KV.Service, kv)),
          ),
          scope,
        ),
        SessionContinuity.Service,
      )
      // The step the turn kept dying in rested with its tools: a resume would run it again.
      yield* continuity.save(sessionID, {
        kind: "tools",
        step: 3,
        assistantMessageID: SessionMessage.ID.create(),
        finish: { finish: "tool-calls" },
      })
      const restored: Effect.Success<ReturnType<SessionContinuity.Interface["restored"]>>[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID: id }) => continuity.restored(id).pipe(Effect.map((found) => void restored.push(found))),
        { maxAttempts: 2 },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(restored).toEqual([])

      // The next prompt's drain finds no step to resume.
      yield* Context.get(context, SessionExecution.Service).resume(sessionID)
      expect(restored).toEqual([{ tools: new Map() }])
    }),
  )

  it.effect("counts every resume durably and never consumes the claim it recovers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_resume_counted")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now() })

      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      // The drain never terminalizes (mirrors a process that will die mid-turn).
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions.pipe(Effect.forkIn(scope))
      yield* Deferred.await(draining)

      // The attempt is durable before the drain runs, and the claim is held
      // throughout: a crash anywhere in the resume path leaves both intact.
      expect(yield* attempts(database, sessionID)).toBe(1)
      expect((yield* claims(database))[sessionID]).toBe(true)

      // Teardown (a graceful shutdown's interrupt) preserves both, so the next
      // boot counts attempt 2 against the same turn.
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[sessionID]).toBe(true)
      expect(yield* attempts(database, sessionID)).toBe(1)
    }),
  )

  it.effect("the sweep leaves Sessions already draining in this process untouched", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = Session.ID.make("ses_resume_local_active")
      yield* seedSessions(database, [sessionID])

      const draining = yield* Deferred.make<void>()
      const continued: SessionEvent.Synthetic[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

      // A live local turn holds a claim; the sweep must not count, continue, or terminalize it.
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      yield* restart.resumeSuspendedSessions

      expect(continued).toEqual([])
      expect(yield* attempts(database, sessionID)).toBe(0)
      expect((yield* claims(database))[sessionID]).toBe(true)
    }),
  )
})

describe("SessionRestart background recovery", () => {
  it.effect("wakes the top chat of idle shell owners, and delivers a subagent's notice once at its next prompt", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_recovery_parent")
      const child = Session.ID.make("ses_background_recovery_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedBackground(jobs, parent, [
        { id: "sh_background_orphan", shellID: "sh_background_orphan", command: "sleep 60" },
      ])
      yield* seedBackground(jobs, child, [{ id: "call-child-shell", shellID: "sh_child_orphan", command: "sleep 30" }])

      expect(yield* store.listSuspended()).toEqual([])
      expect(yield* jobs.pendingBackground).toHaveLength(2)

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(SessionInbox.promote(database.db, bus, sessionID, "steer")),
            Effect.asVoid,
          ),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })

      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* SessionInbox.list(database.db, child)).toHaveLength(1)
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })
      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, child)).toHaveLength(1)

      yield* seedInbox(database, child, ["steer"])
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      expect(drained).toEqual([parent, child])
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toMatchObject([
        {
          type: "synthetic",
          description: "sleep 60",
          text: expect.stringContaining("server restarted"),
          metadata: {
            source: "shell",
            jobID: "sh_background_orphan",
            shellID: "sh_background_orphan",
            state: "cancelled",
          },
        },
        {
          type: "synthetic",
          description: "1 sleeping subagent lost background work",
          text: expect.stringContaining("sleep 30"),
          metadata: { source: "restart" },
        },
      ])
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toMatchObject([
        {
          type: "synthetic",
          metadata: {
            source: "shell",
            jobID: "call-child-shell",
            shellID: "sh_child_orphan",
            state: "cancelled",
          },
        },
      ])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* SessionInbox.list(database.db, child)).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* restarted.pendingBackground).toEqual([])

      yield* restart.resumeSuspendedSessions
      expect(drained).toHaveLength(2)
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toHaveLength(2)
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toHaveLength(1)
    }),
  )

  // What the service that stopped left in its tool runner: `sleep 60`, once for each command's metadata.
  const leftRunning = (
    host: Effect.Success<typeof machine>,
    ...metadata: ReadonlyArray<Parameters<Shell.Interface["create"]>[0]["metadata"]>
  ) =>
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const started = yield* Effect.forEach(metadata, (metadata) =>
        shell.create({ shell: "/bin/sh", command: "sleep 60", timeout: 0, metadata }),
      )
      const runner = yield* ShellRunner.Service
      yield* runner.detach
      return started
    }).pipe(Effect.scoped, Effect.provide(host.service()))

  // openforge: nothing is released: our tool runner holds no command back (`shell-retention`).
  it.live("stops a dead worker's Code Mode shells", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const host = yield* machine
      const worker = Session.ID.make("ses_dead_worker_shells")
      yield* seedSessions(database, [worker], {
        time_suspended: Date.now(),
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: worker, structured: false, closed: true } },
      })
      const execute = yield* seedToolCall(bus, worker, "call-execute", "execute")
      const left = yield* leftRunning(host, { sessionID: worker, callID: execute.callID }, { sessionID: worker })
      // Only the background job knows the second command: the shell job sweep alone must stop it.
      yield* seedBackground(jobs, worker, [{ id: "call-background", shellID: left[1]!.id, command: "sleep 60" }])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const shells = yield* Layer.buildWithScope(host.service(), scope)
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        undefined,
        shells,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      for (const info of left)
        expect(yield* Context.get(shells, Shell.Service).wait(info.id)).toMatchObject({ signal: "SIGTERM" })
      expect(yield* store.listSuspended()).toEqual([])
      expect((yield* jobs.pendingBackground).map((item) => item.id)).toEqual([])
    }),
  )

  // openforge: upstream's own test takes a dead worker here; ours stops what one left whatever the flag, as nobody waits.
  it.live("keeps Code Mode shells with full_codemode off", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const host = yield* machine
      const sessionID = Session.ID.make("ses_codemode_flag_off")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now() })
      const execute = yield* seedToolCall(bus, sessionID, "call-execute", "execute")
      yield* bus.publish(SessionEvent.Tool.Success, {
        sessionID,
        assistantMessageID: execute.assistantMessageID,
        id: execute.callID,
        content: [{ type: "text", text: "done" }],
        executed: false,
      })
      const [command] = yield* leftRunning(host, { sessionID, callID: execute.callID })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const shells = yield* Layer.buildWithScope(host.service(), scope)
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        undefined,
        shells,
        undefined,
        { flagOverrides: "-full_codemode" },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

      expect(yield* store.listSuspended()).toEqual([])
      expect(yield* Context.get(shells, Shell.Service).get(command!.id)).toMatchObject({ status: "running" })
    }),
  )

  // A dead worker's script is discarded and its running part failed, but no notice is admitted: one would wake the
  // worker for a turn nobody waits on.
  it.live("does not wake a dead worker for its interrupted Code Mode call", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const snapshots = yield* CodeModeSnapshots.Service
      const worker = Session.ID.make("ses_dead_worker_silent")
      yield* seedSessions(database, [worker], {
        time_suspended: Date.now(),
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: worker, structured: false, closed: true } },
      })
      const runID = "cm_dead_worker_silent"
      yield* seedToolCall(bus, worker, "call-execute", "execute", { runID })
      yield* jobs.start({
        id: runID,
        type: "codemode",
        recovery: { kind: "codemode", sessionID: worker, jobID: runID },
        run: Effect.never,
      })
      yield* jobs.background(runID)
      yield* snapshots.write(runID, { fingerprint: "test", runID, sessionID: worker, state: {} }, new Uint8Array())

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)))
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      // The worker stays asleep even though its script was interrupted: no notice sits in its inbox to wake it.
      expect(yield* SessionInbox.list(database.db, worker)).toEqual([])
      yield* Effect.sleep(50)
      expect(drained).toEqual([])
      expect(yield* shellCallState(store, worker)).toMatchObject({
        status: "error",
        error: { type: "aborted", message: "Interrupted by server restart." },
      })
      expect(Option.isNone(yield* snapshots.read(runID))).toBe(true)
      expect(yield* store.listSuspended()).toEqual([])
      expect((yield* jobs.pendingBackground).map((item) => item.id)).toEqual([])
    }),
  )

  it.live("settles a Code Mode shell for a finished script job in a session that is not suspended", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const host = yield* machine
      const sessionID = Session.ID.make("ses_codemode_finished_job")
      yield* seedSessions(database, [sessionID])
      const execute = yield* seedToolCall(bus, sessionID, "call-execute", "execute")
      yield* bus.publish(SessionEvent.Tool.Success, {
        sessionID,
        assistantMessageID: execute.assistantMessageID,
        id: execute.callID,
        content: [{ type: "text", text: "done" }],
        executed: false,
      })
      yield* jobs.start({
        id: "cm_finished",
        type: "codemode",
        recovery: { kind: "codemode", sessionID, jobID: "cm_finished" },
        run: Effect.succeed("done"),
      })
      yield* jobs.background("cm_finished")
      yield* jobs.wait({ id: "cm_finished" })
      const [command] = yield* leftRunning(host, { sessionID, callID: execute.callID })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const shells = yield* Layer.buildWithScope(host.service(), scope)
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        undefined,
        shells,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      // openforge: our tool runner says how the command ended; upstream's shell daemon, whose signals its test reads,
      // isn't taken.
      expect(yield* Context.get(shells, Shell.Service).wait(command!.id)).toMatchObject({ signal: "SIGTERM" })
    }),
  )

  it.effect("preserves locally running background work", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_background_existing_parent")
      yield* seedSessions(database, [parent])
      yield* seedBackground(jobs, parent, [{ id: "call-running-shell", shellID: "sh_running", command: "sleep 60" }])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions

      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toEqual([])
      expect(yield* jobs.get("call-running-shell")).toMatchObject({ status: "running" })
      expect(yield* jobs.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("wakes the owner for a silent shell failure persisted before its completion notification", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_completed_shell")
      yield* seedSessions(database, [sessionID])
      const complete = yield* Deferred.make<string>()
      yield* jobs.start({
        id: "call-completed-shell",
        type: "shell",
        recovery: {
          kind: "shell",
          sessionID,
          shellID: "sh_completed",
          command: "exit 7",
        },
        run: Deferred.await(complete),
      })
      yield* jobs.background("call-completed-shell")
      yield* Deferred.succeed(complete, "Exited with code 7")
      yield* jobs.wait({ id: "call-completed-shell" })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

      expect(drained).toEqual([sessionID])
      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox).toMatchObject([
        {
          type: "synthetic",
          payload: {
            text: '<background-result kind="shell" id="call-completed-shell" state="completed" command="exit 7">\nExited with code 7\n</background-result>',
          },
        },
      ])
      // openforge: without the mark `owed` since v2.6.7: the chat's doorbell says that it is to be woken.
      expect(inbox[0]).toHaveProperty("payload.metadata", {
        source: "shell",
        jobID: "call-completed-shell",
        shellID: "sh_completed",
        state: "completed",
      })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers an image outcome persisted before its notification, and cancels one still running", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_image")
      yield* seedSessions(database, [sessionID])
      const recovery = (path: string) => ({ kind: "image" as const, sessionID, path, model: "test/painter" })
      yield* jobs.start({
        id: "image_done",
        type: "generate_image",
        recovery: recovery("/tmp/done.png"),
        run: Effect.succeed("Image request finished. Saved image: /tmp/done.png (test/painter)."),
      })
      yield* jobs.background("image_done")
      yield* jobs.wait({ id: "image_done" })
      yield* jobs.start({
        id: "image_running",
        type: "generate_image",
        recovery: recovery("/tmp/running.png"),
        run: Effect.never,
      })
      yield* jobs.background("image_running")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox.map((item) => (item.type === "synthetic" ? item.payload.text : undefined)).toSorted()).toEqual([
        '<background-result kind="image" id="image_done" state="completed">\nImage request finished. Saved image: /tmp/done.png (test/painter).\n</background-result>',
        '<background-result kind="image" id="image_running" state="cancelled">\nImage request for /tmp/running.png was cancelled because the server restarted.\n</background-result>',
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.live("waits again for a running video after a restart, then saves it and delivers the notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_video")
      yield* seedSessions(database, [sessionID])
      const videoID = VideoID.create()
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: { kind: "video", sessionID, path: "/tmp/running.mp4", videoID },
        run: Effect.never,
      })
      yield* jobs.background(videoID)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const directory = (yield* tmpdirScoped("opencode-video-restart-")).path
      const storage = yield* Layer.buildWithScope(
        AppNodeBuilder.build(LayerNode.group([BlobStore.node, FSUtil.node]), [
          Global.node.replace(Global.layerWith({ data: directory, config: directory })),
        ]),
        scope,
      )
      const blob = yield* Context.get(storage, BlobStore.Service).write(Stream.make(Uint8Array.of(1, 2, 3)))
      // The video service resumed polling on its own; the tool's recovery only waits on the video ID.
      const waited: VideoID[] = []
      const videos = VideoGeneration.Service.of({
        start: () => Effect.die("a recovered video must not be submitted again"),
        get: () => Effect.die("unused"),
        wait: (id) => Effect.sync(() => waited.push(id)).pipe(Effect.as({ id, status: "completed", blobs: [blob] })),
        cancel: () => Effect.die("unused"),
      })
      const driver = Environment.makeMemoryDriver()
      const files = Environment.makeFiles(driver)
      const location = Layer.mergeAll(
        Layer.succeed(Environment.Service, Environment.make(Environment.localID, driver)),
        Layer.succeed(VideoGeneration.Service, videos),
        Layer.succeedContext(storage),
      )
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted, undefined, location)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      yield* restarted.wait({ id: videoID })
      const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
        Effect.map((inbox) => inbox.map((item) => (item.type === "synthetic" ? item.payload.text : ""))),
        Effect.repeat({ until: (texts) => texts.length === 1, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("10 seconds"),
      )
      expect(texts).toEqual([
        `<background-result kind="video" id="${videoID}" state="completed">\nVideo request finished. Saved video: /tmp/running.mp4.\n</background-result>`,
      ])
      expect(waited).toEqual([videoID])
      expect((yield* files.read("/tmp/running.mp4")).bytes).toEqual(Uint8Array.of(1, 2, 3))
    }),
  )

  it.effect("reports an unexpected recovery error for a running video when its services are unavailable", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_video_unavailable")
      yield* seedSessions(database, [sessionID])
      const videoID = VideoID.create()
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: { kind: "video", sessionID, path: "/tmp/unavailable.mp4", videoID },
        run: Effect.never,
      })
      yield* jobs.background(videoID)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
        Effect.map((inbox) => inbox.flatMap((item) => (item.type === "synthetic" ? [item.payload.text] : []))),
      )
      expect(texts).toEqual([
        `<background-result kind="video" id="${videoID}" state="cancelled">\nVideo request for /tmp/unavailable.mp4 couldn't be saved after the server restarted: an unexpected recovery error.\n</background-result>`,
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.live("recovers remote video jobs onto their recorded target environment with restored cwd and permissions", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const directory = (yield* tmpdirScoped("opencode-video-remote-restart-")).path
      const hostEnvironment = Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true })
      const remoteID = Environment.ID.make("gpu")
      const remoteEnvironment = Environment.make(remoteID, Environment.makeMemoryDriver(), { path: path.posix })
      const environments = Environments.Service.of({
        get: (id) => Effect.succeed(id === remoteID ? remoteEnvironment : hostEnvironment),
        lookup: (id) =>
          id === remoteID ? Effect.succeed(remoteEnvironment) : Effect.fail(new Machines.NotFound({ machine: id })),
        has: (id) => Effect.succeed(id === Environment.localID || id === remoteID),
        availability: () => Effect.succeed({ _tag: "Ready" }),
      })

      // Deny external_directory so /work/out.mp4 and /work/out-1.mp4 only pass when restored cwd (/work on gpu) is provided.
      const sessionID = Session.ID.make("ses_video_remote_ok")
      yield* seedSessions(database, [sessionID], {
        permission: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "deny" },
        ],
      })
      const videoID = VideoID.create()
      const remoteWork = { absolute: AbsolutePath.make("/work"), environment: { id: remoteID } }
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: {
          kind: "video",
          sessionID,
          path: "/work/out.mp4",
          videoID,
          target: {
            base: remoteWork,
            cwd: remoteWork,
            agent: Agent.defaultID,
            messageID: SessionMessage.ID.create(),
            callID: Tool.CallID.make(`call_${videoID}`),
            authorizedExternal: [],
          },
        },
        run: Effect.never,
      })
      yield* jobs.background(videoID)

      const scope = yield* Scope.fork(yield* Effect.scope)
      const services = yield* Layer.buildWithScope(
        AppNodeBuilder.build(
          LayerNode.group([BlobStore.node, Environment.node, Environments.node, FileAccess.node, Permission.node]),
          [
            Global.node.replace(Global.layerWith({ data: directory, config: directory })),
            Database.node.replace(Layer.succeed(Database.Service, database)),
            Bus.node.replace(Layer.succeed(Bus.Service, bus)),
            SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
            Environment.node.replace(Layer.succeed(Environment.Service, hostEnvironment)),
            Environments.node.replace(Layer.succeed(Environments.Service, environments)),
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
              ),
            ),
            Flag.node.replace(Flag.testLayer([], { overrides: "machines" })),
          ],
        ),
        scope,
      )
      const blobs = Context.get(services, BlobStore.Service)
      const [b0, b1] = yield* Effect.all([0, 1].map((n) => blobs.write(Stream.make(Uint8Array.of(1, n)))))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const videos = VideoGeneration.Service.of({
        start: () => Effect.die("a recovered video must not be submitted again"),
        get: () => Effect.die("unused"),
        wait: (id) => Effect.succeed({ id, status: "completed" as const, blobs: [b0, b1] }),
        cancel: () => Effect.die("unused"),
      })
      const context = yield* buildExecution(
        scope,
        () => Effect.void,
        undefined,
        restarted,
        undefined,
        Layer.mergeAll(Layer.succeedContext(services), Layer.succeed(VideoGeneration.Service, videos)),
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* restarted.wait({ id: videoID })

      const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
        Effect.map((inbox) => inbox.flatMap((item) => (item.type === "synthetic" ? [item.payload.text] : []))),
        Effect.repeat({ until: (texts) => texts.length === 1, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("10 seconds"),
      )
      expect(texts).toEqual([
        `<background-result kind="video" id="${videoID}" state="completed">\nVideo request finished. Saved 2 videos: /work/out.mp4, /work/out-1.mp4.\n</background-result>`,
      ])
      expect((yield* remoteEnvironment.files.read("/work/out.mp4")).bytes).toEqual(Uint8Array.of(1, 0))
      expect((yield* remoteEnvironment.files.read("/work/out-1.mp4")).bytes).toEqual(Uint8Array.of(1, 1))
      expect(yield* Environment.exists(hostEnvironment.files, "/work/out.mp4")).toBe(false)
    }),
  )

  for (const delivered of [false, true]) {
    it.effect(`does not duplicate a shell notification already ${delivered ? "delivered" : "admitted"}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const sessions = yield* Session.Service
        const inbox = yield* SessionInbox.Service
        const sessionID = Session.ID.make("ses_shell_notification_retry")
        yield* seedSessions(database, [sessionID])
        yield* seedBackground(jobs, sessionID, [
          { id: "call-shell-notified", shellID: "sh_notified", command: "echo done" },
        ])
        const background = (yield* jobs.pendingBackground)[0]
        if (!background) return yield* Effect.die("background record missing")
        // The notice was admitted and rang the doorbell, but the server stopped before its poke ran.
        yield* inbox.admit({
          id: background.notificationID,
          sessionID,
          item: {
            type: "synthetic",
            delivery: "steer",
            payload: SessionInbox.SyntheticPayload.make({
              text: "Command already completed",
              metadata: { source: "shell", shellID: "sh_notified", state: "completed" },
            }),
          },
          wake: true,
        })
        if (delivered) {
          // A real drain took the doorbell when it started and then promoted the notice.
          yield* SessionDoorbell.take(database.db, sessionID)
          yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
        }

        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
        const drained: Session.ID[] = []
        const context = yield* buildExecution(
          scope,
          ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
          undefined,
          restarted,
        )
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
        yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

        // The next boot replays the lost wake for an undelivered notice.
        expect(drained).toEqual(delivered ? [] : [sessionID])
        expect(yield* restarted.pendingBackground).toEqual([])
        expect(yield* SessionInbox.list(database.db, sessionID)).toHaveLength(delivered ? 0 : 1)
        yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
        const messages = (yield* sessions.messages({ sessionID })).filter((message) => message.type !== "idle")
        expect(messages).toMatchObject([
          {
            id: background.notificationID,
            type: "synthetic",
            text: "Command already completed",
            metadata: { state: "completed" },
          },
        ])
      }),
    )
  }

  it.effect("acknowledges recovery markers when their owning session is deleted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_deleted")
      yield* seedSessions(database, [sessionID])
      yield* seedBackground(jobs, sessionID, [{ id: "call-deleted-shell", shellID: "sh_deleted", command: "sleep 60" }])
      yield* database.db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers cancellation at the resumed parent's next step", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_claimed_parent")
      yield* seedSessions(database, [parent], { time_suspended: Date.now() })
      yield* seedCutStep(database, parent)
      yield* seedBackground(jobs, parent, [{ id: "call-claimed-shell", shellID: "sh_claimed", command: "sleep 60" }])

      const observed = yield* Deferred.make<string[]>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(
            Effect.andThen(store.context(sessionID)),
            Effect.orDie,
            Effect.flatMap((messages) =>
              Deferred.succeed(
                observed,
                messages.filter((message) => message.type === "synthetic").map((message) => message.text),
              ),
            ),
            Effect.asVoid,
          ),
        undefined,
        restarted,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Deferred.await(observed)).toEqual([
        "The server restarted while you were working. Continue from where you left off without repeating completed work.",
        expect.stringContaining("Command cancelled because the server restarted"),
      ])
      yield* execution.awaitIdle(parent)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect((yield* claims(database))[parent]).toBe(false)
    }),
  )

  it.live(
    "picks up background shells the tool runner kept or finished across the restart, and delivers their results",
    () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const jobs = yield* Job.Service
        const store = yield* SessionStore.Service
        const bus = yield* Bus.Service
        const host = yield* machine
        const release = path.join(host.tmp, "release")
        const sessionID = Session.ID.make("ses_background_runner_shells")
        yield* seedSessions(database, [sessionID])
        // The server that started them stopped and left them in its tool runner: one still runs, one finishes before
        // the next server starts.
        const [running, finished, timed] = yield* Effect.gen(function* () {
          const shell = yield* Shell.Service
          const running = yield* shell.create({
            shell: "/bin/sh",
            command: `printf %s before; while [ ! -e ${release} ]; do sleep 0.02; done; printf %s after`,
            timeout: 0,
          })
          const finished = yield* shell.create({ shell: "/bin/sh", command: "printf done; exit 3", timeout: 0 })
          const timed = yield* shell.create({ shell: "/bin/sh", command: "printf slow; sleep 30", timeout: 200 })
          yield* shell.wait(finished.id)
          yield* shell.wait(timed.id)
          const runner = yield* ShellRunner.Service
          yield* runner.detach
          return [running, finished, timed]
        }).pipe(Effect.scoped, Effect.provide(host.service()))
        yield* seedBackground(jobs, sessionID, [
          { id: "call-runner-running", shellID: running.id, command: running.command },
          { id: "call-runner-finished", shellID: finished.id, command: finished.command },
          { id: "call-runner-timed", shellID: timed.id, command: timed.command },
        ])

        const observed = yield* Deferred.make<string[]>()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Scope.provide(scope))
        const shells = yield* Layer.buildWithScope(host.service(), scope)
        const context = yield* buildExecution(
          scope,
          ({ sessionID }) =>
            SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(
              Effect.andThen(store.context(sessionID)),
              Effect.orDie,
              Effect.map((messages) => messages.filter((message) => message.type === "synthetic")),
              Effect.flatMap((notices) =>
                notices.length === 3
                  ? Deferred.succeed(
                      observed,
                      notices.map((notice) => notice.text),
                    )
                  : Effect.void,
              ),
              Effect.asVoid,
            ),
          undefined,
          restarted,
          shells,
        )
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
        expect((yield* restarted.pendingBackground).map((job) => job.id)).toEqual(["call-runner-running"])
        // Upstream's shell jobs are keyed by their shell, so the reattached job is the shell's.
        expect(yield* restarted.get(running.id)).toMatchObject({ status: "running" })

        fs.writeFileSync(release, "")
        expect(yield* Deferred.await(observed)).toEqual([
          // As upstream's shell tool reports them, each named by its shell; the timeout the call gave is not kept with
          // its job.
          `<background-result kind="shell" id="${finished.id}" state="completed" command="printf done; exit 3">\ndone\n\nExit code: 3\n</background-result>`,
          `<background-result kind="shell" id="${timed.id}" state="completed" command="${timed.command}">\nslow\n\nCommand timed out. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: 143 (SIGTERM)\n</background-result>`,
          `<background-result kind="shell" id="${running.id}" state="completed" command="${running.command}">\nbeforeafter\n</background-result>`,
        ])
        yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)
        expect(yield* restarted.pendingBackground).toEqual([])
      }),
  )

  it.live("watches a command again after a restart only if its time limit had moved it to the background", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const host = yield* machine
      const sessionID = Session.ID.make("ses_background_overran")
      yield* seedSessions(database, [sessionID])
      const [overran, asked] = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const command = { shell: "/bin/sh", command: "sleep 30", timeout: 0 }
        const started = [yield* shell.create(command), yield* shell.create(command)] as const
        const runner = yield* ShellRunner.Service
        yield* runner.detach
        return started
      }).pipe(Effect.scoped, Effect.provide(host.service()))
      yield* seedBackground(jobs, sessionID, [
        { id: "call-overran", shellID: overran.id, command: overran.command, overran: true },
        { id: "call-asked", shellID: asked.id, command: asked.command },
      ])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const shells = yield* Layer.buildWithScope(host.service(), scope)
      const looked: number[] = []
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted, shells)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provideService(ShellRunaway.Usage, async (pid) => void looked.push(pid)),
      )
      expect(yield* restarted.get(asked.id)).toMatchObject({ status: "running" })
      yield* Effect.promise(() => Bun.sleep(100))
      expect(looked).toEqual([overran.pid!])
      yield* Effect.forEach([overran, asked], (info) => Context.get(shells, Shell.Service).stop(info.id))
    }),
  )

  it.effect("does not bypass a claimed owner's restart budget for a shell notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_shell_recovery_exhausted")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })
      yield* seedBackground(jobs, sessionID, [
        { id: "call-exhausted-shell", shellID: "sh_exhausted", command: "sleep 60" },
      ])

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        { maxAttempts: 2 },
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* execution.awaitIdle(sessionID)

      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [sessionID]: false })
      expect(yield* attempts(database, sessionID)).toBe(0)
      expect(yield* SessionInbox.list(database.db, sessionID)).toMatchObject([
        { payload: { metadata: { source: "shell", state: "cancelled" } } },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
    }),
  )

  for (const shellFirst of [false, true]) {
    for (const resumeAttempts of [1, 2]) {
      it.effect(
        `recovers a child's shell ${shellFirst ? "before" : "after"} its job record without bypassing attempt ${resumeAttempts + 1}`,
        () =>
          Effect.gen(function* () {
            const database = yield* Database.Service
            const jobs = yield* Job.Service
            const bus = yield* Bus.Service
            const store = yield* SessionStore.Service
            const parent = Session.ID.make("ses_shell_child_parent")
            const child = Session.ID.make("ses_shell_child")
            yield* seedSessions(database, [parent])
            yield* seedSessions(database, [child], {
              parent_id: parent,
              time_suspended: Date.now(),
              resume_attempts: resumeAttempts,
            })
            yield* seedCutStep(database, child)
            const shell = seedBackground(jobs, child, [
              { id: "call-child-shell", shellID: "sh_child", command: "sleep 60" },
            ])
            if (shellFirst) yield* shell
            yield* jobs.start({
              id: child,
              type: "subagent",
              recovery: {
                kind: "subagent",
                parentSessionID: parent,
                childSessionID: child,
                agent: "explore",
                description: "Inspect recovery",
              },
              run: Effect.never,
            })
            yield* jobs.background(child)
            if (!shellFirst) yield* shell
            expect((yield* jobs.pendingBackground).map((job) => job.recovery.kind)).toEqual(
              shellFirst ? ["shell", "subagent"] : ["subagent", "shell"],
            )

            const observed = yield* Deferred.make<{ attempts: number | undefined; notices: string[] }>()
            const release = yield* Deferred.make<void>()
            const parentWoken = yield* Deferred.make<void>()
            const drained: Session.ID[] = []
            const scope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
            const restarted = yield* Job.make.pipe(Scope.provide(scope))
            const context = yield* buildExecution(
              scope,
              ({ sessionID }) =>
                Effect.gen(function* () {
                  drained.push(sessionID)
                  yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
                  if (sessionID === parent) {
                    yield* Deferred.succeed(parentWoken, undefined)
                    return
                  }
                  yield* Deferred.succeed(observed, {
                    attempts: yield* attempts(database, sessionID),
                    notices: (yield* store.context(sessionID))
                      .filter((message) => message.type === "synthetic")
                      .map((message) => message.text),
                  })
                  yield* Deferred.await(release)
                  // Its reply is for its parent (workspace spec `docs/specs/replies-to-parent.md`).
                  yield* record(database, sessionID, step([said("[parent: done] Inspected.")], { finish: "stop" }))
                }),
              { maxAttempts: 2 },
              restarted,
            )
            const restart = Context.get(context, SessionRestart.Service)
            const execution = Context.get(context, SessionExecution.Service)
            yield* restart.resumeSuspendedSessions

            if (resumeAttempts < 2) {
              expect(yield* Deferred.await(observed)).toEqual({
                attempts: 2,
                notices: [
                  expect.stringContaining("The server restarted while you were working"),
                  expect.stringContaining("Command cancelled because the server restarted"),
                ],
              })
              expect(drained).toEqual([child])
              expect(yield* execution.active).not.toContain(parent)
              expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
            }
            yield* Deferred.succeed(release, undefined)
            yield* Deferred.await(parentWoken)
            yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })
            expect(drained).toEqual(resumeAttempts < 2 ? [child, parent] : [parent])
            expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toMatchObject([
              { metadata: { source: "subagent", childID: child, state: resumeAttempts < 2 ? "completed" : "error" } },
              // A child that doesn't go on hears of its shell only when somebody resumes it: its parent is told.
              ...(resumeAttempts < 2
                ? []
                : [{ text: expect.stringContaining("sleep 60"), metadata: { source: "restart" } }]),
            ])
            expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
            expect(yield* attempts(database, child)).toBe(0)
            expect(yield* restarted.pendingBackground).toEqual([])

            yield* restart.resumeSuspendedSessions
            expect(drained).toHaveLength(resumeAttempts < 2 ? 2 : 1)
          }),
      )
    }
  }

  it.effect("resumes a background subagent and notifies its parent exactly once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_recovery_parent")
      const child = Session.ID.make("ses_subagent_recovery_child")
      const unrelated = Session.ID.make("ses_subagent_unrelated_child")
      yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [unrelated], { parent_id: parent })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect recovery",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)

      const resumed = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const parentResumed = yield* Deferred.make<void>()
      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            drained.push(sessionID)
            if (sessionID === child) {
              yield* Deferred.succeed(resumed, undefined)
              yield* Deferred.await(release)
              // Its reply is for its parent (workspace spec `docs/specs/replies-to-parent.md`).
              yield* record(database, sessionID, step([said("[parent: done] Inspected.")], { finish: "stop" }))
              return
            }
            yield* Deferred.succeed(
              drained.filter((id) => id === parent).length === 1 ? parentResumed : parentWoken,
              undefined,
            )
          }),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* Deferred.await(resumed)
      yield* Deferred.await(parentResumed)
      yield* execution.awaitIdle(parent)

      yield* restart.resumeSuspendedSessions
      expect(drained.toSorted()).toEqual([child, parent].toSorted())
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: true, [unrelated]: false })
      expect(yield* attempts(database, child)).toBe(1)
      expect(yield* restarted.get(child)).toMatchObject({ status: "running" })

      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(parentWoken)
      expect(drained.filter((id) => id === child)).toHaveLength(1)
      expect(drained.filter((id) => id === parent)).toHaveLength(2)
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            description: "Inspect recovery · done",
            metadata: { source: "subagent", childID: child, agent: "explore", state: "completed", reply: "done" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
    }),
  )

  // openforge (task gnw179y7pvnd): a job's row that nobody took over at one start ran an idle subagent at the next.
  const leftover = Effect.fnUntraced(function* (name: string, values: Parameters<typeof seedSessions>[2] = {}) {
    const database = yield* Database.Service
    const parent = Session.ID.make(`ses_leftover_${name}_parent`)
    const child = Session.ID.make(`ses_leftover_${name}_child`)
    yield* seedSessions(database, [parent])
    yield* seedSessions(database, [child], { parent_id: parent, ...values })
    const row = Effect.fnUntraced(function* (description: string) {
      const scope = yield* Scope.make()
      const jobs = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: { kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "explore", description },
        run: Effect.never,
      })
      yield* jobs.background(child)
      yield* Scope.close(scope, Exit.void)
    })
    const drained: Session.ID[] = []
    const start = Effect.fnUntraced(function* (
      turn: Effect.Effect<void, never, SessionInbox.Service> = Effect.void,
      flagOverrides = "-subagent_join",
    ) {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const jobs = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.suspend(() => {
            drained.push(sessionID)
            return sessionID === child ? turn : Effect.void
          }),
        undefined,
        jobs,
        undefined,
        undefined,
        { flagOverrides },
      )
      return {
        jobs,
        scope,
        restart: Context.get(context, SessionRestart.Service),
        execution: Context.get(context, SessionExecution.Service),
      }
    })
    return { database, parent, child, row, drained, start }
  })

  it.effect("a subagent at work before the sweep keeps its job, whose row goes with that turn", () =>
    Effect.gen(function* () {
      const h = yield* leftover("working", { doorbell: true })
      yield* seedInbox(h.database, h.child, ["steer"])
      yield* h.row("The order")
      const working = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const first = yield* h.start(
        Deferred.succeed(working, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(record(h.database, h.child, step([said("[parent: done] Inspected.")], { finish: "stop" }))),
        ),
      )
      yield* first.execution.wake(h.child)
      yield* Deferred.await(working)
      yield* first.restart.resumeSuspendedSessions
      expect(yield* first.jobs.get(h.child)).toMatchObject({ status: "running" })
      yield* Deferred.succeed(release, undefined)
      yield* first.execution.awaitIdle(h.child)
      yield* first.execution.awaitIdle(h.parent)
      expect(yield* SessionInbox.list(h.database.db, h.parent)).toMatchObject([
        { payload: { description: "The order · done" } },
      ])
      expect(yield* first.jobs.pendingBackground).toEqual([])

      // The next start finds nothing to continue.
      h.drained.length = 0
      yield* Scope.close(first.scope, Exit.void)
      const second = yield* h.start()
      yield* second.restart.resumeSuspendedSessions
      expect(h.drained).toEqual([])
      expect(yield* SessionInbox.list(h.database.db, h.parent)).toHaveLength(1)
    }),
  )

  it.effect("an idle subagent whose job's row was left over isn't run for it, and the row goes", () =>
    Effect.gen(function* () {
      const h = yield* leftover("idle")
      yield* h.row("An earlier order")
      const app = yield* h.start()
      yield* app.restart.resumeSuspendedSessions
      yield* app.execution.awaitIdle(h.child)
      expect(h.drained).toEqual([])
      expect(yield* app.jobs.pendingBackground).toEqual([])
      expect(yield* SessionInbox.list(h.database.db, h.parent)).toEqual([])
    }),
  )

  it.effect("an idle subagent with a message that waits is woken for it, and its job goes on", () =>
    Effect.gen(function* () {
      const h = yield* leftover("message", { doorbell: true })
      yield* seedInbox(h.database, h.child, ["steer"])
      yield* h.row("The order")
      const reached = yield* Deferred.make<void>()
      const app = yield* h.start(Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)))
      yield* app.restart.resumeSuspendedSessions
      yield* Deferred.await(reached)
      expect(h.drained).toEqual([h.child])
      expect(yield* app.jobs.get(h.child)).toMatchObject({ status: "running" })
      expect(yield* app.jobs.pendingBackground).toHaveLength(1)
    }),
  )

  // The order to an idle subagent is saved without ringing its doorbell: the job's resume claims the chat a moment later.
  for (const [flag, overrides] of [
    ["off", "-subagent_join"],
    ["on", "subagent_join"],
  ] as const)
    it.effect(`an order saved for an idle subagent that hadn't begun runs once, and is answered (join ${flag})`, () =>
      Effect.gen(function* () {
        const h = yield* leftover(`order_${flag}`)
        yield* seedInbox(h.database, h.child, ["steer"])
        yield* h.row("The order")
        const app = yield* h.start(
          SessionInbox.Service.use((inbox) => inbox.promote(h.child, "input")).pipe(
            Effect.andThen(record(h.database, h.child, step([said("[parent: done] Inspected.")], { finish: "stop" }))),
            Effect.orDie,
          ),
          overrides,
        )
        yield* app.restart.resumeSuspendedSessions
        yield* app.execution.awaitIdle(h.child)
        yield* app.execution.awaitIdle(h.parent)
        expect(h.drained.filter((id) => id === h.child)).toHaveLength(1)
        const told = yield* SessionInbox.list(h.database.db, h.parent)
        expect(told).toMatchObject([{ payload: { description: "The order · done" } }])
        expect(JSON.stringify(told)).toContain("Inspected.")
        expect(yield* app.jobs.pendingBackground).toEqual([])
      }),
    )

  it.effect("a silent note that waits in an idle subagent doesn't run it for a left-over row", () =>
    Effect.gen(function* () {
      const h = yield* leftover("note")
      yield* SessionInbox.Service.use((inbox) =>
        inbox.admit({
          id: SessionMessage.ID.create(),
          sessionID: h.child,
          item: {
            type: "synthetic",
            delivery: "steer",
            payload: SessionInbox.SyntheticPayload.make({ text: "its helper is idle", metadata: { silent: true } }),
          },
          wake: false,
        }),
      )
      yield* h.row("An earlier order")
      const app = yield* h.start()
      yield* app.restart.resumeSuspendedSessions
      yield* app.execution.awaitIdle(h.child)
      expect(h.drained).toEqual([])
      expect(yield* app.jobs.pendingBackground).toEqual([])
      expect(yield* SessionInbox.list(h.database.db, h.child)).toHaveLength(1)
    }),
  )

  it.effect(
    "a subagent at work before the sweep that ends with a command of its own running stays held (join on)",
    () =>
      Effect.gen(function* () {
        const h = yield* leftover("held", { doorbell: true })
        yield* seedInbox(h.database, h.child, ["steer"])
        yield* h.row("The order")
        const working = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const turn = SessionInbox.Service.use((inbox) => inbox.promote(h.child, "input")).pipe(
          Effect.andThen(Deferred.succeed(working, undefined)),
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(record(h.database, h.child, step([said("[parent: done] Inspected.")], { finish: "stop" }))),
          Effect.orDie,
        )
        const first = yield* h.start(turn, "subagent_join")
        yield* first.execution.wake(h.child)
        yield* Deferred.await(working)
        yield* first.restart.resumeSuspendedSessions
        yield* seedBackground(first.jobs, h.child, [{ id: "job_leftover_own", shellID: "sh_own", command: "sleep 60" }])
        yield* Deferred.succeed(release, undefined)
        yield* first.execution.awaitIdle(h.child)
        yield* Effect.sleep("20 millis").pipe(TestClock.withLive)
        const rows = Effect.map(first.jobs.pendingBackground, (all) =>
          all.flatMap((row) => (row.recovery.kind === "subagent" ? [`${row.recovery.description} ${row.status}`] : [])),
        )
        expect(yield* rows).toEqual(["The order running"])
        expect(yield* first.jobs.get(h.child)).toMatchObject({ status: "running" })
        expect(yield* SessionInbox.list(h.database.db, h.parent)).toEqual([])

        // The next start, that command over: the answer it held back reaches its lead, once, without another turn.
        yield* Scope.close(first.scope, Exit.void)
        yield* h.database.db.delete(JobTable).where(eq(JobTable.id, "job_leftover_own")).run().pipe(Effect.orDie)
        h.drained.length = 0
        const second = yield* h.start(Effect.void, "subagent_join")
        yield* second.restart.resumeSuspendedSessions
        yield* second.execution.awaitIdle(h.parent)
        expect(h.drained).not.toContain(h.child)
        const told = yield* SessionInbox.list(h.database.db, h.parent)
        expect(told).toHaveLength(1)
        expect(JSON.stringify(told)).toContain("Inspected.")
        expect(yield* second.jobs.pendingBackground).toEqual([])
      }),
  )

  it.effect("of two running rows of one subagent the newest goes on alone", () =>
    Effect.gen(function* () {
      const h = yield* leftover("two", { time_suspended: Date.now() })
      yield* h.row("An earlier order")
      yield* Effect.sleep("5 millis").pipe(TestClock.withLive)
      yield* h.row("The order")
      const reached = yield* Deferred.make<void>()
      const app = yield* h.start(Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)))
      yield* app.restart.resumeSuspendedSessions
      yield* Deferred.await(reached)
      expect(yield* app.jobs.pendingBackground).toMatchObject([{ recovery: { description: "The order" } }])
    }),
  )

  it.effect("delivers a subagent result persisted before restart without rerunning the child", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_completed_parent")
      const child = Session.ID.make("ses_subagent_completed_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const complete = yield* Deferred.make<string>()
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Completed inspection",
        },
        run: Deferred.await(complete),
      })
      yield* jobs.background(child)
      const output = "Example from the docs:\n\nBackground work still running:\n- shell (sh_1): bun test"
      yield* Deferred.succeed(complete, output)
      yield* jobs.wait({ id: child })

      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(parentWoken)

      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            text: `<background-result kind="subagent" sessionID="${child}" state="completed" description="Completed inspection">\n${output}\n</background-result>`,
            metadata: { state: "completed" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers a completed outbox row at boot without touching the child", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_outbox_parent")
      const child = Session.ID.make("ses_outbox_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* jobs.recordSubagentReport({
        notificationID: SessionMessage.ID.create(),
        status: "completed",
        output: "Started tests",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Outbox inspection",
          outstanding: [{ kind: "shell", sessionID: child, shellID: "sh_1", command: "bun test" }],
        },
      })

      const drained: Session.ID[] = []
      const parentWoken = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(parentWoken)

      // Replay uses the snapshot even though the shell is no longer running.
      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          type: "synthetic",
          payload: {
            text: `<background-result kind="subagent" sessionID="${child}" state="running" description="Outbox inspection">\nStarted tests\n\nBackground work still running:\n- shell (sh_1): bun test\n</background-result>`,
            metadata: { source: "subagent", childID: child, agent: "explore", state: "completed" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("a user stop retires a report wake received during the parent execution", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_stop_report_parent")
      const child = Session.ID.make("ses_stop_report_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const started = yield* Deferred.make<void>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* execution.wake(parent)
      yield* Deferred.await(started)
      yield* jobs.recordSubagentReport({
        notificationID: SessionMessage.ID.create(),
        status: "completed",
        output: "done",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "review",
          description: "review",
        },
      })
      yield* restart.resumeSuspendedSessions
      expect(yield* execution.interrupt(parent)).toBe(true)
      yield* execution.awaitIdle(parent)
      yield* restart.resumeSuspendedSessions
      expect(yield* execution.isActive(parent)).toBe(false)
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
    }),
  )

  it.effect("leaves an admitted report's doorbell untouched when the restart sweep fails afterward", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_failed_sweep_parent")
      const child = Session.ID.make("ses_failed_sweep_child")
      const cut = Session.ID.make("ses_failed_sweep_cut")
      const other = Session.ID.make("ses_failed_sweep_other")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedSessions(database, [cut], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [other], { time_suspended: Date.now() })
      yield* seedCutStep(database, cut)
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect",
        },
        background: true,
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })

      // The completed report is admitted before recovery publishes the restart notice of the parent's other child.
      const failure = new Error("failed to project restart notice")
      yield* bus.project(SessionEvent.Synthetic, () => Effect.die(failure))
      const scope = yield* Scope.fork(yield* Effect.scope)
      const drained: Session.ID[] = []
      const context = yield* buildExecution(scope, ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)))
      const exit = yield* Effect.exit(Context.get(context, SessionRestart.Service).resumeSuspendedSessions)
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
      expect(yield* jobs.pendingBackground).toEqual([])
      yield* Context.get(context, SessionExecution.Service).awaitIdle(parent)
      yield* Context.get(context, SessionExecution.Service).awaitIdle(other)
      // openforge: a chat of another family goes on all the same (`RestartFamilies`).
      expect(drained).toEqual([other])
      expect(yield* doorbell(database, parent)).toBe(true)
    }),
  )

  it.effect("reconciles an outbox row whose notification was already delivered", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_outbox_delivered_parent")
      const child = Session.ID.make("ses_outbox_delivered_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const notificationID = SessionMessage.ID.create()
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Delivered inspection",
        },
        notificationID,
        background: true,
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })
      // Crash after delivery but before the outbox row was cleared.
      yield* sessions.synthetic({
        id: notificationID,
        sessionID: parent,
        text: "Original completion",
        resume: false,
      })
      yield* SessionInbox.promote(database.db, bus, parent, "steer")
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* restarted.pendingBackground).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      const messages = (yield* sessions.messages({ sessionID: parent })).filter((message) => message.type !== "idle")
      expect(messages).toMatchObject([{ id: notificationID, type: "synthetic", text: "Original completion" }])
    }),
  )

  it.effect("retains a subagent completion marker when synthetic admission conflicts", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const admission = yield* SessionInbox.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_completion_conflict_parent")
      const child = Session.ID.make("ses_completion_conflict_child")
      const healthy = Session.ID.make("ses_completion_conflict_healthy")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedSessions(database, [healthy], { time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Completed inspection",
        },
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })
      yield* jobs.background(child)
      const marker = (yield* jobs.pendingBackground)[0]
      if (!marker) return yield* Effect.die("background record missing")
      yield* admission.admit({
        id: marker.notificationID,
        sessionID: parent,
        item: { type: "user", payload: { text: "User input" }, delivery: "steer" },
      })

      const warnings: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const drained: Session.ID[] = []
      const healthyDrained = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)).pipe(
          Effect.andThen(sessionID === healthy ? Deferred.succeed(healthyDrained, undefined) : Effect.void),
        ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const exit = yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.exit,
      )
      // The conflict is logged and its marker retained, but it never aborts the sweep.
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* Deferred.await(healthyDrained)
      yield* execution.awaitIdle(healthy)
      expect(drained).toEqual([healthy])
      expect((yield* claims(database))[healthy]).toBe(false)
      expect(warnings.join("\n")).toContain("Failed to admit recovered subagent notification due to ID conflict")
      expect(yield* jobs.pendingBackground).toEqual([marker])
      expect(yield* sessions.inbox(parent)).toMatchObject([{ type: "user", payload: { text: "User input" } }])
    }),
  )

  for (const resumeAttempts of [1, 2]) {
    it.effect(`honors a suspended parent's restart budget after ${resumeAttempts} attempts before notifying it`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const parent = Session.ID.make("ses_subagent_budget_parent")
        const children = [
          Session.ID.make("ses_subagent_budget_child_1"),
          Session.ID.make("ses_subagent_budget_child_2"),
        ]
        yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: resumeAttempts })
        yield* seedCutStep(database, parent)
        yield* seedSessions(database, children, { parent_id: parent })
        const complete = yield* Deferred.make<string>()
        for (const child of children) {
          yield* jobs.start({
            id: child,
            type: "subagent",
            recovery: {
              kind: "subagent",
              parentSessionID: parent,
              childSessionID: child,
              agent: "explore",
              description: "Completed inspection",
            },
            run: Deferred.await(complete),
          })
          yield* jobs.background(child)
        }
        yield* Deferred.succeed(complete, "Recovered result")
        yield* Effect.forEach(children, (id) => jobs.wait({ id }), { discard: true })

        const draining = yield* Deferred.make<number | undefined>()
        const release = yield* Deferred.make<void>()
        const drained: Session.ID[] = []
        const continued: Session.ID[] = []
        yield* bus.project(SessionEvent.Synthetic, (event) =>
          Effect.sync(() => void continued.push(event.data.sessionID)),
        )
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Scope.provide(scope))
        const context = yield* buildExecution(
          scope,
          ({ sessionID }) =>
            Effect.gen(function* () {
              drained.push(sessionID)
              yield* Deferred.succeed(draining, yield* attempts(database, sessionID))
              yield* Deferred.await(release)
            }),
          { maxAttempts: 2 },
          restarted,
        )
        const restart = Context.get(context, SessionRestart.Service)
        const execution = Context.get(context, SessionExecution.Service)
        yield* restart.resumeSuspendedSessions

        if (resumeAttempts < 2) {
          expect(yield* Deferred.await(draining)).toBe(2)
          expect(drained).toEqual([parent])
          expect(continued).toEqual([parent])
          yield* Deferred.succeed(release, undefined)
          yield* execution.awaitIdle(parent)
        }
        if (resumeAttempts === 2) {
          expect(drained).toEqual([])
          expect(continued).toEqual([])
        }
        expect((yield* claims(database))[parent]).toBe(false)
        expect(yield* attempts(database, parent)).toBe(0)
        expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(2)
        expect(yield* restarted.pendingBackground).toEqual([])
        yield* restart.resumeSuspendedSessions
        yield* execution.awaitIdle(parent)
        // A resumed turn preserves a doorbell rung by reports recovered while suspended, so its
        // successful follow-up drain takes it once more.
        expect(drained).toHaveLength(resumeAttempts < 2 ? 2 : 0)
      }),
    )
  }

  it.effect("terminalizes a recovered subagent that exhausts its resume budget", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_exhausted_parent")
      const child = Session.ID.make("ses_subagent_exhausted_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 2 })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Exhausted inspection",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)

      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        { maxAttempts: 2 },
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(parentWoken)

      expect(drained).toEqual([parent])
      expect((yield* claims(database))[child]).toBe(false)
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            text: expect.stringContaining("will not be resumed automatically"),
            metadata: { source: "subagent", childID: child, state: "error" },
          },
        },
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("charges a suspended parent's restart attempt before a fast child can wake it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_restart_order_parent")
      const child = Session.ID.make("ses_restart_order_child")
      yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedCutStep(database, parent)
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Fast inspection",
        },
        background: true,
        run: Effect.never,
      })

      const trace: string[] = []
      yield* bus.project(SessionEvent.Synthetic, (event) =>
        Effect.sync(() => void trace.push(`continue:${event.data.sessionID}`)),
      )

      const childStarted = yield* Deferred.make<number | undefined>()
      const childSawParentContinue = yield* Deferred.make<boolean>()
      const gate = yield* Deferred.make<void>()
      let parentDrains = 0
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            if (sessionID === child) {
              // The child settles immediately; it must already observe the parent's counted attempt.
              trace.push("child")
              yield* Deferred.succeed(childStarted, yield* attempts(database, parent))
              yield* Deferred.succeed(childSawParentContinue, trace.includes(`continue:${parent}`))
              yield* record(database, sessionID, step([said("[parent: done] Inspected.")], { finish: "stop" }))
              return
            }
            parentDrains += 1
            yield* Deferred.await(gate)
          }),
        { maxAttempts: 2 },
        restarted,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* Deferred.await(childStarted)).toBe(2)
      expect(yield* Deferred.await(childSawParentContinue)).toBe(true)
      expect(trace.indexOf(`continue:${parent}`)).toBeLessThan(trace.indexOf("child"))

      yield* Deferred.succeed(gate, undefined)
      yield* Effect.forEach([child, parent], execution.awaitIdle, { discard: true })
      expect(parentDrains).toBeGreaterThanOrEqual(1)
      // The report still arrives normally after the parent's own restart accounting.
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { metadata: { source: "subagent", childID: child, state: "completed" } } },
      ])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )
})

describe("SessionDoorbell", () => {
  it.effect("drains admitted work and one coalesced wake, then settles idle", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const inbox = yield* SessionInbox.Service
      const sessionID = Session.ID.make("ses_doorbell_lifecycle")
      yield* seedSessions(database, [sessionID])
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const drains: Array<SessionInbox.Promotable | undefined> = []
      const admit = (text: string, delivery: SessionInbox.Delivery) =>
        inbox.admit({
          id: SessionMessage.ID.create(),
          sessionID,
          item: { type: "user", payload: { text }, delivery },
          wake: true,
        })
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), (input) =>
        Effect.gen(function* () {
          drains.push(input.promotable)
          if (drains.length === 1) {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(gate)
          }
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* admit("first", "steer")
      expect(yield* doorbell(database, sessionID)).toBe(true)
      yield* execution.poke(sessionID)
      yield* Deferred.await(started)
      expect(yield* doorbell(database, sessionID)).toBe(false)
      yield* admit("second", "queue")
      expect(yield* doorbell(database, sessionID)).toBe(true)
      yield* Deferred.succeed(gate, undefined)
      yield* execution.awaitIdle(sessionID)
      expect(drains).toEqual(["input", "input"])
      expect(yield* doorbell(database, sessionID)).toBe(false)
      expect((yield* claims(database))[sessionID]).toBe(false)
    }),
  )

  it.effect("a user interrupt silences a ringing doorbell so it never revives", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_interrupt_ringing")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer"])
      yield* SessionDoorbell.ring(database.db, sessionID)
      const drained: Session.ID[] = []
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.interrupt(sessionID)
      expect(yield* doorbell(database, sessionID)).toBe(false)
      yield* execution.poke(sessionID)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* execution.awaitIdle(sessionID)
      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, sessionID)).toHaveLength(1)
    }),
  )

  it.effect("restart pokes ringing sessions but leaves a reverted one quiet until the revert clears", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const ringing = Session.ID.make("ses_restart_ringing")
      const reverted = Session.ID.make("ses_restart_reverted")
      yield* seedSessions(database, [ringing])
      yield* seedSessions(database, [reverted], { revert: { messageID: SessionMessage.ID.create() } })
      for (const id of [ringing, reverted]) {
        yield* seedInbox(database, id, ["steer"])
        yield* SessionDoorbell.ring(database.db, id)
      }
      const drained: Session.ID[] = []
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* execution.awaitIdle(ringing)
      yield* execution.awaitIdle(reverted)
      expect(drained).toEqual([ringing])
      expect(yield* doorbell(database, reverted)).toBe(true)
      yield* database.db
        .update(SessionTable)
        .set({ revert: null })
        .where(eq(SessionTable.id, reverted))
        .run()
        .pipe(Effect.orDie)
      yield* execution.poke(reverted)
      yield* execution.awaitIdle(reverted)
      expect(drained).toEqual([ringing, reverted])
    }),
  )

  it.effect("a failed drain with remaining work re-arms the doorbell", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const inbox = yield* SessionInbox.Service
      const sessionID = Session.ID.make("ses_failed_drain_rearm")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer", "queue"])
      const failure = new AIError({
        reason: new AIError.Network({ message: "down", transport: "http", operation: "request" }),
      })
      let drains = 0
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), () =>
        Effect.gen(function* () {
          drains++
          if (drains === 1) {
            yield* inbox.promote(sessionID, "steer")
            return yield* Effect.fail(failure)
          }
          yield* inbox.promote(sessionID, "input")
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.wake(sessionID)
      yield* execution.awaitIdle(sessionID)
      expect(drains).toBe(2)
      expect(yield* doorbell(database, sessionID)).toBe(false)
      expect(yield* SessionInbox.list(database.db, sessionID)).toEqual([])
    }),
  )
})

describe("SessionExecution interrupt continuation", () => {
  it.effect("resumes input after an interrupt with continue", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_steer")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer", "queue"])

      const draining = yield* Deferred.make<void>()
      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push({ at: input.at, promotable: input.promotable })
          if (drains.length > 1) return Effect.void
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // The successor drain uses input; steers still go ahead of queued next-turn work.
      expect(drains).toEqual([
        { at: { _tag: "Fresh", forced: true }, promotable: "input" },
        { at: { _tag: "Fresh", forced: false }, promotable: "input" },
      ])
    }),
  )

  it.effect("stays parked after an interrupt with continue when only queued work remains", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_parked")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["queue"])

      const draining = yield* Deferred.make<void>()
      const drains: Array<SessionInbox.Promotable | undefined> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push(input.promotable)
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual(["input"])
      expect(yield* execution.active).toEqual(new Set())
    }),
  )

  it.effect("an idle interrupt with continue resumes pending steers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_idle")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer"])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual([{ at: { _tag: "Fresh", forced: false }, promotable: "input" }])
    }),
  )

  it.effect("an interrupt with continue resumes a queued compaction next in line", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_compaction")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, [{ delivery: "queue", type: "compaction" }])

      const draining = yield* Deferred.make<void>()
      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push({ at: input.at, promotable: input.promotable })
          if (drains.length > 1) return Effect.void
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // Control work is housekeeping, not next-turn input: continue runs it.
      expect(drains).toEqual([
        { at: { _tag: "Fresh", forced: true }, promotable: "input" },
        { at: { _tag: "Fresh", forced: false }, promotable: "input" },
      ])
    }),
  )

  it.effect("keeps a control item parked behind a queued prompt on continue", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_control_behind")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["queue", { delivery: "queue", type: "compaction" }])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // The queued prompt is next in line; the compaction behind it waits its turn.
      expect(drains).toEqual([])
    }),
  )
})

function seedBackground(
  jobs: Job.Interface,
  sessionID: Session.ID,
  background: ReadonlyArray<{
    readonly id: string
    readonly shellID: string
    readonly command: string
    readonly overran?: boolean
  }>,
) {
  return Effect.forEach(
    background,
    (job) =>
      Effect.gen(function* () {
        yield* jobs.start({
          id: job.id,
          type: "shell",
          recovery: { kind: "shell", sessionID, shellID: job.shellID, command: job.command },
          run: Effect.never,
        })
        yield* jobs.background(job.id, { overran: job.overran })
      }),
    { discard: true },
  )
}

/** Plain deliveries seed user prompts; objects seed control items. */
function seedInbox(
  database: Database.Service["Service"],
  sessionID: Session.ID,
  items: ReadonlyArray<
    SessionInbox.Delivery | { readonly delivery: SessionInbox.Delivery; readonly type: "compaction" }
  >,
) {
  return database.db
    .insert(SessionInboxTable)
    .values(
      items.map((item, index) => {
        const entry = typeof item === "string" ? { delivery: item, type: "user" as const } : item
        const payload: (typeof SessionInboxTable.$inferInsert)["payload"] =
          entry.type === "user" ? { text: "queued prompt" } : {}
        return {
          id: SessionMessage.ID.create(),
          session_id: sessionID,
          type: entry.type,
          payload,
          delivery: entry.delivery,
          enqueued_seq: index + 1,
        }
      }),
    )
    .run()
    .pipe(Effect.orDie)
}

function seedSessions(
  database: Database.Service["Service"],
  sessionIDs: ReadonlyArray<Session.ID>,
  values: Partial<
    Pick<
      typeof SessionTable.$inferInsert,
      "time_suspended" | "resume_attempts" | "parent_id" | "permission" | "doorbell" | "revert" | "metadata"
    >
  > = {},
) {
  return Effect.gen(function* () {
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values(
        sessionIDs.map((id) => ({
          id,
          project_id: Project.ID.global,
          slug: id,
          directory: "/project",
          title: id,
          version: "test",
          ...values,
        })),
      )
      .run()
      .pipe(Effect.orDie)
  })
}

const stepModel = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const encodeMessage = Schema.encodeSync(SessionMessage.Info)

/** A message at the chat's next sequence, as a step records one. */
function record(database: Database.Service["Service"], sessionID: Session.ID, message: SessionMessage.Info) {
  return Effect.gen(function* () {
    const seq = (yield* Bus.latestSequence(database.db, sessionID)) + 1
    yield* Bus.reserveSequence(database.db, sessionID, seq)
    const { id: _, type, ...data } = encodeMessage(message)
    yield* database.db
      .insert(SessionMessageTable)
      .values({ id: message.id, session_id: sessionID, type, seq, time_created: 0, data })
      .run()
      .pipe(Effect.orDie)
  })
}

function prompt() {
  return SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text: "Fix the build",
    time: { created: DateTime.makeUnsafe(0) },
  })
}

function step(
  content: ReadonlyArray<SessionMessage.AssistantContent>,
  end: Pick<SessionMessage.Assistant, "finish" | "error"> = {},
) {
  return SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.ID.make("build"),
    model: stepModel,
    content,
    ...end,
    time: {
      created: DateTime.makeUnsafe(0),
      ...(end.finish || end.error ? { completed: DateTime.makeUnsafe(1) } : {}),
    },
  })
}

/** A step whose call ran and returned, ended for its tools. */
function ranStep() {
  return step(
    [
      SessionMessage.AssistantTool.make({
        type: "tool",
        id: "call_read",
        name: "read",
        state: {
          status: "completed",
          input: { path: "build.log" },
          content: [{ type: "text", text: "error at line 3" }],
        },
        time: { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
    ],
    { finish: "tool-calls" },
  )
}

/** A step the restart cut mid-stream: it never ended. */
function cutStep(content: ReadonlyArray<SessionMessage.AssistantContent>) {
  return step(content)
}

/** A turn whose step the restart cut after it wrote, so its resume owes the model the restart note. */
function seedCutStep(database: Database.Service["Service"], sessionID: Session.ID) {
  return Effect.forEach(
    [prompt(), cutStep([said("Half of the fix")])],
    (message) => record(database, sessionID, message),
    {
      discard: true,
    },
  )
}

/** A step a stop interrupted while its call ran. */
function stoppedStep() {
  return step(
    [
      SessionMessage.AssistantTool.make({
        type: "tool",
        id: "call_make",
        name: "shell",
        state: {
          status: "error",
          input: { command: "make" },
          error: { type: "aborted", message: "Tool execution interrupted" },
        },
        time: { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
    ],
    { error: { type: "aborted", message: "Step interrupted" } },
  )
}

function thought() {
  return SessionMessage.AssistantReasoning.make({ type: "reasoning", text: "The log comes first." })
}

function said(text: string) {
  return SessionMessage.AssistantText.make({ type: "text", text })
}

function streamingCall() {
  return SessionMessage.AssistantTool.make({
    type: "tool",
    id: "call_stream",
    name: "read",
    state: { status: "streaming", input: '{"path":"bui' },
    time: { created: DateTime.makeUnsafe(0) },
  })
}

function restartNote() {
  return SessionMessage.Synthetic.make({
    id: SessionMessage.ID.create(),
    type: "synthetic",
    text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
    description: "Continuing after restart",
    metadata: { notice: "restart" },
    reminder: true,
    time: { created: DateTime.makeUnsafe(0) },
  })
}

function doorbell(database: Database.Service["Service"], sessionID: Session.ID) {
  return database.db
    .select({ doorbell: SessionTable.doorbell })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.doorbell ?? false),
    )
}

function claims(database: Database.Service["Service"]) {
  return database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )
}

function attempts(database: Database.Service["Service"], sessionID: Session.ID) {
  return database.db
    .select({ attempts: SessionTable.resume_attempts })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.attempts),
    )
}

/**
 * Builds the local execution layer plus the restart actions against the test harness services. `shells` are the
 * shell services of a service on a test-owned tool runner, used for every Location.
 */
function buildExecution(
  scope: Scope.Closeable,
  drain: (
    input: Parameters<SessionRunner.Interface["drain"]>[0],
  ) => Effect.Effect<void, SessionRunner.RunError, SessionInbox.Service>,
  options?: SessionRestart.Options,
  overrideJobs?: Job.Interface,
  shells?: Context.Context<Shell.Service | ShellRunner.Service>,
  // Extra Location services, such as those a recovered video job continues with.
  extra?: Layer.Layer<never>,
  restart?: {
    // Defaults to full_codemode on, as the locations that save durable data run.
    readonly flagOverrides?: string
    /** Every folder is on a machine that can't be reached until this is done. */
    readonly back?: Deferred.Deferred<void>
  },
) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const jobs = overrideJobs ?? (yield* Job.Service)
    const sessions = yield* Session.Service
    const kv = yield* KV.Service
    const inbox = yield* SessionInbox.Service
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
        })
      }),
    )
    const runner = Layer.succeed(
      SessionRunner.Service,
      SessionRunner.Service.of({
        drain: (input) =>
          // As the runner does, it tells what waited before it took any.
          SessionInbox.pending(database.db, input.sessionID).pipe(
            Effect.tap((items) => Effect.sync(() => input.entered?.(items))),
            Effect.andThen(drain(input)),
            Effect.provideService(SessionInbox.Service, inbox),
            Effect.as(SessionRunner.DrainResult.Complete()),
          ),
      }),
    )
    const back = restart?.back
    const opened = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
      Layer.unwrap(
        Effect.suspend(() =>
          !back || Deferred.isDoneUnsafe(back)
            ? Effect.succeed(layer)
            : Effect.fail(
                new Location.UnavailableError({
                  directory: AbsolutePath.make("devbox:/work"),
                  machine: "devbox",
                  reason: "it did not answer",
                  cause: new Error("it did not answer"),
                }),
              ),
        ),
      )
    const locations = Layer.effect(
      LocationServiceMap.Service,
      makeLocationServiceMap(
        () =>
          // The local execution test only needs the Session runner, and the shell when given, from the Location graph.
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          opened(
            Layer.mergeAll(
              runner,
              Flag.testLayer([], { overrides: restart?.flagOverrides ?? "full_codemode" }),
              shells ? Layer.succeedContext(shells) : Layer.empty,
              extra ?? Layer.empty,
            ),
          ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      ),
    )
    return yield* Layer.buildWithScope(
      SessionRestart.layer(options).pipe(
        Layer.provideMerge(sessionLayer),
        Layer.provideMerge(Layer.fresh(SessionExecution.layer)),
        Layer.provideMerge(Layer.fresh(SessionContinuity.layer())),
        Layer.provide(back ? Layer.mock(MachineCommand.Service, { reached: () => Deferred.await(back) }) : Layer.empty),
        Layer.provide(Layer.succeed(KV.Service, kv)),
        Layer.provide(Layer.succeed(Database.Service, database)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(SessionStore.Service, store)),
        Layer.provide(Layer.succeed(Job.Service, jobs)),
        Layer.provide(
          shells
            ? Layer.succeedContext(shells)
            : AppNodeBuilder.build(ShellRunner.node, [Bus.node.replace(Layer.succeed(Bus.Service, bus))]).pipe(
                Layer.fresh,
              ),
        ),
        Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
        // Do not reuse the outer harness's selector with its already-captured Location map.
        Layer.provide(
          AppNodeBuilder.build(Instance.node, [LocationServiceMap.node.replace(locations)]).pipe(Layer.fresh),
        ),
      ),
      scope,
    )
  })
}

/** Records a running tool call, with the durable data a previous server saved on its part when given. */
function seedToolCall(bus: Bus.Interface, sessionID: Session.ID, callID: string, name: string, data?: Schema.Json) {
  return Effect.gen(function* () {
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id: callID, name })
    yield* bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: callID,
      input: {},
      executed: false,
    })
    if (data !== undefined)
      yield* bus.publish(SessionEvent.Tool.Durable, { sessionID, assistantMessageID, id: callID, data })
    return { assistantMessageID, callID }
  })
}

function shellCallState(store: SessionStore.Interface, sessionID: Session.ID) {
  return store.context(sessionID).pipe(
    Effect.map((messages) =>
      messages.flatMap((message) =>
        message.type === "assistant"
          ? message.content.flatMap((part) => (part.type === "tool" ? [part.state] : []))
          : [],
      ),
    ),
    Effect.map((states) => states[0]),
  )
}
