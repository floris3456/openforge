import type { SessionMessageCompactionWriter, SessionMessageInfo } from "@opencode/client"
import { EarlierMessages } from "@opencode/util/earlier-messages"
import { runTime } from "../component/run-timer"
import { Locale } from "../util/locale"
import { modelName } from "../util/model"
import { stringWidth } from "../util/string-width"

// openforge: what the screen says of a compaction (workspace task g68n6rva4atw): while it runs, who writes the summary,
// on which model and after what; at its end that again, what the model put out, and how large the summary is with all
// that was added to it. As pure functions, so every form of the lines is one unit test.

type Compaction = Extract<SessionMessageInfo, { type: "compaction" }>
type Running = Extract<Compaction, { status: "running" }>
type Completed = Extract<Compaction, { status: "completed" }>

/** The compaction a chat runs now. */
export function compacting(messages: readonly SessionMessageInfo[]) {
  const last = messages.findLast((message) => message.type === "compaction")
  return last?.type === "compaction" && last.status === "running" ? last : undefined
}

const NAMES = {
  cliproxypacer: "CLIProxyPacer",
  openforge: "openforge",
} satisfies Record<SessionMessageCompactionWriter["by"], string>
const PROVIDER = "the provider"
const nameOf = (writer: SessionMessageCompactionWriter) => (writer.provider ? PROVIDER : NAMES[writer.by])

type Models = Parameters<typeof modelName>[1]
/** The model as the line under an answer names it; its id where it has no name here, as one only the server knows. */
const modelOf = (model: NonNullable<Running["model"]>, models: Models) => modelName(model, models) ?? model.id

/** A part of a line, with its rank, no two alike: in a narrow window the lowest goes first. A `cut` one is shortened before it goes. */
interface Part {
  readonly text: string
  readonly rank: number
  readonly cut?: { readonly before: string; readonly text: string }
}

const known = (parts: (Part | false | undefined | "")[]) => parts.flatMap((part) => (part ? [part] : []))
const reason = (rank: number, before: string, text: string | undefined): Part | undefined => {
  const line = text?.replace(/\s+/g, " ").trim()
  return line ? { text: before + line, rank, cut: { before, text: line } } : undefined
}

function fit(parts: Part[], width: number) {
  const left = [...parts]
  const line = () => left.map((part) => part.text).join("")
  while (left.length > 1 && stringWidth(line()) > width) {
    const lowest = left.reduce((low, part) => (part.rank < low.rank ? part : low))
    const at = left.indexOf(lowest)
    const room = width - (stringWidth(line()) - stringWidth(lowest.text))
    if (lowest.cut && room - stringWidth(lowest.cut.before) >= 2) {
      const text = lowest.cut.before + Locale.truncateWidth(lowest.cut.text, room - stringWidth(lowest.cut.before))
      left[at] = { ...lowest, text }
      break
    }
    left.splice(at, 1)
  }
  // Where a long one had to go, a shorter one of less rank may still fit.
  for (const part of parts.filter((part) => !part.cut).toSorted((a, b) => b.rank - a.rank)) {
    if (left.some((kept) => kept.rank === part.rank)) continue
    const wider = parts.flatMap((one) => (one === part ? [one] : left.filter((kept) => kept.rank === one.rank)))
    if (stringWidth(wider.map((one) => one.text).join("")) <= width) left.splice(0, left.length, ...wider)
  }
  return Locale.truncateWidth(line(), width)
}

/**
 * How the running line begins, and since when the time after it counts: what its model does, `Compacting · thinking` and
 * then `Compacting · writing`, or `Compacting` alone, of the whole, where its text doesn't come as it is written.
 */
export function compactionPhase({ time }: Pick<Running, "time">) {
  if (time.writing !== undefined) return { label: "Compacting · writing", since: time.writing }
  if (time.thinking !== undefined) return { label: "Compacting · thinking", since: time.thinking }
  return { label: "Compacting", since: time.created }
}

/** How long the model thought before its summary's first word; undefined where nobody can tell, or the word came at once. */
function thoughtTime({ thinking, writing }: Running["time"]) {
  if (thinking === undefined || writing === undefined || writing - thinking < 100) return undefined
  return runTime(writing - thinking)
}

/**
 * What follows the time while it runs, at most `width` cells: ` · by CLIProxyPacer on <model> · cold`, how long its
 * model thought before it, once it writes: ` · thought 8.2s`, and what went before: ` · CLIProxyPacer couldn't:
 * <reason>`, ` · after <model> failed: <reason>`, or, when the same model tries again (its next login), ` · again after:
 * <reason>`. A narrow window drops the reason, the thought, `cold` and the writer, in this order, but for a short one that
 * still fits; the model is cut last.
 */
export function compactionRunning(
  message: Pick<Running, "writer" | "model" | "after"> & { readonly time?: Running["time"] },
  width: number,
  models?: Models,
) {
  const { writer, model, after, time } = message
  const thought = time && thoughtTime(time)
  const same = after && after.model.id === model?.id && after.model.providerID === model?.providerID
  const parts = known([
    thought && { text: ` thought ${thought}${writer || model ? " ·" : ""}`, rank: 2 },
    writer && { text: ` by ${nameOf(writer)}`, rank: 4 },
    model && { text: ` on ${modelOf(model, models)}`, rank: 5 },
    writer?.cold && { text: " · cold", rank: 3 },
    reason(1, " · CLIProxyPacer couldn't: ", writer?.fallback),
    after && reason(0, same ? " · again after: " : ` · after ${modelOf(after.model, models)} failed: `, after.reason),
  ])
  return parts.length && width > 2 ? " ·" + fit(parts, width - 2) : ""
}

/**
 * Who wrote a finished summary and in what `time`, at most `width` cells: `Compacted in 46.2s by CLIProxyPacer on
 * <model> · cold`. A narrow window drops the reason CLIProxyPacer couldn't, `cold`, and the writer, in this order, but for
 * a short one that still fits.
 */
export function compactionDone(
  message: Pick<Completed, "writer" | "model" | "native">,
  time: string | undefined,
  width: number,
  models?: Models,
) {
  const by = message.native?.messages ? PROVIDER : message.writer && nameOf(message.writer)
  return fit(
    known([
      { text: time ? `Compacted in ${time}` : "Compacted", rank: 5 },
      by && { text: ` by ${by}`, rank: 2 },
      message.model && { text: ` on ${modelOf(message.model, models)}`, rank: 3 },
      message.writer?.cold && { text: " · cold", rank: 1 },
      reason(0, " · CLIProxyPacer couldn't: ", message.writer?.fallback),
    ]),
    width,
  )
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength

/**
 * The numbers of a finished summary, in words, a line each: how long its model thought and then wrote, what it read and
 * wrote, and what the summary comes to with all that was added to it. `memory` is memory's start block, which follows
 * the summary as a message of its own; no provider counts it, so it is sized at the bytes a token had in the summary. A
 * `~` marks an estimate.
 */
export function compactionNumbers(
  message: Pick<Completed, "summary" | "size" | "tokens" | "writer"> & { readonly time?: Completed["time"] },
  memory?: string,
) {
  const { size, tokens, writer, time } = message
  const lines: string[] = []
  const thought = time && thoughtTime(time)
  if (thought && time.writing !== undefined && time.completed !== undefined)
    lines.push(`The model thought for ${thought}, then wrote for ${runTime(time.completed - time.writing)}`)
  const input = tokens ? tokens.input + tokens.cache.read + tokens.cache.write : 0
  const total = tokens ? tokens.output + tokens.reasoning : 0
  const output = size?.output ?? total
  // The usage is that of every request this compaction made; it describes the summary's own only when that was all.
  const only = output === total
  if (output > 0)
    lines.push(
      [
        input > 0 && only
          ? `The model read ${Locale.number(input)} tokens and wrote ${Locale.number(output)}`
          : `The model wrote ${Locale.number(output)} tokens`,
        only && tokens?.reasoning ? `, ${Locale.number(tokens.reasoning)} of them thinking` : "",
      ].join(""),
    )
  if (!size) return lines

  const earlier = EarlierMessages.split(message.summary)
  const written = earlier?.summary ?? message.summary
  const perToken = size.summary > 0 ? bytes(written) / size.summary : 4
  const kept = writer?.userMessages
  const others = earlier?.others.filter((entry) => entry.type === "message").length
  const parts = [
    { name: "summary", tokens: size.summary, estimated: size.estimated.includes("summary") },
    {
      name:
        kept && others
          ? `${kept} of your messages and ${others} from others`
          : kept
            ? `${kept} of your messages`
            : others
              ? `${others} ${others === 1 ? "message" : "messages"} from others`
              : "added by CLIProxyPacer",
      tokens: size.added,
      estimated: size.estimated.includes("added"),
    },
    { name: "memory", tokens: memory ? Math.round(bytes(memory) / perToken) : 0, estimated: true },
  ].filter((part) => part.tokens > 0)
  const estimated = parts.some((part) => part.estimated)
  const number = (value: number, estimate: boolean) => (estimate ? "~" : "") + Locale.number(value)
  const sum = number(
    parts.reduce((all, part) => all + part.tokens, 0),
    estimated,
  )
  const legend = !estimated
    ? ""
    : parts.every((part) => part.estimated)
      ? " (~ estimated)"
      : " (~ estimated, the rest counted)"
  lines.push(
    parts.length === 1
      ? `The summary is ${sum} tokens${legend}`
      : `In all ${sum} tokens: ${parts.map((part) => `${part.name} ${number(part.tokens, part.estimated)}`).join(" + ")}${legend}`,
  )
  return lines
}
