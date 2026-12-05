import { VideoID } from "@opencode/schema/generate"
import { Schema } from "effect"
import { SessionSchema } from "../session/schema.js"

const Shell = Schema.Struct({
  kind: Schema.Literal("shell"),
  sessionID: SessionSchema.ID,
  shellID: Schema.String,
  command: Schema.String,
})
const Image = Schema.Struct({
  kind: Schema.Literal("image"),
  sessionID: SessionSchema.ID,
  path: Schema.String,
  model: Schema.String,
})
const Video = Schema.Struct({
  kind: Schema.Literal("video"),
  sessionID: SessionSchema.ID,
  path: Schema.String,
})
const subagent = {
  kind: Schema.Literal("subagent"),
  childSessionID: SessionSchema.ID,
  agent: Schema.String,
  description: Schema.String,
}

const CodeMode = Schema.Struct({ kind: Schema.Literal("codemode"), sessionID: SessionSchema.ID, jobID: Schema.String })
export const OutstandingItem = Schema.Union([
  Shell,
  Image,
  Video,
  CodeMode,
  Schema.Struct({ ...subagent, sessionID: SessionSchema.ID }),
])
export type OutstandingItem = typeof OutstandingItem.Type

/**
 * openforge (workspace spec `docs/specs/nested-agents.md`, section 3): a report its parent takes in at its next turn
 * without being woken: a turn the person started (`person`, with their words), one its parent's stop ended
 * (`stopped`), one that left work waiting for the person (`handed`, naming it), or one that ended while the child's
 * own work still runs (`running`). `SubagentNote`.
 */
const Note = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("person"), words: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("stopped") }),
  Schema.Struct({ kind: Schema.Literal("handed"), task: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("running") }),
])

export const RecoverySchema = Schema.Union([
  CodeMode,
  Shell,
  Image,
  Schema.Struct({ ...Video.fields, videoID: VideoID }),
  Schema.Struct({
    ...subagent,
    parentSessionID: SessionSchema.ID,
    outstanding: Schema.optionalKey(Schema.Array(OutstandingItem)),
    note: Schema.optionalKey(Note),
    /** openforge: the questions the turn's `ask_parent` calls asked, in order; the report wakes the parent. */
    asks: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
])

export type Recovery = typeof RecoverySchema.Type
