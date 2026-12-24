export * as PacerLinks from "./links.js"

import type { Provider } from "@opencode/schema/provider"
import { isRecord } from "@opencode/util/record"
import { PacerEndpoint } from "./endpoint.js"

// CLIProxyPacer shows the model a long link in a short form and puts the address back wherever the model writes that
// form (the workspace's task s6wjphvxtp54). One that is still in a tool's input here stands for no address: the model
// made it up, for an address it only had in mind. The call runs as it was written, and its result ends with what was
// wrong, or the agent sees a request fail without a reason. Said here and not by CLIProxyPacer, as a result is new text,
// which costs a running chat none of its cache.
//
// Its exact form: a site at most, then a name of small letters and digits. A search for the form itself, the only other
// thing that stood in 80,797 calls of a day (24 December 2026), is none. Written with escapes, since what an agent reads
// and writes of this file passes CLIProxyPacer too.
const LINK = /\u2039url:(?:[^\s/"'`\\^*()\u203a]+\/)?[a-z0-9]{7,52}\u203a/g

/**
 * Tools that keep, look for or hand on the text they are given: such a link in it is written or quoted, as in a test,
 * and asks for no address. A chat it is handed to is told when it uses it.
 */
const TEXT: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "patch",
  "grep",
  "glob",
  "question",
  "todowrite",
  "subagent",
  "task",
  "remember",
  "recall",
])

/** What a call's result ends with when its input asks for a link the model made up; undefined when it doesn't. */
export function note(providerID: Provider.ID, tool: string, input: unknown) {
  if (String(providerID) !== PacerEndpoint.id || TEXT.has(tool)) return undefined
  const found = [...new Set(madeUp(input))]
  if (found.length === 0) return undefined
  if (found.length === 1)
    return `The short link ${found[0]} stands for no address this chat was given, so this call ran with it as it is. Write the address in full.`
  return `The short links ${found.slice(0, -1).join(", ")} and ${found.at(-1)} stand for no address this chat was given, so this call ran with them as they are. Write each address in full.`
}

function madeUp(input: unknown): string[] {
  if (typeof input === "string") return input.match(LINK) ?? []
  if (Array.isArray(input)) return input.flatMap(madeUp)
  if (isRecord(input)) return Object.values(input).flatMap(madeUp)
  return []
}
