export * as ConfigMachines from "./machines.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

// openforge: what a chat in a folder on a machine may reach of the computer openforge runs on (the workspace's spec
// docs/specs/remote-machines.md, its change of 2026-12-05), and the homes that stand for such folders (spec
// docs/specs/enter-remote-folder.md, section 9).
export class Info extends Schema.Class<Info>("Config.Machines")({
  server_access: Schema.Boolean.pipe(optional).annotate({
    description:
      "Let a chat inside a folder on a machine, or at a home that stands for one (`homes`), reach the computer openforge runs on, as any other chat there does: name `local:` paths in its file tools, shell working directory and machine tools, and change files in openforge's own folders there (default: false). Read only from this install's own config (its config folder, the system config folder, or OPENCODE_CONFIG_CONTENT), never from a project's.",
  }),
  homes: Schema.Record(Schema.String, Schema.String)
    .pipe(optional)
    .annotate({
      description:
        "Folders on this computer that are homes of folders on machines, each an absolute path mapped to its folder there (`machine:/path`). A chat at such a home is told the code isn't there and enters that folder to work on it; on this computer its tools reach only the home folder, the machines and the files openforge hands it, unless `server_access` opens it. Each enter of that folder fetches the home's files again when it is a git checkout. Read only from this install's own config, as `server_access` is.",
    }),
}) {}
