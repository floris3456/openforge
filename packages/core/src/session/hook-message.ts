export * as SessionHookMessage from "./hook-message.js"

import type { Message } from "@opencode/ai/effect"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"

/** A request message as core builds it. `metadata` is the stored Session message's, for hooks to read. */
export type RequestMessage = Message & { readonly metadata?: Record<string, unknown> }

type Metadata = { readonly native?: unknown; readonly providerMetadata?: unknown }
type Shape = { readonly content: ReadonlyArray<object> }

// openforge: what each message in hook shape was made from. A long chat has thousands, and no hook changes most of
// them: those go on as the messages they were, where a copy would be made anew, and checked, for the request.
const origins = new WeakMap<object, Shape>()

/** Hooks see provider metadata as `providerMetadata`, its name before `@opencode/ai` called it `native`. */
export const toHook = (message: RequestMessage | SessionRequestMessage) => {
  const hooked = move(message, "native", toProviderMetadata)
  if (hooked !== message) origins.set(hooked, message)
  return hooked as SessionRequestMessage
}

/** Back to `native`: the hook's `native` if it set that key, otherwise `providerMetadata`. */
export const fromHook = (message: SessionRequestMessage) => {
  const origin = origins.get(message)
  if (origin && unchanged(message, origin)) return origin as RequestMessage
  return move(message, "providerMetadata", toNative) as RequestMessage
}

/** Whether `hooked` still says what `toHook` made of `origin`: hooks may have changed the copy in place. */
const unchanged = (hooked: Shape, origin: Shape) =>
  same(hooked, origin, "content") &&
  hooked.content.length === origin.content.length &&
  hooked.content.every((part, index) => part === origin.content[index] || same(part, origin.content[index]!))

const same = (hooked: object, origin: object, except?: string) => {
  const now = hooked as Record<string, unknown>
  const before = origin as Record<string, unknown>
  const keys = Object.keys(now)
  return (
    keys.length === Object.keys(before).length &&
    keys.every((key) =>
      key === except
        ? Object.hasOwn(before, key)
        : key === "providerMetadata" && !Object.hasOwn(before, key)
          ? Object.hasOwn(before, "native") && now[key] === before.native
          : Object.hasOwn(before, key) && now[key] === before[key],
    )
  )
}

const toProviderMetadata = (value: object) => {
  if (!Object.hasOwn(value, "native")) return value
  const { native, ...rest } = value as Metadata
  return { ...rest, providerMetadata: native }
}

const toNative = (value: object) => {
  if (!Object.hasOwn(value, "providerMetadata")) return value
  const { native, providerMetadata, ...rest } = value as Metadata
  return { ...rest, native: Object.hasOwn(value, "native") ? native : providerMetadata }
}

const move = (message: Shape, key: string, rename: (value: object) => object): Shape => {
  if (!Object.hasOwn(message, key) && !message.content.some((part) => Object.hasOwn(part, key))) return message
  return { ...rename(message), content: message.content.map(rename) }
}
