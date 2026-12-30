export * as StoreApart from "./store-apart.js"

import { Context, Effect } from "effect"

// openforge (workspace task tsyscqmr6h05): long reads that no message waits for, such as what a terminal asks for as it
// opens a chat. Their statements go to the connection that only reads (StoreSwitch), so that a message sent meanwhile
// isn't behind them. Where the store has no such connection they run as any other.

export const Reads = Context.Reference<boolean>("@opencode/StoreApart", { defaultValue: () => false })

/**
 * Runs `effect`, whose statements only read. Only the reads themselves belong in it: what it forks keeps to that
 * connection too, and nothing can be written there.
 */
export const reading = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Reads, true)
