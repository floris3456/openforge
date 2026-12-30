export * as ConfigDatabase from "./database.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

// openforge: where the service's work on its database runs (workspace task 1n2d2txm2j4j).
export class Info extends Schema.Class<Info>("Config.Database")({
  own_thread: Schema.Boolean.pipe(optional).annotate({
    description:
      "Do the service's work on its database on a thread of its own (default: false). One slow read or write then holds up only the chat that needs it, not every chat; the service takes some more memory. A change is in force at once, while chats go on.",
  }),
}) {}
