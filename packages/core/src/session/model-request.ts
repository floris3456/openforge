export * as SessionModelRequest from "./model-request.js"

import {
  ai,
  AssistantMessage,
  GenerationOptions,
  type GenerationOptionsFields,
  LanguageModel,
  type LLMRequestInput,
  type LLMRequest,
  Media,
  type MediaPart,
  Message,
  SystemPart,
  ToolDefinition,
  ToolMessage,
  type ToolResultPart,
  UserMessage,
  TextPart,
  type StreamOptions,
} from "@opencode/ai/effect"
import { composeMiddleware, protocolOf } from "@opencode/ai/openforge"
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionTitle,
} from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type { Model } from "@opencode/schema/model"
import type { Content } from "@opencode/schema/tool"
import { Cause, Context, Effect, Layer, Option, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { App } from "../app.js"
import { Database } from "../database/database.js"
import { ImageBank } from "../image/bank.js"
import { ImageBudget } from "../image/budget.js"
import { ImageCut } from "../image/cut.js"
import { ImageFit } from "../image/fit.js"
import { PacerHeaders } from "../pacer/headers.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import { PacerEnv } from "../pacer/env.js"
import { PacerWhere } from "../pacer/where.js"
import { PacerInstall } from "../pacer/install.js"
import { PacerOffer } from "../pacer/offer.js"
import type { PacerPins } from "../pacer/pins.js"
import { PacerProject } from "../pacer/project.js"
import { PacerTools } from "../pacer/tools.js"
import { SubagentProject } from "./execution/subagent-project.js"
import { Instructions } from "../instructions/index.js"
import { Mime } from "../mime.js"
import { Pdf } from "../pdf.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { Tool } from "../tool.js"
import { SessionAffinity } from "./affinity.js"
import { SessionHookMessage } from "./hook-message.js"
import { MediaLimit } from "./media-limit.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionPromptStart } from "./prompt-start.js"
import { SessionProxyRequest } from "./proxy-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionSender } from "./sender.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { SessionThinkingBudget } from "./thinking-budget.js"
import { systemReminder, toLLMMessages } from "./runner/to-llm-message.js"
import type { SessionMessage } from "./message.js"

// Audio and video are larger than pictures and fewer, so they keep a few of the newest within a budget of their own.
const AUDIO_VIDEO_TRIGGER = { bytes: 60 * 1024 * 1024, count: 4 }
const AUDIO_VIDEO_TARGET = { bytes: 30 * 1024 * 1024, count: 2 }
// Used when the catalog has no output limit for the model.
const OUTPUT_TOKEN_FALLBACK = 32_000
// No reply needs more, however much the model allows.
const OUTPUT_TOKEN_MAX = 256_000
// Prompt text is estimated from its characters (`SessionCompaction.estimatePrompt`), which can run low on dense text.
const ESTIMATE_ERROR = 0.15
// Share of the window a turn leaves unused when its output limit is fitted to the room left. Providers count a few
// tokens more than we do (chat template, tool schemas), and strict ones reject input plus output past the window.
// Compaction sizes its summary against its own reserve instead.
export const WINDOW_HEADROOM = 0.01
// Never ask for less; only reachable with automatic compaction off, since it keeps the window from filling this far.
const OUTPUT_TOKEN_MIN = 1_024

/** Tool errors, plus the user declining a permission or dismissing a question. */
export type ExecuteError = Tool.Error | Permission.DeclinedError | QuestionTool.CancelledError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
  readonly retry: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  /** The proxy's ID of this request, once its answer arrived; undefined for other providers (`proxyRequestID`). */
  readonly proxyRequestID?: () => string | undefined
  /** When this request's answer began (Unix ms), on routes that tell; undefined before it or on others. */
  readonly responded?: () => number | undefined
  /** When this request reached the model (Unix ms): sent, plus the proxy's own wait it reports; on routes that tell. */
  readonly reached?: () => number | undefined
  /** openforge: has the caller told as this request goes, with when (Unix ms), on routes that tell. */
  readonly sending?: (tell: (at: number) => Effect.Effect<void>) => void
  /**
   * The provider refused this prompt itself (`PacerAnswers.refused`): the chat's recorded start goes, so that its next
   * step records the start as it is then (`SessionPromptStart`).
   */
  readonly refused?: Effect.Effect<void>
  /**
   * openforge: whether the step failed because the provider refused a tool message in its history (`SessionPromptStart`).
   * The chat's recorded start then goes, so that the step sent again records one with the tools in it. Absent for a
   * request without such a message.
   */
  readonly toolsRefused?: (failure: unknown) => Effect.Effect<boolean>
  /** openforge: the chat keeps its start, and its pictures no longer fit a request without cutting one it was sent. */
  readonly crowded?: boolean
  /** Runs a tool call against the tools this request advertised. */
  readonly executeTool: (
    input: Parameters<Tool.Snapshot["execute"]>[0],
  ) => Effect.Effect<Tool.NormalizedResult, ExecuteError>
}

export interface Input {
  readonly session: SessionSchema.Info
  readonly agent: Agent.ID
  /** openforge: whether the agent judges its subagents' review rounds (`subagents.judges`), which a step tells CPP. */
  readonly judges?: boolean
  readonly model: SessionRunnerModel.Resolved
  readonly tools?: Tool.Snapshot
  readonly system: Array<SystemPart>
  /**
   * The text of `system`'s first part when it is the agent's prompt (`baseTranscript`'s `start`), which a reminder of a
   * warm chat's changes calls so (`SessionPromptStart`).
   */
  readonly start?: string
  /**
   * openforge: a request outside the chat's history (Code Mode's llm()) keeps its own system and tools, never the chat's
   * recorded start (`SessionPromptStart`).
   */
  readonly alone?: boolean
  readonly messages: Array<SessionHookMessage.RequestMessage>
  readonly toolChoice?: LLMRequestInput["toolChoice"]
  /** Only the durable runner may use a stateful WebSocket. */
  readonly webSocket?: "session"
  /** Prompt size, measured by the provider or estimated. The default output limit leaves room for it. */
  readonly inputTokens?: { readonly measured: number; readonly estimated: number }
  /**
   * openforge: the chat's largest measured size since its latest compaction, by which a step keeps its manual thinking
   * budget (`SessionThinkingBudget.peak`).
   */
  readonly peak?: number
  /**
   * openforge: the prompt size at which the chat compacts automatically (`SessionCompaction.threshold`), which a manual
   * thinking budget that no longer fits is fitted to.
   */
  readonly threshold?: number
  /** openforge: who sent the message that started the turn (`SessionSender`), which a step tells CPP. */
  readonly sender?: SessionInbox.Sender
  /** openforge: the stored messages `messages` was made from, by which CPP is told who sent each text. */
  readonly stored?: ReadonlyArray<SessionMessage.Info>
  /** Whether the chat compacts automatically, which a step tells a proxy that asks for compactions. */
  readonly autoCompaction?: boolean
  /** openforge: the model's entry when the chat gets optimized images (`ImageBank`). */
  readonly images?: ImageFit.Model
  /** openforge: the agent's Code Mode pins, for the chat's list read only (`SessionContext.Selection.pins`). */
  readonly pins?: PacerPins.Pins
}

/** The default output limit: the catalog limit, fitted to the room the prompt leaves in the context window. */
export const outputLimit = (limit: Model.Info["limit"], inputTokens?: Input["inputTokens"], headroom = 0) => {
  const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
  if (inputTokens === undefined || limit.context <= 0) return requested
  const room =
    Math.floor(limit.context * (1 - headroom)) -
    inputTokens.measured -
    Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
  return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}

export const baseTranscript = (input: {
  readonly agent: Agent.Info
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
  /** openforge: the request carries the reasoning of other models of the maker (`SessionPromptStart.Point.shares`). */
  readonly shares?: boolean
}) => {
  const metadataKey = input.model.model.api.metadataKey ?? input.model.model.provider
  const start = input.agent.system
    ? input.agent.system
    : SessionSystemPrompt.make(input.tools.definitions.map((tool) => tool.name))
  return {
    metadataKey,
    /** The agent's prompt: `system`'s first part. */
    start,
    system: [
      SystemPart.make(start),
      {
        ...SystemPart.make(Instructions.join(input.initial)),
        metadata: { experimental: { instructions: input.initial } },
      },
    ].filter((part) => part.text.length > 0),
    // Hooks read each stored message's metadata on the messages built from it; `prepare` strips it before the request.
    messages: input.messages.flatMap((message) =>
      toLLMMessages([message], input.model.ref, metadataKey, input.shares).map(
        (item): SessionHookMessage.RequestMessage =>
          message.metadata === undefined || item.id !== message.id ? item : { ...item, metadata: message.metadata },
      ),
    ),
  }
}

const mimeToModality = (mime: string) => {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
}

// xAI rejects any other image type (e.g. GIF) with invalid_image, and the stored image would fail every later turn.
const XAI_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])

// Only Gemini's protocols carry audio and video; other protocols reject them, even for a model that lists the modality
// (e.g. a Gemini model behind an OpenAI Chat-compatible route).
const AUDIO_VIDEO_APIS = new Set(["generate-content", "interactions"])

type MediaUpdate = string | { readonly mime: string } | undefined

const unsupportedMedia = (
  media: {
    readonly mime: string
    readonly name: string | undefined
    readonly inline:
      | { readonly kind: "base64"; readonly data: string }
      | { readonly kind: "bytes"; readonly data: Uint8Array }
      | undefined
    readonly data: () => Uint8Array | undefined
  },
  capabilities: Model.Capabilities,
  provider: string | undefined,
  api: string | undefined,
): MediaUpdate => {
  // Stored media can carry any case or parameters (MCP servers report them as-is), so classify the bare type.
  const declared = Mime.essence(media.mime)
  const modality = mimeToModality(declared)
  if (!modality) return
  const label = media.name ? `"${media.name}"` : modality
  let mime = declared
  if (modality === "image" && media.inline !== undefined) {
    const valid =
      media.inline.kind === "base64" ? Mime.isValidBase64(media.inline.data) : media.inline.data.byteLength > 0
    if (!valid) return `ERROR: Cannot read ${label} (the image data is empty or not valid base64). Inform the user.`
    const detected =
      media.inline.kind === "base64"
        ? Mime.detectMediaFromBase64(media.inline.data)
        : Mime.detectMedia(media.inline.data.subarray(0, 64))
    if (detected !== undefined && !detected.startsWith("image/"))
      return `ERROR: Cannot read ${label} (unsupported image format: ${detected}). Inform the user.`
    if (detected !== undefined) mime = detected
  }
  const unsupported =
    !capabilities.input.some((item) => item.startsWith(modality)) ||
    ((modality === "audio" || modality === "video") && api !== undefined && !AUDIO_VIDEO_APIS.has(api))
      ? modality
      : provider === "xai" && modality === "image" && !XAI_IMAGE_MIMES.has(mime)
        ? mime
        : undefined
  if (unsupported)
    return `ERROR: Cannot read ${label} (this model does not support ${unsupported} input). Inform the user.`
  // Providers reject a PDF that needs a password, and the stored one would fail every later turn.
  const bytes = modality === "pdf" ? media.data() : undefined
  if (bytes && Pdf.needsPassword(bytes))
    return `ERROR: Cannot read ${media.name ? `"${media.name}"` : "pdf"} (the PDF is password protected). Inform the user and ask for a copy without a password.`
  if (mime !== declared) return { mime }
}

// The inline budget counts base64 characters, which are ASCII, so a string's length is its size without scanning it.
// Remote and provider-referenced media carry no local payload and never count toward the inline budget.
export const mediaBytes = ImageCut.mediaBytes

const mapChanged = <T>(items: ReadonlyArray<T>, map: (item: T) => T): ReadonlyArray<T> => {
  let out: Array<T> | undefined
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const next = map(item)
    if (out) {
      out.push(next)
      continue
    }
    if (next === item) continue
    out = items.slice(0, i)
    out.push(next)
  }
  return out ?? items
}

/** Replaces media with text or a repaired MIME type; messages without changes are returned unchanged. */
const replaceMedia = (
  messages: LLMRequest["messages"],
  replace: (media: {
    mime: string
    name: string | undefined
    bytes: () => number
    inline:
      | { readonly kind: "base64"; readonly data: string }
      | { readonly kind: "bytes"; readonly data: Uint8Array }
      | undefined
    data: () => Uint8Array | undefined
  }) => MediaUpdate,
) => {
  const media = (part: MediaPart) => {
    const source = part.media.source
    const inline =
      source.type === "bytes"
        ? ({ kind: "bytes", data: source.data } as const)
        : source.type === "base64"
          ? ({ kind: "base64", data: source.data } as const)
          : undefined
    const update = replace({
      mime: part.media.mediaType,
      name: part.filename,
      bytes: () => mediaBytes(part.media),
      inline,
      data: () =>
        source.type === "bytes"
          ? source.data
          : source.type === "base64"
            ? Buffer.from(source.data, "base64")
            : undefined,
    })
    if (update === undefined) return part
    if (typeof update === "string") return TextPart.make(update)
    if (source.type !== "base64" && source.type !== "bytes") return part
    return { ...part, media: Media.from({ ...source, mediaType: update.mime }, part.media) }
  }
  const toolResult = (part: ToolResultPart) => {
    if (part.result.type !== "content") return part
    const result = part.result
    const value = mapChanged(result.value, (item): Content => {
      if (item.type !== "file") return item
      const base64 = /^data:[^,]*;base64,/i.test(item.uri) ? item.uri.slice(item.uri.indexOf(",") + 1) : undefined
      const update = replace({
        mime: item.mime,
        name: item.name,
        bytes: () => item.uri.length,
        inline: base64 === undefined ? undefined : { kind: "base64", data: base64 },
        data: () => (base64 === undefined ? undefined : Buffer.from(base64, "base64")),
      })
      if (update === undefined) return item
      if (typeof update === "string") return { type: "text", text: update }
      if (base64 === undefined) return { ...item, mime: update.mime }
      return { ...item, mime: update.mime, uri: `data:${update.mime};base64,${base64}` }
    })
    return value === result.value ? part : { ...part, result: { ...result, value } }
  }
  return mapChanged(messages, (message) => {
    switch (message.role) {
      case "system":
        return message
      case "user": {
        const content = mapChanged(message.content, (part) => (part.type === "media" ? media(part) : part))
        return content === message.content ? message : new UserMessage({ ...message, content })
      }
      case "assistant": {
        const content = mapChanged(message.content, (part) => {
          if (part.type === "media") return media(part)
          return part.type === "tool-result" ? toolResult(part) : part
        })
        return content === message.content ? message : new AssistantMessage({ ...message, content })
      }
      case "tool": {
        const content = mapChanged(message.content, toolResult)
        return content === message.content ? message : new ToolMessage({ ...message, content })
      }
    }
  })
}

export const unsupportedParts = (
  messages: LLMRequest["messages"],
  capabilities: Model.Capabilities,
  provider?: string,
  api?: string,
) => replaceMedia(messages, (media) => unsupportedMedia(media, capabilities, provider, api))

const mediaKind = (mime: string): MediaLimit.MediaKind | undefined => mimeToModality(Mime.essence(mime))

const removedNote = (media: { mime: string; name: string | undefined }) => {
  const kind = mediaKind(media.mime)
  if (kind === "image") return ImageCut.REMOVED
  const label = kind === "pdf" ? "PDF" : (kind ?? "attachment")
  return `[This ${label} was removed to reduce the request size and is no longer available. Do not make claims about its contents from memory. If needed, read ${media.name ?? "the file"} again or ask the user to attach it again.]`
}

const forEachMedia = (messages: LLMRequest["messages"], visit: (mime: string, size: number) => void) => {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "media") {
        visit(part.media.mediaType, mediaBytes(part.media))
        continue
      }
      if (part.type !== "tool-result" || part.result.type !== "content") continue
      for (const item of part.result.value) {
        if (item.type === "file") visit(item.mime, item.uri.startsWith("data:") ? item.uri.length : 0)
      }
    }
  }
}

/** Counts sendable media parts per kind and sums their inline byte size in `boundMedia` units. */
export const measureMedia = (messages: LLMRequest["messages"]) => {
  const counts = { image: 0, pdf: 0, video: 0, audio: 0 }
  let bytes = 0
  forEachMedia(messages, (mime, size) => {
    const kind = mediaKind(mime)
    if (kind === undefined) return
    counts[kind]++
    bytes += size
  })
  return { counts, bytes }
}

/** The messages with the `count` oldest pictures replaced by the note that says so (`ImageCut`). */
export const cutImages = (messages: LLMRequest["messages"], count: number) => {
  if (count === 0) return messages
  let index = 0
  return replaceMedia(messages, (media) => (ImageCut.isImage(media.mime) ? ImageCut.note(index++, count) : undefined))
}

/**
 * Keeps the newest media within default and learned budgets, replacing older items with a note to read them again.
 * openforge: pictures have no default budget here: `ImageCut` and `ImageBudget` say which go.
 */
export const boundMedia = (messages: LLMRequest["messages"], overrides?: MediaLimit.Bounds) => {
  const base = bound(
    messages,
    (mime) => {
      const kind = mediaKind(mime)
      return kind === "audio" || kind === "video"
    },
    AUDIO_VIDEO_TRIGGER,
    AUDIO_VIDEO_TARGET,
  )
  if (overrides === undefined) return base
  const counted = MediaLimit.KINDS.reduce((current, kind) => {
    const cap = overrides.counts?.[kind]
    if (cap === undefined) return current
    return bound(
      current,
      (mime) => mediaKind(mime) === kind,
      { bytes: Infinity, count: cap.trigger },
      { bytes: Infinity, count: cap.target },
    )
  }, base)
  if (overrides.totalBytes === undefined) return counted
  return bound(
    counted,
    (mime) => mediaKind(mime) !== undefined,
    { bytes: overrides.totalBytes.trigger },
    { bytes: overrides.totalBytes.target },
  )
}

type Budget = { readonly bytes: number; readonly count?: number }

const bound = (
  messages: LLMRequest["messages"],
  matches: (mime: string) => boolean,
  trigger: Budget,
  target: Budget,
) => {
  const sizes: Array<number> = []
  forEachMedia(messages, (mime, size) => {
    if (matches(mime)) sizes.push(size)
  })
  if (sizes.length === 0) return messages
  // Replay the media in order, dropping the oldest down to the target whenever the kept payload passes the trigger.
  // A new item then moves the cut only every (trigger - target) instead of on every request, so the replaced prefix,
  // and with it the provider's prompt cache, stays the same between cuts.
  let cut = 0
  let kept = 0
  for (let index = 0; index < sizes.length; index++) {
    kept += sizes[index]!
    if (kept <= trigger.bytes && index + 1 - cut <= (trigger.count ?? Infinity)) continue
    while (kept > target.bytes || index + 1 - cut > (target.count ?? Infinity)) kept -= sizes[cut++]!
  }
  if (cut === 0) return messages

  let index = 0
  return replaceMedia(messages, (media) => {
    if (!matches(media.mime)) return
    return index++ < cut ? removedNote(media) : undefined
  })
}

/** As a request without a kept cut sends `messages`: their pictures replayed as they came (`ImageCut.cut`). */
export const boundStateless = (messages: LLMRequest["messages"], limits: ImageCut.Limits) =>
  cutImages(messages, ImageCut.cut(ImageCut.sizes(messages), undefined, limits))

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** The definition a tool reshaped like this on the step before was sent as, so an unchanged step sends the same object. */
const reshapedBefore = new WeakMap<ToolDefinition, ToolDefinition>()

/**
 * The definition sent for `tool` under `name`, as the hooks left its copy `hooked`: the registry's own object when
 * they changed nothing, the step before's when they changed it the same way, and a new one otherwise. Compared field
 * by field, nothing serialised, so a warm step with nothing changed tells it by identity (`SessionPromptStart`).
 */
function sent(tool: ToolDefinition, name: string, hooked: Definitions[string]) {
  if (
    name === tool.name &&
    hooked.description === tool.description &&
    SessionPromptStart.equal(hooked.input, tool.inputSchema)
  )
    return tool
  const before = reshapedBefore.get(tool)
  if (
    before !== undefined &&
    before.name === name &&
    before.description === hooked.description &&
    SessionPromptStart.equal(before.inputSchema, hooked.input)
  )
    return before
  const made = new ToolDefinition({ ...tool, name, description: hooked.description, inputSchema: hooked.input })
  reshapedBefore.set(tool, made)
  return made
}

/**
 * One run of the request's hooks over `draft` and `definitions`: what they shaped, and each definition they kept, as
 * sent under its key (`sent`) beside the tool it runs (`t`). Definitions are shared across steps and sessions, and
 * hooks may edit schemas in place, so each hook gets a deep copy; hooks rename a tool by moving its definition to a
 * new key, so after the hook the tool is found by the copy's identity first, then by key. Entries matching neither
 * were invented by a hook and are dropped.
 */
const hooked = Effect.fnUntraced(function* <S extends SessionRequest & { tools?: Definitions }>(
  shape: (draft: SessionRequest, tools: Definitions) => Effect.Effect<S>,
  draft: SessionRequest,
  definitions: ReadonlyArray<ToolDefinition>,
) {
  const given = new Map(
    definitions.map(
      (t) => [{ description: t.description, input: JSON.parse(JSON.stringify(t.inputSchema)) }, t] as const,
    ),
  )
  const shaped = yield* shape(draft, Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d])))
  const byName = new Map(definitions.map((t) => [t.name, t]))
  const reshaped = Object.entries(shaped.tools ?? {}).flatMap(([name, d]) => {
    const t = given.get(d) ?? byName.get(name)
    return t ? [{ t, sent: sent(t, name, d) }] : []
  })
  return { shaped, reshaped, sent: reshaped.map((entry) => entry.sent) }
})

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionModelRequest") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const app = yield* App.Service
    const pacerTools = yield* PacerTools.Service
    const pacerProject = yield* PacerProject.Service
    // openforge: a chat whose list holds the board's task tool works in a project (`SubagentProject`).
    const subagentProject = yield* Effect.serviceOption(SubagentProject.Service)
    if (Option.isSome(subagentProject))
      yield* subagentProject.value.register({
        holds: (sessionID) => pacerTools.holds(sessionID, "task") === true,
        recalls: (sessionID) => pacerTools.holds(sessionID, "recall") === true,
      })
    const database = yield* Effect.serviceOption(Database.Service)
    const starts = yield* Effect.serviceOption(SessionPromptStart.Service)
    const where = yield* Effect.serviceOption(PacerWhere.Service)
    const install = yield* Effect.serviceOption(PacerInstall.Service)
    const env = yield* Effect.serviceOption(PacerEnv.Service)
    // openforge: the tool's images arrive whole in its result and are fitted once, here (ImageBank).
    const bankImages = (
      execution: Effect.Effect<Tool.NormalizedResult, Tool.Error>,
      sessionID: SessionSchema.ID,
      model: ImageFit.Model,
      tool: string,
    ) =>
      Option.isNone(database)
        ? execution
        : execution.pipe(
            Effect.flatMap((result) =>
              ImageBank.arriveContent(database.value.db, sessionID, model, tool, result.content).pipe(
                Effect.map((content) => ({ ...result, content })),
              ),
            ),
            Effect.provideService(ImageBank.Current, { db: database.value.db, sessionID, model }),
          )
    const mediaLimits = Option.getOrUndefined(yield* Effect.serviceOption(MediaLimit.Service))
    const prepare = Effect.fn("SessionModelRequest.prepare")(function* <
      S extends SessionRequest & { tools?: Definitions },
    >(kind: SessionRequestKind, input: Input, shape: (draft: SessionRequest, tools: Definitions) => Effect.Effect<S>) {
      const session = input.session
      const model = input.model
      const scope = { sessionID: session.id, agent: input.agent, model: model.ref, kind }
      const projected = yield* pacerProject.session(session)
      const project = projected.headers
      const place =
        String(model.ref.providerID) === PacerEndpoint.id && Option.isSome(where)
          ? yield* where.value.folder(session.location.directory)
          : undefined
      // openforge: the .env values CPP hides as exact ones are its project's repository's, else its own folder's.
      const envPlace =
        projected.project !== undefined && projected.repository !== undefined
          ? { root: projected.repository, deep: true }
          : { root: session.location.directory, deep: false }
      const envHttp =
        String(model.ref.providerID) === PacerEndpoint.id && Option.isSome(env) ? env.value.http(envPlace) : undefined
      const tools: Tool.Snapshot = input.tools ?? {
        definitions: [],
        execute: () => new Tool.Error({ message: "Tools are not available for this request" }),
      }
      // What decides the tools now: CPP's tools, its memory tools among them, as the chat's list defines them, before
      // any hook, so plugins' hooks see and may change them.
      const now = Effect.gen(function* () {
        const known = yield* pacerTools.known()
        // With none known at the endpoint (a server whose capabilities lack `pacer.tools`, nothing kept yet), the
        // list is read anyway, so that what it names is registered for the chat's later steps.
        if (known.size > 0 && !PacerOffer.wanted(tools.definitions, known)) return tools.definitions
        return PacerOffer.apply(
          tools.definitions,
          yield* pacerTools.list(
            PacerTools.listInput({
              session,
              project,
              model: model.ref.id,
              agent: input.agent,
              pins: input.pins,
              codemode: PacerOffer.executes(tools.definitions),
              step: kind === "primary",
              continues: input.messages.some((message) => message.role === "assistant"),
            }),
          ),
          known,
        )
      })
      const definitions = yield* now
      const chat = SessionPromptStart.chat(session.id, input.agent, model)
      // A chat recorded before the system parts were builds this step's start as 0.0.50 did, from its record: the
      // bytes 0.0.50 sent, so the upgrade costs no cache (`SessionPromptStart.legacy`).
      const legacy =
        Option.isSome(starts) && input.alone !== true ? yield* starts.value.legacy({ ...chat, kind }) : undefined
      // Hooks change the parts list in place; the start as it is now takes it as it came.
      const parts = legacy === undefined ? input.system : [...input.system]
      // Hooks see messages in hook shape; with none to run, the history isn't converted at all.
      const converted = yield* hooks.has("session", kind === "primary" ? "context" : kind, model.ref.providerID)
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const fitted = outputLimit(model.limit, input.inputTokens, WINDOW_HEADROOM)
      const options =
        kind === "primary"
          ? { maxTokens: fitted }
          : kind === "compaction"
            ? { maxTokens: outputLimit(model.limit, input.inputTokens) }
            : {}
      const sending = yield* hooked(
        shape,
        {
          sessionID: session.id,
          model: model.ref,
          system:
            legacy !== undefined &&
            input.start !== undefined &&
            legacy.system !== undefined &&
            legacy.system !== input.start
              ? [SystemPart.make(legacy.system), ...parts.slice(1)]
              : input.system,
          messages: converted ? input.messages.map(SessionHookMessage.toHook) : input.messages,
          options,
        },
        legacy?.definitions ?? definitions,
      )
      const shaped = sending.shaped
      // The start as it is now, which the reminder compares: its hooks see the messages as the step sends them, so
      // what a hook adds to them it finds there and adds no second time.
      const current =
        legacy === undefined
          ? undefined
          : yield* hooked(
              shape,
              {
                sessionID: session.id,
                model: model.ref,
                system: parts,
                messages: [...shaped.messages],
                options: { ...options },
              },
              definitions,
            )
      // A warm chat sends its start as recorded at its latest cold point, every system part and tool definition as
      // they were sent then, whatever changed since (`SessionPromptStart`).
      const start: SessionPromptStart.Start =
        Option.isSome(starts) && input.alone !== true
          ? yield* starts.value.resolve({
              kind,
              ...chat,
              system: shaped.system,
              definitions: sending.sent,
              prompt: input.start !== undefined,
              moved: PacerOffer.codemode(yield* pacerTools.known()),
              ...(tools.denied === undefined ? {} : { denied: tools.denied }),
              ...(current ? { now: { system: current.shaped.system, definitions: current.sent } } : {}),
            })
          : { system: shaped.system, definitions: sending.sent }
      const reshaped = current?.reshaped ?? sending.reshaped
      // Calls run the current tools; a recorded one no longer offered is kept, so its call answers that it is
      // unavailable, or runs from Code Mode when it moved there.
      const runs = new Map(reshaped.map((entry) => [entry.sent.name, entry.t] as const))
      if (start.definitions !== (current ?? sending).sent)
        for (const t of start.definitions) if (!runs.has(t.name)) runs.set(t.name, t)
      // The tools a reminder told of go right after it, where the model takes them so (`SessionPromptStart.Changes`);
      // a call to one that went since answers as a recorded one's does.
      const history: Array<SessionHookMessage.RequestMessage> = []
      const send = (message: SessionHookMessage.RequestMessage, changes: SessionPromptStart.Changes | undefined) => {
        history.push(message)
        if (!changes) return
        history.push(Message.make(Message.tools(changes)))
        for (const t of changes.add) if (!runs.has(t.name)) runs.set(t.name, t)
      }
      for (const message of converted ? shaped.messages.map(SessionHookMessage.fromHook) : input.messages)
        send(
          message,
          Option.isSome(starts) && start.marks !== undefined && message.metadata?.promptStart === true
            ? yield* starts.value.changes(start, message.metadata)
            : undefined,
        )
      // A reminder stored for this step goes after the history, where the next step's history holds it; before the
      // closing assistant message a step at its limit adds, which is not stored.
      const reminder = start.reminder
      const closing = reminder && history.at(-1)?.role === "assistant" ? history.splice(-1) : []
      // As the next step's history sends it: a synthetic message, marked (spec checkpoint, section 1).
      if (reminder)
        send(Message.make({ id: reminder.id, role: "user", content: systemReminder(reminder.text) }), reminder.changes)
      const messages = [...history, ...closing]
      const placed = messages.findLastIndex((message) => message.role === "system" && message.tools !== undefined)
      const fresh = !messages.slice(placed).some((message) => message.role === "assistant")
      const entries = Object.entries(shaped.options)
      const generation = Object.fromEntries(
        entries.filter(([k]) => Object.hasOwn(GenerationOptions.fields, k)),
      ) as GenerationOptionsFields
      const native = Object.fromEntries(entries.filter(([k]) => !Object.hasOwn(GenerationOptions.fields, k)))
      const affinity = SessionAffinity.get(session)
      // Strip the stored metadata hooks could read, so it never reaches the provider.
      const supported = unsupportedParts(
        messages.map((message) => {
          if (!("metadata" in message) || message.metadata === undefined) return message
          const { metadata, ...rest } = message
          return Message.make(rest)
        }),
        model.capabilities,
        model.model.provider,
        model.model.api.name,
      )
      // openforge: optimized images are never cut (ImageBudget). Others are cut at the chat's cold points only, unless the
      // request would be over its provider's limits (ImageCut): the cut its record keeps, made at its latest cold point.
      const images = input.images
      const held = start.images
      const pictures = images ? 0 : ImageCut.cut(ImageCut.sizes(supported), held?.cut, ImageCut.limits(model.model))
      // A chat that keeps its start keeps the cut of a record from before cuts were, too: replayed, it would move.
      const uncut = held === undefined || (start.keeps === true && held.cut === undefined)
      if (!images && uncut && kind === "primary" && Option.isSome(starts) && input.alone !== true)
        yield* starts.value.keepImages(session.id, pictures)
      const built = ai.request({
        model: model.model,
        http: {
          headers: {
            "x-opencode-session-id": session.id,
            ...(session.parentID ? { "x-opencode-parent-session-id": session.parentID } : {}),
            "x-session-affinity": affinity,
            "X-Session-Id": affinity,
            ...(session.parentID ? { "x-parent-session-id": session.parentID } : {}),
            "User-Agent": App.useragent(app),
            "x-opencode-project": session.projectID,
            "x-opencode-session": affinity,
            "x-opencode-client": app.name,
            ...PacerHeaders.make({
              providerID: model.ref.providerID,
              kind,
              sessionID: session.id,
              parentID: session.parentID,
              auto: input.autoCompaction === true,
              start: start.keeps,
              project,
              where: place,
              install: Option.isSome(install) ? install.value.id : undefined,
              agent: input.agent,
              judges: input.judges,
              sender: input.sender,
              senders:
                input.stored && String(model.ref.providerID) === PacerEndpoint.id
                  ? SessionSender.list(supported, input.stored)
                  : undefined,
            }),
          },
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        affinity: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        cache: model.cache?.ttl === undefined ? undefined : { ttl: model.cache.ttl },
        system: [...start.system],
        messages: boundMedia(
          images ? ImageBudget.bound(supported, ImageFit.requestLimits(images)) : cutImages(supported, pictures),
          mediaLimits?.bounds(session.id, model),
        ),
        // The AI package decides each tool's freeform format from the model's capabilities.
        tools: [...start.definitions],
        toolChoice: input.toolChoice,
        ...generation,
        native: Object.keys(native).length === 0 ? undefined : native,
      })
      // openforge: a step keeps the chat's manual thinking budget while it fits, unless a hook set its output limit.
      const base =
        kind === "primary" && generation.maxTokens === fitted
          ? SessionThinkingBudget.keep(built, {
              limit: model.limit,
              peak: input.peak,
              threshold: input.threshold,
              output: outputLimit(model.limit),
              headroom: WINDOW_HEADROOM,
            })
          : built

      const baseURL = base.model.api.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        baseURL,
        headers: { ...base.http?.headers },
      })
      const request = {
        ...base,
        model:
          modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
            ? LanguageModel.update(base.model, { api: base.model.api.with({ baseURL: modelHook.baseURL }) })
            : base.model,
        http: { ...base.http, headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers },
      }
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      const httpHooks: StreamOptions["http"] = hasHttpHooks
        ? (req, handler) =>
            Effect.gen(function* () {
              const request = yield* HttpClientRequest.toWeb(req)
              const before = yield* hooks.trigger("session", "http.request", { ...scope, request, response: undefined })
              const reply = (sent: HttpClientRequest.HttpClientRequest, response: Response) =>
                hooks
                  .trigger("session", "http.response", { ...scope, request: before.request, response })
                  .pipe(Effect.map((after) => HttpClientResponse.fromWeb(sent, after.response)))
              if (before.response) return yield* reply(HttpClientRequest.fromWeb(before.request), before.response)
              // A hook that kept the request object cannot have replaced its body, so the original body is sent as is.
              // Reading it back would hold a second full copy of the request, screenshots included, for the whole call.
              const sent =
                before.request === request
                  ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(request), req.body)
                  : before.request.body
                    ? HttpClientRequest.bodyUint8Array(
                        HttpClientRequest.fromWeb(before.request),
                        new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                        before.request.headers.get("content-type") ?? undefined,
                      )
                    : HttpClientRequest.fromWeb(before.request)
              const res = yield* handler(sent)
              const response = new Response(
                [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
                { status: res.status, headers: res.headers },
              )
              return yield* reply(sent, response)
            })
        : undefined
      // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
      // which transport actually carries the request, so both hook families are always offered.
      const webSocket =
        input.webSocket === "session" && model.transport === "websocket"
          ? transport.bind(
              session.id,
              {
                handshake: (connect) =>
                  hooks
                    .trigger("session", "experimental.ws.handshake", {
                      ...scope,
                      url: connect.url,
                      headers: connect.headers,
                    })
                    .pipe(Effect.map((event) => ({ url: event.url, headers: event.headers }))),
                send: (frame) =>
                  hooks
                    .trigger("session", "experimental.ws.send", { ...scope, frame })
                    .pipe(Effect.map((event) => event.frame)),
                receive: (frame) =>
                  hooks
                    .trigger("session", "experimental.ws.receive", { ...scope, frame })
                    .pipe(Effect.map((event) => event.frame)),
              },
              model.chunkTimeout,
            )
          : undefined
      // The proxy's request ID is read on native HTTP routes only, which CLIProxyPacer's models use: any HTTP
      // middleware on the AI SDK route copies the request body, and a WebSocket step gets no HTTP answer.
      const proxy =
        protocolOf(request.model) === "ai-sdk" || webSocket
          ? undefined
          : SessionProxyRequest.capture(httpHooks, (version) => pacerTools.seen(session.id, version))
      // The set goes nearest the wire: the hooks and the request ID see one request and its last answer.
      const http = composeMiddleware(proxy?.http ?? httpHooks, envHttp)

      return {
        event: shaped,
        request,
        options: { ...(http ? { http } : {}), ...(webSocket ? { webSocket } : {}) },
        ...(proxy
          ? {
              proxyRequestID: proxy.current,
              responded: proxy.responded,
              reached: proxy.reached,
              sending: proxy.sending,
            }
          : {}),
        ...(kind === "primary" && Option.isSome(starts) ? { refused: starts.value.refused(session.id) } : {}),
        ...(kind === "primary" && Option.isSome(starts) && placed >= 0
          ? {
              toolsRefused: (failure: unknown) =>
                SessionPromptStart.toolsRefused(failure, fresh)
                  ? starts.value.refused(session.id).pipe(Effect.as(true))
                  : Effect.succeed(false),
            }
          : {}),
        ...(kind === "primary" && start.keeps && held?.cut !== undefined && pictures > held.cut
          ? { crowded: true }
          : {}),
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          hooks.trigger("session", "retry", event).pipe(Effect.asVoid),
        // Permission.assert and the question tool throw declines as defects so tools cannot
        // catch them and turn a "no" into model-visible output. Recover them here as failures,
        // including declines a tool rethrew and its wrapper attached to a Tool.Error, as Promise
        // plugin tools do.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          tools.execute({ ...call, definitions: runs }).pipe(
            (execution) => (input.images ? bankImages(execution, session.id, input.images, call.call.name) : execution),
            (execution) =>
              envHttp && Option.isSome(env)
                ? Effect.ensuring(execution, env.value.named(envPlace, call.call.input, session.location.directory))
                : execution,
            Effect.catchCauseFilter(
              (cause) => {
                const decline = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (value): value is Permission.DeclinedError | QuestionTool.CancelledError =>
                      value instanceof Permission.DeclinedError || value instanceof QuestionTool.CancelledError,
                  )
                return decline ? Result.succeed(decline) : Result.fail(cause)
              },
              (decline) => Effect.fail(decline),
            ),
          ),
      }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", agent: Agent.ID) => (draft: SessionRequest, tools: Definitions) =>
        hooks.trigger("session", name, { ...draft, agent, tools })

    return Service.of({
      primary: (input) => prepare("primary", input, agentHook("context", input.agent)),
      compaction: (input) => prepare("compaction", input, agentHook("compaction", input.agent)),
      generate: (input) => prepare("generate", input, agentHook("generate", input.agent)),
      title: (input) => prepare("title", input, (draft) => hooks.trigger("session", "title", draft)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    PluginHooks.node,
    SessionModelTransport.node,
    App.node,
    PacerTools.node,
    PacerProject.node,
    SubagentProject.node,
    Database.node,
    SessionPromptStart.node,
    PacerWhere.node,
    PacerInstall.node,
    PacerEnv.node,
    MediaLimit.node,
  ],
})
