import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { COMMAND_TOKEN_HEADER } from "@opencode/protocol/groups/pacer"
import { isolatedEnv } from "./fixture/environment"

// `openforge api` run by a chat's command says so with that command's token, in a header beside its sign-in (workspace
// task xwz38hts48hs); a person's own terminal has no token, and sends none.

const HERE = path.join(import.meta.dir, "..")
const TOKEN = ["ofcpp", "ses_api_test", "0", "made-up"].join("_")
const PASSWORD = ["api", "test", "password"].join("-")
let root: string
let server: ReturnType<typeof Bun.serve>
const seen: { readonly path: string; readonly authorization: string | null; readonly token: string | null }[] = []

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-api-command-"))
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/api/review")
        seen.push({
          path: pathname,
          authorization: request.headers.get("authorization"),
          token: request.headers.get(COMMAND_TOKEN_HEADER),
        })
      return Response.json({ version: "local", hostname: "here", pid: 1, healthy: true })
    },
  })
})

afterAll(async () => {
  await server?.stop(true)
  await fs.rm(root, { recursive: true, force: true })
})

async function api(env: Record<string, string | undefined>) {
  const args = ["api", "--server", `http://127.0.0.1:${server.port}`, "put", "/api/review", "--data", "{}"]
  const child = Bun.spawn([process.execPath, "run", path.join(HERE, "src/index.ts"), ...args], {
    cwd: HERE,
    env: isolatedEnv(root, { OPENCODE_PASSWORD: PASSWORD, ...env }),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { said: stdout + stderr, exitCode }
}

test("a chat's command sends its token beside its sign-in, and a person's terminal sends none", async () => {
  const authorization = `Basic ${btoa(`opencode:${PASSWORD}`)}`
  const inside = await api({
    OPENCODE_SESSION_ID: "ses_api_test",
    OPENFORGE_CPP_URL: `http://127.0.0.1:${server.port}`,
    OPENFORGE_CPP_TOKEN: TOKEN,
  })
  expect(inside.said).not.toContain(TOKEN)
  expect(inside.exitCode).toBe(0)
  expect(seen.splice(0)).toEqual([{ path: "/api/review", authorization, token: TOKEN }])
  const outside = await api({
    OPENCODE_SESSION_ID: undefined,
    OPENFORGE_CPP_URL: undefined,
    OPENFORGE_CPP_TOKEN: undefined,
  })
  expect(outside.exitCode).toBe(0)
  expect(seen.splice(0)).toEqual([{ path: "/api/review", authorization, token: null }])
}, 60_000)
