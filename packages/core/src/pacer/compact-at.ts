export * as PacerCompactAt from "./compact-at.js"

import type { Model } from "../model.js"
import type { SessionSchema } from "../session/schema.js"

// openforge: a model that several of CLIProxyPacer's providers serve may compact at another size on each. CPP names the
// size of the account that answered on each answer (`X-Pacer-Compact-At`), kept here for the chat's next step; without
// one the model's own holds (`Model.Info.limit.compact`).

type Ref = Pick<Model.Ref, "providerID" | "id">

const chats = new Map<SessionSchema.ID, { readonly model: string; readonly tokens: number }>()
const name = (ref: Ref) => `${ref.providerID}/${ref.id}`

/** What the chat's newest answer on `ref` said; undefined takes away what an earlier one did. */
export function seen(sessionID: SessionSchema.ID, ref: Ref, tokens: number | undefined) {
  if (tokens === undefined) chats.delete(sessionID)
  else chats.set(sessionID, { model: name(ref), tokens })
}

/** `model` with the size its chat compacts at on its account. */
export function apply<M extends { readonly ref: Ref; readonly limit: Model.Info["limit"] }>(
  sessionID: SessionSchema.ID,
  model: M,
): M {
  const held = chats.get(sessionID)
  if (held === undefined || held.model !== name(model.ref) || held.tokens === model.limit.compact) return model
  return { ...model, limit: { ...model.limit, compact: held.tokens } }
}
