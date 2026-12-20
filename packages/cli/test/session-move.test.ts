import { expect, test } from "bun:test"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"

// `session move` (the workspace's spec session-move.md): the chat exported from its service and imported into the
// target, and only once the target holds it, the original archived with where it went. Two services as local fakes.

const info = {
  id: "ses_move_test",
  projectID: "global",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  title: "Blender screenshots",
  location: { directory: "/home/person/work" },
  metadata: { kept: "as it was" },
}
const transfer = { info, messages: [{ id: "msg_first", type: "user", text: "First", time: { created: 1 } }] }
const status = () =>
  Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })

type Seen = { method: string; path: string; body?: unknown }

/** The chat's own service: it holds the chat, with the switch on or off and the chat idle or at work. */
function source(options: { flag?: boolean; active?: boolean; archived?: boolean } = {}) {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined)
      seen.push({ method: request.method, path: url.pathname, body })
      if (url.pathname === "/api/info") return status()
      if (url.pathname === "/api/experimental/flag")
        return Response.json({ data: { full_codemode: false, session_move: options.flag ?? true } })
      if (url.pathname === "/api/session/active")
        return Response.json({ data: options.active ? { [info.id]: { type: "busy" } } : {} })
      if (url.pathname === `/api/session/${info.id}` && request.method === "GET")
        return Response.json({ data: options.archived ? { ...info, time: { ...info.time, archived: 5 } } : info })
      if (url.pathname === `/api/session/${info.id}` && request.method === "PATCH")
        return new Response(null, { status: 204 })
      if (url.pathname === `/api/experimental/session/${info.id}/export`) return Response.json({ data: transfer })
      return new Response("Not found", { status: 404 })
    },
  })
  return { server, seen }
}

/** The service the chat moves to: it takes the import, or refuses it (409: it holds that chat already). */
function target(options: { refuse?: number } = {}) {
  const seen: Seen[] = []
  let held = false
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined)
      seen.push({ method: request.method, path: url.pathname, body })
      if (url.pathname === "/api/info") return status()
      if (url.pathname === "/api/experimental/session/import") {
        if (options.refuse) return new Response("refused", { status: options.refuse })
        held = true
        return Response.json({ data: info })
      }
      if (url.pathname === `/api/session/${info.id}` && held) return Response.json({ data: info })
      return new Response("Not found", { status: 404 })
    },
  })
  return { server, seen }
}

function run(args: string[]) {
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  })
  return Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
}

const move = (from: string, to: string, ...more: string[]) =>
  run(["session", "move", info.id, "--to", to, "--server", from, ...more])
const archives = (seen: Seen[]) => seen.filter((s) => s.method === "PATCH")

test("moves the chat, and archives the original with where it went once the target holds it", async () => {
  const from = source()
  const to = target()
  try {
    const [stdout, stderr, code] = await move(
      from.server.url.toString(),
      to.server.url.toString(),
      "--directory",
      "/root/work",
    )
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(stdout).toContain(`Moved session ${info.id} to ${to.server.url}`)
    const imported = to.seen.find((s) => s.path === "/api/experimental/session/import")?.body as Record<string, unknown>
    expect(imported).toEqual({ ...transfer, location: { directory: "/root/work" } })
    // the target confirmed before the original changed: the read back on the target comes before the archive
    const patch = archives(from.seen)
    expect(patch).toHaveLength(1)
    const body = patch[0]!.body as { archived: boolean; metadata: Record<string, unknown> }
    expect(body.archived).toBe(true)
    expect(body.metadata.kept).toBe("as it was")
    expect(body.metadata.moved).toMatchObject({ to: to.server.url.toString(), directory: "/root/work" })
    expect(typeof (body.metadata.moved as { at: unknown }).at).toBe("number")
  } finally {
    await from.server.stop(true)
    await to.server.stop(true)
  }
}, 20_000)

test("a target that refuses the import, or holds the chat already, leaves the original as it was", async () => {
  for (const refuse of [409, 500]) {
    const from = source()
    const to = target({ refuse })
    try {
      const [, stderr, code] = await move(from.server.url.toString(), to.server.url.toString())
      expect(code).toBe(1)
      expect(stderr).toContain(refuse === 409 ? "already holds" : "nothing changed here")
      expect(archives(from.seen)).toHaveLength(0)
    } finally {
      await from.server.stop(true)
      await to.server.stop(true)
    }
  }
}, 30_000)

test("refuses while the switch is off, the chat is at work or already archived, and exports nothing", async () => {
  for (const [options, says] of [
    [{ flag: false }, "session_move"],
    [{ active: true }, "at work"],
    [{ archived: true }, "archived"],
  ] as const) {
    const from = source(options)
    const to = target()
    try {
      const [, stderr, code] = await move(from.server.url.toString(), to.server.url.toString())
      expect(code).toBe(1)
      expect(stderr).toContain(says)
      expect(from.seen.some((s) => s.path.endsWith("/export"))).toBe(false)
      expect(to.seen.some((s) => s.path === "/api/experimental/session/import")).toBe(false)
      expect(archives(from.seen)).toHaveLength(0)
    } finally {
      await from.server.stop(true)
      await to.server.stop(true)
    }
  }
}, 30_000)
