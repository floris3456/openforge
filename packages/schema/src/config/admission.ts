export * as ConfigAdmission from "./admission.js"

import { Schema } from "effect"

// openforge: an admission service decides when each shell command of an agent starts.
export class Info extends Schema.Class<Info>("Config.Admission")({
  socket: Schema.String.annotate({
    description:
      "Absolute path of the admission service's Unix socket. A command on a machine asks the socket at the same path there.",
  }),
  track: Schema.optional(Schema.String).annotate({
    description:
      "The track each command names, which the service's rules read: a template in which {chat} is the chat's title, {task} the task it works in, {agent} its agent and {project} the project's name. Without it a command names no track.",
  }),
}) {}
