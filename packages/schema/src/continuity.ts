export * as Continuity from "./continuity.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"

/** Work a pause waits for: a step that has not reached a boundary, a running tool or a model call. */
export interface Work extends Schema.Schema.Type<typeof Work> {}
export const Work = Schema.Struct({
  sessionID: SessionID.pipe(optional),
  kind: Schema.Literals(["step", "tool", "model"]),
  name: Schema.String,
}).annotate({ identifier: "Continuity.Work" })

export const State = Schema.Literals(["running", "pausing", "paused"]).annotate({ identifier: "Continuity.State" })
export type State = typeof State.Type

/** A tool runner of this or an earlier release that held commands when the service started. */
export interface Runner extends Schema.Schema.Type<typeof Runner> {}
export const Runner = Schema.Struct({
  version: Schema.String,
  /** The service talks to it, so its commands reach their tool calls. */
  reachable: Schema.Boolean,
  /** Why the service can't reach it. */
  reason: Schema.String.pipe(optional),
}).annotate({ identifier: "Continuity.Runner" })

export interface Status extends Schema.Schema.Type<typeof Status> {}
export const Status = Schema.Struct({
  state: State,
  /** openforge: the release a pause in progress, or the pause it ended in, is for, when the switch named it. */
  version: Schema.String.pipe(optional),
  /** The service started paused; writes are refused until it is resumed. */
  startedPaused: Schema.Boolean,
  /** When a pause in progress gives up, in epoch milliseconds. */
  deadline: Schema.Finite.pipe(optional),
  /** What a pause in progress still waits for. */
  waiting: Schema.Array(Work),
  /** Sessions with an execution that rests at a step boundary or in a wait that survives a stop. */
  rested: Schema.Array(SessionID),
  /** Sessions with an execution in this process. */
  active: Schema.Array(SessionID),
  /** Tool runners found at start, once the service has tried each; only `status` reports them. */
  runners: Schema.Array(Runner).pipe(optional),
}).annotate({ identifier: "Continuity.Status" })

export const PauseResult = Schema.Union([
  Schema.Struct({ paused: Schema.Literal(true), rested: Schema.Array(SessionID) }),
  Schema.Struct({ paused: Schema.Literal(false), waiting: Schema.Array(Work) }),
]).annotate({ identifier: "Continuity.PauseResult" })
export type PauseResult = typeof PauseResult.Type

const Pausing = ephemeral({
  type: "service.pausing",
  schema: { deadline: Schema.Finite, waiting: Schema.Array(Work), version: Schema.String.pipe(optional) },
})
const Paused = ephemeral({
  type: "service.paused",
  schema: { rested: Schema.Array(SessionID), version: Schema.String.pipe(optional) },
})
const Expired = ephemeral({ type: "service.pause.expired", schema: { waiting: Schema.Array(Work) } })
const Resumed = ephemeral({ type: "service.resumed", schema: {} })

export const Event = {
  Pausing,
  Paused,
  Expired,
  Resumed,
  Definitions: inventory(Pausing, Paused, Expired, Resumed),
}
