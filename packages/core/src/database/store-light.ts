import { Context } from "effect"
import type { CodeModeRepl as Repl } from "../codemode/repl.js"
import type { Config as Settings } from "../config.js"
import type { ImageFit as Fit } from "../image/fit.js"
import type { Location as Place } from "../location.js"
import type { FSUtil as Files } from "@opencode/util/fs-util"
import path from "node:path"

// openforge (task hwhy5dzpn3xr): what the store thread's own bundle has in place of modules that its events name but
// never run there (script/store-worker-bundle.ts): with them the thread loaded the script interpreter, every
// provider's protocol and the cloud sign-ins a second time, 17 MB of memory. A stand-in has what an event touches;
// anything else of it fails by name, and the event then runs on the main thread, as one the thread declines.

const only = <A extends object>(name: string, has: A): A =>
  new Proxy(has, {
    get: (target, key, receiver) => {
      if (typeof key === "symbol" || key in target) return Reflect.get(target, key, receiver)
      throw new Error(`${name}.${key} isn't on the store thread (store-light.ts)`)
    },
  })

// Named, as the module is loaded, by the nodes of services that nothing builds there.
const node = undefined

// A service is found by its key, so these name the same ones. The thread provides none of them but the first.
export const CodeModeRepl = only("CodeModeRepl", {
  Service: Context.Service<Repl.Service, Repl.Interface>("@opencode/CodeModeRepl"),
  node,
})
export const Config = only("Config", {
  Service: Context.Service<Settings.Service, Settings.Interface>("@opencode/Config"),
})
export const Location = only("Location", {
  Service: Context.Service<Place.Service, Place.Interface>("@opencode/Location"),
})
export const DatabaseMigration = only("DatabaseMigration", {})
export const ImageFit = only("ImageFit", { available: false } satisfies Partial<typeof Fit>)

const contains: typeof Files.contains = (parent, child, platform = path) => {
  const result = platform.relative(parent, child)
  return result === "" || (!platform.isAbsolute(result) && result !== ".." && !result.startsWith(`..${platform.sep}`))
}
export const FSUtil = only("FSUtil", { contains, node })
