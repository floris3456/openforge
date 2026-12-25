import { Database } from "@opencode/core/database/database"
import { ModelsDev } from "@opencode/core/models-dev"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Schema } from "effect"
import type { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"

/** The application runtime: everything the service graph reads, with or without an HTTP listener in front. */
export const AppOptions = Schema.Struct({
  app: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
      channel: Schema.optional(Schema.String),
    }),
  ),
  /** Start with model calls and tools held and writes refused, until `POST /api/experimental/service/resume`. */
  paused: Schema.optional(Schema.Boolean),
  database: Schema.optional(Database.Options),
  pty: Schema.optional(PersistentPty.Options),
  events: Schema.optional(
    Schema.Struct({
      persist: Schema.optional(Schema.Boolean),
    }),
  ),
  models: Schema.optional(ModelsDev.Options),
  /**
   * Replaces `globalThis.fetch` for OpenCode's own HTTP requests: OpenCode Console config, model requests, web fetch
   * and search, well-known config, and remote MCP servers. Agent code in Code Mode keeps `globalThis.fetch`. For
   * example, a Cloudflare Worker can route requests through a Service Binding.
   */
  fetch: Schema.optional(Schema.declare((input): input is LayerNodePlatform.Fetch => typeof input === "function")),
  config: Schema.optional(
    Schema.Struct({
      directory: Schema.optional(Schema.String),
      project: Schema.optional(Schema.Boolean),
      claude: Schema.optional(Schema.Boolean),
      file: Schema.optional(Schema.String),
      content: Schema.optional(Schema.String),
    }),
  ),
  instructions: Schema.optional(
    Schema.Struct({
      // false skips the per-directory and ~/.claude/CLAUDE.md fallbacks.
      claude: Schema.optional(Schema.Boolean),
    }),
  ),
  windows: Schema.optional(
    Schema.Struct({
      gitbash: Schema.optional(Schema.String),
    }),
  ),
  fs: Schema.optional(
    Schema.Struct({
      filewatcher: Schema.optional(Schema.Boolean),
      fff: Schema.optional(Schema.Boolean),
    }),
  ),
  runner: Schema.optional(
    Schema.Struct({
      /**
       * Starts the tool runner as `command <folder>`, detached, so shell commands outlive this server. Without it
       * the runner runs inside this server, and its commands end with it.
       */
      command: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  sandbox: Schema.optional(
    Schema.Struct({
      /**
       * Starts this openforge, whose hidden `sandbox-exec` command confines the agents' shell commands on Linux.
       * Without it they run unsandboxed.
       */
      command: Schema.optional(Schema.NonEmptyArray(Schema.String)),
    }),
  ),
  /** openforge: the file its commands run in place of `program`, this openforge, once it is there (`CommandsProgram`). */
  commands: Schema.optional(Schema.Struct({ file: Schema.String, program: Schema.String })),
  machines: Schema.optional(
    Schema.Struct({
      /**
       * The worker this server brings to a machine of its own system over the machine's command: its own binary and
       * the release it is. Without it, a machine must already have this release's worker.
       */
      worker: Schema.optional(Schema.Struct({ file: Schema.String, version: Schema.String })),
    }),
  ),
})
export type AppOptions = typeof AppOptions.Type

/** The HTTP listener in front of the application: where it binds, who may call it, and which origins it trusts. */
export const HttpListenerOptions = Schema.Struct({
  hostname: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(65_535))),
  password: Schema.optional(Schema.String),
  cors: Schema.optional(Schema.Array(Schema.String)),
})
export type HttpListenerOptions = typeof HttpListenerOptions.Type

export const ServerOptions = Schema.Struct({
  ...AppOptions.fields,
  ...HttpListenerOptions.fields,
  // Swaps the service graph for the simulation backend (`OPENCODE_SIMULATE`).
  simulation: Schema.optional(Schema.Boolean),
})
export type ServerOptions = typeof ServerOptions.Type

/**
 * What routes served without a listener honor: the application, plus the origin allowlist the WebSocket handlers
 * check and the simulation switch. There is no `hostname`, `port` or `password`: nothing binds, and the embedder
 * owns access control.
 */
export type EmbeddedRoutesOptions = AppOptions & Pick<ServerOptions, "cors" | "simulation">
