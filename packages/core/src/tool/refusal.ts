export * as ToolRefusal from "./refusal.js"

// A call refused by design, apart from one that failed (workspace task 1mksecrpzhkv): a subagent past its depth limit,
// a lead's message held for an unanswered review, a chat past its subagent places, a call outside a task. The model
// reads the same text either way; the failure's metadata carries the mark, so that CLIProxyPacer's health sweep counts
// it apart from the failures (`PacerCalls`).

/** The metadata key that names why a call was refused. */
export const KEY = "refused"

/** A refusal's metadata, to give its `ToolFailure`: `reason` in a few words. */
export const metadata = (reason: string): Record<string, unknown> => ({ [KEY]: reason })

/** Why a call was refused by design, from its failure's metadata; undefined for a failure. */
export const of = (metadata: Readonly<Record<string, unknown>> | undefined): string | undefined => {
  const reason = metadata?.[KEY]
  return typeof reason === "string" ? reason : undefined
}
