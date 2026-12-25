import { Context, Effect, FileSystem, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { Config } from "../../config"
import { createProblemBuffer, resolve } from "@opencode/tui/config"
import { OpenWrites } from "@opencode/tui/util/open-writes"
import { Global } from "@opencode/util/global"
import { here } from "../../util/here"

export default Runtime.handler(Commands.commands.mini, (input) =>
  Effect.gen(function* () {
    const { runMini, validateMiniTerminal } = yield* Effect.promise(() => import("../../mini"))
    yield* Effect.promise(async () => validateMiniTerminal())
    const server = yield* ServerConnection.resolve({
      mismatch: "replace",
    })
    const directory = yield* here(server)
    const config = yield* Config.Service
    const global = yield* Global.Service
    const configProblems = createProblemBuffer(config.onProblem)
    return yield* Effect.gen(function* () {
      const resolved = resolve(yield* config.get(), { terminalSuspend: process.platform !== "win32" })
      const fileSystem = yield* FileSystem.FileSystem
      const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
      const service = server.service
      yield* Effect.promise(() =>
        runMini({
          server: {
            endpoint: server.endpoint,
            directory,
            reconnect: service ? (signal) => runServicePromise(service.reconnect(), { signal }) : undefined,
          },
          continue: input.continue,
          session: Option.getOrUndefined(input.session),
          fork: input.fork,
          model: Option.getOrUndefined(input.model),
          agent: Option.getOrUndefined(input.agent),
          prompt: Option.getOrUndefined(input.prompt),
          replay: Option.getOrUndefined(input.replay) ?? resolved.mini?.replay ?? true,
          replayLimit: Option.getOrUndefined(input.replayLimit) ?? resolved.mini?.replay_limit,
          demo: input.demo,
          tuiConfig: resolved,
          config: {
            path: config.path,
            get: () => runServicePromise(config.get()),
            update: (update) => runServicePromise(config.update(update)),
            onProblem: configProblems.onProblem,
          },
          paths: { home: global.home, state: global.state, log: global.log },
        }),
      ).pipe(Effect.ensuring(Effect.promise(() => OpenWrites.settle())))
    }).pipe(Effect.ensuring(Effect.sync(() => configProblems.dispose())))
  }),
)
