export * as ChatService from "./chat-service"

import { Product } from "@opencode/schema/product"
import { Effect, FileSystem, Option, Schema } from "effect"
import { chat } from "../util/chat"
import { PlainError } from "../util/error"
import { variable } from "../util/here"
import { ServiceConfig } from "./service-config"

// What signs in to a service is a person's to hand out: with the password, or a link that pairs a device, a command can
// do on the service whatever the person can, in every chat (workspace task ng896b95d19j). So a chat's command gets
// neither from the service its chat runs on, and changes neither. This guards against a slip, not against intent: a
// command that no sandbox holds can read the settings file itself.

const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ url: Schema.String })))

/**
 * Whether this is a chat's command and the service of this home the one its chat runs on. A service of another home,
 * such as one a test starts, is not; nor is there one without a registration, as a service ends once its file is gone.
 */
const own = Effect.gen(function* () {
  const inside = chat()
  if (!inside) return false
  // A machine's own service, where it has one, serves other chats.
  if (!inside.service && variable()) return false
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* ServiceConfig.registrationFile()).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    // One a sandbox keeps from the command is the chat's own.
    Effect.orElseSucceed(() => Option.some("")),
  )
  if (Option.isNone(text)) return false
  const registered = Option.getOrUndefined(decodeRegistration(text.value))
  if (!registered || !inside.service) return true
  // Both are addresses of this computer, where a port is one service's: one that listens everywhere registers as 0.0.0.0.
  const port = portOf(registered.url)
  return port === undefined || port === portOf(inside.service.url)
})

const portOf = (value: string) => {
  const url = URL.parse(value)
  return url ? url.port || url.protocol : undefined
}

/** Fails for a chat's command on the service its chat runs on: `does` is what it may not do, `instead` what serves it. */
export const refuse = Effect.fn("cli.chat-service.refuse")(function* (does: string, instead?: string) {
  if (!(yield* own)) return
  return yield* Effect.fail(
    new PlainError(
      `A chat's command may not ${does} the service it runs on. ${instead ?? "Ask the person to do it in a terminal of their own."}`,
    ),
  )
})

const GUARDED: Readonly<Record<string, string>> = { password: "the password", remote: "the remote access" }

/** Before the setting `key` is read. Whether remote access is on is no secret; its address is never printed. */
export const reads = Effect.fnUntraced(function* (key: string | undefined) {
  if (key !== "password") return
  yield* refuse(
    `read ${GUARDED[key]} of`,
    `${Product.binary}'s commands sign in by themselves: \`${Product.binary} api\` calls the service, \`${Product.binary} cpp\` reads CLIProxyPacer.`,
  )
})

/** Before the setting `key` is set or unset. */
export const changes = Effect.fnUntraced(function* (key: string) {
  const what = Object.hasOwn(GUARDED, key) ? GUARDED[key] : undefined
  if (what) yield* refuse(`change ${what} of`)
})
