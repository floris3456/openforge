export * as ConfigAdmission from "./admission.js"

import { Schema } from "effect"

// openforge: an admission service decides when each shell command of an agent starts.
export class Info extends Schema.Class<Info>("Config.Admission")({
  socket: Schema.String.annotate({
    description:
      "Absolute path of the admission service's Unix socket. A command on a machine asks the socket at the same path there.",
  }),
}) {}
