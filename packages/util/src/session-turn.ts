export * as SessionTurn from "./session-turn.js"

/** The fields of a session message that turn measurements read. Client session messages satisfy it as they are. */
export interface Message {
  readonly id: string
  readonly type: string
  readonly time: {
    readonly created: number
    /** When its thinking could begin, on a route whose thinking comes after the fact. */
    readonly thinking?: number
    /** When the provider streamed the first output token; steps recorded before this existed leave it unset. */
    readonly firstToken?: number
    readonly streamed?: number
    readonly completed?: number
  }
  readonly tokens?: {
    readonly input?: number
    readonly output: number
    readonly reasoning: number
    readonly cache?: { readonly read: number; readonly write: number }
  }
  readonly content?: ReadonlyArray<{
    readonly type: string
    readonly time?: { readonly created: number; readonly completed?: number }
  }>
}

export interface Options {
  /** The position of `message` in `messages`. Reactive callers should pass it so the lookup does not read every message. */
  readonly index?: number
  /**
   * Whether the session has no idle markers, so a turn ends at the next prompt. Reactive callers should pass it from a
   * shared memo: the default scans every message, which subscribes the caller to the whole history.
   */
  readonly legacy?: boolean
}

/** Milliseconds from the prompt that started the turn until `message` completed, or 0 while it runs. */
export function duration(messages: readonly Message[], message: Message, options: Options = {}) {
  if (message.time.completed === undefined) return 0
  const index = options.index ?? messages.findIndex((item) => item.id === message.id)
  const input =
    messages[inputIndex(messages, index === -1 ? messages.length : index, options.legacy ?? legacy(messages))]
  return Math.max(0, message.time.completed - (input?.time.created ?? message.time.created))
}

/**
 * Output and reasoning tokens per second while the provider streamed them, or undefined until every step has streamed.
 *
 * Each step counts from its first streamed token to the end of the response body, so the wait for that first token
 * (time to first token) is not divided into the output rate. Steps recorded before `time.firstToken` existed count
 * from request dispatch instead, which is what this measured for them before the field existed.
 *
 * openforge: tokens written before the first one came need their time too, or the rate is many times the model's: a step
 * whose thinking came after the fact counts from that thinking's start, and a reply that was held back from its request.
 */
export function tokensPerSecond(messages: readonly Message[], message: Message, options: Options = {}) {
  const steps = turnSteps(messages, message, options)
  const durations = steps.flatMap((step) =>
    step.time.streamed === undefined ? [] : [Math.max(0, step.time.streamed - writingSince(step))],
  )
  if (steps.length === 0 || durations.length !== steps.length) return
  const output = steps.reduce((total, step) => total + stepTokens(step), 0)
  const total = durations.reduce((sum, value) => sum + value, 0)
  if (output <= 0 || total <= 0) return
  // Aggregate before dividing so each step is weighted by its provider-active duration.
  return output / (total / 1_000)
}

function stepTokens(step: Message) {
  return (step.tokens?.output ?? 0) + (step.tokens?.reasoning ?? 0)
}

/** More reasoning tokens a millisecond than any model writes: they were written before they came. */
const TOKENS_PER_MS = 5

/** Whether `tokens` that came within `ms` were written before they came. */
export function burst(tokens: number, ms: number) {
  return tokens > TOKENS_PER_MS * Math.max(1, ms)
}

/** Tokens a millisecond past which a reply that waited longer than it streamed was held back, not written so fast. */
const HELD_TOKENS_PER_MS = 0.5

/** When the model began to write what the step's tokens count. */
function writingSince(step: Message) {
  const { created, firstToken, streamed } = step.time
  if (firstToken === undefined) return created
  const since = thinkingSince(step)
  if (since !== undefined) return Math.min(firstToken, since)
  const stream = (streamed ?? firstToken) - firstToken
  const tokens = stepTokens(step)
  return firstToken - created > stream && tokens > HELD_TOKENS_PER_MS * stream ? created : firstToken
}

/** When thinking began that was over before the first token came; undefined for thinking that streamed, or none. */
function thinkingSince(step: Message) {
  const { created, firstToken, thinking } = step.time
  const tokens = step.tokens?.reasoning ?? 0
  if (firstToken === undefined || tokens === 0 || !step.content) return
  if (!step.content.some((part) => part.type === "reasoning")) return thinking ?? created
  const first = step.content[0]
  if (first?.type !== "reasoning" || first.time?.completed === undefined) return
  if (thinking !== undefined) return first.time.created
  if (!burst(tokens, first.time.completed - firstToken)) return
  // Steps recorded before the start was corrected say their thinking began as it came.
  return burst(tokens, firstToken - first.time.created) ? created : first.time.created
}

/**
 * Prompt cache hit percentage `cache.read / (input + cache.read + cache.write) * 100`,
 * or undefined when the step has no prompt tokens. Keeps one decimal between 99% and 100%
 * (e.g. `99.9`) so near-full warm cache hits stay visibly distinct from 100%.
 */
export function cacheHitPercent(
  tokens:
    | {
        readonly input?: number
        readonly cache?: { readonly read: number; readonly write: number }
      }
    | undefined,
): number | undefined {
  if (!tokens?.cache) return undefined
  const read = Math.max(0, tokens.cache.read)
  const write = Math.max(0, tokens.cache.write)
  const input = Math.max(0, tokens.input ?? 0)
  const prompt = input + read + write
  if (prompt <= 0) return undefined
  const raw = (read / prompt) * 100
  if (raw >= 99 && raw < 100) return Math.floor(raw * 10) / 10
  return Math.round(raw)
}

export function legacy(messages: readonly Message[]) {
  return !messages.some((message) => message.type === "idle")
}

function turnSteps(messages: readonly Message[], message: Message, options: Options) {
  const index = options.index ?? messages.findIndex((item) => item.id === message.id)
  const end = index === -1 ? messages.length : index + 1
  const start = inputIndex(messages, end, options.legacy ?? legacy(messages))
  return messages.slice(start + 1, end).filter((item) => item.type === "assistant")
}

function inputIndex(messages: readonly Message[], end: number, legacy: boolean) {
  // Reading a sliced prefix subscribes every caller to unrelated historical messages, so walk
  // back only as far as the turn boundary: the nearest input in legacy sessions, otherwise the
  // first input after the previous idle marker.
  let input = -1
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type === "idle") return input
    if (message.type !== "user" && message.type !== "synthetic") continue
    if (legacy) return index
    input = index
  }
  return input
}
