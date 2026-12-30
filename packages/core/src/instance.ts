import { Cause, Context, Effect, Layer } from "effect"
import { Agent } from "./agent.js"
import { BlobStore } from "./blob-store.js"
import { App } from "./app.js"
import { Artifact } from "./artifact.js"
import { AISDK } from "./aisdk.js"
import { Model } from "./model.js"
import { Provider } from "./provider.js"
import { Command } from "./command.js"
import { CodeModeSnapshotSweep } from "./codemode/snapshot-sweep.js"
import { CodeModeWarmup } from "./codemode/warmup.js"
import { Config } from "./config.js"
import { Flag } from "./flag.js"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Node } from "@opencode/util/effect/app-node"
import { FileMutation } from "./file-mutation.js"
import { FileWrite } from "./file-write.js"
import { Environments } from "./environments.js"
import { Environment } from "./environment/index.js"
import { Formatter } from "./formatter.js"
import { FileSystem } from "./filesystem.js"
import { FileSystemSearch } from "./filesystem/search.js"
import { Generate } from "./generate.js"
import { Voice } from "./voice.js"
import { UsageLimits } from "./usage-limits.js"
import { FolderTimes } from "./folder-times.js"
import { Form } from "./form.js"
import { Image } from "./image.js"
import { LocationWatcher } from "./filesystem/location-watcher.js"
import { Integration } from "./integration.js"
import { Location } from "./location.js"
import { CodeModeRepl } from "./codemode/repl.js"
import { LocationLifecycle } from "./location-lifecycle.js"
import { FileAccess } from "./file-access.js"
import { ModelResolver } from "./model-resolver.js"
import { Mcp } from "./mcp/index.js"
import { Permission } from "./permission.js"
import { Plugin } from "./plugin.js"
import { PluginHooks } from "./plugin/hooks.js"
import { ProviderRefresh } from "./plugin/provider/refresh.js"
import { InstancePlugins } from "./plugin/instance.js"
import { PluginSupervisor } from "./plugin/supervisor.js"
import { WorktreeStrategies } from "./worktree/strategies.js"
import { Pty } from "./pty.js"
import { Shell } from "./shell.js"
import { ShellSelect } from "./shell/select.js"
import { Reference } from "./reference.js"
import { Rpc } from "./rpc.js"
import { WebSearch } from "./websearch.js"
import { ReferenceInstructions } from "./reference/instructions.js"
import { ServerHandoff } from "./codemode/handoff-signal.js"
import { SessionRunnerLLM } from "./session/runner/llm.js"
import { SessionRunnerModel } from "./session/runner/model.js"
import { SessionCompaction } from "./session/compaction.js"
import { SessionTitle } from "./session/title.js"
import { SessionContext } from "./session/context.js"
import { PacerProject } from "./pacer/project.js"
import { Skill } from "./skill.js"
import { SkillInstructions } from "./skill/instructions.js"
import { Snapshot } from "./snapshot.js"
import { InstructionDiscovery } from "./instruction-discovery.js"
import { InstructionBuiltIns } from "./instructions/builtins.js"
import { SessionPlaceInstructions } from "./session/place-instructions.js"
import { SessionQuestions } from "./session/questions.js"
import { SessionHomeRefresh } from "./session/home-refresh.js"
import { SessionInstructions } from "./session/instructions.js"
import { McpTool } from "./tool/mcp.js"
import { Tool } from "./tool.js"
import { ToolOutput } from "./tool-output.js"
import { Vcs } from "./vcs.js"
import { MachineCommand } from "./machine/command.js"
import { MachinePlace } from "./machine/place.js"
import { MachinePlacePath } from "./machine/place-path.js"

export * as Instance from "./instance.js"
export { Service, node, type Interface } from "./instance/service.js"

const nodes = [
  App.node,
  Location.node,
  LocationLifecycle.node,
  Environment.node,
  Environments.node,
  Config.node,
  Flag.node,
  Agent.node,
  Artifact.node,
  Command.node,
  Reference.node,
  Rpc.node,
  WebSearch.node,
  Integration.node,
  Provider.node,
  Model.node,
  ModelResolver.node,
  AISDK.node,
  Plugin.node,
  PluginHooks.node,
  ProviderRefresh.node,
  InstancePlugins.node,
  PluginSupervisor.node,
  WorktreeStrategies.node,
  FileSystemSearch.node,
  FileSystem.node,
  ShellSelect.node,
  Pty.node,
  Shell.node,
  Skill.node,
  InstructionBuiltIns.node,
  InstructionDiscovery.node,
  FileAccess.node,
  FileMutation.node,
  FileWrite.node,
  Formatter.node,
  Mcp.node,
  Permission.node,
  Tool.node,
  CodeModeSnapshotSweep.node,
  CodeModeWarmup.node,
  ToolOutput.node,
  Image.node,
  SkillInstructions.node,
  ReferenceInstructions.node,
  Form.node,
  Generate.node,
  Voice.node,
  UsageLimits.node,
  McpTool.node,
  SessionHomeRefresh.node,
  SessionInstructions.node,
  // openforge: what the folder a chat entered on a machine gives it (spec enter-remote-folder, section 4).
  SessionPlaceInstructions.node,
  SessionRunnerModel.node,
  SessionCompaction.node,
  SessionTitle.node,
  // openforge: a helper's ancestor's location gives its own chats' project (`PacerProject.Ancestors`).
  PacerProject.node,
  // openforge: what a prompt answers is told while it is admitted inside its Location.
  SessionQuestions.node,
  SessionContext.node,
  Snapshot.node,
  SessionRunnerLLM.node,
  ServerHandoff.node,
  CodeModeRepl.node,
  // Session media are stored while admitting a prompt inside its Location.
  BlobStore.node,
  Vcs.node,
  // Start repository watches only after boot-critical filesystem and Git work.
  LocationWatcher.node,
] as const satisfies readonly Node.LocationGraph<never, unknown>[]

export const graph = LayerNode.group(nodes)

export type Services = LayerNode.Output<typeof graph>
export type Error = FileSystem.DirectoryNotFoundError | Location.UnavailableError

export interface Options {
  // Plugins this instance is born with; empty and absent are equivalent.
  readonly plugins?: InstancePlugins.List
  // Filesystem config discovery; true (default) is today's behavior. When
  // false the instance boots vanilla: no upward config scan, no global config
  // dir, no plugin-dir loading or ambient plugin module imports, no boot-time
  // AGENTS.md discovery. Wellknown integration config and host-injected values
  // still apply, and a config value that explicitly names something
  // file-backed (a skill path, an MCP command) is a request, not discovery.
  // Use-triggered behavior also stays: reading a file still injects nested
  // AGENTS.md instructions — that is session-time context, not boot-time
  // population.
  readonly discovery?: boolean
  // Child replacements for this instance (or all replacements when `host` is omitted). With `host`, global
  // replacements are rejected because the host already built them into `host.context`.
  readonly replacements?: LayerNode.Replacements
  // Global services and inherited replacements the host built once for all of its instances (see `globals`).
  // Without it, the instance builds its globals through the enclosing memo map.
  readonly host?: LayerNode.Host
}

/** The global nodes instances read from `hostContext`, which a host builds with its `replacements`. */
export function globals(replacements: LayerNode.Replacements = []) {
  return LayerNode.group(
    LayerNode.tagged(
      // openforge: what a Location on a machine stands on (`MachinePlace`).
      LayerNode.group([graph, ...Location.dependencies, MachinePlace.node]),
      Node.tags.values.global,
      replacements,
    ),
  )
}

// Vanilla neutralizes the discovery inputs; the plugin list stays untouched.
// These are defaults ahead of caller replacements: a host that replaces a
// gated node itself owns that node's discovery flags. Plugin-directory
// discovery needs no swap here — implicit scanning only triggers on Directory
// config entries, which a no-scan Config never produces, and the default
// source still honors explicit plugin operations from wellknown and
// host-injected config.
const vanillaReplacements: LayerNode.Replacements = [
  Config.node.replace(Config.configured({ project: false, global: false })),
  InstructionDiscovery.node.replace(InstructionDiscovery.configured({ project: false, global: false })),
]

// One instance is one compiled, fresh copy of the graph standing on a directory.
export function layer(ref: Location.Ref, options: Options = {}): Layer.Layer<Services, Error> {
  const startedAt = performance.now()
  // Ordered: vanilla defaults, then caller replacements (which win over the
  // defaults), then instance bindings (which win over everything).
  // openforge: a Location on a machine (`devbox:/path`) stands on that machine's files, git and processes.
  const machine = MachinePlacePath.isMachinePath(ref.directory)
  const replacements: LayerNode.Replacements = [
    ...(options.discovery === false ? vanillaReplacements : []),
    ...(options.replacements ?? []),
    Location.node.replace(machine ? MachinePlace.locationNode(ref) : Location.boundNode(ref)),
    ...(machine ? [Environment.node.replace(MachinePlace.environmentNode)] : []),
    InstancePlugins.node.replace(InstancePlugins.bound(options.plugins ?? [])),
  ]
  const host = options.host

  return (
    host
      ? machine
        ? Layer.unwrap(
            Effect.map(MachinePlace.host(ref, host), (placed) =>
              LayerNode.compileChild(graph, { host: placed, replacements }),
            ),
          )
        : LayerNode.compileChild(graph, { host, replacements })
      : LayerNode.compile(graph, { replacements, shared: Node.tags.values.global })
  ).pipe(
    // A directory that is missing or can't be opened is expected; other instance boot failures remain defects.
    Layer.catchCause(
      (cause): Layer.Layer<Services, Error> =>
        Layer.unwrap(
          Effect.suspend(() => {
            const expected = refusal(ref, cause)
            return expected ? Effect.fail(expected) : Effect.failCause(cause).pipe(Effect.orDie)
          }),
        ),
    ),
    Layer.tap((context) =>
      Effect.addFinalizer(() =>
        Context.get(context, LocationLifecycle.Service).shutdown.pipe(
          Effect.ensuring(Effect.sync(() => Context.get(context, CodeModeRepl.Service).forgetLocation(ref))),
        ),
      ),
    ),
    Layer.tap(() => Effect.sync(() => FolderTimes.loaded(ref.directory, performance.now() - startedAt))),
    Layer.tap(() =>
      Effect.logInfo("location services booted", {
        directory: ref.directory,
        workspaceID: ref.workspaceID,
        durationMs: Math.round(performance.now() - startedAt),
        // openforge: how long after the process's start, so a release switch's log shows when each folder served again.
        sinceStartMs: Math.round(performance.now()),
      }),
    ),
  )
}

/**
 * Why `ref`'s directory can't be opened, when that is what stopped the boot: it is missing, it can't be read, or its
 * machine can't be reached. Whichever service met it first may have failed with it or died of it, and one reading a
 * machine whose link went meanwhile carries the link's loss as its cause.
 */
const refusal = (ref: Location.Ref, cause: Cause.Cause<unknown>): Error | undefined => {
  for (const reason of cause.reasons) {
    if (Cause.isInterruptReason(reason)) continue
    const error = Cause.isFailReason(reason) ? reason.error : reason.defect
    if (error instanceof FileSystem.DirectoryNotFoundError || error instanceof Location.UnavailableError) return error
    if (error instanceof FileSystem.DirectoryAccessDeniedError) return Location.unreadable(error.directory, error)
    const lost = MachineCommand.unreachable(error)
    if (lost) return MachinePlace.unreached(ref)(lost)
  }
  return undefined
}
