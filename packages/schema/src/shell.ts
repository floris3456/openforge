export * as Shell from "./shell.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { ephemeral, inventory } from "./event.js"
import { ascending } from "./identifier.js"
import { NonNegativeInt, statics } from "./schema.js"

const IDSchema = Schema.String.check(Schema.isStartingWith("sh_")).pipe(
  Schema.brand("Shell.ID"),
  Schema.annotate({ identifier: "Shell.ID" }),
)

export const ID = IDSchema.pipe(
  statics((schema: typeof IDSchema) => {
    const create = () => schema.make("sh_" + ascending())
    return {
      create,
      ascending: (id?: string) => (id === undefined ? create() : schema.make(id)),
    }
  }),
)
export type ID = typeof ID.Type

export const Status = Schema.Literals(["running", "exited", "timeout", "killed"])
export type Status = typeof Status.Type

export const Time = Schema.Struct({
  started: Schema.Finite.annotate({ description: "Start time in milliseconds since the Unix epoch" }),
  completed: optional(Schema.Finite).annotate({
    description: "Completion time in milliseconds since the Unix epoch",
  }),
})
export interface Time extends Schema.Schema.Type<typeof Time> {}

// Opaque caller-supplied tags echoed back on Info and events. The Shell service never interprets
// these; callers (e.g. ShellTool stores the originating session ID) use them to filter or correlate.
export const Metadata = Schema.Record(Schema.String, Schema.Unknown)
export type Metadata = typeof Metadata.Type

export const Info = Schema.Struct({
  id: ID,
  status: Status,
  command: Schema.String,
  cwd: Schema.String,
  shell: Schema.String,
  // Absolute path of the file capturing combined stdout/stderr. Page through it via `output`.
  file: Schema.String,
  // openforge: a copy of that file on the machine the command ran on, which a chat there reads with its own shell.
  copy: optional(
    Schema.Struct({
      machine: Schema.String.annotate({ description: "The machine the command ran on" }),
      file: Schema.String.annotate({ description: "The copy's absolute path on that machine" }),
    }),
  ),
  pid: optional(NonNegativeInt),
  exit: optional(Schema.Finite),
  signal: optional(Schema.String),
  // Always present; defaults to an empty object when the creator supplies no metadata.
  metadata: Metadata,
  time: Time,
}).annotate({ identifier: "Shell.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

const Created = ephemeral({ type: "shell.created", schema: { info: Info } })
const Exited = ephemeral({ type: "shell.exited", schema: { id: ID, exit: optional(Schema.Finite), status: Status } })
const Deleted = ephemeral({ type: "shell.deleted", schema: { id: ID } })
export const Event = { Created, Exited, Deleted, Definitions: inventory(Created, Exited, Deleted) }

export const CreateInput = Schema.Struct({
  command: Schema.String,
  cwd: optional(Schema.String),
  timeout: optional(NonNegativeInt),
  metadata: optional(Metadata),
})
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

// Descriptions sit on the inner schema because the query string codec drops annotations on `optional` itself.
export const OutputInput = Schema.Struct({
  cursor: optional(
    NonNegativeInt.annotateKey({
      description: "Byte offset to read from, such as the cursor of the previous page. Defaults to 0.",
    }),
  ),
  limit: optional(NonNegativeInt.annotateKey({ description: "Maximum number of bytes to return. Defaults to 65536." })),
})
export interface OutputInput extends Schema.Schema.Type<typeof OutputInput> {}

export const Output = Schema.Struct({
  output: Schema.String,
  // Absolute cursor after this page. Equals `size` once fully caught up.
  cursor: NonNegativeInt,
  // Total bytes captured so far. A consumer has more to page while `cursor < size`.
  size: NonNegativeInt,
  // Bytes before this page's output were skipped: dropped from a large output, or passed over by a live view.
  truncated: Schema.Boolean,
})
export interface Output extends Schema.Schema.Type<typeof Output> {}

export const WatchInput = Schema.Struct({
  cursor: optional(NonNegativeInt),
})
export interface WatchInput extends Schema.Schema.Type<typeof WatchInput> {}

// Live output as it arrives, then the terminal Info. A reader that falls behind skips ahead (`truncated`).
export const WatchEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("output"), ...Output.fields }),
  Schema.Struct({ type: Schema.Literal("exited"), info: Info }),
]).annotate({ identifier: "Shell.WatchEvent" })
export type WatchEvent = typeof WatchEvent.Type
