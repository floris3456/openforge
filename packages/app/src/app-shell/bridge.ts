import { Effect, Option, Schema } from "effect"

// openforge: the web client inside the person's phone app (workspace task g804hdtrhzr7). The app's shell offers
// `window.appShell` before the page's first script; without it, nothing in this folder changes the page. A message from
// here only ever moves to a place: a chat shows what agents wrote, so it never answers, signs in or names an address.

export type ToShell =
  | { readonly type: "ready" }
  | { readonly type: "back"; readonly can: boolean }
  /** The bar's arrow on the first chat: what the phone's *back* does there. */
  | { readonly type: "leave" }
  | { readonly type: "open"; readonly what: "chat"; readonly chat: string }
  | { readonly type: "open"; readonly what: "review" | "task"; readonly ref: string }

/** A bar's height; what is no height counts as none. */
const Pixels = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(0)),
)

const FromShell = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("back") }),
    Schema.Struct({
      type: Schema.Literal("open"),
      // An id and nothing else, so that no message leads to another page.
      chat: Schema.String.check(Schema.isPattern(/^ses_[A-Za-z0-9]+$/)),
    }),
    Schema.Struct({ type: Schema.Literal("insets"), top: Pixels, bottom: Pixels, keyboard: Pixels }),
    Schema.Struct({ type: Schema.Literal("shown"), active: Schema.Boolean }),
  ]),
)

export type FromShell = typeof FromShell.Type

/** One of the shell's messages, or none when it has another shape or comes from a later shell. */
export const decodeShellMessage = Schema.decodeUnknownOption(FromShell)

interface Port {
  postMessage(text: string): void
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
}

declare global {
  interface Window {
    appShell?: Port
  }
}

/** Whether the page runs inside the app. The object is there before the first script or never. */
export const inAppShell = typeof window !== "undefined" && typeof window.appShell?.postMessage === "function"

export function tellShell(message: ToShell) {
  window.appShell?.postMessage(JSON.stringify(message))
}

/** Hears the shell until the returned function runs. A message of another shape or type is left alone. */
export function hearShell(listen: (message: FromShell) => void) {
  const port = window.appShell

  if (!port) return () => undefined

  const heard = (event: { readonly data: unknown }) => {
    const message = decodeShellMessage(event.data)

    if (Option.isSome(message)) listen(message.value)
  }

  port.addEventListener("message", heard)

  return () => port.removeEventListener("message", heard)
}
