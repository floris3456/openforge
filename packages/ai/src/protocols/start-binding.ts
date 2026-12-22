import type { LanguageModel } from "../schema/index.js"
import { toolUpdateKinds } from "../tool-updates.js"
import { supportsThinkingBlockBinding } from "./utils/claude-model.js"

// openforge (the workspace's spec `docs/specs/frozen-prefix.md`, "Which models"): the models whose reasoning hangs on
// exactly what came before it, the system prompt and the tools included. A changed start loses all of it: Claude from
// 5.1 refuses or drops it, GPT from 6.2 drops it without an error, and so does Gemini by Google Cloud's documentation.
// Told by family and version, newer ones included, since a catalog may have no entry for a model yet.

/** Whose reasoning it is: another model of the same maker may read it, and none of another's can. */
export type Maker = "anthropic" | "openai" | "google"

export interface Binding {
  readonly maker: Maker
  /** The model takes added, changed and removed tools by a message at the end, on the route it is called by. */
  readonly tools: boolean
}

/** The maker a model's reasoning is tied to the start for, by its ID; undefined for a model without such a tie. */
export const maker = (id: string, compatibility?: LanguageModel["compatibility"]): Maker | undefined => {
  // An effort in brackets may follow the ID, as CLIProxyPacer takes it: `claude-opus-5-6(high)`.
  const name = id.replace(/\([^()]*\)$/, "")
  if (supportsThinkingBlockBinding({ id: name, compatibility })) return "anthropic"
  const gpt = /(?:^|\/)gpt-(\d+)(?:\.(\d+))?(?=$|[-:@])/i.exec(name)
  if (gpt && (Number(gpt[1]) > 6 || (Number(gpt[1]) === 6 && Number(gpt[2] ?? 0) >= 2))) return "openai"
  return /(?:^|\/)gemini-/i.test(name) ? "google" : undefined
}

export const of = (model: LanguageModel): Binding | undefined => {
  const found = maker(model.id, model.compatibility)
  return found && { maker: found, tools: toolUpdateKinds({ model }).includes("add") }
}

export * as StartBinding from "./start-binding.js"
