import path from "node:path"
import type { BunPlugin } from "bun"

// openforge (task hwhy5dzpn3xr): the store thread as a bundle of its own. In the program's own build it would share
// chunks with the service and load all that its modules name; here the few heavy ones it never runs are stand-ins.

const core = path.resolve(import.meta.dirname, "..")
const light = path.join(core, "src/database/store-light.ts").replaceAll("\\", "/")

/** Each module that has a stand-in, by the end of its path, and the name it exports. */
export const LIGHT = {
  "core/src/codemode/repl.ts": "CodeModeRepl",
  "core/src/config.ts": "Config",
  "core/src/database/migration.ts": "DatabaseMigration",
  "core/src/image/fit.ts": "ImageFit",
  "core/src/location.ts": "Location",
  "util/src/fs-util.ts": "FSUtil",
}

/** What an event takes of the model package's door for openforge. */
const MODELS = `export * as EventLoop from "./utils/event-loop.js"
export { StartBinding } from "./protocols/start-binding.js"`

const standIns: BunPlugin = {
  name: "store-thread-stand-ins",
  setup(build) {
    build.onLoad({ filter: /(core|util|ai)[/\\]src[/\\].*\.ts$/ }, async ({ path: file }) => {
      const at = file.replaceAll("\\", "/")
      const found = Object.entries(LIGHT).find(([end]) => at.endsWith(`/${end}`))
      if (found) return { loader: "ts", contents: `export { ${found[1]} } from ${JSON.stringify(light)}` }
      if (at.endsWith("/ai/src/openforge.ts")) return { loader: "ts", contents: MODELS }
      return { loader: "ts", contents: await Bun.file(file).text() }
    })
  },
}

export async function bundleStoreWorker() {
  const result = await Bun.build({
    entrypoints: [path.join(core, "src/database/store-worker.ts")],
    target: "bun",
    format: "esm",
    metafile: true,
    plugins: [standIns],
  })
  const [output] = result.outputs
  if (!output || result.outputs.length !== 1) throw new Error("the store thread's bundle isn't one file")
  return { code: await output.text(), inputs: Object.keys(result.metafile!.inputs) }
}

/** Puts the bundle in place of the program's own entrypoint for the thread, whose build then minifies it. */
export const storeWorkerPlugin = (worker: { readonly code: string }): BunPlugin => ({
  name: "openforge-store-worker",
  setup(build) {
    build.onLoad({ filter: /cli[/\\]src[/\\]store-worker\.ts$/ }, () => ({ loader: "js", contents: worker.code }))
  },
})
