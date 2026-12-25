import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Product } from "@opencode/schema/product"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Config } from "../../config"
import { Context, Effect, Exit, Fiber, FileSystem, Option, Queue, Scope } from "effect"
import { CliError } from "effect/cli"
import path from "node:path"
import { ServerConnection } from "../../services/server-connection"
import { ServiceConfig } from "../../services/service-config"
import { ReleaseLayout } from "../../upgrade/layout"
import { AutoUpdateDriver } from "../../upgrade/auto-update"
import { Updater } from "../../upgrade/updater"
import { UpdatePreflight } from "../../services/update-preflight"
import { Npm } from "@opencode/util/npm"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_HIGHLIGHTS, OPENCODE_VERSION } from "../../version"
import { Env } from "../../env"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { OpenCode, type UpgradeState } from "@opencode/client/promise"
import { findSession } from "../../session-target"
import { errorMessage } from "../../util/error"
import { machine, on } from "../../util/here"
import { TuiDrafts } from "../../tui-drafts"
import { TuiRelaunch } from "../../tui-relaunch"
import { TuiEnd } from "../../tui-end"

export default Runtime.handler(Commands, (input) =>
  Effect.gen(function* () {
    const requestedDirectory = Option.getOrUndefined(input.directory)
    const requestedServer = Option.getOrUndefined(input.server)
    // openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 10): a folder on a machine (`devbox:/path`)
    // is never a chat's place: the chat starts at the home here and enters that folder.
    const onMachine = requestedDirectory !== undefined ? machinePath(requestedDirectory) : undefined
    if (requestedDirectory !== undefined && !onMachine) {
      const isDirectory = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.stat(requestedDirectory)),
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      )
      // `opencode login` reads as a mistyped command more often than a directory, so answer with help, not ENOENT.
      if (!isDirectory)
        return yield* new CliError.ShowHelp({
          commandPath: [Commands.name],
          errors: [new CliError.ValidationError({ message: `No directory or command named "${requestedDirectory}"` })],
        })
      process.chdir(requestedDirectory)
    }
    const preflight = UpdatePreflight.make()
    yield* Effect.addFinalizer(() => Effect.promise(() => preflight.close()))
    const serviceStarts = yield* Queue.unbounded<{
      readonly reason: "missing" | "version-mismatch"
      readonly previousVersion?: string
    }>()
    yield* Queue.take(serviceStarts).pipe(
      Effect.flatMap((event) => Effect.logInfo("background service starting", event)),
      Effect.forever,
      Effect.forkScoped,
    )
    const server = yield* ServerConnection.resolve({
      server: requestedServer,
      standalone: input.standalone,
      mismatch: "replace",
      onStart: (reason, previousVersion) => {
        Queue.offerUnsafe(serviceStarts, { reason, previousVersion })
        if (reason === "version-mismatch" && preflight.begin(previousVersion)) return
        process.stderr.write(
          reason === "version-mismatch"
            ? "Restarting background server (version mismatch)...\n"
            : "Starting background server...\n",
        )
      },
      onWait: (pid, limit) =>
        process.stderr.write(
          `The background server (pid ${pid}) is starting and does not answer yet; waiting for it, at most ${Math.ceil(limit / 1_000)} s more...\n`,
        ),
    }).pipe(
      Effect.tapError(() =>
        Effect.promise(() => preflight.fail(`${Product.name} update could not start the new background service`)),
      ),
    )
    if (onMachine) {
      const machines = yield* Effect.tryPromise({
        try: () =>
          OpenCode.make({
            baseUrl: server.endpoint.url,
            headers: Service.headers(server.endpoint),
          }).experimental.machine.list(),
        catch: (cause) => new Error(errorMessage(cause)),
      })
      if (!machines.some((machine) => machine.id === onMachine.machine))
        return yield* Effect.fail(
          new Error(
            `No machine named "${onMachine.machine}". Add it first: ${Product.binary} machine add ${onMachine.machine} --command "ssh host"`,
          ),
        )
    }
    const session = Option.getOrUndefined(input.session)
    // A missing --session ID becomes the ID of the session the first prompt creates.
    const sessionExists =
      session !== undefined &&
      (yield* Effect.tryPromise({
        try: () =>
          findSession(
            OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }),
            session,
          ),
        catch: (cause) => new Error(errorMessage(cause)),
      })) !== undefined
    // openforge: started on one of the server's machines, a new chat enters the folder there, as one named by hand. A
    // machine that is down stops only a start that would enter it.
    const place = onMachine
      ? undefined
      : yield* machine(server).pipe(
          Effect.catch((error) =>
            session !== undefined || input.continue ? Effect.succeed(undefined) : Effect.fail(error),
          ),
        )
    const enter = onMachine ? requestedDirectory : place ? on(place) : undefined
    const updater = yield* Updater.Service
    let latest: UpgradeState | undefined
    const listeners = new Set<(state: UpgradeState) => void>()
    const publish = (state: UpgradeState) => {
      latest = state
      listeners.forEach((notify) => notify(state))
    }
    // Upgrades end with this TUI: closing the scope waits for a switch that has begun and cancels any other step.
    const upgrades = yield* Scope.fork(yield* Scope.Scope)
    // Once per start, never on a timer. A standalone server shares the database, so it must not switch it.
    if (!input.standalone) yield* updater.startup(publish).pipe(Effect.forkIn(upgrades, { startImmediately: true }))
    // On another server, the service of this install may not run, and then nothing else would keep it up to date.
    if (requestedServer !== undefined)
      yield* AutoUpdateDriver.withoutService({ say: () => {} }).pipe(Effect.ignore, Effect.forkIn(upgrades))
    const global = yield* Global.Service
    const releaseBinary = path.join(ReleaseLayout.at(global.data).current, Product.binary)
    const relaunch: { to?: { readonly sessionID?: string; readonly directory?: string } } = {}
    const execve = process.platform === "win32" ? undefined : process.execve?.bind(process)
    const relaunchable =
      execve !== undefined &&
      requestedServer === undefined &&
      server.service !== undefined &&
      (yield* updater.current()) !== undefined
    preflight.loading()
    const config = yield* Config.Service
    const npm = yield* Npm.Service
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const runFork = Effect.runForkWith(context)
    const runPromise = Effect.runPromiseWith(context)
    const service = server.service
    const channel = process.env.OPENCODE_TUI_CHANNEL ?? OPENCODE_CHANNEL
    const { run, stashDrafts, stashedDrafts } = yield* Effect.promise(() => import("@opencode/tui"))
    // Half-typed prompts the TUI carried over when it restarted on this release.
    const drafts = path.join(global.state, "drafts")
    stashDrafts(yield* TuiDrafts.take(drafts, process.env))
    // Another process may have switched the release while this TUI was connected; the service then comes back
    // on the release `current` points at. A TUI that started during a switch may have connected to that service.
    const noticeSwitch = async (endpoint: Endpoint) => {
      const version = await runPromise(updater.switchedTo(endpoint)).catch(() => undefined)
      if (version) publish({ type: "switched", version })
    }
    if (service) void noticeSwitch(server.endpoint)
    // openforge (task 6h5p0kmm5xhz): the signal that ended the TUI, for the record of its end below.
    const signals: { first?: NodeJS.Signals } = {}
    yield* Effect.forEach(["SIGHUP", "SIGINT", "SIGTERM"] as const, (signal) => {
      const listener = () => (signals.first ??= signal)
      return Effect.acquireRelease(
        Effect.sync(() => process.on(signal, listener)),
        () => Effect.sync(() => process.off(signal, listener)),
      )
    })
    yield* run({
      app: {
        name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
        version: OPENCODE_VERSION,
        channel,
        highlights: OPENCODE_HIGHLIGHTS,
      },
      server: {
        endpoint: server.endpoint,
        storageKey:
          requestedServer === undefined ? undefined : yield* ServiceConfig.storageKey(requestedServer, channel),
        // Managed and standalone servers run here; an explicit --server may be on another machine.
        local: requestedServer === undefined,
        service: service
          ? {
              reconnect: (signal) =>
                runServicePromise(service.reconnect(), { signal }).then((endpoint) => {
                  void noticeSwitch(endpoint)
                  return endpoint
                }),
              restart: () => runServicePromise(service.restart()),
            }
          : undefined,
      },
      args: {
        continue: input.continue,
        sessionID: sessionExists ? session : undefined,
        newSessionID: sessionExists ? undefined : session,
        prompt: Option.getOrUndefined(input.prompt),
        auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
        ...(enter ? { enter } : {}),
      },
      config: {
        path: config.path,
        get: () => runPromise(config.get()),
        update: (update) => runPromise(config.update(update)),
        onProblem: config.onProblem,
      },
      updater: {
        subscribe: (notify) => {
          if (latest) notify(latest)
          listeners.add(notify)
          return () => listeners.delete(notify)
        },
        upgrade: () =>
          input.standalone
            ? Promise.resolve({
                type: "unavailable" as const,
                message: `A --standalone server shares the database; upgrade from ${Product.binary} without --standalone.`,
              })
            : runPromise(
                updater.upgrade({ notify: publish }).pipe(Effect.forkIn(upgrades), Effect.flatMap(Fiber.join)),
              ),
        relaunch: relaunchable ? (sessionID, directory) => (relaunch.to = { sessionID, directory }) : undefined,
      },
      packages: {
        prepare: (spec, install = true) => runPromise(install ? npm.add(spec) : npm.resolve(spec)),
      },
      environment: requestedServer === undefined ? Env.session() : undefined,
      terminalHandoff: () => preflight.finish(),
      log: (level, message, tags) => {
        const effect =
          level === "debug"
            ? Effect.logDebug(message, tags)
            : level === "warn"
              ? Effect.logWarning(message, tags)
              : level === "error"
                ? Effect.logError(message, tags)
                : Effect.logInfo(message, tags)
        runFork(effect)
      },
    }).pipe(
      Effect.provide(LayerNode.compile(Global.node)),
      Effect.onExit((exit) =>
        Effect.logInfo("tui ended", {
          ...TuiEnd.describe({
            exit,
            signal: signals.first,
            restart: relaunch.to !== undefined && execve !== undefined,
            exitCode: typeof process.exitCode === "number" ? process.exitCode : undefined,
          }),
          pid: process.pid,
        }),
      ),
    )
    if (!relaunch.to || !execve) return
    // Same process, same terminal: the TUI restored the terminal when it closed, and the new release sets it up again.
    const args = TuiRelaunch.args(relaunch.to, {
      cwd: process.cwd(),
      auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
    })
    // The new image replaces this process at once, so let upgrade work release its lock and temporary files first.
    yield* Scope.close(upgrades, Exit.void)
    // The new release puts each half-typed prompt back in its composer. The composers stashed them as the TUI closed.
    const carry = stashedDrafts()
    const kept = yield* TuiDrafts.keep(drafts, carry).pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not keep the half-typed prompts for the restart", { error }).pipe(
          Effect.as(undefined),
        ),
      ),
    )
    const env = kept ? { ...process.env, [TuiDrafts.variable]: kept } : process.env
    yield* Effect.logInfo("restarting the TUI on the release in use", {
      binary: releaseBinary,
      args,
      drafts: carry.length,
    })
    yield* Effect.try(() => execve(releaseBinary, [releaseBinary, ...args], env)).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          process.stderr.write(
            `Could not restart on the new ${Product.name} release (${errorMessage(error)}); run ${Product.binary} to use it.\n` +
              (kept ? `Your half-typed prompts are kept in ${kept}.\n` : ""),
          ),
        ),
      ),
    )
  }),
)

/** A folder on a machine, `devbox:/root/x`, as Core's `MachinePlacePath` reads it. */
const machinePath = (directory: string) => {
  const match = /^((?!local:)[a-z][a-z0-9-]{1,62}):(\/.*)$/.exec(directory)
  return match ? { machine: match[1]!, path: match[2]! } : undefined
}
