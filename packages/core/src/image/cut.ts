export * as ImageCut from "./cut.js"

import type { LLMRequest, Media } from "@opencode/ai/effect"
import type { Content } from "@opencode/schema/tool"

// openforge (task 2hgt965q1ket): which of a request's pictures go out, replacing upstream's cut. Upstream
// cut the oldest pictures whenever a chat's passed 25 MiB, also while its prompt cache was warm, so the next request
// missed the cache from the first cut picture on (a 189k-token miss on 20 Dec 2026). Here a chat's pictures are cut
// only at its cold points, where its cache is gone anyway (`SessionPromptStart`: its first step, after a compaction,
// after its cache went cold), and the cut is kept until the next one. While warm, a picture goes only once the request
// would be over its provider's published limits; a chat that keeps its start until a compaction (a tied model) compacts
// there instead, and a cold return cuts none of its pictures. Chats with optimized images use `ImageBudget`, which never cuts.

const MiB = 1024 * 1024

/** At a cold point, as upstream did: past 25 MiB of pictures the oldest go, down to 15 MiB. */
export const COLD = { trigger: 25 * MiB, target: 15 * MiB }

/** The pictures a request may carry at most, as its provider publishes them. */
export interface Limits {
  readonly bytes: number
  readonly count: number
}

/**
 * A provider's published limits, by the model's family; a model without published ones keeps upstream's 25 MiB, also
 * while warm.
 * - Anthropic (spec images, Found): 128 MB and 600 images a request; 8 MB are left for the rest.
 * - OpenAI (its vision guide, memory c7ee9hzzvs07): 512 MB and 1,500 images a request; 12 MB are left for the rest.
 */
export const limits = (model: { readonly id: string }): Limits => {
  const id = model.id.split("/").at(-1) ?? model.id
  if (id.startsWith("claude-")) return { bytes: 120_000_000, count: 600 }
  if (id.startsWith("gpt-")) return { bytes: 500_000_000, count: 1_500 }
  return { bytes: COLD.trigger, count: Number.POSITIVE_INFINITY }
}

// Over a limit while warm, the oldest go down to this share of it, so a cut moves once in a while, not every request.
const AFTER = 0.6

export const REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]"

export const isImage = (mime: string) => mime.toLowerCase().startsWith("image/")

/** A picture's base64 bytes, as it goes out. */
export const mediaBytes = (media: Media.Asset) => {
  if (media.source.type === "base64") return media.source.data.length
  if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
  return 0
}

/** The request's pictures' sizes, in the order they come in it: attached, and in tool results. */
export const sizes = (messages: LLMRequest["messages"]) =>
  messages.flatMap((message) =>
    message.content.flatMap((part) => {
      if (part.type === "media") return isImage(part.media.mediaType) ? [mediaBytes(part.media)] : []
      if (part.type !== "tool-result" || part.result.type !== "content") return []
      return part.result.value.flatMap((item: Content) =>
        item.type === "file" && isImage(item.mime) ? [item.uri.length] : [],
      )
    }),
  )

/**
 * How many of the oldest pictures go. `from` is the cut kept since the chat's latest cold point; without one (at a
 * cold point, or with no record kept) the pictures are replayed as they came, dropping the oldest down to 15 MiB
 * whenever they pass 25 MiB, so the cut moves only every 10 MiB of new pictures. Then, from that cut, any picture
 * that takes the request over `limits` takes the oldest with it, down to 60 % of them. The same history always gives
 * the same cut, so a request repeats the one before and only adds to it.
 */
export const cut = (pictures: ReadonlyArray<number>, from: number | undefined, limits: Limits) => {
  const start = from === undefined ? replay(pictures) : Math.min(from, pictures.length)
  let cut = start
  let kept = 0
  let count = 0
  for (let index = start; index < pictures.length; index++) {
    kept += pictures[index]!
    count++
    if (kept <= limits.bytes && count <= limits.count) continue
    while (cut < index && (kept > limits.bytes * AFTER || count > limits.count * AFTER)) {
      kept -= pictures[cut++]!
      count--
    }
  }
  return cut
}

const replay = (pictures: ReadonlyArray<number>) => {
  let cut = 0
  let kept = 0
  for (const size of pictures) {
    kept += size
    if (kept <= COLD.trigger) continue
    while (kept > COLD.target) kept -= pictures[cut++]!
  }
  return cut
}

/** The note a cut picture leaves, for the `index`th picture of a request; none for a picture kept. */
export const note = (index: number, count: number) => (index < count ? REMOVED : undefined)
