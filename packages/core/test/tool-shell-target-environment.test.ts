import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Context, Effect, Layer, Sink, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ExitCode, makeHandle, ProcessId } from "effect/process/ChildProcessSpawner"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { Workspace } from "@opencode/core/workspace"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { hostEnvironmentLayer, recordingEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { elsewhere, machineOptions } from "./fixture/target-environment"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { SessionContinuity } from "@opencode/core/continuity"

const shellToolNode = makeLocationNode({
  name: "test/shell-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Agent.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Permission.node,
    Session.node,
    Job.node,
    SessionArrivals.node,
    Location.node,
    Shell.node,
    ShellSelect.node,
    SessionContinuity.node,
    Bus.node,
    Tool.node,
  ],
})

const sessionID = Session.ID.make("ses_shell_target_environment_test")
const it = testEffect(Layer.succeed(Flag.Overrides, undefined))
// A foreground command never reaches its session; `Layer.mock` only fills in functions.
const revert: Session.Interface["revert"] = {
  stage: () => Effect.die("unused"),
  clear: () => Effect.die("unused"),
  commit: () => Effect.die("unused"),
}

// Runs `echo elsewhere` in a working directory whose environment is not the session's object and has the given
// id, and reports which spawner started it. A command on this machine goes to the tool runner, neither spawner.
const run = (id: Environment.ID, workspaceID?: Workspace.ID) =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const targetSpawns: ChildProcess.Command[] = []
      const sessionSpawns: ChildProcess.Command[] = []
      // The host's files, so the working directory exists there, and a spawner that starts no process: a command
      // elsewhere gets none of this machine's variables, which a real shell on Windows may not start without.
      const output = Stream.succeed(Buffer.from("elsewhere"))
      const host = Context.get(yield* Layer.build(hostEnvironmentLayer), Environment.Service)
      const other = elsewhere(tmp.path, {
        // With the session's id this is the host, which hosts the server only outside a workspace. With any other
        // id it is a machine.
        ...(id === Environment.localID
          ? { ...host, local: workspaceID === undefined }
          : { files: host.files, ...machineOptions }),
        id,
        spawner: ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            targetSpawns.push(command)
            return makeHandle({
              pid: ProcessId(1),
              exitCode: Effect.succeed(ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: output,
              stderr: Stream.empty,
              all: output,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            })
          }),
        ),
      })
      return yield* Effect.gen(function* () {
        const registry = yield* Tool.Service
        const shells = yield* ShellSelect.Service
        // The program comes from the plugin's compatible shell, so ask the same way.
        const shell = workspaceID === undefined ? undefined : yield* shells.resolve({ priority: "compat" })
        expect(
          yield* executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: { type: "tool-call", id: "call-shell", name: "shell", input: { command: "echo elsewhere" } },
          }),
          // The tool runner runs a real `echo` for a command on this machine, which ends its line.
        ).toMatchObject({
          status: "completed",
          output: { exitCode: 0, output: expect.stringMatching(/^elsewhere\n?$/) },
        })
        return { targetSpawns, sessionSpawns, shell }
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([Tool.node, shellToolNode, ShellSelect.node]), [
            ...other.replacements,
            ...(workspaceID === undefined
              ? []
              : [
                  Location.node.replace(
                    Layer.succeed(
                      Location.Service,
                      Location.Service.of({
                        ...location({ directory: AbsolutePath.make(tmp.path) }),
                        workspaceID,
                      }),
                    ),
                  ),
                ]),
            Environment.node.replace(recordingEnvironmentLayer(sessionSpawns)),
            PersistentPty.node.replace(disabledPersistentPtyLayer),
            Session.node.replace(Layer.mock(Session.Service, { revert })),
            Config.node.replace(Config.testLayer()),
            Global.node.replace(tempGlobalLayer),
          ]),
        ),
      )
    }),
  )

describe("shell tool", () => {
  it.live("runs its command in the resolved working directory's environment, not the session's", () =>
    Effect.gen(function* () {
      const ran = yield* run(Environment.ID.make("elsewhere"))
      expect(ran.targetSpawns).toHaveLength(1)
      expect(ran.targetSpawns[0]).toMatchObject({ args: expect.arrayContaining(["echo elsewhere"]) })
      expect(ran.sessionSpawns).toEqual([])
    }),
  )

  it.live("treats an environment with the session's id as the session's machine", () =>
    Effect.gen(function* () {
      const ran = yield* run(Environment.localID)
      // openforge: this machine, so the tool runner runs it (upstream asks its process daemon, then the spawner).
      expect(ran.targetSpawns).toEqual([])
      expect(ran.sessionSpawns).toEqual([])
    }),
  )

  it.live("keeps a workspace session's own shell instead of running its command with sh", () =>
    Effect.gen(function* () {
      const ran = yield* run(Environment.localID, Workspace.ID.make("wrk_workspace"))
      // A workspace is not this server's own machine, so the tool runner never gets it, and no sh is forced.
      expect(ran.targetSpawns).toHaveLength(1)
      expect(ran.targetSpawns[0]).toMatchObject({ command: ran.shell })
    }),
  )
})
