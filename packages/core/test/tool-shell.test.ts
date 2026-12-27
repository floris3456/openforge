import fs from "fs/promises"
import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "path"
import { describe, expect, spyOn } from "bun:test"
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
  Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import { ToolFailure } from "@opencode/ai/effect"
import { CodeMode, Tool } from "@opencode/codemode"
import { Money } from "@opencode/schema/money"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeJob } from "@opencode/core/codemode/job"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { App } from "@opencode/core/app"
import { RunnerClient } from "@opencode/runner/client"
import { RunnerPaths } from "@opencode/runner/paths"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/schema/automation"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionContinuity } from "@opencode/core/continuity"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellProgram } from "@opencode/core/shell/program"
import { ShellSelect } from "@opencode/core/shell/select"
import { ShellResult } from "@opencode/core/shell/result"
import { ShellRunner } from "@opencode/core/shell/runner"
import { ShellRunaway } from "@opencode/core/shell/runaway"
import { ID } from "@opencode/schema/shell"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { ToolOutput } from "@opencode/core/tool-output"
import { CallID, Service, durable as durableExecute, durablePhases, node } from "@opencode/core/tool"
import type { Content, Context, Info, Interface, Metadata } from "@opencode/core/tool"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { service } from "../../runner/test/fixture/admission"
import { tmpdir, tmpdirScoped, withTempDir } from "./fixture/tmpdir"
import { git, initGit } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"
import { permissionLayer } from "./lib/permission"
import { Expected } from "./lib/session-message"
import { toolIdentity, executeTool, noToolCalls, registerToolPlugin, toolDefinitions } from "./lib/tool"
import { alive, ends, script, started, sweep } from "../../runner/test/fixture/process-session"

const sessionID = Session.ID.make("ses_shell_tool_test")
const sessionModel = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })
const assertions: Permission.AssertInput[] = []
let denyAction: string | undefined
let afterPermission = (_input: Permission.AssertInput): Effect.Effect<void> => Effect.void

const permission = permissionLayer({
  assert: (input) =>
    Effect.sync(() => assertions.push(input)).pipe(
      Effect.andThen(Effect.suspend(() => afterPermission(input))),
      Effect.andThen(
        input.action === denyAction
          ? Effect.fail(
              new Permission.BlockedError({
                rules: [],
                permission: input.action,
                resources: input.resources,
              }),
            )
          : Effect.void,
      ),
    ),
})

const reset = () => {
  assertions.length = 0
  denyAction = undefined
  afterPermission = () => Effect.void
}

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const complete = Effect.fn("ShellTest.complete")(function* (id: Session.ID) {
        const session = yield* store.get(id)
        if (!session) return
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: session.agent ?? Agent.ID.make("code"),
          model: sessionModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID: id,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID: id,
          assistantMessageID,
          ordinal: 0,
          text: "ok",
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: id,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      })
      return SessionExecution.Service.of({
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        poke: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (id) => complete(id).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const shellPluginSupervisor = makeLocationNode({
  name: "test/shell-plugins",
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
    RipgrepBinary.node,
    ShellSelect.node,
    SessionContinuity.node,
    Bus.node,
    node,
  ],
})

const nodes = LayerNode.group([
  PersistentPty.node,
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionContinuity.node,
  LocationServiceMap.node,
  filesystem,
  FSUtil.node,
  Global.node,
])
// Stands in for the rg the search tools resolve, so no command downloads one.
const ripgrepDirectory = path.join(os.tmpdir(), "opencode-shell-test-ripgrep")
const ripgrep = RipgrepBinary.node.replace(
  Layer.succeed(
    RipgrepBinary.Service,
    RipgrepBinary.Service.of({
      filepath: Effect.succeed(path.join(ripgrepDirectory, "rg")),
      installed: Effect.succeed(path.join(ripgrepDirectory, "rg")),
    }),
  ),
)
const baseReplacements = [
  SessionExecution.node.replace(executionNode),
  ripgrep,
  Permission.node.replace(permission),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const replacements = [
  ...baseReplacements,
  PersistentPty.node.replace(disabledPersistentPtyLayer),
] satisfies LayerNode.Replacements
const noFlagOverrides = Layer.succeed(Flag.Overrides, undefined)
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements).pipe(Layer.provide(noFlagOverrides)))
// The service's address as the server gives it to PacerInspect once it listens (workspace spec cpp-inspect-cli).
const inspectURL = "http://127.0.0.1:47321"
const inspectIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, PacerInspect.node]), [
    ...replacements,
    PacerInspect.node.replace(PacerInspect.configured({ url: () => inspectURL })),
  ]).pipe(Layer.provide(noFlagOverrides)),
)
const shellLayer = AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(shellPluginSupervisor)])
const it = testEffect(shellLayer.pipe(Layer.provideMerge(noFlagOverrides)))
const codeModeIt = testEffect(
  shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode,codemode_shell_timeout"))),
)
// Of the commands told in full, none past the newest 25 keeps its files.
const forgetfulIt = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, ShellRunner.node.replace(ShellRunner.configured({ told: 0 }))]).pipe(
    Layer.provide(noFlagOverrides),
  ),
)
const noCodeModeTimeoutIt = testEffect(shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode"))))
const subagentJoinIt = testEffect(shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "subagent_join"))))
const subagentJoinCodeModeIt = testEffect(
  shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode,subagent_join,codemode_shell_timeout"))),
)
const subagentJoinCodeModeNoTimeoutIt = testEffect(
  shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode,subagent_join"))),
)
// The tool runner runs every command; upstream's process daemon is not part of openforge.
const parity = {
  live: (name: string, body: Parameters<typeof it.live>[1], options?: Parameters<typeof it.live>[2]) =>
    it.live(name, body, options),
  skip: (name: string, body: Parameters<typeof it.live>[1], options?: Parameters<typeof it.live>[2]) =>
    it.live.skip(name, body, options),
}
const permissionIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, PermissionSaved.node]), [
    SessionExecution.node.replace(executionNode),
    Global.node.replace(tempGlobalLayer),
    PluginSupervisor.node.replace(shellPluginSupervisor),
    PersistentPty.node.replace(disabledPersistentPtyLayer),
    ripgrep,
    offlineModels,
  ]).pipe(Layer.provide(noFlagOverrides)),
)

/** A connection of the test's own to the tool runner the shells run in, wherever the service keeps it. */
const runnerOf = Effect.gen(function* () {
  const global = yield* Global.Service
  const app = yield* App.Service
  const directory = [
    RunnerPaths.directory(global.state, app.version),
    path.join(global.tmp, "runner", `${app.version}-${process.pid}`),
  ].find((candidate) => existsSync(RunnerPaths.token(candidate)))
  if (!directory) return yield* Effect.die(new Error("no tool runner's folder"))
  return yield* RunnerClient.connect(directory)
})

const call = (input: typeof ShellTool.Input.Type & { persistent?: boolean }, id = "call-shell") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "shell", input },
})

const isWindows = process.platform === "win32"

/** Sends `signal` to the process group `pgid`: false once no process is left in it. */
const signalGroup = (pgid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pgid, signal)
    return true
  } catch {
    return false
  }
}

/** How many processes the group `pgid` holds. */
const groupMembers = (pgid: number) =>
  Bun.spawnSync(["ps", "-A", "-o", "pgid="])
    .stdout.toString()
    .split("\n")
    .filter((line) => line.trim() === String(pgid)).length

const until = async (check: () => boolean, timeout = 10_000) => {
  const deadline = Date.now() + timeout
  while (!check() && Date.now() < deadline) await Bun.sleep(20)
}

const cwdCommand = isWindows ? "(Get-Location).Path; Start-Sleep -Milliseconds 100" : "pwd"
const helloCommand = isWindows ? "[Console]::Out.Write('hello'); Start-Sleep -Milliseconds 100" : "printf hello"
const stderrCommand = isWindows
  ? "[Console]::Error.Write('stderr only'); Start-Sleep -Milliseconds 100"
  : "printf 'stderr only' >&2"
const mixedOutputCommand = isWindows
  ? "[Console]::Out.Write('stdout'); Start-Sleep -Milliseconds 50; [Console]::Error.Write('stderr'); Start-Sleep -Milliseconds 100"
  : "printf stdout; sleep 0.05; printf stderr >&2"
const idleCommand = isWindows ? "Start-Sleep -Seconds 60" : "sleep 60"
const startingCommand = isWindows
  ? "[Console]::Out.Write('server starting'); Start-Sleep -Seconds 60"
  : "printf 'server starting'; sleep 60"
// A timeout kills the process group with SIGTERM, which the result reports as 128 + 15 and its name.
const timedOutExit = isWindows ? ".+" : "143 \\(SIGTERM\\)"
const bodyExitCommand = isWindows
  ? "[Console]::Out.Write('body'); Start-Sleep -Milliseconds 100; exit 7"
  : "printf body && exit 7"
const overflowCommand = (bytes: number) =>
  isWindows
    ? `[Console]::Out.Write('output-start' + ('x' * ${bytes}) + 'output-end'); Start-Sleep -Milliseconds 100`
    : `printf output-start; head -c ${bytes} /dev/zero | tr '\\0' 'x'; printf output-end`
const lineOverflowCommand = isWindows
  ? "[Console]::Out.Write('one' + [Environment]::NewLine + 'two' + [Environment]::NewLine + 'three')"
  : "printf 'one\\ntwo\\nthree'"
// Streams a file's exact bytes, so tests control line lengths and UTF-8 boundaries on every platform.
const catCommand = (file: string) =>
  isWindows
    ? `$bytes = [IO.File]::ReadAllBytes('${file}'); $out = [Console]::OpenStandardOutput(); $out.Write($bytes, 0, $bytes.Length); $out.Flush()`
    : `cat '${file}'`
const writePayload = (dir: string, name: string, payload: string) =>
  Effect.promise(() => Bun.write(path.join(dir, name), payload)).pipe(Effect.as(catCommand(path.join(dir, name))))
const progressOverflowCommand = (bytes: number, release: string) =>
  isWindows
    ? `[Console]::Out.Write(('x' * ${bytes})); while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 50 }`
    : `head -c ${bytes} /dev/zero | tr '\\0' 'x'; while [ ! -e '${release}' ]; do sleep 0.05; done`

const withSession = <A, E, R>(directory: string, body: (registry: Interface) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    yield* sessions.create({
      id: sessionID,
      title: "shell test",
      location,
      model: sessionModel,
    })
    const locations = yield* LocationServiceMap.Service
    const locationLayer = locations.get(location)
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const registry = yield* Service
      return yield* body(registry)
    }).pipe(Effect.provide(locationLayer), Effect.ensuring(locations.invalidate(location)))
  })

// Runs a full Code Mode script as a job, as a session drain does, so the script's own timeout and background apply.
const runScript = (registry: Interface, id: string, input: { code: string; timeout?: number; background?: boolean }) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const jobs = yield* CodeModeJob.make(yield* Job.Service, sessions.synthetic, yield* Effect.scope)
    return yield* executeTool(
      registry,
      { sessionID, ...toolIdentity, call: { type: "tool-call", id, name: "execute", input } },
      { mode: { full: true, agents: false }, services: yield* CodeModeTool.services },
    ).pipe(Effect.provideService(CodeModeJob.Current, jobs))
  })

// A script can move to the background before its shell has started, so wait for the command to be running.
const runningShell = (command: string) =>
  Shell.Service.use((shell) => shell.list()).pipe(
    Effect.map((list) => list.find((info) => info.command === command)),
    Effect.repeat({ until: (info) => info !== undefined, schedule: Schedule.spaced("20 millis") }),
    Effect.map((info) => info!),
  )

// Completes more shells than the exited cap keeps, so any shell that ended before is evicted.
const runQuietShells = (shell: Shell.Interface) =>
  Effect.forEach(
    Array.from({ length: 26 }),
    () =>
      Effect.gen(function* () {
        const info = yield* shell.create({ command: isWindows ? "[Console]::Out.Write('x')" : "printf x", timeout: 0 })
        yield* shell.wait(info.id)
      }),
    { concurrency: 4, discard: true },
  )

// The shell's own durable Code Mode spec over a fresh runtime, so a test holds the program and suspends it itself.
const durableShell = (
  info: Info,
  context: Context,
  counters: { starts: number; cancels: number; started: Deferred.Deferred<string> },
) => {
  const durable = durablePhases(info.execute)
  if (durable === undefined) throw new Error("shell is not registered as a durable tool")
  return Tool.make({
    description: info.description,
    input: ShellTool.Input,
    output: Schema.Json,
    execute: Tool.durable({
      start: (input) =>
        Effect.gen(function* () {
          counters.starts += 1
          const data = yield* durable.start(input, context)
          yield* Deferred.succeed(counters.started, (data as { shellID: string }).shellID)
          return data
        }),
      wait: (data) => durable.wait(data, context).pipe(Effect.map((result) => result.output)),
      cancel: (data) =>
        Effect.sync(() => void (counters.cancels += 1)).pipe(Effect.andThen(durable.cancel(data, context))),
    }),
  })
}

const withScanner = <A, E, R>(
  body: (registry: Interface, fixture: { active: string; outside: string }) => Effect.Effect<A, E, R>,
  shell = "sh",
) =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const fixture = { active: path.join(tmp.path, "active"), outside: path.join(tmp.path, "outside") }
      yield* Effect.promise(() => Promise.all([fs.mkdir(fixture.active), fs.mkdir(fixture.outside)]))
      return yield* withSession(fixture.active, (registry) =>
        Effect.gen(function* () {
          const selection = yield* ShellSelect.Service
          yield* selection.transform((editor) => editor.configure(shell))
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = []
            }),
          )
          return yield* body(registry, fixture)
        }),
      )
    }),
  )

// The timeout catches a hung permission flow, not slowness: PowerShell commands on loaded Windows runners have exceeded 5s.
const runPermissionCommand = (
  registry: Interface,
  command: string,
  marker: string,
  replies: ReadonlyArray<Permission.Reply>,
) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const queue = yield* Queue.unbounded<Permission.Request>()
    yield* bus.subscribe(Permission.Event.Asked).pipe(
      Stream.runForEach((event) => Queue.offer(queue, event.data)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const execution = yield* executeTool(registry, call({ command }, `call-${Permission.ID.create()}`)).pipe(
      Effect.forkScoped,
    )
    const requests = yield* Effect.forEach(replies, (reply) =>
      Effect.gen(function* () {
        const request = yield* Queue.take(queue)
        expect(yield* permission.forSession(sessionID)).toEqual([request])
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        yield* permission.reply({ requestID: request.id, reply })
        return request
      }),
    )
    const exit = yield* Fiber.await(execution)
    expect(yield* permission.list()).toEqual([])
    expect(yield* Queue.size(queue)).toBe(0)
    return { exit, requests }
  }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(15)))

describe("ShellTool scanner permissions", () => {
  const test = isWindows || !Bun.which("sh") ? permissionIt.live.skip : permissionIt.live

  test("declarations reuse approvals while substitutions retain reject/once/always behavior", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const location = yield* Location.Service
        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf *"] })
        const marker = path.join(fixture.active, "marker")
        const approved = yield* runPermissionCommand(
          registry,
          "export SCAN_TEST=hello; unset SCAN_TEST; printf hello > marker",
          marker,
          [],
        )
        expect(approved.requests).toEqual([])
        expect(approved.exit).toMatchObject({
          _tag: "Success",
          value: { status: "completed", metadata: { exit: 0 } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
        expect((yield* saved.list()).map((item) => item.resource)).toEqual(["printf *"])

        yield* Effect.forEach(yield* saved.list(), (item) => saved.remove(item.id))
        const command = 'export SCAN_TEST=$(printf hello); printf %s "$SCAN_TEST" > marker'
        const prompts: Permission.Request[] = []
        for (const reply of ["reject", "once", "always", undefined] as const) {
          yield* Effect.promise(() => fs.rm(marker, { force: true }))
          const result = yield* runPermissionCommand(registry, command, marker, reply ? [reply] : [])
          prompts.push(...result.requests)
          if (reply === "reject") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit))
              expect(
                result.exit.cause.reasons.some(
                  (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError,
                ),
              ).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
            continue
          }
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "completed", metadata: { exit: 0 } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
          if (reply === "once") expect(yield* saved.list()).toEqual([])
        }
        expect(prompts).toHaveLength(3)
        for (const request of prompts) {
          expect(request).toMatchObject({
            action: "shell",
            resources: ["printf hello", 'printf %s "$SCAN_TEST" > marker'],
            save: ["printf *", "printf *"],
          })
        }
        expect((yield* saved.list()).map((item) => item.resource)).toEqual(["printf *"])

        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "printf hello", effect: "deny" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("unanalyzable commands run under allow-all rules", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(registry, "alias p=true; printf hello > marker", marker, [])
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
      }),
    ))

  test("unanalyzable commands are denied when a shell deny rule could be bypassed", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "rm *", effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(registry, "alias p=true; printf hello > marker", marker, [])
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "error",
            error: {
              message: expect.stringContaining(
                "Portable shell scanner cannot analyze command: dynamic-execution. A shell deny rule is configured",
              ),
            },
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("unanalyzable commands ask for the exact command and any directory without saving", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "alias *", effect: "allow" },
              { action: "external_directory", resource: path.join(fixture.outside, "*"), effect: "allow" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = "alias p=true; printf hello > marker"
        const approved = yield* runPermissionCommand(registry, command, marker, ["always"])

        expect(approved.requests).toMatchObject([{ action: "external_directory", resources: ["*"] }])
        expect(approved.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "external_directory", resource: "*", effect: "allow" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const asked = yield* runPermissionCommand(registry, command, marker, ["always"])
        expect(asked.requests).toMatchObject([
          { action: "shell", resources: [command], metadata: { reason: "dynamic-execution" } },
        ])
        expect(asked.requests.map((request) => request.save)).toEqual([undefined])
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
        expect(yield* saved.list()).toEqual([])

        yield* Effect.promise(() => fs.rm(marker))
        const repeat = yield* runPermissionCommand(registry, command, marker, ["reject"])
        expect(repeat.requests).toHaveLength(1)
        expect(Exit.isFailure(repeat.exit)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("pipeline redirect keeps the redirect target visible to exact approval and denial", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const location = yield* Location.Service
        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf hello", "cat"] })
        const marker = path.join(fixture.active, "marker")
        const command = "printf hello | cat > marker"
        const unapprovedRedirect = yield* runPermissionCommand(registry, command, marker, ["reject"])
        expect(unapprovedRedirect.requests).toMatchObject([
          { action: "shell", resources: ["printf hello", "cat > marker"], save: ["printf *", "cat *"] },
        ])
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)

        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["cat > marker"] })
        const exact = yield* runPermissionCommand(registry, command, marker, [])
        expect(exact.requests).toEqual([])
        expect(exact.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf *", "cat *"] })
        yield* Effect.promise(() => fs.rm(marker))
        const broad = yield* runPermissionCommand(registry, command, marker, [])
        expect(broad.requests).toEqual([])
        expect(broad.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "* > marker", effect: "deny" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.requests).toEqual([])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("external-directory rejection stops execution before a workspace marker is written", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "*", effect: "allow" }]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = `cd '${fixture.outside}' && pwd -P && printf reached > '${marker}'`
        for (const reply of ["reject", "once"] as const) {
          const result = yield* runPermissionCommand(registry, command, marker, [reply])
          expect(result.requests).toMatchObject([
            { action: "external_directory", resources: [path.join(fixture.outside, "*")] },
          ])
          if (reply === "reject") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit))
              expect(
                result.exit.cause.reasons.some(
                  (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError,
                ),
              ).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
            continue
          }
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: {
              status: "completed",
              metadata: { exit: 0 },
              content: [{ type: "text", text: `${fixture.outside}\n` }],
            },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
        }
      }),
    ))

  test("a numeric symlink operand still reaches outside without an external-directory prompt", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.symlink(fixture.outside, path.join(fixture.active, "123")))
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "*", effect: "allow" },
              { action: "external_directory", resource: "*", effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(
          registry,
          `cd 123 && pwd -P && printf reached > '${marker}'`,
          marker,
          [],
        )
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "completed",
            metadata: { exit: 0 },
            content: [{ type: "text", text: `${fixture.outside}\n` }],
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
      }),
    ))

  test("a continued directory operand resolves to the destination and enforces external-directory deny", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "*", effect: "allow" },
              { action: "external_directory", resource: path.join(fixture.outside, "*"), effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = `cd ../out\\\nside && pwd -P && printf reached > '${marker}'`
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.requests).toEqual([])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "error",
            error: { message: expect.stringContaining("Permission denied: external_directory") },
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))
})

describe("ShellTool conditional process substitution", () => {
  const test = isWindows || !Bun.which("bash") ? permissionIt.live.skip : permissionIt.live
  test("a nested deny prevents the substitution from running", () =>
    withScanner(
      (registry, directory) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [
                { action: "shell", resource: "*", effect: "allow" },
                { action: "shell", resource: "printf *", effect: "deny" },
              ]
            }),
          )
          const marker = path.join(directory.active, "marker")
          const result = yield* runPermissionCommand(
            registry,
            '[[ -n <(printf reached > marker) ]]; wait "$!"',
            marker,
            [],
          )
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        }),
      "bash",
    ))

  // `wait` on a process substitution's $! needs Bash 4.4; macOS's /bin/bash 3.2 reports it is not a child.
  const bash = Bun.which("bash")
  const waitTest =
    bash &&
    Number(Bun.spawnSync([bash, "-c", "echo $(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] ))"]).stdout.toString()) >=
      404
      ? test
      : permissionIt.live.skip
  for (const reply of ["reject", "always"] as const) {
    ;(reply === "always" ? waitTest : test)(`conditional substitutions respect ${reply}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["wait *"] })
            const marker = path.join(directory.active, "marker")
            // Bash before 4.4, macOS's own, can't wait for a process substitution by its ID: there the marker may come
            // just after the command's end.
            const command = '[[ -n <(printf reached > marker) ]]; wait "$!" || wait'
            const written = Effect.promise(async () => {
              const deadline = Date.now() + 5_000
              const read = () => fs.readFile(marker, "utf8").catch(() => "")
              while ((await read()) === "" && Date.now() < deadline) await Bun.sleep(10)
              return read()
            })
            const result = yield* runPermissionCommand(registry, command, marker, [reply])
            expect(result.requests).toMatchObject([
              {
                action: "shell",
                resources: ["printf reached > marker", 'wait "$!"', "wait"],
                save: ["printf *", "wait *", "wait *"],
              },
            ])
            if (reply === "reject") {
              expect(Exit.isFailure(result.exit)).toBe(true)
              expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
              return
            }
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })
            expect(yield* written).toBe("reached")
            yield* Effect.promise(() => fs.unlink(marker))
            const repeat = yield* runPermissionCommand(registry, command, marker, reply === "always" ? [] : ["reject"])
            expect(repeat.requests).toHaveLength(reply === "always" ? 0 : 1)
            expect(yield* written).toBe(reply === "always" ? "reached" : "")
          }),
        "bash",
      ),
    )
  }
})

describe("ShellTool compound syntax approval compatibility", () => {
  for (const fixture of [
    {
      shell: "zsh",
      command: 'for value ($(printf a)) do printf %s "$value"; done',
      output: "a",
      saved: ["printf *"],
    },
    {
      shell: "bash",
      command: 'printf %s "$(probe() case value in (value) printf hello;; esac; probe)"',
      output: "hello",
      saved: ["printf *", "probe *"],
    },
  ]) {
    const test = isWindows || !Bun.which(fixture.shell) ? permissionIt.live.skip : permissionIt.live
    test(`${fixture.shell}: ${fixture.command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({ projectID: location.project.id, action: "shell", resources: fixture.saved })
            const result = yield* runPermissionCommand(
              registry,
              fixture.command,
              path.join(directory.active, "marker"),
              [],
            )
            expect(result.requests).toEqual([])
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: {
                status: "completed",
                metadata: { exit: 0 },
                content: [{ type: "text", text: fixture.output }],
              },
            })
          }),
        fixture.shell,
      ))
  }
})

describe("ShellTool ordinary shell syntax", () => {
  for (const shell of ["bash", "zsh"]) {
    const test = isWindows || !Bun.which(shell) ? permissionIt.live.skip : permissionIt.live
    for (const fixture of [
      {
        name: "heredoc substitution",
        command: "cat <<EOF\n$(printf hello)\nEOF",
        output: "hello\n",
        saved: ["cat *", "printf *"],
      },
      {
        name: "function and case",
        command: 'greet() { case "$1" in a) printf hello;; *) printf other;; esac; }; greet a',
        output: "hello",
        saved: ["greet *", "printf *"],
      },
      {
        name: "arithmetic statement",
        command: 'count=1; ((count += 1)); printf %s "$count"',
        output: "2",
        saved: ["((count += 1)) *", "printf *"],
      },
    ]) {
      test(`${shell}: ${fixture.name} reuses existing approvals`, () =>
        withScanner(
          (registry, directory) =>
            Effect.gen(function* () {
              const saved = yield* PermissionSaved.Service
              const location = yield* Location.Service
              yield* saved.add({ projectID: location.project.id, action: "shell", resources: fixture.saved })
              const result = yield* runPermissionCommand(
                registry,
                fixture.command,
                path.join(directory.active, "marker"),
                [],
              )
              expect(result.requests).toEqual([])
              expect(result.exit).toMatchObject({
                _tag: "Success",
                value: {
                  status: "completed",
                  metadata: { exit: 0 },
                  content: [{ type: "text", text: fixture.output }],
                },
              })
            }),
          shell,
        ))
    }

    test(`${shell}: a loop body deny prevents execution`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [
                  { action: "shell", resource: "*", effect: "allow" },
                  { action: "shell", resource: "printf *", effect: "deny" },
                ]
              }),
            )
            const marker = path.join(directory.active, "marker")
            const result = yield* runPermissionCommand(
              registry,
              "for value in a; do printf body > marker; done",
              marker,
              [],
            )
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
            })
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
          }),
        shell,
      ))
  }

  const pwsh = process.env.SHELL_SCAN_PWSH ?? Bun.which("pwsh") ?? Bun.which("powershell")
  const test = pwsh ? permissionIt.live : permissionIt.live.skip
  for (const command of [
    'Write-Output "$(Write-Output hello)"',
    "function Show-Value { Write-Output hello }; Show-Value",
    "Write-Output @'\nhello\n'@",
  ]) {
    test(`PowerShell: ordinary syntax reuses approvals: ${command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({
              projectID: location.project.id,
              action: "shell",
              resources: ["Write-Output *", "Show-Value *"],
            })
            const result = yield* runPermissionCommand(registry, command, path.join(directory.active, "marker"), [])
            expect(result.requests).toEqual([])
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })
            if (Exit.isSuccess(result.exit))
              expect(result.exit.value.content?.[0]).toEqual(Expected.text(isWindows ? "hello\r\n" : "hello\n"))
          }),
        pwsh ?? "pwsh",
      ))
  }

  for (const [command, pattern] of [
    ["Write-Output\thello", "Write-Output\t*"],
    ["& 'Write-Output' hello", "& 'Write-Output' *"],
    ["Write-Output `\n  hello", "Write-Output *"],
  ]) {
    test(`PowerShell: always allow covers repeat execution and preserves exact deny: ${command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const marker = path.join(directory.active, "marker")
            const first = yield* runPermissionCommand(registry, command, marker, ["always"])
            expect(first.requests).toMatchObject([{ action: "shell", resources: [command], save: [pattern] }])
            expect(first.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
            const repeat = yield* runPermissionCommand(registry, command, marker, [])
            expect(repeat.requests).toEqual([])
            expect(repeat.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })

            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [{ action: "shell", resource: command, effect: "deny" }]
              }),
            )
            const denied = yield* runPermissionCommand(registry, command, marker, [])
            expect(denied.exit).toMatchObject({
              _tag: "Success",
              value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
            })
          }),
        pwsh ?? "pwsh",
      ))
  }
})

describe("ShellTool", () => {
  it.live(
    "keeps a CodeMode shell result's exit code and output path when the execute output is truncated",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            yield* registry.transform((editor) =>
              editor.update("shell", (tool) => {
                tool.options = { ...tool.options, codemode: true }
              }),
            )
            const cat = yield* writePayload(
              tmp.path,
              "cm-exec-truncated.txt",
              "x".repeat(ShellTool.CODEMODE_MAX_BYTES + 1024),
            )
            const command = `${cat}${isWindows ? "; exit 3" : " && exit 3"}`
            const result = yield* executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-truncated-shell",
                name: "execute",
                input: { code: `return await tools.shell(${JSON.stringify({ command })})` },
              },
            })
            expect(result.status).toBe("completed")
            const toolOutput = yield* ToolOutput.Service
            const truncated = yield* toolOutput.truncate({ content: result.content!, metadata: result.metadata })
            expect(truncated.metadata?.truncated).toBe(true)
            const text = truncated.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
            const shell = JSON.parse(result.output.output)
            expect(shell.truncated).toBe(true)
            expect(shell.fullOutputPath).toEqual(expect.any(String))
            expect(text).toStartWith(
              `{"exitCode":3,"truncated":true,"fullOutputPath":${JSON.stringify(shell.fullOutputPath)},"wallTimeSeconds":${shell.wallTimeSeconds},"output":"`,
            )
          }),
        )
      }),
    { timeout: 30_000 },
  )

  codeModeIt.live("reports truncated on Code Mode shell results for short and cut outputs", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        const overflow =
          Array.from({ length: 22_000 }, (_, i) => `line-${String(i + 1).padStart(5, "0")}-${"a".repeat(44)}`).join(
            "\n",
          ) + "\n"
        const cutCommand = yield* writePayload(tmp.path, "cm-cut.txt", overflow)
        return yield* withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shortOk = yield* runScript(registry, "call-cm-short-ok", {
              code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
            })
            expect(shortOk.status).toBe("completed")
            expect(JSON.parse(shortOk.output.output)).toEqual({
              exitCode: 0,
              truncated: false,
              wallTimeSeconds: expect.any(Number),
              output: "hello",
            })

            const shortFail = yield* runScript(registry, "call-cm-short-fail", {
              code: `return await tools.shell(${JSON.stringify({ command: bodyExitCommand })})`,
            })
            expect(shortFail.status).toBe("completed")
            expect(JSON.parse(shortFail.output.output)).toEqual({
              exitCode: 7,
              truncated: false,
              wallTimeSeconds: expect.any(Number),
              output: "body",
            })

            const cut = yield* runScript(registry, "call-cm-truncated", {
              code: `return await tools.shell(${JSON.stringify({ command: cutCommand })})`,
            })
            expect(cut.status).toBe("completed")
            const parsed = JSON.parse(cut.output.output)
            expect(parsed).toEqual({
              exitCode: 0,
              truncated: true,
              fullOutputPath: expect.any(String),
              wallTimeSeconds: expect.any(Number),
              output: expect.stringContaining(`full output saved to ${parsed.fullOutputPath}]`),
            })
            expect(parsed.output).toStartWith("line-00001-")
            expect(parsed.output.trimEnd()).toEndWith(`line-22000-${"a".repeat(44)}`)
            expect(Buffer.byteLength(parsed.output, "utf-8")).toBeGreaterThan(ShellTool.CODEMODE_MAX_BYTES - 8 * 1024)
            const full = yield* Effect.promise(() => Bun.file(parsed.fullOutputPath).text())
            expect(full.replace(/\r\n/g, "\n")).toBe(overflow)
          }),
        )
      })
    }),
  )

  codeModeIt.live("returns up to 1 MiB untruncated in Code Mode while keeping model-facing content capped", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        const payload =
          Array.from({ length: ToolOutput.MAX_LINES + 500 }, (_, i) => `line-${i + 1}-${"x".repeat(20)}`).join("\n") +
          "\n"
        const command = yield* writePayload(tmp.path, "cm-medium.txt", payload)
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "opencode.json"),
            JSON.stringify({ tool_output: { max_lines: 2, max_bytes: 1_000 } }),
          ),
        )
        return yield* withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const script = yield* runScript(registry, "call-cm-medium", {
              code: `const r = await tools.shell(${JSON.stringify({ command })}); return { truncated: r.truncated, fullOutputPath: r.fullOutputPath, bytes: r.output.replace(/\\r\\n/g, "\\n").length }`,
            })
            expect(script.status).toBe("completed")
            expect(JSON.parse(script.output.output)).toEqual({ truncated: false, bytes: payload.length })

            const direct = yield* executeTool(registry, call({ command }, "call-direct-medium"))
            expect(direct.status).toBe("completed")
            expect(direct.metadata).toMatchObject({ exit: 0, truncated: true })
          }),
        )
      })
    }),
  )

  codeModeIt.live("lets an explicit larger tool_output.max_bytes raise the Code Mode shell cap", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        const payload = "a".repeat(ShellTool.CODEMODE_MAX_BYTES + 4096)
        const command = yield* writePayload(tmp.path, "cm-large.txt", payload)
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "opencode.json"),
            JSON.stringify({ tool_output: { max_bytes: 2 * 1024 * 1024 } }),
          ),
        )
        return yield* withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const script = yield* runScript(registry, "call-cm-large", {
              code: `const r = await tools.shell(${JSON.stringify({ command })}); return { truncated: r.truncated, bytes: r.output.length }`,
            })
            expect(script.status).toBe("completed")
            expect(JSON.parse(script.output.output)).toEqual({ truncated: false, bytes: payload.length })
          }),
        )
      })
    }),
  )

  codeModeIt.live("gives Code Mode shells a timeout that stops the command and no background parameter", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const snapshot = yield* registry.snapshot()
          // Pinned: listed even when the catalog has no room for other tools, with the result contract in the field
          // annotations.
          const pinned = CodeModeCatalog.build(snapshot.codeModeCatalog!).blocks.filter(
            (block) => block._tag === "tool",
          )
          expect(pinned.map(CodeModeCatalog.key)).toEqual(["tool:shell"])
          expect(pinned[0]!.text).toContain("Execute a shell command and return its output.")
          expect(pinned[0]!.text).toContain("A command still running after its timeout is stopped and the call throws.")
          expect(pinned[0]!.text).toContain("timeout?:")
          expect(pinned[0]!.text).toContain(
            "Stops the command and throws after this many milliseconds (default 600000, max 7200000).",
          )
          expect(pinned[0]!.text).not.toContain("background?:")
          expect(pinned[0]!.text).not.toContain("after their timeout move to the background")
          expect(pinned[0]!.text).not.toContain("Background commands return immediately")
          expect(pinned[0]!.text).toContain("truncated: boolean")
          expect(pinned[0]!.text).not.toContain("shellID")
          expect(pinned[0]!.text).toContain("there are no separate stdout or stderr fields")
          expect(pinned[0]!.text).not.toContain("persistent?:")
          expect(pinned[0]!.text).not.toContain(ShellPersistent.wording.marker)
          expect(pinned[0]!.text).not.toContain(ShellPersistent.wording.cleanup)
        }),
      )
    }),
  )

  // openforge: without upstream's trial a command in a script has a time limit too, which moves the script's command on
  // instead of stopping it.
  noCodeModeTimeoutIt.live("gives Code Mode shells the long default and no background parameter", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const snapshot = yield* registry.snapshot()
          const pinned = CodeModeCatalog.build(snapshot.codeModeCatalog!).blocks.filter(
            (block) => block._tag === "tool",
          )
          expect(pinned.map(CodeModeCatalog.key)).toEqual(["tool:shell"])
          expect(pinned[0]!.text).toContain("Execute a shell command and return its output.")
          expect(pinned[0]!.text).toContain("(default 600000)")
          expect(pinned[0]!.text).toContain("Commands still running after their timeout move to the background.")
          expect(pinned[0]!.text).not.toContain("background?:")
          expect(pinned[0]!.text).not.toContain("Background commands return immediately")
          expect(pinned[0]!.text).toContain("truncated: boolean")
          expect(pinned[0]!.text).toContain("A result without shellID is final")
          expect(pinned[0]!.text).toContain("there are no separate stdout or stderr fields")
          expect(pinned[0]!.text).not.toContain("persistent?:")
        }),
      )
    }),
  )

  noCodeModeTimeoutIt.live(
    "runs Code Mode shells with the long default, moving only the script to the background",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const timeouts: number[] = []
            const hooks = yield* PluginHooks.Service
            yield* hooks.register("shell", "create.before", (event) =>
              Effect.sync(() => {
                timeouts.push(event.timeout)
              }),
            )
            const quick = JSON.stringify({ command: bodyExitCommand })
            const long = JSON.stringify({ command: progressOverflowCommand(6, "release") })
            const result = yield* runScript(registry, "call-parallel-long-default", {
              code: `return await Promise.all([tools.shell(${quick}), tools.shell(${long})])`,
              timeout: 300,
            })
            expect(result.output.output).toContain("moved to the background")
            expect((yield* runningShell(progressOverflowCommand(6, "release"))).metadata.callID).toBe(
              "call-parallel-long-default",
            )
            yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
            expect(timeouts).toEqual([600_000, 600_000])
          }),
        )
      }),
  )

  codeModeIt.live("stops a Code Mode shell at its timeout and fails the call with the output so far", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const command = isWindows
            ? "[Console]::Out.Write('partial'); Start-Sleep -Seconds 60"
            : "echo $$ > pid; printf partial; sleep 60"
          const result = yield* runScript(registry, "call-shell-timeout", {
            code: `return await tools.shell({ command: ${JSON.stringify(command)}, timeout: 200 })`,
          })
          expect(result.output).toMatchObject({ error: true })
          expect(result.output.output).toContain(
            `\`${command}\` was stopped at its 0.2-second timeout. If it needs longer, pass a larger timeout (max 7200000).\n\nOutput so far:\npartial`,
          )
          if (isWindows) return
          // The call settles once the command's whole process group has exited.
          const pid = Number(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "pid")).text()))
          expect(pid).toBeGreaterThan(0)
          expect(() => process.kill(-pid, 0)).toThrow()
        }),
      )
    }),
  )

  noCodeModeTimeoutIt.live("runs a Code Mode shell call that passes a timeout", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* runScript(registry, "call-given-timeout", {
            code: `return await tools.shell({ command: ${JSON.stringify(helloCommand)}, timeout: 5000 })`,
          })
          expect(result.status).toBe("completed")
          expect(JSON.parse(result.output.output)).toMatchObject({ exitCode: 0, output: "hello" })
        }),
      )
    }),
  )

  codeModeIt.live("runs a durable Code Mode shell through its plugin hooks", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const events: Array<{ phase: string; id: CallID }> = []
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell") events.push({ phase: `before ${event.codemode}`, id: event.id })
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell" || event.status !== "completed") return
              events.push({ phase: `after ${event.codemode}`, id: event.id })
            }),
          )
          const result = yield* runScript(registry, "call-durable-hooks", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          expect(result.status).toBe("completed")
          expect(JSON.parse(result.output.output)).toMatchObject({ exitCode: 0, output: "hello" })
          // The registry ran the durable call through the same plugin hooks as a direct call, for one call ID.
          expect(events.map((event) => event.phase)).toEqual(["before true", "after true"])
          expect(events[0]!.id).toBe(events[1]!.id)
        }),
      )
    }),
  )

  codeModeIt.live("reports a durable Code Mode shell start failure through execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const failures: Array<{ message: string; cause?: string }> = []
          const workdir = path.join(tmp.path, "missing")
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell" || event.status !== "error") return
              failures.push({
                message: event.error.message,
                ...(event.error.error instanceof Error ? { cause: event.error.error.message } : {}),
              })
            }),
          )
          const result = yield* runScript(registry, "call-durable-start-failure", {
            code: `try { return await tools.shell(${JSON.stringify({ command: helloCommand, workdir })}) } catch (error) { return error.message }`,
          })
          // The program sees the same unwrapped failure a direct call gives the model.
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(`Working directory does not exist: ${workdir}`)
          // A start failure after execute.before still settles through execute.after with the tool's error.
          expect(failures).toEqual([
            {
              message: `Unable to execute command: ${helloCommand}`,
              cause: `Working directory does not exist: ${workdir}`,
            },
          ])
        }),
      )
    }),
  )

  codeModeIt.live("refuses a durable shell call whose input gained a field in a before hook", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell") return
              event.input = { ...(event.input as Record<string, unknown>), count: 1n }
            }),
          )
          const result = yield* runScript(registry, "call-durable-bigint", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          // openforge: refused before the command starts, like a field the program itself made up; upstream drops it.
          expect(result.output.output).toContain("shell did not run: it has no field `count`")
        }),
      )
    }),
  )

  codeModeIt.live("names a durable shell's call on its start and wait spans", () =>
    withTempDir((tmp) => {
      reset()
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          let callID: CallID | undefined
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell") callID = event.id
            }),
          )
          const result = yield* runScript(registry, "call-durable-spans", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          expect(result.status).toBe("completed")
          const id = callID!
          // The shell spans its start and wait create name the call, as a direct call's shell spans do.
          for (const name of ["Shell.create", "Shell.result"] as const) {
            expect(
              spans
                .filter((span) => span.name === name && span.attributes.get("gen_ai.tool.call.id") === id)
                .map((span) => Object.fromEntries(span.attributes)),
            ).toEqual([expect.objectContaining({ "gen_ai.tool.call.id": id })])
          }
        }),
      ).pipe(Effect.withTracer(tracer))
    }),
  )

  codeModeIt.live("keeps a durable Code Mode shell running across a suspend and resumes its output", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          // Prints, then waits for a gate the test opens only after the suspend succeeds: the suspend lands while
          // the command is still running.
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `[Console]::Out.Write('started'); while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('done')`
            : `printf started; while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf done`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))

          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)
          // Suspending detached the call: the command keeps running and cancel was never called.
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
          const running = yield* Shell.Service.use((shell) => shell.get(shellID))
          expect(running.status).toBe("running")

          // A fresh runtime resumes from the saved bytes and reconnects by shell ID, without starting again.
          yield* Effect.promise(() => Bun.write(gate, ""))
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "starteddone" } })
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
          const finished = yield* Shell.Service.use((shell) => shell.get(shellID))
          expect(finished.status).toBe("exited")
        }),
      )
    }),
  )

  codeModeIt.live("reads a durable Code Mode shell's output when it finishes while suspended", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-finished"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          // The command waits for a gate the test creates only after the suspend succeeds.
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('finished')`
            : `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf finished`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell-finished",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)

          // The command exits while the program is suspended; resume still reads its output and exit code.
          yield* Effect.promise(() => Bun.write(gate, ""))
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID))
          expect(exited.status).toBe("exited")
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "finished" } })
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
        }),
      )
    }),
  )

  codeModeIt.live("keeps a suspended Code Mode shell's result past the exited cap until the resume reads it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-retained"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('kept')`
            : `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf kept`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell-retained",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)

          const shell = yield* Shell.Service
          const jobs = yield* Job.Service
          yield* Effect.promise(() => Bun.write(gate, ""))
          expect((yield* shell.wait(shellID)).status).toBe("exited")
          // The job read the result while the call was suspended; that must not let newer completions evict it.
          yield* jobs.wait({ id: shellID })
          yield* runQuietShells(shell)
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "kept" } })
        }),
      )
    }),
  )

  codeModeIt.live("cancels and kills a durable Code Mode shell on a real interrupt", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-interrupt"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = CodeMode.make({ tools: { shell: tool } })
          const program = runtime.program(
            `return await tools.shell(${JSON.stringify({ command: idleCommand })})`,
            undefined,
            {
              runId: "durable-shell-interrupt",
            },
          )
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          yield* Fiber.interrupt(run)
          // A real abort cancels the call once, and the cancel kills the command.
          expect(counters.cancels).toBe(1)
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("stops a durable Code Mode shell interrupted right after its spawn", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const durable = durablePhases(info.execute)
          if (durable === undefined) throw new Error("shell is not registered as a durable tool")
          const spawned = yield* Deferred.make<string>()
          const release = yield* Deferred.make<void>()
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-spawn-abort"),
            // Holds start inside its uninterruptible region after the spawn, so the abort lands as that region ends.
            progress: (update) =>
              Deferred.succeed(spawned, String(update.shellID)).pipe(Effect.andThen(Deferred.await(release))),
            tool: noToolCalls,
          }
          const start = yield* durable
            .start({ command: idleCommand }, context)
            .pipe(Effect.forkScoped({ startImmediately: true }))
          const shellID = ID.make(yield* Deferred.await(spawned))
          start.interruptUnsafe()
          yield* Deferred.succeed(release, undefined)
          expect(Exit.hasInterrupts(yield* Fiber.await(start))).toBe(true)
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("stops a durable Code Mode shell whose start fails after its spawn", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const durable = durablePhases(info.execute)
          if (durable === undefined) throw new Error("shell is not registered as a durable tool")
          let shellID: ID | undefined
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-start-fails"),
            progress: (update) =>
              Effect.suspend(() => {
                shellID = ID.make(String(update.shellID))
                return Effect.die(new Error("progress failed"))
              }),
            tool: noToolCalls,
          }
          const exit = yield* durable.start({ command: idleCommand }, context).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          const shell = yield* Shell.Service
          const stopped = yield* shell.wait(shellID!).pipe(Effect.timeout("5 seconds"))
          expect(stopped.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("stops a durable Code Mode shell an unawaited call leaves behind", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const spawned = yield* Deferred.make<string>()
          const release = yield* Deferred.make<void>()
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-unawaited"),
            progress: (update) =>
              Deferred.succeed(spawned, String(update.shellID)).pipe(Effect.andThen(Deferred.await(release))),
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const runtime = CodeMode.make({
            tools: {
              shell: durableShell(info, context, counters),
              // Ends the program only once the unawaited shell call has spawned, so the abort lands after it.
              hold: Tool.make({
                description: "Waits for the shell to spawn",
                input: Schema.Struct({}),
                execute: () => Deferred.await(spawned),
              }),
            },
          })
          const program = runtime.program(
            `tools.shell(${JSON.stringify({ command: idleCommand })}); await tools.hold(); return "done"`,
            undefined,
            { runId: "durable-shell-unawaited" },
          )
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(spawned))
          yield* Deferred.succeed(release, undefined)
          // The program never awaited the call, so ending it interrupts the start: the command must not outlive it.
          expect(yield* Fiber.join(run)).toMatchObject({ ok: true })
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("moves only the script to the background at the script's timeout", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const timeouts: number[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("shell", "create.before", (event) =>
            Effect.sync(() => {
              timeouts.push(event.timeout)
            }),
          )
          const bus = yield* Bus.Service
          const notice = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          // 0 means the default, and a timeout above the maximum is capped.
          const quick = JSON.stringify({ command: bodyExitCommand, timeout: 0 })
          const long = JSON.stringify({ command: progressOverflowCommand(6, "release"), timeout: 9_000_000 })
          const result = yield* runScript(registry, "call-parallel-shells", {
            code: `return await Promise.all([tools.shell(${quick}), tools.shell(${long})])`,
            timeout: 300,
          }).pipe(Effect.timeout("5 seconds"))
          expect(result.status).toBe("completed")
          const jobID = String(result.metadata?.jobID)
          expect(result.output.output).toContain(jobID)
          const running = yield* runningShell(progressOverflowCommand(6, "release"))
          // A script's shell names the execute call, the one clients have in the transcript.
          expect(running.metadata.callID).toBe("call-parallel-shells")
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          // The shell finished inside the script, so the script's result holds its final output.
          const payload = (yield* Fiber.join(notice)).valueOrUndefined?.data.item.payload
          expect(payload).toMatchObject({
            text: expect.stringMatching(
              /\{"exitCode":0,"truncated":false,"wallTimeSeconds":[\d.]+,"output":"xxxxxx"\}\]/,
            ),
            metadata: { source: "codemode", jobID, state: "completed" },
          })
          expect(timeouts).toEqual([600_000, 7_200_000])
        }),
      )
    }),
  )

  codeModeIt.live("moves only the script to the background when the user backgrounds the session", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const notice = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const command = progressOverflowCommand(6, "release")
          const script = yield* runScript(registry, "call-user-background", {
            code: `return await tools.shell(${JSON.stringify({ command })})`,
            timeout: 60_000,
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* runningShell(command)
          const moved = yield* jobs.backgroundAll({ sessionID })
          expect(moved.map((job) => job.type)).toEqual(["codemode"])
          const result = yield* Fiber.join(script)
          const jobID = String(result.metadata?.jobID)
          expect(result.output.output).toContain(
            `Script ${jobID} is still running after 1 minute and moved to the background.`,
          )
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          // The script got the shell's real result, not a "moved to the background" stand-in.
          const payload = (yield* Fiber.join(notice)).valueOrUndefined?.data.item.payload
          expect(payload).toMatchObject({
            text: expect.stringMatching(
              /\{"exitCode":0,"truncated":false,"wallTimeSeconds":[\d.]+,"output":"xxxxxx"\}/,
            ),
            metadata: { source: "codemode", jobID, state: "completed" },
          })
        }),
      )
    }),
  )

  codeModeIt.live("runs a multi-line command from an input block exactly, in a script and in an automation", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const text = ['echo "$HOME" `date` ${x} C:\\temp', "EOF", "  last"].join("\n")
          // A heredoc inside the block needs a different tag than the block's own.
          const command = isWindows ? ["[Console]::Out.Write(@'", text, "'@)"] : ["cat <<'TXT'", text, "TXT"]
          const script = [
            "// @input: cmd <<'END'",
            ...command,
            "END",
            "return (await tools.shell({ command: inputs.cmd })).output",
          ].join("\n")
          // Input blocks are a full Code Mode feature, which needs the session's services.
          const services = yield* CodeModeTool.services
          const result = yield* executeTool(
            registry,
            {
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call", id: "call-block-shell", name: "execute", input: { code: script } },
            },
            { mode: { full: true, agents: false }, services },
          )
          expect(result.status).toBe("completed")
          expect(result.output.output.trimEnd()).toBe(text)
          const automation = yield* registry.check({
            code: script,
            tools: ["shell"],
            bindings: {},
            mode: { full: true, agents: false },
            services,
            policy: Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]),
            limits: { timeoutMs: 30_000, maxOutputBytes: 32 * 1024 },
            context: {
              sessionID,
              ...toolIdentity,
              progress: () => Effect.void,
              automation: { id: Automation.ID.make("aut_shell_block") },
            },
          })
          expect(automation).toMatchObject({ ok: true, value: result.output.output })
        }),
      )
    }),
  )

  productionIt.live(
    "registers and returns real successful output from the active Location",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const definitions = yield* toolDefinitions(registry)
            const definition = definitions.find((tool) => tool.name === "shell")
            expect(definition?.description).toStartWith("Execute a shell command and return its output.")
            expect(definition?.description).not.toContain(ShellPersistent.wording.cleanup)
            expect(definition?.inputSchema).not.toHaveProperty("properties.timeout.maximum")
            expect(definition?.inputSchema).not.toHaveProperty("properties.persistent")
            // Code Mode receives the declared output schema, including the command output text and truncation flag.
            expect(definition?.outputSchema).toHaveProperty("properties.output")
            expect(definition?.outputSchema).toHaveProperty("properties.truncated.type", "boolean")
            expect(definition?.outputSchema?.required).toContain("truncated")
            expect(
              (yield* toolDefinitions(registry, [{ action: "shell", resource: "*", effect: "deny" }])).map(
                (tool) => tool.name,
              ),
            ).not.toContain("shell")

            const settled = yield* executeTool(registry, call({ command: helloCommand }))
            expect(settled.status).toBe("completed")
            expect(settled.metadata).toMatchObject({ exit: 0, truncated: false })
            expect(settled.content).toEqual([{ type: "text", text: "hello" }])
            expect(assertions).toMatchObject([
              {
                sessionID,
                action: "shell",
                resources: isWindows
                  ? ["[Console]::Out.Write('hello')", "Start-Sleep -Milliseconds 100"]
                  : [helloCommand],
                agent: toolIdentity.agent,
                source: { type: "tool", messageID: toolIdentity.messageID, id: "call-shell" },
              },
            ])
            expect(assertions[0]?.save).toEqual(isWindows ? ["[Console]::Out.Write(*", "Start-Sleep *"] : ["printf *"])
          }),
        )
      }),
    { timeout: 30_000 },
  )

  productionIt.live(
    "uses the session environment instead of the server environment",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({
              sessionID,
              variables: { OPENCODE_SESSION_ENV_TEST: "from-session" },
            })
            const command = isWindows
              ? "[Console]::Out.Write($env:OPENCODE_SESSION_ENV_TEST)"
              : 'printf %s "$OPENCODE_SESSION_ENV_TEST"'

            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            expect(settled.content?.[0]).toEqual({ type: "text", text: "from-session" })
          }),
        )
      }),
    { timeout: 30_000 },
  )

  productionIt.live(
    "identifies agent shell commands without inheriting a stale session ID",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({
              sessionID,
              variables: { AGENT: "0", OPENCODE: "0", AI_AGENT: "", OPENCODE_SESSION_ID: "stale" },
            })
            const command = isWindows
              ? '[Console]::Out.Write("$env:AGENT|$env:OPENCODE|$env:AI_AGENT|$env:OPENCODE_SESSION_ID")'
              : 'printf %s "$AGENT|$OPENCODE|$AI_AGENT|$OPENCODE_SESSION_ID"'
            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            expect(settled.content?.[0]).toEqual({ type: "text", text: `1|1|opencode|${sessionID}` })
          }),
        )
      }),
    { timeout: 30_000 },
  )

  /** The variables of `openforge cpp` that a command has, as it writes them to `file`: the tool's result hides the token. */
  const cppVariables = (file: string) =>
    isWindows
      ? `[IO.File]::WriteAllText("${file.replaceAll("\\", "/")}", "$env:OPENFORGE_CPP_URL|$env:OPENFORGE_CPP_TOKEN")`
      : `printf %s "$OPENFORGE_CPP_URL|$OPENFORGE_CPP_TOKEN" > '${file}'`

  inspectIt.live(
    "gives a chat's command the service's inspection address and a token of that chat, for admin while it runs",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const inspect = yield* PacerInspect.Service
            const sessions = yield* Session.Service
            // A chat's own variables don't replace them.
            yield* sessions.environment({
              sessionID,
              variables: { OPENFORGE_CPP_URL: "http://elsewhere", OPENFORGE_CPP_TOKEN: "stale" },
            })
            const file = path.join(tmp.path, "variables")
            const settled = yield* executeTool(
              registry,
              call({
                command: `${cppVariables(file)}; ${isWindows ? "Start-Sleep 30" : "sleep 30"}`,
                background: true,
              }),
            )
            const [url, token = ""] = yield* Effect.promise(async () => {
              while (!(await fs.readFile(file, "utf8").catch(() => "")).includes("|")) await Bun.sleep(20)
              return (await fs.readFile(file, "utf8")).split("|")
            })
            expect(url).toBe(inspectURL)
            expect(inspect.caller(token)).toEqual({ sessionID, running: true })

            const shell = yield* Shell.Service
            const shellID = ID.make(String(settled.metadata?.shellID))
            yield* shell.stop(shellID)
            yield* shell.wait(shellID)
            yield* Effect.promise(async () => {
              while (inspect.caller(token)?.running) await Bun.sleep(20)
            })
            expect(inspect.caller(token)).toEqual({ sessionID, running: false })
          }),
        )
      }),
    { timeout: 30_000 },
  )

  inspectIt.live(
    "counts a command that never started as ended",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const inspect = yield* PacerInspect.Service
            const given = spyOn(inspect, "command")
            yield* Effect.addFinalizer(() => Effect.sync(() => given.mockRestore()))
            const tokens = () =>
              given.mock.results.map((result) => (result.value as PacerInspect.Command).env.OPENFORGE_CPP_TOKEN ?? "")

            denyAction = "shell"
            const refused = yield* executeTool(registry, call({ command: helloCommand }, "call-refused"))
            expect(refused.status).toBe("error")
            expect(tokens().map((token) => inspect.caller(token))).toEqual([{ sessionID, running: false }])

            // Its folder goes between the approval and the start.
            reset()
            const gone = path.join(tmp.path, "gone")
            yield* Effect.promise(() => fs.mkdir(gone))
            afterPermission = () => Effect.promise(() => fs.rm(gone, { recursive: true, force: true }))
            const failed = yield* executeTool(registry, call({ command: helloCommand, workdir: gone }, "call-gone"))
            expect(failed.status).toBe("error")
            expect(tokens().map((token) => inspect.caller(token))).toEqual([
              { sessionID, running: false },
              { sessionID, running: false },
            ])
          }).pipe(Effect.scoped),
        )
      }),
    { timeout: 30_000 },
  )

  inspectIt.live(
    "never shows a command's token in a tool's result",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const show = isWindows
              ? "Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value }"
              : "env; echo end=$OPENFORGE_CPP_TOKEN.; exit 3"
            const settled = yield* executeTool(registry, call({ command: show }))
            const all = JSON.stringify(settled)
            expect(all).toContain(`OPENFORGE_CPP_TOKEN=${PacerInspect.HIDDEN}`)
            expect(all).toContain(`OPENFORGE_CPP_URL=${inspectURL}`)
            expect(all).not.toContain(PacerInspect.PREFIX_OF_TOKENS)
          }),
        )
      }),
    { timeout: 30_000 },
  )

  productionIt.live("appends the ripgrep directory to PATH", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const command = isWindows ? "[Console]::Out.Write($env:PATH)" : 'printf %s "$PATH"'
          const settled = yield* executeTool(registry, call({ command }))

          expect(settled.status).toBe("completed")
          const part = settled.content?.[0]
          expect(part?.type === "text" ? part.text.split(path.delimiter).at(-1) : undefined).toBe(ripgrepDirectory)
        }),
      )
    }),
  )

  // A POSIX shell without a PATH has a default one of its own.
  if (!isWindows)
    productionIt.live("finds the system's commands where a chat's own variables have no PATH", () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({ sessionID, variables: { MINE: "1" } })
            const settled = yield* executeTool(registry, call({ command: 'sleep 0 && printf %s "found-$MINE"' }))

            expect(settled.content?.[0]).toEqual({ type: "text", text: "found-1" })
          }),
        )
      }),
    )

  productionIt.live(
    "preserves an outer AI_AGENT marker in agent shell commands",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            yield* sessions.environment({ sessionID, variables: { AI_AGENT: "outer-agent" } })
            const command = isWindows ? "[Console]::Out.Write($env:AI_AGENT)" : 'printf %s "$AI_AGENT"'
            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            expect(settled.content?.[0]).toEqual({ type: "text", text: "outer-agent" })
          }),
        )
      }),
    { timeout: 30_000 },
  )

  it.live("resolves a relative workdir from the active Location", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.promise(() => fs.mkdir(path.join(tmp.path, "src"))).pipe(
        Effect.andThen(
          withSession(tmp.path, (registry) => executeTool(registry, call({ command: cwdCommand, workdir: "src" }))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() =>
            expect(settled.content?.[0]).toMatchObject(
              Expected.text(expect.stringContaining(realpathSync(path.join(tmp.path, "src")))),
            ),
          ),
        ),
      )
    }),
  )

  it.live("reports a missing workdir", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        executeTool(registry, call({ command: cwdCommand, workdir: "missing" })),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.sync(() =>
            expect(settled).toEqual({
              status: "error",
              error: {
                type: "unknown",
                message: `Working directory does not exist: ${path.join(tmp.path, "missing")}`,
              },
            }),
          ),
        ),
      )
    }),
  )

  it.live(
    "permissions compound commands separately",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(registry, call({ command: "printf one && printf two" }, "call-compound")),
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(assertions).toHaveLength(1)
              expect(assertions[0]).toMatchObject({
                resources: ["printf one", "printf two"],
                save: ["printf *", "printf *"],
              })
            }),
          ),
        )
      }),
    { timeout: 30_000 },
  )

  it.live(
    "captures stderr-only and mixed stdout/stderr output",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const stderr = yield* executeTool(registry, call({ command: stderrCommand }, "call-stderr"))
            expect(stderr.metadata).toMatchObject({ exit: 0, truncated: false })
            expect(stderr.content?.[0]).toEqual({ type: "text", text: "stderr only" })

            const mixed = yield* executeTool(registry, call({ command: mixedOutputCommand }, "call-mixed"))
            expect(mixed.metadata).toMatchObject({ exit: 0, truncated: false })
            const output = mixed.content?.[0]?.type === "text" ? mixed.content[0].text : ""
            expect(output).toContain("stdout")
            expect(output).toContain("stderr")
          }),
        )
      }),
    { timeout: 30_000 },
  )

  it.live("rejects a workdir that stops being a directory during approval", () =>
    withTempDir((tmp) => {
      reset()
      const workdir = path.join(tmp.path, "src")
      afterPermission = (input) =>
        input.action === "shell"
          ? Effect.promise(async () => {
              await fs.rm(workdir, { recursive: true })
              await fs.writeFile(workdir, "not a directory")
            }).pipe(Effect.orDie)
          : Effect.void
      return Effect.promise(() => fs.mkdir(workdir)).pipe(
        Effect.andThen(
          withSession(tmp.path, (registry) => executeTool(registry, call({ command: cwdCommand, workdir: "src" }))),
        ),
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled).toMatchObject({
              status: "error",
              error: { message: `Working directory is not a directory: ${workdir}` },
            })
            expect(assertions.map((input) => input.action)).toEqual(["shell"])
          }),
        ),
      )
    }),
  )

  it.live(
    "deduplicates external directory approvals across workdir and directory-change commands",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) => {
          const command = isWindows
            ? `Set-Location -LiteralPath '${outside.path}'; (Get-Location).Path`
            : `cd '${outside.path}' && pwd`
          return withSession(active.path, (registry) =>
            Effect.forEach([{ command }, { command, workdir: outside.path }], (input) =>
              Effect.gen(function* () {
                reset()
                const settled = yield* executeTool(registry, call(input, "call-external-cd"))
                expect(settled).toMatchObject({ status: "completed" })
                expect(assertions.map((item) => item.action)).toEqual(["external_directory", "shell"])
                expect(assertions[0]).toMatchObject({
                  resources: [path.join(realpathSync(outside.path), "*").replaceAll("\\", "/")],
                  sessionID,
                  agent: toolIdentity.agent,
                  source: { type: "tool", messageID: toolIdentity.messageID, id: "call-external-cd" },
                })
              }),
            ),
          )
        },
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ),
    { timeout: 30_000 },
  )

  it.live("approves an expanded external home directory", () =>
    withTempDir((tmp) => {
      reset()
      const command = isWindows ? "Set-Location $HOME; (Get-Location).Path" : "cd ~ && pwd"
      return withSession(tmp.path, (registry) => executeTool(registry, call({ command }, "call-external-home"))).pipe(
        Effect.andThen(
          Effect.sync(() => {
            expect(assertions.map((item) => item.action)).toEqual(["external_directory", "shell"])
            expect(assertions[0]?.resources[0]).toStartWith(Global.Path.home.replaceAll("\\", "/"))
          }),
        ),
      )
    }),
  )

  it.live(
    "does not execute after external-directory or shell denial",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) =>
          Effect.gen(function* () {
            reset()
            denyAction = "external_directory"
            yield* withSession(active.path, (registry) =>
              executeTool(registry, call({ command: cwdCommand, workdir: outside.path })),
            )
            expect(assertions.map((item) => item.action)).toEqual(["external_directory"])

            reset()
            denyAction = "shell"
            yield* withSession(active.path, (registry) => executeTool(registry, call({ command: cwdCommand })))
            expect(assertions.map((item) => item.action)).toEqual(["shell"])
          }),
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ),
    { timeout: 30_000 },
  )

  it.live("asks for malformed syntax across channels without partial execution", () =>
    Effect.gen(function* () {
      if (isWindows) return
      for (const channel of ["local", "dev", "latest"] as const) {
        const channelSupervisor = makeLocationNode({
          name: `test/shell-plugins-${channel}`,
          layer: Layer.effectDiscard(
            registerToolPlugin(ShellTool.Plugin, {
              app: { name: "opencode", version: "test", channel },
            }),
          ),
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
            RipgrepBinary.node,
            ShellSelect.node,
            SessionContinuity.node,
            Bus.node,
            node,
          ],
        })
        yield* withTempDir((tmp) =>
          Effect.gen(function* () {
            reset()
            denyAction = "shell"
            const command = 'printf hello > marker\necho "'
            const settled = yield* withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const selection = yield* ShellSelect.Service
                yield* selection.transform((editor) => editor.configure("sh"))
                return yield* executeTool(registry, call({ command }, `call-channel-${channel}`))
              }),
            )
            expect(settled).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("Permission denied: shell") },
            })
            expect(assertions).toMatchObject([
              { action: "external_directory", resources: ["*"], save: undefined },
              { action: "shell", resources: [command], save: undefined, metadata: { reason: "unterminated-quote" } },
            ])
            expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "marker")).exists())).toBe(false)
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(channelSupervisor)]),
            ),
          ),
        )
      }
    }),
  )

  for (const shell of ["sh", "zsh"]) {
    const test = isWindows || !Bun.which(shell) ? it.live.skip : it.live
    test(
      `preserves arithmetic and directory permissions in ${shell}`,
      () =>
        withTempDir((tmp) =>
          Effect.gen(function* () {
            reset()
            yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "one", "two"), { recursive: true }))
            yield* withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const selection = yield* ShellSelect.Service
                yield* selection.transform((editor) => editor.configure(shell))
                for (const [command, output] of [
                  ["echo $((1 + 1))", "2\n"],
                  ["cd ~ && pwd", `${realpathSync(Global.Path.home)}\n`],
                  ["cd one&&cd two&&pwd", `${path.join(tmp.path, "one", "two")}\n`],
                ]) {
                  const settled = yield* executeTool(registry, call({ command }, `call-parity-${command}`))
                  expect(settled.status).toBe("completed")
                  expect(settled.metadata).toMatchObject({ exit: 0 })
                  expect(settled.content?.[0]).toMatchObject({ type: "text", text: output })
                }
              }),
            )
            expect(assertions.map((item) => item.action)).toEqual(["shell", "external_directory", "shell", "shell"])
            expect(assertions[1]?.resources).toEqual([path.join(realpathSync(Global.Path.home), "*")])
            expect(assertions[0]).toMatchObject({ resources: ["echo $((1 + 1))"], save: ["echo *"] })
            expect(assertions[2]).toMatchObject({ resources: ["pwd"], save: ["pwd *"] })
            expect(assertions[3]).toMatchObject({ resources: ["pwd"], save: ["pwd *"] })
          }),
        ),
      { timeout: 30_000 },
    )
  }

  parity.live("keeps non-zero exits useful", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        executeTool(registry, call({ command: bodyExitCommand }, "call-nonzero")),
      ).pipe(
        Effect.andThen((settled) =>
          Effect.sync(() => {
            expect(settled.status).toBe("completed")
            expect(settled.metadata).toMatchObject({ exit: 7, truncated: false })
            expect(settled.content).toEqual([
              { type: "text", text: "body" },
              { type: "text", text: "Exit code: 7" },
            ])
          }),
        ),
      )
    }),
  )

  it.live(
    "puts the exit status after the truncation marker when overflowing output fails",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(
            registry,
            call(
              { command: `${overflowCommand(ToolOutput.MAX_BYTES + 1024)}${isWindows ? "; exit 3" : " && exit 3"}` },
              "call-overflow-nonzero",
            ),
          ),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.metadata).toMatchObject({
                exit: 3,
                truncated: true,
              })
              expect(settled.output).toEqual({
                output: expect.stringContaining(`full output saved to ${settled.output.fullOutputPath}]`),
                truncated: true,
                fullOutputPath: expect.any(String),
                exitCode: 3,
                wallTimeSeconds: expect.any(Number),
              })
              expect(settled.content).toEqual([
                Expected.text(
                  expect.stringMatching(
                    /^output-start[^]*\n\n\[part of line 1 of 1 cut \(1 KB\); full output saved to [^\]]+\]\n\n[^]*output-end$/,
                  ),
                ),
                { type: "text", text: "Exit code: 3" },
              ])
            }),
          ),
        )
      }),
    { timeout: 30_000 },
  )

  it.live("moves a foreground timeout to the background and delivers its original process result once", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const notices = yield* Queue.unbounded<unknown>()
          yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runForEach((event) => Queue.offer(notices, event.data.item.payload)),
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(6, "release"), timeout: 10 }, "call-auto-background"),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          const info = yield* shell.get(id)
          expect(result.status).toBe("completed")
          expect(info.pid).toBeGreaterThan(0)
          expect(result.metadata).toMatchObject({
            status: "running",
            shellID: id,
            pid: info.pid,
            truncated: false,
          })
          expect(result.output).toEqual({
            shellID: id,
            pid: info.pid,
            truncated: false,
            fullOutputPath: info.file,
            exitCode: null,
            output: expect.any(String),
            wallTimeSeconds: expect.any(Number),
          })
          expect(result.output.wallTimeSeconds).toBeGreaterThanOrEqual(0.01)
          expect(result.metadata).not.toHaveProperty("timeout")
          expect(result.content?.[0]).toEqual({
            type: "text",
            text: `Command moved to the background (shell ID: ${id}).\nPID: ${info.pid} (\`kill ${info.pid}\` stops it and every process it started)\nOutput is streaming to: ${info.file}\n\nThe command did not finish within its timeout of 0.01 seconds and was moved to the background. Do not start another copy while it is running.`,
          })
          expect(info.status).toBe("running")
          expect((yield* shell.list()).map((item) => item.id)).toEqual([id])

          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          const finished = yield* shell.wait(id)
          expect(finished).toMatchObject({
            status: "exited",
            exit: 0,
            pid: info.pid,
          })
          expect(yield* Queue.take(notices)).toMatchObject({
            text: expect.stringContaining("xxxxxx"),
            metadata: {
              source: "shell",
              shellID: id,
              state: "completed",
              exit: 0,
            },
          })
          expect(yield* Queue.size(notices)).toBe(0)
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("returns a fast foreground result directly", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: helloCommand, timeout: 10_000 }))
          expect(result.metadata).toMatchObject({ status: "completed", exit: 0 })
          expect(result.content).toEqual([{ type: "text", text: "hello" }])
          const jobs = yield* Job.Service
          expect(yield* jobs.runningBackground).toEqual([])
        }),
      )
    }),
  )

  it.live("preserves a timeout-promoted command's eventual failure", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: `${progressOverflowCommand(0, "release")}; exit 7`, timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          const shell = yield* Shell.Service
          expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 7 })
          expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
            text: expect.stringContaining("Exit code: 7"),
            metadata: { source: "shell", shellID: id, state: "completed", exit: 7 },
          })
        }),
      )
    }),
  )

  // Upstream caps it at 10 minutes; here a message moves a command that runs long, and agents wait long on purpose.
  it.live("takes a foreground shell timeout past 10 minutes as it is", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const timeouts: number[] = []
          yield* hooks.register("shell", "create.before", (event) =>
            Effect.sync(() => void timeouts.push(event.timeout)),
          )
          yield* executeTool(registry, call({ command: "echo ok", timeout: 3_600_000 }))
          expect(timeouts).toEqual([3_600_000])
        }),
      )
    }),
  )

  it.effect("treats a foreground timeout of zero as the default timeout", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const running = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), timeout: 0 }, "call-zero-timeout"),
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          // The wait starts only after the command spawns, so keep advancing the clock until the call returns. Until it
          // runs, the clock keeps pace with real time: a jump of minutes would outrun the runner's start, a real process
          // with a 10 s limit, on a busy machine ("the runner … did not start", 20 Dec 2026 on the 5090).
          const shells = yield* Shell.Service
          const result = yield* Fiber.join(running).pipe(
            Effect.raceFirst(
              Effect.forever(
                Effect.promise(() => Bun.sleep(20)).pipe(
                  Effect.andThen(shells.list()),
                  Effect.flatMap((list) => TestClock.adjust(list.length > 0 ? "2 minutes" : "20 millis")),
                ),
              ),
            ),
          )
          expect(result.content?.[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining("did not finish within its timeout of 120 seconds"),
          })
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          expect((yield* shell.get(id)).status).toBe("running")
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 0 })
        }),
      )
    }),
  )

  // What a command held for an hour of the test's clock was told, while it seems to compute without a word.
  const toldWhileComputing = (
    directory: string,
    input: Omit<typeof ShellTool.Input.Type, "command">,
    options: { readonly move?: boolean; readonly end?: boolean } = {},
  ) =>
    withSession(directory, (registry) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const shells = yield* Shell.Service
        const jobs = yield* Job.Service
        const notices: { readonly text: string; readonly metadata?: Record<string, unknown> }[] = []
        yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
          Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
          Stream.runForEach((event) => Effect.sync(() => notices.push(event.data.item.payload as (typeof notices)[0]))),
          Effect.forkScoped({ startImmediately: true }),
        )
        let looks = 0
        const running = yield* executeTool(
          registry,
          call({ command: progressOverflowCommand(0, "release"), ...input }, "call-computing"),
        ).pipe(
          Effect.provideService(ShellRunaway.Usage, async () => ({ processor: looks++ * 30_000, written: 0 })),
          Effect.forkScoped({ startImmediately: true }),
        )
        while ((yield* shells.list()).length === 0) {
          yield* Effect.promise(() => Bun.sleep(20))
          yield* TestClock.adjust("20 millis")
        }
        const [info] = yield* shells.list()
        if (!info) throw new Error("the command ended")
        if (options.move) {
          while ((yield* jobs.background(info.id)) === undefined) yield* Effect.promise(() => Bun.sleep(20))
        }
        const release = Effect.promise(() => Bun.write(path.join(directory, "release"), ""))
        let kept: unknown
        for (let step = 0; step < 130; step++) {
          if (step === 6) {
            kept = (yield* jobs.runningBackground).map((job) => "overran" in job)
            if (options.end) yield* release.pipe(Effect.andThen(shells.wait(info.id)))
          }
          yield* TestClock.adjust("30 seconds")
          yield* Effect.promise(() => Bun.sleep(5))
        }
        yield* Fiber.join(running)
        yield* release
        yield* shells.wait(info.id)
        while (!notices.some((notice) => notice.metadata?.state === "completed"))
          yield* Effect.promise(() => Bun.sleep(20))
        return { info, looks, kept, told: notices.filter((notice) => notice.metadata?.source === "shell.runaway") }
      }),
    )

  if (process.platform === "linux") {
    it.effect("tells the chat once that a command its limit moved computes on in silence", () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          reset()
          const { info, kept, told } = yield* toldWhileComputing(tmp.path, { timeout: 60_000 })
          // So that a service after a restart goes on watching it.
          expect(kept).toEqual([true])
          expect(told).toHaveLength(1)
          expect(told[0]?.metadata).toEqual({ source: "shell.runaway", shellID: info.id })
          expect(told[0]?.text).toBe(
            [
              `This command of yours ran past its time limit and went on in the background (shell ID: ${info.id}, PID: ${info.pid}). In the last 5 minutes it has used 5 minutes of processor time and written nothing, to no file or pipe either, so it may be stuck.`,
              `If it is, or you no longer need it, stop it: \`kill ${info.pid}\` ends it and every process it started. If it is meant to compute this long, leave it. You are told only once.`,
              `Command: ${info.command}`,
            ].join("\n\n"),
          )
        }),
      ),
    )
  }

  it.effect("doesn't tell a chat again after a restart", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, () =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const shell = yield* Shell.Service
          const jobs = yield* Job.Service
          const sessions = yield* Session.Service
          const continuity = yield* SessionContinuity.Service
          const told: unknown[] = []
          yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.runForEach((event) => Effect.sync(() => told.push(event.data.item.payload))),
            Effect.forkScoped({ startImmediately: true }),
          )
          const info = yield* shell.create({ command: progressOverflowCommand(0, "release") })
          for (const processor of [30_000, 60_000]) {
            let looks = 0
            const scope = yield* Scope.make()
            yield* ShellTool.reattach({
              shell,
              continuity,
              scope,
              // A service after a restart has no job of the command yet.
              jobs: { ...jobs, get: () => Effect.succeed(undefined) },
              sessions,
              sessionID,
              info,
              overran: true,
            }).pipe(
              Effect.provideService(ShellRunaway.Usage, async () => ({ processor: looks++ * processor, written: 0 })),
            )
            for (let step = 0; step < 15; step++) {
              yield* TestClock.adjust("30 seconds")
              yield* Effect.promise(() => Bun.sleep(5))
            }
            expect(looks).toBe(11)
            expect(told).toMatchObject([{ metadata: { source: "shell.runaway", shellID: info.id } }])
            yield* Scope.close(scope, Exit.void)
          }
          yield* shell.stop(info.id)
        }),
      )
    }),
  )

  it.effect("doesn't watch a command the call put in the background", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        reset()
        const asked = yield* toldWhileComputing(tmp.path, { background: true })
        expect(asked).toMatchObject({ looks: 0, kept: [false], told: [] })
      }),
    ),
  )

  it.effect("doesn't watch a command that was moved to the background before its limit", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        reset()
        const moved = yield* toldWhileComputing(tmp.path, { timeout: 60_000 }, { move: true })
        expect(moved).toMatchObject({ looks: 0, kept: [false], told: [] })
      }),
    ),
  )

  it.effect("tells nothing of a command that has ended", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        reset()
        expect((yield* toldWhileComputing(tmp.path, { timeout: 60_000 }, { end: true })).told).toEqual([])
      }),
    ),
  )

  it.live("still cancels a timeout-promoted shell through its existing job handle", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          expect((yield* shell.get(id)).status).toBe("running")
          const jobs = yield* Job.Service
          expect(yield* jobs.cancel(id)).toMatchObject({ id, status: "cancelled" })
          // Cancelling stops the command and keeps it, output file included.
          expect((yield* shell.wait(id)).status).toBe("killed")
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  forgetfulIt.live("a file whose path the chat was given stays; one told in full goes", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const run = (id: string, input: Parameters<typeof call>[0]) =>
            Effect.gen(function* () {
              let file = ""
              const result = yield* executeTool(registry, {
                ...call(input, id),
                progress: (update) =>
                  shell.get(ID.make(String(update.shellID))).pipe(
                    Effect.map((info) => void (file = info.file)),
                    Effect.ignore,
                  ),
              })
              return { file, named: JSON.stringify(result).includes(file) }
            })
          const told = yield* run("call-told", { command: "printf told; exit 1" })
          const cut = yield* run("call-cut", { command: "seq 1 5000" })
          const background = yield* run("call-background", { command: "printf later", background: true })
          expect([told.named, cut.named, background.named]).toEqual([false, true, true])

          yield* runQuietShells(shell)
          yield* runQuietShells(shell)
          expect([existsSync(told.file), existsSync(cut.file), existsSync(background.file)]).toEqual([
            false,
            true,
            true,
          ])
        }),
      )
    }),
  )

  it.live("60 calls that end together each get their result", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const results = yield* Effect.forEach(
            Array.from({ length: 60 }, (_, i) => i),
            (i) => executeTool(registry, call({ command: `sleep 0.5; printf n${i}` }, `call-burst-${i}`)),
            { concurrency: "unbounded" },
          )
          expect(
            results.map((result) => (result.status === "completed" ? result.output?.output : result.error)),
          ).toEqual(results.map((_, i) => `n${i}`))
        }),
      )
    }),
  )

  it.live("still emits a cancelled notice for non-worker sessions torn down via Job.cancelSession", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          yield* jobs.cancelSession(sessionID)
          expect((yield* shell.wait(id)).status).toBe("killed")
          const notice = yield* Fiber.join(admitted)
          expect(notice._tag).toBe("Some")
          if (notice._tag !== "Some" || notice.value.data.item.type !== "synthetic") return
          expect(notice.value.data.item.payload.text).toContain("Cancelled")
          expect(notice.value.data.item.payload.metadata).toMatchObject({ shellID: id, state: "cancelled" })
        }),
      )
    }),
  )

  it.live("suppresses background cancel notices for worker sessions torn down via Job.cancelSession", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => CodeModeAgents.openWorker(sessionID)),
            () => Effect.sync(() => CodeModeAgents.releaseWorker(sessionID)),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const sessions = yield* Session.Service
          yield* jobs.cancelSession(sessionID)
          expect((yield* shell.wait(id)).status).toBe("killed")
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          expect(yield* jobs.pendingBackground).toEqual([])
          expect(yield* sessions.inbox(sessionID)).toEqual([])
        }),
      )
    }),
  )

  // Runs a program the way an automation does: no model, and the automation named on each tool call.
  const runAutomationCode = (registry: Interface, code: string) =>
    Effect.gen(function* () {
      yield* registry.transform((editor) =>
        editor.update("shell", (tool) => {
          tool.options = { ...tool.options, codemode: true }
        }),
      )
      return yield* registry.check({
        code,
        tools: ["shell"],
        bindings: {},
        policy: Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]),
        limits: { timeoutMs: 30_000, maxOutputBytes: 32 * 1024 },
        context: {
          sessionID,
          ...toolIdentity,
          progress: () => Effect.void,
          automation: { id: Automation.ID.make("aut_shell_test") },
        },
      })
    })

  subagentJoinIt.live("rejects a persistent shell started inside an automation without starting it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* runAutomationCode(
            registry,
            `try { await tools.shell({ command: ${JSON.stringify(idleCommand)}, persistent: true }); return "finished" }
             catch (error) { return error.message }`,
          )
          expect(result).toMatchObject({ ok: true })
          expect(String(result.ok ? result.value : result.error)).toContain(
            "Persistent shells cannot be started inside automations.",
          )
          const shell = yield* Shell.Service
          expect(yield* shell.list()).toEqual([])
          const jobs = yield* Job.Service
          expect(yield* jobs.backgroundJobs).toEqual([])
        }),
      )
    }),
  )

  it.live("stops an automation's command at its timeout and fails the call", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* runAutomationCode(
            registry,
            `try { await tools.shell({ command: ${JSON.stringify(idleCommand)}, timeout: 50 }); return "finished" }
             catch (error) { return error.message }`,
          )
          expect(result).toMatchObject({
            ok: true,
            value: expect.stringContaining(
              `\`${idleCommand}\` was stopped at its 0.05-second timeout. If it needs longer, pass a larger timeout.\n\n`,
            ),
          })
          const shell = yield* Shell.Service
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("keeps an automation's command out of reach of the session's move to the background", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const command = JSON.stringify(progressOverflowCommand(0, "release"))
          const running = yield* runAutomationCode(
            registry,
            `return await tools.shell({ command: ${command}, timeout: 10000 })`,
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          const shell = yield* Shell.Service
          const [started] = yield* shell
            .list()
            .pipe(
              Effect.repeat({ until: (shells) => shells.length > 0, schedule: Schedule.spaced("10 millis") }),
              Effect.timeout("10 seconds"),
            )
          const jobs = yield* Job.Service
          expect(yield* jobs.backgroundAll({ sessionID })).toEqual([])
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect(yield* Fiber.join(running)).toMatchObject({ ok: true, value: { exitCode: 0 } })
          // A finished job stays listed, so this proves the command never had one for the session to take.
          expect(yield* jobs.get(started!.id)).toBeUndefined()
        }),
      )
    }),
  )

  parity.live("uses configured line limits", () =>
    withTempDir((tmp) => {
      reset()
      return Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            path.join(tmp.path, "opencode.json"),
            JSON.stringify({ tool_output: { max_lines: 2, max_bytes: 1_000 } }),
          ),
        )
        const settled = yield* withSession(tmp.path, (registry) =>
          executeTool(registry, call({ command: lineOverflowCommand }, "call-line-overflow")),
        )
        expect(settled.metadata).toMatchObject({ exit: 0, truncated: true })
        const content = settled.content?.[0]
        if (!content || content.type !== "text") throw new Error("Expected text content")
        // Windows shells emit CRLF; the assertion targets line limits, not line endings.
        expect(content.text.replaceAll("\r\n", "\n")).toMatch(
          /^one\n\n\[line 2 of 3 cut \(\d+ bytes\); full output saved to [^\]]+\]\n\nthree$/,
        )
      })
    }),
  )
  ;(isWindows ? it.live.skip : it.live)(
    "asks the configured admission service, naming the chat and project, and ends as it refuses",
    () =>
      withTempDir((tmp) => {
        reset()
        return Effect.gen(function* () {
          const socket = path.join(tmp.path, "admission.sock")
          const fake = yield* Effect.acquireRelease(
            Effect.promise(() =>
              service(socket, {
                onAsk: (asked) => asked.reply({ op: "refused", job: 1, code: 75, why: "it would not fit" }),
              }),
            ),
            (fake) => Effect.promise(() => fake[Symbol.asyncDispose]()),
          )
          yield* Effect.promise(() =>
            Bun.write(path.join(tmp.path, "opencode.json"), JSON.stringify({ admission: { socket } })),
          )
          const settled = yield* withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: "printf ran" }, "call-admission")),
          )
          expect(settled.metadata).toMatchObject({ exit: 75 })
          const content = settled.content?.[0]
          if (!content || content.type !== "text") throw new Error("Expected text content")
          expect(content.text).toContain("[refused by admission (exit 75): it would not fit]")
          expect(content.text).not.toContain("ran")
          const asked = fake.heard[0] as { ask: Record<string, unknown> }
          // The board's names: the chat's title, and the project's name, its folder's while it has none of its own.
          expect(asked.ask).toMatchObject({
            cwd: tmp.path,
            session: sessionID,
            chat: "shell test",
            project: path.basename(tmp.path),
            lock: "auto",
            place: "later",
            say: true,
          })
          // The shell and the script as the agent gave them, before any sandbox; zsh adds its options before `-c`.
          expect((asked.ask.cmd as string[]).slice(-2)).toEqual(["-c", "printf ran"])
        }).pipe(Effect.scoped)
      }),
  )
  ;(process.platform === "linux" ? it.live : it.live.skip)(
    "gives a command the limits the config sets for commands",
    () =>
      withTempDir((tmp) => {
        reset()
        return Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(path.join(tmp.path, "opencode.json"), JSON.stringify({ command_limits: { priority: "idle" } })),
          )
          // The scheduling policy, field 41 of its stat: 5 is the idle class.
          const settled = yield* withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: "cut -d' ' -f41 /proc/self/stat" }, "call-limits")),
          )
          expect(settled.metadata).toMatchObject({ exit: 0 })
          const content = settled.content?.[0]
          if (!content || content.type !== "text") throw new Error("Expected text content")
          expect(content.text.trim().split("\n")[0]).toBe("5")
        }).pipe(Effect.scoped)
      }),
  )
  ;(isWindows ? it.live.skip : it.live)(
    "names each command's track as the config's template makes it, and its agent",
    () =>
      withTempDir((tmp) => {
        reset()
        return Effect.gen(function* () {
          const socket = path.join(tmp.path, "admission.sock")
          const fake = yield* Effect.acquireRelease(
            Effect.promise(() =>
              service(socket, {
                onAsk: (asked) => asked.reply({ op: "refused", job: 1, code: 75, why: "not now" }),
              }),
            ),
            (fake) => Effect.promise(() => fake[Symbol.asyncDispose]()),
          )
          yield* Effect.promise(() =>
            Bun.write(
              path.join(tmp.path, "opencode.json"),
              JSON.stringify({ admission: { socket, track: "qf: {chat}" } }),
            ),
          )
          yield* withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: "printf ran" }, "call-admission-track")),
          )
          const asked = fake.heard[0] as { ask: Record<string, unknown> }
          expect(asked.ask).toMatchObject({ chat: "shell test", track: "qf: shell test", agent: toolIdentity.agent })
          // It has no parent: the chat at the top of its tree is itself.
          expect(asked.ask.top).toBe(asked.ask.session)
          // The chat is inside no task: the ask names none.
          expect(asked.ask.task).toBeUndefined()
        }).pipe(Effect.scoped)
      }),
  )

  // The workspace's spec `docs/specs/command-path.md`.
  describe("a project's own tools", () => {
    const posix = isWindows ? it.live.skip : it.live
    const install = (file: string, says: string) => {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `#!/bin/sh\necho "${says}"\n`, { mode: 0o755 })
    }
    const setting = (directory: string, command_path?: string[]) =>
      writeFileSync(path.join(directory, "opencode.json"), JSON.stringify(command_path ? { command_path } : {}))
    const said = (result: { readonly content?: ReadonlyArray<Content> }) => {
      const part = result.content?.[0]
      return part?.type === "text" ? part.text : ""
    }
    const agent = (registry: Interface, input: typeof ShellTool.Input.Type) =>
      executeTool(registry, call(input, `call-${crypto.randomUUID()}`)).pipe(Effect.map(said))
    const has = "command -v own-tool >/dev/null && own-tool || echo none"

    posix("come first for an agent's commands once the project names them, and without the setting nothing does", () =>
      withTempDir((tmp) => {
        reset()
        install(path.join(tmp.path, "bin", "own-tool"), "own")
        // One that hides the system's.
        install(path.join(tmp.path, "bin", "uname"), "own uname")
        setting(tmp.path)
        return Effect.gen(function* () {
          const before = yield* withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              expect(yield* agent(registry, { command: has })).toStartWith("none\n")
              expect(yield* agent(registry, { command: "echo $PATH" })).not.toContain(tmp.path)
              return yield* toolDefinitions(registry)
            }),
          )
          setting(tmp.path, ["bin", "../bin", "gone"])
          yield* withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              expect(yield* agent(registry, { command: "own-tool; uname" })).toStartWith("own\nown uname\n")
              // Inside a shell the command starts, and from another folder.
              expect(yield* agent(registry, { command: "cd / && sh -c uname" })).toStartWith("own uname\n")
              // What the model reads of the tools is the same, so a running chat keeps its start.
              expect(yield* toolDefinitions(registry)).toEqual(before)
            }),
          )
        })
      }),
    )

    posix("come first for a background command and a helper's too, and not for the person's", () =>
      withTempDir((tmp) => {
        reset()
        install(path.join(tmp.path, "bin", "own-tool"), "own")
        setting(tmp.path, ["bin"])
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = yield* executeTool(
              registry,
              call({ command: has, background: true }, "call-own-background"),
            )
            const id = ID.make((started.metadata as { shellID: string }).shellID)
            expect((yield* shell.result(yield* shell.get(id))).capture?.output).toBe("own\n")
            const helper = yield* executeTool(registry, {
              ...call({ command: has }, "call-own-helper"),
              agent: Agent.ID.make("general"),
            })
            expect(said(helper)).toStartWith("own\n")
            // As a `!` command and the shell API start one: without an agent.
            const typed = yield* shell.create({ command: has, metadata: { sessionID } })
            expect((yield* shell.result(typed)).capture?.output).toBe("none\n")
          }),
        )
      }),
    )

    posix("come first for a Code Mode program's command", () =>
      withTempDir((tmp) => {
        reset()
        install(path.join(tmp.path, "bin", "own-tool"), "own")
        setting(tmp.path, ["bin"])
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            yield* registry.transform((editor) =>
              editor.update("shell", (tool) => {
                tool.options = { ...tool.options, codemode: true }
              }),
            )
            const result = yield* executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-own-codemode",
                name: "execute",
                input: { code: `return (await tools.shell(${JSON.stringify({ command: has })})).output` },
              },
            })
            expect(said(result)).toStartWith("own")
          }),
        )
      }),
    )

    posix("a login shell an agent starts has the PATH its start files set, another shell keeps the project's", () =>
      withTempDir((tmp) => {
        reset()
        install(path.join(tmp.path, "bin", "own-tool"), "own")
        setting(tmp.path, ["bin"])
        writeFileSync(path.join(tmp.path, ".profile"), "PATH=/usr/bin:/bin\n")
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            expect(yield* agent(registry, { command: `HOME='${tmp.path}' sh -lc '${has}'` })).toStartWith("none\n")
            expect(yield* agent(registry, { command: `sh -c '${has}'` })).toStartWith("own\n")
          }),
        )
      }),
    )
    ;(process.platform === "linux" && Bun.which("pgrep") ? it.live : it.live.skip)(
      "openforge's pgrep stays before the project's, which it runs",
      () =>
        withTempDir((tmp) => {
          reset()
          install(path.join(tmp.path, "bin", "pgrep"), "own pgrep")
          setting(tmp.path, ["bin"])
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const [first, second] = (yield* agent(registry, { command: "echo $PATH" })).split(":")
              expect(first).toEndWith("process-tools")
              expect(second).toBe(path.join(tmp.path, "bin"))
              expect(yield* agent(registry, { command: "pgrep -f x" })).toStartWith("own pgrep\n")
            }),
          )
        }),
    )

    posix("a command finds the commands' own file of this openforge, and the project's own openforge before it", () =>
      withTempDir((tmp) => {
        reset()
        const release = path.join(realpathSync(tmp.path), "releases", "0.0.2")
        const own = { file: path.join(release, "commands", "openforge"), program: path.join(release, "openforge") }
        install(own.program, "the service's")
        mkdirSync(path.join(tmp.path, "bin"))
        symlinkSync(own.program, path.join(tmp.path, "bin", "openforge"))
        setting(tmp.path, ["bin"])
        return Effect.gen(function* () {
          yield* withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              // The own file is made while the service runs: until it is there, whole, the program itself runs.
              expect(yield* agent(registry, { command: "openforge" })).toStartWith("the service's\n")
              install(own.file, "half")
              expect(yield* agent(registry, { command: "openforge" })).toStartWith("the service's\n")
              install(own.file, "the commands'")
              const { atime, mtime } = statSync(own.program)
              utimesSync(own.file, atime, mtime)
              expect(yield* agent(registry, { command: "openforge; sh -c openforge" })).toStartWith(
                "the commands'\nthe commands'\n",
              )
              unlinkSync(path.join(tmp.path, "bin", "openforge"))
              install(path.join(tmp.path, "bin", "openforge"), "the project's")
              expect(yield* agent(registry, { command: "openforge" })).toStartWith("the project's\n")
            }),
          )
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(nodes, [
              ...replacements,
              PluginSupervisor.node.replace(shellPluginSupervisor),
              ShellProgram.node.replace(ShellProgram.configured(own)),
            ]).pipe(Layer.provide(noFlagOverrides)),
          ),
        )
      }),
    )

    posix("each checkout of the project uses its own, one of another repository the project's", () =>
      withTempDir((tmp) => {
        reset()
        const side = path.join(tmp.path, "worktrees", "side")
        const other = path.join(tmp.path, "repos", "other")
        return Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await initGit(tmp.path)
            install(path.join(tmp.path, "bin", "own-tool"), "main")
            setting(tmp.path, ["bin"])
            await git(tmp.path, "add", ".")
            await git(tmp.path, "commit", "-m", "first")
            await git(tmp.path, "worktree", "add", "-q", "-b", "side", side)
            install(path.join(side, "bin", "own-tool"), "side")
            await initGit(other)
            install(path.join(other, "bin", "own-tool"), "other")
          })
          yield* withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              expect(yield* agent(registry, { command: "own-tool" })).toStartWith("main\n")
              expect(yield* agent(registry, { command: "own-tool", workdir: side })).toStartWith("side\n")
              expect(yield* agent(registry, { command: "own-tool", workdir: other })).toStartWith("main\n")
            }),
          )
          // Chats whose own folder is the worktree, and the other repository inside the project.
          yield* withSession(side, (registry) =>
            Effect.gen(function* () {
              expect(yield* agent(registry, { command: "own-tool" })).toStartWith("side\n")
            }),
          )
          yield* withSession(other, (registry) =>
            Effect.gen(function* () {
              expect(yield* agent(registry, { command: "own-tool" })).toStartWith("main\n")
            }),
          )
        })
      }),
    )
  })

  const truncatedText = (tmp: string, contents: string | Uint8Array, callID: string) =>
    Effect.gen(function* () {
      const file = path.join(tmp, `${callID}.txt`)
      yield* Effect.promise(() => Bun.write(file, contents))
      const settled = yield* withSession(tmp, (registry) =>
        executeTool(registry, call({ command: catCommand(file) }, callID)),
      )
      expect(settled.metadata).toMatchObject({ exit: 0, truncated: true })
      const content = settled.content?.[0]
      if (!content || content.type !== "text") throw new Error("Expected text content")
      return content.text
    })

  it.live("keeps whole lines at both ends so the truncation note counts only whole lines", () =>
    withTempDir((tmp) => {
      reset()
      const lines = Array.from({ length: 10 }, (_, index) => `${index + 1}`.padEnd(10 * 1024, "x"))
      return truncatedText(tmp.path, lines.join("\n") + "\n", "call-long-lines").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith(`${lines[0]}\n${lines[1]}\n\n[lines 3-8 of 10 cut (60 KB); full output saved to `)
            expect(text).toEndWith(`]\n\n${lines[8]}\n${lines[9]}`)
          }),
        ),
      )
    }),
  )

  it.live("keeps the start and end of a single long line", () =>
    withTempDir((tmp) => {
      reset()
      return truncatedText(tmp.path, "head\n" + "x".repeat(200 * 1024), "call-long-line").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith(
              `head\n${"x".repeat(ToolOutput.MAX_BYTES / 2 - 5)}\n\n[part of line 2 of 2 cut (150 KB); `,
            )
            expect(text).toEndWith(`]\n\n${"x".repeat(ToolOutput.MAX_BYTES / 2)}`)
          }),
        ),
      )
    }),
  )

  it.live("cuts both ends on whole UTF-8 characters", () =>
    withTempDir((tmp) => {
      reset()
      // Each euro sign straddles a cut: the start ends on its first byte, the end starts on its last two.
      const contents = "a".repeat(ToolOutput.MAX_BYTES / 2 - 1) + "€b€" + "c".repeat(ToolOutput.MAX_BYTES / 2 - 2)
      return truncatedText(tmp.path, contents, "call-utf8-cut").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith(
              "a".repeat(ToolOutput.MAX_BYTES / 2 - 1) + "\n\n[part of line 1 of 1 cut (7 bytes); ",
            )
            expect(text).toEndWith("]\n\n" + "c".repeat(ToolOutput.MAX_BYTES / 2 - 2))
          }),
        ),
      )
    }),
  )

  it.live("numbers lines exactly when the line limit truncates", () =>
    withTempDir((tmp) => {
      reset()
      const lines = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`)
      return truncatedText(tmp.path, lines.join("\n") + "\n", "call-many-lines").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith("line 1\n")
            expect(text).toContain("line 1000\n\n[lines 1001-1500 of 2500 cut (5 KB); full output saved to ")
            expect(text).toEndWith("]\n\nline 1501\n" + lines.slice(1501).join("\n"))
          }),
        ),
      )
    }),
  )

  it.live(
    "reports the shell ID for a running command",
    () =>
      withTempDir((tmp) => {
        reset()
        const release = "shell-progress-release"
        const releasePath = path.join(tmp.path, release)
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const observed = yield* Deferred.make<string>()
            yield* executeTool(registry, {
              ...call({ command: progressOverflowCommand(ToolOutput.MAX_BYTES + 1024, release) }, "call-progress"),
              progress: (update) =>
                Effect.gen(function* () {
                  if (typeof update.shellID !== "string") return
                  yield* Deferred.succeed(observed, update.shellID)
                  yield* Effect.promise(() => fs.writeFile(releasePath, ""))
                }),
            })

            expect(yield* Deferred.await(observed)).toMatch(/^sh_/)
          }).pipe(Effect.ensuring(Effect.promise(() => fs.writeFile(releasePath, "")).pipe(Effect.ignore))),
        )
      }),
    { timeout: 30_000 },
  )

  it.live(
    "reports shell ID progress once",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const updates: Metadata[] = []
            yield* executeTool(registry, {
              ...call({ command: helloCommand }, "call-shell-id-progress"),
              progress: (update) => Effect.sync(() => updates.push(update)),
            })
            expect(updates).toHaveLength(1)
            expect(updates[0]?.shellID).toMatch(/^sh_/)
          }),
        )
      }),
    { timeout: 30_000 },
  )

  it.live("names the tool call and background on the spans of the shell it starts", () =>
    withTempDir((tmp) => {
      reset()
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          yield* executeTool(registry, call({ command: bodyExitCommand }, "call-traced"))
          yield* executeTool(registry, call({ command: helloCommand, background: true }, "call-traced-background"))
        }),
      ).pipe(
        Effect.withTracer(tracer),
        Effect.andThen(
          Effect.sync(() => {
            const attributes = (name: string, callID: string) =>
              spans
                .filter((span) => span.name === name && span.attributes.get("gen_ai.tool.call.id") === callID)
                .map((span) => Object.fromEntries(span.attributes))
            expect(attributes("Shell.create", "call-traced")).toEqual([
              expect.objectContaining({ "session.id": sessionID, "opencode.shell.command": bodyExitCommand }),
            ])
            expect(attributes("Shell.create", "call-traced")[0]).not.toHaveProperty("opencode.shell.background")
            expect(attributes("Shell.result", "call-traced")).toEqual([
              expect.objectContaining({ "session.id": sessionID, "process.exit.code": 7 }),
            ])
            expect(attributes("Shell.create", "call-traced-background")).toEqual([
              expect.objectContaining({ "session.id": sessionID, "opencode.shell.background": true }),
            ])
          }),
        ),
      )
    }),
  )

  parity.live("returns the shell id and PID for a background command", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const settled = yield* executeTool(registry, call({ command: idleCommand, timeout: 50, background: true }))
          const shellID = typeof settled.metadata?.shellID === "string" ? settled.metadata.shellID : undefined
          expect(settled.metadata).toMatchObject({ truncated: false })
          expect(shellID).toStartWith("sh_")

          const shell = yield* Shell.Service
          if (!shellID) return
          const id = ID.make(shellID)
          const info = yield* shell.get(id)
          expect(info.pid).toBeGreaterThan(0)
          expect(settled.metadata).toMatchObject({ pid: info.pid })
          expect(settled.output).toMatchObject({ shellID, pid: info.pid })
          expect(settled.content).toEqual([
            {
              type: "text",
              text: `Command moved to the background (shell ID: ${shellID}).\nPID: ${info.pid} (\`kill ${info.pid}\` stops it and every process it started)\nOutput is streaming to: ${info.file}`,
            },
            {
              type: "text",
              text: "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes.",
            },
          ])
          expect((yield* shell.list()).map((info) => info.id)).toContain(id)
          const timedOut = yield* shell.wait(id)
          expect(timedOut.status).toBe("timeout")
          // The timeout keeps its status but still records how the killed process exited.
          expect(timedOut.exit !== undefined || timedOut.signal !== undefined).toBe(true)
          if (!isWindows) expect(timedOut).toMatchObject({ signal: "SIGTERM" })
          expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
            text: expect.stringMatching(
              new RegExp(
                `\\nCommand timed out after 0\\.05 seconds\\. If it needs longer and isn't waiting for input, rerun with a larger timeout\\.\\nExit code: ${timedOutExit}\\n</background-result>$`,
              ),
            ),
            description: idleCommand,
            metadata: {
              source: "shell",
              shellID,
              state: "completed",
              timeout: true,
              truncated: false,
            },
          })
        }),
      )
    }),
  )

  it.live("preserves a background command's non-zero exit", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const settled = yield* executeTool(
            registry,
            call({ command: bodyExitCommand, background: true }, "call-background-nonzero"),
          )
          const shellID = settled.metadata?.shellID
          expect(typeof shellID).toBe("string")
          expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
            text: `<background-result kind="shell" id="${shellID}" state="completed" command="${bodyExitCommand}">\nbody\n\nExit code: 7\n</background-result>`,
            description: bodyExitCommand,
            metadata: {
              source: "shell",
              jobID: shellID,
              shellID,
              state: "completed",
              exit: 7,
              truncated: false,
            },
          })
        }),
      )
    }),
  )

  // A shell's exit code is its last command's, so `check | tail` ends with 0 whatever the check did (`ShellPipe`).
  describe("a failure the last pipe hides", () => {
    const live = isWindows || !Bun.which("bash") ? it.live.skip : it.live
    const command = "sh ./check.sh | cat"
    const note = "Exit code: 0, but `sh check.sh` in the pipe ended with 3."

    const withCheck = <A, E, R>(
      shell: string,
      body: (registry: Interface, script: (text: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
    ) =>
      withTempDir((tmp) => {
        reset()
        const script = (text: string) => Effect.promise(() => fs.writeFile(path.join(tmp.path, "check.sh"), text))
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const selection = yield* ShellSelect.Service
            yield* selection.transform((editor) => editor.configure(shell))
            yield* script("echo body; exit 3")
            return yield* body(registry, script)
          }),
        )
      })

    live("is told with the result, whose exit code stays the shell's", () =>
      withCheck("bash", (registry, script) =>
        Effect.gen(function* () {
          const settled = yield* executeTool(registry, call({ command }))
          expect(settled.content).toEqual([
            { type: "text", text: "body\n" },
            { type: "text", text: note },
          ])
          expect(settled.metadata).toMatchObject({ exit: 0 })
          expect(settled.output).toMatchObject({ exitCode: 0, pipeNote: note, output: "body\n" })

          yield* script("echo body")
          const passed = yield* executeTool(registry, call({ command }, "call-passed"))
          expect(passed.content).toEqual([{ type: "text", text: "body\n" }])
          expect(passed.output).not.toHaveProperty("pipeNote")
        }),
      ),
    )

    live("is told when a background command ends, under the command as it was given", () =>
      withCheck("bash", (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const settled = yield* executeTool(registry, call({ command, background: true }, "call-hidden-background"))
          expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
            text: `<background-result kind="shell" id="${settled.metadata?.shellID}" state="completed" command="${command}">\nbody\n\n\n${note}\n</background-result>`,
          })
        }),
      ),
    )

    live("is not looked for in a shell that can't tell", () =>
      withCheck("sh", (registry) =>
        Effect.gen(function* () {
          const settled = yield* executeTool(registry, call({ command }))
          expect(settled.content).toEqual([{ type: "text", text: "body\n" }])
        }),
      ),
    )
  })

  it.live("persists a silent command that finishes before backgrounding", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const persisted = yield* Deferred.make<readonly Job.Background[]>()
          yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
            event.data.sessionID === sessionID && event.data.item.type === "synthetic"
              ? jobs.pendingBackground.pipe(
                  Effect.flatMap((background) => Deferred.succeed(persisted, background)),
                  Effect.asVoid,
                )
              : Effect.void,
          )
          const settled = yield* executeTool(registry, {
            ...call({ command: "exit 7", background: true }, "call-background-silent-nonzero"),
            // The command can finish while its initial progress update is being published.
            progress: (update) =>
              typeof update.shellID === "string"
                ? shell.wait(ID.make(update.shellID)).pipe(Effect.orDie, Effect.asVoid)
                : Effect.void,
          })

          expect(yield* Deferred.await(persisted)).toMatchObject([
            {
              id: settled.metadata?.shellID,
              status: "completed",
              output: "(no output)\n\nExit code: 7",
            },
          ])
        }),
      )
    }),
  )

  it.live(
    "updates and clears a running shell timeout",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const timed = yield* executeTool(
              registry,
              call({ command: idleCommand, background: true }, "call-updated-timeout"),
            )
            const timedID = timed.metadata?.shellID
            expect(typeof timedID).toBe("string")
            if (typeof timedID !== "string") return
            const timedShellID = ID.make(timedID)
            yield* shell.timeout(timedShellID, 50)
            expect((yield* shell.wait(timedShellID)).status).toBe("timeout")

            // The deadline a clear takes away, as the runner holds it: one the test never reaches, so the clear comes
            // before it however long the start takes (a deadline 50 ms on passed before the clear on the busy 5090,
            // 20 Dec 2026).
            const cleared = yield* executeTool(
              registry,
              call({ command: idleCommand, timeout: 600_000, background: true }, "call-cleared-timeout"),
            )
            const clearedID = cleared.metadata?.shellID
            expect(typeof clearedID).toBe("string")
            if (typeof clearedID !== "string") return
            const clearedShellID = ID.make(clearedID)
            const runner = yield* runnerOf
            const held = () =>
              runner.list.pipe(Effect.map((commands) => commands.find((command) => command.id === clearedID)?.deadline))
            expect(yield* held()).toBeGreaterThan(Date.now())
            yield* shell.timeout(clearedShellID, 0)
            expect(yield* held()).toBeNull()
            expect((yield* shell.get(clearedShellID)).status).toBe("running")
            yield* shell.remove(clearedShellID)
          }),
        )
      }),
    { timeout: 30_000 },
  )

  const signalTest = isWindows ? it.live.skip : it.live
  signalTest(
    "escalates a shell timeout when the ready process ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const ready = yield* Deferred.make<void>()
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            watch(tmp.path, (_event, filename) => {
              if (filename === "ready") Deferred.doneUnsafe(ready, Exit.void)
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        )
        yield* withSession(tmp.path, () =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            yield* Effect.acquireUseRelease(
              // Arm the timeout only after the child announces that SIGTERM is ignored.
              shell.create({
                shell: "/bin/sh",
                command: "trap '' TERM; : > ready; while :; do sleep 60; done",
                timeout: 0,
              }),
              (info) =>
                Effect.gen(function* () {
                  yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
                  yield* shell.timeout(info.id, 1)
                  // Completion must reap the process, not only mark the command as timed out.
                  expect(yield* shell.wait(info.id).pipe(Effect.timeout("10 seconds"))).toMatchObject({
                    status: "timeout",
                    signal: "SIGKILL",
                  })
                  const pid = info.pid
                  if (pid === undefined) throw new Error("Expected shell PID")
                  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
                }),
              (info) =>
                Effect.try(() => {
                  if (info.pid !== undefined) process.kill(-info.pid, "SIGKILL")
                }).pipe(
                  Effect.catch(() => Effect.void),
                  Effect.andThen(shell.remove(info.id)),
                ),
            )
          }),
        )
      }),
    { timeout: 30_000 },
  )

  it.live("words the status as an exit code", () =>
    Effect.sync(() => {
      expect(ShellResult.notice({ exit: 0 })).toBeUndefined()
      expect(ShellResult.notice({ exit: 7 })).toBe("Exit code: 7")
      expect(ShellResult.notice({ exit: 143 })).toBe("Exit code: 143")
      expect(ShellResult.notice({ signal: "SIGTERM" })).toBe("Exit code: 143 (SIGTERM)")
      expect(ShellResult.notice({ signal: "SIGKILL" })).toBe("Exit code: 137 (SIGKILL)")
      expect(ShellResult.notice({ signal: "SIGNOPE" })).toBe("Exit code: unknown")
      expect(ShellResult.notice({ signal: "SIGTERM", timeout: true }, 120_000)).toBe(
        "Command timed out after 120 seconds. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: 143 (SIGTERM)",
      )
      expect(ShellResult.notice({ timeout: true })).toBe(
        "Command timed out. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: unknown",
      )
    }),
  )

  if (!isWindows) {
    it.live("settles a shell terminated by an external signal", () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const settled = yield* executeTool(
              registry,
              call({ command: idleCommand, background: true }, "call-external-signal"),
            )
            const shellID = settled.metadata?.shellID
            expect(typeof shellID).toBe("string")
            if (typeof shellID !== "string") return
            const id = ID.make(shellID)
            const info = yield* shell.get(id)
            expect(typeof info.pid).toBe("number")
            if (info.pid === undefined) return

            process.kill(-info.pid, "SIGTERM")
            const result = yield* shell.wait(id).pipe(Effect.timeoutOption(Duration.seconds(1)))
            expect(result._tag).toBe("Some")
            if (result._tag === "Some") expect(result.value).toMatchObject({ status: "exited", signal: "SIGTERM" })
            expect((yield* shell.list()).map((item) => item.id)).not.toContain(id)
          }),
        )
      }),
    )

    // A model stops a background command with `kill <PID>`, the PID its result reports: the command's other processes,
    // such as the rest of a pipeline, end with it instead of running on orphaned.
    it.live(
      "kill of the reported PID ends a background pipeline's other processes",
      () =>
        withTempDir((tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({ command: "sleep 60 | sleep 61", background: true }, "call-kill-pipeline"),
              )
              const pid = settled.metadata?.pid
              expect(typeof pid).toBe("number")
              if (typeof pid !== "number") return
              yield* Effect.addFinalizer(() => Effect.sync(() => signalGroup(pid, "SIGKILL")))
              // Both sides of the pipeline have started.
              yield* Effect.promise(() => until(() => groupMembers(pid) >= 3))

              process.kill(pid, "SIGTERM")
              yield* Effect.promise(() => until(() => !signalGroup(pid, 0), 5_000))
              expect(signalGroup(pid, 0)).toBe(false)
              // The result says so.
              expect(settled.content?.[0]).toMatchObject({ text: expect.stringContaining(`kill ${pid}`) })
            }),
          )
        }),
      { timeout: 30_000 },
    )

    // Agents put `timeout` before nearly every long command, and it makes a process group of its own.
    it.live(
      "kill of the reported PID ends what `timeout` started in a background command",
      () =>
        withTempDir((tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(
                registry,
                call({ command: script(tmp.path), background: true }, "call-kill-timeout"),
              )
              const pid = settled.metadata?.pid
              if (typeof pid !== "number") throw new Error("the command has no number")
              const { inner, apart } = yield* Effect.promise(() => started(tmp.path))
              yield* Effect.addFinalizer(() => Effect.sync(() => sweep(inner, apart)))
              process.kill(pid, "SIGTERM")
              expect(yield* Effect.promise(() => ends(inner))).toBe(true)
              expect(alive(apart)).toBe(true)
            }),
          )
        }),
      { timeout: 30_000 },
    )
  }

  parity.live("backgrounds a foreground command when the session is signaled", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const scope = yield* Scope.Scope
          const waiting = yield* executeTool(
            registry,
            call({ command: idleCommand, timeout: 50 }, "call-background-signal"),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }))

          const backgroundWhenReady = (remaining = 1000): Effect.Effect<Job.Info[], Error> =>
            Effect.gen(function* () {
              const backgrounded = yield* jobs.backgroundAll({ sessionID })
              if (backgrounded.length > 0) return backgrounded
              if (remaining <= 0) return yield* Effect.fail(new Error("Timed out waiting for foreground shell job"))
              yield* Effect.promise(() => Bun.sleep(1))
              return yield* backgroundWhenReady(remaining - 1)
            })
          const backgrounded = yield* backgroundWhenReady()
          const settled = yield* Fiber.join(waiting)
          const shellID = typeof settled.metadata?.shellID === "string" ? settled.metadata.shellID : undefined
          expect(backgrounded).toMatchObject([{ id: shellID, type: "shell" }])
          expect(settled.metadata).toMatchObject({ truncated: false })
          expect(shellID).toStartWith("sh_")

          const shell = yield* Shell.Service
          if (!shellID) return
          const id = ID.make(shellID)
          const info = yield* shell.get(id)
          expect(settled.content?.[0]).toEqual({
            type: "text",
            text: `Command moved to the background (shell ID: ${shellID}).\nPID: ${info.pid} (\`kill ${info.pid}\` stops it and every process it started)\nOutput is streaming to: ${info.file}`,
          })
          expect(settled.content?.[1]).toEqual({
            type: "text",
            text: "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes.",
          })
          yield* Effect.sleep(Duration.millis(100))
          expect((yield* shell.get(id)).status).toBe("running")
          expect((yield* shell.list()).map((info) => info.id)).toContain(id)
          yield* shell.remove(id)
        }),
      )
    }),
  )
})

describe("durable calls through execute", () => {
  // A durable Code Mode tool the registry runs: start records its input and returns the data wait settles from.
  const registryDurable = (
    name: string,
    input: Info["input"],
    output: Info["output"],
    data: (input: unknown) => Schema.Json,
    counters: { starts: Array<unknown>; cancels: Array<unknown> },
    wait?: { readonly reached: Deferred.Deferred<void>; readonly hold: Deferred.Deferred<void> },
  ): Info => ({
    name,
    description: `The ${name} tool`,
    input,
    output,
    options: { codemode: true },
    execute: durableExecute({
      start: (value: unknown) =>
        Effect.sync(() => {
          counters.starts.push(value)
          return data(value)
        }),
      wait: (value) =>
        Effect.gen(function* () {
          if (wait === undefined) return { output: value }
          yield* Deferred.succeed(wait.reached, undefined)
          yield* Deferred.await(wait.hold)
          return { output: value }
        }),
      cancel: (value) => Effect.sync(() => void counters.cancels.push(value)),
    }),
  })

  // The production path: an execute call whose program awaits a durable tool.
  const durableCall = (registry: Interface, id: string, code: string) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id, name: "execute", input: { code } },
    })

  codeModeIt.live("keeps a durable call's ID and input from start to execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const info = registryDurable(
            "later",
            Schema.Struct({ value: Schema.Number }),
            Schema.Struct({ value: Schema.Number }),
            (value) => value as Schema.Json,
            counters,
          )
          yield* registry.transform((editor) => editor.add(info))
          const events: Array<{ phase: string; id: CallID; input: unknown }> = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "later") events.push({ phase: "before", id: event.id, input: event.input })
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "later") events.push({ phase: "after", id: event.id, input: event.input })
            }),
          )
          const result = yield* durableCall(registry, "call-durable-registry", "return await tools.later({ value: 7 })")
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(JSON.stringify({ value: 7 }))
          expect(counters).toEqual({ starts: [{ value: 7 }], cancels: [] })
          // The wait phase settles once with the ID and input start saved, so both hooks report one call.
          expect(events.map((event) => event.phase)).toEqual(["before", "after"])
          expect(events[0]!.id).toBe(events[1]!.id)
          expect(events[1]!.input).toEqual({ value: 7 })
        }),
      )
    }),
  )

  codeModeIt.live("runs a durable call a plugin renames to another tool like a direct call", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const later = registryDurable(
            "later",
            Schema.Struct({ value: Schema.Number }),
            Schema.Struct({ value: Schema.Number }),
            (value) => value as Schema.Json,
            counters,
          )
          const other: Info = {
            name: "other",
            description: "The other tool",
            input: Schema.Struct({ value: Schema.Number }),
            output: Schema.Struct({ doubled: Schema.Number }),
            execute: ({ value }) => Effect.succeed({ output: { doubled: value * 2 } }),
          }
          yield* registry.transform((editor) => {
            editor.add(later)
            editor.add(other)
          })
          const events: Array<{ phase: string; tool: string; id: CallID }> = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "later") return
              events.push({ phase: "before", tool: event.tool, id: event.id })
              event.tool = "other"
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "other") events.push({ phase: "after", tool: event.tool, id: event.id })
            }),
          )
          const result = yield* durableCall(registry, "call-durable-renamed", "return await tools.later({ value: 9 })")
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(JSON.stringify({ doubled: 18 }))
          // The renamed call ran the selected tool directly: no durable work, one call ID, and the after hook names it.
          expect(counters).toEqual({ starts: [], cancels: [] })
          expect(events).toEqual([
            { phase: "before", tool: "later", id: expect.any(String) },
            { phase: "after", tool: "other", id: events[0]!.id },
          ])
        }),
      )
    }),
  )

  codeModeIt.live("fails a durable call a plugin renames to a missing tool without execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const later = registryDurable("later", Schema.Any, Schema.Any, () => ({}), counters)
          yield* registry.transform((editor) => editor.add(later))
          const after: string[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "later") event.tool = "missing"
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "missing") after.push(event.tool)
            }),
          )
          const result = yield* durableCall(
            registry,
            "call-durable-renamed-missing",
            `try { return await tools.later({}) } catch (error) { return error.message }`,
          )
          expect(result.status).toBe("completed")
          expect(result.output.output).toContain("Tool is not available for this request: missing")
          // A direct call to a missing tool never reaches the after hook, and neither does this one.
          expect(after).toEqual([])
          expect(counters).toEqual({ starts: [], cancels: [] })
        }),
      )
    }),
  )

  codeModeIt.live("settles a durable call with no input through execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const info = registryDurable("empty", Schema.Any, Schema.Any, () => ({}), counters)
          yield* registry.transform((editor) => editor.add(info))
          const events: Array<{ phase: string; id: CallID; input: unknown }> = []
          const hooks = yield* PluginHooks.Service
          // A plugin can repair a call's input to undefined; the saved call must not then need one.
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "empty") return
              events.push({ phase: "before", id: event.id, input: event.input })
              event.input = undefined
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "empty") events.push({ phase: "after", id: event.id, input: event.input })
            }),
          )
          const result = yield* durableCall(registry, "call-durable-empty", "return await tools.empty()")
          expect(result.status).toBe("completed")
          expect(counters).toEqual({ starts: [undefined], cancels: [] })
          expect(events.map((event) => event.phase)).toEqual(["before", "after"])
          expect(events[0]!.id).toBe(events[1]!.id)
          expect(events[1]!.input).toBeUndefined()
        }),
      )
    }),
  )

  codeModeIt.live("collects a durable call's output files when it settles", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info: Info = {
            name: "file",
            description: "The file tool",
            input: Schema.Struct({}),
            output: Schema.Struct({ ok: Schema.Boolean }),
            options: { codemode: true },
            execute: durableExecute({
              start: () => Effect.succeed({}),
              wait: () =>
                Effect.succeed({
                  output: { ok: true },
                  content: [
                    {
                      type: "file" as const,
                      mime: "text/plain",
                      uri: "data:text/plain;base64,aGVsbG8=",
                      name: "hello.txt",
                    },
                  ],
                }),
              cancel: () => Effect.void,
            }),
          }
          yield* registry.transform((editor) => editor.add(info))
          const result = yield* durableCall(registry, "call-durable-file", "return await tools.file()")
          expect(result.status).toBe("completed")
          expect(result.output).toMatchObject({
            files: [{ data: "aGVsbG8=", mime: "text/plain", name: "hello.txt" }],
          })
        }),
      )
    }),
  )

  codeModeIt.live("cancels a durable call through execute on a real interrupt", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const reached = yield* Deferred.make<void>()
          const hold = yield* Deferred.make<void>()
          const info = registryDurable(
            "later",
            Schema.Struct({ value: Schema.Number }),
            Schema.Struct({ value: Schema.Number }),
            (value) => value as Schema.Json,
            counters,
            { reached, hold },
          )
          yield* registry.transform((editor) => editor.add(info))
          const running = yield* durableCall(
            registry,
            "call-durable-interrupt",
            "return await tools.later({ value: 8 })",
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(reached)
          yield* Fiber.interrupt(running)
          // A real interrupt, not a suspend: cancel stops the started call with the data start saved.
          expect(counters).toEqual({ starts: [{ value: 8 }], cancels: [{ value: 8 }] })
        }),
      )
    }),
  )
})

describe("ShellTool stopped", () => {
  // Runs a foreground call the way a session step does, then stops it as the user does (through `cancel`), or
  // interrupts it as a server shutdown does.
  const stopCall = (
    registry: Interface,
    command: string,
    id: string,
    how: "cancel" | "interrupt",
    waitForOutput = true,
  ) =>
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const cancel = yield* Deferred.make<void>()
      const started = yield* Deferred.make<string>()
      const fiber = yield* executeTool(registry, {
        ...call({ command }, id),
        progress: (update) =>
          typeof update.shellID === "string"
            ? Deferred.succeed(started, update.shellID).pipe(Effect.asVoid)
            : Effect.void,
        cancel: Deferred.await(cancel),
      }).pipe(Effect.forkChild({ startImmediately: true }))
      const shellID = ID.make(yield* Deferred.await(started))
      while (waitForOutput && (yield* shell.output(shellID, { cursor: Number.MAX_SAFE_INTEGER })).size === 0)
        yield* Effect.sleep(Duration.millis(10))
      if (how === "cancel") yield* Deferred.succeed(cancel, undefined)
      if (how === "interrupt") yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      return { shellID, exit, result: Exit.isSuccess(exit) ? exit.value : undefined }
    })

  parity.live(
    "stops a command the user stopped, keeps its file and fails the call with the tail, file and shell ID",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const jobs = yield* Job.Service
            const { shellID, result } = yield* stopCall(
              registry,
              isWindows
                ? "[Console]::Out.Write('first' + [char]10 + 'second' + [char]10); Start-Sleep -Seconds 60"
                : "printf 'first\\nsecond\\n'; sleep 60",
              "call-stopped",
              "cancel",
            )
            const info = yield* shell.get(shellID)
            expect(info.status).toBe("killed")
            expect(yield* Effect.promise(() => fs.readFile(info.file, "utf8"))).toBe("first\nsecond\n")
            expect(result).toEqual({
              status: "error",
              error: {
                type: "tool.execution",
                message: `first\nsecond\n\n[full output saved to ${info.file}]\n\nCommand interrupted by the user (shell ID: ${shellID}).`,
              },
            })
            expect((yield* jobs.get(shellID))?.status).not.toBe("running")
          }),
        )
      }),
  )

  it.live("ends a call the user stopped before its command started, without starting it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const result = yield* executeTool(registry, {
            ...call({ command: "echo started > started" }, "call-early-stop"),
            // Already stopped, as when the user stops the step while the call waits for permission.
            cancel: Effect.void,
          })
          expect(result.error?.message).toContain("Command interrupted by the user before it started.")
          expect(yield* shell.list()).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "started")).exists())).toBe(false)
        }),
      )
    }),
  )

  // Resolving a working directory can be slow (an external one in a cold remote workspace); here it never finishes.
  const resolving = Deferred.makeUnsafe<void>()
  const stuckResolveIt = testEffect(
    AppNodeBuilder.build(nodes, [
      ...replacements,
      PluginSupervisor.node.replace(shellPluginSupervisor),
      FileAccess.node.replace(
        Layer.mock(FileAccess.Service, {
          resolve: () => Deferred.succeed(resolving, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    ]).pipe(Layer.provide(noFlagOverrides)),
  )

  stuckResolveIt.live("ends a call the user stopped while its working directory resolved, without starting it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const cancel = yield* Deferred.make<void>()
          const fiber = yield* executeTool(registry, {
            ...call({ command: "echo started > started" }, "call-stop-resolving"),
            cancel: Deferred.await(cancel),
          }).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(resolving)
          yield* Deferred.succeed(cancel, undefined)
          const result = yield* Fiber.join(fiber)
          expect(result.error?.message).toContain("Command interrupted by the user before it started.")
          expect(yield* shell.list()).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "started")).exists())).toBe(false)
        }),
      )
    }),
  )

  // The tool runner may take long to come up on a busy machine; here it never does.
  const launching = Deferred.makeUnsafe<void>()
  const stuckRunnerIt = testEffect(
    AppNodeBuilder.build(nodes, [
      ...replacements,
      PluginSupervisor.node.replace(shellPluginSupervisor),
      ShellRunner.node.replace(
        ShellRunner.configured({
          launch: () => Deferred.succeed(launching, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    ]).pipe(Layer.provide(noFlagOverrides)),
  )

  if (process.platform !== "win32")
    stuckRunnerIt.live("ends a call the user stopped while the tool runner starts, without starting its command", () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const cancel = yield* Deferred.make<void>()
            const fiber = yield* executeTool(registry, {
              ...call({ command: "echo started > started" }, "call-stop-launching"),
              cancel: Deferred.await(cancel),
            }).pipe(Effect.forkChild({ startImmediately: true }))
            yield* Deferred.await(launching)
            yield* Deferred.succeed(cancel, undefined)
            const result = yield* Fiber.join(fiber)
            expect(result.error?.message).toContain("Command interrupted by the user before it started.")
            expect(yield* shell.list()).toEqual([])
          }),
        )
      }),
    )

  parity.live("says once that a stopped command wrote nothing", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const { shellID, result } = yield* stopCall(registry, idleCommand, "call-silent", "cancel", false)
          const info = yield* shell.get(shellID)
          // The call settles after a bounded wait for the kill, which a loaded Windows runner can outlast.
          expect(result?.error?.message?.replace("; it is still being stopped", "")).toBe(
            `[no output; output file: ${info.file}]\n\nCommand interrupted by the user (shell ID: ${shellID}).`,
          )
        }),
      )
    }),
  )

  // Windows signals terminate the job immediately; a process cannot ignore SIGTERM there.
  const ignoresTerm = isWindows ? it.live.skip : it.live
  ignoresTerm(
    "settles a stopped call without waiting for a command that ignores SIGTERM",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const { shellID, result } = yield* stopCall(
              registry,
              "trap '' TERM; printf 'kept\\n'; while :; do sleep 1; done",
              "call-stubborn",
              "cancel",
            )
            const info = yield* shell.get(shellID)
            // "still being stopped": bounded by the short wait, not by the 3 s grace before SIGKILL, which ends it.
            expect(result?.error?.message).toBe(
              `kept\n\n[full output saved to ${info.file}]\n\nCommand interrupted by the user (shell ID: ${shellID}); it is still being stopped.`,
            )
            // The stop still ends it.
            expect((yield* shell.wait(shellID)).status).toBe("killed")
          }),
        )
      }),
    { timeout: 30_000 },
  )

  parity.live("lets an execute.after hook replace a stopped call's failure", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const seen: unknown[] = []
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.status !== "error") return
              seen.push(event.error.metadata)
              event.error = new ToolFailure({ message: "rewritten by a plugin" })
            }),
          )
          const { shellID, result } = yield* stopCall(registry, startingCommand, "call-hooked", "cancel")
          expect(seen).toEqual([
            {
              interrupted: true,
              truncated: false,
              shellID,
              notice: expect.stringContaining("Command interrupted by the user"),
            },
          ])
          expect(result?.error?.message).toBe("rewritten by a plugin")
        }),
      )
    }),
  )

  parity.live("stops a command whose call an interrupt cut off, with no handoff to take it over", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const jobs = yield* Job.Service
          const { shellID, exit } = yield* stopCall(registry, startingCommand, "call-teardown", "interrupt")
          expect(Exit.hasInterrupts(exit)).toBe(true)
          expect((yield* shell.wait(shellID)).status).toBe("killed")
          expect((yield* jobs.get(shellID))?.status).toBe("cancelled")
        }),
      )
    }),
  )
})

describe("ShellTool persistent shells", () => {
  subagentJoinIt.live(
    "exposes persistent on the direct shell, implies background and ignores an explicit timeout",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const definitions = yield* toolDefinitions(registry)
            const definition = definitions.find((tool) => tool.name === "shell")
            expect(definition?.description).toContain(ShellPersistent.wording.cleanup)
            expect(definition?.inputSchema).toHaveProperty("properties.background")
            expect(definition?.inputSchema).toHaveProperty(
              "properties.persistent.description",
              ShellPersistent.wording.marker,
            )

            const settled = yield* executeTool(
              registry,
              call({ command: idleCommand, timeout: 50, persistent: true }, "call-persistent-direct"),
            )
            expect(settled.status).toBe("completed")
            expect(settled.output).toMatchObject({
              shellID: expect.stringMatching(/^sh_/),
              pid: expect.any(Number),
              fullOutputPath: expect.any(String),
              truncated: false,
            })
            expect(settled.metadata?.status).toBe("running")
            expect(settled.content?.at(-1)).toEqual({
              type: "text",
              text: ShellTool.BACKGROUND_INSTRUCTION,
            })
            const shellID = String(settled.metadata?.shellID)
            const jobs = yield* Job.Service
            const shell = yield* Shell.Service
            expect((yield* jobs.get(shellID))?.metadata).toMatchObject({ persistent: true })
            expect((yield* jobs.backgroundJobs).find((job) => job.id === shellID)).toMatchObject({
              kind: "shell",
              persistent: true,
            })
            yield* Effect.sleep("200 millis")
            expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
            yield* jobs.cancel(shellID, { quiet: true })
            yield* shell.stop(ID.make(shellID)).pipe(Effect.ignore)
          }),
        )
      }),
  )

  subagentJoinIt.live("keeps a direct persistent shell's timeout at 0 in durable data", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-persistent-direct-data"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const phases = durablePhases(info.execute)!
          const data = yield* phases.start({ command: idleCommand, timeout: 50, persistent: true }, context)
          expect(data).toMatchObject({ timeout: 0, background: true, persistent: true })
          const shellID = String((data as { shellID: string }).shellID)
          const shell = yield* Shell.Service
          expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
          yield* phases.cancel(data, context)
        }),
      )
    }),
  )

  subagentJoinCodeModeIt.live(
    "exposes persistent with no background in Code Mode and returns a handle immediately",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const snapshot = yield* registry.snapshot()
            const pinned = CodeModeCatalog.build(snapshot.codeModeCatalog!).blocks.filter(
              (block) => block._tag === "tool",
            )
            expect(pinned.map(CodeModeCatalog.key)).toEqual(["tool:shell"])
            expect(pinned[0]!.text).toContain("persistent?:")
            expect(pinned[0]!.text).not.toContain("background?:")
            expect(pinned[0]!.text).toContain("shellID")
            expect(pinned[0]!.text).toContain(ShellPersistent.wording.marker)
            expect(pinned[0]!.text).toContain(ShellPersistent.wording.cleanup)

            const result = yield* runScript(registry, "call-persistent-codemode", {
              code: `return await tools.shell(${JSON.stringify({ command: idleCommand, timeout: 50, persistent: true })})`,
            })
            expect(result.status).toBe("completed")
            const parsed = JSON.parse(result.output.output)
            expect(parsed.shellID).toMatch(/^sh_/)
            expect(parsed).toMatchObject({
              pid: expect.any(Number),
              fullOutputPath: expect.any(String),
              truncated: false,
            })
            const shellID = String(parsed.shellID)
            const jobs = yield* Job.Service
            const shell = yield* Shell.Service
            expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
            expect((yield* jobs.get(shellID))?.metadata).toMatchObject({ persistent: true })
            yield* Effect.sleep("200 millis")
            expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
            yield* jobs.cancel(shellID, { quiet: true })
            yield* shell.stop(ID.make(shellID)).pipe(Effect.ignore)
          }),
        )
      }),
  )

  subagentJoinCodeModeIt.live("keeps a Code Mode persistent shell's timeout at 0 and reconnects immediately", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-persistent-reconnect"),
            progress: () => Effect.void,
            tool: noToolCalls,
            codemode: true,
          }
          const phases = durablePhases(info.execute)!
          const data = yield* phases.start({ command: idleCommand, timeout: 50, persistent: true }, context)
          expect(data).toMatchObject({ timeout: 0, background: true, persistent: true })
          const shellID = String((data as { shellID: string }).shellID)
          const first = yield* phases.wait(data, context)
          expect(first.output).toMatchObject({ shellID, pid: expect.any(Number), fullOutputPath: expect.any(String) })

          const reconnected = yield* phases.wait(data, context).pipe(Effect.timeout("2 seconds"))
          expect(reconnected.output).toMatchObject({
            shellID,
            pid: expect.any(Number),
            fullOutputPath: expect.any(String),
          })
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
          yield* jobs.cancel(shellID, { quiet: true })
          yield* shell.stop(ID.make(shellID)).pipe(Effect.ignore)
        }),
      )
    }),
  )

  subagentJoinCodeModeIt.live(
    "returns a persistent Code Mode handle when timeout is omitted under codemode_shell_timeout",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
            const context: Context = {
              sessionID,
              ...toolIdentity,
              id: CallID.make("call-persistent-codemode-omitted"),
              progress: () => Effect.void,
              tool: noToolCalls,
              codemode: true,
            }
            const phases = durablePhases(info.execute)!
            const data = yield* phases.start({ command: idleCommand, persistent: true }, context)
            expect(data).toMatchObject({ timeout: 0, background: true, persistent: true })
            const shellID = String((data as { shellID: string }).shellID)
            const settled = yield* phases.wait(data, context)
            expect(settled.output).toMatchObject({
              shellID,
              pid: expect.any(Number),
              fullOutputPath: expect.any(String),
            })
            const shell = yield* Shell.Service
            const jobs = yield* Job.Service
            expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
            yield* jobs.cancel(shellID, { quiet: true })
            yield* shell.stop(ID.make(shellID)).pipe(Effect.ignore)
          }),
        )
      }),
  )

  subagentJoinCodeModeNoTimeoutIt.live(
    "runs persistent and non-persistent Code Mode shells with codemode_shell_timeout off and subagent_join on",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const snapshot = yield* registry.snapshot()
            const pinned = CodeModeCatalog.build(snapshot.codeModeCatalog!).blocks.filter(
              (block) => block._tag === "tool",
            )
            expect(pinned.map(CodeModeCatalog.key)).toEqual(["tool:shell"])
            expect(pinned[0]!.text).toContain("persistent?:")
            // openforge: a script's command has its timeout with this switch off too: it moves the command to the
            // background.
            expect(pinned[0]!.text).toContain("(default 600000)")
            expect(pinned[0]!.text).not.toContain("background?:")

            const persistent = yield* runScript(registry, "call-join-no-timeout-persistent", {
              code: `return await tools.shell(${JSON.stringify({ command: idleCommand, persistent: true })})`,
            })
            expect(persistent.status).toBe("completed")
            const parsed = JSON.parse(persistent.output.output)
            expect(parsed.shellID).toMatch(/^sh_/)
            expect(parsed).toMatchObject({
              pid: expect.any(Number),
              fullOutputPath: expect.any(String),
              truncated: false,
            })
            const shellID = String(parsed.shellID)
            const jobs = yield* Job.Service
            const shell = yield* Shell.Service
            expect((yield* shell.get(ID.make(shellID))).status).toBe("running")
            yield* jobs.cancel(shellID, { quiet: true })
            yield* shell.stop(ID.make(shellID)).pipe(Effect.ignore)

            for (const [id, input] of [
              ["call-join-no-timeout-plain", { command: helloCommand }],
              ["call-join-no-timeout-false", { command: helloCommand, persistent: false }],
            ] as const) {
              const result = yield* runScript(registry, id, {
                code: `return await tools.shell(${JSON.stringify(input)})`,
              })
              expect(result.status).toBe("completed")
              const output = JSON.parse(result.output.output)
              expect(output).toMatchObject({ exitCode: 0, output: "hello" })
              expect(output).not.toHaveProperty("shellID")
              expect(output).not.toHaveProperty("pid")
            }
          }),
        )
      }),
  )

  subagentJoinCodeModeIt.live(
    "blocks non-persistent Code Mode shells to completion and still times them out under subagent_join",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            for (const [id, input] of [
              ["call-join-plain", { command: helloCommand }],
              ["call-join-false", { command: helloCommand, persistent: false }],
            ] as const) {
              const result = yield* runScript(registry, id, {
                code: `return await tools.shell(${JSON.stringify(input)})`,
              })
              expect(result.status).toBe("completed")
              const output = JSON.parse(result.output.output)
              expect(output).toMatchObject({ exitCode: 0, output: "hello" })
              expect(output).not.toHaveProperty("shellID")
              expect(output).not.toHaveProperty("pid")
            }
            const timed = yield* runScript(registry, "call-join-timeout", {
              code: `return await tools.shell({ command: ${JSON.stringify(idleCommand)}, timeout: 200 })`,
            })
            expect(timed.output).toMatchObject({ error: true })
            expect(timed.output.output).toContain("was stopped at its 0.2-second timeout")
          }),
        )
      }),
  )

  const executePersistentShell = (registry: Interface, sessionID: Session.ID, callID: string, command = helloCommand) =>
    executeTool(registry, {
      ...call({ command, persistent: true }, callID),
      sessionID,
    })

  subagentJoinIt.live("wakes a reported or settling subagent with a normal notice for a persistent shell", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const jobs = yield* Job.Service
          const parent = yield* sessions.get(sessionID)
          const idleChild = yield* sessions.create({ parentID: parent.id, title: "reported-child" })
          const settlingChild = yield* sessions.create({ parentID: parent.id, title: "settling-child" })

          const gate = yield* Deferred.make<void>()
          const subagent = yield* jobs.start({
            id: settlingChild.id,
            type: "subagent",
            background: true,
            recovery: {
              kind: "subagent",
              parentSessionID: parent.id,
              childSessionID: settlingChild.id,
              agent: "explore",
              description: "settling child",
            },
            run: Deferred.await(gate).pipe(Effect.as("")),
          })
          expect(yield* jobs.prepareSubagentReport(settlingChild.id)).toMatchObject({ mode: "background" })

          const idle = yield* executePersistentShell(registry, idleChild.id, "call-reported-child")
          const settling = yield* executePersistentShell(registry, settlingChild.id, "call-settling-child")
          const idleShellID = String(idle.metadata?.shellID)
          const settlingShellID = String(settling.metadata?.shellID)
          const noticeOf = (inbox: ReadonlyArray<{ type: string; payload: unknown }>, shellID: string) =>
            inbox.find(
              (item) =>
                item.type === "synthetic" &&
                (item.payload as { metadata?: { shellID?: string } }).metadata?.shellID === shellID,
            ) as { payload: { text: string; metadata: Record<string, unknown> } } | undefined
          yield* waitUntil(
            Effect.all([
              sessions.inbox(idleChild.id),
              sessions.inbox(settlingChild.id),
              jobs.get(idleShellID),
              jobs.get(settlingShellID),
            ]).pipe(
              Effect.map(
                ([idleInbox, settlingInbox, idleJob, settlingJob]) =>
                  noticeOf(idleInbox, idleShellID) !== undefined &&
                  noticeOf(settlingInbox, settlingShellID) !== undefined &&
                  idleJob === undefined &&
                  settlingJob === undefined,
              ),
            ),
          )

          for (const [child, shellID] of [
            [idleChild, idleShellID],
            [settlingChild, settlingShellID],
          ] as const) {
            const notice = noticeOf(yield* sessions.inbox(child.id), shellID)
            expect(notice?.payload.text).toContain(
              `<background-result kind="shell" id="${shellID}" state="completed" command="${helloCommand}">`,
            )
            expect(notice?.payload.text).toContain("hello")
            expect(notice?.payload.metadata).toMatchObject({
              source: "shell",
              shellID,
              state: "completed",
            })
            expect(notice?.payload.metadata).not.toHaveProperty("persistent")
          }
          expect(
            (yield* jobs.pendingBackground).filter((item) => item.id === idleShellID || item.id === settlingShellID),
          ).toEqual([])

          if (subagent.notificationID) yield* jobs.completeBackground(subagent.notificationID)
          yield* Deferred.succeed(gate, undefined)
          yield* jobs.wait({ id: settlingChild.id })
        }),
      )
    }),
  )

  subagentJoinIt.live("wakes open Code Mode agent() children and automation run children for a persistent shell", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const jobs = yield* Job.Service
          const parent = yield* sessions.get(sessionID)
          const agentID = Session.ID.make("ses_agent_persistent_child")
          const agentChild = yield* sessions.create({
            id: agentID,
            parentID: parent.id,
            title: "agent-child",
            metadata: {
              [CodeModeAgents.METADATA_KEY]: { childID: agentID, structured: false, kind: "agent" },
            },
          })
          const automationID = Session.ID.make("ses_aut_persistent_child")
          const automationChild = yield* sessions.create({
            id: automationID,
            parentID: parent.id,
            title: "automation-child",
          })

          const agentRun = yield* executePersistentShell(registry, agentChild.id, "call-agent-child")
          const automationRun = yield* executePersistentShell(registry, automationChild.id, "call-automation-child")
          const agentShellID = String(agentRun.metadata?.shellID)
          const automationShellID = String(automationRun.metadata?.shellID)
          const hasNotice = (inbox: ReadonlyArray<{ type: string; payload: unknown }>, shellID: string) =>
            inbox.some(
              (item) =>
                item.type === "synthetic" &&
                (item.payload as { metadata?: { shellID?: string } }).metadata?.shellID === shellID,
            )
          yield* waitUntil(
            Effect.all([sessions.inbox(agentChild.id), sessions.inbox(automationChild.id)]).pipe(
              Effect.map(
                ([agentInbox, automationInbox]) =>
                  hasNotice(agentInbox, agentShellID) && hasNotice(automationInbox, automationShellID),
              ),
            ),
          )
          const noticeOf = (inbox: ReadonlyArray<{ type: string; payload: unknown }>, shellID: string) =>
            inbox.find(
              (item) =>
                item.type === "synthetic" &&
                (item.payload as { metadata?: { shellID?: string } }).metadata?.shellID === shellID,
            )
          expect(noticeOf(yield* sessions.inbox(agentChild.id), agentShellID)).toMatchObject({
            payload: {
              metadata: {
                source: "shell",
                shellID: agentShellID,
                state: "completed",
              },
            },
          })
          expect(noticeOf(yield* sessions.inbox(automationChild.id), automationShellID)).toMatchObject({
            payload: {
              metadata: {
                source: "shell",
                shellID: automationShellID,
                state: "completed",
              },
            },
          })
          yield* waitUntil(
            Effect.all([jobs.get(agentShellID), jobs.get(automationShellID)]).pipe(
              Effect.map(([agentJob, automationJob]) => agentJob === undefined && automationJob === undefined),
            ),
          )
        }),
      )
    }),
  )
})

describe("ShellTool.notify persistent shells", () => {
  const reattachShell = (sessionID: Session.ID, marked = false) =>
    Effect.gen(function* () {
      const jobs = yield* Job.Service
      const real = yield* Session.Service
      const recorded: Array<Parameters<Session.Interface["synthetic"]>[0]> = []
      const sessions = {
        synthetic: (input: Parameters<Session.Interface["synthetic"]>[0]) =>
          Effect.sync(() => void recorded.push(input)).pipe(
            Effect.andThen(real.synthetic({ ...input, resume: false })),
          ),
      }
      const info = {
        id: ID.create(),
        status: "exited" as const,
        command: "serve",
        shell: "sh",
        cwd: "/project",
        file: "/project/serve.log",
        metadata: marked ? ShellPersistent.marked : {},
        time: { started: 0, completed: 1 },
        exit: 0,
      }
      const shell = yield* Shell.Service.pipe(
        Effect.provide(
          Layer.mock(Shell.Service, {
            get: () => Effect.succeed(info),
            result: () => Effect.succeed({ info, capture: { output: "done", truncated: false } }),
            stop: () => Effect.succeed(info),
          }),
        ),
      )
      const continuity = yield* SessionContinuity.Service
      yield* ShellTool.reattach({
        shell,
        continuity,
        scope: yield* Scope.Scope,
        jobs,
        sessions,
        sessionID,
        info,
      })
      return recorded
    })

  it.live(
    "a reattached persistent shell wakes a reported subagent with a normal notice, as well as a main session and a live subagent",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const jobs = yield* Job.Service
        const dir = yield* tmpdirScoped()
        const parent = yield* sessions.create({
          title: "notify-parent",
          location: { directory: AbsolutePath.make(dir.path) },
        })
        const reportedChild = yield* sessions.create({ parentID: parent.id, title: "reported-child" })
        const reportGate = yield* Deferred.make<void>()
        const reportedJob = yield* jobs.start({
          id: reportedChild.id,
          type: "subagent",
          background: true,
          recovery: {
            kind: "subagent",
            parentSessionID: parent.id,
            childSessionID: reportedChild.id,
            agent: "explore",
            description: "reported child",
          },
          run: Deferred.await(reportGate).pipe(Effect.as("")),
        })
        // The subagent has already reported: its report is settling while its own work continues.
        expect(yield* jobs.prepareSubagentReport(reportedChild.id)).toMatchObject({ mode: "background" })

        const reported = yield* reattachShell(reportedChild.id, true)
        expect(reported).toHaveLength(1)
        expect(reported[0]).toMatchObject({
          sessionID: reportedChild.id,
          description: "serve",
          metadata: { source: "shell", state: "completed" },
        })
        expect(reported[0]?.resume).not.toBe(false)
        expect(reported[0]?.text).toContain('<background-result kind="shell"')
        expect(reported[0]?.text).toContain("serve")
        expect(reported[0]?.metadata).not.toHaveProperty("persistent")
        const shellID = reported[0]?.metadata?.shellID
        expect(shellID).toEqual(expect.any(String))
        expect((yield* jobs.pendingBackground).filter((item) => item.id === shellID)).toEqual([])

        const unchanged = yield* reattachShell(reportedChild.id)
        expect(unchanged).toMatchObject([{ sessionID: reportedChild.id }])
        expect(unchanged[0]?.resume).not.toBe(false)
        expect(unchanged[0]?.text).toContain('<background-result kind="shell"')

        const main = yield* sessions.create({
          title: "notify-main",
          location: { directory: AbsolutePath.make(dir.path) },
        })
        const mainResult = yield* reattachShell(main.id, true)
        expect(mainResult).toMatchObject([{ sessionID: main.id }])
        expect(mainResult[0]?.resume).not.toBe(false)

        const liveChild = yield* sessions.create({ parentID: parent.id, title: "notify-live-child" })
        const gate = yield* Deferred.make<void>()
        const subagentJob = yield* jobs.start({
          id: liveChild.id,
          type: "subagent",
          background: true,
          recovery: {
            kind: "subagent",
            parentSessionID: parent.id,
            childSessionID: liveChild.id,
            agent: "explore",
            description: "live child",
          },
          run: Deferred.await(gate).pipe(Effect.as("")),
        })
        const live = yield* reattachShell(liveChild.id, true)
        expect(live).toMatchObject([{ sessionID: liveChild.id }])
        expect(live[0]?.resume).not.toBe(false)
        expect(live[0]?.text).toContain('<background-result kind="shell"')

        yield* jobs.cancel(subagentJob.id, { quiet: true })
        yield* Deferred.succeed(gate, undefined)
        yield* jobs.cancel(reportedJob.id, { quiet: true })
        yield* Deferred.succeed(reportGate, undefined)
      }),
  )
})
