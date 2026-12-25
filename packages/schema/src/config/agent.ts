export * as ConfigAgent from "./agent.js"

import { Effect, Schema } from "effect"
import { Permission } from "../permission.js"
import { NonNegativeInt, optional, PositiveInt } from "../schema.js"
import { ConfigCodeMode } from "./codemode.js"
import { ConfigModel } from "./model.js"
import { ConfigProvider } from "./provider.js"
import { ConfigSandbox } from "./sandbox.js"

export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u))
export const Mode = Schema.Literals(["subagent", "primary", "all"])

/** openforge (workspace spec `docs/specs/nested-agents.md`, section 2): the subagents an agent's chat may have. */
export interface Subagents extends Schema.Schema.Type<typeof Subagents> {}
export const Subagents = Schema.Struct({
  depth: NonNegativeInt.pipe(optional).annotate({
    description:
      "How many levels of subagents may sit below this agent's chat. Read from the agent of a tree's top chat; a subagent's own only lowers it below itself. Without one, `experimental.subagent_depth`, then 1",
  }),
  max: NonNegativeInt.pipe(optional).annotate({
    description: "At most this many of this agent's subagents working at once; an idle one doesn't count",
  }),
  roles: Schema.Record(Schema.String, NonNegativeInt).pipe(optional).annotate({
    description: "At most this many working at once of each subagent, by its agent's name",
  }),
  judges: Schema.Boolean.pipe(optional).annotate({
    description:
      "Whether this agent's chat judges the review rounds its subagents hand in. With `false` (a planner over leads), CLIProxyPacer gives such a round to the nearest chat above it that judges, or to the person, and never holds this chat's follow-ups to a subagent for one. Without one, it judges",
  }),
  leads: Schema.Boolean.pipe(optional).annotate({
    description:
      "Whether this agent is a lead: run as a subagent, its chat tells CLIProxyPacer so on every request, and has a lead's rights on the board from its first, before any subagent of its own has worked. Without one, a subagent counts as a lead once its own subagents have made requests",
  }),
}).annotate({ identifier: "Config.Agent.Subagents" })

export class Info extends Schema.Class<Info>("Config.Agent")({
  model: ConfigModel.Selection.pipe(optional),
  request: ConfigProvider.Request.pipe(optional),
  system: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  mode: Mode.pipe(optional),
  hidden: Schema.Boolean.pipe(optional),
  // An unsupported color, such as a V1 theme name, should not drop the whole agent.
  color: Color.pipe(
    Schema.catchDecoding(() => Effect.succeedNone),
    optional,
  ),
  steps: PositiveInt.pipe(optional),
  disabled: Schema.Boolean.pipe(optional),
  permissions: Permission.Ruleset.pipe(optional),
  sandbox: ConfigSandbox.Info.pipe(optional),
  codemode: ConfigCodeMode.Info.pipe(optional).annotate({
    description:
      "This agent's Code Mode settings: its `pinned` lie over the config's `codemode.pinned`, its value winning per tool",
  }),
  subagents: Subagents.pipe(optional).annotate({
    description:
      "The subagents this agent's chat may have: how many levels below it (`depth`), how many working at once, in all (`max`) and per agent (`roles`), whether it judges their review rounds (`judges`), and whether it is a lead (`leads`)",
  }),
}) {}
