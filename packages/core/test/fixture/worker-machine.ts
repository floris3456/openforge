import { type Cause, Effect, Queue, Stream } from "effect"
import { Environment } from "../../src/environment/index"
import { MachineExtension } from "../../src/machine/extension"
import { Machine } from "../../src/machine/index"
import { Link } from "../../src/machine/link"
import type { Hello } from "../../src/machine/wire"
import { WorkerServe } from "../../src/machine/worker/serve"

/** A machine as a chat reaches it, whose real worker runs in this process: every message goes through the real frames. */
export const workerMachine = Effect.fnUntraced(function* (name: string) {
  const machine = Machine.make(Environment.ID.make(name))
  const worker = yield* Effect.acquireRelease(
    Effect.sync(() => WorkerServe.make()),
    (worker) => Effect.promise(() => worker.stop()),
  )
  const messages = yield* Queue.unbounded<Exclude<Machine.FromWorker, Hello>, Cause.Done>()
  const frames: Uint8Array[] = []
  const served = worker.connect({
    send: (message) => {
      const frame = WorkerServe.encode(message).subarray(4)
      if (message.type === "hello") return void frames.push(frame)
      Effect.runFork(
        MachineExtension.homeCodec
          .decode(frame)
          .pipe(
            Effect.flatMap((decoded) =>
              MachineExtension.isExtension(decoded) || decoded.type === "hello"
                ? Effect.void
                : Queue.offer(messages, decoded),
            ),
          ),
      )
    },
    close: () => undefined,
  })
  const parsed = Link.parseHello(frames[0]!)
  if (parsed._tag === "Rejected") throw new Error("the worker's hello was refused")
  yield* machine
    .connect({
      hello: parsed.hello,
      send: (message) =>
        Effect.runFork(
          MachineExtension.homeCodec
            .encode(message)
            .pipe(Effect.map((bytes) => served.receive(WorkerServe.decode(bytes)))),
        ),
      messages: Stream.fromQueue(messages),
    })
    .pipe(Effect.forkScoped({ startImmediately: true }))
  return { machine, worker }
})
