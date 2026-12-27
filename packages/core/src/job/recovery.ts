import { Agent } from "@opencode/schema/agent"
import { VideoID } from "@opencode/schema/generate"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { Tool } from "@opencode/schema/tool"
import { Schema } from "effect"
import { Environment } from "../environment/index.js"
import { SessionMessage } from "../session/message.js"
import { SessionSchema } from "../session/schema.js"
import { SubagentReply } from "../session/execution/subagent-reply.js"

const Shell = Schema.Struct({
  kind: Schema.Literal("shell"),
  sessionID: SessionSchema.ID,
  shellID: Schema.String,
  command: Schema.String,
  /** openforge: its time limit moved it to the background, on this computer (`ShellRunaway`). */
  overran: Schema.optionalKey(Schema.Literal(true)),
  ...ShellPersistent.fields,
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

export const RecoverySchema = Schema.Union([
  CodeMode,
  Shell,
  Image,
  Schema.Struct({
    ...Video.fields,
    videoID: VideoID,
    target: Schema.optionalKey(
      Schema.Struct({
        base: Environment.Place,
        cwd: Schema.optionalKey(Environment.Place),
        agent: Schema.optionalKey(Agent.ID),
        messageID: SessionMessage.ID,
        callID: Tool.CallID,
        authorizedExternal: Schema.Array(Schema.String),
      }),
    ),
  }),
  Schema.Struct({
    ...subagent,
    parentSessionID: SessionSchema.ID,
    outstanding: Schema.optionalKey(Schema.Array(OutstandingItem)),
    /** openforge: the report before this one listed the same `outstanding` to the same parent (`SubagentListed`). */
    relisted: Schema.optionalKey(Schema.Literal(true)),
    /** openforge: the header the reply opened with (`SubagentReply`); the report wakes the parent. */
    reply: Schema.optionalKey(Schema.Literals(SubagentReply.KINDS)),
    /** openforge: the reply had none and the subagent was idle: its parent gets a silent note, not woken. */
    silent: Schema.optionalKey(Schema.Literal(true)),
    /** openforge: its parent still waited for word of it, which a crash before the silent note must not lose. */
    owed: Schema.optionalKey(Schema.Literal(true)),
    /** openforge: its parent waited for the answer until a message moved the wait: it gets it whatever its header. */
    awaited: Schema.optionalKey(Schema.Literal(true)),
    /** Report cursor: only turns after this sequence belong to a held subagent's next report. */
    afterSeq: Schema.optionalKey(Schema.Number),
  }),
])

export type Recovery = typeof RecoverySchema.Type
