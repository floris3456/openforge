/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { SessionMessageInfo } from "@opencode/client"
import { createEffect, createSignal, type ParentProps } from "solid-js"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider, useClient } from "../../../src/context/client"
import { DataProvider as DataProviderBase, useData } from "../../../src/context/data"
import { LocationProvider, useLocation } from "../../../src/context/location"
import { createTranscriptBound } from "../../../src/routes/session/window"
import { createApi, createEventStream, createFetch, directory, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const config = createTuiResolvedConfig({ session: { verbosity: "medium" } })
const sessionID = "session-bound"

test("a window at the bottom trims to its newest messages each time it holds twice as many, and not while away", async () => {
  const events = createEventStream()
  const history: SessionMessageInfo[] = Array.from({ length: 60 }, (_, index) => message(index))
  // The server's pages, newest first, with a cursor to the messages before each.
  const calls = createFetch((url) => {
    if (url.pathname !== `/api/session/${sessionID}/message`) return
    const end = Number(url.searchParams.get("cursor") ?? history.length)
    const start = Math.max(0, end - Number(url.searchParams.get("limit") ?? 20))
    return json({ data: history.slice(start, end).toReversed(), cursor: start > 0 ? { next: String(start) } : {} })
  }, events)
  const [atBottom, setAtBottom] = createSignal(false)
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>

  function Probe() {
    client = useClient()
    data = useData()
    createTranscriptBound({ sessionID: () => sessionID, atBottom, keep: 5 })
    return <box />
  }

  const app = await testRender(() => (
    <TestTuiContexts>
      <ClientProvider api={createApi(calls.fetch)}>
        <DataProvider>
          <Probe />
        </DataProvider>
      </ClientProvider>
    </TestTuiContexts>
  ))
  const held = () => data.session.message.list(sessionID).map((item) => item.id)
  const arrive = async (index: number) => {
    history.push(message(index))
    events.emit({
      id: `evt_${pad(index)}`,
      created: index,
      type: "session.synthetic",
      durable: { aggregateID: sessionID, seq: index, version: 1 },
      data: { sessionID, text: `note ${index}`, description: `note ${index}` },
      location: { directory },
    })
    await wait(() => data.session.message.get(sessionID, `msg_${pad(index)}`) !== undefined)
  }

  try {
    await wait(() => client.connection.status() === "connected")
    await data.session.message.sync(sessionID)
    await data.session.message.loadMore(sessionID, { all: true })
    expect(held()).toHaveLength(60)
    // Away from the bottom, the reader's history stays.
    await Bun.sleep(50)
    expect(held()).toHaveLength(60)

    setAtBottom(true)
    await wait(() => held().length === 5)
    expect(held()).toEqual(history.slice(55).map((item) => item.id))

    // New messages while at the bottom: trimmed again once over twice the kept count, every time.
    for (let index = 60; index < 66; index++) await arrive(index)
    await wait(() => held().length === 5)
    for (let index = 66; index < 72; index++) await arrive(index)
    await wait(() => held().length === 5)
    expect(held()).toEqual(history.slice(67).map((item) => item.id))

    // Scrolling up loads the older messages again, without a gap.
    setAtBottom(false)
    await data.session.message.loadMore(sessionID)
    expect(held()).toEqual(history.slice(47).map((item) => item.id))
  } finally {
    app.renderer.destroy()
  }
})

function pad(index: number) {
  return String(index).padStart(3, "0")
}

function message(index: number): SessionMessageInfo {
  return {
    type: "synthetic",
    id: `msg_${pad(index)}`,
    text: `note ${index}`,
    description: `note ${index}`,
    time: { created: index },
  }
}

async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(5)
  }
}

function DataProvider(props: ParentProps) {
  return (
    <ConfigProvider config={config}>
      <DataProviderBase directory={process.cwd()}>
        <LocationProvider>
          <SyncLocation />
          {props.children}
        </LocationProvider>
      </DataProviderBase>
    </ConfigProvider>
  )
}

function SyncLocation() {
  const data = useData()
  const location = useLocation()
  createEffect(() => location.set(data.location.default()))
  return null
}
