import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

/**
 * The file of our own build of the watch library that a Linux target's program holds
 * (packages/core/src/filesystem/watcher-binding.ts). Fails when it is missing or isn't the one its build script made:
 * the published one can hold the program for good, so nothing takes its place.
 */
export async function watcherLibrary(
  target: { readonly arch: string; readonly abi?: "musl" },
  folder = path.resolve(import.meta.dirname, "../../core/native/watcher"),
) {
  const name = `linux-${target.arch}-${target.abi ?? "glibc"}/watcher.node`
  const expected = (await readFile(path.join(folder, "SHA256SUMS"), "utf8"))
    .split("\n")
    .find((line) => line.endsWith(`  ${name}`))
    ?.split("  ")[0]
  if (!expected) throw new Error(`The watch library ${name} has no sum in SHA256SUMS`)
  const file = path.join(folder, name)
  const bytes = await readFile(file).catch((cause) => {
    throw new Error(`The watch library ${file} is missing`, { cause })
  })
  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    throw new Error(`The watch library ${file} isn't the file SHA256SUMS names`)
  return file
}

/** Fails unless the built `program` holds all of `library`, byte for byte. */
export async function verifyWatcherLibrary(program: string, library: string) {
  if (!(await readFile(program)).includes(await readFile(library)))
    throw new Error(`${program} doesn't hold the watch library ${library}`)
}
