import { type StreamEvent, type NativeMetadata, type ToolResultValue } from "@opencode/ai/effect"
import { isRecord } from "@opencode/util/record"
import type { Agent } from "@opencode/schema/agent"
import type { Credential } from "@opencode/schema/credential"
import type { Event } from "@opencode/schema/event"
import type { Model } from "@opencode/schema/model"
import type { RelativePath } from "@opencode/schema/schema"
import type { Snapshot } from "@opencode/schema/snapshot"
import type { TokenUsage } from "@opencode/schema/token-usage"
import { Clock, Effect, Fiber, Iterable } from "effect"
import { isReadonlyArrayNonEmpty } from "effect/Array"
import { Bus } from "../../bus.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { PromptTimes } from "../prompt-times.js"
import { SessionSchema } from "../schema.js"
import { SessionError } from "@opencode/schema/session-error"
import { Money } from "@opencode/schema/money"
import { contentFilterError } from "../to-session-error.js"
import type { Tool } from "../../tool.js"
import { AnsweredLine } from "./answered-line.js"
import { LiveText } from "./live-text.js"
import { LiveToolMetadata } from "./live-tool-metadata.js"
import { HOSTED_JSON_RESULT_KEY } from "./to-llm-message.js"
import { stringify } from "../../tool/runtime.js"
import { SessionThinkingRoute } from "../thinking-route.js"

type Input = {
  readonly sessionID: SessionSchema.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly credentialID?: Credential.ID
  readonly metadataKey: string
  /** The start snapshot, awaited before `Step.Started` so its capture can overlap the provider request. */
  readonly pendingSnapshot?: Effect.Effect<Snapshot.ID | undefined>
  readonly started: number
  readonly assistantMessageID: SessionMessage.ID
  /** The proxy's ID of the request, once its answer's headers arrived (`SessionModelRequest`'s `proxyRequestID`). */
  readonly proxyRequestID?: () => string | undefined
  /** When the step's answer began (its headers, Unix ms), where the route tells (`SessionModelRequest`'s `responded`). */
  readonly responded?: () => number | undefined
  /** When the step's request reached the model (Unix ms), where the route tells (`SessionModelRequest`'s `reached`). */
  readonly reached?: () => number | undefined
  /** Whether the thinking of the step's route is late (`SessionThinkingRoute`); undefined when not known yet. */
  readonly lateThinking?: boolean
  /** Told how the step's first reasoning came, if any did, and the reasoning tokens its usage counted. */
  readonly sawThinking?: (tokens: number, came: SessionThinkingRoute.Came | undefined) => Effect.Effect<void>
  /** Told the numbers of the open questions the reply calls answered (`AnsweredLine`); without it nothing is taken out. */
  readonly answered?: (numbers: ReadonlySet<number>) => Effect.Effect<void>
  /**
   * openforge (task hwhy5dzpn3xr): events that come together are stored together, in one transaction: one that nothing
   * waits for, such as the end of a text, is held for the next one, at most `HELD_MS`. The step then ends with `streamed`.
   */
  readonly gathers?: boolean
  /** Continues a step whose reply streamed in an earlier process: its unsettled tool calls and the provider's finish. */
  readonly resume?: {
    readonly tools: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly called: boolean
      readonly providerExecuted: boolean
    }>
    readonly finish: StepRecord["finish"]
  }
}

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : { value })

/** Provider events that carry a step's first generated token, matching how the stream counts output. */
const beginsOutput = (event: StreamEvent) =>
  event.type === "text-start" ||
  event.type === "reasoning-start" ||
  event.type === "tool-input-start" ||
  event.type === "tool-input-error" ||
  event.type === "tool-call"

/** How long an event is held for the one after it. A provider's next event nearly always came with it, or won't soon. */
const HELD_MS = 10

const INPUT_EXCERPT_LIMIT = 2048

type InputExcerpt = {
  readonly text: string
  readonly length: number
}

type InputFailureReason = "malformed" | "length" | "incomplete"

const INPUT_FAILURES = {
  malformed: {
    type: "tool.input-json",
    message:
      "The tool input could not be parsed as JSON, so the call was not executed. Reissue the call with valid JSON arguments.",
  },
  length: {
    type: "tool.input-incomplete",
    message:
      "The tool call was not executed because the output token limit (stop reason: length) was reached before you could complete the arguments. Break large payloads into smaller tool calls and reissue the call with complete arguments.",
  },
  incomplete: {
    type: "tool.input-incomplete",
    message: "Tool call arguments were not completed and were not executed. Reissue the call with complete arguments.",
  },
} satisfies Record<InputFailureReason, SessionError.Error>

/** Immutable fold of the durable facts a step's writer has recorded so far. */
export interface StepRecord {
  /** The model produced visible output this attempt, which bars transparent retries and overflow recovery. */
  readonly outputStarted: boolean
  /** The model produced non-whitespace text or at least one tool call in this step. */
  readonly hasVisibleOutput: boolean
  readonly providerFailed: boolean
  /** The step's recorded assistant failure, if any. */
  readonly failure?: SessionError.Error
  /** Present once the provider finished the step normally. */
  readonly finish?: {
    readonly finish: Extract<StreamEvent, { type: "finish" }>["reason"]
    readonly rawFinish?: string
    readonly native?: SessionMessage.Native
    readonly usage: Extract<StreamEvent, { type: "finish" }>["usage"]
  }
  /** What the step used as far as the provider told: the finish's, else what it told on the way. */
  readonly usage?: Extract<StreamEvent, { type: "finish" }>["usage"]
  readonly needsContinuation: boolean
}

/** Derives canonical model content from a provider-hosted tool result. */
type NonEmptyContent = readonly [Tool.Content, ...Tool.Content[]]

const hostedContent = (result: ToolResultValue): NonEmptyContent => {
  if (result.type === "content" && isReadonlyArrayNonEmpty(result.value)) return result.value
  if (result.type === "json") return [{ type: "text", text: JSON.stringify(result.value) ?? "null" }]
  return [{ type: "text", text: stringify(result.value) }]
}

/**
 * Persist one step without executing tools or starting a continuation step.
 *
 * Concurrency invariant: the provider loop and each owned tool fiber call these methods
 * concurrently without a lock. Two rules keep that safe, and every method must preserve
 * them. (1) Commit state marks synchronously before the first await: never a yield
 * between a check (`tool.settled`, `stepStarted`, ...) and its mark, so check-and-mark
 * stays atomic under cooperative scheduling. Provider-event publication remains
 * uninterruptible through its writes so cancellation cannot strand a mark without
 * its durable event. (2) Never require a cross-source event
 * order: each publishing fiber is sequential, so per-source order holds by construction,
 * and consumers fold by id/ordinal rather than global position.
 */
export const createStreamEventPublisher = (
  bus: Pick<Bus.Interface, "publish"> & Partial<Pick<Bus.Interface, "publishAll">>,
  input: Input,
) => {
  const deltaBatchInterval = 100
  type Held = { readonly event: Bus.PublishInput; readonly before?: () => void }
  let held: Held[] = []
  let settling = false
  const publishHeld = Effect.fnUntraced(function* (last?: Held) {
    // Taken before the first await: whoever publishes next takes what is held along, and nobody else does.
    const items = last ? [...held, last] : held
    held = []
    for (const item of items) item.before?.()
    const [first, ...rest] = items.map((item) => item.event)
    if (!first) return
    if (rest.length > 0 && bus.publishAll) return yield* bus.publishAll([first, ...rest])
    for (const [definition, data, options] of [first, ...rest]) yield* bus.publish(definition, data, options)
  })
  /** Publishes an event, with what is held before it. */
  const tell = <D extends Event.DurableDefinition>(
    definition: D,
    data: Event.Data<D>,
    options?: Bus.PublishOptions,
    before?: () => void,
  ) => publishHeld({ event: [definition, data, options] as unknown as Bus.PublishInput, before }).pipe(Effect.asVoid)
  /** Publishes an event nothing waits for: with the next one, if that comes at once. `before` runs as it is published. */
  const hold = <D extends Event.DurableDefinition>(definition: D, data: Event.Data<D>, before?: () => void) =>
    Effect.suspend(() => {
      if (!input.gathers) return tell(definition, data, undefined, before)
      held.push({ event: [definition, data] as unknown as Bus.PublishInput, before })
      return Effect.void
    })
  /** Publishes what is held once nothing came for `HELD_MS`: in real time, whatever clock a test gives the step. */
  const settle = Effect.suspend(() => {
    if (held.length === 0 || settling) return Effect.void
    settling = true
    return Effect.callback<void>((resume) => {
      const timer = setTimeout(() => resume(Effect.void), HELD_MS)
      return Effect.sync(() => clearTimeout(timer))
    }).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const items = held
          // One that fails is held again: the step's next event, or its end, meets the failure.
          return publishHeld().pipe(Effect.catchCause(() => Effect.sync(() => void (held = [...items, ...held]))))
        }).pipe(Effect.uninterruptible),
      ),
      Effect.ensuring(Effect.sync(() => void (settling = false))),
      Effect.forkChild({ startImmediately: true }),
      Effect.asVoid,
    )
  })
  type ToolState = {
    readonly name: string
    called: boolean
    settled: boolean
    providerExecuted: boolean
    progress?: Tool.Metadata
    input?: InputExcerpt
    /** Whether input deltas arrived, so a repeated start is no longer just a relay duplicate. */
    received?: boolean
    malformed?: boolean
  }
  const tools = new Map<string, ToolState>(
    input.resume?.tools.map((tool) => [
      tool.id,
      { name: tool.name, called: tool.called, settled: false, providerExecuted: tool.providerExecuted },
    ]),
  )
  const failureSnapshot = (tool: { readonly progress?: Tool.Metadata }, metadata?: Tool.Metadata) => {
    if (tool.progress === undefined) return metadata === undefined ? {} : { metadata }
    if (metadata === undefined) return { metadata: tool.progress }
    return { metadata: { ...tool.progress, ...metadata } }
  }
  const assistantMessageID = input.assistantMessageID
  let stepStarted = input.resume !== undefined
  let providerFailed = false
  let outputStarted = input.resume !== undefined
  let hasText = false
  let stepFailure: SessionError.Error | undefined
  let stepSettlement: StepRecord["finish"] = input.resume?.finish
  let toldUsage: StepRecord["usage"]
  // openforge: a reasoning part's time is the model's thinking, the same for every provider, whether its reasoning
  // streams as it thinks or comes whole once the thinking is done (a summary): it starts where the model could begin
  // thinking, at the end of the part before it, else when the step's answer began, else when its request went; it ends
  // at the reasoning's end or at the first other output, whichever comes first. A step's first reasoning that comes
  // after the fact (`SessionThinkingRoute`) was thought before any of it came: it began when the request reached the
  // model, where the route tells. On a route nothing is known of, only its end tells: a first thought that screens
  // show since its request went runs on from there (`told`), and its end puts right one that began later.
  let partEnded: number | undefined
  let shown = false
  const thinking = new Map<string, { otherOutput?: number; since: number; told: number; first: boolean }>()
  let firstReasoning: { opened: number; opening: number; ended?: number } | undefined
  const now = Clock.currentTimeMillis
  const partEnd = Effect.fnUntraced(function* () {
    partEnded = yield* now
  })
  const otherOutput = Effect.fnUntraced(function* () {
    if (thinking.size === 0) return
    const at = yield* now
    for (const open of thinking.values()) open.otherOutput ??= at
  })

  const startAssistant = Effect.fnUntraced(function* () {
    if (stepStarted) return assistantMessageID
    const snapshot = input.pendingSnapshot ? yield* input.pendingSnapshot : undefined
    // Check again after the await, so the check and the mark below never straddle a yield.
    if (stepStarted) return assistantMessageID
    stepStarted = true
    shown = SessionThinkingRoute.live(input.sessionID)?.assistantMessageID === assistantMessageID
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID: input.sessionID,
      agent: input.agent,
      model: input.model,
      credentialID: input.credentialID,
      assistantMessageID,
      snapshot,
      started: input.started,
      proxyRequestID: input.proxyRequestID?.(),
      ...(input.lateThinking ? { thinking: input.reached?.() ?? input.started } : {}),
    })
    return assistantMessageID
  })
  const currentAssistantMessageID = () =>
    stepStarted ? Effect.succeed(assistantMessageID) : Effect.die(new Error("Tool event before assistant step start"))
  const streamed = Effect.fnUntraced(function* (options?: Bus.PublishOptions) {
    yield* tell(
      SessionEvent.Step.Streamed,
      {
        sessionID: input.sessionID,
        assistantMessageID: yield* startAssistant(),
      },
      options,
    )
  })
  let firstTokenPublished = false
  const firstToken = Effect.fnUntraced(function* () {
    if (firstTokenPublished) return
    firstTokenPublished = true
    PromptTimes.words(input.sessionID, input.reached?.())
    // What begins the output follows at once, in the same event of the provider's.
    yield* hold(SessionEvent.Step.FirstToken, {
      sessionID: input.sessionID,
      assistantMessageID: yield* startAssistant(),
    })
  })
  const native = (metadata: NativeMetadata | undefined) => metadata?.[input.metadataKey]
  const fragments = (
    name: string,
    ended: (id: string, value: string, ordinal: number, native?: SessionMessage.Native) => Effect.Effect<void>,
    delta?: (id: string, value: string, ordinal: number, offset: number) => Effect.Effect<void>,
    single = false,
  ) => {
    type Fragment = {
      readonly ordinal: number
      readonly values: string[]
      pending: string
      published: number
      timer?: Fiber.Fiber<void>
      native?: SessionMessage.Native
    }
    const chunks = new Map<string, Fragment>()
    let nextOrdinal = 0
    const start = (id: string, native?: SessionMessage.Native) =>
      Effect.suspend(() => {
        if (chunks.has(id)) return Effect.die(new Error(`Duplicate ${name} start: ${id}`))
        if (single && chunks.size > 0) return Effect.die(new Error(`${name} start before end: ${id}`))
        const ordinal = nextOrdinal++
        chunks.set(id, { ordinal, values: [], pending: "", published: 0, native })
        return Effect.succeed(ordinal)
      })
    const publishDelta = Effect.fnUntraced(function* (id: string) {
      if (!delta) return undefined
      const current = chunks.get(id)
      if (!current) return yield* Effect.die(new Error(`${name} delta before start: ${id}`))
      if (!current.pending) return undefined
      const value = current.pending
      // New chunks can arrive while the timer is publishing this batch.
      current.pending = ""
      const offset = current.published
      current.published += value.length
      yield* delta(id, value, current.ordinal, offset)
      return undefined
    }, Effect.uninterruptible)
    const append = Effect.fnUntraced(function* (id: string, value: string, native?: SessionMessage.Native) {
      const current = chunks.get(id)
      if (!current) return yield* Effect.die(new Error(`${name} delta before start: ${id}`))
      current.values.push(value)
      if (delta) current.pending += value
      if (native !== undefined) current.native = { ...current.native, ...native }
      if (current.pending && !current.timer) {
        // Publish the leading chunk now, then batch the chunks that follow.
        yield* publishDelta(id)
        // Own the trailing flush in the provider fiber, even if no more chunks arrive.
        current.timer = yield* Effect.gen(function* () {
          yield* Effect.sleep(deltaBatchInterval)
          while (current.pending) {
            yield* publishDelta(id)
            yield* Effect.sleep(deltaBatchInterval)
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              current.timer = undefined
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        )
      }
      return current.ordinal
    })
    const end = Effect.fnUntraced(function* (id: string, native?: SessionMessage.Native, value?: string) {
      const current = chunks.get(id)
      if (!current) return yield* Effect.die(new Error(`${name} end before start: ${id}`))
      if (current.timer) yield* Fiber.interrupt(current.timer)
      yield* publishDelta(id)
      yield* ended(
        id,
        value ?? current.values.join(""),
        current.ordinal,
        native === undefined ? current.native : { ...current.native, ...native },
      )
      chunks.delete(id)
      return undefined
    })
    const flush = Effect.fnUntraced(function* () {
      for (const id of Array.from(chunks.keys())) yield* end(id)
    })
    /** Publish batched deltas now, keeping every fragment open. */
    const publishPending = Effect.fnUntraced(function* () {
      for (const [id, current] of Array.from(chunks)) {
        if (current.timer) yield* Fiber.interrupt(current.timer)
        yield* publishDelta(id)
      }
    })
    return { start, append, end, flush, publishPending, has: (id: string) => chunks.has(id) }
  }

  const contentFragments = (
    name: string,
    events: typeof SessionEvent.Text | typeof SessionEvent.Reasoning,
    // openforge: what a read shows of it meanwhile. It has a delta before any client does and gives way to the stored
    // text before the end is told, so a read never holds less than a client was sent.
    live?: { readonly append: (value: string) => void; readonly clear: () => void },
  ) =>
    fragments(
      name,
      (id, value, ordinal, native) =>
        Effect.gen(function* () {
          const open = events === SessionEvent.Reasoning ? thinking.get(id) : undefined
          thinking.delete(id)
          // A reasoning without streamed text came whole with its end.
          const end = yield* now
          const came = open?.first && firstReasoning ? { ...firstReasoning, ended: end } : undefined
          if (came) firstReasoning = came
          const at = input.reached?.()
          const before = came && at !== undefined && SessionThinkingRoute.already(input.lateThinking, came, at)
          const reached = before ? at : undefined
          yield* hold(
            events.Ended,
            {
              sessionID: input.sessionID,
              assistantMessageID: yield* currentAssistantMessageID(),
              ordinal,
              text: value,
              native,
              ...(open?.otherOutput === undefined ? {} : { completed: open.otherOutput }),
              ...(open === undefined || (reached === undefined && open.told === open.since)
                ? {}
                : { since: Math.min(open.since, reached ?? open.since) }),
            },
            live?.clear,
          )
        }),
      (_id, value, ordinal, offset) =>
        Effect.gen(function* () {
          yield* publishHeld()
          live?.append(value)
          yield* bus.publish(events.Delta, {
            sessionID: input.sessionID,
            assistantMessageID: yield* currentAssistantMessageID(),
            ordinal,
            ...(live ? { offset } : {}),
            delta: value,
          })
        }),
      true,
    )
  const text = contentFragments("text", SessionEvent.Text, {
    append: (value) => LiveText.append(assistantMessageID, value),
    clear: () => LiveText.clear(assistantMessageID),
  })
  const reasoning = contentFragments("reasoning", SessionEvent.Reasoning)
  /** The lines taken out of each text under way, and that text without them. */
  const answers = new Map<string, { readonly lines: ReturnType<typeof AnsweredLine.make>; kept: string }>()
  const withoutAnswers = (id: string, piece: string) => {
    if (input.answered === undefined) return piece
    const open = answers.get(id) ?? { lines: AnsweredLine.make(), kept: "" }
    answers.set(id, open)
    const kept = open.lines.add(piece)
    open.kept += kept
    return kept
  }
  const toolInput = fragments("tool input", (id, value) =>
    Effect.gen(function* () {
      const tool = tools.get(id)
      if (!tool) return yield* Effect.die(new Error(`Tool input end before start: ${id}`))
      // Keep a bounded excerpt for recovery errors; the full argument text is persisted below.
      tool.input = inputExcerpt(value)
      yield* hold(SessionEvent.Tool.Input.Ended, {
        sessionID: input.sessionID,
        assistantMessageID,
        id,
        text: value,
      })
    }),
  )

  // Deltas are batched, but block starts are not. Publishing held deltas first keeps each
  // block's content ahead of the next block, so the published order matches the model's.
  const publishPendingDeltas = Effect.fnUntraced(function* () {
    yield* text.publishPending()
    yield* reasoning.publishPending()
  })

  const flushFragments = Effect.fnUntraced(function* () {
    // A text the stream left open: what was held back of it, and what it named.
    for (const [id, open] of Array.from(answers)) {
      answers.delete(id)
      if (text.has(id)) yield* text.append(id, open.lines.end())
      const numbers = open.lines.numbers()
      if (input.answered && numbers.size > 0) yield* input.answered(numbers)
    }
    yield* text.flush()
    yield* reasoning.flush()
    yield* toolInput.flush()
  })

  const startToolInput = Effect.fnUntraced(function* (event: {
    readonly id: string
    readonly name: string
    readonly providerExecuted?: boolean
  }) {
    const open = tools.get(event.id)
    if (open) {
      if (open.name !== event.name)
        return yield* Effect.die(new Error(`Tool input name changed for ${event.id}: ${open.name} -> ${event.name}`))
      // A relay may repeat a block start before its input arrives. Ignore that duplicate so the
      // deltas that follow continue the open call; a start after input began is still an invariant error.
      if (!open.received && toolInput.has(event.id)) return open
      return yield* Effect.die(new Error(`Duplicate tool input start: ${event.id}`))
    }
    yield* startAssistant()
    const tool: ToolState = {
      name: event.name,
      called: false,
      settled: false,
      providerExecuted: event.providerExecuted === true,
    }
    tools.set(event.id, tool)
    yield* toolInput.start(event.id)
    yield* publishPendingDeltas()
    yield* hold(SessionEvent.Tool.Input.Started, {
      sessionID: input.sessionID,
      assistantMessageID,
      id: event.id,
      name: event.name,
    })
    return tool
  })

  const endToolInput = Effect.fnUntraced(function* (
    event: { readonly id: string; readonly name: string },
    value?: string,
  ) {
    const tool = tools.get(event.id)
    if (!tool) return yield* Effect.die(new Error(`Tool input end before start: ${event.id}`))
    if (tool.name !== event.name)
      return yield* Effect.die(new Error(`Tool input name changed for ${event.id}: ${tool.name} -> ${event.name}`))
    if (!toolInput.has(event.id)) return yield* Effect.die(new Error(`Duplicate tool input end: ${event.id}`))
    yield* toolInput.end(event.id, undefined, value)
  })

  const failMalformedToolInput = Effect.fnUntraced(function* (event: {
    readonly id: string
    readonly name: string
    readonly raw: string
  }) {
    const tool = tools.get(event.id) ?? (yield* startToolInput(event))
    if (tool.called || tool.settled)
      return yield* Effect.die(new Error(`Malformed tool input after call settlement: ${event.id}`))
    if (tool.name !== event.name)
      return yield* Effect.die(new Error(`Tool input name changed for ${event.id}: ${tool.name} -> ${event.name}`))
    if (toolInput.has(event.id)) yield* endToolInput(event, event.raw)
    // The parser's final raw input may differ from streamed deltas; use it for the recovery excerpt.
    tool.input = inputExcerpt(event.raw)
    tool.malformed = true
  })

  const failToolInput = (id: string, tool: ToolState, reason: Exclude<InputFailureReason, "length">) =>
    failTool(id, inputFailure(tool.input, stepSettlement?.finish === "length" ? "length" : reason))

  const flush = Effect.fn("SessionRunner.flush")(function* () {
    yield* flushFragments()
    // The end of a text still held gives way itself as it is published.
    if (held.length === 0) LiveText.clear(assistantMessageID)
    // The finish reason distinguishes invalid JSON from arguments cut off by the output limit.
    for (const [id, tool] of tools) {
      if (!tool.malformed || tool.settled) continue
      yield* failToolInput(id, tool, "malformed")
    }
  })

  const failTool = Effect.fnUntraced(function* (id: string, error: SessionError.Error, metadata?: Tool.Metadata) {
    const tool = tools.get(id)
    if (!tool || tool.settled) return false
    tool.settled = true
    LiveToolMetadata.clear(assistantMessageID, id)
    yield* tell(SessionEvent.Tool.Failed, {
      sessionID: input.sessionID,
      assistantMessageID,
      id,
      error:
        tool.name === "subagent" && error.type === "aborted" && typeof tool.progress?.sessionID === "string"
          ? { ...error, message: `${error.message} (sessionID: ${tool.progress.sessionID})` }
          : error,
      ...failureSnapshot(tool, metadata),
      executed: tool.providerExecuted,
    })
    return true
  })

  const failTools = Effect.fnUntraced(function* (
    error: SessionError.Error,
    mode: "all" | "hosted" | "uncalled",
    except?: ReadonlySet<string>,
  ) {
    let failed = false
    for (const [id, tool] of tools) {
      if (
        tool.settled ||
        except?.has(id) ||
        (mode === "hosted" && !tool.providerExecuted) ||
        (mode === "uncalled" && tool.called)
      )
        continue
      if (yield* failTool(id, error)) failed = true
    }
    return failed
  })

  const failIncompleteTools = Effect.fn("SessionRunner.failIncompleteTools")(function* () {
    for (const [id, tool] of tools) {
      if (tool.called || tool.settled) continue
      yield* failToolInput(id, tool, "incomplete")
    }
  })

  const failAssistant = Effect.fnUntraced(function* (error: SessionError.Error) {
    yield* flush()
    yield* failTools(error, "uncalled")
    yield* startAssistant()
    if (stepFailure === undefined) stepFailure = error
  })

  const publishStepFailure = Effect.fnUntraced(function* (
    details?: {
      readonly cost?: Money.USD
      readonly tokens?: TokenUsage.Info
      readonly snapshot?: Snapshot.ID
      readonly files?: readonly RelativePath[]
    },
    options?: Bus.PublishOptions,
  ) {
    if (stepFailure === undefined) return
    const assistantMessageID = yield* startAssistant()
    yield* tell(
      SessionEvent.Step.Failed,
      {
        sessionID: input.sessionID,
        assistantMessageID,
        error: stepFailure,
        finish: stepSettlement?.finish === "content-filter" ? stepSettlement.finish : undefined,
        rawFinish: stepSettlement?.rawFinish,
        native: stepSettlement?.native,
        ...details,
      },
      options,
    )
  })

  const failUnsettledTools = Effect.fn("SessionRunner.failUnsettledTools")(
    (error: SessionError.Error, scope: "hosted" | "all" | "uncalled" = "all", except?: ReadonlySet<string>) =>
      failTools(error, scope, except),
  )

  const publish = Effect.fnUntraced(function* (event: StreamEvent) {
    if (beginsOutput(event)) yield* firstToken()
    switch (event.type) {
      case "step-start":
        yield* startAssistant()
        return
      case "text-start":
        yield* otherOutput()
        outputStarted = true
        const startedTextOrdinal = yield* text.start(event.id, native(event.native))
        yield* publishPendingDeltas()
        yield* tell(SessionEvent.Text.Started, {
          sessionID: input.sessionID,
          assistantMessageID: yield* startAssistant(),
          ordinal: startedTextOrdinal,
        })
        LiveText.set(assistantMessageID, "")
        return
      case "text-delta":
        if (event.text.trim() !== "") hasText = true
        yield* text.append(event.id, withoutAnswers(event.id, event.text), native(event.native))
        return
      case "text-end": {
        if (event.text !== undefined && event.text.trim() !== "") hasText = true
        const open = answers.get(event.id)
        answers.delete(event.id)
        if (input.answered === undefined || (open === undefined && event.text === undefined)) {
          yield* text.end(event.id, native(event.native), event.text)
          yield* partEnd()
          return
        }
        const whole = event.text === undefined ? undefined : AnsweredLine.strip(event.text)
        const streamed = open && open.kept + open.lines.end()
        const numbers = whole?.numbers ?? open!.lines.numbers()
        yield* text.end(event.id, native(event.native), whole?.text ?? (numbers.size > 0 ? streamed!.trim() : streamed))
        yield* partEnd()
        if (numbers.size > 0) yield* input.answered(numbers)
        return
      }
      case "reasoning-start":
        outputStarted = true
        const startedReasoningOrdinal = yield* reasoning.start(event.id, native(event.native))
        yield* publishPendingDeltas()
        const opened = yield* now
        const first = partEnded === undefined
        const since = Math.min(
          opened,
          partEnded ?? input.responded?.() ?? input.started,
          (first && input.lateThinking ? input.reached?.() : undefined) ?? opened,
        )
        const assistant = yield* startAssistant()
        const told =
          first && shown && input.lateThinking === undefined ? Math.min(since, input.reached?.() ?? since) : since
        thinking.set(event.id, { since, told, first })
        if (first) firstReasoning = { opened, opening: 0 }
        yield* tell(SessionEvent.Reasoning.Started, {
          sessionID: input.sessionID,
          assistantMessageID: assistant,
          ordinal: startedReasoningOrdinal,
          native: native(event.native),
          since: told,
        })
        return
      case "reasoning-delta": {
        if (
          firstReasoning &&
          thinking.get(event.id)?.first &&
          (yield* now) - firstReasoning.opened <= SessionThinkingRoute.TOGETHER_MS
        )
          firstReasoning.opening += event.text.length
        yield* reasoning.append(event.id, event.text, native(event.native))
        return
      }
      case "reasoning-end":
        yield* reasoning.end(event.id, native(event.native), event.text)
        yield* partEnd()
        return
      case "tool-input-start":
        yield* otherOutput()
        outputStarted = true
        yield* startToolInput(event)
        return
      case "tool-input-delta": {
        const tool = tools.get(event.id)
        if (!tool) return yield* Effect.die(new Error(`Tool input delta before start: ${event.id}`))
        if (tool.name !== event.name)
          return yield* Effect.die(new Error(`Tool input name changed for ${event.id}: ${tool.name} -> ${event.name}`))
        if (!toolInput.has(event.id)) return yield* Effect.die(new Error(`Tool input delta after end: ${event.id}`))
        tool.received = true
        yield* toolInput.append(event.id, event.text)
        return
      }
      case "tool-input-end":
        yield* endToolInput(event)
        yield* partEnd()
        return
      case "tool-input-error":
        yield* otherOutput()
        outputStarted = true
        yield* failMalformedToolInput(event)
        return
      case "tool-call": {
        yield* otherOutput()
        outputStarted = true
        const tool = tools.get(event.id) ?? (yield* startToolInput(event))
        if (toolInput.has(event.id)) yield* endToolInput(event)
        if (tool.name !== event.name)
          return yield* Effect.die(new Error(`Tool call name changed for ${event.id}: ${tool.name} -> ${event.name}`))
        if (tool.called) return yield* Effect.die(new Error(`Duplicate tool call: ${event.id}`))
        tool.called = true
        tool.providerExecuted = event.providerExecuted === true
        yield* tell(SessionEvent.Tool.Called, {
          sessionID: input.sessionID,
          assistantMessageID,
          id: event.id,
          input: asRecord(event.input),
          executed: tool.providerExecuted,
          native: native(event.native),
        })
        yield* partEnd()
        return
      }
      case "tool-result": {
        // Provider-hosted results only; local executions publish through `toolExecution`.
        const tool = tools.get(event.id)
        if (!tool?.called) return yield* Effect.die(new Error(`Tool result before call: ${event.id}`))
        if (tool.name !== event.name)
          return yield* Effect.die(new Error(`Tool result name changed for ${event.id}: ${tool.name} -> ${event.name}`))
        if (tool.settled) {
          // A late error result is a benign straggler (e.g. after an abort
          // sweep); a late success would mean double execution, so it dies.
          if (event.result.type === "error") return
          return yield* Effect.die(new Error(`Duplicate tool result: ${event.id}`))
        }
        tool.settled = true
        LiveToolMetadata.clear(assistantMessageID, event.id)
        const executed = event.providerExecuted === true || tool.providerExecuted
        if (event.result.type === "error") {
          yield* tell(SessionEvent.Tool.Failed, {
            sessionID: input.sessionID,
            assistantMessageID,
            id: event.id,
            error: { type: "tool.execution", message: stringify(event.result.value) },
            ...failureSnapshot(tool),
            executed,
            native: native(event.native),
          })
          return
        }
        const providerNative = native(event.native)
        yield* tell(SessionEvent.Tool.Success, {
          sessionID: input.sessionID,
          assistantMessageID,
          id: event.id,
          content: hostedContent(event.result),
          executed,
          native:
            executed && event.result.type === "json"
              ? { ...providerNative, [HOSTED_JSON_RESULT_KEY]: true }
              : providerNative,
        })
        return
      }
      case "finish":
        yield* startAssistant()
        yield* flushFragments()
        if (stepSettlement) return yield* Effect.die(new Error("Duplicate step finish"))
        stepSettlement = {
          finish: event.reason,
          rawFinish: event.raw,
          native: native(event.native),
          usage: event.usage,
        }
        yield* tellThinking(event.usage?.reasoningTokens ?? 0)
        if (event.reason === "content-filter") {
          providerFailed = true
          yield* failAssistant(contentFilterError("Provider blocked the response", event.detail))
          return
        }
        return
    }
  }, Effect.uninterruptible)

  const tellThinking = Effect.fnUntraced(function* (tokens: number) {
    if (!input.sawThinking || input.reached?.() === undefined) return
    if (!firstReasoning) return yield* input.sawThinking(tokens, undefined)
    const { ended } = firstReasoning
    if (ended !== undefined) yield* input.sawThinking(tokens, { ...firstReasoning, ended })
  })

  const progress = Effect.fnUntraced(function* (id: string, update: Tool.Metadata) {
    const tool = tools.get(id)
    if (!tool?.called || tool.settled) return yield* Effect.die(new Error(`Tool progress outside running call: ${id}`))
    tool.progress = update
    LiveToolMetadata.set(assistantMessageID, id, update)
    yield* publishHeld()
    yield* bus.publish(SessionEvent.Tool.Progress, {
      sessionID: input.sessionID,
      assistantMessageID,
      id,
      metadata: update,
    })
  })

  /** Publishes one canonical terminal event for a locally executed tool call. */
  const toolExecution = Effect.fnUntraced(function* (id: string, name: string, result: Tool.NormalizedResult) {
    const tool = tools.get(id)
    if (!tool?.called) return yield* Effect.die(new Error(`Tool execution before call: ${id}`))
    if (tool.name !== name)
      return yield* Effect.die(new Error(`Tool execution name changed for ${id}: ${tool.name} -> ${name}`))
    if (tool.settled) return yield* Effect.die(new Error(`Duplicate tool execution: ${id}`))
    tool.settled = true
    LiveToolMetadata.clear(assistantMessageID, id)
    const content = result.content
    if (!isReadonlyArrayNonEmpty(content)) return yield* Effect.die(new Error(`Tool execution has no content: ${id}`))
    yield* tell(SessionEvent.Tool.Success, {
      sessionID: input.sessionID,
      assistantMessageID,
      id,
      content,
      ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
      executed: tool.providerExecuted,
    })
  })

  return {
    publish: (event: StreamEvent): Effect.Effect<void> => publish(event).pipe(Effect.andThen(settle)),
    /** What the provider told of the usage before the finish, should the answer break off (`StreamOptions.told`). */
    tellUsage: (usage: NonNullable<StepRecord["usage"]>) => {
      toldUsage = usage
    },
    progress,
    toolExecution,
    flush,
    failAssistant,
    failTool,
    publishStepFailure,
    failUnsettledTools,
    failIncompleteTools,
    hasStarted: () => stepStarted,
    providerFailed: () => providerFailed,
    outputStarted: () => outputStarted,
    /** Immutable snapshot of everything recorded for this step so far. */
    record: (): StepRecord => ({
      outputStarted,
      hasVisibleOutput: hasText || tools.size > 0,
      providerFailed,
      failure: stepFailure,
      finish: stepSettlement,
      usage: stepSettlement?.usage ?? toldUsage,
      needsContinuation: Iterable.some(
        tools.values(),
        (tool) => !tool.providerExecuted && (tool.called || tool.settled),
      ),
    }),
    startAssistant,
    streamed,
  }
}

function inputExcerpt(value: string): InputExcerpt {
  return { text: value.slice(0, INPUT_EXCERPT_LIMIT), length: value.length }
}

function inputFailure(input: InputExcerpt | undefined, reason: InputFailureReason) {
  const failure = INPUT_FAILURES[reason]
  if (!input?.length) return failure
  const truncated = input.length > input.text.length ? "\n[truncated]" : ""
  return {
    ...failure,
    message: `${failure.message}\n\nInput excerpt (first ${input.text.length} of ${input.length} characters):\n${input.text}${truncated}`,
  }
}
