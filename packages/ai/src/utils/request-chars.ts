import type { Media } from "../media.js"
import type { ContentPart, LLMRequest, ToolResultValue } from "../schema/index.js"

/**
 * About how many characters a request's messages carry: their text, reasoning, media and tool results, which is what
 * encoding its body takes time by. A tool call's input, the system prompt and the tool definitions are left out, a few
 * tens of KB at most; the estimate only says whether the body is long enough to encode in slices (`SLICE_CHARS`).
 */
export const requestChars = (request: LLMRequest) =>
  request.messages.reduce(
    (total, message) => message.content.reduce((sum, part: ContentPart) => sum + partChars(part), total),
    0,
  )

const partChars = (part: ContentPart): number => {
  if (part.type === "text") return part.text.length
  if (part.type === "reasoning") return part.text.length + (part.encrypted?.length ?? 0)
  if (part.type === "media") return sourceChars(part.media.source)
  if (part.type === "tool-result") return resultChars(part.result)
  return 0
}

const sourceChars = (source: Media.Source) => {
  if (source.type === "bytes") return Math.ceil(source.data.byteLength / 3) * 4
  if (source.type === "base64") return source.data.length
  if (source.type === "url") return source.url.length
  return 0
}

const resultChars = (result: ToolResultValue) => {
  if (result.type === "content")
    return result.value.reduce((sum, item) => sum + (item.type === "text" ? item.text.length : item.uri.length), 0)
  return typeof result.value === "string" ? result.value.length : 0
}
