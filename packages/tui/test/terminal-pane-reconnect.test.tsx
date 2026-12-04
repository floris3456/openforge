import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

// A terminal outlives its pane's connection: the service restarting, or a machine's link dropping, ends the
// connection while the terminal keeps running. The pane says so, then takes the terminal up again on its own.
test.skipIf(process.platform === "win32")("a terminal pane reconnects when its connection ends", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 120, height: 36, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = {
    id: "ses_reconnect",
    title: "Reconnect fixture",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const pty = {
    id: "pty_fixture",
    sessionID: session.id,
    title: "Terminal",
    command: "/bin/sh",
    args: [],
    cwd: directory,
    status: "running",
    pid: 1,
    foregroundProcess: null,
    size: { cols: 48, rows: 30 },
    output: { head: 0, tail: 0 },
  }
  // What the terminal shows on each connection: the second one after the restart.
  let connections = 0
  const open = new Set<Bun.ServerWebSocket<unknown>>()
  const screen = () => (connections === 0 ? "Before the restart" : "After the restart")
  const message = { id: "message-0", type: "user", text: "Reconnect message", time: { created: 0 } }
  const calls = createFetch((url, request) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [message], cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
    if (url.pathname === `/api/experimental/session/${session.id}/terminal`)
      return json({ data: request.method === "POST" ? pty : [pty] })
    if (url.pathname === "/api/experimental/persistent-pty/pty_fixture") return json({ data: pty })
    if (url.pathname === "/api/experimental/persistent-pty/pty_fixture/snapshot")
      return json({
        data: {
          info: pty,
          text: screen(),
          checkpoint: Buffer.from(screen()).toString("base64"),
          cursor: { x: 0, y: 0 },
        },
      })
    if (url.pathname === "/api/experimental/persistent-pty/pty_fixture/connect-token")
      return json({ data: { ticket: "fixture" } })
    return undefined
  }, createEventStream())
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname.endsWith("/connect") && server.upgrade(request)) return undefined
      return calls.fetch(request)
    },
    websocket: {
      open(socket) {
        socket.send(JSON.stringify({ type: "attached", inputProtocol: 1, role: "controller", info: pty }))
        socket.send(JSON.stringify({ type: "replay_complete" }))
        connections++
        open.add(socket)
      },
      close(socket) {
        open.delete(socket)
      },
      message() {},
    },
  })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({ animations: false, tabs: { mode: "off" } }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  // The pane waits a second before it tries again: a wall-clock wait, not a frame budget.
  const until = async (matches: (frame: string) => boolean) => {
    const deadline = Date.now() + 10_000
    while (!matches(setup.captureCharFrame())) {
      if (Date.now() > deadline) throw new Error(`not seen; screen:\n${setup.captureCharFrame()}`)
      await Bun.sleep(20)
    }
  }
  try {
    await setup.waitForFrame((frame) => frame.includes("Reconnect message"))
    await setup.mockInput.typeText("/terminal")
    await setup.waitForFrame((frame) => frame.includes("New terminal"))
    setup.mockInput.pressEnter()
    await until((frame) => frame.includes("Before the restart"))
    // The service goes away: every connection ends.
    for (const socket of open) socket.close()
    await until((frame) => frame.includes("Terminal disconnected"))
    await until((frame) => frame.includes("After the restart"))
    expect(connections).toBe(2)
    expect(setup.captureCharFrame()).not.toContain("Terminal disconnected")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
})
