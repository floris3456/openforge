import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData } from "../src/solid"
import { OpenCode, type SessionInfo, type SessionMessageInfo } from "../src/promise"

const sessionID = "ses_long"

test("trims to the newest messages and loads the older ones again", async () => {
  const setup = fixture(50)
  try {
    await setup.data.session.message.sync(sessionID)
    await setup.data.session.message.loadMore(sessionID, { all: true })
    expect(ids(setup)).toEqual(setup.history.map((message) => message.id))
    const kept = setup.data.session.message.get(sessionID, "msg_045")

    await setup.data.session.message.trim(sessionID, 10)

    expect(ids(setup)).toEqual(setup.history.slice(40).map((message) => message.id))
    expect(setup.data.session.message.get(sessionID, "msg_045")).toBe(kept)
    expect(setup.data.session.message.get(sessionID, "msg_039")).toBeUndefined()
    expect(setup.data.session.message.more(sessionID)).toBe(true)

    await setup.data.session.message.loadMore(sessionID)
    expect(ids(setup)).toEqual(setup.history.slice(20).map((message) => message.id))
    await setup.data.session.message.loadMore(sessionID, { all: true })
    expect(ids(setup)).toEqual(setup.history.map((message) => message.id))
    expect(setup.data.session.message.more(sessionID)).toBe(false)
  } finally {
    setup.dispose()
  }
})

test("keeps a transcript that the newest page holds whole", async () => {
  const setup = fixture(8)
  try {
    await setup.data.session.message.sync(sessionID)
    await setup.data.session.message.trim(sessionID, 10)
    expect(ids(setup)).toEqual(setup.history.map((message) => message.id))
    expect(setup.data.session.message.more(sessionID)).toBe(false)
  } finally {
    setup.dispose()
  }
})

test("keeps everything when the caller no longer wants the trim once the page is in", async () => {
  const setup = fixture(50)
  try {
    await setup.data.session.message.sync(sessionID)
    await setup.data.session.message.loadMore(sessionID, { all: true })
    await setup.data.session.message.trim(sessionID, 10, { when: () => false })
    expect(ids(setup)).toHaveLength(50)
  } finally {
    setup.dispose()
  }
})

test("leaves a transcript that was never read alone", async () => {
  const setup = fixture(50)
  try {
    await setup.data.session.message.trim(sessionID, 10)
    expect(ids(setup)).toEqual([])
    expect(setup.requests).toEqual([])
  } finally {
    setup.dispose()
  }
})

test("reads back to a message, and no further", async () => {
  const setup = fixture(900)
  try {
    await setup.data.session.message.sync(sessionID)
    await setup.data.session.message.loadMore(sessionID, { until: "msg_600" })
    // In the server's largest pages, published once.
    expect(ids(setup)[0]).toBe("msg_480")
    expect(setup.data.session.message.get(sessionID, "msg_600")).toBeDefined()
    expect(setup.data.session.message.more(sessionID)).toBe(true)
    const asked = setup.requests.length
    await setup.data.session.message.loadMore(sessionID, { until: "msg_600" })
    expect(setup.requests).toHaveLength(asked)
    // One that is gone ends at the chat's start.
    await setup.data.session.message.loadMore(sessionID, { until: "msg_gone" })
    expect(ids(setup)).toEqual(setup.history.map((message) => message.id))
  } finally {
    setup.dispose()
  }
})

function ids(setup: ReturnType<typeof fixture>) {
  return setup.data.session.message.list(sessionID).map((message) => message.id)
}

// The server's pages: newest first, each with a cursor to the messages before it.
function fixture(count: number) {
  const history: SessionMessageInfo[] = Array.from({ length: count }, (_, index) => ({
    id: `msg_${String(index).padStart(3, "0")}`,
    type: "user",
    text: `message ${index}`,
    time: { created: index },
  }))
  const requests: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.endsWith("/inbox")) return Response.json({ data: [] })
      if (!url.pathname.endsWith("/message")) return Response.json({ data: [] })
      requests.push(url.search)
      const end = Number(url.searchParams.get("cursor") ?? history.length)
      const start = Math.max(0, end - Number(url.searchParams.get("limit") ?? 20))
      return Response.json({
        data: history.slice(start, end).toReversed(),
        cursor: start > 0 ? { next: String(start) } : {},
      })
    },
  })
  return createRoot((dispose) => {
    const data = createData({
      api: () => api,
      directory: "/project",
      event: { on: () => () => {}, listen: () => () => {} },
    })
    data.session.remember(info(sessionID))
    return { data, dispose, history, requests }
  })
}

function info(id: string): SessionInfo {
  return {
    id,
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    location: { directory: "/project" },
  }
}
