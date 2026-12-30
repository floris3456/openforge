export * as SessionRunnerLLM from "./llm.js"

import { Message } from "@opencode/ai/effect"
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm"
import { Cause, Clock, DateTime, Effect, Exit, FiberMap, Layer } from "effect"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { SessionContinuity } from "../../continuity.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { ServerHandoff } from "../../codemode/handoff-signal.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Environments } from "../../environments.js"
import { SessionPlace } from "../place.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCompaction } from "../compaction.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { SessionContext } from "../context.js"
import { SessionEvent } from "../event.js"
import { SessionInbox } from "../inbox.js"
import { SessionKept } from "../kept-history.js"
import { SessionBackground } from "../background.js"
import { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import { SessionHomeRefresh } from "../home-refresh.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionSender } from "../sender.js"
import { PromptTimes } from "../prompt-times.js"
import { SessionQuestions } from "../questions.js"
import { SessionStore } from "../store.js"
import { SessionMessageTable } from "../sql.js"
import { SessionThinkingBudget } from "../thinking-budget.js"
import { SessionThinkingRoute } from "../thinking-route.js"
import { KV } from "../../kv.js"
import { SessionTitle } from "../title.js"
import { MediaLimit } from "../media-limit.js"
import { ThinkingSignature } from "../thinking-signature.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, holdsSilent, reach, Service, type Interface, type Position } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { aiClient } from "../../effect/app-node-platform.js"
import { AgentNotFoundError, StepFailedError } from "../error.js"
import { LastAnswer } from "./last-answer.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionStep } from "./step.js"
import { ToolOutput } from "../../tool-output.js"
import { Plugin } from "../../plugin.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { ImageBudget } from "../../image/budget.js"
import { MemoryStart } from "../../memory/start.js"
import { PacerQuestions } from "../../pacer/questions.js"
import { MemoryWait } from "../../memory/wait.js"
import { PacerEndpoint } from "../../pacer/endpoint.js"
import { PacerNews } from "../../pacer/news.js"
import { StepReads } from "../../database/step-reads.js"

const MAX_MEDIA_RECOVERIES = 4

const MAX_STEPS_PROMPT =
  "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."

const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."

/**
 * How often one step answers CLIProxyPacer's asks to compact first, before a move and for a cold chat together (its
 * CLIENT-GUIDE: "do not loop on a 409"). It asks once per move and once per cold spell, so a step needs one of each at
 * most.
 */
const MAX_MOVES = 3

const CONTINUE_AFTER_EMPTY_RESPONSE =
  "Your previous response had no visible output. Continue and produce a visible response."

type DrainInput = Parameters<Interface["drain"]>[0]

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const modelTransport = yield* SessionModelTransport.Service
    const db = (yield* Database.Service).db
    const inbox = yield* SessionInbox.Service
    const compaction = yield* SessionCompaction.Service
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const jobs = yield* Job.Service
    const title = yield* SessionTitle.Service
    const continuity = yield* SessionContinuity.Service
    const memory = yield* MemoryStart.Service
    const questions = yield* SessionQuestions.Service
    const asked = yield* PacerQuestions.Service
    const endpoints = yield* PacerEndpoint.Service
    const news = yield* PacerNews.Service
    const homes = yield* SessionHomeRefresh.Service
    const steps = yield* SessionStep.make
    const routes = yield* SessionThinkingRoute.make
    const cwd = yield* SessionPlace.make
    const handoff = yield* ServerHandoff.Service
    const repl = yield* CodeModeRepl.Service
    const mediaLimits = yield* MediaLimit.Service
    const signatures = yield* ThinkingSignature.Service
    // Title generation starts once input is visible and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()

    // Completes an assistant whose step never published a terminal, so its row cannot stay open.
    const settleAssistant = (sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID) =>
      bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID,
        error: { type: "aborted", message: "Step interrupted" },
      })

    // Each drain is one turn and starts its own trace, whatever fiber woke it.
    const drain = Effect.fn("SessionRunner.drain", { root: true })(function* (input: DrainInput) {
      const sessionID = input.sessionID
      const promotable = input.promotable ?? "input"
      let at: Position = input.at ?? { _tag: "Fresh", forced: false }
      // The step allowance. `at` carries it for a handoff: a mid-turn reset to step 1 always runs
      // that step, which records the next position, before the next handoff can happen.
      let step = at._tag === "Continue" ? at.step : 1
      let entering = true
      // A control can take over a boundary after its step hook ran; the rerun isn't the first step again.
      let hooked = false
      // openforge: silent notes alone never start a turn (`holdsSilent`).
      const look = SessionInbox.pending(db, sessionID).pipe(
        Effect.map((items) => {
          input.entered?.(items)
          return SessionInbox.plan(items, reach(at, entering, promotable), holdsSilent(at))
        }),
      )
      // openforge: when this drain began, and since when the chat is free to take a prompt after work of its own; so a
      // prompt's wait for memory counts from its arrival, or from then when the chat was still at work (MemoryWait).
      const began = yield* Clock.currentTimeMillis
      let free = at._tag === "Fresh" ? undefined : began
      if (at._tag === "Fresh" && !at.forced) {
        const pending = yield* look
        if (pending._tag === "Empty" || pending._tag === "Parked") return DrainResult.Complete()
      }
      yield* plugins.awaitActivation
      // openforge: where this execution rests, in the form a stop records it for the next process (continuity).
      const boundary = () =>
        ({
          kind: "boundary",
          force: at._tag === "Fresh" && at.forced,
          ...(at._tag === "Continue" ? { continuation: { step: at.step } } : {}),
          ...(at._tag === "BetweenTurns" ? { stepped: true } : {}),
        }) as const
      // Where an earlier process left this execution resting; a drain started while paused rests before it starts.
      const restored = yield* continuity.restored(sessionID)
      yield* continuity.boundary(restored.rest ? undefined : boundary())
      PromptTimes.goesOn(sessionID)
      const rest = restored.rest
      if (rest?.kind === "boundary") {
        at =
          rest.continuation !== undefined
            ? { _tag: "Continue", step: rest.continuation.step }
            : rest.stepped
              ? { _tag: "BetweenTurns" }
              : { _tag: "Fresh", forced: rest.force }
        step = at._tag === "Continue" ? at.step : 1
        yield* continuity.clearRest(sessionID)
      }
      yield* settleStaleCompactions(sessionID)
      if (rest?.kind === "retry" || rest?.kind === "tools") {
        const continuing = yield* runStep(sessionID, undefined, rest.step, input.interruption, input.stopReason, {
          rest,
          tools: restored.tools,
        })
        step = rest.step + 1
        free = yield* Clock.currentTimeMillis
        at = continuing ? { _tag: "Continue", step } : { _tag: "BetweenTurns" }
        entering = false
      }
      yield* settleStaleToolCalls(sessionID)
      if (at._tag === "Continue" && rest === undefined) {
        const left = yield* LastAnswer.read(store, sessionID)
        if (left === "length") yield* continueOutputLimit(sessionID, false)
        if (left === "empty") yield* continueEmptyResponse(sessionID)
        if (left === "nothing") {
          at = { _tag: "BetweenTurns" }
          entering = false
        }
      }

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")(() =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              PromptTimes.boundary(sessionID)
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ at })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const pending = yield* inbox.serialized(
                sessionID,
                Effect.gen(function* () {
                  const next = yield* look
                  if (next._tag !== "Control") return next
                  const item = next.item
                  if (item.type === "compaction")
                    yield* bus.publishAll([
                      [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                      [SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: item.id }],
                    ])
                  if (item.type === "move")
                    yield* restore(
                      Effect.gen(function* () {
                        yield* modelTransport.close(sessionID)
                        yield* bus.publishAll([
                          [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                          [SessionEvent.Moved, { sessionID, ...item.payload }],
                        ])
                      }),
                    )
                  return next
                }),
              )
              // Anything but a steer outside a turn starts a fresh one, with a fresh step allowance.
              const steered =
                pending._tag === "Control"
                  ? pending.item.delivery === "steer"
                  : pending._tag === "Promote" && pending.items[0].delivery === "steer"
              if (at._tag !== "Continue" && !steered) {
                entering = true
                step = 1
              }
              // The destination drain picks up unforced: the move itself was this boundary's work.
              if (pending._tag === "Control" && pending.item.type === "move")
                return DrainResult.Moved({ at: at._tag === "Fresh" ? { _tag: "Fresh", forced: false } : at })
              if (pending._tag === "Control") {
                const inputID = pending.item.id
                const models = pending.item.type === "compaction" ? pending.item.payload.models : undefined
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    yield* plugins.awaitActivation
                    const selected = yield* context.select(sessionID)
                    const model = yield* context.resolveModel(selected.session, {
                      kind: "compaction",
                      agent: selected.agent.id,
                    })
                    // openforge: at a cold point the instructions as they are become the baseline, as the next step
                    // would make them, so a compaction with no record to send, as after a refused prompt, sends them.
                    // A new baseline renders no update after the marker.
                    if (yield* context.cold(selected))
                      yield* InstructionState.rebase(db, bus, selected.instructions, sessionID)
                    // Preview updates without admitting them after the already-delivered compaction marker.
                    const history = yield* SessionHistory.preview(db, sessionID, selected.instructions, model)
                    const result = yield* compaction.compact({
                      reason: "manual",
                      inputID,
                      ...(models ? { models } : {}),
                      context: {
                        session: selected.session,
                        agent: selected.agent,
                        tools: selected.tools,
                        model,
                        initial: history.initial,
                        messages: history.messages,
                        images: yield* context.images(model),
                      },
                    })
                    if (result.status === "completed") mediaLimits.clearSession(sessionID)
                    return result
                  }).pipe(
                    Effect.catch((error) =>
                      bus.publish(SessionEvent.Compaction.Failed, {
                        sessionID,
                        reason: "manual",
                        inputID,
                        error: toSessionError(error),
                      }),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                PromptTimes.step(sessionID, "compacting")
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                free = yield* Clock.currentTimeMillis
                continue
              }
              if ((at._tag === "BetweenTurns" || (at._tag === "Fresh" && !at.forced)) && pending._tag !== "Promote") {
                // Control-only drains such as a manual compaction never ran the model, so they skip the hook.
                if (pending._tag === "Parked" || at._tag !== "BetweenTurns") return DrainResult.Complete()
                // The Session would go idle; a plugin may admit input to keep this execution working.
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                // openforge: what the hook admitted takes a step, silent notes alone don't (`SessionInbox.plan`).
                if ((yield* SessionInbox.boundary(db, sessionID, "input", true))._tag === "Empty")
                  return DrainResult.Complete()
                continue
              }
              if (at._tag !== "Continue" && pending._tag === "Promote" && input.goesOn) yield* restore(input.goesOn(at))
              const ready = yield* restore(
                Effect.gen(function* () {
                  const prepared = yield* prepareContext(sessionID)
                  PromptTimes.step(sessionID, "the chat's context")
                  // Before the prompt this step delivers, so taking back an interrupted prompt still finds it unanswered.
                  yield* recordStep(
                    sessionID,
                    !hooked && (at._tag === "Fresh" || (at._tag === "BetweenTurns" && !steered)),
                  )
                  hooked = true
                  PromptTimes.step(sessionID, "plugins")
                  // Delivery re-plans after preparation; only a fresh turn's entry may take a queued prompt.
                  const delivered = yield* inbox.deliver(
                    sessionID,
                    entering && at._tag !== "Continue" ? promotable : "steer",
                  )
                  PromptTimes.delivered(sessionID)
                  // A control admitted during context preparation owns this boundary.
                  if (delivered === undefined) return undefined
                  const promoted = delivered.promoted
                  // openforge: the person's enter or leave took the chat to its place as his message was delivered;
                  // what that place brings is prepared now, after his message (spec enter-remote-folder, section 4).
                  const before = prepared.session.inside
                  const now = delivered.place ? delivered.place.inside : before
                  const selected =
                    now?.machine !== before?.machine || now?.folder !== before?.folder
                      ? yield* prepareContext(sessionID)
                      : prepared
                  PromptTimes.step(sessionID, "the chat's context")
                  if (promoted > 0 && !selected.session.parentID && SessionTitle.isUntitled(selected.session))
                    yield* FiberMap.run(titles, sessionID, title.generate(sessionID), {
                      onlyIfMissing: true,
                    })
                  if (promoted > 0) step = 1
                  // One that came while an earlier run was at work waited in the queue.
                  const idle = selected.session.time.idle
                  const from = free ?? (idle && (delivered.arrived ?? 0) < DateTime.toEpochMillis(idle) ? began : 0)
                  const since = delivered.arrived === undefined ? undefined : Math.max(delivered.arrived, from)
                  return { _tag: "Ready" as const, since, context: yield* loadContext(selected, since) }
                }),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      while (true) {
        PromptTimes.rests(sessionID)
        yield* continuity.boundary(boundary())
        PromptTimes.goesOn(sessionID)
        // openforge (task hwhy5dzpn3xr): a step's repeated reads are answered once (StepReads).
        const ran = yield* StepReads.step(
          Effect.gen(function* () {
            const next = yield* advanceToStep()
            if (next._tag !== "Ready") return { next }
            hooked = false
            return {
              next,
              continuing: yield* runStep(
                sessionID,
                next.context,
                step,
                input.interruption,
                input.stopReason,
                undefined,
                next.since,
              ),
            }
          }),
        )
        if (ran.next._tag !== "Ready") return ran.next
        const continuing = ran.continuing!
        free = yield* Clock.currentTimeMillis
        step++
        at = continuing ? { _tag: "Continue", step } : { _tag: "BetweenTurns" }
        entering = false
      }
    })

    /** Nudges the model on after an answer cut at the length limit; `true` when the answer's calls take it on anyway. */
    const continueOutputLimit = Effect.fn("SessionRunner.continueOutputLimit")(function* (
      sessionID: SessionSchema.ID,
      needsContinuation: boolean,
    ) {
      // The current response is included. User input or any other finish breaks the streak.
      const recent = yield* db
        .select({
          type: SessionMessageTable.type,
          finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
        })
        .from(SessionMessageTable)
        .where(
          and(eq(SessionMessageTable.session_id, sessionID), inArray(SessionMessageTable.type, ["user", "assistant"])),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(3)
        .all()
        .pipe(Effect.orDie)
      const exhausted =
        recent.length === 3 && recent.every((row) => row.type === "assistant" && row.finish === "length")
      if (exhausted)
        return yield* new StepFailedError({
          error: {
            type: "output-limit",
            message: "Response still truncated after two output token limit continuations",
          },
        })
      if (needsContinuation) return true
      yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_OUTPUT_LIMIT })
      return false
    })

    /** Nudges the model on after an answer with nothing to see. */
    const continueEmptyResponse = Effect.fn("SessionRunner.continueEmptyResponse")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // The current response is included. User input or any step with visible output breaks the streak.
      const recent = (yield* store.context(sessionID))
        .filter((message) => message.type === "user" || message.type === "assistant")
        .slice(-3)
      const exhausted =
        recent.length === 3 &&
        recent.every(
          (message) => message.type === "assistant" && message.finish === "stop" && !LastAnswer.visible(message),
        )
      if (exhausted)
        return yield* new StepFailedError({
          error: {
            type: "empty-response",
            message: "Response remained empty after two continuations",
          },
        })
      yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_EMPTY_RESPONSE })
    })

    // Hook output is context, not input: written straight to history, so it never wakes the session or counts as a prompt.
    const recordStep = Effect.fn("SessionRunner.recordStep")(function* (sessionID: SessionSchema.ID, first: boolean) {
      const event = yield* hooks.trigger("session", "experimental.step", { sessionID, first, messages: [] })
      yield* Effect.forEach(event.messages, (item) =>
        bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: item.text,
          description: item.description,
          metadata: item.metadata,
        }),
      )
      return event.messages.length > 0
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (sessionID: SessionSchema.ID) {
      // openforge: a chat's first step at the home of a machine's folder brings the home's files up to date.
      yield* homes.start(sessionID)
      // Plugins can reload mid-turn; each step and retry must read the settled agents, models and skills.
      yield* plugins.awaitActivation
      const selected = yield* context.select(sessionID)
      // A blocked initial instruction baseline must leave admitted input pending.
      // openforge: at a cold point the instructions as they are become the baseline (`InstructionState.rebase`).
      const cold = yield* context.cold(selected)
      yield* (cold ? InstructionState.rebase : InstructionState.prepare)(db, bus, selected.instructions, sessionID)
      return selected
    })

    // openforge: memory's start block goes in once the prompt is in and before the request is built, so the first
    // call holds it; after an automatic compaction too, which reloads here without a boundary. Then the board's news
    // CLIProxyPacer named the working chat with (`PacerNews`), its own open questions (`SessionQuestions`), and what kept its home from being refreshed, at the
    // chat's end. `since`: when the prompt that waits for this came in (`MemoryWait`).
    const load = (selected: SessionContext.Selection, since?: number) => {
      // A chat has a tool when it is a direct definition or a top-level tool of Code Mode's catalog (`task` is one
      // when CLIProxyPacer's list puts it in Code Mode); a namespaced tool (`foo.task`) is not the tool itself.
      const holds = (name: string) =>
        selected.tools.definitions.some((tool) => tool.name === name) ||
        (selected.tools.codeModeCatalog?.tools ?? []).some((entry) => entry.type === "tool" && entry.name === name)
      const spent = (what: string) => Effect.sync(() => PromptTimes.step(selected.session.id, what))
      const remembered = memory
        .ensure({
          session: selected.session,
          agent: selected.agent.id,
          recall: holds("recall"),
          remember: holds("remember"),
          task: holds("task"),
          since,
        })
        .pipe(
          Effect.andThen(spent("memory")),
          Effect.andThen(news.between(selected.session.id, since)),
          Effect.andThen(spent("news")),
          Effect.andThen(questions.start(selected.session, since)),
          Effect.andThen(spent("open questions")),
        )
      return MemoryWait.said(selected.session.id, since, remembered).pipe(
        Effect.andThen(homes.tell(selected.session.id)),
        Effect.andThen(context.load(selected)),
        Effect.tap(spent("reading the chat")),
      )
    }

    const loadContext = Effect.fn("SessionRunner.loadContext")(function* (
      selected: SessionContext.Selection,
      since?: number,
    ) {
      const loaded = yield* load(selected, since)
      if (selected.replModeKey !== undefined && CodeModeRepl.needsEmptyNotice(loaded.messages)) {
        if (yield* repl.isEmpty(db, selected.session.id, selected.replModeKey)) {
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID: selected.session.id,
            text: CodeModeRepl.EMPTY_NOTICE,
            description: "Code Mode REPL reset",
            metadata: { notice: CodeModeRepl.NOTICE_KIND },
          })
          return yield* context.load(selected)
        }
      }
      return loaded
    })

    /**
     * Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. `resume` continues a
     * step an earlier process left waiting to retry, or with its reply streamed and its tools unsettled.
     */
    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      sessionID: SessionSchema.ID,
      first: SessionContext.Loaded | undefined,
      step: number,
      interruption: DrainInput["interruption"],
      stopReason: DrainInput["stopReason"],
      resume?: {
        readonly rest: SessionContinuity.RetryRest | SessionContinuity.ToolsRest
        readonly tools: SessionContinuity.Restored["tools"]
      },
      waits?: number,
    ) {
      // openforge: since when a prompt waits for memory; what a compaction took, and the request before it, isn't counted.
      let since = waits
      let assistantMessageID = resume?.rest.assistantMessageID ?? SessionMessage.ID.create()
      const retry = yield* SessionRunnerRetry.make(
        bus,
        continuity,
        sessionID,
        step,
        resume?.rest.kind === "retry" ? resume.rest : undefined,
        endpoints,
      )
      let initial: SessionContext.Loaded | undefined = first
      let finishing = resume?.rest.kind === "tools" ? resume.rest : undefined
      let recoverOverflow = true
      let mediaRecoveries = MAX_MEDIA_RECOVERIES
      let recoverSignature = true
      let recoverContinuation = true
      let asks = 0
      if (resume?.rest.kind === "retry") {
        yield* retry.resume(resume.rest)
        // A reply cut off mid-stream continues in a new assistant message, which sees the partial one.
        if (resume.rest.mode === "continue") assistantMessageID = SessionMessage.ID.create()
      }
      let retryAttempt: number | undefined
      let compactedSinceStep = false
      while (true) {
        // Reuse boundary preparation once; retries refresh context without delivering more input.
        const checked =
          initial ??
          (yield* prepareContext(sessionID).pipe(
            Effect.flatMap((selected) => (retryAttempt === undefined ? loadContext : load)(selected, since)),
          ))
        initial = undefined
        const reached = yield* Clock.currentTimeMillis
        const afterCompaction = Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            since = since === undefined ? undefined : since + now - reached
            PromptTimes.step(sessionID, "compacting")
          }),
        )
        const checkedEstimate = SessionCompaction.estimatePrompt(checked)
        const finish = finishing && (yield* unsettled(finishing, resume?.tools))
        if (finishing && !finish) {
          // The step already settled; continue with a new one, as after any restart.
          yield* continuity.clearStep(sessionID, finishing.assistantMessageID)
          assistantMessageID = SessionMessage.ID.create()
        }
        finishing = undefined
        if (!finish) {
          const compacted = yield* compaction.compact({ reason: "auto", context: checked, estimate: checkedEstimate })
          if (compacted.status === "failed") return yield* new StepFailedError({ error: compacted.error })
          if (compacted.status === "completed") {
            yield* afterCompaction
            assistantMessageID = SessionMessage.ID.create()
            compactedSinceStep = true
            continue
          }
          // openforge: an image that would not fit compacts first; the warning before it (ImageBudget).
          const images = checked.images
          if (
            images &&
            (yield* ImageBudget.before({
              loaded: { ...checked, images },
              estimate: checkedEstimate,
              compaction,
              bus,
              inbox,
            }))
          ) {
            yield* afterCompaction
            assistantMessageID = SessionMessage.ID.create()
            compactedSinceStep = true
            continue
          }
        }
        // Only once the check has passed, so what the hook records can't start another compaction.
        const loaded =
          !finish && compactedSinceStep && (yield* recordStep(sessionID, false))
            ? yield* prepareContext(sessionID).pipe(Effect.flatMap((selected) => load(selected, since)))
            : checked
        compactedSinceStep = false
        const estimate = loaded === checked ? checkedEstimate : SessionCompaction.estimatePrompt(loaded)
        if (!finish) yield* compaction.precompute(Effect.succeed(loaded), estimate)
        const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
        const endsTurnTool =
          (yield* flags.enabled("codemode_agents")) &&
          CodeModeAgents.sessionMarker(loaded.session.id, loaded.session.metadata)?.structured === true
            ? CodeModeAgents.OUTPUT_TOOL
            : undefined
        const transcript = SessionModelRequest.baseTranscript({
          agent: loaded.agent.info,
          model: loaded.model,
          tools: loaded.tools,
          initial: loaded.initial,
          messages: loaded.messages,
          shares: loaded.shares,
        })
        const turn =
          String(loaded.model.ref.providerID) === PacerEndpoint.id
            ? yield* SessionSender.turn(db, sessionID)
            : undefined
        const prepared = yield* context.request
          .primary({
            session: loaded.session,
            agent: loaded.agent.id,
            judges: loaded.agent.info.subagents?.judges,
            sender: turn?.sender,
            ...(turn && (yield* asked.offered()) ? { message: assistantMessageID, answers: turn.answers } : {}),
            stored: loaded.messages,
            model: loaded.model,
            tools: loaded.tools,
            system: transcript.system,
            start: transcript.start,
            messages: stepLimitReached
              ? [
                  ...transcript.messages,
                  Message.assistant(
                    endsTurnTool === undefined
                      ? MAX_STEPS_PROMPT
                      : `This is your last step: only ${endsTurnTool} will run. Call ${endsTurnTool} now with your result.`,
                  ),
                ]
              : transcript.messages,
            webSocket: "session",
            inputTokens: estimate,
            peak: SessionThinkingBudget.peak(loaded.messages, loaded.model.ref),
            threshold: compaction.threshold(loaded.model.limit),
            autoCompaction: compaction.auto(),
            images: loaded.images,
            pins: loaded.pins,
          })
          .pipe(
            // The hook event holds every message from before images are bounded, screenshots included, and is a separate
            // copy once a plugin hook has rewritten it. The step and its tool callbacks live as long as the slowest tool,
            // so they keep only what they use.
            Effect.map((prepared) => ({
              request: prepared.request,
              options: prepared.options,
              context: prepared.context,
              retry: prepared.retry,
              proxyRequestID: prepared.proxyRequestID,
              responded: prepared.responded,
              reached: prepared.reached,
              sending: prepared.sending,
              refused: prepared.refused,
              toolsRefused: prepared.toolsRefused,
              crowded: prepared.crowded,
              executeTool: prepared.executeTool,
            })),
          )
        PromptTimes.step(sessionID, "building the request")
        // openforge: a chat that keeps its start compacts where its pictures would have to be cut (`ImageCut`), as one
        // with optimized images does; without a summary the step goes out with the cut, as any other chat's does.
        if (prepared.crowded && !finish) {
          const compacted = yield* compaction.compact({ reason: "auto", context: loaded, estimate, images: true })
          if (compacted.status === "completed") {
            yield* afterCompaction
            assistantMessageID = SessionMessage.ID.create()
            compactedSinceStep = true
            continue
          }
        }
        const activeCwd = yield* cwd.current(sessionID)
        const late = yield* routes.late(loaded.model.ref)
        const outcome = yield* steps
          .attempt({
            isLocationClosed: lifecycle.isClosed,
            interruption,
            stopReason,
            // openforge: only Code Mode's: a terminal's or a command's daemon is no reason here, as a step's calls that
            // outlive this process are kept by their records (`SessionContinuity`).
            handoffPrepared: () => flags.current().full_codemode.enabled && handoff.active(),
            sessionID,
            assistantMessageID,
            agent: loaded.agent.id,
            model: loaded.model,
            prepared: {
              ...prepared,
              // A tool call can arrive during a reload; its permission check reads the session's agent.
              executeTool: (call) =>
                plugins.awaitActivation.pipe(Effect.andThen(prepared.executeTool(call)), SessionPlace.mark(activeCwd)),
            },
            ...(endsTurnTool === undefined ? {} : { endsTurnTool }),
            // openforge: with a thinking level set, a route's first step is taken to think while nothing of it shows.
            thinksUnseen: late ?? loaded.model.ref.variant !== undefined,
            ...(late === undefined ? {} : { lateThinking: late }),
            sawThinking: (tokens, came) => routes.learn(loaded.model.ref, tokens, came),
            answered: yield* questions.listed(loaded.session),
            ...(stepLimitReached ? { lastStep: true } : {}),
            retryAttempt,
            retry: (cause, error, proposed) =>
              retry.decide({
                cause,
                error,
                agent: loaded.agent.id,
                model: loaded.model.ref,
                hook: prepared.retry,
                retry: proposed,
              }),
            recoverContinuation,
            recoverOverflow: Effect.suspend(() =>
              recoverOverflow
                ? compaction
                    .compact({ reason: "overflow", context: loaded, estimate })
                    .pipe(Effect.map((result) => result.status === "completed"))
                : Effect.succeed(false),
            ),
            // CPP asks once per move and once per cold spell; a summary that fails or is skipped still sends the step
            // again, which then moves the chat without it, or goes through cold. A provider that keeps asking gets its
            // refusal shown after MAX_MOVES rounds of either.
            recoverAsk: (ask) =>
              Effect.suspend(() =>
                asks++ < MAX_MOVES
                  ? compaction.compact({ reason: ask.reason, context: loaded, models: ask.models }).pipe(
                      Effect.map((result) => {
                        if (result.status === "completed") compactedSinceStep = true
                        return true
                      }),
                    )
                  : Effect.succeed(false),
              ),
            step,
            ...(finish ? { resume: finish } : {}),
            recoverMedia: (failure, request) =>
              Effect.sync(() => {
                if (mediaRecoveries <= 0) return false
                const media = SessionModelRequest.measureMedia(request.messages)
                if (failure.reason._tag === "MediaLimit") {
                  const detail = [failure.message, failure.reason.body]
                    .filter((v): v is string => Boolean(v))
                    .join("\n")
                  return mediaLimits.recordCountFailure(sessionID, loaded.model, detail, media.counts)
                }
                return mediaLimits.recordPayloadFailure(sessionID, loaded.model, media.bytes)
              }),
            recoverSignature: Effect.sync(() => {
              if (!recoverSignature) return false
              signatures.reject(loaded.model)
              return true
            }),
          })
          .pipe(Effect.provideService(Environment.CurrentWorkingDirectory, activeCwd))
        PromptTimes.answered(sessionID)
        retryAttempt = undefined
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Completed: Effect.fnUntraced(function* (outcome) {
            // The Session is about to go idle, which leaves the background summary time to finish.
            if (!outcome.needsContinuation)
              yield* compaction.precompute(
                store.context(sessionID).pipe(Effect.map((messages) => ({ ...loaded, messages }))),
                undefined,
                { tokens: outcome.tokens, limit: loaded.model.limit },
              )
            return outcome.needsContinuation
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            retryAttempt = outcome.decision.attempt
            yield* retry
              .wait({
                decision: outcome.decision,
                error: outcome.error,
                assistantMessageID,
                mode: outcome.freshAssistant ? "continue" : "retry",
              })
              .pipe(
                Effect.onInterrupt(() =>
                  outcome.freshAssistant || interruption?.() === "shutdown"
                    ? Effect.void
                    : settleAssistant(sessionID, assistantMessageID),
                ),
              )
            if (outcome.freshAssistant) assistantMessageID = SessionMessage.ID.create()
          }),
          OutputLimit: Effect.fnUntraced(function* (outcome) {
            if (yield* continueOutputLimit(sessionID, outcome.needsContinuation)) return true
            assistantMessageID = SessionMessage.ID.create()
          }),
          EmptyResponse: Effect.fnUntraced(function* () {
            yield* continueEmptyResponse(sessionID)
            assistantMessageID = SessionMessage.ID.create()
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            mediaLimits.clearSession(sessionID)
            yield* afterCompaction
            assistantMessageID = SessionMessage.ID.create()
            compactedSinceStep = true
            retry.decide.changed()
          }),
          Asked: Effect.fnUntraced(function* () {
            yield* afterCompaction
            assistantMessageID = SessionMessage.ID.create()
            retry.decide.changed()
          }),
          TrimMedia: Effect.fnUntraced(function* () {
            mediaRecoveries--
          }),
          RequireSignature: Effect.fnUntraced(function* () {
            recoverSignature = false
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
          }),
        })
        if (completed !== undefined) return completed
      }
    })

    /** The unsettled tool calls of a step whose reply streamed before a restart; undefined once it settled. */
    const unsettled = Effect.fnUntraced(function* (
      rest: SessionContinuity.ToolsRest,
      checkpoints: SessionContinuity.Restored["tools"] = new Map(),
    ) {
      const message = (yield* store.message(rest.assistantMessageID))?.message
      if (message?.type !== "assistant" || message.time.completed !== undefined) return undefined
      return {
        rest,
        calls: message.content.flatMap((part) => {
          if (part.type !== "tool" || (part.state.status !== "running" && part.state.status !== "streaming")) return []
          const checkpoint = checkpoints.get(part.id)
          return [
            {
              id: part.id,
              name: part.name,
              input: part.state.status === "running" ? part.state.input : {},
              called: part.state.status === "running",
              executed: part.executed === true,
              ...(checkpoint ? { checkpoint } : {}),
            },
          ]
        }),
      } satisfies SessionStep.Resume
    })

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "compaction"),
            // openforge: this runs before a prompt is stored, and a long chat has hundreds of summaries.
            gt(SessionMessageTable.seq, SessionHistory.settledThrough(sessionID)),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      for (const row of rows) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: message.reason,
          inputID: message.id,
          error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
        })
      }
    })

    const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* SessionHistory.incompleteAssistants(db, sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
          const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
          const childID =
            tool.name === "subagent" && typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID: message.id,
            id: tool.id,
            error: {
              type: "aborted",
              message: `Tool execution interrupted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
            },
            ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
            executed: tool.executed === true,
          })
        }
        yield* settleAssistant(sessionID, message.id)
      }
    })

    /**
     * openforge: a chat whose agent this folder has no role for can't run here, and a move is its way out: the newest
     * pending move applies, whatever was queued before it, and the older ones are spent. Without one it fails as before.
     */
    const escape = (error: AgentNotFoundError) =>
      inbox
        .serialized(
          error.sessionID,
          Effect.gen(function* () {
            const moves = yield* SessionInbox.moves(db, error.sessionID)
            const move = moves.at(-1)
            if (!move) return false
            yield* modelTransport.close(error.sessionID)
            yield* bus.publishAll([
              [SessionEvent.InboxDelivered, { sessionID: error.sessionID, inboxID: move.id }],
              ...moves
                .slice(0, -1)
                .map(
                  (item) => [SessionEvent.InboxCancelled, { sessionID: error.sessionID, inboxID: item.id }] as const,
                ),
              [SessionEvent.Moved, { sessionID: error.sessionID, ...move.payload }],
            ])
            return true
          }),
        )
        .pipe(
          Effect.flatMap((moved) =>
            moved ? Effect.succeed(DrainResult.Moved({ at: { _tag: "Fresh", forced: false } })) : Effect.fail(error),
          ),
        )

    return Service.of({
      drain: (input) =>
        drain(input).pipe(
          Effect.catchTag("Session.AgentNotFoundError", escape),
          Effect.annotateSpans("session.id", input.sessionID),
          // openforge (task 22prhtnc2hy0): the turn's steps read again only what changed since the one before.
          (turn) => SessionKept.during(db, input.sessionID, turn),
          Effect.ensuring(Effect.sync(() => PromptTimes.ended(input.sessionID))),
        ),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Environment.node,
    Flag.node,
    LocationLifecycle.node,
    Environments.node,
    aiClient,
    SessionContext.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionInbox.node,
    SessionCompaction.node,
    Plugin.node,
    PluginHooks.node,
    Job.node,
    SessionTitle.node,
    MediaLimit.node,
    ThinkingSignature.node,
    Snapshot.node,
    ServerHandoff.node,
    CodeModeRepl.node,
    ToolOutput.node,
    Database.node,
    KV.node,
    SessionContinuity.node,
    MemoryStart.node,
    PacerEndpoint.node,
    PacerNews.node,
    PacerQuestions.node,
    SessionQuestions.node,
    SessionHomeRefresh.node,
  ],
})
