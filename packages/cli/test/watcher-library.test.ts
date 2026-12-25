import { expect, test } from "bun:test"
import { copyFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { collectNodeAssets } from "../script/node-assets"
import { verifyWatcherLibrary, watcherLibrary } from "../script/watcher-library"
import { nodeTarget } from "../src/node/target"

const native = path.resolve(import.meta.dir, "../../core/native/watcher")

async function copied() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "watcher-library-"))
  await cp(native, folder, { recursive: true })
  return { folder, [Symbol.asyncDispose]: () => rm(folder, { recursive: true, force: true }) }
}

test("a build for Linux takes our own watch library, each target its own", async () => {
  for (const arch of ["arm64", "x64"] as const) {
    expect(await watcherLibrary({ arch })).toBe(path.join(native, `linux-${arch}-glibc`, "watcher.node"))
    expect(await watcherLibrary({ arch, abi: "musl" })).toBe(path.join(native, `linux-${arch}-musl`, "watcher.node"))
  }
  // `collectNodeAssets` resolves every native package of the target, which only the host's own architecture has installed.
  if (process.platform === "linux" && (process.arch === "arm64" || process.arch === "x64")) {
    const target = nodeTarget("linux", process.arch)
    expect(await watcherLibrary({ arch: process.arch })).toBe(
      (await collectNodeAssets(target)).find((asset) => asset.key === target.parcelWatcherAsset)!.source,
    )
  }
})

test("a build stops when the file is missing, has another sum or none", async () => {
  await using copy = await copied()
  const file = path.join(copy.folder, "linux-x64-glibc", "watcher.node")
  await copyFile(path.join(copy.folder, "linux-x64-musl", "watcher.node"), file)
  await expect(watcherLibrary({ arch: "x64" }, copy.folder)).rejects.toThrow("isn't the file")
  await rm(file)
  await expect(watcherLibrary({ arch: "x64" }, copy.folder)).rejects.toThrow("is missing")
  await writeFile(path.join(copy.folder, "SHA256SUMS"), "")
  await expect(watcherLibrary({ arch: "arm64" }, copy.folder)).rejects.toThrow("has no sum")
})

test("a program that doesn't hold the whole file is refused", async () => {
  await using copy = await copied()
  const library = await watcherLibrary({ arch: "x64" })
  const bytes = await readFile(library)
  const program = path.join(copy.folder, "program")
  await writeFile(program, Buffer.concat([Buffer.from("before"), bytes, Buffer.from("after")]))
  await verifyWatcherLibrary(program, library)
  await writeFile(program, Buffer.concat([Buffer.from("before"), bytes.subarray(0, -1)]))
  await expect(verifyWatcherLibrary(program, library)).rejects.toThrow("doesn't hold")
})
