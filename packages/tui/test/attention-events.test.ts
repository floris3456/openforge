import { afterEach, describe, expect, jest, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import type { AttentionRequest } from "../src/attention"
import { ReplyHeader } from "@opencode/util/reply-header"
import { createAttentionEvents, PERMISSION_GRACE } from "../src/attention-events"
import { resolve, type Info } from "../src/config"

// openforge (notifications step 2, "Events and their settings"): which event a TUI raises when, with which
// notification and sound, from `attention.events` in cli.json.

// chat ─ child ─ grand ─ great; other is another top-level chat.
const sessions: Record<string, { id: string; title: string; parentID?: string; location: { directory: string } }> = {
  chat: { id: "chat", title: "The chat", location: { directory: "/project" } },
  child: { id: "child", title: "A subagent", parentID: "chat", location: { directory: "/project" } },
  grand: { id: "grand", title: "Its subagent", parentID: "child", location: { directory: "/project" } },
  great: { id: "great", title: "Three down", parentID: "grand", location: { directory: "/project" } },
  other: { id: "other", title: "Another chat", location: { directory: "/project" } },
}

type Shell = { status: string; metadata: Record<string, unknown> }

function setup(
  attention: Info["attention"] = {},
  options: { ours?: string[]; claims?: Set<string>; onScreen?: boolean } = {},
) {
  const handlers = new Map<string, ((event: OpenCodeEvent) => void)[]>()
  const raised: AttentionRequest[] = []
  const toasts: string[] = []
  const running = new Set<string>()
  const shells: Shell[] = []
  const asked: string[] = []
  const gate = { shells: undefined as Promise<void> | undefined }
  const settings = resolve({ attention }, { terminalSuspend: true, environment: {} }).attention
  const dispose = createAttentionEvents({
    data: {
      on: ((type: string, handler: (event: OpenCodeEvent) => void) => {
        handlers.set(type, [...(handlers.get(type) ?? []), handler])
        return () =>
          handlers.set(
            type,
            (handlers.get(type) ?? []).filter((item) => item !== handler),
          )
      }) as never,
      session: {
        get: ((id: string) => sessions[id]) as never,
        sync: async () => {},
        family: (id) => Object.keys(sessions).filter((other) => root(other) === root(id)),
        status: (id) => (running.has(id) ? "running" : "idle"),
      },
    },
    shells: async (location) => {
      asked.push(location?.directory ?? "")
      await gate.shells
      return shells
    },
    settings: () => settings,
    raise: async (request) => {
      raised.push(request)
    },
    ours: async (id) => (options.ours ?? ["chat"]).includes(root(id)),
    onScreen: async () => options.onScreen ?? true,
    failed: (sessionID, message) => toasts.push(`${sessionID}: ${message}`),
    // The service's claim: the first TUI to ask for a batch gets it.
    claim: async (batch) => {
      const claims = options.claims ?? new Set<string>()
      if (claims.has(batch)) return false
      claims.add(batch)
      return true
    },
    shown: (raised) => toasts.push(`${raised.title}: ${raised.message} ${raised.link}`),
  })
  let seq = 0
  const emit = (type: string, data: Record<string, unknown>) =>
    (handlers.get(type) ?? []).forEach((handler) => handler({ id: `evt_${++seq}`, created: seq, type, data } as never))
  const settle = () => Bun.sleep(1)
  return {
    raised,
    toasts,
    running,
    shells,
    asked,
    gate,
    dispose,
    /** What was raised, as `kind:session` with its sound and whether it notifies. */
    seen: () =>
      raised.map(
        (item) =>
          `${item.kind}:${item.sessionID} ${item.notification === false ? "-" : "notify"} ${item.sound === false ? "-" : (item.sound.id ?? item.sound.file)}`,
      ),
    async turn(sessionID: string) {
      emit("session.execution.started", { sessionID })
      emit("session.execution.succeeded", { sessionID })
      await settle()
    },
    async fail(sessionID: string, type = "unknown", message = "boom") {
      emit("session.execution.started", { sessionID })
      emit("session.execution.failed", { sessionID, error: { type, message } })
      await settle()
    },
    emit,
    settle,
  }
}

function root(id: string): string {
  const parent = sessions[id]?.parentID
  return parent ? root(parent) : id
}

describe("a reply for the person", () => {
  const reply = (kind: string, line = "Two ways, I'd take the first") => ({ kind, messageID: `msg_${kind}`, line })
  const end = async (tui: ReturnType<typeof setup>, data: Record<string, unknown>, sessionID = "chat") => {
    tui.emit("session.execution.started", { sessionID })
    tui.emit("session.execution.succeeded", { sessionID, ...data })
    await tui.settle()
  }

  test("raises its own kind once, whatever still runs, with its label, its line and the reply's key", async () => {
    for (const [kind, sound] of [
      ["done", "bip-bop-01"],
      ["look", "bip-bop-05"],
      ["decision", "bip-bop-04"],
      ["question", "bip-bop-03"],
      ["blocked", "alert-02"],
    ] as const) {
      const tui = setup({ events: { reply: { notification: true, sound: "yup-02" } } })
      tui.shells.push({ status: "running", metadata: { sessionID: "chat" } })
      await end(tui, { reply: reply(kind) })
      expect(tui.seen()).toEqual([`${kind}:chat notify ${sound}`])
      expect(tui.raised[0]).toMatchObject({
        key: `chat/msg_${kind}`,
        title: "The chat",
        message: `${ReplyHeader.LABELS[kind]}: Two ways, I'd take the first`,
      })
    }
  })

  test("each kind has its own switch and sound, and only the chat this TUI shows raises it", async () => {
    const off = setup({ events: { decision: { notification: false, sound: "off" }, look: { notification: false } } })
    await end(off, { reply: reply("decision") })
    await end(off, { reply: reply("look") })
    await end(off, { reply: reply("blocked") }, "other")
    expect(off.seen()).toEqual(["look:chat - bip-bop-05"])
  })

  test("without a line it says its label, and a turn that says nothing after a done raises nothing", async () => {
    const tui = setup()
    await end(tui, { reply: reply("done", "") })
    await end(tui, { told: true })
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
    expect(tui.raised[0]!.message).toBe("Done")
  })
})

describe("Done and Reply", () => {
  test("a chat's turn with nothing it started still running is Done, with its notification and bip-bop-01", async () => {
    const tui = setup()
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
    expect(tui.raised[0]).toMatchObject({ title: "The chat", message: "Session done" })
  })

  test("while a subagent at any depth still runs, the reply is no Done; Reply is off by default", async () => {
    const tui = setup()
    tui.running.add("grand")
    await tui.turn("chat")
    expect(tui.seen()).toEqual([])
    tui.running.delete("grand")
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
  })

  test("while a shell of the chat or of one of its subagents runs, the reply is no Done", async () => {
    const tui = setup({ events: { reply: { notification: true, sound: "yup-02" } } })
    tui.shells.push({ status: "running", metadata: { sessionID: "chat" } })
    await tui.turn("chat")
    tui.shells.splice(0, 1, { status: "running", metadata: { sessionID: "grand" } })
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["reply:chat notify yup-02", "reply:chat notify yup-02"])
    // The shells of the chat's own location were asked for.
    expect(tui.asked).toEqual(["/project", "/project"])
  })

  test("a shell of another chat, or one that ended, doesn't hold Done back", async () => {
    const tui = setup()
    tui.shells.push(
      { status: "running", metadata: { sessionID: "other" } },
      { status: "exited", metadata: { sessionID: "chat" } },
    )
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
  })

  test("a background shell's end runs the chat again, and that turn's reply is Done", async () => {
    const tui = setup()
    tui.shells.push({ status: "running", metadata: { sessionID: "chat" } })
    await tui.turn("chat")
    expect(tui.seen()).toEqual([])
    tui.shells[0].status = "exited"
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
  })

  test("a reply that is Done raises only Done, also with Reply on", async () => {
    const tui = setup({ events: { reply: { notification: true, sound: "yup-02" } } })
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
  })

  test("with Done off, a reply that is Done raises Reply, when Reply is on", async () => {
    const off = { notification: false, sound: "off" } as const
    const tui = setup({ events: { done: off, reply: { notification: false, sound: "bip-bop-05" } } })
    await tui.turn("chat")
    expect(tui.seen()).toEqual(["reply:chat - bip-bop-05"])
    const quiet = setup({ events: { done: off } })
    await quiet.turn("chat")
    expect(quiet.seen()).toEqual([])
    // Nothing to raise, so nothing is asked of the service either.
    expect(quiet.asked).toEqual([])
  })

  test("a chat that runs again before its shells are known replied, it isn't done", async () => {
    const tui = setup({ events: { reply: { notification: true } } })
    const release = Promise.withResolvers<void>()
    tui.gate.shells = release.promise
    tui.emit("session.execution.started", { sessionID: "chat" })
    tui.emit("session.execution.succeeded", { sessionID: "chat" })
    await tui.settle()
    tui.emit("session.execution.started", { sessionID: "chat" })
    release.resolve()
    await tui.settle()
    expect(tui.seen()).toEqual(["reply:chat notify -"])
  })

  test("an interrupted turn raises nothing, nor does a duplicate end of it", async () => {
    const tui = setup({ events: { reply: { notification: true } } })
    tui.emit("session.execution.started", { sessionID: "chat" })
    tui.emit("session.execution.interrupted", { sessionID: "chat" })
    tui.emit("session.execution.succeeded", { sessionID: "chat" })
    await tui.settle()
    expect(tui.seen()).toEqual([])
  })

  test("an end without its start (the TUI started later) still raises, once per turn", async () => {
    const tui = setup()
    tui.emit("session.execution.succeeded", { sessionID: "chat" })
    tui.emit("session.execution.succeeded", { sessionID: "chat" })
    await tui.settle()
    expect(tui.seen()).toEqual(["done:chat notify bip-bop-01"])
  })

  test("another TUI's chat asks nothing and raises nothing", async () => {
    const tui = setup({}, { ours: ["chat"] })
    await tui.turn("other")
    expect(tui.asked).toEqual([])
    expect(tui.seen()).toEqual([])
  })
})

describe("Subagent done", () => {
  test("is off by default", async () => {
    const tui = setup()
    await tui.turn("child")
    expect(tui.seen()).toEqual([])
  })

  test("raises down to its levels: 1 is the chat's own subagents", async () => {
    const one = setup({ events: { subagent_done: { notification: true, sound: "yup-01" } } })
    await one.turn("child")
    await one.turn("grand")
    expect(one.seen()).toEqual(["subagent_done:child notify yup-01"])
    const two = setup({ events: { subagent_done: { sound: "yup-01", levels: 2 } } })
    await two.turn("child")
    await two.turn("grand")
    await two.turn("great")
    expect(two.seen()).toEqual(["subagent_done:child - yup-01", "subagent_done:grand - yup-01"])
  })

  test("not while work it started still runs", async () => {
    const tui = setup({ events: { subagent_done: { sound: "yup-01", levels: 3 } } })
    tui.running.add("grand")
    await tui.turn("child")
    tui.running.clear()
    tui.shells.push({ status: "running", metadata: { sessionID: "great" } })
    await tui.turn("grand")
    // A running shell of the chat itself, above it, is not its work.
    tui.shells.splice(0, 1, { status: "running", metadata: { sessionID: "chat" } })
    await tui.turn("great")
    expect(tui.seen()).toEqual(["subagent_done:great - yup-01"])
  })
})

describe("Question", () => {
  afterEach(() => jest.useRealTimers())
  const asked = (id: string, sessionID: string, action = "shell") => ({
    id,
    sessionID,
    action,
    resources: [],
    metadata: {},
    save: [],
  })

  test("a form at once; a permission at any depth once it is unanswered after its grace, with bip-bop-03", async () => {
    jest.useFakeTimers()
    const tui = setup()
    tui.emit("form.created", { form: { id: "frm_1", sessionID: "great", title: "Pick one", fields: [] } })
    tui.emit("permission.asked", asked("per_1", "grand"))
    // Raised once while it waits; again after it was answered and asked again.
    tui.emit("permission.asked", asked("per_1", "grand"))
    expect(tui.seen()).toEqual(["question:great notify bip-bop-03"])
    jest.advanceTimersByTime(PERMISSION_GRACE)
    tui.emit("permission.replied", { sessionID: "grand", requestID: "per_1", reply: "once" })
    tui.emit("permission.asked", asked("per_1", "grand"))
    jest.advanceTimersByTime(PERMISSION_GRACE)
    expect(tui.seen()).toEqual([
      "question:great notify bip-bop-03",
      "permission:grand notify bip-bop-03",
      "permission:grand notify bip-bop-03",
    ])
    expect(tui.raised[0]).toMatchObject({ title: "Pick one", message: "Input needs response" })
    expect(tui.raised[1]).toMatchObject({ title: "Its subagent", message: "Permission needs input" })
  })

  test("a permission answered or ended within its grace raises nothing, nor one that waits when the TUI goes", async () => {
    jest.useFakeTimers()
    const tui = setup()
    // Another TUI on the chat, or this one's auto-reply once it knows the subagent, accepts it.
    tui.emit("permission.asked", asked("per_1", "child"))
    jest.advanceTimersByTime(PERMISSION_GRACE - 1)
    tui.emit("permission.replied", { sessionID: "child", requestID: "per_1", reply: "once" })
    jest.advanceTimersByTime(PERMISSION_GRACE * 5)
    expect(tui.seen()).toEqual([])
    // Its turn was interrupted.
    tui.emit("permission.asked", asked("per_3", "child"))
    jest.advanceTimersByTime(PERMISSION_GRACE - 1)
    tui.emit("permission.cancelled", { sessionID: "child", requestID: "per_3" })
    jest.advanceTimersByTime(PERMISSION_GRACE * 5)
    expect(tui.seen()).toEqual([])
    tui.emit("permission.asked", asked("per_2", "chat"))
    tui.dispose()
    jest.advanceTimersByTime(PERMISSION_GRACE * 5)
    expect(tui.seen()).toEqual([])
  })

  test("its sound and switch apply to both; Question off raises neither", async () => {
    jest.useFakeTimers()
    const tui = setup({ events: { question: { notification: false, sound: "alert-04" } } })
    tui.emit("form.created", { form: { id: "frm_1", sessionID: "chat", title: "Pick one", fields: [] } })
    tui.emit("permission.asked", asked("per_1", "chat", "edit"))
    jest.advanceTimersByTime(PERMISSION_GRACE)
    expect(tui.seen()).toEqual(["question:chat - alert-04", "permission:chat - alert-04"])
    const off = setup({ events: { question: { notification: false, sound: "off" } } })
    off.emit("permission.asked", asked("per_1", "chat", "edit"))
    jest.advanceTimersByTime(PERMISSION_GRACE)
    expect(off.seen()).toEqual([])
  })
})

describe("Error", () => {
  test("a failed turn of the chat: its notification, nope-03 and upstream's toast; no Done after it", async () => {
    const tui = setup()
    await tui.fail("chat")
    tui.emit("session.execution.succeeded", { sessionID: "chat" })
    await tui.settle()
    expect(tui.seen()).toEqual(["error:chat notify nope-03"])
    expect(tui.raised[0]).toMatchObject({ message: "boom" })
    expect(tui.toasts).toEqual(["chat: boom"])
  })

  test("a subagent's, only within the levels while Subagent done is on; the toast always", async () => {
    const off = setup()
    await off.fail("child")
    expect(off.seen()).toEqual([])
    expect(off.toasts).toEqual(["child: boom"])
    const on = setup({ events: { subagent_done: { notification: true } } })
    await on.fail("child")
    await on.fail("grand")
    expect(on.seen()).toEqual(["error:child notify nope-03"])
  })

  test("the free-tier and Go limits raise nothing, as upstream", async () => {
    const tui = setup()
    await tui.fail("chat", "provider.free-limit")
    await tui.fail("chat", "provider.go-limit")
    expect(tui.seen()).toEqual([])
    expect(tui.toasts).toEqual([])
  })
})

describe("sounds", () => {
  test("a file plays as a file; an event whose sound is off still notifies, without a sound", async () => {
    const tui = setup({ events: { done: { sound: "/home/me/done.wav" }, error: { sound: "off" } } })
    await tui.turn("chat")
    await tui.fail("chat")
    expect(tui.seen()).toEqual(["done:chat notify /home/me/done.wav", "error:chat notify -"])
    expect(tui.raised[0].sound).toEqual({ when: "always", file: "/home/me/done.wav" })
  })

  test("a file in the old attention.sounds plays for its event while that event's sound is unset", async () => {
    const tui = setup({
      sounds: { done: "/old/done.wav", question: "/old/question.wav", permission: "/old/permission.wav" },
      events: { error: { notification: true } },
    })
    await tui.turn("chat")
    jest.useFakeTimers()
    tui.emit("form.created", { form: { id: "frm_1", sessionID: "chat", title: "Pick one", fields: [] } })
    tui.emit("permission.asked", {
      id: "per_1",
      sessionID: "chat",
      action: "edit",
      resources: [],
      metadata: {},
      save: [],
    })
    jest.advanceTimersByTime(PERMISSION_GRACE)
    jest.useRealTimers()
    expect(tui.seen()).toEqual([
      "done:chat notify /old/done.wav",
      "question:chat notify /old/question.wav",
      "permission:chat notify /old/permission.wav",
    ])
    const set = setup({
      sounds: { done: "/old/done.wav", permission: "/old/p.wav" },
      events: { done: { sound: "alert-01" }, question: { sound: "nope-01" } },
    })
    await set.turn("chat")
    jest.useFakeTimers()
    set.emit("permission.asked", {
      id: "per_1",
      sessionID: "chat",
      action: "edit",
      resources: [],
      metadata: {},
      save: [],
    })
    jest.advanceTimersByTime(PERMISSION_GRACE)
    jest.useRealTimers()
    expect(set.seen()).toEqual(["done:chat notify alert-01", "permission:chat notify nope-01"])
  })
})

describe("CLIProxyPacer", () => {
  const raised = {
    batch: "b1",
    title: "CLIProxyPacer",
    message: "Claude: no account ready — the first is back in 12m",
    link: "https://cpp.example/management.html#/providers?f=provider%3Aclaude",
    items: [{ id: "noready:claude", tone: "bad", what: "Claude: no account ready" }],
  }

  test("a batch raises one notification with alert-01, as a default occurrence every player reads, and a toast with the link", async () => {
    const tui = setup()
    tui.emit("pacer.attention.raised", raised)
    await tui.settle()
    expect(tui.seen()).toEqual(["default:undefined notify alert-01"])
    expect(tui.raised[0]).toMatchObject({ title: "CLIProxyPacer", message: raised.message, key: "pacer/b1" })
    expect(tui.toasts).toEqual([`CLIProxyPacer: ${raised.message} ${raised.link}`])
  })

  test("of two TUIs only the one that claims the batch raises it", async () => {
    const claims = new Set<string>()
    const first = setup({}, { claims })
    const second = setup({}, { claims })
    first.emit("pacer.attention.raised", raised)
    second.emit("pacer.attention.raised", raised)
    await first.settle()
    await second.settle()
    expect([...first.seen(), ...second.seen()]).toEqual(["default:undefined notify alert-01"])
  })

  // A TUI on no screen (tmux with no client attached) raises nothing, so it claims nothing either: a batch it claimed
  // would reach no one, while one no TUI claims goes to the players.
  test("a TUI on no screen leaves the batch to one on a screen", async () => {
    const claims = new Set<string>()
    const hidden = setup({}, { claims, onScreen: false })
    const seen = setup({}, { claims })
    hidden.emit("pacer.attention.raised", raised)
    await hidden.settle()
    seen.emit("pacer.attention.raised", raised)
    await seen.settle()
    expect(hidden.seen()).toEqual([])
    expect(hidden.toasts).toEqual([])
    expect(seen.seen()).toEqual(["default:undefined notify alert-01"])
  })

  test("its own switch and sound; off claims nothing", async () => {
    const claims = new Set<string>()
    const tui = setup({ events: { pacer: { notification: false, sound: "off" } } }, { claims })
    tui.emit("pacer.attention.raised", raised)
    await tui.settle()
    expect(tui.seen()).toEqual([])
    expect(claims.size).toBe(0)
    const loud = setup({ events: { pacer: { notification: false, sound: "yup-02" } } })
    loud.emit("pacer.attention.raised", raised)
    await loud.settle()
    expect(loud.seen()).toEqual(["default:undefined - yup-02"])
  })
})

// Every TUI that shows a chat raises its occurrences; the service plays each once by its key, which comes from the
// event that caused it and so is the same in every TUI.
describe("keys", () => {
  afterEach(() => jest.useRealTimers())

  test("the session and the event that ended its turn, or its form or permission", async () => {
    const tui = setup({ events: { subagent_done: { notification: true }, reply: { notification: true } } })
    await tui.turn("chat")
    tui.running.add("child")
    await tui.turn("chat")
    tui.running.delete("child")
    await tui.fail("child")
    jest.useFakeTimers()
    tui.emit("form.created", { form: { id: "frm_1", sessionID: "grand", title: "Pick one", fields: [] } })
    tui.emit("permission.asked", {
      id: "per_1",
      sessionID: "chat",
      action: "edit",
      resources: [],
      metadata: {},
      save: [],
    })
    jest.advanceTimersByTime(PERMISSION_GRACE)
    expect(tui.raised.map((item) => `${item.kind} ${item.key}`)).toEqual([
      "done chat/evt_2",
      "reply chat/evt_4",
      "error child/evt_6",
      "question grand/frm_1",
      "permission chat/per_1",
    ])
  })
})

test("disposing stops every event", async () => {
  const tui = setup()
  tui.dispose()
  await tui.turn("chat")
  expect(tui.seen()).toEqual([])
})
