import { Context, type Duration } from "effect"

/** The pause before a broken event stream is opened again. */
export const RetryDelay = Context.Reference<Duration.Input>("@opencode/cli/acp/Events/RetryDelay", {
  defaultValue: () => "1 second",
})

export * as ACPEvents from "./events"
