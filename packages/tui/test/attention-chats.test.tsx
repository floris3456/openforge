import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import type { OpenCodeEvent } from "@opencode/client"
import type { Attention } from "@opencode/schema/attention"
import type { Config } from "../src/config"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// openforge (notifications step 2, fixes 1 and 2; task "Notify once, shown chats"): a TUI raises only the events of
// the chat it shows, with its subagents, and no permission that it accepts itself. Its other tabs raise nothing. The
// whole TUI runs against a fixture service, which records what the TUI reports.

const session = (id: string, parentID?: string) => ({
  id,
  title: `Chat ${id}`,
  ...(parentID && { parentID }),
  projectID: "proj_test",
  location: { directory },
  agent: "build",
  model: { providerID: "fixture", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
})

// ses_open is the chat this TUI shows; ses_child its subagent, ses_grand the subagent's; ses_other is open in no TUI.
// ses_tab is a tab this TUI doesn't show, with its subagent ses_tabchild.
const sessions = {
  ses_open: session("ses_open"),
  ses_child: session("ses_child", "ses_open"),
  ses_grand: session("ses_grand", "ses_child"),
  ses_other: session("ses_other"),
  ses_tab: session("ses_tab"),
  ses_tabchild: session("ses_tabchild", "ses_tab"),
}
type Chat = keyof typeof sessions

async function setup(permissions: "prompt" | "autoaccept", options: { tabs?: Chat[] } = {}) {
  const reported: Attention.Occurrence[] = []
  const replies: string[] = []
  const served = new Set<string>()
  const changed = Promise.withResolvers<void>()
  let wake = changed
  // The tab list every TUI on the machine shares, there before the TUI starts.
  const state = options.tabs ? await tmpdir() : undefined
  if (state && options.tabs) {
    await mkdir(`${state.path}/test/tui`, { recursive: true })
    await Bun.write(
      `${state.path}/test/tui/tabs.json`,
      JSON.stringify({
        global: {
          tabs: options.tabs.map((sessionID) => ({ sessionID, title: sessions[sessionID].title })),
          unread: {},
        },
        cwd: {},
      }),
    )
  }
  const children = (parentID: string) =>
    Object.values(sessions).filter((info) => "parentID" in info && info.parentID === parentID)
  const app = await createAppFixture({
    config: {
      animations: false,
      tabs: options.tabs ? { mode: "on", scope: "global" } : { mode: "off" },
      session: { sidebar: "hide", permissions },
      // Subagent done is off by default; on here, two levels deep, so a subagent's own subagent raises it.
      attention: { notifications: true, sound: true, events: { subagent_done: { notification: true, levels: 2 } } },
    } as Config.Info,
    args: { sessionID: "ses_open" },
    state: state?.path,
    fetch: async (url, request) => {
      served.add(url.pathname)
      const notify = () => {
        wake.resolve()
        wake = Promise.withResolvers<void>()
      }
      if (url.pathname === "/api/experimental/attention/occurrence") {
        reported.push((await request.json()) as Attention.Occurrence)
        notify()
        // A --desktop player follows, so the TUI itself plays and shows nothing.
        return json({ data: { sound: true, desktop: true } })
      }
      const reply = url.pathname.match(/^\/api\/session\/(ses_\w+)\/permission\/(\w+)\/reply$/)
      if (reply) {
        replies.push(`${reply[1]}/${reply[2]}`)
        notify()
        return new Response(null, { status: 204 })
      }
      const parentID = url.searchParams.get("parentID")
      if (url.pathname === "/api/session" && parentID) return json({ data: children(parentID), cursor: {} })
      const info = url.pathname.match(/^\/api\/session\/(ses_\w+)$/)?.[1]
      if (info && info in sessions) {
        notify()
        return json({ data: sessions[info as Chat] })
      }
      if (/^\/api\/session\/ses_\w+\/(permission|form|inbox)$/.test(url.pathname)) {
        notify()
        return json({ data: [] })
      }
      // The subagents' pending permissions and forms come in one list each for their location.
      if (url.pathname === "/api/permission/request" || url.pathname === "/api/form") {
        notify()
        return json({ location: { directory }, data: [] })
      }
      if (/^\/api\/session\/ses_\w+\/message$/.test(url.pathname)) return json({ data: [], cursor: {} })
      return undefined
    },
  })
  // The state folder goes after the TUI that writes to it.
  const fixture = {
    ...app,
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]()
      await state?.[Symbol.asyncDispose]()
    },
  }
  await fixture.ready
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 10_000
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("timed out")
      await Promise.race([wake.promise, Bun.sleep(50)])
    }
  }
  // The route has loaded the chat it shows and its subagent's permissions.
  await until(() => served.has("/api/session/ses_open") && served.has("/api/permission/request"))
  let seq = 0
  const durable = (sessionID: string) => ({ aggregateID: sessionID, seq: ++seq, version: 1 as const })
  return {
    fixture,
    reported,
    replies,
    served,
    until,
    done(sessionID: Chat) {
      fixture.events.emit({
        id: `evt_done_${++seq}`,
        created: seq,
        type: "session.execution.succeeded",
        durable: durable(sessionID),
        data: { sessionID },
      } as OpenCodeEvent)
    },
    created(sessionID: Chat) {
      const info = sessions[sessionID]
      fixture.events.emit({
        id: `evt_created_${sessionID}`,
        created: ++seq,
        type: "session.created",
        durable: durable(sessionID),
        data: { ...info, sessionID, slug: sessionID, version: "test" },
      } as OpenCodeEvent)
    },
    ask(sessionID: Chat, id: string) {
      fixture.events.emit({
        id: `evt_ask_${id}`,
        created: ++seq,
        type: "permission.asked",
        data: { id, sessionID, action: "shell", resources: [], metadata: {}, save: [] },
      } as OpenCodeEvent)
    },
    kinds: () => reported.map((occurrence) => `${occurrence.kind}:${occurrence.sessionID}`),
  }
}

test("a TUI raises only the events of the chat it shows, its subagents' at any depth included", async () => {
  const tui = await setup("prompt")
  await using _ = tui.fixture
  // The subagent's subagent starts while the TUI runs, so the TUI knows it as a subagent.
  tui.created("ses_grand")
  await tui.until(() => tui.served.has("/api/session/ses_grand"))
  tui.done("ses_other")
  tui.done("ses_grand")
  tui.done("ses_open")
  await tui.until(
    () => tui.kinds().includes("done:ses_open") && tui.reported.some((item) => item.sessionID === "ses_grand"),
  )
  expect(tui.kinds().toSorted()).toEqual(["done:ses_open", "subagent_done:ses_grand"])
})

// The owner, 2026-12-10: "I get desktop and sound notifications from chats that aren't even open on the screen". The
// tab list is shared by every TUI on the machine, so a tab is no sign that anyone looks at its chat.
test("a chat in a tab this TUI doesn't show raises nothing, nor do its subagents", async () => {
  const tui = await setup("prompt", { tabs: ["ses_open", "ses_tab"] })
  await using _ = tui.fixture
  await tui.until(() => tui.served.has("/api/session/ses_tab"))
  tui.created("ses_tabchild")
  tui.created("ses_grand")
  await tui.until(() => tui.served.has("/api/session/ses_tabchild") && tui.served.has("/api/session/ses_grand"))
  tui.done("ses_tabchild")
  tui.done("ses_tab")
  // The shown chat's events come last, a subagent as deep as the tab's among them; by then the tab's events have gone
  // the same way.
  tui.done("ses_grand")
  tui.done("ses_open")
  await tui.until(() => tui.kinds().includes("done:ses_open") && tui.kinds().includes("subagent_done:ses_grand"))
  expect(tui.kinds().toSorted()).toEqual(["done:ses_open", "subagent_done:ses_grand"])
})

test("the chat it shows still raises with its subagents at any depth, while it has other tabs", async () => {
  const tui = await setup("prompt", { tabs: ["ses_tab", "ses_open"] })
  await using _ = tui.fixture
  tui.created("ses_grand")
  await tui.until(() => tui.served.has("/api/session/ses_grand"))
  tui.done("ses_grand")
  tui.done("ses_child")
  await tui.until(() => tui.reported.length >= 2)
  expect(tui.kinds().toSorted()).toEqual(["subagent_done:ses_child", "subagent_done:ses_grand"])
})

test("with autoaccept, a permission the TUI accepts itself raises nothing; one that waits for you raises one", async () => {
  const tui = await setup("autoaccept")
  await using _ = tui.fixture
  tui.ask("ses_child", "per_auto")
  await tui.until(() => tui.replies.length >= 1)
  expect(tui.replies).toEqual(["ses_child/per_auto"])
  tui.done("ses_open")
  await tui.until(() => tui.reported.length >= 1)
  expect(tui.kinds()).toEqual(["done:ses_open"])
})

test("in prompt mode every permission of the chat it shows raises one occurrence", async () => {
  const tui = await setup("prompt")
  await using _ = tui.fixture
  tui.ask("ses_child", "per_one")
  await tui.until(() => tui.reported.length >= 1)
  tui.ask("ses_open", "per_two")
  await tui.until(() => tui.reported.length >= 2)
  expect(tui.kinds()).toEqual(["permission:ses_child", "permission:ses_open"])
  expect(tui.replies).toEqual([])
})

test("a TUI registers the chat it shows for phone notifications once server.connected carries a stream ID", async () => {
  const watched: unknown[] = []
  const wake = Promise.withResolvers<void>()
  const app = await createAppFixture({
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } } as Config.Info,
    args: { sessionID: "ses_open" },
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/attention/watch") {
        watched.push(await request.json())
        wake.resolve()
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/session/ses_open") return json({ data: sessions.ses_open })
      if (/^\/api\/session\/ses_\w+\/(permission|form|inbox|message)$/.test(url.pathname)) return json({ data: [] })
      if (url.pathname === "/api/permission/request" || url.pathname === "/api/form")
        return json({ location: { directory }, data: [] })
      return undefined
    },
  })
  await using _ = app
  await app.ready
  app.events.emit({
    id: "evt_connected_stream",
    type: "server.connected",
    data: { stream: "stream-tui-1" },
  } as OpenCodeEvent)
  await Promise.race([wake.promise, Bun.sleep(5_000)])
  expect(watched).toEqual([{ stream: "stream-tui-1", sessionIDs: ["ses_open"] }])
})

// One sound per reply (the workspace's task fjc9tkekv053): the service learns from the TUI that the person is at the PC.
test("a TUI says that the person is at the PC as they use it, and again on a new stream", async () => {
  const said: unknown[] = []
  const app = await createAppFixture({
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: { sidebar: "hide" },
    } as Config.Info,
    args: { sessionID: "ses_open" },
    fetch: async (url, request) => {
      if (url.pathname === "/api/experimental/attention/front") {
        said.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/experimental/attention/watch") return new Response(null, { status: 204 })
      if (url.pathname === "/api/session/ses_open") return json({ data: sessions.ses_open })
      if (/^\/api\/session\/ses_\w+\/(permission|form|inbox|message)$/.test(url.pathname)) return json({ data: [] })
      if (url.pathname === "/api/permission/request" || url.pathname === "/api/form")
        return json({ location: { directory }, data: [] })
      return undefined
    },
  })
  await using _ = app
  await app.ready
  const connect = (stream: string) =>
    app.events.emit({ id: `evt_${stream}`, type: "server.connected", data: { stream } } as OpenCodeEvent)
  const until = async (count: number) => {
    for (let i = 0; i < 100 && said.length < count; i++) await Bun.sleep(20)
  }
  connect("one")
  await Bun.sleep(50)
  expect(said).toEqual([])
  app.mockInput.pressKey("a")
  app.mockInput.pressKey("b")
  await until(1)
  connect("two")
  await until(2)
  expect(said).toEqual([
    expect.objectContaining({ stream: "one", at: "pc", front: true }),
    // Connecting again is no use of it: the new stream hears how long ago they used it.
    { stream: "two", at: "pc", front: true, ago: expect.any(Number) },
  ])
})
