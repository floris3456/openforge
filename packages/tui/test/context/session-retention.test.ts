import { expect, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import { createData, createSessionRetention } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { createRoot, createSignal } from "solid-js"
import { createApi, createFetch, directory, json } from "../fixture/tui-client"

function setup(options: { keep?: string[]; current?: string; limit?: number } = {}) {
  return createRoot((dispose) => {
    const events = createGlobalEmitter<{
      [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }>
    }>()
    const api = createApi(
      createFetch((url) => {
        if (url.pathname.endsWith("/message"))
          return json({
            data: [{ id: "msg_test", type: "user", text: "Transcript", time: { created: 1 } }],
            cursor: {},
          })
        if (url.pathname.endsWith("/inbox")) return json({ data: [] })
        return undefined
      }).fetch,
    )
    const data = createData({ api: () => api, event: events, directory })
    const [current, setCurrent] = createSignal(options.current)
    const [keep, setKeep] = createSignal(options.keep ?? [])
    const evictions: string[] = []
    createSessionRetention({
      session: {
        ...data.session,
        message: {
          ...data.session.message,
          evict(id) {
            evictions.push(id)
            data.session.message.evict(id)
          },
        },
      },
      current,
      keep,
      limit: options.limit ?? 3,
    })
    let seq = 0
    return {
      dispose,
      data,
      events,
      evictions,
      setCurrent,
      setKeep,
      remember(id: string, parentID?: string, updated = 0) {
        data.session.remember({
          id,
          parentID,
          projectID: "project",
          location: { directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated },
        })
      },
      async view(id: string) {
        setCurrent(id)
        await data.session.message.sync(id)
      },
      cached: (id: string) => data.session.message.list(id).length > 0,
      // One step of a chat at work, as the service streams it: its start, a text and its end.
      step(sessionID: string, assistantMessageID: string, text: string) {
        const durable = () => ({ aggregateID: sessionID, seq: ++seq, version: 1 as const })
        events.emit("session.step.started", {
          id: `evt_${seq}_start`,
          created: seq,
          type: "session.step.started",
          durable: durable(),
          data: {
            sessionID,
            assistantMessageID,
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            started: seq,
          },
        })
        events.emit("session.text.started", {
          id: `evt_${seq}_text`,
          created: seq,
          type: "session.text.started",
          durable: durable(),
          data: { sessionID, assistantMessageID, ordinal: 0 },
        })
        events.emit("session.text.delta", {
          id: `evt_${seq}_delta`,
          created: seq,
          type: "session.text.delta",
          data: { sessionID, assistantMessageID, ordinal: 0, delta: text },
        })
        events.emit("session.text.ended", {
          id: `evt_${seq}_ended`,
          created: seq,
          type: "session.text.ended",
          durable: durable(),
          data: { sessionID, assistantMessageID, ordinal: 0, text },
        })
        events.emit("session.step.ended", {
          id: `evt_${seq}_end`,
          created: seq,
          type: "session.step.ended",
          durable: durable(),
          data: {
            sessionID,
            assistantMessageID,
            finish: "stop",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        })
      },
    }
  })
}

// openforge (task h0jrpxvr6x1j): a TUI on a planner whose tree held 300 chats at work kept every chat's live
// transcript for as long as it ran (2.8 GB after 33 hours), because the tree was one retained family.
test("a shown tree's other chats keep no transcript, however many steps they stream", async () => {
  const scope = setup({ current: "planner" })
  try {
    scope.remember("planner")
    await scope.view("planner")
    const leads = Array.from({ length: 5 }, (_, index) => `lead${index}`)
    const workers = leads.flatMap((lead) => Array.from({ length: 4 }, (_, index) => `${lead}-worker${index}`))
    leads.forEach((lead) => scope.remember(lead, "planner"))
    workers.forEach((worker) => scope.remember(worker, worker.split("-")[0]))
    const chats = [...leads, ...workers]
    for (let round = 0; round < 40; round++)
      chats.forEach((id) => scope.step(id, `msg_${id}_${round}`, `${id} step ${round} `.repeat(50)))

    expect(chats.filter(scope.cached)).toEqual([])
    expect(scope.data.session.message.loaded()).toEqual(["planner"])
    expect(scope.data.session.message.list("planner").map((item) => item.id)).toEqual(["msg_test"])
  } finally {
    scope.dispose()
  }
})

test("the shown chat keeps the steps it streams", async () => {
  const scope = setup({ current: "planner" })
  try {
    scope.remember("planner")
    await scope.view("planner")
    for (let round = 0; round < 3; round++) scope.step("planner", `msg_planner_${round}`, `step ${round}`)
    expect(scope.data.session.message.list("planner").map((item) => item.id)).toEqual([
      "msg_test",
      "msg_planner_0",
      "msg_planner_1",
      "msg_planner_2",
    ])
  } finally {
    scope.dispose()
  }
})

test("only the chats viewed most recently keep their transcript, within one tree too", async () => {
  const scope = setup()
  try {
    scope.remember("planner")
    for (const id of ["lead1", "lead2", "lead3"]) scope.remember(id, "planner")
    scope.remember("worker", "lead1")
    for (const id of ["planner", "lead1", "worker", "lead1", "lead2", "lead3"]) await scope.view(id)

    expect(["lead3", "lead2", "lead1"].every(scope.cached)).toBe(true)
    expect(["planner", "worker"].some(scope.cached)).toBe(false)
    expect(scope.evictions.toSorted()).toEqual(["planner", "worker"])
  } finally {
    scope.dispose()
  }
})

test("explicitly kept chats are exempt from the recent budget", async () => {
  const scope = setup({ keep: ["a", "b", "c", "d"] })
  try {
    for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
      scope.remember(id)
      await scope.view(id)
    }
    expect(["a", "b", "c", "d", "f", "g", "h"].every(scope.cached)).toBe(true)
    expect(scope.cached("e")).toBe(false)

    scope.setKeep(["b", "c", "d"])
    expect(scope.cached("a")).toBe(false)
    await scope.view("b")
    scope.setKeep(["c", "d"])
    expect(scope.cached("b")).toBe(true)
    expect(scope.cached("f")).toBe(false)
    scope.setKeep([])
    expect(["c", "d"].some(scope.cached)).toBe(false)
    expect(["b", "g", "h"].every(scope.cached)).toBe(true)
  } finally {
    scope.dispose()
  }
})

test("background metadata changes do not refresh view recency or repeat eviction", async () => {
  const scope = setup()
  try {
    for (const id of ["a", "b", "c"]) {
      scope.remember(id)
      await scope.view(id)
    }
    scope.remember("a", undefined, 100)
    scope.remember("d")
    await scope.view("d")
    expect(scope.cached("a")).toBe(false)
    expect(["b", "c", "d"].every(scope.cached)).toBe(true)
    const count = scope.evictions.length
    scope.remember("a", undefined, 200)
    scope.remember("d", undefined, 300)
    expect(scope.evictions.length).toBe(count)
  } finally {
    scope.dispose()
  }
})

test("a transcript read for a chat that is not kept is dropped", async () => {
  const scope = setup({ current: "current" })
  try {
    scope.remember("current")
    await scope.view("current")
    await scope.data.session.message.sync("background")
    expect(scope.cached("background")).toBe(false)
    scope.remember("kept-child", "current")
    await scope.data.session.message.sync("kept-child")
    expect(scope.cached("kept-child")).toBe(false)
    expect(scope.cached("current")).toBe(true)
    expect(scope.evictions).toEqual(["background", "kept-child"])
  } finally {
    scope.dispose()
  }
})

test("reopening a chat reads its dropped transcript again", async () => {
  const scope = setup({ current: "child" })
  try {
    scope.remember("root")
    scope.remember("child", "root")
    await scope.view("child")
    for (const id of ["a", "b", "c"]) {
      scope.remember(id)
      await scope.view(id)
    }
    expect(scope.cached("child")).toBe(false)
    await scope.view("child")
    expect(scope.cached("child")).toBe(true)
    expect(scope.cached("a")).toBe(false)
  } finally {
    scope.dispose()
  }
})

test("uses the caller's recent limit", async () => {
  const scope = setup({ keep: ["a"], limit: 1 })
  try {
    for (const id of ["a", "b", "c"]) {
      scope.remember(id)
      await scope.view(id)
    }
    expect(scope.cached("a")).toBe(true)
    expect(scope.cached("b")).toBe(false)
    expect(scope.cached("c")).toBe(true)
  } finally {
    scope.dispose()
  }
})

test("a chat not kept loses at once the transcript its events start", async () => {
  const scope = setup({ current: "current" })
  try {
    scope.remember("current")
    scope.remember("background")
    scope.step("background", "msg_bg_assistant", "background work")
    expect(scope.cached("background")).toBe(false)
    expect(scope.evictions).toEqual(["background"])
    scope.step("background", "msg_bg_assistant_2", "more background work")
    expect(scope.cached("background")).toBe(false)
    expect(scope.evictions).toEqual(["background", "background"])
  } finally {
    scope.dispose()
  }
})
