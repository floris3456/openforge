import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"

// Task 2gxea2qs4gy6: a tree's chats in many locations read what waits on the person in one request per kind, and
// syncs asked for while it runs share one more; a service without those lists is read per location.

type Listener = (event: { name: OpenCodeEvent["type"]; details: OpenCodeEvent }) => void

const LOCATIONS = 12
const sessionIDs = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `ses_${prefix}${index}`)
const locationOf = (sessionID: string) => `/project/worktrees/${Number(sessionID.replace(/\D/g, "")) % LOCATIONS}`

/** A data layer over a fake service that holds each list of every location until `release`. */
function fixture(input: { everywhere: boolean }) {
  const listeners = new Set<Listener>()
  const asked: string[] = []
  const held: Array<() => void> = []
  const permission = (sessionID: string) => ({ id: `per_${sessionID}`, sessionID, action: "shell", resources: ["x"] })
  const api = OpenCode.make({
    baseUrl: "http://openforge.local",
    fetch: async (request, init) => {
      const url = new URL((request instanceof Request ? request : new Request(request, init)).url)
      asked.push(`${url.pathname}${url.search}`)
      const own = url.pathname.match(/^\/api\/session\/(ses_\w+)$/)?.[1]
      if (own)
        return Response.json({
          data: {
            id: own,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
            location: { directory: locationOf(own) },
          },
        })
      if (url.pathname === "/api/experimental/permission/request") {
        if (!input.everywhere) return new Response(null, { status: 404 })
        await new Promise<void>((resolve) => held.push(resolve))
        return Response.json({ data: ["ses_a3", "ses_b1", "ses_z9"].map(permission) })
      }
      if (url.pathname === "/api/permission/request") {
        const directory = url.searchParams.get("location[directory]")!
        const data = ["ses_a3", "ses_b1"].filter((id) => locationOf(id) === directory).map(permission)
        return Response.json({ location: { directory }, data })
      }
      return Response.json({ data: [] })
    },
  })
  return createRoot((dispose) => ({
    data: createData({
      api: () => api,
      directory: "/project",
      // What a reconnect reads besides (the location, its projects) this fake answers with nothing useful.
      onError: () => undefined,
      event: {
        on: () => () => {},
        listen: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    }),
    asked,
    /** Answers every list of every location held so far. */
    release: () => held.splice(0).forEach((resolve) => resolve()),
    waiting: () => held.length,
    emit: (type: OpenCodeEvent["type"]) => {
      const event = { id: `evt_${type}`, created: Date.now(), type, data: {} } as OpenCodeEvent
      listeners.forEach((listener) => listener({ name: type, details: event }))
    },
    dispose,
  }))
}

const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await Bun.sleep(1)
  }
}

test("chats in many locations read their pending permissions in one request; syncs meanwhile share one more", async () => {
  const setup = fixture({ everywhere: true })
  try {
    const first = setup.data.session.permission.syncMany(sessionIDs("a", 40))
    await until(() => setup.waiting() === 1)
    // Three bursts while the first read runs: they wait, together, for one read behind it.
    const more = [
      setup.data.session.permission.syncMany(sessionIDs("b", 10)),
      setup.data.session.permission.syncMany(sessionIDs("c", 10)),
      setup.data.session.permission.syncMany([...sessionIDs("a", 40), ...sessionIDs("d", 10)]),
    ]
    await Bun.sleep(10)
    expect(setup.asked).toEqual(["/api/experimental/permission/request"])
    setup.release()
    await first
    await until(() => setup.waiting() === 1)
    setup.release()
    await Promise.all(more)
    expect(setup.asked).toEqual(["/api/experimental/permission/request", "/api/experimental/permission/request"])
    expect(setup.data.session.permission.list("ses_a3")?.map((request) => request.id)).toEqual(["per_ses_a3"])
    expect(setup.data.session.permission.list("ses_b1")?.map((request) => request.id)).toEqual(["per_ses_b1"])
    expect(setup.data.session.permission.list("ses_c4")).toEqual([])
    // A chat of another tree is not held.
    expect(setup.data.session.permission.list("ses_z9")).toBeUndefined()
    // Synced chats aren't read again.
    await setup.data.session.permission.syncMany([...sessionIDs("a", 40), ...sessionIDs("b", 10)])
    expect(setup.asked).toHaveLength(2)
  } finally {
    setup.dispose()
  }
})

test("a service without the list of every location is read per location, and asked for that list again only after it reconnects", async () => {
  const setup = fixture({ everywhere: false })
  try {
    const all = [...sessionIDs("a", 30), ...sessionIDs("b", 6)]
    await Promise.all(all.map((sessionID) => setup.data.session.sync(sessionID)))
    setup.asked.splice(0)
    await setup.data.session.permission.syncMany(sessionIDs("a", 30))
    await setup.data.session.permission.syncMany(sessionIDs("b", 6))
    const everywhere = () => setup.asked.filter((path) => path === "/api/experimental/permission/request")
    expect(everywhere()).toHaveLength(1)
    expect(new Set(setup.asked.filter((path) => path.startsWith("/api/permission/request"))).size).toBe(LOCATIONS)
    expect(setup.data.session.permission.list("ses_a3")?.map((request) => request.id)).toEqual(["per_ses_a3"])
    expect(setup.data.session.permission.list("ses_b1")?.map((request) => request.id)).toEqual(["per_ses_b1"])
    setup.emit("server.connected")
    setup.data.session.permission.invalidate("ses_a5")
    await setup.data.session.permission.syncMany(["ses_a5"])
    expect(everywhere()).toHaveLength(2)
  } finally {
    setup.dispose()
  }
})
