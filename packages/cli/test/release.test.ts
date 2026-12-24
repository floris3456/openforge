import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fakeBinary } from "./upgrade/fixture/fixture"

test("release list, keep and unkeep", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openforge-release-"))
  try {
    const releases = path.join(root, "data", "openforge", "releases")
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          ...Object.fromEntries(
            ["data", "config", "cache", "state"].map((name) => [
              `XDG_${name.toUpperCase()}_HOME`,
              path.join(root, name),
            ]),
          ),
          OPENCODE_DISABLE_CHANNEL_DB: "1",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { stdout, stderr, exitCode }
    }
    expect(await cli("release", "list")).toMatchObject({
      stdout: `No openforge release is installed in ${releases}.\n`,
      exitCode: 0,
    })

    for (const version of ["0.0.1", "0.0.2"]) await fakeBinary(path.join(releases, version, "openforge"), version)
    await fs.symlink(path.join("releases", "0.0.2"), path.join(releases, "..", "current"))
    await fs.writeFile(path.join(releases, "0.0.1", "opencode.db"), "copy")
    expect(await cli("release", "keep", "v0.0.1")).toMatchObject({
      stdout: "openforge 0.0.1 and its database copy stay until: openforge release unkeep 0.0.1\n",
      exitCode: 0,
    })
    expect((await cli("release", "list")).stdout).toMatch(/^0\.0\.2  in use\n0\.0\.1  kept    database copy of .+\n$/)

    expect(await cli("release", "unkeep", "0.0.1")).toMatchObject({ exitCode: 0 })
    expect((await cli("release", "list")).stdout).not.toContain("kept")

    const missing = await cli("release", "keep", "0.0.3")
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr + missing.stdout).toContain("openforge 0.0.3 is not installed; installed: 0.0.2, 0.0.1")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}, 60_000)
