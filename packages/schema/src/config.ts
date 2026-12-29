export * as Config from "./config.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { Permission } from "./permission.js"
import { AbsolutePath, optional } from "./schema.js"
import { ConfigAgent } from "./config/agent.js"
import { ConfigMedia } from "./config/media.js"
import { ConfigCompaction } from "./config/compaction.js"
import { ConfigDatabase } from "./config/database.js"
import { ConfigCodeMode } from "./config/codemode.js"
import { ConfigCommand } from "./config/command.js"
import { ConfigExperimental } from "./config/experimental.js"
import { ConfigFormatter } from "./config/formatter.js"
import { ConfigIdentity } from "./config/identity.js"
import { ConfigLSP } from "./config/lsp.js"
import { ConfigMachines } from "./config/machines.js"
import { ConfigMCP } from "./config/mcp.js"
import { ConfigMemory } from "./config/memory.js"
import { ConfigModel } from "./config/model.js"
import { ConfigPlugin } from "./config/plugin.js"
import { ConfigPolicy } from "./config/policy.js"
import { ConfigPush } from "./config/push.js"
import { ConfigProvider } from "./config/provider.js"
import { ConfigQuestion } from "./config/question.js"
import { ConfigRunningWork } from "./config/running-work.js"
import { ConfigReference } from "./config/reference.js"
import { ConfigSandbox } from "./config/sandbox.js"
import { ConfigWebSearch } from "./config/websearch.js"
import { ConfigToolOutput } from "./config/tool-output.js"
import { ConfigWatcher } from "./config/watcher.js"
import { ConfigWarming } from "./config/warming.js"
import { ConfigAdmission } from "./config/admission.js"
import { ConfigCommandLimits } from "./config/command-limits.js"
import { ConfigWorktree } from "./config/worktree.js"

export class Info extends Schema.Class<Info>("Config.Info")({
  $schema: optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.String.pipe(optional).annotate({
    description: "Default shell to use for terminal and shell tool execution",
  }),
  model: ConfigModel.Selection.pipe(optional).annotate({
    description: "Default model to use when no session or agent model is selected",
  }),
  default_agent: Schema.String.pipe(optional).annotate({
    description: "Default primary agent to use when no session agent is selected",
  }),
  update: Schema.Literals(["disable", "notify", "auto"]).pipe(optional).annotate({
    description: "Disable updates, notify when one is available, or install updates automatically",
  }),
  share: Schema.Literals(["manual", "auto", "disabled"]).pipe(optional).annotate({
    description: "Control whether sessions may be shared manually, automatically, or not at all",
  }),
  enterprise: Schema.Struct({
    url: Schema.String.pipe(optional),
  })
    .pipe(optional)
    .annotate({
      description: "Enterprise sharing service configuration",
    }),
  username: Schema.String.pipe(optional).annotate({
    description: "Username displayed in conversations and used for telemetry identity",
  }),
  timezone: Schema.String.pipe(optional).annotate({
    description: "IANA time zone for schedules, e.g. America/Los_Angeles. Defaults to the server's local zone",
  }),
  automations: Schema.Boolean.pipe(optional).annotate({
    description:
      "Run prompts, shell commands or Code Mode actions on a timer, on a cron schedule, or on push events from connected MCP servers. Defaults to true; set false to disable.",
  }),
  machines: ConfigMachines.Info.pipe(optional).annotate({
    description: "What a chat in a folder on a machine may reach of the computer openforge runs on",
  }),
  permissions: Permission.Ruleset.pipe(optional).annotate({
    description: "Ordered tool permission rules applied to agent tool use",
  }),
  sandbox: ConfigSandbox.Info.pipe(optional).annotate({
    description: "Sandbox for shell commands: where they may write and read, and whether they may use the network",
  }),
  policies: ConfigPolicy.Info.pipe(Schema.Array, optional).annotate({
    description: "Ordered policies controlling access to providers, tools, and integrations",
  }),
  agents: Schema.Record(Schema.String, ConfigAgent.Info).pipe(optional).annotate({
    description: "Named built-in agent overrides and custom agent definitions",
  }),
  snapshots: Schema.Boolean.pipe(optional).annotate({
    description: "Enable snapshots used for undo and revert behavior",
  }),
  watcher: ConfigWatcher.Info.pipe(optional).annotate({
    description: "Filesystem watcher configuration",
  }),
  formatter: ConfigFormatter.Info.pipe(optional).annotate({
    description: "Enable built-in formatters or configure formatter overrides",
  }),
  lsp: ConfigLSP.Info.pipe(optional).annotate({
    description: "Enable built-in language servers or configure server overrides",
  }),
  media: ConfigMedia.Info.pipe(optional).annotate({
    description: "Media processing configuration",
  }),
  tool_output: ConfigToolOutput.Info.pipe(optional).annotate({
    description: "Tool output truncation thresholds",
  }),
  codemode: ConfigCodeMode.Info.pipe(optional).annotate({
    description: "Code Mode (the `execute` tool) configuration",
  }),
  mcp: ConfigMCP.Info.pipe(optional).annotate({
    description: "MCP server configuration",
  }),
  memory: ConfigMemory.Info.pipe(optional).annotate({
    description: "The shared memory CLIProxyPacer keeps for agents and people",
  }),
  push: ConfigPush.Info.pipe(optional).annotate({
    description: "Push notifications to phones",
  }),
  compaction: ConfigCompaction.Info.pipe(optional).annotate({
    description: "Conversation compaction behavior",
  }),
  question: ConfigQuestion.Info.pipe(optional).annotate({
    description: "How a chat's question holds the chat while it waits for the person's answer",
  }),
  running_work: ConfigRunningWork.Info.pipe(optional).annotate({
    description:
      "The list of background work still running that a subagent's report to its parent ends with. Read from global config only; a change holds from the next report on",
  }),
  database: ConfigDatabase.Info.pipe(optional).annotate({
    description: "How the service works on its database. Read from global config only; a change is in force at once",
  }),
  skills: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Additional paths or URLs to discover skills from",
  }),
  commands: Schema.Record(Schema.String, ConfigCommand.Info).pipe(optional).annotate({
    description: "Named slash command definitions",
  }),
  instructions: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Additional paths or URLs supplying ambient instructions",
  }),
  references: ConfigReference.Info.pipe(optional).annotate({
    description: "Named local directories or Git repositories available as external context",
  }),
  websearch: ConfigWebSearch.Selection.pipe(optional).annotate({
    description: "Web search provider selection",
  }),
  plugins: ConfigPlugin.Plugins.pipe(optional).annotate({
    description: "Ordered plugin enablement directives and external package declarations",
  }),
  worktree: ConfigWorktree.Info.pipe(optional).annotate({
    description: "Directory defaults for local worktree creation",
  }),
  warming: ConfigWarming.Warming.pipe(optional).annotate({
    description: "Keep recently active sessions warm with transient model requests (default: false)",
  }),
  admission: ConfigAdmission.Info.pipe(optional).annotate({
    description:
      "An admission service asked before each shell command of an agent starts, which answers start, wait or refused. Without it, or when it doesn't answer, commands start at once.",
  }),
  command_limits: ConfigCommandLimits.Info.pipe(optional).annotate({
    description:
      "What the shell commands of agents, and everything those start, may take of this computer, so that openforge and other programs keep room beside them (default: no limits). Commands on other machines have none.",
  }),
  command_path: Schema.String.pipe(Schema.Array, optional).annotate({
    description:
      "Folders of the project, relative to the folder this config is for, that come first on the PATH of the shell commands its agents run. A worktree of the project uses its own copy. Your own terminals and ! commands don't get them.",
  }),
  freeze_prompt: Schema.Boolean.pipe(optional).annotate({
    description:
      "Keep a session's system prompt and tool definitions unchanged until it is compacted; on a model that doesn't tie its reasoning to them, until its cache goes cold (default: true). For sessions on CLIProxyPacer, its own setting decides.",
  }),
  providers: Schema.Record(Schema.String, ConfigProvider.Info).pipe(optional),
  identities: Schema.Record(Schema.String, ConfigIdentity.Info).pipe(optional).annotate({
    description:
      "Named ways to get a token from a company identity provider, which providers and remote MCP servers name in `identity`.",
  }),
  experimental: ConfigExperimental.Info.pipe(optional),
}) {}

const AgentPatch = Schema.Struct({
  model: Schema.NullOr(ConfigModel.Short).pipe(optional),
})

export const Patch = Schema.Struct({
  shell: Schema.NullOr(Schema.String).pipe(optional),
  /** openforge: `media.image.optimize`, Settings › Session › "Optimize images". */
  media: Schema.Struct({ image: Schema.Struct({ optimize: Schema.Boolean }) }).pipe(optional),
  /** openforge: `database.own_thread`, Settings › Service › "Database on its own thread". */
  database: Schema.Struct({ own_thread: Schema.Boolean }).pipe(optional),
  agents: Schema.Record(Schema.NonEmptyString, AgentPatch).pipe(optional),
  experimental: Schema.Struct({
    mcp_apps: Schema.NullOr(Schema.Boolean).pipe(optional),
  }).pipe(optional),
}).annotate({ identifier: "Config.Patch" })
export interface Patch extends Schema.Schema.Type<typeof Patch> {}

export class Document extends Schema.Class<Document>("Config.Document")({
  type: Schema.Literal("document"),
  path: AbsolutePath.pipe(optional),
  info: Info,
}) {}

export class Directory extends Schema.Class<Directory>("Config.Directory")({
  type: Schema.Literal("directory"),
  path: AbsolutePath,
}) {}

export const Entry = Schema.Union([Document, Directory]).annotate({
  identifier: "Config.Entry",
})
export type Entry = typeof Entry.Type

const Updated = ephemeral({
  type: "config.updated",
  schema: {},
})

export const Event = { Updated, Definitions: inventory(Updated) }
