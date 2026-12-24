import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { StoreThread } from "@opencode/core/database/store-thread"
import { bundleStoreWorker, LIGHT, storeWorkerPlugin } from "../script/store-worker-bundle"

// The store thread as a release has it: its own bundle, with stand-ins for what it never runs. All that holds of the
// thread's events holds with it, so their tests run once more here.

const before = StoreThread.entry.url
const bundle = await bundleStoreWorker()
// The program's build minifies it once more, together with the program (cli/script/build.ts).
const built = await Bun.build({
  entrypoints: [path.join(import.meta.dir, "../../cli/src/store-worker.ts")],
  target: "bun",
  format: "esm",
  minify: true,
  splitting: true,
  plugins: [storeWorkerPlugin(bundle)],
})
const made = { folder: "", bundle }
beforeAll(async () => {
  made.folder = await mkdtemp(path.join(os.tmpdir(), "store-worker-bundle-"))
  for (const output of built.outputs) await writeFile(path.join(made.folder, output.path), await output.text())
  StoreThread.entry.url = pathToFileURL(path.join(made.folder, "store-worker.js"))
})
afterAll(async () => {
  StoreThread.entry.url = before
  await rm(made.folder, { recursive: true, force: true })
})

test("the store thread's bundle has none of what it never runs", () => {
  const named = made.bundle.inputs.map((file) => path.resolve(file).replaceAll("\\", "/"))
  for (const each of [
    "/psychoscript/",
    "/@aws-sdk/",
    "/@smithy/",
    "/google-auth-library/",
    "/ai/src/providers/",
    "/ai/src/protocols/anthropic-messages.ts",
  ])
    expect(named.filter((file) => file.includes(each))).toEqual([])
  // Each stand-in still has something to stand in for.
  for (const file of Object.keys(LIGHT)) expect(named.some((other) => other.endsWith(`/${file}`))).toBe(true)
  // 1.6 MB when it was made.
  expect(made.bundle.code.length).toBeLessThan(2_500_000)
})

await import("./store-events.test.js")
