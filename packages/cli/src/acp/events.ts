import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client/effect"
import { Cause, Context, Deferred, Effect, Stream, type Duration } from "effect"

/** The pause before a broken event stream is opened again. */
export const RetryDelay = Context.Reference<Duration.Input>("@opencode/cli/acp/Events/RetryDelay", {
  defaultValue: () => "1 second",
})

/**
 * Listens to the server's events until the scope closes, and opens the stream again whenever it ends or breaks. Its
 * result waits until the first stream is connected or has failed.
 */
export const follow = Effect.fnUntraced(function* (
  client: OpenCodeClient,
  input: {
    /** Names the stream in the log. */
    readonly name: string
    readonly onEvent: (event: OpenCodeEvent) => Effect.Effect<void>
    /** Reads what was missed. Runs once a later stream is connected, before the first event of it. */
    readonly onReconnected: Effect.Effect<void>
  },
) {
  const delay = yield* RetryDelay
  const connected = yield* Deferred.make<void>()
  let attempts = 0
  // One line for each break, however many tries the next connection takes.
  let reported = false
  yield* Effect.suspend(() => {
    const again = attempts++ > 0
    return client.event.subscribe().pipe(
      Stream.runForEach((event) => {
        if (event.type !== "server.connected") return input.onEvent(event)
        reported = false
        return Deferred.succeed(connected, undefined).pipe(Effect.andThen(again ? input.onReconnected : Effect.void))
      }),
    )
  }).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause) || reported) return Effect.void
      reported = true
      return Effect.logWarning(`ACP ${input.name} event stream failed`, cause)
    }),
    Effect.ensuring(Deferred.succeed(connected, undefined)),
    Effect.andThen(Effect.sleep(delay)),
    Effect.forever,
    Effect.forkScoped,
  )
  return Deferred.await(connected)
})

export * as ACPEvents from "./events"
