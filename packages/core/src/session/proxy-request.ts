export * as SessionProxyRequest from "./proxy-request.js"

import type { HttpMiddleware } from "@opencode/ai/effect"
import { Clock, Effect } from "effect"

// CLIProxyPacer names the request behind each model answer in `X-CPA-Trace-Id`, as
// `<yyyymmddhhmmss>-<account>-<request ID>` (its `dispatch::Trace::selected`). The request ID, a UUID, is what its
// request records (`requests.ext`) and stored prompts go by. A request it refuses before choosing an account has none.
const TRACE = /^\d{14}-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** The request ID in an `X-CPA-Trace-Id` value; undefined for anything else. */
export function requestID(trace: string | undefined) {
  if (trace === undefined) return undefined
  return TRACE.exec(trace)?.[1]?.toLowerCase()
}

/**
 * HTTP middleware that keeps the request ID of the latest answer, around `inner` when there is one, so the answer
 * seen is the provider's own and not one a hook rewrote. It reads their headers and leaves the request and its body as
 * they are: the request ID, the chat's tool list version (`X-Pacer-Tools`, undefined when absent), which goes to
 * `tools`, and where the chat compacts on the account that answered (`X-Pacer-Compact-At`), which goes to `compactAt`.
 * It also keeps when that answer began (`responded`), where a step's thinking can start, and when its request reached
 * the model (`reached`): when it was sent, plus the wait CLIProxyPacer reports for itself in `X-CPA-Dispatched-Ms` (its
 * pacing, the account's selection, a retry), which is no thinking.
 */
export function capture(
  inner: HttpMiddleware | undefined,
  tools?: (version: string | undefined) => void,
  compactAt?: (tokens: number | undefined) => void,
) {
  const seen: { id?: string; at?: number; sent?: number; dispatched?: number } = {}
  let sending: ((at: number) => Effect.Effect<void>) | undefined
  const http: HttpMiddleware = (request, handler) => {
    const read: typeof handler = (sent) =>
      Clock.currentTimeMillis.pipe(
        Effect.tap((at) => Effect.sync(() => (seen.sent = at))),
        Effect.tap((at) => sending?.(at) ?? Effect.void),
        Effect.andThen(handler(sent)),
        Effect.tap((response) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((at) => {
              seen.id = requestID(response.headers["x-cpa-trace-id"])
              seen.at = at
              seen.dispatched = dispatched(response.headers["x-cpa-dispatched-ms"])
              tools?.(response.headers["x-pacer-tools"])
              const tokens = Number(response.headers["x-pacer-compact-at"])
              compactAt?.(Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined)
            }),
          ),
        ),
      )
    return inner ? inner(request, read) : read(request)
  }
  return {
    http,
    current: () => seen.id,
    /** Has `tell` told as the request goes, with when. */
    sending: (tell: (at: number) => Effect.Effect<void>) => {
      sending = tell
    },
    responded: () => seen.at,
    reached: () => (seen.sent === undefined ? undefined : seen.sent + (seen.dispatched ?? 0)),
  }
}

/** CLIProxyPacer's own wait before its upstream attempt began (`X-CPA-Dispatched-Ms`, whole ms); undefined without it. */
function dispatched(header: string | undefined) {
  const ms = Number(header)
  return header !== undefined && Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined
}
