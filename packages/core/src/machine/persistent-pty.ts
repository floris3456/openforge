export * as MachinePersistentPty from "./persistent-pty.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Added, Removed, Updated, type ReadResult } from "@opencode/schema/persistent-pty"
import { Pty } from "@opencode/schema/pty"
import { Session } from "@opencode/schema/session"
import { Context, Duration, Effect, FiberSet, Layer, Scope, Semaphore } from "effect"
import { Bus } from "../bus.js"
import { Environment } from "../environment/index.js"
import { PersistentPty } from "../persistent-pty/index.js"
import {
  checkRegistration,
  DaemonError,
  oneShot,
  subscribePromise,
  waitPromise,
  type Connect,
  type DaemonTransport,
  type Registration,
} from "../persistent-pty/daemon.js"
import { SessionStore } from "../session/store.js"
import { MachineCommand } from "./command.js"
import { MachinePlacePath } from "./place-path.js"

// The TUI's terminals of a chat on a machine run there, in the terminal program the machine's daemon keeps (the worker
// starts and owns it), so they outlive a dropped link and the service as the daemon's processes do. Each machine gets
// a `PersistentPty` of its own on that program, reached through the link; this service routes every call by the chat's
// Location and by the terminal's id. The service's own terminals, pipe processes, shutdown and handoff stay local.

/** A machine's terminal, as clients see it: `pty_persistent_<machine>_<n>`. Names have no `_`, so it parses back. */
const PREFIX = "pty_persistent_"
const OUTER = /^pty_persistent_([a-z][a-z0-9-]{1,62})_(\d+)$/

const outerID = (machine: string, id: Pty.ID) => Pty.ID.make(`${PREFIX}${machine}_${id.slice(PREFIX.length)}`)

const parse = (id: Pty.ID) => {
  const match = OUTER.exec(id)
  return match ? { machine: match[1]!, id: Pty.ID.make(`${PREFIX}${match[2]}`) } : undefined
}

const outerInfo = (machine: string, info: PersistentPty.Info): PersistentPty.Info => ({
  ...info,
  id: outerID(machine, info.id),
  cwd: MachinePlacePath.format(machine, info.cwd),
})

const outerRead = (machine: string, result: ReadResult | null): ReadResult | null =>
  result && {
    ...result,
    ptyID: outerID(machine, result.ptyID),
    cwd: MachinePlacePath.format(machine, result.cwd),
  }

const outerError = <E>(machine: string, error: E): E =>
  error instanceof PersistentPty.NotFoundError
    ? (new PersistentPty.NotFoundError({ ptyID: outerID(machine, error.ptyID) }) as E)
    : error

/** An event a machine's terminals publish, with the ids and folders clients know them by. */
const outerEvent = (machine: string, type: string, data: unknown) => {
  if (type === Added.type || type === Updated.type) {
    const event = data as { readonly sessionID: Session.ID; readonly terminal: PersistentPty.Info }
    return { ...event, terminal: outerInfo(machine, event.terminal) }
  }
  if (type === Removed.type) {
    const event = data as { readonly sessionID: Session.ID; readonly ptyID: Pty.ID }
    return { ...event, ptyID: outerID(machine, event.ptyID) }
  }
  return data
}

const outerBus = (machine: string, bus: Bus.Interface): Bus.Interface => ({
  ...bus,
  publish: (definition, data, options) =>
    bus.publish(definition, outerEvent(machine, definition.type, data) as typeof data, options),
})

const failure = (kind: DaemonError["kind"], cause: unknown) =>
  new DaemonError({ kind, message: cause instanceof Error ? cause.message : String(cause) })

/**
 * The machine's terminal program, reached through its link. Its daemon starts it when asked to and owns it, so the
 * service never shuts it down or hands it over; a lost link only ends the connections it carried.
 */
const transport = (
  commands: MachineCommand.Interface,
  machine: Environment.ID,
  subscriptions: Set<() => void>,
): DaemonTransport => {
  let registration: Registration | undefined
  const connect: Connect = (socket, signal) => {
    const tunnel = commands.socket(machine, socket)
    signal?.addEventListener("abort", () => tunnel.destroy(), { once: true })
    return tunnel
  }
  const register = (start: boolean) =>
    Effect.gen(function* () {
      if (registration) return registration
      // An unreachable machine, or a program that would not start, isn't "no terminals" as no program running is.
      const text = yield* commands
        .call(machine, { call: "pty-daemon", start })
        .pipe(Effect.mapError((error) => failure("spawn", error)))
      if (typeof text !== "string" || text === "")
        return yield* new DaemonError({ kind: "connect", message: "no terminal program runs on the machine" })
      const checked = yield* checkRegistration(text, connect)
      registration = checked
      return checked
    })
  // A registration from before a lost link or a new daemon is asked for again once.
  const run = <A>(start: boolean, use: (current: Registration) => Effect.Effect<A, DaemonError>) =>
    Effect.suspend(() => {
      const stale = registration
      const attempt = register(start).pipe(
        Effect.flatMap((current) =>
          use(current).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if ((error.kind === "registration" || error.kind === "connect") && registration === current)
                  registration = undefined
              }),
            ),
          ),
        ),
      )
      if (!stale) return attempt
      return attempt.pipe(
        Effect.catch((error) =>
          error.kind === "registration" || error.kind === "connect" ? attempt : Effect.fail(error),
        ),
      )
    })
  const request = (value: object, start = false) => run(start, (current) => oneShot(current, value, connect))
  return {
    request,
    requestIfRunning: (value) =>
      request(value).pipe(
        Effect.catch((error) => (error.kind === "connect" ? Effect.succeed(undefined) : Effect.fail(error))),
      ),
    wait: (id) =>
      run(false, (current) =>
        Effect.tryPromise({
          try: (signal) => waitPromise(current, id, signal, connect),
          catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
        }),
      ),
    shutdown: Effect.succeed(undefined),
    handoff: Effect.succeed(null),
    subscribe: (id, input) =>
      run(false, (current) =>
        Effect.tryPromise({
          try: () => subscribePromise(current, id, input, subscriptions, connect),
          catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
        }),
      ),
  }
}

/** Whether `cwd` is a folder on the machine, following a final symlink as the terminal program does. */
const folder = (commands: MachineCommand.Interface, machine: Environment.ID, cwd: string) =>
  Effect.gen(function* () {
    const environment = yield* commands.environment(machine)
    if (!environment) return false
    const real = yield* commands.call(machine, { call: "realpath", path: cwd })
    if (typeof real !== "string") return false
    return (yield* environment.files.stat(real)).type === "directory"
  }).pipe(Effect.orElseSucceed(() => false))

const layer = (options?: PersistentPty.Options) =>
  Layer.effect(
    PersistentPty.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const commands = yield* MachineCommand.Service
      const sessions = yield* SessionStore.Service
      const scope = yield* Scope.Scope
      const local = Context.get(
        yield* Layer.build(options === undefined ? PersistentPty.layer : PersistentPty.layerWith(options)),
        PersistentPty.Service,
      )
      const context = yield* Effect.context<Global.Service>()
      const subscriptions = new Set<() => void>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const end of subscriptions) end()
        }),
      )
      const machines = new Map<string, PersistentPty.Interface>()
      const building = Semaphore.makeUnsafe(1)
      const runFork = yield* FiberSet.makeRuntime()

      /**
       * A client's attachment to a machine's terminal that lasts through a dropped link, as the terminal does: when its
       * connection ends with the link, it is taken up again from the last byte that arrived once the link is back, and
       * what was printed meanwhile follows. The client sees a pause. It ends for good when the terminal exits or goes.
       */
      const lasting = (
        service: PersistentPty.Interface,
        id: Pty.ID,
        input: Parameters<PersistentPty.Interface["attach"]>[1],
      ) =>
        Effect.gen(function* () {
          let cursor = input.cursor
          let exited = false
          let detached = false
          let current: PersistentPty.Attachment | undefined
          const onEvent: typeof input.onEvent = (event) => {
            if (event.type === "output") cursor = event.end
            if (event.type === "exited") exited = true
            input.onEvent(event)
          }
          const onEnd = () => {
            if (detached) return
            if (exited) return input.onEnd()
            runFork(again)
          }
          const again: Effect.Effect<void> = Effect.gen(function* () {
            while (!detached) {
              const next = yield* service.attach(id, { ...input, cursor, onEvent, onEnd }).pipe(
                Effect.map((attachment) => ({ attachment })),
                Effect.catchTags({
                  "PersistentPty.NotFoundError": () => Effect.succeed({ gone: true as const }),
                  // The link isn't back yet: each try already waits for it as a call does.
                  "PersistentPty.UnavailableError": () =>
                    Effect.sleep(Duration.seconds(1)).pipe(Effect.as({ retry: true as const })),
                }),
              )
              if ("gone" in next) return input.onEnd()
              if (!("attachment" in next)) continue
              const attachment = next.attachment
              if (detached) return attachment.detach()
              current = attachment
              if (attachment.replay.data.length > 0)
                onEvent({
                  type: "output",
                  start: Math.max(attachment.replay.requestedOffset, attachment.replay.availableOffset),
                  end: attachment.replay.endOffset,
                  data: attachment.replay.data,
                })
              cursor = Math.max(cursor, attachment.replay.endOffset)
              attachment.activate()
              return
            }
          })
          const first = yield* service.attach(id, { ...input, onEvent, onEnd })
          current = first
          cursor = first.replay.endOffset
          return {
            ...first,
            detach: () => {
              detached = true
              current?.detach()
            },
          }
        })

      const on = (machine: string) =>
        Effect.suspend(() => {
          const found = machines.get(machine)
          if (found) return Effect.succeed(found)
          return building.withPermit(
            Effect.gen(function* () {
              const again = machines.get(machine)
              if (again) return again
              const id = Environment.ID.make(machine)
              const built = yield* Layer.buildWithScope(
                PersistentPty.layerOn({
                  transport: transport(commands, id, subscriptions),
                  directory: (cwd) => folder(commands, id, cwd),
                  shell: commands.ready(id).pipe(
                    Effect.map((hello) => hello.shell ?? "sh"),
                    Effect.orElseSucceed(() => "sh"),
                  ),
                }).pipe(
                  Layer.provide(Layer.succeed(Bus.Service, outerBus(machine, bus))),
                  Layer.provide(Layer.succeedContext(context)),
                ),
                scope,
              )
              const service = Context.get(built, PersistentPty.Service)
              machines.set(machine, service)
              return service
            }),
          )
        })

      /**
       * The machine a chat works on and the folder there: the one it entered (workspace spec
       * `docs/specs/enter-remote-folder.md`), or its Location's; undefined for the service's own computer.
       */
      const placeOf = (sessionID: Session.ID) =>
        sessions.get(sessionID).pipe(
          Effect.map((session) => {
            if (!session) return undefined
            if (session.inside) return { machine: session.inside.machine, folder: session.inside.folder as string }
            const named = MachinePlacePath.parse(session.location.directory)
            return named ? { machine: named.machine, folder: named.path } : undefined
          }),
        )
      const machineOf = (sessionID: Session.ID) => placeOf(sessionID).pipe(Effect.map((place) => place?.machine))

      /** Runs `use` on the terminal's computer, with the id it has there, and names what it gives as clients do. */
      const byID = <A, E>(
        id: Pty.ID,
        use: (service: PersistentPty.Interface, id: Pty.ID) => Effect.Effect<A, E>,
        outer: (machine: string, value: A) => A = (_machine, value) => value,
      ) => {
        const parsed = parse(id)
        if (!parsed) return use(local, id)
        return on(parsed.machine).pipe(
          Effect.flatMap((service) => use(service, parsed.id)),
          Effect.map((value) => outer(parsed.machine, value)),
          Effect.mapError((error) => outerError(parsed.machine, error)),
        )
      }

      const service: PersistentPty.Interface = {
        list: (sessionID) =>
          Effect.gen(function* () {
            if (sessionID === undefined) {
              const own = yield* local.list()
              const others = yield* Effect.forEach([...machines], ([machine, service]) =>
                service.list().pipe(
                  Effect.map((terminals) => terminals.map((terminal) => outerInfo(machine, terminal))),
                  Effect.orElseSucceed(() => []),
                ),
              )
              return [...own, ...others.flat()]
            }
            // A chat's terminals on every computer: one opened inside a folder stays open after it leaves.
            const machine = yield* machineOf(sessionID)
            if (machine) yield* on(machine)
            const own = yield* local.list(sessionID)
            const others = yield* Effect.forEach([...machines], ([name, service]) =>
              service.list(sessionID).pipe(
                Effect.map((terminals) => terminals.map((terminal) => outerInfo(name, terminal))),
                Effect.orElseSucceed(() => []),
              ),
            )
            return [...own, ...others.flat()]
          }),
        get: (id) => byID(id, (service, id) => service.get(id), outerInfo),
        create: (sessionID, input) =>
          Effect.gen(function* () {
            // A client names a folder on a machine as it knows it (`devbox:/root/x`); without one, a terminal opens
            // where the chat is: inside the folder it entered, or at home.
            const named = input.cwd === undefined ? undefined : MachinePlacePath.parse(input.cwd)
            const place = yield* placeOf(sessionID)
            const machine = named?.machine ?? (input.cwd === undefined ? place?.machine : undefined)
            if (!machine) return yield* local.create(sessionID, input)
            const cwd = named ? named.path : place?.folder
            const terminal = yield* (yield* on(machine)).create(sessionID, { ...input, cwd })
            return outerInfo(machine, terminal)
          }),
        write: (id, data, attachmentID) => byID(id, (service, id) => service.write(id, data, attachmentID)),
        resize: (id, cols, rows, attachmentID) =>
          byID(id, (service, id) => service.resize(id, cols, rows, attachmentID)),
        control: (id, attachmentID, cols, rows) =>
          byID(id, (service, id) => service.control(id, attachmentID, cols, rows)),
        input: (id, attachmentID, cols, rows, data) =>
          byID(id, (service, id) => service.input(id, attachmentID, cols, rows, data)),
        rename: (id, title) => byID(id, (service, id) => service.rename(id, title), outerInfo),
        snapshot: (id) =>
          byID(
            id,
            (service, id) => service.snapshot(id),
            (machine, snapshot) => ({ ...snapshot, info: outerInfo(machine, snapshot.info) }),
          ),
        read: (sessionID, lines) =>
          Effect.gen(function* () {
            const machine = yield* machineOf(sessionID)
            if (!machine) return yield* local.read(sessionID, lines)
            return outerRead(machine, yield* (yield* on(machine)).read(sessionID, lines))
          }),
        remove: (id) => byID(id, (service, id) => service.remove(id)),
        attach: (id, input) =>
          byID(
            id,
            // The service's own terminals end with their connection, as upstream's do.
            (service, inner) => (service === local ? service.attach(inner, input) : lasting(service, inner, input)),
            (machine, attachment) => ({ ...attachment, info: outerInfo(machine, attachment.info) }),
          ),
        shutdown: local.shutdown,
        handoff: local.handoff,
        handoffPrepared: local.handoffPrepared,
        createPipe: local.createPipe,
        waitPipe: local.waitPipe,
        getPipe: local.getPipe,
        signalPipe: local.signalPipe,
        setPipeMetadata: local.setPipeMetadata,
        terminatePipe: local.terminatePipe,
        listPipes: local.listPipes,
      }
      return PersistentPty.Service.of(service)
    }),
  )

export const configured = (options?: PersistentPty.Options) =>
  makeGlobalNode({
    service: PersistentPty.Service,
    layer: layer(options),
    deps: [Bus.node, Global.node, MachineCommand.node, SessionStore.node],
  })

export const node = configured()
