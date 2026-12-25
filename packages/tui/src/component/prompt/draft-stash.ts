import type { WidthMethod } from "@opentui/core"
import { AgentAttachment } from "@opencode/schema/prompt"
import { PromptInput } from "@opencode/schema/prompt-input"
import { Schema } from "effect"
import { appendPrompt, removePrompt, type PromptInfo } from "../../prompt/history"
import type { PromptRef } from "./index"

// Holds one in-progress draft per tab across Prompt remounts. A draft is
// consumed on take: restoring it moves it out of the stash, so a stale copy
// never shadows newer input.
export type DraftEntry = { prompt: PromptInfo; cursor: number }

const byTab = new Map<string | undefined, DraftEntry>()

export function takeDraft(sessionID: string | undefined) {
  const entry = byTab.get(sessionID)
  byTab.delete(sessionID)
  return entry
}

export function saveDraft(sessionID: string | undefined, entry: DraftEntry) {
  byTab.set(sessionID, entry)
}

const PastedText = Schema.Struct({
  text: Schema.String,
  source: Schema.Struct({ start: Schema.Finite, end: Schema.Finite, text: Schema.String }),
})

const CarriedPrompt = Schema.Struct({
  text: Schema.String,
  files: Schema.optional(
    Schema.mutable(
      Schema.Array(Schema.Struct({ ...PromptInput.FileAttachment.fields, path: Schema.optional(Schema.String) })),
    ),
  ),
  agents: Schema.optional(Schema.mutable(Schema.Array(AgentAttachment))),
  skills: Schema.optional(Schema.mutable(Schema.Array(PromptInput.SkillAttachment))),
  pasted: Schema.mutable(Schema.Array(PastedText)),
  mode: Schema.optional(Schema.Literals(["normal", "shell"])),
})

/**
 * A tab's draft as it outlives the process: no `sessionID` for the home screen's composer, and a `null` cursor at the
 * end of the text, which JSON writes for Infinity.
 */
export const CarriedDraft = Schema.Struct({
  sessionID: Schema.optional(Schema.String),
  prompt: CarriedPrompt,
  cursor: Schema.NullOr(Schema.Finite),
})
export type CarriedDraft = typeof CarriedDraft.Type

/**
 * Every stashed draft, for this screen to carry over when it restarts on a new release. Composers stash what they
 * hold when they close, so read this once the screen has closed.
 */
export function stashedDrafts(): CarriedDraft[] {
  return Array.from(byTab, ([sessionID, entry]) => ({
    sessionID,
    prompt: entry.prompt,
    cursor: Number.isFinite(entry.cursor) ? entry.cursor : null,
  })).filter((draft) => draft.prompt.text !== "")
}

/** Stashes drafts carried over from before a restart, for their composers to take when they mount. */
export function stashDrafts(drafts: ReadonlyArray<CarriedDraft>) {
  drafts.forEach((draft) => byTab.set(draft.sessionID, { prompt: draft.prompt, cursor: draft.cursor ?? Infinity }))
}

// Prompts an undo or revert appended, oldest first, so redo can take them back while keeping
// whatever was typed after them.
const restored = new Map<string, { prompt: PromptInfo; at: number }[]>()

const composers = new Map<string | undefined, PromptRef>()

/** Marks a tab's mounted composer as the one {@link appendToSessionPrompt} writes to; returns its unregister. */
export function registerComposer(sessionID: string | undefined, composer: PromptRef) {
  composers.set(sessionID, composer)
  return () => {
    if (composers.get(sessionID) === composer) composers.delete(sessionID)
  }
}

/**
 * Appends a prompt that comes back after an await (an undo or revert) to a session's composer if one is mounted, else
 * to its stashed draft, after anything already typed there. A session view remounts with its tab, so the composer it
 * started with may be gone by then. Records where it went so a redo can take it back, unless the restore commits
 * its revert or never staged one and passes `{ redoable: false }`. Returns the composer it wrote to.
 */
export function appendToSessionPrompt(
  sessionID: string,
  prompt: PromptInfo,
  widthMethod: WidthMethod,
  options?: { redoable?: boolean },
) {
  const composer = composers.get(sessionID)
  if (!composer) {
    const draft = takeDraft(sessionID)?.prompt
    const at = draft?.text.length ? draft.text.length + 2 : 0
    saveDraft(sessionID, { prompt: draft ? appendPrompt(draft, prompt, widthMethod) : prompt, cursor: Infinity })
    if (options?.redoable !== false) record(sessionID, prompt, at)
    return
  }
  composer.setMode("normal")
  const before = composer.current
  // The store write merges into the object this proxy reads, so measure before it changes.
  const at = before.text.length ? before.text.length + 2 : 0
  composer.set(appendPrompt(before, prompt, widthMethod))
  if (options?.redoable !== false) record(sessionID, prompt, at)
  return composer
}

function record(sessionID: string, prompt: PromptInfo, at: number) {
  const entries = restored.get(sessionID) ?? []
  restored.set(sessionID, entries)
  entries.push({ prompt, at })
}

/** Drops the redo record after a submit or clear, which already took the restored text back. */
export function forgetRestoredSessionPrompt(sessionID: string | undefined) {
  if (sessionID) restored.delete(sessionID)
}

/** Takes back the prompts a redo restored, leaving text typed after them. A remounted view reads its stashed draft. */
export function clearRestoredSessionPrompt(sessionID: string, widthMethod: WidthMethod) {
  const entries = restored.get(sessionID)
  if (!entries) return
  restored.delete(sessionID)
  const clear = (current: PromptInfo) =>
    entries.reduceRight((prompt, entry) => removePrompt(prompt, entry.prompt, entry.at, widthMethod), current)
  const composer = composers.get(sessionID)
  if (composer) {
    const next = clear(composer.current)
    if (next !== composer.current) composer.set(next)
    return
  }
  const draft = takeDraft(sessionID)
  if (!draft) return
  saveDraft(sessionID, { prompt: clear(draft.prompt), cursor: draft.cursor })
}
