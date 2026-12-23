import type { SessionNotification } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { currentValue } from "./select-options"
import {
  durableEvent,
  ephemeralEvent,
  makeSession,
  reviewCommand,
  secondModel,
  startSession,
  type Wire,
} from "./wire-fixture"

type Update = SessionNotification["update"]
const update = <Kind extends Update["sessionUpdate"]>(acp: Wire, kind: Kind) =>
  acp.updates
    .map((item) => item.update)
    .filter((item): item is Extract<Update, { sessionUpdate: Kind }> => item.sessionUpdate === kind)
const second = { providerID: "test", id: secondModel.id }
const breaks: [string, (acp: Wire) => void][] = [
  ["ends", (acp) => acp.server.closeEvents()],
  ["drops its connection", (acp) => acp.server.dropEvents()],
]

describe("acp event stream over the wire", () => {
  test("keeps following the session and the catalog after an event type it doesn't know", async () => {
    await using acp = await startSession({ eventRetry: "1 minute" })
    acp.server.sendUnknown()
    acp.server.catalog.commands.push({ ...reviewCommand, name: "late" })
    acp.server.send(
      durableEvent("session.renamed", { sessionID: acp.sessionId, title: "after" }),
      durableEvent("session.model.selected", { sessionID: acp.sessionId, model: second }),
      ephemeralEvent("command.updated", {}, { directory: "/workspace" }),
    )

    await acp.waitForUpdate((item) => item.update.sessionUpdate === "session_info_update")
    await acp.until(() =>
      update(acp, "config_option_update").some((item) => currentValue(item, "model") === "test/second-model"),
    )
    await acp.until(() =>
      update(acp, "available_commands_update").some((item) =>
        item.availableCommands.some((one) => one.name === "late"),
      ),
    )
    expect(acp.logs).toEqual([])
  })

  test.each(breaks)("listens again when the event stream %s, and reads what it missed", async (_, lose) => {
    await using acp = await startSession({ eventRetry: "10 millis" })
    const session = acp.server.sessions.get(acp.sessionId)
    if (!session) throw new Error("no session")
    lose(acp)
    // While nobody listens: another client's switches and a new title, and a command.
    acp.server.sessions.set(session.id, { ...session, title: "missed", agent: "plan", model: second })
    acp.server.catalog.commands.push({ ...reviewCommand, name: "missed" })

    const info = await acp.waitForUpdate((item) => item.update.sessionUpdate === "session_info_update")
    expect(info.update).toMatchObject({ title: "missed" })
    await acp.until(() =>
      update(acp, "config_option_update").some(
        (item) => currentValue(item, "model") === "test/second-model" && currentValue(item, "mode") === "plan",
      ),
    )
    await acp.until(() =>
      update(acp, "available_commands_update").some((item) =>
        item.availableCommands.some((one) => one.name === "missed"),
      ),
    )
    // And it follows the new stream.
    acp.server.send(durableEvent("session.renamed", { sessionID: acp.sessionId, title: "live" }))
    await acp.until(() => update(acp, "session_info_update").some((item) => item.title === "live"))
  })

  test("says nothing to the editor when a break changed nothing, but adds the session's MCP servers again", async () => {
    await using acp = await startSession({ eventRetry: "10 millis" })
    const server = { name: "tools", command: "bun", args: ["server.ts"], env: [] }
    acp.server.sessions.set("ses_mcp", makeSession("ses_mcp"))
    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_mcp", mcpServers: [server] })
    await acp.until(() => update(acp, "available_commands_update").length === 2)
    const before = acp.updates.length
    acp.server.closeEvents()
    await acp.until(() => acp.server.listening > 0)
    acp.server.send(durableEvent("session.renamed", { sessionID: acp.sessionId, title: "seen" }))
    await acp.until(() => update(acp, "session_info_update").length === 1)
    expect(acp.updates).toHaveLength(before + 1)
    // A location's shutdown, which drops them, may have been among what was missed.
    await acp.prompt("ses_mcp", "hello")
    expect(acp.server.mcp).toHaveLength(2)
  })

  test("a switch whose echo a break swallowed doesn't hide another client's", async () => {
    await using acp = await startSession({ eventRetry: "10 millis" })
    const session = acp.server.sessions.get(acp.sessionId)
    if (!session) throw new Error("no session")
    // The server took it, but its echo never arrives.
    await acp.request("session/set_mode", { sessionId: acp.sessionId, modeId: "plan" })
    acp.server.sessions.set(session.id, { ...session, title: "missed", agent: "plan" })
    acp.server.closeEvents()
    await acp.waitForUpdate((item) => item.update.sessionUpdate === "session_info_update")

    acp.server.send(durableEvent("session.agent.selected", { sessionID: acp.sessionId, agent: "build" }))
    await acp.until(() => update(acp, "config_option_update").some((item) => currentValue(item, "mode") === "build"))
  })
})
