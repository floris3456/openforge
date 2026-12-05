export * as MachineRelay from "./relay.js"

import { Effect } from "effect"
import type { Files } from "../environment/files.js"

// openforge: `machine.copy` and `machine.move` between computers with no peer link between their workers: a machine
// reached by a command (ssh, docker exec) has none, and neither has this server.

/** The most one read brings through this service, so a large file never sits here whole. */
export const CHUNK = 4 * 1024 * 1024

export interface End {
  readonly files: Files
  readonly path: string
}

/**
 * Copies one file from one computer to another through this service, in chunks, into a file beside the target that
 * replaces it once it is whole: a copy that fails half way leaves the target as it was.
 */
export const copy = Effect.fnUntraced(function* (from: End, to: End) {
  const partial = `${to.path}.${crypto.randomUUID().slice(0, 8)}.part`
  yield* Effect.gen(function* () {
    for (let offset = 0; ; offset += CHUNK) {
      const read = yield* from.files.read(from.path, { offset, length: CHUNK })
      yield* offset === 0 ? to.files.write(partial, read.bytes) : to.files.append(partial, read.bytes)
      if (read.bytes.length < CHUNK) break
    }
    yield* to.files.move(partial, to.path)
  }).pipe(Effect.onError(() => to.files.remove(partial).pipe(Effect.ignore)))
})
