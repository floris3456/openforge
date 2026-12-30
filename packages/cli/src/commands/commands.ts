import { Argument, Flag, GlobalFlag } from "effect/cli"
import { Schema } from "effect"
import { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { CliFlag } from "../framework/flag"
import { Spec } from "../framework/spec"
import { SessionIDFlag } from "./session-id"
import { inferServerURL, parseServerURL } from "../services/service-urls"

export const PrintLogs = GlobalFlag.Setting("print-logs")({
  flag: Flag.Boolean("print-logs").pipe(
    Flag.withDescription("Print logs to stderr (server logs require --standalone)"),
    Flag.withDefault(false),
  ),
})

export const Standalone = GlobalFlag.Setting("standalone")({
  flag: Flag.Boolean("standalone").pipe(
    Flag.withDescription("Run with a private server instead of the background service"),
    Flag.withDefault(false),
  ),
})

export const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withDescription("Connect to a server URL instead of the background service"),
    Flag.mapTryCatch(inferServerURL, () => "Expected an http(s) server URL or a host such as example.com"),
    Flag.optional,
  ),
})

const ServerFlags = [Standalone, Server] as const

declare const OPENCODE_CLI_NAME: string | undefined

const ServerParams = {
  standalone: Standalone.flag,
  server: Server.flag,
}

const serverURLFlag = (description: string) =>
  Flag.String("url").pipe(
    Flag.withDescription(description),
    Flag.mapTryCatch(
      parseServerURL,
      () => "Expected an HTTP(S) server URL without credentials, query parameters, or a fragment",
    ),
    Flag.optional,
  )

const PermissionParams = {
  auto: Flag.Boolean("auto").pipe(
    Flag.withDescription("Auto-approve permissions that are not explicitly denied"),
    Flag.withDefault(false),
  ),
  yolo: Flag.Boolean("yolo").pipe(Flag.withDefault(false), Flag.withHidden),
  dangerouslySkipPermissions: Flag.Boolean("dangerously-skip-permissions").pipe(
    Flag.withDefault(false),
    Flag.withHidden,
  ),
}

// openforge: `openforge cpp` (workspace spec cpp-inspect-cli).
const CppJson = Flag.Boolean("json").pipe(
  Flag.withDescription("CLIProxyPacer's JSON answer unchanged, an error too"),
  Flag.withDefault(false),
)
const CppPage = {
  cursor: Flag.String("cursor").pipe(Flag.withDescription("The cursor the page before ends with"), Flag.optional),
  json: CppJson,
}
const CppLimit = (description: string) => ({
  limit: Flag.Int("limit").pipe(Flag.withDescription(description), Flag.optional),
})
const CppProject = Argument.String("project").pipe(
  Argument.withDescription(
    "A project's name as CLIProxyPacer's Projects page shows it, its id or one of its identities",
  ),
)
// openforge: `openforge cpp rule` (workspace spec standing-rules.md, section 6).
const CppRule = Argument.String("id").pipe(Argument.withDescription("The rule's id"))
const CppRuleFields = {
  title: Flag.String("title").pipe(Flag.withDescription("The rule's name, at most 4 words")),
  for: Flag.String("for").pipe(
    Flag.withDescription('Whom it is for: every agent ("every"), or roles comma-separated ("stager,asset-modeller")'),
  ),
  note: Flag.String("note").pipe(
    Flag.withDescription("Whose word it is: a decision's id or the owner's words in quotes, else your reason"),
  ),
}
const CppRuleText = (description: string) => Argument.String("text").pipe(Argument.withDescription(description))
// openforge: `openforge cpp task` and `goal` (workspace spec cpp-inspect-cli.md, change of 2026-12-12).
const CppItem = (what: string) => Argument.String("id").pipe(Argument.withDescription(`The ${what}'s id`))
const CppTitle = (what: string) =>
  Flag.String("title").pipe(Flag.withDescription(`The ${what}'s name, at most 4 words`))
const CppDescribed = {
  description: Flag.String("description").pipe(
    Flag.withDescription("Its description, at most 2,000 characters of Markdown"),
    Flag.optional,
  ),
  descriptionFile: Flag.String("description-file").pipe(
    Flag.withDescription("A file holding its description, instead of --description"),
    Flag.optional,
  ),
}
const CppLeft = (description: string) => Flag.String("left").pipe(Flag.withDescription(description), Flag.optional)
const CppCategory = (description: string) => Flag.String("category").pipe(Flag.withDescription(description))
// openforge: `openforge cpp dataset` (workspace spec cpp-cli.md, the Jobs family).
const CppDataset = Argument.String("name").pipe(Argument.withDescription("The dataset's name, its id"))
const CppDatasetFilters = {
  part: Flag.String("part").pipe(Flag.withDescription("learn or prove"), Flag.optional),
  label: Flag.String("label").pipe(
    Flag.withDescription("Kinds of label, comma-separated: the items holding any of them"),
    Flag.optional,
  ),
  tag: Flag.String("tag").pipe(
    Flag.withDescription("Tags, comma-separated: the items holding any of them"),
    Flag.optional,
  ),
  version: Flag.Int("version").pipe(Flag.withDescription("The items up to this place only"), Flag.optional),
}
const CppItemsFile = (description: string) => Argument.String("file").pipe(Argument.withDescription(description))
const CppEditNote = Flag.String("note").pipe(
  Flag.withDescription("Why it changes, said with the change"),
  Flag.optional,
)

// openforge: `openforge cpp cloud` (workspace spec claude-cloud-sessions.md).
const CloudId = Argument.String("id").pipe(Argument.withDescription("The session's id (cse_… or session_…)"))
const CloudAccount = Flag.String("account").pipe(
  Flag.withDescription(
    "The Claude account: its id, credential ID or name as `cpp cloud accounts` shows it; a session CLIProxyPacer knows goes to its own",
  ),
  Flag.optional,
)
const CloudOn = { account: CloudAccount, json: CppJson }

// openforge: `openforge cpp admin` (workspace spec admin-switch.md).
const AdminPlace = {
  key: Flag.Int("key").pipe(
    Flag.withDescription(
      "A client key's number (CLIProxyPacer's Chats page): its settings, or with --role that role's",
    ),
    Flag.optional,
  ),
  project: Flag.String("project").pipe(
    Flag.withDescription("A project's id (cpp projects): its values for --role, or for all roles"),
    Flag.optional,
  ),
  role: Flag.String("role").pipe(Flag.withDescription("A role of the key or the project"), Flag.optional),
}

// openforge: `openforge cpp guard` (CLIProxyPacer's docs/pacer/GUARD.md).
const GuardWords = Flag.String("words").pipe(
  Flag.withDescription("The owner's own words that allow it, once the same command got its warning"),
  Flag.optional,
)

const LoginParams = {
  target: Argument.String("target").pipe(
    Argument.withDescription("Integration ID, name, or well-known provider URL"),
    Argument.optional,
  ),
  method: Flag.String("method").pipe(Flag.withDescription("Authentication method ID"), Flag.optional),
  answer: Flag.String("answer").pipe(
    Flag.withDescription("Provider form answer (key=value; repeat for multiple fields)"),
    Flag.atMost(100),
  ),
}

const Root = Spec.make(typeof OPENCODE_CLI_NAME === "string" ? OPENCODE_CLI_NAME : Product.binary, {
  description: `${Product.name} command line interface`,
  params: {
    ...ServerParams,
    ...PermissionParams,
    directory: Argument.String("directory").pipe(
      Argument.withDescription(
        `Directory to start ${Product.name} in, or a folder on a machine (machine:/path) the new chat enters from here`,
      ),
      Argument.optional,
    ),
    continue: Flag.Boolean("continue").pipe(
      Flag.withAlias("c"),
      Flag.withDescription("Continue the last session"),
      Flag.withDefault(false),
    ),
    session: Flag.String("session").pipe(
      Flag.withAlias("s"),
      Flag.withDescription("Session ID to continue, or to create if it does not exist"),
      SessionIDFlag.check,
      Flag.optional,
    ),
    prompt: Flag.String("prompt").pipe(Flag.withAlias("p"), Flag.withDescription("Prompt to use"), Flag.optional),
  },
  commands: [
    Spec.make("upgrade", {
      description: `Switch ${Product.name} to the latest release, or to a given version (kept or downloaded), while chats run`,
      aliases: ["update"],
      params: {
        target: Argument.String("target").pipe(
          Argument.withDescription("Version to switch to (with or without a leading v)"),
          Argument.optional,
        ),
        restoreDatabase: Flag.Boolean("restore-database").pipe(
          Flag.withDescription("Use the database copy made when that version was left instead of the current database"),
          Flag.withDefault(false),
        ),
        // Run by the background service's automatic update (spec auto-update).
        automatic: Flag.Boolean("automatic").pipe(Flag.withDefault(false), Flag.withHidden),
      },
    }),
    Spec.make("release", {
      description: `Manage the ${Product.name} releases kept on this machine`,
      commands: [
        Spec.make("list", {
          description: "List them, with the database copy made when each was last left",
        }),
        Spec.make("keep", {
          description: "Keep a release and its database copy, however many newer ones are installed",
          params: {
            version: Argument.String("version").pipe(Argument.withDescription("Installed version")),
          },
        }),
        Spec.make("unkeep", {
          description: "Let a release go again once enough newer ones are installed",
          params: {
            version: Argument.String("version").pipe(Argument.withDescription("Installed version")),
          },
        }),
      ],
    }),
    Spec.make("uninstall", {
      description: `Uninstall ${Product.name}, keeping session data, configuration, and state`,
      params: {
        dryRun: Flag.Boolean("dry-run").pipe(
          Flag.withDescription("Show what would be removed without removing"),
          Flag.withDefault(false),
        ),
        force: Flag.Boolean("force").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("Skip confirmation prompts"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("acp", {
      description: "Start an Agent Client Protocol server",
      params: {
        login: Flag.Boolean("login").pipe(
          Flag.withDescription("Run auth login instead of starting the server"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("api", {
      description: "Make a request to the running server",
      globalFlags: ServerFlags,
      params: {
        request: Argument.String("operation | method path").pipe(
          Argument.withDescription("OpenAPI operation ID, or an HTTP method followed by a path"),
          Argument.variadic({ min: 1, max: 2 }),
        ),
        data: Flag.String("data").pipe(Flag.withAlias("d"), Flag.withDescription("Request body"), Flag.optional),
        header: Flag.String("header").pipe(
          Flag.withAlias("H"),
          Flag.withDescription("Request header in name:value form"),
          Flag.atMost(100),
        ),
        param: Flag.KeyValuePair("param").pipe(Flag.withDescription("OpenAPI path or query parameter"), Flag.optional),
      },
    }),
    Spec.make("debug", {
      description: "Debugging and troubleshooting tools",
      commands: [
        Spec.make("agents", { description: "List all agents", globalFlags: ServerFlags }),
        Spec.make("config", { description: "List configuration sources", globalFlags: ServerFlags }),
        Spec.make("heap-dump", {
          description: "Write a heap snapshot of the running server and print its path",
          globalFlags: [Server],
          params: {
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory to write the snapshot into instead of the server's log directory"),
              Flag.optional,
            ),
          },
        }),
        Spec.make("paths", {
          description: "Show global paths (data, config, cache, state)",
          params: {
            name: Argument.Literals("name", [
              "db",
              "home",
              "data",
              "config",
              "cache",
              "state",
              "tmp",
              "bin",
              "log",
              "repos",
            ]).pipe(
              Argument.withDescription(
                "Print only one path: db, home, data, config, cache, state, tmp, bin, log, repos",
              ),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("auth", {
      description: "manage integrations and credentials",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "list integrations and credentials",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("login", {
          description: "connect an integration",
          params: LoginParams,
        }),
        Spec.make("logout", {
          description: "log out of a saved account",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("export", {
          description: "print stored credentials, including secrets, as JSON",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name (exports every integration when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("import", {
          description: "import credentials exported by auth export",
          params: {
            file: Argument.String("file").pipe(
              Argument.withDescription("JSON file to import (reads stdin when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("switch", {
          description: "switch the active account for an integration",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("login", {
      description: "Connect an integration (alias for auth login)",
      hidden: true,
      globalFlags: ServerFlags,
      params: LoginParams,
    }),
    Spec.make("mcp", {
      description: "Manage MCP (Model Context Protocol) servers",
      commands: [
        Spec.make("list", {
          description: "List configured MCP servers and their status",
          globalFlags: ServerFlags,
        }),
        Spec.make("add", {
          description: "Add an MCP server to your configuration",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")),
            command: Argument.String("command").pipe(
              Argument.withDescription("Command and arguments for a local server, passed after --"),
              Argument.variadic({ min: 0 }),
            ),
            url: Flag.String("url").pipe(Flag.withDescription("URL for a remote MCP server"), Flag.optional),
            header: Flag.KeyValuePair("header").pipe(
              Flag.withDescription("HTTP header for a remote server, as name=value"),
              Flag.optional,
            ),
            env: Flag.KeyValuePair("env").pipe(
              Flag.withDescription("Environment variable for a local server, as name=value"),
              Flag.optional,
            ),
            global: Flag.Boolean("global").pipe(
              Flag.withDescription("Write to the global config instead of the project config"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("auth", {
          description: "Authenticate with an OAuth-capable remote MCP server",
          globalFlags: ServerFlags,
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server"), Argument.optional),
          },
        }),
        Spec.make("logout", {
          description: "Remove stored OAuth credentials for an MCP server",
          globalFlags: ServerFlags,
          params: { name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")) },
        }),
      ],
    }),
    Spec.make("plugin", {
      description: "Manage plugins",
      commands: [
        Spec.make("list", {
          description: "List plugins",
          globalFlags: ServerFlags,
          params: {
            builtin: Flag.Boolean("builtin").pipe(
              Flag.withDescription("Include built-in server plugins"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("add", {
          description: "Install a plugin and add it to the global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("npm registry or Git package specifier")),
          },
        }),
        Spec.make("check", {
          description: "Check package plugins for updates",
          globalFlags: ServerFlags,
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("update", {
          description: "Update package plugins",
          globalFlags: ServerFlags,
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target; omit to update all outdated plugins"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("remove", {
          description: "Remove a plugin from global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("configured package specifier")),
          },
        }),
      ],
    }),
    Spec.make("models", {
      description: "List all available models",
      globalFlags: ServerFlags,
    }),
    Spec.make("stats", {
      description: "Show shareable usage statistics",
      globalFlags: ServerFlags,
      params: {
        days: Flag.Int("days").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          Flag.withDescription("Show the last N days; 0 means today"),
          Flag.optional,
        ),
        year: Flag.Int("year").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1970, maximum: 9_999 }))),
          Flag.withDescription("Show a calendar year"),
          Flag.optional,
        ),
        all: Flag.Boolean("all").pipe(Flag.withDescription("Show lifetime statistics"), Flag.withDefault(false)),
        project: Flag.String("project").pipe(
          Flag.withDescription('Filter by project ID, or use "." for the current project'),
          Flag.optional,
        ),
        models: Flag.Boolean("models").pipe(Flag.withDescription("Show model usage"), Flag.withDefault(false)),
        tools: Flag.Boolean("tools").pipe(Flag.withDescription("Show tool reliability"), Flag.withDefault(false)),
        cost: Flag.Boolean("cost").pipe(Flag.withDescription("Show cost and token details"), Flag.withDefault(false)),
        full: Flag.Boolean("full").pipe(Flag.withDescription("Show every detailed section"), Flag.withDefault(false)),
        limit: Flag.Int("limit").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
          Flag.withDescription("Number of rows in detailed sections"),
          Flag.withDefault(5),
        ),
        json: Flag.Boolean("json").pipe(Flag.withDescription("Output statistics as JSON"), Flag.withDefault(false)),
      },
    }),
    Spec.make("mini", {
      description: "Start the minimal interactive interface",
      globalFlags: ServerFlags,
      params: {
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          SessionIDFlag.check,
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session when continuing"),
          Flag.withDefault(false),
        ),
        replay: Flag.Boolean("replay").pipe(
          Flag.withDescription("Restore session history on resume and resize (disable with --no-replay)"),
          Flag.optional,
        ),
        replayLimit: Flag.Int("replay-limit").pipe(
          Flag.withDescription("Limit replay to the newest N messages (default: 200)"),
          Flag.optional,
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        prompt: Flag.String("prompt").pipe(Flag.withAlias("p"), Flag.withDescription("Prompt to use"), Flag.optional),
        demo: Flag.Boolean("demo").pipe(Flag.withDefault(false), Flag.withHidden),
      },
    }),
    Spec.make("run", {
      description: `Run ${Product.name} with a message`,
      globalFlags: ServerFlags,
      params: {
        message: Argument.String("message").pipe(
          Argument.withDescription("Message to send"),
          Argument.variadic({ min: 0 }),
        ),
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          SessionIDFlag.check,
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session before continuing"),
          Flag.withDefault(false),
        ),
        worktree: CliFlag.optionalValue("worktree", "name").pipe(
          Flag.withAlias("w"),
          Flag.withDescription("Start a new session in a new git worktree, optionally with this name"),
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model#variant"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        format: Flag.Literals("format", ["default", "json"]).pipe(
          Flag.withDescription("Output format"),
          Flag.withDefault("default"),
        ),
        file: Flag.String("file").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("File to attach to the message"),
          Flag.atMost(100),
        ),
        title: Flag.String("title").pipe(Flag.withDescription("Session title"), Flag.optional),
        archived: Flag.Boolean("archived").pipe(
          Flag.withDescription(
            "Create the session archived so it stays out of session lists (useful for scripted or CI runs)",
          ),
          Flag.withDefault(false),
        ),
        thinking: Flag.Boolean("thinking").pipe(Flag.withDescription("Show thinking blocks"), Flag.withDefault(false)),
        ...PermissionParams,
      },
    }),
    Spec.make("session", {
      description: "Manage sessions",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "List top-level sessions in the current project, newest first",
          params: {
            maxCount: Flag.Int("max-count").pipe(
              Flag.withAlias("n"),
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Limit to N most recent sessions (default: 100)"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("delete", {
          description: "Delete a session and its child sessions",
          params: {
            sessionID: Argument.String("sessionID").pipe(Argument.withDescription("Session ID to delete")),
          },
        }),
        Spec.make("export", {
          description: "Export session data as JSON",
          params: {
            session: Argument.String("session").pipe(
              Argument.withDescription("Session ID to export"),
              Argument.optional,
            ),
            sanitize: Flag.Boolean("sanitize").pipe(
              Flag.withDescription("Redact sensitive transcript and file data"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("move", {
          description:
            "Move a session to another openforge service: export it, import it there, and once that service holds it archive it here with where it went (flag session_move)",
          params: {
            sessionID: Argument.String("sessionID").pipe(Argument.withDescription("Session ID to move")),
            to: Flag.String("to").pipe(
              Flag.withDescription(
                "URL of the service to move it to; its password from OPENFORGE_TARGET_PASSWORD, else OPENCODE_PASSWORD",
              ),
            ),
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory on that service for the session (default: its own directory)"),
              Flag.optional,
            ),
          },
        }),
        Spec.make("import", {
          description: "Import session data from a JSON file or URL",
          params: {
            file: Argument.String("file").pipe(Argument.withDescription("JSON file or URL to import")),
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory in which to import the session"),
              Flag.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("service", {
      description: "Manage the background server",
      commands: [
        Spec.make("start", { description: "Start the background server" }),
        Spec.make("restart", { description: "Restart the background server" }),
        Spec.make("status", { description: "Show background server status" }),
        Spec.make("stop", { description: "Stop the background server" }),
        Spec.make("get", {
          description: "Get service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env"), Argument.optional),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("set", {
          description: "Set service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            value: Argument.String("value").pipe(
              Argument.withDescription("Setting value or environment variable name"),
            ),
            nestedValue: Argument.String("env-value").pipe(
              Argument.withDescription("Environment variable value"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("unset", {
          description: "Unset service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("cpp", {
      description:
        "Read other projects' tasks, reviews and memory on CLIProxyPacer, and post standing rules, tasks and goals into them, as far as the owner lets the project it runs in (its settings on CLIProxyPacer's Projects page), or outside any project this install's key; and hand a program's finished items in for review in its own project",
      commands: [
        Spec.make("projects", {
          description:
            "The projects it may read from here: name, id, open tasks, live entries, recalls in 30 days, last used",
          globalFlags: ServerFlags,
          params: {
            all: Flag.Boolean("all").pipe(
              Flag.withDescription("Add the projects that allow the key with their memory off"),
              Flag.withDefault(false),
            ),
            ...CppPage,
          },
        }),
        Spec.make("tasks", {
          description:
            "A project's top-level tasks newest first, with their open subtasks, as the task tool lists them",
          globalFlags: ServerFlags,
          params: {
            project: CppProject,
            state: Flag.String("state").pipe(
              Flag.withDescription("A task state, work (the default: todo, active, blocked), reviewed or all"),
              Flag.optional,
            ),
            query: Flag.String("query").pipe(Flag.withDescription("1 to 10 words the tasks hold"), Flag.optional),
            ...CppLimit("1 to 50 a page, 50 when omitted"),
            ...CppPage,
          },
        }),
        Spec.make("goals", {
          description: "A project's goals with their counts",
          globalFlags: ServerFlags,
          params: {
            project: CppProject,
            all: Flag.Boolean("all").pipe(Flag.withDescription("Add the dropped goals"), Flag.withDefault(false)),
            json: CppJson,
          },
        }),
        Spec.make("read", {
          description:
            "Tasks, steps, goals or entries of any project by id: a task with its subtasks, changes, last decided review round and entries",
          globalFlags: ServerFlags,
          params: {
            ids: Argument.String("id").pipe(
              Argument.withDescription("1 to 20 ids"),
              Argument.variadic({ min: 1, max: 20 }),
            ),
            json: CppJson,
          },
        }),
        Spec.make("review", {
          description:
            "Every review round of a task, oldest first: each item with its answer and every note (pictures and texts by name)",
          globalFlags: ServerFlags,
          params: { task: Argument.String("task").pipe(Argument.withDescription("A task's id")), json: CppJson },
        }),
        Spec.make("recall", {
          description: "A project's entries best first, as recall finds them",
          globalFlags: ServerFlags,
          params: {
            project: CppProject,
            query: Argument.String("query").pipe(
              Argument.withDescription("What to look for"),
              Argument.variadic({ min: 1 }),
            ),
            scope: Flag.String("scope").pipe(
              Flag.withDescription("all (the default), global, role:<role> or task:<id> (its subtasks' too)"),
              Flag.optional,
            ),
            kind: Flag.String("kind").pipe(
              Flag.withDescription("words, unverified, verified or decision; repeatable"),
              Flag.atMost(4),
            ),
            ...CppLimit("1 to 20 a page, 5 when omitted"),
            ...CppPage,
          },
        }),
        Spec.make("entries", {
          description: "A project's entries newest first",
          globalFlags: ServerFlags,
          params: {
            project: CppProject,
            role: Flag.String("role").pipe(Flag.withDescription("Only this role's entries"), Flag.optional),
            task: Flag.String("task").pipe(Flag.withDescription("Only this task's entries"), Flag.optional),
            kind: Flag.String("kind").pipe(
              Flag.withDescription("words, unverified, verified or decision"),
              Flag.optional,
            ),
            state: Flag.String("state").pipe(
              Flag.withDescription("live (the default), replaced, deleted or all"),
              Flag.optional,
            ),
            ...CppLimit("1 to 100 a page, 20 when omitted"),
            ...CppPage,
          },
        }),
        Spec.make("verdicts", {
          description:
            "A project's verdict ledger, its keyed review items by subject: counts by state first, a line a subject with --list",
          globalFlags: ServerFlags,
          params: {
            project: CppProject,
            goal: Flag.String("goal").pipe(Flag.withDescription("Only this goal's tasks and steps"), Flag.optional),
            key: Flag.String("key").pipe(Flag.withDescription("A key prefix"), Flag.optional),
            tags: Flag.String("tags").pipe(
              Flag.withDescription("Subjects with all these tags, comma-separated, or none for those without"),
              Flag.optional,
            ),
            state: Flag.String("state").pipe(
              Flag.withDescription("passed, denied, dismissed, review or open"),
              Flag.optional,
            ),
            since: Flag.String("since").pipe(Flag.withDescription("From this UTC day on, YYYY-MM-DD"), Flag.optional),
            until: Flag.String("until").pipe(Flag.withDescription("Before this UTC day, YYYY-MM-DD"), Flag.optional),
            list: Flag.Boolean("list").pipe(
              Flag.withDescription("A line a subject, at most 50 (with --json, every subject)"),
              Flag.withDefault(false),
            ),
            json: CppJson,
          },
        }),
        Spec.make("feed", {
          description:
            "A project's verdict feed: its events oldest first, a JSON line each, then the feed's head and the next page",
          globalFlags: ServerFlags,
          params: {
            project: CppProject,
            since: Flag.Int("since").pipe(
              Flag.withDescription("Only the events after this id, 0 when omitted"),
              Flag.optional,
            ),
            ...CppLimit("1 to 10,000 a page, 1,000 when omitted"),
            json: Flag.Boolean("json").pipe(
              Flag.withDescription("The lines alone, as they came: a page shorter than --limit is the last"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("rule", {
          description:
            "A project's standing rules: list them, or post one into it, edit or end one this project posted, from a project, or outside any project a key, the owner lets post into other projects",
          commands: [
            Spec.make("list", {
              description: "A project's rules in force: id, name, whom it is for, author, since, until and text",
              globalFlags: ServerFlags,
              params: {
                project: CppProject,
                all: Flag.Boolean("all").pipe(
                  Flag.withDescription("Add the ended and dropped rules"),
                  Flag.withDefault(false),
                ),
                json: CppJson,
              },
            }),
            Spec.make("add", {
              description:
                "Post a rule into a project: every new chat in its scope starts with it, and the chats running hear it once",
              globalFlags: ServerFlags,
              params: {
                project: CppProject,
                text: CppRuleText(
                  'The rule, at most 500 characters of Markdown; an "Until …" line ends it by hand, or at the time it names',
                ),
                title: CppRuleFields.title,
                for: CppRuleFields.for,
                note: CppRuleFields.note.pipe(Flag.optional),
                json: CppJson,
              },
            }),
            Spec.make("edit", {
              description: "Change a rule this project posted: what is given replaces the rule's",
              globalFlags: ServerFlags,
              params: {
                project: CppProject,
                id: CppRule,
                text: CppRuleText("The rule's new text").pipe(Argument.optional),
                title: CppRuleFields.title.pipe(Flag.optional),
                for: CppRuleFields.for.pipe(Flag.optional),
                note: CppRuleFields.note.pipe(Flag.optional),
                json: CppJson,
              },
            }),
            Spec.make("end", {
              description: "End a rule this project posted: the chats in its scope hear it ended",
              globalFlags: ServerFlags,
              params: {
                project: CppProject,
                id: CppRule,
                note: Flag.String("note").pipe(Flag.withDescription("Why it ends: whose word, or what changed")),
                json: CppJson,
              },
            }),
          ],
        }),
        Spec.make("task", {
          description:
            "File a task into a project, or edit, note on or drop one this project filed, from a project, or outside any project a key, the owner lets post into other projects; the project's own agents take and finish it",
          commands: [
            Spec.make("add", {
              description:
                "File a task, with its steps in order: to do, taken by nobody, as found work; an open task of the same title is named instead",
              globalFlags: ServerFlags,
              params: {
                project: CppProject,
                title: CppTitle("task"),
                ...CppDescribed,
                goal: Flag.String("goal").pipe(
                  Flag.withDescription("The goal's id it belongs to; it takes that goal's category"),
                  Flag.optional,
                ),
                category: CppCategory("A category of the project, at most 3 words").pipe(Flag.optional),
                after: Flag.String("after").pipe(
                  Flag.withDescription("The ids of the tasks it waits for, comma-separated"),
                  Flag.optional,
                ),
                step: Flag.String("step").pipe(
                  Flag.withDescription(
                    'A step, in order: "Title: description", the title at most 4 words; repeatable, at most 20',
                  ),
                  Flag.atMost(20),
                ),
                json: CppJson,
              },
            }),
            Spec.make("edit", {
              description: "Change a task or step this project filed: what is given replaces its, the rest stays",
              globalFlags: ServerFlags,
              params: {
                id: CppItem("task or step"),
                title: CppTitle("task").pipe(Flag.optional),
                ...CppDescribed,
                goal: Flag.String("goal").pipe(
                  Flag.withDescription("A goal's id, or none to take it out of its goal"),
                  Flag.optional,
                ),
                category: CppCategory("A category of the project, or none to clear it").pipe(Flag.optional),
                after: Flag.String("after").pipe(
                  Flag.withDescription("The ids of the tasks it waits for, comma-separated, or none to clear them"),
                  Flag.optional,
                ),
                note: CppEditNote,
                json: CppJson,
              },
            }),
            Spec.make("note", {
              description:
                "A note on any task or step of a project it may post into, as the task tool's: its worker hears it",
              globalFlags: ServerFlags,
              params: {
                id: CppItem("task or step"),
                text: Argument.String("text").pipe(Argument.withDescription("The note, Markdown")),
                json: CppJson,
              },
            }),
            Spec.make("drop", {
              description: "Drop a task or step this project filed that nobody works on yet, with its open steps",
              globalFlags: ServerFlags,
              params: {
                id: CppItem("task or step"),
                reason: Argument.String("reason").pipe(Argument.withDescription("Why it is dropped")),
                json: CppJson,
              },
            }),
          ],
        }),
        Spec.make("hand-in", {
          description:
            "For a program: hand finished pictures, videos, sound files and texts in for review on a step of the project it runs in, as their maker's own hand-in, whom a deny goes back to. Always prints one line of JSON. Exits 0 when they are in or were there already, 1 when refused, 2 for a wrong command line, 3 when there was no answer: send the same call again, nothing goes in twice",
          globalFlags: ServerFlags,
          params: {
            id: CppItem("task or step"),
            program: Flag.String("program").pipe(
              Flag.withDescription("The program's name, shown as whose hand it was"),
            ),
            maker: Flag.String("maker").pipe(
              Flag.withDescription(
                "The chat that made them (ses_…), whom a deny goes to; without it, the chat that worked on the step last",
              ),
              Flag.optional,
            ),
            picture: Flag.String("picture").pipe(Flag.withDescription("A finished picture's, video's or sound's file"), Flag.optional),
            compare: Flag.String("compare").pipe(
              Flag.withDescription("What it is compared with: a picture's, video's, sound's or text's file (.md, .txt)"),
              Flag.optional,
            ),
            text: Flag.String("text").pipe(
              Flag.withDescription("A finished text's file (.md, .txt), instead of --picture"),
              Flag.optional,
            ),
            toJudge: Flag.String("to-judge").pipe(
              Flag.withDescription(
                "What to judge of it: the word everything, or exactly which part, in plain words; a pass counts for that alone",
              ),
              Flag.optional,
            ),
            comment: Flag.String("comment").pipe(
              Flag.withDescription("What it shows, in plain words"),
              Flag.optional,
            ),
            compareComment: Flag.String("compare-comment").pipe(
              Flag.withDescription("What in the comparison it is checked against"),
              Flag.optional,
            ),
            key: Flag.String("key").pipe(
              Flag.withDescription("What it shows, the same in every round and task"),
              Flag.optional,
            ),
            tag: Flag.String("tag").pipe(Flag.withDescription("A tag beside its key; repeatable"), Flag.atLeast(0)),
            items: Flag.String("items").pipe(
              Flag.withDescription(
                "Several at once, instead of --picture or --text: a JSON file (or - for stdin) with the task tool's list of items, their files named from the folder the command runs in",
              ),
              Flag.optional,
            ),
          },
        }),
        Spec.make("goal", {
          description:
            "Make a goal in a project, or edit one this project made, from a project, or outside any project a key, the owner lets post into other projects",
          commands: [
            Spec.make("add", {
              description:
                "Make a goal, as a lead makes one: its description quotes what the owner asked for, and --left says how far it is",
              globalFlags: ServerFlags,
              params: {
                project: CppProject,
                title: CppTitle("goal"),
                category: CppCategory("A category of the project, at most 3 words"),
                left: CppLeft('What is left of it, as "117" or "117 of 3985"; a new goal needs it'),
                ...CppDescribed,
                json: CppJson,
              },
            }),
            Spec.make("edit", {
              description: "Change a goal this project made: what is given replaces its, the rest stays",
              globalFlags: ServerFlags,
              params: {
                id: CppItem("goal"),
                title: CppTitle("goal").pipe(Flag.optional),
                left: CppLeft('What is left of it now, as "117" or "117 of 3985"'),
                ...CppDescribed,
                category: CppCategory("A category of the project, at most 3 words").pipe(Flag.optional),
                note: CppEditNote,
                json: CppJson,
              },
            }),
          ],
        }),
        Spec.make("admin", {
          description:
            "The admin switch: whether this chat holds it, and, holding it, a change of the owner's settings with its reason, logged for him with Undo. Only he turns it on, in CLIProxyPacer's settings",
          commands: [
            Spec.make("show", {
              description:
                "Whether this chat holds admin and until when, what it may change and what stays the owner's, and the changes this key's chats made as admin",
              globalFlags: ServerFlags,
              params: { json: CppJson },
            }),
            Spec.make("set", {
              description:
                'Set an owner-only setting as admin: the server\'s, or with --key or --project a key\'s or a project\'s (for --role); the value as JSON (true, 5, "1h", ["a"]) or plain text, null to clear it',
              globalFlags: ServerFlags,
              params: {
                name: Argument.String("name").pipe(
                  Argument.withDescription("The setting's name, as access.add_to_jobs"),
                ),
                value: Argument.String("value").pipe(Argument.withDescription("Its new value, or null")),
                why: Flag.String("why").pipe(
                  Flag.withDescription("Why, in a line: logged with the change and shown to the owner"),
                ),
                ...AdminPlace,
                json: CppJson,
              },
            }),
          ],
        }),
        Spec.make("guard", {
          description:
            "What costs the owner money or uses a key of his, for the planner of the project named for CLIProxyPacer's own jobs alone: the first call does nothing and asks whether he has explicitly allowed it, the same with --words goes through, once",
          commands: [
            Spec.make("ask", {
              description:
                "Whether something that costs money may be done, for a program that then does it: ends with 0 when allowed, 3 with the warning, 1 when refused",
              globalFlags: ServerFlags,
              params: {
                action: Argument.String("action").pipe(Argument.withDescription("Its name, as start-g4")),
                what: Flag.String("what").pipe(Flag.withDescription("What is asked, in a sentence")),
                cost: Flag.String("cost").pipe(Flag.withDescription("What it costs, in a sentence")),
                words: GuardWords,
                json: CppJson,
              },
            }),
            Spec.make("set", {
              description:
                "Change a limit on what costs money, as file_store.hold_gb: a raise needs the owner's words after the warning, lowering is done at once",
              globalFlags: ServerFlags,
              params: {
                setting: Argument.String("setting").pipe(Argument.withDescription("The limit's name")),
                value: Argument.String("value").pipe(
                  Argument.withDescription("Its new value, or null for the usual one"),
                ),
                words: GuardWords,
                json: CppJson,
              },
            }),
            Spec.make("call", {
              description:
                "Call a service with a key CLIProxyPacer holds, which adds it: the status, then the answer without the key",
              globalFlags: ServerFlags,
              params: {
                key: Argument.String("key").pipe(Argument.withDescription("The key's name, as cloudflare")),
                method: Argument.String("method").pipe(Argument.withDescription("GET, POST, PUT, PATCH or DELETE")),
                path: Argument.String("path").pipe(
                  Argument.withDescription("The path under the key's address, as /zones?per_page=5"),
                ),
                body: Flag.String("body").pipe(Flag.withDescription("What to send, as JSON"), Flag.optional),
                "secrets-to": Flag.String("secrets-to").pipe(
                  Flag.withDescription(
                    "A new file for the secrets in the answer, as a key made anew, which are shown nowhere else",
                  ),
                  Flag.optional,
                ),
                json: CppJson,
              },
            }),
            Spec.make("list", {
              description: "What the owner allowed, newest first: when, what, its cost, his words and who asked",
              globalFlags: ServerFlags,
              params: { json: CppJson },
            }),
          ],
        }),
        Spec.make("cloud", {
          description:
            "Claude Code's cloud sessions (claude.ai/code) on CLIProxyPacer's Claude accounts: start one on a repository, list, follow, message, stop and archive them, and bring one to this checkout, as far as the owner lets this install's key",
          commands: [
            Spec.make("accounts", {
              description: "The Claude accounts this key may use for cloud sessions: name, id, state, whether paused",
              globalFlags: ServerFlags,
              params: { json: CppJson },
            }),
            Spec.make("envs", {
              description: "An account's cloud environments: id, name, kind, state",
              globalFlags: ServerFlags,
              params: { ...CloudOn },
            }),
            Spec.make("list", {
              description:
                "With --account, that account's sessions; without, the sessions this key started: id, status, model, repository, title",
              globalFlags: ServerFlags,
              params: {
                ...CloudOn,
                archived: Flag.Boolean("archived").pipe(
                  Flag.withDescription("The archived sessions instead"),
                  Flag.withDefault(false),
                ),
                ...CppLimit("1 to 100, 20 when omitted"),
              },
            }),
            Spec.make("show", {
              description: "One session: status, what it does now, model, repository and branch, context tokens, spend",
              globalFlags: ServerFlags,
              params: { id: CloudId, ...CloudOn },
            }),
            Spec.make("start", {
              description:
                "Start a session on --account (or one CLIProxyPacer chooses: --account auto) with this prompt, on this folder's GitHub repository and branch unless --repo and --branch say otherwise (push first: it clones from GitHub), or on this folder's own commits with --bundle",
              globalFlags: ServerFlags,
              params: {
                prompt: Argument.String("prompt").pipe(Argument.withDescription("What it is asked first")),
                account: Flag.String("account").pipe(
                  Flag.withDescription(
                    "The Claude account: its id, credential ID or name as `cpp cloud accounts` shows it, or auto for CLIProxyPacer to choose one by the owner's rules",
                  ),
                  Flag.optional,
                ),
                json: CppJson,
                repo: Flag.String("repo").pipe(
                  Flag.withDescription("A GitHub repository, owner/name or its URL"),
                  Flag.optional,
                ),
                bundle: Flag.Boolean("bundle").pipe(
                  Flag.withDescription(
                    "Send this folder's repository as a git bundle instead (its branch, and uncommitted changes to tracked files): for one with no GitHub remote",
                  ),
                  Flag.withDefault(false),
                ),
                branch: Flag.String("branch").pipe(Flag.withDescription("The branch it starts from"), Flag.optional),
                env: Flag.String("env").pipe(
                  Flag.withDescription(
                    "The environment's id or name (cpp cloud envs); with --account auto only an account that has it is chosen; the account's default when omitted",
                  ),
                  Flag.optional,
                ),
                model: Flag.String("model").pipe(Flag.withDescription("The model it runs on"), Flag.optional),
                title: Flag.String("title").pipe(
                  Flag.withDescription("Its title; the prompt's first line when omitted"),
                  Flag.optional,
                ),
              },
            }),
            Spec.make("send", {
              description: "Queue a message into a session, without waiting for its answer",
              globalFlags: ServerFlags,
              params: {
                id: CloudId,
                text: Argument.String("text").pipe(
                  Argument.withDescription("The message; read from stdin when omitted"),
                  Argument.optional,
                ),
                ...CloudOn,
              },
            }),
            Spec.make("transcript", {
              description: "A page of a session's events, newest page first, each page oldest first",
              globalFlags: ServerFlags,
              params: { id: CloudId, ...CloudOn, ...CppLimit("1 to 1,000 a page, 100 when omitted"), ...CppPage },
            }),
            Spec.make("follow", {
              description:
                "Print a session's events as they come, from its start or after --from, until it is archived",
              globalFlags: ServerFlags,
              params: {
                id: CloudId,
                ...CloudOn,
                from: Flag.Int("from").pipe(
                  Flag.withDescription("The sequence number of the last event already seen"),
                  Flag.optional,
                ),
                untilIdle: Flag.Boolean("until-idle").pipe(
                  Flag.withDescription("Stop once its turn has ended and it is idle"),
                  Flag.withDefault(false),
                ),
              },
            }),
            Spec.make("stop", {
              description: "Stop what a session is doing now; it stays open",
              globalFlags: ServerFlags,
              params: { id: CloudId, ...CloudOn },
            }),
            Spec.make("archive", {
              description: "Archive a session: it stops and takes no more messages",
              globalFlags: ServerFlags,
              params: { id: CloudId, ...CloudOn },
            }),
            Spec.make("unarchive", {
              description: "Put an archived session back, so it takes messages again",
              globalFlags: ServerFlags,
              params: { id: CloudId, ...CloudOn },
            }),
            Spec.make("teleport", {
              description:
                "Bring a session here: in a clean checkout of its repository, fetch and check out its branch and save its events to a file",
              globalFlags: ServerFlags,
              params: { id: CloudId, ...CloudOn },
            }),
          ],
        }),
        Spec.make("dataset", {
          description:
            "CLIProxyPacer's datasets, where verdicts and results become labelled items a job learns from or is proved on: list and show them, export their items, and add or import items from a project, as a role the owner gives the job tool",
          commands: [
            Spec.make("list", {
              description: "Every dataset: name, title, type of labels, version and counts",
              globalFlags: ServerFlags,
              params: { json: CppJson },
            }),
            Spec.make("show", {
              description:
                "A dataset's items newest first, a page at a time (place, part, key, label, who labelled it), and its newest changes with who made each",
              globalFlags: ServerFlags,
              params: {
                name: CppDataset,
                ...CppDatasetFilters,
                ...CppLimit("1 to 1,000 a page, 50 when omitted"),
                ...CppPage,
              },
            }),
            Spec.make("export", {
              description:
                "Every item the filters take, oldest first, one JSON object a line, as import reads them back",
              globalFlags: ServerFlags,
              params: { name: CppDataset, ...CppDatasetFilters },
            }),
            Spec.make("add", {
              description:
                "Add one item, once by its key: of this project, labelled by you (never by the person); its label typed as the set's",
              globalFlags: ServerFlags,
              params: {
                name: CppDataset,
                file: CppItemsFile(
                  'A file holding the item as JSON ({"key", "label", "part"?, "input"?, "tags"?, …}), or - for stdin',
                ),
                json: CppJson,
              },
            }),
            Spec.make("import", {
              description:
                "Add items in one go, each key once, as JSON lines (as export gives them): what came of each, by its line",
              globalFlags: ServerFlags,
              params: {
                name: CppDataset,
                file: CppItemsFile("A file of JSON lines, one item a line, or - for stdin"),
                json: CppJson,
              },
            }),
          ],
        }),
      ],
    }),
    Spec.make("notify", {
      description: `Play the notification sounds of ${Product.name}'s chats on this machine, also from another machine over ssh`,
      params: {
        target: Argument.String("ssh-target").pipe(
          Argument.withDescription(
            "The machine the service runs on, as ssh takes it (user@host or a Host from ~/.ssh/config); without it, the service on this machine",
          ),
          Argument.optional,
        ),
        via: Flag.String("via").pipe(
          Flag.withDescription(
            `Reach the other machine with this command instead of ssh: it runs its arguments there, as "docker exec -i <container>" does`,
          ),
          Flag.optional,
        ),
        desktop: Flag.Boolean("desktop").pipe(
          Flag.withDescription(
            "Also show each notification on this desktop (notify-send on Linux, osascript on macOS)",
          ),
          Flag.withDefault(false),
        ),
        clipboard: Flag.Boolean("clipboard").pipe(
          Flag.withDescription(
            "With --install: also enable experimental.clipboard-elsewhere in this computer's cli.json so the helper reads its clipboard for pastes",
          ),
          Flag.withDefault(false),
        ),
        noClipboard: Flag.Boolean("no-clipboard").pipe(
          Flag.withDescription(
            "Never read this computer's clipboard; without it, --desktop also lets a paste in openforge there read it, right after a key pressed in a terminal here",
          ),
          Flag.withDefault(false),
        ),
        test: Flag.Literals("test", Attention.testKinds).pipe(
          Flag.withOptionalValue("done"),
          Flag.withDescription("Once connected, ask the service for a test; --test=<event> picks the event"),
          Flag.optional,
        ),
        volume: Flag.Finite("volume").pipe(
          Flag.withSchema(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
          Flag.withDescription("Sound volume from 0 to 1 (default 0.4)"),
          Flag.withDefault(0.4),
        ),
        verbose: Flag.Boolean("verbose").pipe(
          Flag.withDescription("Print every notification and what was done with it"),
          Flag.withDefault(false),
        ),
        install: Flag.Boolean("install").pipe(
          Flag.withDescription(
            "Keep this player running as a service of this machine (a LaunchAgent on macOS, a systemd user unit on Linux): it starts at login and again when it stops",
          ),
          Flag.withDefault(false),
        ),
        find: Flag.String("find").pipe(
          Flag.withDescription(
            "With --install: find the way to this machine and home, given as <hostname>:<home folder>, by the ssh or docker command that shows it in a terminal here",
          ),
          Flag.optional,
        ),
        uninstall: Flag.Boolean("uninstall").pipe(
          Flag.withDescription(
            "Stop and remove the player installed with --install for this ssh target or --via command",
          ),
          Flag.withDefault(false),
        ),
        // Set by the service --install writes: the player restarts onto a newly installed release.
        installed: Flag.Boolean("installed").pipe(Flag.withDefault(false), Flag.withHidden),
        // Set by such a player for the one that follows while it restarts (../notify/handover.ts).
        standIn: Flag.Boolean("stand-in").pipe(Flag.withDefault(false), Flag.withHidden),
        // The other end of `notify <ssh-target>` and `notify --via`, started there: occurrences go to stdout as lines.
        relay: Flag.Boolean("relay").pipe(Flag.withDefault(false), Flag.withHidden),
        // Hands each sound to this command instead of playing it: a recording stand-in where there is no sound device.
        soundCommand: Flag.String("sound-command").pipe(Flag.optional, Flag.withHidden),
      },
    }),
    Spec.make("reload", {
      description: "Reload configuration",
      globalFlags: ServerFlags,
    }),
    Spec.make("machine", {
      description: "Manage remote machines",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("add", {
          description: "Add a machine, reached by a command or joined with a one-time join string",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine")),
            command: Flag.String("command").pipe(
              Flag.withDescription(
                'The command that reaches it without a password prompt, such as "ssh host" or "docker exec -i box"; openforge brings its own worker there',
              ),
              Flag.optional,
            ),
            url: serverURLFlag("Use an external HTTP(S) server URL in the join string"),
            replace: Flag.Boolean("replace").pipe(
              Flag.withDescription("Replace the key of an already-paired machine"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("list", {
          description: "List machines",
        }),
        Spec.make("remove", {
          description: "Remove a machine",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine")),
          },
        }),
        Spec.make("update", {
          description: "Update a machine's worker",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine"), Argument.optional),
            all: Flag.Boolean("all").pipe(Flag.withDescription("Update every online machine"), Flag.withDefault(false)),
            to: Flag.String("to").pipe(
              Flag.withDescription(
                "Worker version to update to, such as 0.2.0 (default: the one this server recommends)",
              ),
              Flag.optional,
            ),
            force: Flag.Boolean("force").pipe(
              Flag.withDescription("Stop running commands and port forwards instead of waiting for them"),
              Flag.withDefault(false),
            ),
            wait: Flag.Boolean("wait").pipe(
              Flag.withDescription("Wait until each machine reconnects on the new version"),
              Flag.withDefault(false),
            ),
          },
        }),
      ],
    }),
    Spec.make("pair", {
      description: "Print one-time links to connect a browser or app",
      params: {
        url: serverURLFlag("Use an external HTTP(S) server URL in pairing links"),
        remote: Flag.Boolean("remote").pipe(
          Flag.withDescription(
            "Pair through the OpenTunnel remote address, enabling remote access if needed (exposes the server to the internet)",
          ),
          Flag.withDefault(false),
        ),
        yes: Flag.Boolean("yes").pipe(
          Flag.withAlias("y"),
          Flag.withDescription(
            "Accept exposing the server to the internet when --remote enables remote access for the first time (required without an interactive terminal)",
          ),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("serve", {
      description: "Start the v2 API and web server",
      params: {
        hostname: Flag.String("hostname").pipe(Flag.optional),
        port: Flag.Int("port").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }))),
          Flag.optional,
        ),
        cors: Flag.String("cors").pipe(
          Flag.withSchema(Schema.NonEmptyString),
          Flag.withDescription("Additional allowed CORS origin (repeat for multiple origins)"),
          Flag.atLeast(0),
        ),
        service: Flag.Boolean("service").pipe(Flag.withDefault(false)),
        stdio: Flag.Boolean("stdio").pipe(Flag.withDefault(false)),
        paused: Flag.Boolean("paused").pipe(
          Flag.withDescription(
            "Start with model calls and tools held and writes refused, until POST /api/experimental/service/resume",
          ),
          Flag.withDefault(false),
        ),
      },
    }),
  ],
})

export const Commands = Root
