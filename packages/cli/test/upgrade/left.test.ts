// The service of a release whose database copy was never put back, started by a screen still open on that release.
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { OPENCODE_VERSION } from "../../src/version"
import { isolatedEnv } from "../fixture/environment"
import { tmpdir } from "../fixture/tmpdir"

test("a release that was left does not start on the database the next one changed", async () => {
  await using root = await tmpdir()
  const env = isolatedEnv(root.path)
  const data = path.join(env.XDG_DATA_HOME!, "openforge")
  const database = env.OPENCODE_DB!
  const partial = path.join(data, "releases", OPENCODE_VERSION, `${path.basename(database)}.partial`)
  await fs.mkdir(path.dirname(partial), { recursive: true })
  await fs.symlink("releases/99.0.0", path.join(data, "current"))
  await fs.writeFile(partial, "")
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../src/index.ts"), "serve", "--service"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(stderr).toContain(`openforge ${OPENCODE_VERSION} does not start: 99.0.0 may have changed its database`)
  expect(stderr).toContain(`The database is ${database}. What ${OPENCODE_VERSION} left is in ${partial}.`)
  expect(stderr).toContain(`upgrade ${OPENCODE_VERSION} --restore-database`)
  expect(code).toBe(1)
  expect(await Bun.file(database).exists()).toBe(false)
})
