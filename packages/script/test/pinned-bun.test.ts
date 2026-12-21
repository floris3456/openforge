import { $ } from "bun"
import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

// The pre-push hook runs the Bun the repository pins (package.json's packageManager): a shell whose PATH holds another
// version still pushes when a folder above the checkout keeps the pinned one in `bin/bun`, as a workspace's tools do.
const script = path.resolve(import.meta.dir, "../../../script/pinned-bun.sh")
const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe.skipIf(process.platform === "win32")("pinned-bun.sh", () => {
  test("puts a bin/bun of the pinned version above the checkout first when PATH's bun is another", async () => {
    const root = await layout({ path: "1.0.0", pinned: "9.9.9" })
    expect(await chosen(root)).toBe(path.join(root.workspace, "bin/bun"))
  })

  test("keeps PATH's bun when it is the pinned version", async () => {
    const root = await layout({ path: "9.9.9", pinned: "9.9.9" })
    expect(await chosen(root)).toBe(path.join(root.other, "bun"))
  })

  test("keeps PATH's bun when no folder above holds the pinned one", async () => {
    const root = await layout({ path: "1.0.0", pinned: "2.0.0" })
    expect(await chosen(root)).toBe(path.join(root.other, "bun"))
  })
})

/** A workspace holding `bin/bun` of version `pinned`, a checkout in it pinning 9.9.9, and another bun first on PATH. */
async function layout(input: { path: string; pinned: string }) {
  const workspace = await mkdtemp(path.join(tmpdir(), "opencode-pinned-bun-"))
  cleanup.push(workspace)
  const checkout = path.join(workspace, "repos/openforge")
  const other = path.join(workspace, "elsewhere")
  await Promise.all([mkdir(checkout, { recursive: true }), mkdir(path.join(workspace, "bin")), mkdir(other)])
  await Bun.write(path.join(checkout, "package.json"), JSON.stringify({ packageManager: "bun@9.9.9" }, null, 2))
  await fake(path.join(workspace, "bin/bun"), input.pinned)
  await fake(path.join(other, "bun"), input.path)
  return { workspace, checkout, other }
}

async function fake(file: string, version: string) {
  await Bun.write(file, `#!/bin/sh\n[ "$1" = --version ] && echo ${version}\nexit 0\n`)
  await chmod(file, 0o755)
}

/** The bun a hook in the checkout runs after sourcing the script. */
async function chosen(root: { checkout: string; other: string }) {
  const result = await $`env PATH=${root.other}:/usr/bin:/bin sh -c ${`. ${script} && command -v bun`}`
    .cwd(root.checkout)
    .quiet()
  return result.stdout.toString().trim()
}
