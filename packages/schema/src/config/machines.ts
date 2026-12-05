export * as ConfigMachines from "./machines.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

// openforge: what a chat in a folder on a machine may reach of the computer openforge runs on (the workspace's spec
// docs/specs/remote-machines.md, its change of 2026-12-05).
export class Info extends Schema.Class<Info>("Config.Machines")({
  server_access: Schema.Boolean.pipe(optional).annotate({
    description:
      "Let a chat in a folder on a machine reach the computer openforge runs on, as a chat on that computer does: name `local:` paths in its file tools, shell working directory, cd and machine tools, and change files in openforge's own folders there (default: false). Read only from this install's own config (its config folder, the system config folder, or OPENCODE_CONFIG_CONTENT), never from a project's.",
  }),
}) {}
