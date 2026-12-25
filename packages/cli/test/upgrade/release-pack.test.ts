import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pack } from "../../../../script/openforge/pack"

test("a program packed on another machine, at another time and with other rights, gives the same archive", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "release-pack-"))
  try {
    const at = 1_798_138_000
    const [first, second] = await Promise.all(
      [0o755, 0o775].map(async (mode, index) => {
        const program = path.join(dir, String(index), "openforge")
        await fs.mkdir(path.dirname(program))
        await fs.writeFile(program, "the program", { mode })
        await fs.chmod(program, mode)
        await fs.utimes(program, 1_000 * (index + 1), 1_000 * (index + 1))
        return await fs.readFile(await pack(program, path.join(dir, `${index}.tar.gz`), at))
      }),
    )
    expect(second!.equals(first!)).toBe(true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
