export * as SessionCompaction from "./compaction.js"

import {
  AI,
  ai,
  AIError,
  type ContentPart,
  type LLMRequest,
  Message,
  type ToolEntry,
  type Usage,
} from "@opencode/ai/effect"
import { applyCachePolicy, EventLoop } from "@opencode/ai/openforge"
import type { SessionCompactionResult } from "@opencode/plugin/effect/session"
import type { SessionError } from "@opencode/schema/session-error"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { SummaryText } from "@opencode/util/summary-text"
import { Cause, Clock, Context, DateTime, Effect, Exit, Fiber, Layer, Result, Scope, Stream } from "effect"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { aiClient } from "../effect/app-node-platform.js"
import { ImageBudget } from "../image/budget.js"
import { ImageCut } from "../image/cut.js"
import { ImageFit } from "../image/fit.js"
import { Flag } from "../flag.js"
import { Job } from "../job.js"
import { Model } from "../model.js"
import { PacerAnswers } from "../pacer/answers.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import { PacerSummaries } from "../pacer/summaries.js"
import { PacerSummaryStream } from "../pacer/summary-stream.js"
import { Skill } from "../skill.js"
import { State } from "../state.js"
import { Token } from "../util/token.js"
import { SessionCompactionBackground } from "./compaction-background.js"
import { SessionCompactionSkills } from "./compaction-skills.js"
import { SessionCompactionSubagents } from "./compaction-subagents.js"
import type { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { SessionHistory } from "./history.js"
import type { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionRunnerRetry } from "./runner/retry.js"
import { toLLMMessages, UNVERIFIED } from "./runner/to-llm-message.js"
import { SessionRecentText } from "./recent-text.js"
import { SessionThinkingBudget } from "./thinking-budget.js"
import { SessionStore } from "./store.js"
import { SessionTaskInput } from "./task-input.js"
import { contentFilterError, toSessionError } from "./to-session-error.js"
import { SessionUsage } from "./usage.js"
import type { TokenUsage } from "@opencode/schema/token-usage"

export type Settings = {
  auto: boolean
  /** Room kept free below the model's limits before compacting: a share such as "20%", or tokens. Unset keeps 15%, and at least 16k, free. */
  buffer?: number | string
  /** Tokens of recent conversation kept verbatim beside the summary. */
  keep: number
  /** Summarize in the background as the context nears the threshold, so automatic compaction can swap it in. */
  background: boolean
}

export type Editor = {
  configure: (settings: Partial<Settings>) => void
}

/** A prompt's size: `measured` is what the provider reported at the latest response, `estimated` is what came since. */
export type Estimate = { readonly measured: number; readonly estimated: number }

/** What the latest response used, and its model's limits. */
export type Answered = {
  readonly tokens: TokenUsage.Info | undefined
  readonly limit: SessionContext.Loaded["model"]["limit"]
}

export type Trigger =
  /**
   * `overflow`: the provider just rejected this context as too long. `estimate` is `estimatePrompt(context)`, which an
   * overflow does not size its summary from (`promptSize`). `images` (openforge, `ImageBudget`): an `auto` one whose
   * next image would not fit, so it compacts whatever the estimate.
   */
  | {
      readonly reason: "auto" | "overflow"
      readonly context: SessionContext.Loaded
      readonly estimate?: Estimate
      readonly images?: boolean
    }
  /**
   * `inputID` is the `/compact` inbox item, whose message shows the outcome. `models`, when the item names them, write
   * the summary as a move's do: CLIProxyPacer's `compact` notice names the chat's own model, the one whose prompt
   * cache is warm, never the compaction agent's. A summary held from the background is taken then only when the model
   * picked wrote it.
   */
  | {
      readonly reason: "manual"
      readonly context: SessionContext.Loaded
      readonly inputID: SessionMessage.ID
      readonly models?: ReadonlyArray<Model.Ref>
    }
  /**
   * `move`: the provider must move the chat to another account and asked for a summary first (CLIProxyPacer's 409).
   * `models` are its picks to write it, first choice first; the first one the chat can use writes it, else the chat's
   * own model. `cold`: the provider asked to compact the chat first because its prompt cache went cold and it is
   * large (CLIProxyPacer's 409 `cold`); only one of its picks writes it, so when the chat can use none it is skipped:
   * compacting on the chat's own, dearer model is what the ask is meant to avoid. A pick whose summary fails
   * (CLIProxyPacer refuses it for want of a free login, or of one it can reach, or the summary fails or is cut) hands
   * the summary to the next pick the chat can use, each tried once; when the last fails too, the compaction fails.
   * Either is always a summary, written by CLIProxyPacer or here, never a provider's native compaction, and a summary
   * held from the background only when the model picked wrote it. Skipped before the chat's first finished step, when
   * there is nothing to summarize but the prompt.
   */
  | {
      readonly reason: "move" | "cold"
      readonly context: SessionContext.Loaded
      readonly models: ReadonlyArray<Model.Ref>
    }

export type Outcome =
  /**
   * Not compacted: automatic compaction is off, or `auto`'s context fits, or the chat's last compaction failed and
   * neither a prompt nor another model came since (`auto`), or a `move` or `cold` came before the chat's first finished
   * step, or none of a `cold` ask's models can be used.
   */
  | { readonly status: "skipped" }
  | { readonly status: "completed" }
  | { readonly status: "failed"; readonly error: SessionError.Error }

export interface Interface extends State.Transformable<Editor> {
  readonly compact: (trigger: Trigger) => Effect.Effect<Outcome>
  /** Whether automatic compaction is on; a step tells a proxy that asks for compactions which asks it acts on. */
  readonly auto: () => boolean
  /**
   * openforge: the prompt size at which a chat on a model with `limit` compacts automatically; undefined while
   * automatic compaction is off, or when nothing limits the model's prompt.
   */
  readonly threshold: (limit: SessionContext.Loaded["model"]["limit"]) => number | undefined
  /**
   * Starts a background summary when the context nears the threshold. Never waits for it. Loads `context` only when
   * background summaries are on. `estimate`, when given, is `estimatePrompt` of the loaded context. `answered`, when
   * given, is what the response that ended the turn used: far below the threshold, nothing is loaded.
   */
  readonly precompute: <E>(
    context: Effect.Effect<SessionContext.Loaded, E>,
    estimate?: Estimate,
    answered?: Answered,
  ) => Effect.Effect<void, E>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

/**
 * A summary fills `text`, and references the messages it keeps verbatim with `metadata.keepID`; history
 * rebuilds their text from that. A native compaction fills `native.messages` with its replacement window.
 */
type Result = {
  readonly text: string
  readonly native?: SessionMessage.Native
  readonly metadata?: Record<string, unknown>
  /** Who wrote `text`, for a chat on CLIProxyPacer; `model`, when set, is the model that wrote it. */
  readonly writer?: SessionMessage.CompactionWriter
  readonly model?: SessionContext.Loaded["model"]["ref"]
  readonly size?: SessionMessage.CompactionSize
}

type Failure = {
  readonly error: SessionError.Error
  /** CLIProxyPacer refused a move's or a cold ask's pick for want of a free login, or of one it can reach. */
  readonly refused?: boolean
}

type Prepared = Effect.Success<ReturnType<SessionModelRequest.Interface["compaction"]>>

type Streamed = {
  readonly text: string
  readonly size?: SessionMessage.CompactionSize
}

/** What a running compaction says of the try now writing (`SessionEvent.Compaction.Writing`). */
type Writing = Pick<SessionMessage.CompactionRunning, "model" | "writer" | "after">

/** A summary run off the critical path: it covers only `messages`, streams no deltas, and bills into `usage`. */
type Background = {
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly usage: (usage: SessionUsage.Recorded) => void
}

/** A background summary of everything before `keepID`, held until automatic compaction is due. */
type Precomputed = {
  readonly firstID: SessionMessage.ID | undefined
  readonly keepID: SessionMessage.ID
  /** The model writing it: the compaction agent's when one is set, else the chat's. */
  readonly writer: SessionContext.Loaded["model"]["ref"]
  /** The longest tail since `keepID` that compaction still accepts beside this summary. */
  readonly tailLimit: number
  /** Background summaries that failed since the last compaction, this one included once it has. */
  readonly failures: number
  readonly usage: SessionUsage.Recorded[]
  readonly fiber: Fiber.Fiber<Result, Failure>
}

const NOTHING_TO_COMPACT: Failure = { error: { type: "compaction.unavailable", message: "Nothing to compact yet" } }
/** After each "too long" rejection, the next attempt aims at this share of the first rejected request's size. */
const SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]
// The least of the window kept free for the last reply before compaction and for the summary itself.
const RESERVE_MIN = 16_000
/**
 * Share of the window kept free before automatic compaction. Above `RESERVE_MIN`, the margin between it and
 * `summaryRoom` absorbs a large step past the trigger, so the whole conversation still goes out unchanged and reuses
 * the cache. Single steps grew by up to ~22k tokens at p99 in real sessions.
 */
const RESERVE_SHARE = 0.15
/** A common window size, assumed for the compaction request when the model's window is unknown. */
const UNKNOWN_WINDOW = 200_000
/** A summary gets at least this much output, or the room left if less, even when the estimate margin leaves less. */
const SUMMARY_OUTPUT_FLOOR = 32_000
/**
 * How far one exchange of a summary transcript is shortened, in the order the levels apply: whole; tool outputs cut;
 * tool outputs left out and tool inputs cut; only the user's text, cut; omitted.
 */
const OUTPUTS_CLIPPED = 1
const OUTPUTS_REMOVED = 2
const USER_ONLY = 3
const OMITTED = 4
const TRANSCRIPT_LEVELS = [0, OUTPUTS_CLIPPED, OUTPUTS_REMOVED, USER_ONLY, OMITTED]
/** Characters kept, from the start and end, of a cut tool input, tool output, or user message. */
const TRANSCRIPT_CLIP = 2_000
const IMAGE_TOKEN_ESTIMATE = 1_500
const PDF_TOKEN_ESTIMATE = 2_000
// Gemini spends about 300 tokens a second on video and 32 on audio. A 1 Mbit/s video is about 167 KB of base64 a
// second, and 128 kbit/s audio about 21 KB, so each token is about 500 or 650 base64 characters. Uncompressed audio
// estimates high, which only compacts early; a request past the window fails.
const VIDEO_BASE64_PER_TOKEN = 500
const AUDIO_BASE64_PER_TOKEN = 650
/**
 * Characters a token of prompt text holds before a chat has a measured request to learn its own from. In the overnight
 * chats of 2026-11-15 (workspace evidence overnight-2026-11-15) whole requests, tool definitions and all, ran at about
 * 2.5 and the code a step read at 2.2–2.4; prose runs nearer 4. At 4, a step that read 24,565 characters of code was
 * put at 6,141 tokens, came to 10,130, and went out past the compaction point.
 */
const PROMPT_CHARS_PER_TOKEN = 2.5
/** Text a measured request must hold to be learned from: below it, what a provider adds to a prompt weighs too much. */
const LEARN_MIN_CHARS = 10_000
/** The densest text a learned ratio allows; the loosest is `Token`'s, so no chat compacts later than it did with it. */
const LEARNED_CHARS_PER_TOKEN_MIN = 1
/**
 * openforge: the most a step's unread results keep whole beside a summary (`unreadChars`): twice `keep`, at least 30k,
 * at most a quarter of the budget (spec checkpoint).
 */
const UNREAD_TAIL_MIN = 30_000
const UNREAD_TAIL_SHARE = 0.25
/**
 * Tokens before the ceiling at which a background summary starts. Writing one takes 30–60 s, and in that time the
 * conversation grows by a few thousand tokens at the median but by 25k or more one time in twenty, when large file
 * reads arrive together. How far ahead to start depends on that growth, not on the window, so the lead is fixed.
 */
const PRECOMPUTE_LEAD = 60_000
/**
 * openforge (task hwhy5dzpn3xr): what may have come into a chat beside its last response, in tokens, for a turn's end to
 * tell without the history that no background summary is due. More than this only starts it with the next step.
 */
const PRECOMPUTE_UNSEEN = 30_000
/** Prompt caches expire this long after their last use unless the model sets `cache.ttl`. */
const CACHE_LIFETIME = 5 * 60_000
/** A background summary starts only while this much of the latest response's cache lifetime is left. */
const CACHE_MARGIN = 30_000
/**
 * The most text a swapped-in summary keeps verbatim beside it, and the tail at which a held summary is replaced, as a
 * share of the budget. Tails are usually far shorter; the limit is there for bursts of large tool inputs or pasted
 * text. At 40%, a swapped-in context stays under about two thirds of the budget even with Claude's tokenizer, so the
 * next cycle keeps room; a longer tail makes compaction summarize from scratch instead.
 */
const PRECOMPUTED_TAIL_SHARE = 0.4
/** Failed background summaries after which no new one starts until the next compaction. */
const PRECOMPUTE_MAX_FAILURES = 2

const SUMMARY_TEMPLATE = `You MUST use this format for your response (you may omit sections that aren't applicable). Do not include the <template> tags in your response.
<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Requirements
- [constraints, preferences, requirements, and scope boundaries stated by the user, or "(none)"]

## Decisions
- [decisions already made and why, or "(none)"]

## Work State
Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.
### Completed
- [goals that have been completed; otherwise "(none)"]

### Active
- [goals currently being worked on; otherwise "(none)"]

### Blocked
- [anything blocking progress, and why; otherwise "(none)"]

## Next Move
1. [ordered list of next actions, or "(none)"]

## Relevant Files
List the files and directories, other than the current working directory, that another agent would need to open to continue this work. Include at most 15, most important first. Do not list every file that was read or changed. Include paths outside the current working directory when relevant. If none, write "(none)".
- \`[file or directory path]\`: [brief reason it matters]

## Important Context
- [facts the next agent cannot continue without and cannot easily find on its own; or "(none)"]
</template>`

const SUMMARY_RULES = `Rules:
- Keep each section concise. Use terse, single-line bullets, not prose paragraphs or nested lists.
- Prefer short references over detailed restatement. It is fine to leave out information the next agent can recover from the code or the files listed above.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers.
- Say of each fact whether it was checked, and how, or assumed.
- Carry forward only user questions or requests that remain unanswered or require further action. Do not repeat ones that newer history has answered or resolved.
- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.
- Do not mention the summary process or that context was compacted.`

/** `jobs`: the `compaction_jobs` flag, under which the checkpoint lists the session's subagents and background jobs itself. */
export const buildPrompt = (update: boolean, legacy = false, jobs = false) => {
  const shared = [
    `Summarize only what the user and the assistant said and did. Leave out instructions and setup the assistant was given rather than told by the user: repository conventions, instruction files such as AGENTS.md, and environment details like ${jobs ? "this session's ID" : "the session ID"}. The next agent receives current versions of all of these separately.`,
    SUMMARY_TEMPLATE,
    SUMMARY_RULES,
    "Do not continue the task or call tools.",
    "Return only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.",
  ]
  if (!update) {
    return [
      "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.",
      ...shared,
    ].join("\n\n")
  }
  return [
    "Update the existing checkpoint in the conversation above into one consolidated summary.",
    // Before #48058 (Sep 2026), summaries kept nearly everything: every file touched, per-edit changelogs,
    // restated AGENTS.md conventions, and an "Additional Context" section that grew on every update. The
    // preserve-first update prompt would carry that detail forward indefinitely, so a checkpoint from that
    // template is rewritten once at the current level of detail. The rewrite uses the new headings, so later
    // updates skip this. Remove once no session still in use has a latest checkpoint older than #48058.
    ...(legacy
      ? [
          "The existing checkpoint was written with an earlier format that recorded far more detail than this one asks for. Rewrite it at the level of detail described below rather than carrying its detail forward. Keep its requirements, decisions, and open questions; they came from earlier conversation with the user.",
        ]
      : []),
    "Newer history always takes precedence over the existing checkpoint. Preserve previous information unless newer history clearly contradicts, supersedes, resolves, or makes it stale. If something is no longer relevant to continuing the work, you may remove it.",
    "Incorporate newer requirements, decisions, progress, and context. Reconcile Work State and Next Move: move completed work out of Active, remove resolved blockers and answered questions, and preserve unresolved or pending work.",
    `Return only the updated Markdown sections. Do not reproduce the ${jobs ? "`<conversation-checkpoint>`, `<summary>`, `<recent-context>`, `<subagents>`, or `<background-work>`" : "`<conversation-checkpoint>`, `<summary>`, or `<recent-context>`"} wrapper tags from the previous checkpoint.`,
    ...shared,
  ].join("\n\n")
}

const NUDGE =
  "The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template."

/** Summaries written with the previous template carry this catch-all heading. */
const LEGACY_HEADING = "## Additional Context"

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const jobs = yield* Job.Service
    const llm = yield* AI.Service
    const catalog = yield* Model.Service
    const models = yield* SessionRunnerModel.Service
    const db = (yield* Database.Service).db
    const requests = yield* SessionModelRequest.Service
    const summaries = yield* PacerSummaries.Service
    const endpoints = yield* PacerEndpoint.Service
    const store = yield* SessionStore.Service
    const skills = yield* Skill.Service
    const fs = yield* FSUtil.Service

    const scope = yield* Scope.Scope
    const precomputed = new Map<SessionContext.Loaded["session"]["id"], Precomputed>()

    const state = State.create<Settings, Editor>({
      name: "session-compaction",
      initial: () => ({ auto: true, keep: 15_000, background: true }),
      editor: (settings) => ({
        configure: (update) => {
          Object.assign(settings, update)
        },
      }),
    })

    const threshold = (limit: SessionContext.Loaded["model"]["limit"]) => {
      const settings = state.get()
      const ceiling = settings.auto ? calculateCeiling(limit, settings.buffer) : Number.POSITIVE_INFINITY
      return Number.isFinite(ceiling) ? ceiling : undefined
    }

    const resolveModel = (context: SessionContext.Loaded, model: Model.Ref, agent: Agent.ID = context.agent.id) =>
      models
        .resolve({ ...context.session, model }, catalog.available, { kind: "compaction", agent })
        .pipe(Effect.orElseSucceed(() => undefined))

    /**
     * The model that writes the summary, and the request size it aims for: the compaction agent's model, else the
     * chat's. Picks (a move's or a cold ask's, or a compaction item's) replace the agent's: the first the chat can use,
     * else the chat's model. `picked` says whether one of them was, `rest` holds the picks after it.
     */
    const selectModel = Effect.fnUntraced(function* (
      context: SessionContext.Loaded,
      buffer: Settings["buffer"],
      native: boolean,
      picks?: ReadonlyArray<Model.Ref>,
    ) {
      let picked: SessionRunnerModel.Resolved | undefined
      let rest: ReadonlyArray<Model.Ref> = []
      for (const [index, pick] of (picks ?? []).entries()) {
        // A pick names a model, not a variant: the chat's own model keeps the chat's variant, so the summary goes out
        // with the steps' effort and thinking and reads their cache; a changed effort misses every cached message.
        picked =
          pick.variant === undefined &&
          pick.id === context.model.ref.id &&
          pick.providerID === context.model.ref.providerID
            ? context.model
            : yield* resolveModel(context, pick)
        rest = picks?.slice(index + 1) ?? []
        if (picked) break
      }
      const agent = native || picks ? undefined : yield* agents.get(Agent.ID.make("compaction"))
      const model = picked ?? (agent?.model && (yield* resolveModel(context, agent.model, agent.id))) ?? context.model
      const ceiling = calculateCeiling(model.limit, buffer)
      // An unknown window without a compaction point never triggers auto compaction, but the compaction request still
      // needs a size to aim for.
      const cap = Number.isFinite(ceiling)
        ? ceiling
        : calculateCeiling({ ...model.limit, context: UNKNOWN_WINDOW }, buffer)
      return {
        context: model === context.model ? context : { ...context, model },
        cap,
        picked: picked !== undefined,
        rest: picked ? rest : [],
      }
    })
    type Selected = Effect.Success<ReturnType<typeof selectModel>>

    /** Each running compaction's try, and since when its model thinks, where its text comes as it is written. */
    const writing = new Map<
      SessionContext.Loaded["session"]["id"],
      {
        readonly said: Writing
        readonly live: ReturnType<typeof SummaryText.live>
        readonly thinking?: number
        wrote?: true
      }
    >()

    /** openforge: says who writes the summary now, on which model, before its request goes out. */
    const announce = (sessionID: SessionContext.Loaded["session"]["id"], said: Writing) =>
      Effect.suspend(() => {
        writing.set(sessionID, { said, live: SummaryText.live() })
        return bus.publish(SessionEvent.Compaction.Writing, { sessionID, ...said })
      })

    /** openforge: its model thinks from now until the summary's first word. Only where that word comes as it is written. */
    const thinks = Effect.fnUntraced(function* (sessionID: SessionContext.Loaded["session"]["id"], said: Writing) {
      const thinking = yield* Clock.currentTimeMillis
      writing.set(sessionID, { said, live: SummaryText.live(), thinking })
      yield* bus.publish(SessionEvent.Compaction.Writing, { sessionID, ...said, thinking })
    })

    /** openforge: a piece of the running summary's text, without a wrapper's markers; the first one ends the thinking. */
    const streams = Effect.fnUntraced(function* (sessionID: SessionContext.Loaded["session"]["id"], text: string) {
      const current = writing.get(sessionID)
      if (current && !current.wrote && text) {
        current.wrote = true
        yield* bus.publish(SessionEvent.Compaction.Writing, {
          sessionID,
          ...current.said,
          thinking: current.thinking,
          writing: yield* Clock.currentTimeMillis,
        })
      }
      const shown = current ? current.live(text) : text
      if (shown) yield* bus.publish(SessionEvent.Compaction.Delta, { sessionID, text: shown })
    })

    const compact = Effect.fn("SessionCompaction.compact")(function* (trigger: Trigger): Effect.fn.Return<Outcome> {
      const settings = state.get()
      const context = trigger.context

      // Only the user compacts when automatic compaction is off, overflow included.
      if (trigger.reason !== "manual" && !settings.auto) return { status: "skipped" }
      // A summary of the prompt alone would be a wasted request.
      if (
        (trigger.reason === "move" || trigger.reason === "cold") &&
        !context.messages.some((message) => message.type === "assistant" && message.time.completed !== undefined)
      )
        return { status: "skipped" }
      if (
        trigger.reason === "auto" &&
        !trigger.images &&
        !due(context, calculateCeiling(context.model.limit, settings.buffer), trigger.estimate)
      )
        return { status: "skipped" }
      // An automatic compaction that failed is not tried again before every following step, which would only grow its
      // input by one step: not until the chat gets a prompt, or another model (task ppt0ytdffepp: one chat compacted
      // before each step 33 times, 305 sends to Command Code). The step goes out without the summary meanwhile.
      if (trigger.reason === "auto" && failedLast(context)) return { status: "skipped" }
      const native =
        trigger.reason !== "move" && trigger.reason !== "cold" && context.model.compaction?.type === "native"
      // Before the chat's first request, or right after a compaction, a summary would hold nothing a request carried:
      // what none did is sent as itself (`splitConversation`), so the step goes out as it is.
      if (
        trigger.reason === "auto" &&
        !native &&
        SessionRecentText.unsent(context.messages) >= 0 &&
        splitConversation(context.messages, settings.keep) === undefined
      )
        return { status: "skipped" }
      const picks =
        trigger.reason === "move" || trigger.reason === "cold" || trigger.reason === "manual"
          ? trigger.models
          : undefined
      const model = yield* selectModel(context, settings.buffer, native, picks)
      // A cold ask is answered only on one of its picks; without one, a summary held from the background stays held.
      if (trigger.reason === "cold" && !model.picked) return { status: "skipped" }
      // The runner opened the manual compaction's message when it delivered the `/compact` item. An automatic one
      // opens here, before any wait, so a background summary still being written shows as a running compaction, and so
      // does the time CLIProxyPacer takes to say who writes.
      if (trigger.reason !== "manual")
        yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: context.session.id, reason: "auto" })
      // A chat on CLIProxyPacer: CLIProxyPacer writes the summary on a pick, else on the chat's own model, unless
      // openforge is to write it (spec cliproxypacer-server-summaries).
      const onPacer = (model: Selected) => (picks ? model.context : context)
      const pacer = yield* pacerWriter(trigger, onPacer(model))
      const held = precomputed.get(context.session.id)
      precomputed.delete(context.session.id)

      /** The summary written on `model`, with the trigger it was written for. */
      const write = Effect.fnUntraced(function* (
        model: Selected,
        pacer: PacerSummaries.Decision | undefined,
        held: Precomputed | undefined,
        after?: SessionMessage.CompactionAfter,
      ) {
        // The provider just rejected this context, so the estimate ran low; the first attempt already aims below it,
        // on the scale the summary request is shrunk on.
        const budget =
          trigger.reason === "overflow"
            ? Math.min(model.cap, Math.floor(total(promptSize(context, false)) * SHRINK_STEPS[0]))
            : model.cap

        const selected = model.context === context ? trigger : { ...trigger, context: model.context }
        // A compaction whose item names the models to write it (CLIProxyPacer's compact notice, a move, a cold ask)
        // takes a summary held from the background only when the model it picked wrote it, not the compaction agent's.
        const usable =
          pacer?.by !== "cliproxypacer" &&
          held &&
          (picks === undefined || sameRef(held.writer, model.context.model.ref))
            ? held
            : undefined
        if (held && !usable) yield* Fiber.interrupt(held.fiber)
        const says = (model: Model.Ref, writer: SessionMessage.CompactionWriter | undefined) =>
          announce(context.session.id, { model, writer, after })
        const asked: Writing = {
          model: onPacer(model).model.ref,
          writer: { by: "cliproxypacer", ...(trigger.reason === "cold" ? { cold: true } : {}) },
          after,
        }
        if (pacer?.by === "cliproxypacer") yield* announce(context.session.id, asked)
        else yield* says(usable ? usable.writer : model.context.model.ref, pacer)
        const swapped = usable ? yield* usePrecomputed(selected, usable, budget, native) : undefined
        if (usable && !swapped) yield* says(model.context.model.ref, pacer)
        const compaction = swapped
          ? Effect.succeed(swapped)
          : native
            ? compactNatively(selected, budget, settings.keep)
            : summarize(selected, budget, settings.keep)
        // CLIProxyPacer writes it, else openforge as above, the record saying who and why.
        const by = (writer: SessionMessage.CompactionWriter) =>
          compaction.pipe(Effect.map((result): Result => ({ ...result, writer })))
        const written =
          pacer?.by === "cliproxypacer"
            ? writeOnPacer({ ...trigger, context: onPacer(model) }, budget, settings.keep, asked).pipe(
                Effect.catch((failure) => {
                  if (!("fallback" in failure)) return Effect.fail(failure)
                  // openforge: a pick that wrote no summary at all isn't asked again: the next one writes it.
                  if (failure.unwritten && model.rest.length > 0)
                    return Effect.fail<Failure>({
                      error: { type: "compaction.failed", message: "Compaction produced no summary" },
                    })
                  const writer = { by: "openforge" as const, fallback: failure.fallback }
                  return says(model.context.model.ref, writer).pipe(Effect.andThen(by(writer)))
                }),
              )
            : pacer
              ? by(pacer)
              : compaction
        // History rebuilds the recent part at every load, so the bound on an unread step's results is recorded once,
        // here, for the chat's own model, which reads them next.
        const bounded = (result: Result): Result =>
          result.metadata?.[SessionRecentText.UNREAD] === undefined
            ? result
            : {
                ...result,
                metadata: {
                  ...result.metadata,
                  [SessionRecentText.UNREAD_CHARS]: unreadChars(
                    context,
                    Math.min(budget, calculateCeiling(context.model.limit, settings.buffer)),
                    settings.keep,
                  ),
                },
              }
        const outcome = yield* written.pipe(
          Effect.map(bounded),
          Effect.catch((failure) => Effect.succeed(failure)),
        )
        return { selected, outcome }
      })

      let written = yield* write(model, pacer, held)
      // A pick whose summary fails hands it to the next one the chat can use, each tried once, within the one ask the
      // step answers: a pick CLIProxyPacer refuses for want of a login (its last one can go busy between the ask and
      // the summary), or whose summary failed or was cut (task ppt0ytdffepp: Command Code cuts a large request's stream
      // about 35 s in, before a long summary is written).
      let rest = model.rest
      while ("error" in written.outcome && written.outcome.error.type !== NOTHING_TO_COMPACT.error.type) {
        const next = yield* selectModel(context, settings.buffer, native, rest)
        if (!next.picked) break
        rest = next.rest
        const after = { model: written.selected.context.model.ref, reason: written.outcome.error.message }
        written = yield* write(next, yield* pacerWriter(trigger, onPacer(next)), undefined, after)
      }
      // A window replays only on the model it is stamped with. One a hook supplied for a summary was not written by
      // the model that would have written the summary, so it belongs to the session's model.
      const foreign = !native && !("error" in written.outcome) && written.outcome.native !== undefined
      return yield* publish(foreign ? trigger : written.selected, written.outcome)
    })

    /**
     * Who writes the summary of a chat on CLIProxyPacer (spec cliproxypacer-server-summaries, section 2); undefined for
     * another provider's chat, and for one on CLIProxyPacer while it has no pacer (`PacerSummaries.plan`): openforge
     * writes it as for any provider, naming no writer. `writing` holds the model that would write it: a pick of
     * CLIProxyPacer's, else the chat's own, never the compaction agent's.
     */
    const pacerWriter = (trigger: Trigger, writing: SessionContext.Loaded) => {
      const context = trigger.context
      if (context.model.ref.providerID !== PacerSummaries.provider) return Effect.succeed(undefined)
      return summaries.plan({
        sessionID: context.session.id,
        ...(context.session.parentID ? { parentID: context.session.parentID } : {}),
        model: writing.model.ref.id,
      })
    }

    /**
     * CLIProxyPacer writes the summary (spec cliproxypacer-server-summaries, section 3): `POST /v1/responses/compact`
     * with the request the chat's next step would send on `trigger.context`'s model, up to the recent messages kept by
     * `keep` and to no message that no request carried (a prefix of the step's, so its cache still reads), with a
     * summary's headers (`X-Pacer-Session`, its parent, `X-Pacer-Kind: compaction`), in the Responses format
     * (`PacerSummaries.responses`). A server that can gives it as events while it is written (`PacerSummaryStream`):
     * each try's writer and model, and its text, show as they come. The answer's summary is kept as openforge's own, those recent messages beside it, so
     * they go out once, not also in CLIProxyPacer's list of the user's messages; its compaction item is dropped. A
     * failure with `fallback` (a refusal, a failed request, no readable summary, no answer within
     * `PacerSummaries.WAIT`) leaves the summary to openforge; `unwritten` says that the model wrote none at all.
     */
    const writeOnPacer = Effect.fnUntraced(function* (
      trigger: Trigger,
      budget: number,
      keep: number,
      said: Writing,
    ): Effect.fn.Return<Result, Failure | { readonly fallback: string; readonly unwritten?: boolean }> {
      const context = trigger.context
      const sessionID = context.session.id
      const refOf = (id: string) => Model.Ref.make({ id: Model.ID.make(id), providerID: context.model.ref.providerID })
      const split = splitConversation(context.messages, keep)
      if (split === undefined) return yield* Effect.fail(NOTHING_TO_COMPACT)
      const prepared = yield* prepare(context, split.sent, budget)
      // A compaction hook that supplies the summary itself writes it, as for any chat.
      if (prepared.event.result)
        return { ...(yield* fromHook(context, prepared.event.result)), writer: { by: "openforge" } } satisfies Result
      const seen: { header?: PacerSummaries.Header } = {}
      const http = PacerSummaries.capture(
        prepared.options.http,
        (header) => (seen.header = header),
        (event) =>
          Effect.suspend(() => {
            if (event.type === "compaction.delta") return streams(sessionID, event.text)
            const provider = event.writer === "provider"
            const cold = trigger.reason === "cold" || event.cold === true
            const model = sameRef(refOf(event.model), context.model.ref) ? context.model.ref : refOf(event.model)
            const after = event.after
              ? { model: refOf(event.after.model), reason: PacerSummaryStream.reason(event.after.reason) }
              : said.after
            const next: Writing = {
              model,
              writer: { by: "cliproxypacer", ...(provider ? { provider } : {}), ...(cold ? { cold } : {}) },
              after,
            }
            // The provider's own compaction comes whole.
            return provider ? announce(sessionID, next) : thinks(sessionID, next)
          }),
      )
      const answer = yield* llm
        .compact(PacerSummaries.responses(withoutTail(prepared.request, split.keepID)), { mechanism: "endpoint", http })
        .pipe(
          Effect.timeoutOrElse({
            duration: PacerSummaries.WAIT,
            orElse: () => Effect.fail<PacerSummaries.Failure>("timeout"),
          }),
          Effect.mapError((failure) => ({ fallback: PacerSummaries.fallback(failure) })),
        )
      const header = seen.header
      const ref = header?.model ? refOf(header.model) : context.model.ref
      const wrote = sameRef(ref, context.model.ref) ? context.model : yield* resolveModel(context, ref)
      yield* spend(context.session.id, answer.usage && SessionUsage.record(answer.usage, (wrote ?? context.model).cost))
      const text = PacerSummaries.summaryOf(answer.replacement)
      if (text === undefined) return yield* Effect.fail({ fallback: PacerSummaries.fallback("unreadable") })
      if (!SummaryText.written(text))
        return yield* Effect.fail({ fallback: PacerSummaries.fallback("unreadable"), unwritten: true })
      const provider = header?.writer === "provider"
      const size = header?.tokens
        ? PacerSummaries.sizeFrom(header.tokens, answer.usage)
        : provider
          ? undefined
          : PacerSummaries.sizeOf(text, answer.usage)
      // A cold ask is cold whatever the header says: openforge sends the pick, so CLIProxyPacer answers `warm` on it.
      const cold = trigger.reason === "cold" || header?.cold
      return {
        text,
        ...(split.keepID ? { metadata: { keepID: split.keepID, ...split.metadata } } : {}),
        writer: {
          by: "cliproxypacer",
          ...(provider ? { provider } : {}),
          ...(cold !== undefined ? { cold } : {}),
          ...(header?.userMessages !== undefined ? { userMessages: header.userMessages } : {}),
        },
        model: ref,
        ...(size ? { size } : {}),
      }
    })

    /**
     * Once the context is within `PRECOMPUTE_LEAD` of the ceiling, summarizes everything before the latest response
     * in the background. That is the prefix the provider just processed, so the summary request reads it from the
     * prompt cache. The summary is held, not applied: swapping it in now would rewrite the prefix and throw away the
     * cache for every step until compaction is actually due. One summary is held per Session until compaction takes
     * it, or until it fails or falls too far behind, when a newer response replaces it.
     *
     * On a small window the lead is at most half the room the cycle started with, so the summary still covers more
     * than the previous one.
     */
    const precompute = Effect.fn("SessionCompaction.precompute")(function* <E>(
      load: Effect.Effect<SessionContext.Loaded, E>,
      given?: Estimate,
      answered?: Answered,
    ) {
      const settings = state.get()
      if (!settings.background || !settings.auto) return
      if (answered) {
        const most = calculateCeiling(answered.limit, settings.buffer) - PRECOMPUTE_LEAD - PRECOMPUTE_UNSEEN
        if (most === Number.POSITIVE_INFINITY) return
        if (answered.tokens && promptTokens(answered.tokens) > 0 && measuredTokens(answered.tokens) < most) return
      }
      const context = yield* load
      if (context.model.compaction?.type === "native") return
      // An unknown window has an infinite ceiling, which this never reaches. Past the ceiling it still starts: at the
      // end of a turn, the next prompt then swaps it in instead of waiting for a summary.
      const ceiling = calculateCeiling(context.model.limit, settings.buffer)
      const estimate = given ?? estimatePrompt(context)
      const first = context.messages.find((message) => hasMeasuredPrompt(message, context.model.ref))
      const cycleStart = first?.type === "assistant" && first.tokens ? promptTokens(first.tokens) : 0
      if (total(estimate) < ceiling - Math.min(PRECOMPUTE_LEAD, (ceiling - cycleStart) / 2)) return
      yield* startSummary(context)
    })

    const startSummary = Effect.fnUntraced(function* (context: SessionContext.Loaded) {
      const settings = state.get()
      const anchorIndex = context.messages.findLastIndex((message) => hasMeasuredPrompt(message, context.model.ref))
      const anchor = context.messages[anchorIndex]
      if (anchorIndex <= 0 || anchor?.type !== "assistant" || !anchor.tokens) return

      const sessionID = context.session.id
      const existing = precomputed.get(sessionID)
      const exit = existing?.fiber.pollUnsafe()
      const failed = exit !== undefined && Exit.isFailure(exit)
      const failures = (existing?.failures ?? 0) + (failed ? 1 : 0)
      if (existing) {
        const index = heldIndex(existing, context)
        if (index >= 0 && !failed && tailTokens(context, index) <= existing.tailLimit) return
        // Summarizing up to the same response again would repeat the same request.
        if (index >= 0 && (existing.keepID === anchor.id || failures >= PRECOMPUTE_MAX_FAILURES)) return
        yield* Effect.logInfo("background compaction replaced", {
          sessionID,
          keepID: existing.keepID,
          reason: index < 0 ? "history changed" : failed ? "failed" : "fell behind",
        })
        yield* Fiber.interrupt(existing.fiber)
        precomputed.delete(sessionID)
      }
      // After a model switch nothing is cached for the new model yet; wait until its first response has written it.
      if (
        anchor.model.providerID !== context.model.ref.providerID ||
        anchor.model.id !== context.model.ref.id ||
        anchor.model.variant !== context.model.ref.variant
      )
        return
      // The same once the latest response is older than the cache lifetime, as when the user comes back from a
      // break: the summary would write the whole prefix again, at the same time as the next request.
      const age = (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(anchor.time.created)
      if (age > cacheLifetime(context.model.cache?.ttl) - CACHE_MARGIN) return

      const model = yield* selectModel(context, settings.buffer, false)
      // openforge: where CLIProxyPacer writes the chat's summary itself (spec cliproxypacer-server-summaries), a summary
      // written here ahead would never be used.
      if ((yield* pacerWriter({ reason: "auto", context }, context))?.by === "cliproxypacer") return
      const usage: SessionUsage.Recorded[] = []
      const fiber = yield* summarize({ reason: "auto", context: model.context }, model.cap, settings.keep, {
        messages: context.messages.slice(0, anchorIndex),
        usage: (recorded) => usage.push(recorded),
      }).pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("background compaction failed", { sessionID, keepID: anchor.id, cause }),
        ),
        Effect.withSpan("SessionCompaction.background", {
          attributes: { "session.id": sessionID, "compaction.keep_id": anchor.id },
        }),
        Effect.forkIn(scope),
      )
      precomputed.set(sessionID, {
        firstID: context.messages[0]?.id,
        keepID: anchor.id,
        writer: model.context.model.ref,
        tailLimit: tailLimit(model.cap),
        failures,
        usage,
        fiber,
      })
    })

    /**
     * The held summary plus everything since it, kept verbatim, when it still describes this conversation and that
     * tail is short. Waits for a summary still being written. Undefined, after stopping the background work, when it
     * cannot be used; compaction then summarizes as usual. A summary is plain text, so it serves any model, but a
     * session that switched to native compaction compacts natively.
     */
    const usePrecomputed = Effect.fnUntraced(function* (
      trigger: Trigger,
      held: Precomputed,
      budget: number,
      native: boolean,
    ): Effect.fn.Return<Result | undefined> {
      const context = trigger.context
      const index = heldIndex(held, context)
      if (native || index < 0 || tailTokens(context, index) > tailLimit(budget)) {
        yield* Effect.logInfo("background compaction discarded", {
          sessionID: context.session.id,
          keepID: held.keepID,
          reason: native ? "native compaction" : index < 0 ? "history changed" : "tail too long",
        })
        yield* Fiber.interrupt(held.fiber)
        return undefined
      }

      const pending = held.fiber.pollUnsafe() === undefined
      const waitStarted = yield* Clock.currentTimeMillis
      const exit = yield* Fiber.await(held.fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(held.fiber)))
      yield* Effect.annotateCurrentSpan({
        "compaction.background.pending": pending,
        "compaction.background.wait_ms": (yield* Clock.currentTimeMillis) - waitStarted,
        "compaction.background.failed": Exit.isFailure(exit),
      })
      if (Exit.isFailure(exit)) return undefined
      // Background calls were billed as they finished; the compaction's message still shows what it cost.
      held.usage.forEach((usage) => addSpent(context.session.id, usage))
      // The kept messages start at the response the summary was written up to, so they hold the last step, and what no
      // request carried since.
      return {
        ...exit.value,
        metadata: {
          keepID: held.keepID,
          ...unreadMetadata(unreadStep(context.messages)),
          ...unsentMetadata(context.messages),
          ...exit.value.metadata,
        },
      }
    })

    const due = (context: SessionContext.Loaded, ceiling: number, estimate?: Estimate) => {
      const messages = context.messages
      // A compaction just completed; let the runner rebuild the request from it first. History sends what it kept that
      // no request carried after it, which is not new either.
      const last = messages.at(-1)
      if (last?.type === "compaction" && last.status === "completed") return false
      const first = messages[0]
      if (
        first?.type === "compaction" &&
        first.status === "completed" &&
        messages.length === 1 + SessionRecentText.moved(first)
      )
        return false
      // An encrypted native window estimates as nothing, so wait for a response to measure it.
      const measured = messages.findLastIndex((message) => hasMeasuredPrompt(message, context.model.ref))
      if (measured < messages.findLastIndex(SessionHistory.isNativeCompaction)) return false
      return total(estimate ?? estimatePrompt(context)) >= ceiling
    }

    /**
     *   first:  [E1 … E8][E9 E10]                  →  [S1 + "E9 E10"]
     *   again:  [S1 + "E9 E10"][E11 … E18][E19]    →  [S2 + "E19"]      S2 covers the whole current conversation
     *
     * The model is sent the whole conversation, including the tail kept beside the summary, then the summary prompt.
     * Keeping the normal request's prefix intact lets the summary reuse its prompt cache:
     *
     *   [system][S1 + "E9 E10"][E11 … E18][E19][prompt]    plus one nudge if the reply skips the template
     *
     * Later requests open with the checkpoint as one user message:
     *
     *   <conversation-checkpoint>
     *     <summary>S2</summary>
     *     <recent-context>E19</recent-context>
     *   </conversation-checkpoint>
     *   [new messages…]
     *
     * E = one exchange: a user message and the replies to it. S = a summary. [S + "…"] = one checkpoint: a summary
     * plus the newest `keep` tokens of messages, referenced by their first message and sent as text.
     *
     * A prompt that came after the last reply, which no request carried, is neither summarized nor sent as text: the
     * summary request ends at that reply, and the prompt follows the checkpoint as itself (`SessionRecentText.UNSENT`):
     *
     *   compacting:  [system][S1 + "E9 E10"][E11 … E18][prompt]           E19's user message U19 is not in it
     *   later:       [S2 + "…"][U19][new messages…]
     */
    const summarize = Effect.fnUntraced(function* (
      trigger: Trigger,
      budget: number,
      keep: number,
      background?: Background,
    ): Effect.fn.Return<Result, Failure> {
      const context = trigger.context
      const split = splitConversation(background?.messages ?? context.messages, keep, background === undefined)
      if (split === undefined) return yield* Effect.fail(NOTHING_TO_COMPACT)
      // A background summary covers all of its messages; what follows them is kept when it is swapped in. What no
      // request carried is kept as itself, so the summary request holds only what the model already read.
      const keepID = background ? undefined : split.keepID
      const messages = split.sent

      const previous = previousCompaction(messages)
      const prompt = ImageBudget.summaryPrompt(
        buildPrompt(
          previous !== undefined,
          previous?.summary.includes(LEGACY_HEADING) ?? false,
          yield* flags.enabled("compaction_jobs"),
        ),
        context.images !== undefined,
      )
      const headings = SUMMARY_TEMPLATE.split("\n").filter((line) => line.startsWith("##"))
      const filled = (text: string) => text.split("\n").some((line) => headings.includes(line.trim()))
      // Size the unchanged request with the last response's count plus an estimate of what came after it, at `Token`'s
      // size, as the rest of the summary is sized. Characters overstate a conversation whose old reasoning the provider
      // drops.
      // A hook can still make this request larger than that count; the provider then rejects it and it is resent as
      // text. An overflow already proved the count low, so it keeps the character estimate.
      const measured = trigger.reason === "overflow" ? undefined : measuredPrompt({ ...context, messages })
      // Building the request from a long chat takes 10-20 ms of its own.
      yield* EventLoop.turnsFor(messages.length)
      // A conversation under the budget goes out unchanged, so its output limit leaves the room it leaves, as the
      // step's did: a lower one would shrink Anthropic's manual thinking budget, which is fitted under it, and a
      // changed budget misses the steps' cached messages.
      const prepared = yield* prepare(context, messages, measured ? Math.min(budget, total(measured)) : budget)
      // The reply to the last step that ran on this conversation, unless a background summary leaves it out.
      const last = context.messages.findLast((message) => message.type === "assistant")?.id
      // openforge: the summary sends the thinking budget of the step whose request it continues, as the history before
      // that step's reply gives it (`SessionThinkingBudget`).
      const source = background?.messages ?? context.messages
      const reply = source.findIndex((message) => message.id === last)
      const chat = {
        limit: context.model.limit,
        peak: SessionThinkingBudget.peak(reply < 0 ? source : source.slice(0, reply), context.model.ref),
        threshold: threshold(context.model.limit),
        output: SessionModelRequest.outputLimit(context.model.limit),
        headroom: SessionModelRequest.WINDOW_HEADROOM,
      }

      // Hooks saw the request without the summary prompt, so it is appended here. A reply that ignores the
      // template gets one reminder before it counts as a failure.
      const send = (request: LLMRequest, size?: Estimate) =>
        Effect.gen(function* () {
          const prompted = SessionThinkingBudget.keep(
            fitOutput(
              { ...request, messages: [...stepBreakpoint(request, last).messages, Message.user(prompt)] },
              context.model.limit,
              size && { ...size, estimated: size.estimated + Token.estimate(prompt) },
            ),
            chat,
          )
          const reply = yield* stream(context, prompted, prepared, background)
          if (filled(reply.text)) return reply

          const nudged = SessionThinkingBudget.keep(
            fitOutput(
              { ...prompted, messages: [...prompted.messages, Message.user(NUDGE)] },
              context.model.limit,
              size && { ...size, estimated: size.estimated + Token.estimate(prompt) + Token.estimate(NUDGE) },
            ),
            chat,
          )
          const retry = yield* stream(context, nudged, prepared, background)
          if (filled(retry.text)) return retry
          return yield* Effect.fail<Failure>({
            error: {
              type: "compaction.failed",
              message: retry.text.trim()
                ? "Compaction summary did not match the required template"
                : "Compaction produced no summary",
            },
          })
        })

      const overhead = Token.estimate(prompt) + Token.estimate(NUDGE)
      // Automatic compaction starts past the ceiling, so the whole conversation is sent unchanged while the window can
      // still fit the summary. Below that, the history before the tail is sent instead, as before: unchanged when it fits,
      // which still reuses the cache for that shorter prefix, and as text otherwise. Dropping exchanges to make room
      // for the tail would leave them in neither the summary nor the tail. Where 15% of the window is under
      // `RESERVE_MIN`, the ceiling equals `summaryRoom`, so automatic compaction always takes this fallback.
      const fit =
        trigger.reason === "overflow"
          ? budget
          : Math.max(budget, summaryRoom(context.model.limit, prepared.request.maxTokens))
      const result = yield* deliver(
        trigger,
        prepared,
        budget - overhead,
        send,
        {
          fit: fit - overhead,
          history: withoutTail(prepared.request, keepID),
          measured,
          // The provider just rejected this conversation, so sending it unchanged again would be rejected too.
          text: trigger.reason === "overflow",
        },
        background,
      )
      if (!keepID) return result
      // A compaction hook may choose its own kept range.
      return { ...result, metadata: { keepID, ...split.metadata, ...result.metadata } }
    })

    /**
     *   endpoint:  [window]                      →  [U U][item]    the provider picks which messages to keep
     *   trigger:   [window][compaction_trigger]  →  [item]
     *                                            →  [U U][item]    we add the newest user messages within `keep`
     *
     * Later requests open with that replacement window in place of the history it covers:
     *
     *   [U U][item][new messages…]
     *
     * window = the previous compaction and everything since. item = one encrypted compaction item, which only
     * replays on the model that made it. U = a user message or automation task.
     */
    const compactNatively = Effect.fnUntraced(function* (
      trigger: Trigger,
      budget: number,
      keep: number,
    ): Effect.fn.Return<Result, Failure> {
      const context = trigger.context
      if (!context.messages.some((message) => SessionRecentText.messageToText(message, true)))
        return yield* Effect.fail(NOTHING_TO_COMPACT)
      const unsupported = (message: string) =>
        Effect.fail<Failure>({ error: { type: "provider.unsupported-operation", message } })
      const prepared = yield* prepare(context, context.messages, budget, "session")

      const toResult = (window: ReadonlyArray<Message>, usage: Usage | undefined) =>
        spend(context.session.id, usage && SessionUsage.record(usage, context.model.cost)).pipe(
          Effect.as<Result>({
            text: "",
            // Plain JSON, not the schema encoder: provider metadata can hold undefined entries, which it rejects.
            native: { messages: JSON.parse(JSON.stringify(window)) },
          }),
        )

      const send = (request: LLMRequest) => {
        if (ai.canCompact(request, { mechanism: "trigger" })) {
          return Effect.gen(function* () {
            const history = yield* SessionHistory.load(db, context.session.id, "local").pipe(Effect.orDie)
            const retained = recentUserMessages(history, context.model, keep)
            const response = yield* llm
              .compact(request, { ...prepared.options, mechanism: "trigger" })
              .pipe(Effect.provideContext(prepared.context ?? Context.empty()))
            return yield* toResult([...retained, Message.assistant(response.checkpoint)], response.usage)
          })
        }
        if (ai.canCompact(request)) {
          return llm
            .compact(request, { mechanism: "endpoint", http: prepared.options.http })
            .pipe(Effect.flatMap((response) => toResult(response.replacement, response.usage)))
        }
        return unsupported(`Native compaction is not supported for ${request.model.provider}/${request.model.api.name}`)
      }

      return yield* deliver(trigger, prepared, budget, send)
    })

    /**
     * Sends the request as-is if it is estimated to fit `shrink.fit`, else `shrink.history` as-is if it fits `target`,
     * and otherwise `shrink.history` as text aimed at `target` (see `flattenAndDropOldest`). `shrink.measured`, when
     * given, sizes the unchanged request until the provider rejects it; after that it is only sent as text.
     * Limits and estimates can be wrong, so until the provider rejects something as too long, a request that cannot
     * be made to fit is sent whole: unchanged, or as text once its media has to go. A "too long" rejection means the
     * estimate ran low, so the next attempts aim at 85%, 70%, 50%, then 35% of the first rejected request's estimate,
     * each shortening the transcript again from scratch, and a rejection after those gives up. A "payload too large"
     * rejection is about bytes, which inline media almost always accounts for, so one on the unchanged request resends
     * it as text, which carries no media, without counting; one on text counts as "too long". Other provider errors
     * resend the same request under the session's retry policy. A `Failure` from `send` is a reply that cannot be
     * used, and is never retried.
     */
    const deliver = Effect.fnUntraced(function* (
      trigger: Trigger,
      prepared: Prepared,
      target: number,
      send: (request: LLMRequest, size?: Estimate) => Effect.Effect<Result, AIError | Failure>,
      shrink: {
        readonly fit: number
        readonly history: LLMRequest
        readonly measured?: Estimate
        readonly text?: boolean
      } = {
        fit: target,
        history: prepared.request,
      },
      background?: Background,
    ): Effect.fn.Return<Result, Failure> {
      const context = trigger.context
      if (prepared.event.result) return yield* fromHook(context, prepared.event.result, background)

      // An outage moves to another of CPP's addresses, as a step's does; the client sends the retry there.
      const policy = yield* SessionRunnerRetry.policy(context.session.id, undefined, endpoints)
      let rejections = 0
      let rejected: number | undefined
      let asText = shrink.text ?? false
      let fit = shrink.fit

      while (true) {
        const measured = rejections === 0 ? shrink.measured : undefined
        const unchanged = asText
          ? undefined
          : (measured ? total(measured) : estimateRequest(prepared.request)) <= fit
            ? prepared.request
            : estimateRequest(shrink.history) <= target
              ? shrink.history
              : undefined
        // The history before the tail fits by its characters, which then size it, also when it is the whole request:
        // when nothing after the last reply was sent, there is no tail to take off.
        const history = measured !== undefined && total(measured) > fit && unchanged === shrink.history
        const request =
          unchanged ??
          flattenAndDropOldest(shrink.history, context, target) ??
          (rejections > 0
            ? undefined
            : asText
              ? flattenAndDropOldest(shrink.history, context, Number.POSITIVE_INFINITY)
              : shrink.history)
        if (!request) {
          return yield* Effect.fail<Failure>({
            error: {
              type: "compaction.failed",
              message:
                "The compaction request cannot be reduced further without losing the latest exchange or checkpoint",
            },
          })
        }

        const size = request === prepared.request && !history ? measured : undefined
        const attempt = yield* Effect.result(send(request, size))
        if (Result.isSuccess(attempt)) return attempt.success
        const cause = attempt.failure
        if (!(cause instanceof AIError)) return yield* Effect.fail(cause)
        const error = toSessionError(cause)
        const tooLarge = cause.reason._tag === "PayloadTooLarge"

        if (
          (tooLarge || cause.reason._tag === "MediaLimit") &&
          (request === prepared.request || request === shrink.history)
        ) {
          asText = true
          policy.changed()
          continue
        }

        if (tooLarge || cause.reason._tag === "ContextOverflow") {
          const step = SHRINK_STEPS[rejections]
          if (step === undefined) return yield* Effect.fail<Failure>({ error })
          rejected ??= size ? total(size) : estimateRequest(request)
          // The characters can still say a rejected request fits, so the conversation or the history before the tail
          // only goes out again as text.
          if (size || request === shrink.history) asText = true
          target = Math.floor(rejected * step)
          fit = target
          rejections++
          policy.changed()
          continue
        }

        // CPP's ask is answered as well without the summary (the step goes out again, moved or cold), so its model
        // having no free login, or none CPP can reach, is not waited out here: the ask's next pick writes it, if any.
        if (
          (trigger.reason === "move" || trigger.reason === "cold") &&
          (PacerAnswers.noLogin(context.model.ref, cause) || PacerAnswers.noReachable(context.model.ref, cause))
        )
          return yield* Effect.fail<Failure>({ error, refused: true })

        const decision = yield* policy({
          cause,
          error,
          agent: context.agent.id,
          model: context.model.ref,
          hook: prepared.retry,
          retry: cause.isRetryable,
        })
        if (!decision.retry) return yield* Effect.fail<Failure>({ error })
        yield* Effect.raceFirst(
          Effect.sleep(decision.delay),
          SessionRunnerRetry.movedFrom(endpoints, decision.outageAt),
        )
      }
    })

    /**
     * History that has to change is sent as text rather than as edited messages: `[previous compaction][transcript]`,
     * the conversation since that compaction as one text message. A previous summary always stays in front, while
     * its verbatim recent part becomes the oldest transcript entry; a previous native window stays exactly as the
     * provider made it. The transcript has no tool definitions, which the summary does not need and which no longer
     * share a cached prefix, and leaves out reasoning, media, and instruction updates.
     *
     * When the whole transcript does not fit, exchanges are shortened oldest first, one level at a time, until it
     * does (see `flattenMessage` for the levels): every exchange reaches a level before any reaches the next, so
     * detail is lost from the oldest history first and whole exchanges are omitted only as a last resort. The newest
     * exchange is never omitted; undefined when the transcript cannot fit even so.
     */
    const flattenAndDropOldest = (request: LLMRequest, context: SessionContext.Loaded, target: number) => {
      const previous = previousCompaction(context.messages)
      const end =
        request.messages.findLastIndex(
          (message) =>
            (previous !== undefined && message.id === previous.id) ||
            message.content.some((part) => part.type === "compaction"),
        ) + 1
      const summary = previous !== undefined && !SessionHistory.isNativeCompaction(previous) ? previous : undefined
      // TODO: Read the previous summary from the hooked request once it no longer merges summary and recent into one
      // message. Until then it is rebuilt from storage, which drops a compaction hook's edits to that message.
      const lead = summary
        ? toLLMMessages([{ ...summary, metadata: { ...summary.metadata, recent: "" } }], context.model.ref)
        : request.messages.slice(0, end)
      const recent = summary ? SessionRecentText.kept(summary) : ""

      // A user message and everything after it, up to the next one, is one exchange. Each is rendered at every level
      // once, so shortening is running arithmetic over these sizes. The previous summary's recent part is already
      // shortened text: whole until it is omitted.
      const exchanges = [
        ...(recent ? [TRANSCRIPT_LEVELS.map((level) => (level === OMITTED ? "" : recent))] : []),
        ...request.messages
          .slice(end)
          .reduce<Message[][]>((groups, message) => {
            if (message.role === "user" || groups.length === 0) groups.push([message])
            else groups[groups.length - 1].push(message)
            return groups
          }, [])
          .map((group) =>
            TRANSCRIPT_LEVELS.map((level) =>
              group
                .map((message) => flattenMessage(message, level))
                .filter(Boolean)
                .join("\n"),
            ),
          )
          .filter((renders) => renders[0]),
      ]
      if (exchanges.length === 0) return undefined
      const note = (omitted: number) =>
        omitted ? `[${omitted} older ${omitted === 1 ? "exchange" : "exchanges"} omitted]\n\n` : ""
      const size = (text: string) => (text ? Token.estimate(text) + 1 : 0)
      // Room for the longest possible note is set aside before choosing what to keep.
      const room =
        target -
        estimateRequest({ system: request.system, tools: [], messages: lead }) -
        Token.estimate(note(exchanges.length))

      const levels = exchanges.map(() => 0)
      let total = exchanges.reduce((sum, renders) => sum + size(renders[0]), 0)
      const newest = exchanges.length - 1
      for (const level of TRANSCRIPT_LEVELS.slice(1)) {
        for (let index = 0; index < exchanges.length && total > room; index++) {
          // The newest exchange is what the summary most needs; it is shortened but never left out.
          if (index === newest && !exchanges[index][level]) continue
          total += size(exchanges[index][level]) - size(exchanges[index][levels[index]])
          levels[index] = level
        }
      }
      if (total > room) return undefined

      // Includes exchanges with no user text, which are already gone at `USER_ONLY`.
      const omitted = levels.filter((level, index) => !exchanges[index][level]).length
      const text = exchanges
        .map((renders, index) => renders[levels[index]])
        .filter(Boolean)
        .join("\n\n")
      return { ...request, tools: [], messages: [...lead, Message.user(note(omitted) + text)] }
    }

    const stream = (
      context: SessionContext.Loaded,
      request: LLMRequest,
      prepared: Pick<SessionModelRequest.Prepared, "options" | "context">,
      background?: Background,
    ) => {
      const sessionID = context.session.id
      const unusable = (error: SessionError.Error) => Effect.fail<Failure>({ error })
      let usage: Usage | undefined
      let thought = false

      return llm.stream(request, prepared.options).pipe(
        Stream.provideContext(prepared.context ?? Context.empty()),
        Stream.runFoldEffect(
          (): Streamed => ({ text: "" }),
          (streamed, event): Effect.Effect<Streamed, AIError | Failure> => {
            if (event.type === "reasoning-delta") thought = true
            if (event.type === "text-delta") {
              const next = { ...streamed, text: streamed.text + event.text }
              if (background) return Effect.succeed(next)
              return streams(sessionID, event.text).pipe(Effect.as(next))
            }

            if (event.type !== "finish") return Effect.succeed(streamed)
            usage = event.usage
            return spend(sessionID, SessionUsage.record(event.usage, context.model.cost), background?.usage).pipe(
              Effect.andThen((): Effect.Effect<Streamed, AIError | Failure> => {
                switch (event.reason) {
                  case "unknown":
                    return Effect.fail(
                      new AIError({
                        reason: new AIError.Provider({
                          message: "The provider response ended with an unknown finish reason.",
                          problem: "incomplete-stream",
                        }),
                      }),
                    )
                  case "error":
                    return Effect.fail(
                      new AIError({
                        reason: new AIError.Provider({ message: "Compaction generation failed", problem: "unknown" }),
                      }),
                    )
                  case "length":
                    return unusable({
                      type: "compaction.failed",
                      message: "Compaction summary reached the output token limit",
                    })
                  case "content-filter":
                    return unusable(contentFilterError("Compaction summary was blocked by the provider", event.detail))
                  default:
                    return Effect.succeed(streamed)
                }
              }),
            )
          },
        ),
        // Each request, also one after another that streamed text (a retry, a reminder of the template), starts anew.
        (sent) =>
          Effect.suspend(() => {
            const current = background ? undefined : writing.get(sessionID)
            return current ? thinks(sessionID, current.said).pipe(Effect.andThen(sent)) : sent
          }),
        Effect.map((streamed): Streamed => {
          const size = PacerSummaries.sizeOf(streamed.text, usage, thought)
          return size ? { ...streamed, size } : streamed
        }),
      )
    }

    /**
     * The conversation as the runner would send it, after request hooks.
     *
     * The output limit leaves room for `budget`, the most `deliver` sends (a summary's own, smaller conversation
     * passes its size instead). The request prepared here can be larger when the conversation overshot the threshold,
     * and is only shrunk to fit after hooks have seen it, so sizing the output to it would leave next to no room. A
     * prompt the estimate undersells is rejected and shrunk like any other.
     */
    const prepare = (
      context: SessionContext.Loaded,
      messages: ReadonlyArray<SessionMessage.Info>,
      budget: number,
      webSocket?: "session",
    ) => {
      const base = transcript(context, messages)
      return requests.compaction({
        session: context.session,
        agent: context.agent.id,
        model: context.model,
        tools: context.tools,
        system: base.system,
        start: base.start,
        messages: base.messages,
        stored: messages,
        webSocket,
        inputTokens: { measured: budget, estimated: 0 },
        // The summary's model gets the chat's optimized images only when they fit it too.
        images: context.images && ImageFit.forModel(context.model),
        pins: context.pins,
      })
    }

    /** A request hook supplied the summary itself, so no model call happens. */
    const fromHook = (context: SessionContext.Loaded, supplied: SessionCompactionResult, background?: Background) => {
      const usage = supplied.tokens && {
        tokens: supplied.tokens,
        cost: SessionUsage.calculateCost(context.model.cost, supplied.tokens),
      }
      return spend(context.session.id, usage, background?.usage).pipe(
        Effect.as<Result>({
          text: supplied.summary,
          native: supplied.native,
          metadata: supplied.metadata,
        }),
      )
    }

    /**
     * Each model call is billed as soon as it finishes, so failed and interrupted compactions are billed too. The
     * compaction's message shows the total across all of its calls. A session never runs two compactions at once;
     * a background summary keeps its own total until a compaction takes it.
     */
    const spent = new Map<SessionContext.Loaded["session"]["id"], SessionUsage.Recorded>()
    const addSpent = (sessionID: SessionContext.Loaded["session"]["id"], usage: SessionUsage.Recorded) => {
      const total = spent.get(sessionID)
      spent.set(sessionID, total ? SessionUsage.add(total, usage) : usage)
    }
    const spend = (
      sessionID: SessionContext.Loaded["session"]["id"],
      usage: SessionUsage.Recorded | undefined,
      record = (recorded: SessionUsage.Recorded) => addSpent(sessionID, recorded),
    ) =>
      Effect.gen(function* () {
        if (!usage) return
        record(usage)
        yield* bus.publish(SessionEvent.UsageRecorded, { sessionID, source: "compaction", ...usage })
      })

    const publish = Effect.fnUntraced(function* (
      trigger: Trigger,
      outcome: Result | Failure,
    ): Effect.fn.Return<Outcome> {
      const context = trigger.context
      const sessionID = context.session.id
      const reason = trigger.reason === "manual" ? "manual" : "auto"
      const usage = spent.get(sessionID)

      if ("error" in outcome) {
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason,
          inputID: trigger.reason === "manual" ? trigger.inputID : undefined,
          error: outcome.error,
          ...usage,
        })
        return { status: "failed", error: outcome.error }
      }

      // Read when the compaction lands, not when its summary was written: a background summary may predate them.
      const lists = (yield* flags.enabled("compaction_jobs"))
        ? {
            subagents: yield* SessionCompactionSubagents.collect(store, jobs, sessionID),
            background: yield* SessionCompactionBackground.collect(jobs, sessionID),
          }
        : {}
      // openforge: the cores of the skills the chat opened since the summary before come back after this one.
      const cores = yield* SessionCompactionSkills.collect(fs, skills, context.messages)
      const listed = Object.fromEntries(
        Object.entries({ ...lists, [SessionCompactionSkills.KEY]: cores }).filter(([, items]) => items.length > 0),
      )
      const metadata: Record<string, unknown> = {
        ...listed,
        ...outcome.metadata,
        ...(outcome.native === undefined ? { [UNVERIFIED]: true } : {}),
      }

      yield* bus.publish(
        SessionEvent.Compaction.Ended,
        {
          sessionID,
          reason,
          model: outcome.model ?? context.model.ref,
          credentialID: outcome.model === undefined ? context.model.credentialID : undefined,
          native: outcome.native,
          // openforge: every summary is stored here, whoever wrote it.
          text: SummaryText.clean(outcome.text),
          ...(outcome.writer ? { writer: outcome.writer } : {}),
          ...(outcome.size ? { size: outcome.size } : {}),
          ...usage,
        },
        {
          // History rebuilds a summary's recent part from `keepID` at every load, so whether it cuts tool inputs is
          // recorded here, once, when the compaction is written.
          metadata: metadata.keepID ? { ...metadata, [SessionRecentText.CUT_INPUTS]: "cut" } : metadata,
        },
      )
      return { status: "completed" }
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      auto: () => state.get().auto,
      threshold,
      // A manual compaction settles through its `/compact` inbox item, which the runner owns.
      compact: (trigger) =>
        compact(trigger).pipe(
          Effect.onInterrupt(() =>
            trigger.reason === "manual"
              ? Effect.void
              : publish(trigger, { error: { type: "compaction.interrupted", message: "Compaction was interrupted" } }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              spent.delete(trigger.context.session.id)
              writing.delete(trigger.context.session.id)
            }),
          ),
        ),
      precompute,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    Bus.node,
    Database.node,
    aiClient,
    Model.node,
    SessionModelRequest.node,
    SessionRunnerModel.node,
    PacerSummaries.node,
    PacerEndpoint.node,
    Flag.node,
    Job.node,
    aiClient,
    Model.node,
    SessionModelRequest.node,
    SessionRunnerModel.node,
    SessionStore.node,
    Skill.node,
    FSUtil.node,
  ],
})

/**
 * Where the messages kept beside a held summary start, or -1 when the summary no longer describes this
 * conversation: a compaction or revert since replaced its start.
 */
const heldIndex = (held: Precomputed, context: SessionContext.Loaded) => {
  if (held.firstID !== context.messages[0]?.id) return -1
  return context.messages.findIndex((message) => message.id === held.keepID)
}

/** Estimated text a swapped-in summary keeps verbatim: every message from `index` on. */
const tailTokens = (context: SessionContext.Loaded, index: number) =>
  Token.estimate(
    context.messages
      .slice(index)
      .map((message) => SessionRecentText.messageToText(message, true))
      .filter(Boolean)
      .join("\n\n"),
  )

const tailLimit = (budget: number) => Math.floor(budget * PRECOMPUTED_TAIL_SHARE)

export const promptTokens = (tokens: { input: number; cache: { read: number; write: number } }) =>
  tokens.input + tokens.cache.read + tokens.cache.write

/** A response's prompt and its own output: what the next request sends of it. */
const measuredTokens = (tokens: TokenUsage.Info) => promptTokens(tokens) + tokens.output + tokens.reasoning

const DURATION_UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** Milliseconds a prompt cache entry lives, from a `cache.ttl` such as "5m" or "1h". */
const cacheLifetime = (ttl: string | undefined) => {
  const match = ttl?.match(/^(\d+)(ms|s|m|h|d)$/)
  return match ? Number(match[1]) * DURATION_UNITS[match[2] as keyof typeof DURATION_UNITS] : CACHE_LIFETIME
}

/** History loads from the latest completed compaction, so a previous one is always the first message. */
const previousCompaction = (messages: ReadonlyArray<SessionMessage.Info>) => {
  const [first] = messages
  return first?.type === "compaction" && first.status === "completed" ? first : undefined
}

const transcript = (context: SessionContext.Loaded, messages: ReadonlyArray<SessionMessage.Info>) =>
  SessionModelRequest.baseTranscript({
    agent: context.agent.info,
    model: context.model,
    tools: context.tools,
    initial: context.initial,
    messages,
    shares: context.shares,
  })

/**
 * The newest messages within `keep` tokens, from `keepID` on, are kept verbatim beside the summary. A compaction
 * between a step's tool calls and the request that would read their results keeps that step too, its results whole up
 * to `unreadChars` (`metadata`, `SessionRecentText.UNREAD`): a summary written from the requests the model saw has
 * none of them. What came after the last assistant message, which no request carried, is always kept, and sent after
 * the checkpoint as itself (`SessionRecentText.UNSENT`): the summary is written from `sent`, the messages before it.
 * Undefined when there is nothing to compact, or nothing but those. `unsentKept` false, as for a background summary,
 * which covers what came before a response, treats the messages as all sent.
 */
const splitConversation = (messages: ReadonlyArray<SessionMessage.Info>, keep: number, unsentKept = true) => {
  const entries = messages.flatMap((message) => {
    const text = SessionRecentText.messageToText(message, true)
    return text ? [{ message, text }] : []
  })
  if (entries.length === 0) return undefined
  const unsent = unsentKept ? SessionRecentText.unsent(messages) : -1
  const sent = unsent < 0 ? messages : messages.slice(0, unsent)
  const previous = previousCompaction(messages)
  if (
    unsent >= 0 &&
    !sent.some((message) => SessionRecentText.messageToText(message, true)) &&
    !(previous && SessionRecentText.kept(previous))
  )
    return undefined

  const start = recentStart(entries, keep, previous)
  const step = unreadStep(messages)
  const unread = step ? entries.findIndex((entry) => entry.message.id === step.id) : -1
  const from = Math.min(
    ...[entries[start], entries[unread]].map((entry) => (entry ? messages.indexOf(entry.message) : messages.length)),
    unsent < 0 ? messages.length : unsent,
  )
  return {
    keepID: messages[from]?.id,
    sent,
    metadata: { ...unreadMetadata(unread < 0 ? undefined : step), ...unsentMetadata(messages, unsent) },
  }
}

const unsentMetadata = (messages: ReadonlyArray<SessionMessage.Info>, index = SessionRecentText.unsent(messages)) =>
  index < 0 ? {} : { [SessionRecentText.UNSENT]: messages[index].id }

/** The last step, when its local tool calls settled after the request that made them: the model has not read them. */
const unreadStep = (messages: ReadonlyArray<SessionMessage.Info>) => {
  const last = messages.findLast((message) => message.type === "assistant")
  if (last?.type !== "assistant") return undefined
  const settled = last.content.some(
    (part) =>
      part.type === "tool" &&
      part.executed !== true &&
      (part.state.status === "completed" || part.state.status === "error"),
  )
  return settled ? last : undefined
}

const unreadMetadata = (step: SessionMessage.Info | undefined) => (step ? { [SessionRecentText.UNREAD]: step.id } : {})

/**
 * The characters an unread step's results keep whole beside a summary, together: as much as `tailLimit` lets a summary
 * keep verbatim, at most a quarter of `ceiling`, at the chat's own characters a token; beyond it they are cut as the
 * rest of the recent part is. Whole, they could take the request after the compaction past the point, and compact
 * again at the next step, or past the window, where the provider's rejection leaves nothing to compact.
 */
const unreadChars = (context: SessionContext.Loaded, ceiling: number, keep: number) =>
  Math.floor(
    Math.min(Math.max(keep * 2, UNREAD_TAIL_MIN), Math.floor(ceiling * UNREAD_TAIL_SHARE)) * charsPerToken(context),
  )

/** The request without the retained tail, which starts at the message with ID `from`. */
const withoutTail = (request: LLMRequest, from: SessionMessage.ID | undefined) => {
  const index = from === undefined ? -1 : request.messages.findIndex((message) => message.id === from)
  if (index < 0) return request
  return { ...request, messages: request.messages.slice(0, index) }
}

/**
 * The request with its conversation cache breakpoint where the step that `reply` answered placed it: on that step's
 * last message, not moved onto what follows (the reply, the summary prompt), which gets one only from a breakpoint the
 * step left unused. The summary's bytes are then the step's up to there, markers included, and it reads exactly what
 * the step cached, however many blocks the reply adds. Unchanged when `reply` is not in it, as in a background summary
 * or the history before the kept tail, and on routes that place no breakpoints.
 */
const stepBreakpoint = (request: LLMRequest, reply: SessionMessage.ID | undefined) => {
  const end = reply === undefined ? -1 : request.messages.findIndex((message) => message.id === reply)
  if (end <= 0) return request
  const step = applyCachePolicy({ ...request, messages: request.messages.slice(0, end) })
  return { ...request, messages: [...step.messages, ...request.messages.slice(end)] }
}

const recentStart = (
  entries: ReadonlyArray<{ readonly message: SessionMessage.Info; readonly text: string }>,
  keep: number,
  previous: SessionMessage.CompactionCompleted | undefined,
) => {
  // The tail is sent as text and each message carries its own tool calls and results, so it can start at any
  // message. One token more per message covers the separator between them and rounding, so the joined text stays
  // within `keep`. A newest message larger than `keep` on its own is summarized with the rest.
  const start = oldestToDrop(entries, (entry) => Token.estimate(entry.text) + 1, keep)
  if (start > 0) return start

  // Everything fits. Keep only the latest exchange rather than duplicating the whole conversation beside the summary.
  const latestInput = entries.findLastIndex((entry) => SessionTaskInput.is(entry.message))
  if (latestInput > 0) return latestInput

  // One exchange, nothing older. Summarize it all and keep nothing, unless a previous summary already
  // kept recent text, in which case keep everything and summarize only the summary before it. What no request carried
  // is kept either way (`splitConversation`).
  return previous && SessionRecentText.kept(previous) ? 0 : entries.length
}

const oldestToDrop = <T>(items: ReadonlyArray<T>, size: (item: T) => number, budget: number) => {
  let total = 0
  let start = items.length
  while (start > 0) {
    const next = total + size(items[start - 1])
    if (next > budget) break
    total = next
    start--
  }
  return start
}

/** One request message as transcript lines at a shortening level. Empty for what that level leaves out. */
const flattenMessage = (message: Message, level: number) => {
  if (message.role === "system" || level === OMITTED) return ""
  if (level >= USER_ONLY && message.role !== "user") return ""
  return message.content
    .flatMap((part) => {
      if (part.type === "text") {
        if (!part.text) return []
        const text = level >= USER_ONLY ? clip(part.text) : part.text
        return [`[${message.role === "user" ? "User" : "Assistant"}]: ${text}`]
      }
      if (level >= USER_ONLY) return []
      if (part.type === "media") return [`[${part.media.mediaType} omitted]`]
      if (part.type === "tool-call") {
        const input = JSON.stringify(part.input) ?? ""
        return [`[Assistant tool call]: ${part.name}(${level >= OUTPUTS_REMOVED ? clip(input) : input})`]
      }
      if (part.type !== "tool-result") return []
      const result = part.result
      const label = result.type === "error" ? "Tool error" : "Tool result"
      if (level >= OUTPUTS_REMOVED) return [`[${label} omitted]`]
      const output =
        result.type === "content"
          ? SessionRecentText.serializeToolContent(result.value)
          : typeof result.value === "string"
            ? result.value
            : (JSON.stringify(result.value) ?? "")
      return [`[${label}]: ${level >= OUTPUTS_CLIPPED ? clip(output) : output}`]
    })
    .join("\n")
}

/** `value` cut to `TRANSCRIPT_CLIP` characters from its start and end, never splitting a surrogate pair. */
const clip = (value: string) => {
  if (value.length <= TRANSCRIPT_CLIP) return value
  const chars = Array.from(value)
  if (chars.length <= TRANSCRIPT_CLIP) return value
  const half = TRANSCRIPT_CLIP / 2
  const omitted = chars.length - TRANSCRIPT_CLIP
  return `${chars.slice(0, half).join("")}\n[… ${omitted} characters omitted …]\n${chars.slice(-half).join("")}`
}

/** Keep whole user messages and automation tasks within the token budget, excluding other synthetic context. */
export const recentUserMessages = (
  messages: ReadonlyArray<SessionMessage.Info>,
  model: Pick<SessionContext.Loaded["model"], "ref" | "capabilities" | "model">,
  keep: number,
) => {
  const users = messages.filter(SessionTaskInput.is).map((message) => ({ ...message, skills: undefined }))
  const sendable = SessionModelRequest.boundStateless(
    SessionModelRequest.boundMedia(
      SessionModelRequest.unsupportedParts(
        toLLMMessages(users, model.ref),
        model.capabilities,
        model.model.provider,
        model.model.api.name,
      ),
    ),
    ImageCut.limits(model.ref),
  )
  return sendable.slice(oldestToDrop(sendable, estimateMessage, keep))
}

const total = (estimate: Estimate) => estimate.measured + estimate.estimated

export const estimateContext = (context: SessionContext.Loaded) => total(estimatePrompt(context))

/**
 * The size of the prompt `context` sends: the latest response's count, and what came after it at the characters a
 * token held in the request that response answered (`charsPerToken`). With no count yet, all of it at
 * `PROMPT_CHARS_PER_TOKEN`. It decides when a chat compacts and the step's output limit.
 */
export const estimatePrompt = (context: SessionContext.Loaded): Estimate => promptSize(context, true)

/**
 * The prompt's size as `estimatePrompt` has it, or, not `learned`, with what came after the count at `Token`'s size:
 * the scale a summary request is sized and shrunk on (`deliver`, `flattenAndDropOldest`), which the sizes it starts
 * from (the overflow's budget, the unchanged request's) stay on.
 */
const promptSize = (context: SessionContext.Loaded, learned: boolean): Estimate => {
  const anchorIndex = context.messages.findLastIndex((message) => hasMeasuredPrompt(message, context.model.ref))
  const anchor = context.messages[anchorIndex]
  const sent = sentFor(context, context.messages.slice(Math.max(0, anchorIndex)))
  // The anchor's usage covers its own output, but not its local tool results, which the provider never saw.
  const unmeasured = sent.messages.filter((message) => message.role !== "assistant" || message.id !== anchor?.id)

  if (anchor?.type !== "assistant" || !anchor.tokens)
    return {
      measured: 0,
      estimated: estimateRequest(
        { system: sent.system, tools: context.tools.definitions, messages: unmeasured },
        context.images,
        (text) => Token.estimate(text, learned ? PROMPT_CHARS_PER_TOKEN : Token.CHARS_PER_TOKEN),
      ),
    }

  const tokens = anchor.tokens
  const ratio = learned ? charsPerToken(context) : Token.CHARS_PER_TOKEN
  return {
    measured: measuredTokens(tokens),
    estimated: unmeasured.reduce(
      (sum, message) => sum + estimateMessage(message, context.images, (text) => Token.estimate(text, ratio)),
      0,
    ),
  }
}

/**
 * The characters a token of text held in the request the latest measured response answered, the chat's own: its
 * measured prompt, less what its media is estimated at, over its text. `PROMPT_CHARS_PER_TOKEN` with no such response,
 * while that request holds too little text to tell, or a native window, whose tokens have no text to count.
 */
const charsPerToken = (context: SessionContext.Loaded) => {
  const anchorIndex = context.messages.findLastIndex((message) => hasMeasuredPrompt(message, context.model.ref))
  const anchor = context.messages[anchorIndex]
  if (anchor?.type !== "assistant" || !anchor.tokens) return PROMPT_CHARS_PER_TOKEN
  const prompt = anchor.tokens.input + anchor.tokens.cache.read + anchor.tokens.cache.write
  const before = context.messages.slice(0, anchorIndex)
  if (before.some(SessionHistory.isNativeCompaction)) return PROMPT_CHARS_PER_TOKEN
  const sent = sentFor(context, before)
  const request = { system: sent.system, tools: context.tools.definitions, messages: sent.messages }
  const media = estimateRequest(request, context.images, () => 0)
  const chars = estimateRequest(request, context.images, (text) => text.length) - media
  if (chars < LEARN_MIN_CHARS || prompt <= media) return PROMPT_CHARS_PER_TOKEN
  return Math.min(Token.CHARS_PER_TOKEN, Math.max(LEARNED_CHARS_PER_TOKEN_MIN, chars / (prompt - media)))
}

/** The system and messages a request sends for `messages`, after the runner's unsupported-media and image passes. */
const sentFor = (context: SessionContext.Loaded, messages: ReadonlyArray<SessionMessage.Info>) => {
  const base = transcript(context, messages)
  // TODO: Pass compaction history the runner has already shaped. This and `recentUserMessages` repeat the
  // runner's unsupported-media and image-budget passes; here the image budget only sees images since the anchor,
  // so image-heavy sessions can estimate high.
  const supported = SessionModelRequest.boundMedia(
    SessionModelRequest.unsupportedParts(
      base.messages,
      context.model.capabilities,
      context.model.model.provider,
      context.model.model.api.name,
      { content: false },
    ),
  )
  return {
    system: base.system,
    messages: context.images
      ? ImageBudget.bound(supported, ImageFit.requestLimits(context.images))
      : SessionModelRequest.boundStateless(supported, ImageCut.limits(context.model.ref)),
  }
}

/**
 * The largest request the model takes while leaving room for its reply: `RESERVE_SHARE` of the window, or
 * `RESERVE_MIN` when that is more. A summary request that must be shrunk is aimed at the same size. A window too small
 * to give up `RESERVE_MIN` keeps `RESERVE_SHARE`. The model's compaction point (`limit.compact`, a CLIProxyPacer
 * client's threshold) is a ceiling as it is, with no reserve taken off it; the lower of the two wins.
 */
export const calculateCeiling = (limit: SessionContext.Loaded["model"]["limit"], buffer: Settings["buffer"]) => {
  const point = limit.compact ?? Number.POSITIVE_INFINITY
  // With no window at all, only the compaction point or a provider rejection can limit the request.
  const window = inputWindow(limit)
  if (window <= 0) return point
  const tokens = typeof buffer === "string" ? Math.round((window * Number.parseFloat(buffer)) / 100) : buffer
  // A buffer that leaves no room, such as one set for a larger model, is ignored.
  if (tokens !== undefined && tokens < window) return Math.min(point, window - tokens)
  return Math.min(
    point,
    window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0),
  )
}

/**
 * The largest summary request that leaves `RESERVE_MIN` of the window for the summary, or less when the request
 * cannot generate that much. Zero for an unknown window. The model's own window, whatever its compaction point.
 */
const summaryRoom = (limit: SessionContext.Loaded["model"]["limit"], output = RESERVE_MIN) =>
  Math.max(0, inputWindow(limit) - Math.min(RESERVE_MIN, output))

/**
 * The largest prompt the model takes, or 0 when unknown. Unknown limits are reported as 0, and an unknown input limit
 * falls back to the context window. The context window also holds the reply, so an input limit above it, as some
 * catalogs and config overrides report, cannot be used in full.
 */
export const inputWindow = (limit: SessionContext.Loaded["model"]["limit"]) =>
  limit.input && limit.context ? Math.min(limit.input, limit.context) : limit.input || limit.context

/**
 * Another provider's count may describe a native window this model cannot replay. History then holds the original
 * messages that window stood for, which the count leaves out, so only the current provider's counts are trusted.
 */
const hasMeasuredPrompt = (message: SessionMessage.Info, model: SessionContext.Loaded["model"]["ref"]) =>
  message.type === "assistant" &&
  message.model.providerID === model.providerID &&
  !message.error &&
  message.tokens !== undefined &&
  promptTokens(message.tokens) > 0

/** The prompt size, only while the model, variant and agent that were measured still match; they shape the request. */
const measuredPrompt = (context: SessionContext.Loaded) => {
  const anchor = context.messages.findLast((message) => hasMeasuredPrompt(message, context.model.ref))
  if (
    anchor?.type !== "assistant" ||
    anchor.model.id !== context.model.ref.id ||
    anchor.model.variant !== context.model.ref.variant ||
    anchor.agent !== context.agent.id
  )
    return undefined
  return promptSize(context, false)
}

/**
 * `prepare` sizes the output limit for a request of `budget` tokens, but `deliver` can send a larger one when it
 * cannot shrink the conversation further. Lower the limit to the room the request being sent leaves in the window,
 * so the input and the requested output never exceed the window by our own estimate.
 *
 * The limit leaves the same margin for a low estimate that primary requests do. `deliver` aims at about 90% of the
 * window, so that margin alone would cut a summary near its target to the minimum; there it still gets up to
 * `SUMMARY_OUTPUT_FLOOR` of the room left without the margin.
 */
const fitOutput = (request: LLMRequest, limit: SessionContext.Loaded["model"]["limit"], size?: Estimate) => {
  const current = request.maxTokens
  if (current === undefined) return request
  const input = size ?? { measured: 0, estimated: estimateRequest(request) }
  const maxTokens = Math.min(
    current,
    Math.max(
      SessionModelRequest.outputLimit(limit, input),
      Math.min(SUMMARY_OUTPUT_FLOOR, SessionModelRequest.outputLimit(limit, { measured: total(input), estimated: 0 })),
    ),
  )
  if (maxTokens === current) return request
  return { ...request, maxTokens }
}

/** The tokens a request's text is put at; media has its own estimates. */
type Count = (text: string) => number

// `exact`: images count the visual tokens that model reads them as (`ImageFit.visualTokens`).
const estimateRequest = (
  request: Pick<LLMRequest, "system" | "tools" | "messages">,
  exact?: ImageFit.Model,
  count: Count = Token.estimate,
) =>
  request.system.reduce((sum, part) => sum + count(part.text), 0) +
  request.tools.reduce((sum, tool) => sum + estimateTool(tool, count), 0) +
  request.messages.reduce((sum, message) => sum + estimateMessage(message, exact, count), 0)

/** Only what providers receive; `metadata` and `native` stay local. */
const estimateTool = (tool: ToolEntry, count: Count): number => {
  if (tool.type === "tool") return count(tool.name + tool.description + JSON.stringify(tool.inputSchema))
  return (
    count(tool.name + (tool.description ?? "")) + tool.tools.reduce((sum, entry) => sum + estimateTool(entry, count), 0)
  )
}

const estimateMessage = (message: Message, exact?: ImageFit.Model, count: Count = Token.estimate) =>
  message.content.reduce((sum, part) => sum + estimatePart(part, exact, count), 0)

export const estimatePart = (part: ContentPart, exact?: ImageFit.Model, count: Count = Token.estimate): number => {
  // An encrypted native compaction has no locally measurable size.
  if (part.type === "compaction") return count(part.text ?? "")
  if (part.type === "effort") return 0
  if (part.type === "text" || part.type === "reasoning") return count(part.text)
  if (part.type === "media")
    return estimateMedia(
      part.media.mediaType,
      SessionModelRequest.mediaBytes(part.media),
      exact && part.media.source.type === "base64" ? { model: exact, data: part.media.source.data } : undefined,
    )
  if (part.type === "tool-call") return count(part.name + (JSON.stringify(part.input) ?? ""))

  if (part.result.type === "content")
    return part.result.value.reduce(
      (sum, content) =>
        sum +
        (content.type === "text"
          ? count(content.text)
          : estimateMedia(
              content.mime,
              content.uri.length,
              exact ? { model: exact, data: content.uri.slice(content.uri.indexOf(",") + 1) } : undefined,
            )),
      0,
    )
  const value = part.result.value
  return count(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
}

// Audio and video are counted by their size; a video costs at least what one frame, an image, does.
export const estimateMedia = (
  mime: string,
  base64Length: number,
  exact?: { readonly model: ImageFit.Model; readonly data: string },
) => {
  const type = mime.toLowerCase()
  if (type.startsWith("image/"))
    return (exact === undefined ? undefined : ImageFit.visualTokens(exact.data, exact.model)) ?? IMAGE_TOKEN_ESTIMATE
  if (type === "application/pdf") return PDF_TOKEN_ESTIMATE
  if (type.startsWith("video/")) return Math.max(IMAGE_TOKEN_ESTIMATE, Math.ceil(base64Length / VIDEO_BASE64_PER_TOKEN))
  if (type.startsWith("audio/")) return Math.ceil(base64Length / AUDIO_BASE64_PER_TOKEN)
  return 0
}

function sameRef(a: SessionContext.Loaded["model"]["ref"], b: SessionContext.Loaded["model"]["ref"]) {
  return a.id === b.id && a.providerID === b.providerID && a.variant === b.variant
}

/**
 * The chat's last compaction failed (an interrupted one did not), no prompt has come since, and the chat is on the
 * model its step before that compaction had.
 */
function failedLast(context: SessionContext.Loaded) {
  const index = context.messages.findLastIndex((message) => message.type === "compaction")
  const last = context.messages[index]
  if (last?.type !== "compaction" || last.status !== "failed" || last.error.type === "compaction.interrupted")
    return false
  if (context.messages.slice(index + 1).some(SessionTaskInput.is)) return false
  const before = context.messages.slice(0, index).findLast((message) => message.type === "assistant")
  return before?.type === "assistant" && sameRef(before.model, context.model.ref)
}
