import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"

const native = path.join(import.meta.dir, "../../native/watcher")
const program = path.join(import.meta.dir, "../fixture/watcher-ended.ts")

/** What the program says until it ends, or until it has stood still for longer than all its work takes. */
async function said(way: string, small: string, large: string, files = "4096") {
  const child = Bun.spawn(
    ["sh", "-c", `ulimit -n ${files}; exec "$@"`, "sh", process.execPath, program, way, small, large],
    {
      stdout: "pipe",
      stderr: "inherit",
      timeout: 20_000,
      killSignal: "SIGKILL",
    },
  )
  return (await new Response(child.stdout).text()).trim().split("\n")
}

// openforge (workspace task myyzyayekxnn): the published library held the program for good once its thread had ended.
describe.skipIf(process.platform !== "linux")("the watch library's own thread", () => {
  test("a signal that reaches it ends no watch, and never holds the program", async () => {
    await using folder = await tmpdir()
    const small = path.join(folder.path, "small")
    const large = path.join(folder.path, "large")
    mkdirSync(small)
    for (let at = 0; at < 100; at++) {
      mkdirSync(path.join(large, String(at)), { recursive: true })
      for (let file = 0; file < 300; file++) writeFileSync(path.join(large, String(at), String(file)), "")
    }
    expect(await said("signal", small, large)).toEqual(["watched, 0 errors", "through"])
  }, 60_000)

  test("one that can't begin refuses the watch with the reason, and never holds the program", async () => {
    await using folder = await tmpdir()
    expect(await said("descriptors", folder.path, folder.path, "128")).toEqual([
      "Unable to open pipe: Too many open files",
      "through",
    ])
  }, 60_000)
})

test("each build of the watch library is the one its build script made", () => {
  const sums = readFileSync(path.join(native, "SHA256SUMS"), "utf8").trim().split("\n")
  expect(sums.map((line) => line.split("  ")[1])).toEqual(
    ["arm64-glibc", "arm64-musl", "x64-glibc", "x64-musl"].map((target) => `linux-${target}/watcher.node`),
  )
  for (const line of sums) {
    const [sum, file] = line.split("  ") as [string, string]
    expect(
      createHash("sha256")
        .update(readFileSync(path.join(native, file)))
        .digest("hex"),
    ).toBe(sum)
  }
})
