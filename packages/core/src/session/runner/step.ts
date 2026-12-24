export * as SessionStep from "./step.js"

import { AI, AIError, StreamEvent, type LLMRequest, type ToolCall } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import { Cause, Clock, Context, Data, Deferred, Effect, Exit, Fiber, Option, Stream } from "effect"
import { SessionError } from "@opencode/schema/session-error"
import { Bus } from "../../bus.js"
import { CodeModeTool } from "../../codemode/tool.js"
import { SessionContinuity } from "../../continuity.js"
import { StoredCommit } from "../../event/stored-commit.js"
import { Snapshot } from "../../snapshot.js"
import { PacerAnswers } from "../../pacer/answers.js"
import { PacerLinks } from "../../pacer/links.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { StepFailedError } from "../error.js"
import { SessionEvent } from "../event.js"
import { SessionStoreCommits } from "../store-commits.js"
import { SessionMessage } from "../message.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionSchema } from "../schema.js"
import { legacyNames, toSessionError } from "../to-session-error.js"
import { SessionThinkingRoute } from "../thinking-route.js"
import { SessionUsage } from "../usage.js"
import type { TokenUsage } from "@opencode/schema/token-usage"
import { SessionRunnerModel } from "./model.js"
import { createStreamEventPublisher } from "./publish-stream-event.js"
import { SessionRunnerRetry } from "./retry.js"

export type Outcome = Data.TaggedEnum<{
  /** `tokens`: what the step used, when the provider told. */
  Completed: { readonly needsContinuation: boolean; readonly tokens?: TokenUsage.Info }
  Retry: {
    readonly error: SessionError.Error
    readonly decision: SessionRunnerRetry.Decision
    readonly freshAssistant?: boolean
  }
  RecoverFull: {}
  Compacted: {}
  /**
   * The provider asked to compact the chat first, before it moves it or for a cold chat's next step, and the runner
   * answered; or it refused a tool message, and the chat records its start anew. The runner sends the step again.
   */
  Asked: {}
  TrimMedia: {}
  RequireSignature: {}
  OutputLimit: { readonly needsContinuation: boolean }
  EmptyResponse: {}
}>
export const Outcome = Data.taggedEnum<Outcome>()

interface Input {
  readonly isLocationClosed: () => boolean
  /** Why the execution is being interrupted, once it is: `"user"` when someone stopped it. */
  readonly interruption?: () => "user" | "shutdown" | undefined
  /** Records that the step is about to stop the execution itself, so it settles as that stop rather than teardown. */
  readonly stopReason?: (reason: "user") => Effect.Effect<void>
  /** Whether a daemon ticket or, with `full_codemode`, a Code Mode handoff is in flight. */
  readonly handoffPrepared?: () => boolean
  readonly sessionID: SessionSchema.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly prepared: Omit<SessionModelRequest.Prepared, "event">
  /** openforge: until something of the step shows, screens hear that it thinks. */
  readonly thinksUnseen?: boolean
  /** Whether the thinking of the model's route is late (`SessionThinkingRoute`); undefined when not known yet. */
  readonly lateThinking?: boolean
  /** Told how the step's first reasoning came, if any did, and the reasoning tokens its usage counted. */
  readonly sawThinking?: (tokens: number, came: SessionThinkingRoute.Came | undefined) => Effect.Effect<void>
  /** Set when this attempt runs because an earlier one in the step scheduled a retry. */
  readonly retryAttempt?: number
  readonly retry: (
    cause: AIError,
    error: SessionError.Error,
    retry: boolean,
  ) => Effect.Effect<{ readonly retry: false } | SessionRunnerRetry.Decision>
  readonly recoverContinuation: boolean
  /** A tool whose successful call ends this turn without another model step. */
  readonly endsTurnTool?: string
  /** Final step of the agent's step allowance: refuse other tool calls and end the turn. */
  readonly lastStep?: boolean
  /** The runner owns compaction policy; the attempt invokes it only before durable output. */
  readonly recoverOverflow: Effect.Effect<boolean>
  /** Tightens learned media bounds after a media-limit or payload-too-large rejection before durable output. */
  readonly recoverMedia?: (failure: AIError, request: LLMRequest) => Effect.Effect<boolean>
  /** Records that the route rejects empty thinking signatures, so the retry drops unsigned thinking. */
  readonly recoverSignature: Effect.Effect<boolean>
  /**
   * Answers CLIProxyPacer's ask to compact first (before a move, or a cold chat's next step), only before durable
   * output. Absent, or false once the runner stops answering: the refusal then shows, without a retry.
   */
  readonly recoverAsk?: (ask: PacerAnswers.CompactAsk) => Effect.Effect<boolean>
  /** The logical step, recorded with the step's checkpoint so a restart continues the turn's count. */
  readonly step: number
  /** Finishes a step whose reply streamed before a restart, instead of calling the model. */
  readonly resume?: Resume
}

export interface Resume {
  readonly rest: SessionContinuity.ToolsRest
  /** The step's tool calls that had not settled. */
  readonly calls: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly input: Record<string, unknown>
    readonly called: boolean
    readonly executed: boolean
    /** Present when the call waited in a way that survives a stop; others failed with the process. */
    readonly checkpoint?: SessionContinuity.Checkpoint
  }>
}

const TOOLS_INTERRUPTED = { type: "aborted", message: "Tool execution interrupted" } as const
const STEP_INTERRUPTED = { type: "aborted", message: "Step interrupted" } as const
const RESULT_MISSING = { type: "tool.result-missing", message: "Provider did not return a tool result" } as const

/** Captures Location-scoped dependencies without introducing another service or execution loop. */
export const make = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const continuity = yield* SessionContinuity.Service
  const llm = yield* AI.Service
  const snapshots = yield* Snapshot.Service
  const toolOutput = yield* ToolOutput.Service

  const attempt = Effect.fn("SessionStep.attempt")(function* (input: Input) {
    const resume = input.resume
    const activity = yield* SessionContinuity.Current
    activity?.attempt()
    // The start snapshot only has to exist before local tools run, which cannot happen before Step.Started,
    // so it is captured while the provider request is in flight instead of delaying it.
    const pendingStartSnapshot = yield* (resume ? Effect.succeed(resume.rest.snapshot) : snapshots.capture()).pipe(
      Effect.forkScoped,
    )
    const started = yield* Clock.currentTimeMillis
    let firstOutputAt: number | undefined
    const modelAttributes = {
      "gen_ai.provider.name": input.model.ref.providerID,
      "gen_ai.request.model": input.model.ref.id,
    }
    yield* Effect.annotateCurrentSpan({
      ...modelAttributes,
      "gen_ai.agent.name": input.agent,
      ...(input.retryAttempt === undefined ? {} : { "opencode.retry.attempt": input.retryAttempt }),
    })
    const metadataKey = input.model.model.api.metadataKey ?? input.model.model.provider
    const publisher = createStreamEventPublisher(bus, {
      gathers: true,
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      agent: input.agent,
      model: input.model.ref,
      credentialID: input.model.credentialID,
      metadataKey,
      pendingSnapshot: Fiber.join(pendingStartSnapshot),
      started,
      proxyRequestID: input.prepared.proxyRequestID,
      ...(input.prepared.responded ? { responded: input.prepared.responded } : {}),
      ...(input.prepared.reached ? { reached: input.prepared.reached } : {}),
      ...(input.lateThinking === undefined ? {} : { lateThinking: input.lateThinking }),
      ...(input.sawThinking ? { sawThinking: input.sawThinking } : {}),
      ...(resume
        ? {
            resume: {
              tools: resume.calls.map((call) => ({
                id: call.id,
                name: call.name,
                called: call.called,
                providerExecuted: call.executed,
              })),
              finish: { ...resume.rest.finish, usage: resume.rest.finish.usage },
            },
          }
        : {}),
    })
    // openforge: such a step has no message for its first seconds of thinking, or for all of it; screens hear that it
    // thinks as its request goes.
    if (input.thinksUnseen && !resume) {
      input.prepared.sending?.((since) =>
        Effect.suspend(() => {
          SessionThinkingRoute.begin(input.sessionID, input.assistantMessageID, since)
          return bus.publish(SessionEvent.Step.Thinking, {
            sessionID: input.sessionID,
            assistantMessageID: input.assistantMessageID,
            since,
          })
        }).pipe(Effect.asVoid),
      )
    }
    const stopsThinking = Effect.suspend(() =>
      SessionThinkingRoute.end(input.sessionID, input.assistantMessageID)
        ? bus.publish(SessionEvent.Step.Thinking, {
            sessionID: input.sessionID,
            assistantMessageID: input.assistantMessageID,
          })
        : Effect.void,
    )
    let endsTurn = false
    const toolRuns: Array<{
      readonly call: ToolCall
      readonly fiber: Fiber.Fiber<void, SessionModelRequest.InteractionError>
      readonly cancel: Cancel
    }> = []
    const interruptTools = Effect.suspend(() => Fiber.interruptAll(toolRuns.map((run) => run.fiber)))
    // A user's stop asks each tool awaiting `cancel` to stop and settle its own call, and interrupts every other
    // tool. A tool that does not settle in time is interrupted too. Teardown interrupts every tool.
    const stopTools = Effect.suspend(() => {
      // A reloaded Location still serves the steps that borrow it, so its tools can stop on their own too.
      const user = input.interruption?.() === "user"
      const immediate = toolRuns.flatMap((run) => (user && run.cancel.trigger() ? [] : [run.fiber]))
      return Fiber.interruptAll(immediate).pipe(
        Effect.andThen(Fiber.awaitAll(toolRuns.map((run) => run.fiber)).pipe(Effect.timeoutOption(COOPERATIVE_STOP))),
        Effect.flatMap((settled) => (Option.isSome(settled) ? Effect.void : interruptTools)),
      )
    })
    // A daemon ticket, or with full_codemode a planned Code Mode handoff that issued no ticket: either leaves the
    // interrupted step as a crash would for the next server to settle.
    const handingOff = () => input.handoffPrepared?.() === true
    const executeTool = (call: ToolCall, cancel: Cancel) => {
      if (input.lastStep && call.name !== input.endsTurnTool)
        return new Tool.Error({ message: "Tools are disabled on the last step." })
      return input.prepared.executeTool({
        sessionID: input.sessionID,
        agent: input.agent,
        messageID: input.assistantMessageID,
        call,
        progress: (update) => publisher.progress(call.id, update),
        cancel: cancel.effect,
      })
    }
    // Registered before the fiber forks, so a pause never sees the step resting while a call is about to start.
    const startTool = (call: ToolCall, checkpoint?: SessionContinuity.Checkpoint) =>
      Effect.gen(function* () {
        const entry = activity?.register({
          id: call.id,
          name: call.name,
          messageID: input.assistantMessageID,
          // Code Mode runs other tools, so a wait inside it cannot rerun the call from its beginning.
          survives: call.name !== CodeModeTool.name,
          ...(checkpoint ? { rerun: true, resume: checkpoint.data } : {}),
        })
        const cancel = makeCancel()
        const execute = executeTool(call, cancel)
        // openforge: after the cut to size, which would drop it from the end of a long result.
        const link = PacerLinks.note(input.model.ref.providerID, call.name, call.input)
        toolRuns.push({
          call,
          cancel,
          fiber: yield* Effect.uninterruptibleMask((restore) =>
            restore(activity && entry ? continuity.tool(activity, entry, execute) : execute).pipe(
              Effect.flatMap(toolOutput.truncate),
              Effect.flatMap((outcome) => {
                if (input.endsTurnTool !== undefined && call.name === input.endsTurnTool) endsTurn = true
                return publisher.toolExecution(
                  call.id,
                  call.name,
                  link ? { ...outcome, content: [...outcome.content, { type: "text", text: link }] } : outcome,
                )
              }),
              Effect.catchTag("Tool.Error", (error) =>
                Effect.gen(function* () {
                  const failure = toSessionError(error)
                  const message = yield* ToolOutput.truncateText(toolOutput, failure.message)
                  yield* publisher.failTool(
                    call.id,
                    { ...failure, message: link ? `${message}\n\n${link}` : message },
                    error.metadata,
                  )
                }),
              ),
            ),
          ).pipe(Effect.forkScoped),
        })
      })

    // Provider and tool fibers retain per-source order without a shared writer queue.
    // A local execution starts only after its Tool.Called publication completes.
    // Read to the end, not just the finish event, so the next request can reuse this response.
    // The span covers only the provider stream, so model time separates from tools, which run in this consumer.
    const providerStream = llm
      .stream(input.prepared.request, { ...input.prepared.options, told: publisher.tellUsage })
      .pipe(
        Stream.provideContext(input.prepared.context ?? Context.empty()),
        Stream.withSpan("LLM.stream", { attributes: modelAttributes }),
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (publisher.providerFailed()) return
            // Wait here, where cancellation still works, rather than inside the uninterruptible publish.
            if (!publisher.hasStarted()) yield* Fiber.join(pendingStartSnapshot)
            yield* publisher.publish(event)
            if (publisher.hasStarted()) SessionThinkingRoute.end(input.sessionID, input.assistantMessageID)
            if (firstOutputAt === undefined && publisher.outputStarted()) firstOutputAt = yield* Clock.currentTimeMillis
            if (event.type !== "tool-call" || event.providerExecuted) return
            yield* startTool(event)
          }),
        ),
        Effect.ensuring(publisher.flush()),
        // openforge: over with the answer, not with the step: what follows it here can take a whole compaction.
        Effect.ensuring(stopsThinking),
      )
    // Calls without a checkpoint were running when the process ended and cannot be continued.
    const resumeTools = (calls: Resume["calls"]) =>
      Effect.forEach(
        calls.filter((call) => call.called && !call.executed),
        (call) =>
          call.checkpoint
            ? startTool(StreamEvent.toolCall({ id: call.id, name: call.name, input: call.input }), call.checkpoint)
            : publisher.failTool(call.id, TOOLS_INTERRUPTED),
        { discard: true },
      )
    let checkpointed = resume !== undefined
    let rest = resume?.rest
    const settled = (): Bus.PublishOptions | undefined =>
      checkpointed
        ? {
            commit: StoredCommit.make([SessionStoreCommits.clearStep(input.sessionID, input.assistantMessageID)], () =>
              continuity.clearStep(input.sessionID, input.assistantMessageID),
            ),
          }
        : undefined

    // Keep the final tool and Step events uninterruptible, even when the work itself is cancelled.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const stream = yield* restore(resume ? resumeTools(resume.calls) : providerStream).pipe(Effect.exit)
        const streamFailure = Option.getOrUndefined(Exit.findErrorOption(stream))
        const streamDefect =
          Exit.isFailure(stream) && Cause.hasDies(stream.cause) ? Cause.squash(stream.cause) : undefined
        const streamInterrupted = Exit.hasInterrupts(stream)
        // Cancelled before the start snapshot existed: record nothing, as when the capture preceded the request.
        if (
          Exit.isFailure(stream) &&
          streamInterrupted &&
          !publisher.hasStarted() &&
          !pendingStartSnapshot.pollUnsafe()
        )
          return yield* Effect.failCause(stream.cause)
        if (!resume && publisher.hasStarted()) {
          const streamed = publisher.record()
          const finish = streamed.finish
          // A reply with local tool calls records how to finish its step, so a restart continues the calls.
          checkpointed = !streamInterrupted && streamed.needsContinuation && finish !== undefined
          const snapshot = yield* Fiber.join(pendingStartSnapshot)
          const saved =
            checkpointed && finish
              ? {
                  kind: "tools" as const,
                  step: input.step,
                  assistantMessageID: input.assistantMessageID,
                  ...(snapshot === undefined ? {} : { snapshot }),
                  finish,
                }
              : undefined
          rest = saved
          yield* publisher.streamed(
            saved
              ? {
                  commit: StoredCommit.make(
                    [SessionStoreCommits.rest(input.sessionID, SessionContinuity.encodeRest(saved))],
                    () => continuity.save(input.sessionID, saved),
                  ),
                }
              : undefined,
          )
        }
        activity?.endStream()
        if (streamInterrupted) yield* stopTools
        const fibers = toolRuns.map((run) => run.fiber)
        // Waiting for every tool hides a failure behind a sibling that keeps running, so a decline would leave the
        // step waiting for that sibling instead of stopping it. Watch for the first failure and stop the rest. During a
        // handoff an interrupt-only exit is not a failure: a tool that already saved its work ends that way, and
        // stopping its siblings would take them down mid-save. Outside one, it fails the step as it always has.
        const joined =
          fibers.length === 0
            ? yield* restore(Effect.succeed<Array<Exit.Exit<void, SessionModelRequest.InteractionError>>>([])).pipe(
                Effect.exit,
              )
            : yield* restore(
                Effect.raceAll([
                  Fiber.awaitAll(fibers),
                  Effect.raceAll(
                    fibers.map((fiber) =>
                      Fiber.await(fiber).pipe(
                        Effect.flatMap((exit) =>
                          Exit.isFailure(exit) &&
                          !continuity.stopping() &&
                          !(handingOff() && Cause.hasInterruptsOnly(exit.cause))
                            ? Effect.void
                            : Effect.never,
                        ),
                      ),
                    ),
                  ).pipe(Effect.andThen(stopTools), Effect.andThen(Fiber.awaitAll(fibers))),
                ]),
              ).pipe(Effect.exit)
        if (Exit.isFailure(joined) && checkpointed && continuity.stopping()) {
          // The process is stopping: calls waiting or not yet started stay open for the next process, which
          // finishes this step. Calls cut off mid-run fail as before.
          // During a handoff a script's call stays open too: the next process takes its saved run over, or ends the call.
          const kept = new Set([
            ...(activity?.kept() ?? []),
            ...(handingOff() ? toolRuns.filter((run) => run.call.name === "execute").map((run) => run.call.id) : []),
          ])
          yield* interruptTools
          yield* publisher.failUnsettledTools(TOOLS_INTERRUPTED, "all", kept)
          return yield* Effect.failCause(joined.cause)
        }
        if (!streamInterrupted && Exit.isFailure(joined) && fibers.length > 0) yield* stopTools
        // Read each tool's exit once all have ended, so what they raised while stopping (a decline, a defect) counts.
        const exits = fibers.length === 0 ? [] : Exit.isSuccess(joined) ? joined.value : yield* Fiber.awaitAll(fibers)
        const tools = classifyToolExits(exits, toolRuns, Exit.hasInterrupts(joined), input.isLocationClosed())
        // A server handing its process daemon or Code Mode scripts over leaves the step as a crash would: unsettled
        // calls and no step end. The next server settles them when the Session resumes, and takes over the shell
        // commands still running for them. Any other interrupt settles the calls here.
        if (
          (streamInterrupted || tools.interrupted) &&
          tools.interactions.length === 0 &&
          input.interruption?.() !== "user" &&
          handingOff()
        )
          return yield* Effect.interrupt
        // openforge: told before the calls settle, since a service that ends before the step's end is stored would
        // otherwise leave a step the next one goes on with.
        if (
          rest &&
          (tools.interactions.length > 0
            ? tools.interactions.some((interaction) => interaction.user)
            : tools.interrupted && input.interruption?.() === "user")
        )
          yield* continuity.save(input.sessionID, { ...rest, ended: true })

        const recorded = publisher.record()
        if (
          !recorded.outputStarted &&
          streamFailure instanceof AIError &&
          (streamFailure.reason._tag === "MediaLimit" || streamFailure.reason._tag === "PayloadTooLarge") &&
          input.recoverMedia !== undefined &&
          (yield* restore(input.recoverMedia(streamFailure, input.prepared.request)))
        ) {
          yield* Effect.logWarning("provider rejected request media; trimming older media and retrying", {
            sessionID: input.sessionID,
            model: input.model.ref,
            kind: legacyNames(streamFailure.reason).kind,
            message: streamFailure.message,
          })
          return Outcome.TrimMedia()
        }

        if (
          !recorded.outputStarted &&
          streamFailure instanceof AIError &&
          (streamFailure.reason._tag === "ContextOverflow" || streamFailure.reason._tag === "PayloadTooLarge") &&
          (yield* restore(input.recoverOverflow))
        ) {
          yield* Effect.logWarning("provider rejected the request as too long; compacting", {
            sessionID: input.sessionID,
            model: input.model.ref,
            kind: legacyNames(streamFailure.reason).kind,
            message: streamFailure?.message,
          })
          return Outcome.Compacted()
        }

        const ask = recorded.outputStarted ? undefined : PacerAnswers.compactAsk(input.model.ref, streamFailure)
        if (ask && input.recoverAsk && (yield* restore(input.recoverAsk(ask)))) {
          yield* Effect.logInfo(
            ask.reason === "cold"
              ? "CLIProxyPacer asked to compact the cold chat first; answered"
              : "CLIProxyPacer asked to compact before it moves the chat; answered",
            { sessionID: input.sessionID, model: input.model.ref },
          )
          return Outcome.Asked()
        }

        if (
          !recorded.outputStarted &&
          !PacerAnswers.refused(input.model.ref, streamFailure) &&
          (yield* input.prepared.toolsRefused?.(streamFailure) ?? Effect.succeed(false))
        ) {
          yield* Effect.logWarning(
            "provider refused a tool message; the chat's start is recorded anew with its tools",
            {
              sessionID: input.sessionID,
              model: input.model.ref,
              message: streamFailure?.message,
            },
          )
          return Outcome.Asked()
        }

        if (
          !recorded.outputStarted &&
          streamFailure instanceof AIError &&
          streamFailure.reason._tag === "InvalidReasoning" &&
          sendsEmptySignature(input.prepared.request, metadataKey) &&
          (yield* restore(input.recoverSignature))
        ) {
          yield* Effect.logWarning("provider rejected thinking with an empty signature; requiring signatures", {
            sessionID: input.sessionID,
            provider: input.model.ref.providerID,
            model: input.model.ref.id,
          })
          return Outcome.RequireSignature()
        }
        const contentFiltered =
          Exit.isSuccess(stream) && recorded.finish?.finish === "content-filter" ? recorded.failure : undefined
        const unknownFinish =
          Exit.isSuccess(stream) && recorded.finish?.finish === "unknown"
            ? new AIError({
                reason: new AIError.Provider({
                  message: "The provider response ended with an unknown finish reason.",
                  problem: "incomplete-stream",
                }),
              })
            : undefined
        const contentFilterFailure = contentFiltered
          ? new AIError({ reason: new AIError.ContentFilter({ message: contentFiltered.message }) })
          : undefined
        const llmFailure =
          (streamFailure instanceof AIError ? streamFailure : undefined) ?? unknownFinish ?? contentFilterFailure
        // A refused prompt is a cold point: the next step records the start as it is then.
        if (input.prepared.refused && PacerAnswers.refused(input.model.ref, streamFailure))
          yield* input.prepared.refused
        const llmError =
          contentFiltered ??
          (llmFailure && !recorded.providerFailed ? toSessionError(llmFailure) : undefined) ??
          // The publisher dies on an invariant violation in provider data, such as a repeated tool call id.
          // Settle the assistant and its tools with that defect before the cause leaves the step.
          (streamDefect !== undefined && recorded.outputStarted ? toSessionError(streamDefect) : undefined)
        const tokens = recorded.usage
        yield* Effect.annotateCurrentSpan({
          ...(firstOutputAt === undefined ? {} : { "opencode.llm.first_output_ms": firstOutputAt - started }),
          ...(recorded.finish === undefined ? {} : { "gen_ai.response.finish_reasons": [recorded.finish.finish] }),
          ...(tokens?.inputTokens === undefined ? {} : { "gen_ai.usage.input_tokens": tokens.inputTokens }),
          ...(tokens?.outputTokens === undefined ? {} : { "gen_ai.usage.output_tokens": tokens.outputTokens }),
          ...(tokens?.cacheReadInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_read.input_tokens": tokens.cacheReadInputTokens }),
          ...(tokens?.cacheWriteInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_creation.input_tokens": tokens.cacheWriteInputTokens }),
          ...(llmFailure === undefined ? {} : { "error.type": legacyNames(llmFailure.reason).tag }),
        })
        if (
          input.recoverContinuation &&
          llmFailure?.reason._tag === "Network" &&
          (llmFailure.reason.recovery === "retry-full" || llmFailure.reason.recovery === "rotate-and-retry-full") &&
          !recorded.outputStarted
        )
          return Outcome.RecoverFull()
        const retry =
          llmFailure &&
          llmError &&
          llmFailure.reason._tag !== "ContextOverflow" &&
          llmFailure.reason._tag !== "PayloadTooLarge" &&
          llmFailure.reason._tag !== "MediaLimit"
            ? yield* restore(
                input.retry(
                  llmFailure,
                  llmError,
                  // An ask the runner no longer answers would come back the same, so it shows instead.
                  ask === undefined &&
                    (llmFailure.isRetryable || (recorded.outputStarted && isInterruptedStream(llmFailure))),
                ),
              )
            : undefined
        if (llmError && retry?.retry && !recorded.outputStarted) {
          // Retry state projects onto the existing assistant, even before it has produced output.
          yield* publisher.startAssistant()
          return Outcome.Retry({ error: llmError, decision: retry })
        }
        if (llmError) yield* publisher.failAssistant(llmError)

        for (const interaction of tools.interactions)
          yield* publisher.failTool(interaction.call.id, {
            type: "aborted",
            message: interaction.message,
          })
        const interrupted = tools.interactions.length > 0 || streamInterrupted || tools.interrupted
        const toolFailure = interrupted
          ? TOOLS_INTERRUPTED
          : tools.failure !== undefined
            ? toSessionError(Cause.squash(tools.failure))
            : recorded.providerFailed
              ? TOOLS_INTERRUPTED
              : undefined
        if (toolFailure) yield* publisher.failUnsettledTools(toolFailure)
        if (interrupted) yield* publisher.failAssistant(STEP_INTERRUPTED)

        // Parsers may leave unfinished calls without an execution event. Skip when the provider already
        // failed the step (e.g. content-filter, which also sets llmError), since tools were settled above.
        if (!recorded.providerFailed && (llmError || Exit.isSuccess(stream))) {
          const missing = yield* publisher.failUnsettledTools(RESULT_MISSING, "hosted")
          if (missing && !llmError && !recorded.finish) yield* publisher.failAssistant(RESULT_MISSING)
          yield* publisher.failIncompleteTools()
        }

        const record = publisher.record()
        if (record.finish || record.failure) {
          const startSnapshot = yield* Fiber.join(pendingStartSnapshot)
          const snapshot = yield* snapshots.capture()
          const files =
            startSnapshot && snapshot
              ? startSnapshot === snapshot
                ? []
                : yield* snapshots
                    .files({ from: startSnapshot, to: snapshot })
                    .pipe(Effect.orElseSucceed(() => undefined))
              : undefined
          const usage = record.finish || record.usage ? SessionUsage.record(record.usage, input.model.cost) : undefined
          if (usage) yield* Effect.annotateCurrentSpan("opencode.usage.cost_usd", usage.cost)
          if (record.failure) yield* publisher.publishStepFailure({ ...usage, snapshot, files }, settled())
          if (record.finish && usage && !record.failure)
            yield* bus.publish(
              SessionEvent.Step.Ended,
              {
                sessionID: input.sessionID,
                assistantMessageID: yield* publisher.startAssistant(),
                finish: record.finish.finish,
                rawFinish: record.finish.rawFinish,
                native: record.finish.native,
                ...usage,
                snapshot,
                files,
              },
              settled(),
            )
        }

        if (llmError && retry?.retry && tools.interactions.length === 0 && !tools.interrupted)
          return Outcome.Retry({ error: llmError, decision: retry, freshAssistant: true })

        if (Exit.isFailure(stream)) return yield* Effect.failCause(stream.cause)
        if (tools.interactions.length > 0) {
          // A user rejection still stops the session if a sibling was cancelled by a reload.
          if (tools.interactions.some((interaction) => interaction.user)) {
            if (input.stopReason) yield* input.stopReason("user")
            return yield* Effect.interrupt
          }
          // Only a closed Location hands off to a new one. Otherwise keep the claim for restart.
          if (input.isLocationClosed()) return Outcome.Completed({ needsContinuation: true })
          return yield* Effect.interrupt
        }
        if (tools.interrupted && tools.failure) return yield* Effect.failCause(tools.failure)
        if (tools.interrupted && Exit.isFailure(joined)) return yield* Effect.failCause(joined.cause)
        if (record.failure) return yield* new StepFailedError({ error: record.failure })
        // openforge: a step taken up again had calls, though the restart may have settled them all before it (`resume`
        // names only the open ones): the model still has to read them.
        // A turn the person ended with this step stays ended.
        if (resume?.rest.ended) return Outcome.Completed({ needsContinuation: false })
        const needsContinuation = !endsTurn && !input.lastStep && (record.needsContinuation || resume !== undefined)
        if (record.finish?.finish === "length") return Outcome.OutputLimit({ needsContinuation })
        if (!resume && record.finish?.finish === "stop" && !record.hasVisibleOutput) return Outcome.EmptyResponse()
        return Outcome.Completed({
          needsContinuation,
          ...(record.finish?.usage ? { tokens: SessionUsage.tokens(record.finish.usage) } : {}),
        })
      }),
    )
  }, Effect.scoped)

  return { attempt }
})

function classifyInteraction(error: SessionModelRequest.InteractionError, closed: boolean) {
  if (error._tag === "Permission.DeclinedError") return { user: true, message: "The user declined this tool call" }
  if (error._tag === "Permission.CancelledError") return { user: false, message: error.message }
  // Questions use the same error for a dismissal and for a form closed by shutdown.
  if (closed) return { user: false, message: "Interaction cancelled because the location shut down" }
  return { user: true, message: error.message }
}

// Thinking the route streamed with an empty signature goes back the same way unless config requires signatures.
const sendsEmptySignature = (request: LLMRequest, key: string) =>
  request.model.compatibility?.requireSignature === undefined &&
  request.messages.some(
    (message) =>
      message.role === "assistant" &&
      message.content.some(
        (part) => part.type === "reasoning" && part.text.trim() !== "" && part.native?.[key]?.signature === "",
      ),
  )

const isInterruptedStream = (failure: AIError) => {
  if (failure.reason._tag === "Provider") return failure.reason.problem === "incomplete-stream"
  if (failure.reason._tag === "Network" || failure.reason._tag === "Timeout") return failure.reason.operation === "read"
  return false
}

/** Tool.Error settles in each fiber; only interaction errors remain in the typed error channel. */
const classifyToolExits = (
  exits: ReadonlyArray<Exit.Exit<void, SessionModelRequest.InteractionError>>,
  runs: ReadonlyArray<{ readonly call: ToolCall }>,
  // The step was interrupted while it waited for its tools.
  interruptedWhileWaiting: boolean,
  closed: boolean,
) => {
  const interactions = exits.flatMap((exit, index) =>
    Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [{ call: runs[index].call, ...classifyInteraction(reason.error, closed) }] : [],
        )
      : [],
  )
  const causes = exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []))
  const failure = causes
    .flatMap((cause) => {
      if (Cause.hasInterrupts(cause)) return []
      const reasons = cause.reasons.filter(Cause.isDieReason)
      return reasons.length > 0 ? [Cause.fromReasons<never>(reasons)] : []
    })
    .at(0)
  return { interrupted: interruptedWhileWaiting || causes.some(Cause.hasInterrupts), interactions, failure }
}

// How long a user's stop waits for the tools it asked to stop before interrupting them.
const COOPERATIVE_STOP = "5 seconds"

type Cancel = ReturnType<typeof makeCancel>

/**
 * A tool call's `cancel`. `trigger` completes it, and reports whether the tool was awaiting it, so would stop on its
 * own; a tool that was not is interrupted instead.
 */
export const makeCancel = () => {
  let listeners = 0
  let cancelled = false
  const gate = Deferred.makeUnsafe<void>()
  return {
    effect: Effect.suspend(() => {
      if (cancelled) return Effect.void
      listeners++
      return Deferred.await(gate).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            listeners--
          }),
        ),
      )
    }),
    trigger: () => {
      cancelled = true
      if (listeners === 0) return false
      Deferred.doneUnsafe(gate, Exit.void)
      return true
    },
  }
}
