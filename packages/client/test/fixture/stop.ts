import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { Service as EffectService } from "../../src/effect/service"
import { Service as PromiseService } from "../../src/promise/service"

// Stops the service registered in a file with one of the clients, for a test that has it run elsewhere, and prints why
// it did not.
const [client, file] = process.argv.slice(2)
const stopped =
  client === "effect"
    ? Effect.runPromise(EffectService.stop({ file }).pipe(Effect.provide(NodeFileSystem.layer)))
    : PromiseService.stop({ file })
await stopped.then(
  () => console.log("stopped"),
  (error: Error) => console.log(error.message),
)
