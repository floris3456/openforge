/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { OpenCodeEvent } from "@opencode/client"
import { createEffect, type ParentProps } from "solid-js"
import { unwrap } from "solid-js/store"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider, useClient } from "../../../src/context/client"
import { DataProvider as DataProviderBase, useData } from "../../../src/context/data"
import { LocationProvider, useLocation } from "../../../src/context/location"
import { createSessionRows, reduceSessionRows } from "../../../src/routes/session/rows"
import { createApi, createEventStream, createFetch, directory, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const config = createTuiResolvedConfig({ session: { verbosity: "medium" } })
const sessionID = "session-live-rows"
const model = { id: "model", providerID: "provider" }
const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }

// The live appends now stand in for most rebuilds: a new step's message no longer reduces the whole transcript. What
// they build must be what a rebuild from the same messages builds.
test("live rows match a rebuild of the same messages through steps, prompts, notes and idle markers", async () => {
  const events = createEventStream()
  const calls = createFetch((url) => {
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
  }, events)
  let rows!: ReturnType<typeof createSessionRows>
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>
  let synced = false

  function Probe() {
    client = useClient()
    data = useData()
    rows = createSessionRows(
      () => sessionID,
      () => (synced = true),
    )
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

  let seq = 0
  const id = () => String(++seq).padStart(4, "0")
  const emit = (event: OpenCodeEvent) => events.emit({ ...event, location: { directory } })
  const durable = () => ({ aggregateID: sessionID, seq, version: 1 as const })
  const prompt = async (text: string) => {
    const inboxID = `msg_${id()}`
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.inbox.enqueued",
      durable: durable(),
      data: { sessionID, inboxID, item: { type: "user", payload: { text }, delivery: "steer" } },
    })
    await wait(() => data.session.message.get(sessionID, inboxID) !== undefined)
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.inbox.delivered",
      durable: durable(),
      data: { sessionID, inboxID },
    })
    await wait(() => !data.session.input.has(sessionID, inboxID))
  }
  const step = async (tool?: string) => {
    const assistantMessageID = `msg_${id()}`
    const base = { sessionID, assistantMessageID }
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.step.started",
      durable: durable(),
      data: { ...base, agent: "build", model, started: seq },
    })
    await wait(() => data.session.message.get(sessionID, assistantMessageID) !== undefined)
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.reasoning.started",
      durable: durable(),
      data: { ...base, ordinal: 0 },
    })
    for (const delta of ["Thinking ", "about ", "it"])
      emit({ id: `evt_${id()}`, created: seq, type: "session.reasoning.delta", data: { ...base, ordinal: 0, delta } })
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.reasoning.ended",
      durable: durable(),
      data: { ...base, ordinal: 0, text: "Thinking about it" },
    })
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.text.started",
      durable: durable(),
      data: { ...base, ordinal: 0 },
    })
    for (const delta of ["Here ", "it ", "is"])
      emit({ id: `evt_${id()}`, created: seq, type: "session.text.delta", data: { ...base, ordinal: 0, delta } })
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.text.ended",
      durable: durable(),
      data: { ...base, ordinal: 0, text: "Here it is" },
    })
    if (tool) {
      const call = `call-${seq}`
      emit({
        id: `evt_${id()}`,
        created: seq,
        type: "session.tool.input.started",
        durable: durable(),
        data: { ...base, id: call, name: tool },
      })
      emit({
        id: `evt_${id()}`,
        created: seq,
        type: "session.tool.called",
        durable: durable(),
        data: { ...base, id: call, input: { path: "a.ts" }, executed: true },
      })
      emit({
        id: `evt_${id()}`,
        created: seq,
        type: "session.tool.success",
        durable: { ...durable(), version: 2 },
        data: { ...base, id: call, content: [{ type: "text", text: "ok" }], executed: true },
      })
    }
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.step.ended",
      durable: durable(),
      data: { ...base, finish: tool ? "tool-calls" : "stop", cost: 0, tokens },
    })
    await wait(() => {
      const message = data.session.message.get(sessionID, assistantMessageID)
      return message?.type === "assistant" && message.content.length === (tool ? 3 : 2)
    })
  }
  const compaction = async () => {
    const compactionID = `msg_${id()}`
    emit({
      id: compactionID.replace("msg_", "evt_"),
      created: seq,
      type: "session.compaction.started",
      durable: durable(),
      data: { sessionID, reason: "auto" },
    })
    await wait(() => data.session.message.get(sessionID, compactionID) !== undefined)
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.compaction.ended",
      durable: durable(),
      data: { sessionID, reason: "auto", text: "Summary" },
    })
    await wait(() => {
      const message = data.session.message.get(sessionID, compactionID)
      return message?.type === "compaction" && message.status === "completed"
    })
  }
  const instructions = async () => {
    const noteID = `msg_${id()}`
    emit({
      id: noteID.replace("msg_", "evt_"),
      created: seq,
      type: "session.synthetic",
      durable: durable(),
      data: {
        sessionID,
        text: "The instructions of src/AGENTS.md",
        description: "Loaded src/AGENTS.md",
        metadata: { instruction: { paths: ["src/AGENTS.md"] } },
      },
    })
    await wait(() => data.session.message.get(sessionID, noteID) !== undefined)
  }
  const turn = async (text: string, steps: (string | undefined)[], note?: string) => {
    await prompt(text)
    emit({
      id: `evt_${id()}`,
      created: seq,
      type: "session.execution.started",
      durable: durable(),
      data: { sessionID },
    })
    for (const [index, tool] of steps.entries()) {
      await step(tool)
      if (note && index === 0) {
        const noteID = `msg_${id()}`
        emit({
          id: noteID.replace("msg_", "evt_"),
          created: seq,
          type: "session.synthetic",
          durable: durable(),
          data: { sessionID, text: note, description: note },
        })
        await wait(() => data.session.message.get(sessionID, noteID) !== undefined)
      }
    }
    const idleID = `msg_${id()}`
    emit({
      id: idleID.replace("msg_", "evt_"),
      created: seq,
      type: "session.execution.succeeded",
      durable: durable(),
      data: { sessionID },
    })
    await wait(() => data.session.message.get(sessionID, idleID) !== undefined)
  }
  // The rows without the reconcile keys, as plain data.
  const shown = () => JSON.parse(JSON.stringify(unwrap(rows), (key, value) => (key === "key" ? undefined : value)))
  const rebuilt = () =>
    JSON.parse(JSON.stringify(reduceSessionRows(data.session.message.list(sessionID), new Set(), false, "medium")))

  try {
    await wait(() => client.connection.status() === "connected")
    await wait(() => synced)
    await turn("Look around", ["read", "read", "bash", undefined])
    await Bun.sleep(20)
    expect(shown()).toEqual(rebuilt())
    await turn("Now change it", ["bash", "read", undefined], "Background work finished")
    await Bun.sleep(20)
    expect(shown()).toEqual(rebuilt())
    // A compaction after a run of reads closes their group once it completes; an instruction load joins a group.
    await prompt("Read on")
    await step("read")
    await compaction()
    await instructions()
    await instructions()
    await step(undefined)
    await Bun.sleep(20)
    expect(shown()).toEqual(rebuilt())
    expect(rows.some((row) => row.type === "group" && row.kind === "instructions")).toBe(true)
    expect(rows.filter((row) => row.type === "message").length).toBeGreaterThanOrEqual(4)
  } finally {
    app.renderer.destroy()
  }
})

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
