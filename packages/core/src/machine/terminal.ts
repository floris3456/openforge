export * as MachineTerminal from "./terminal.js"

import os from "node:os"
import type { Disp, Exit as Ended, Proc } from "#pty"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect"
import { Environment } from "../environment/index.js"
import { MachineCommand } from "./command.js"
import { Machine } from "./index.js"

// A terminal of a Location on a machine: the worker runs it on a pseudo-terminal there and keeps it through a dropped
// link, and the service sees it as the `Proc` its own `#pty` gives. Output lost with a link is asked for again from
// the last byte that arrived.

export interface Input {
  readonly argv: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Record<string, string>
}

export interface Interface {
  readonly open: (machine: Environment.ID, input: Input) => Effect.Effect<Proc, MachineCommand.Unreachable | Failed>
  /** The shell the machine's commands run under, as its worker names it. */
  readonly shell: (machine: Environment.ID) => Effect.Effect<string, MachineCommand.Unreachable>
}

export class Failed extends Error {}

export class Service extends Context.Service<Service, Interface>()("@opencode/MachineTerminal") {}

const COLUMNS = 80
const ROWS = 24

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const commands = yield* MachineCommand.Service

    const open = Effect.fn("MachineTerminal.open")(function* (machine: Environment.ID, input: Input) {
      yield* commands.ready(machine)
      const id = Machine.ProcessID.make(`pty_${crypto.randomUUID()}`)
      const lifetime = yield* Scope.make()
      const data = new Set<(chunk: string) => void>()
      const exits = new Set<(event: Ended) => void>()
      const decoder = new TextDecoder()
      const started = yield* Deferred.make<number, Failed>()
      const state = { received: 0, ended: false, req: 0 }

      const end = (event: Ended) => {
        if (state.ended) return
        state.ended = true
        commands.send(machine, { type: "release", id })
        Deferred.doneUnsafe(started, Exit.fail(new Failed("the terminal ended before it started")))
        exits.forEach((listener) => listener(event))
        Effect.runFork(Scope.close(lifetime, Exit.void))
      }

      yield* commands
        .own(machine, id, {
          // A new link: the worker still runs the terminal, or it is gone with the worker.
          connected: (listed) => {
            if (state.ended) return
            if (!listed) return end({ exitCode: 1, signal: "SIGHUP" })
            Deferred.doneUnsafe(started, Exit.succeed(listed.pid))
            commands.send(machine, { type: "attach", id, from: state.received })
          },
          removed: () => end({ exitCode: 1, signal: "SIGHUP" }),
          receive: (message) => {
            if (message.type === "started") return void Deferred.doneUnsafe(started, Exit.succeed(message.pid))
            if (message.type === "failed") {
              if (message.request === "start")
                return void Deferred.doneUnsafe(started, Exit.fail(new Failed(message.message)))
              if (message.request === "attach") return end({ exitCode: 1, signal: "SIGHUP" })
              return
            }
            if (message.type === "output") {
              if (message.offset + message.data.length <= state.received) return
              const fresh = message.data.subarray(Math.max(0, state.received - message.offset))
              state.received = message.offset + message.data.length
              const text = decoder.decode(fresh, { stream: true })
              if (text) data.forEach((listener) => listener(text))
              return
            }
            if (message.type === "exit")
              return end(
                message.code === null
                  ? {
                      exitCode: 128 + (os.constants.signals[message.signal as NodeJS.Signals] ?? 0),
                      signal: message.signal,
                    }
                  : { exitCode: message.code },
              )
          },
        })
        .pipe(Scope.provide(lifetime))

      const sent = commands.send(machine, {
        type: "pty",
        id,
        argv: [...input.argv],
        cwd: input.cwd,
        env: input.env,
        cols: COLUMNS,
        rows: ROWS,
      })
      if (!sent) end({ exitCode: 1 })
      const pid = yield* Deferred.await(started).pipe(Effect.onError(() => Scope.close(lifetime, Exit.void)))

      const listen = <A>(listeners: Set<A>, listener: A): Disp => {
        listeners.add(listener)
        return { dispose: () => void listeners.delete(listener) }
      }
      return {
        pid,
        onData: (listener) => listen(data, listener),
        onExit: (listener) => listen(exits, listener),
        write: (text) => {
          if (!state.ended)
            commands.send(machine, { type: "stdin", id, req: ++state.req, data: new TextEncoder().encode(text) })
        },
        resize: (cols, rows) => {
          if (!state.ended) commands.send(machine, { type: "resize", id, cols, rows })
        },
        kill: (signal) => {
          if (state.ended) return
          commands.send(machine, {
            type: "kill",
            id,
            signal: signal === "SIGKILL" || signal === "SIGINT" ? signal : "SIGTERM",
          })
        },
      } satisfies Proc
    })

    return Service.of({
      open,
      shell: (machine) => Effect.map(commands.ready(machine), (hello) => hello.shell ?? "sh"),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [MachineCommand.node] })
