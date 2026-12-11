import { describe, expect, test } from "bun:test"
import { createChatFilter } from "../src/attention-chats"

// openforge (notifications step 2, fixes 1 and 2; task "Notify once, shown chats"): which requests a TUI raises.

const parents: Record<string, string | undefined> = {
  ses_shown: undefined,
  ses_tab: undefined,
  ses_child: "ses_shown",
  ses_grand: "ses_child",
  ses_tabchild: "ses_tab",
  ses_other: undefined,
}

function setup(options: { shown?: string | null; autoReplied?: string[]; loaded?: string[]; onScreen?: boolean } = {}) {
  const loaded = new Set(options.loaded ?? Object.keys(parents))
  const synced: string[] = []
  const asked = { screen: 0 }
  const filter = createChatFilter({
    session: {
      get: (id) => (loaded.has(id) && id in parents ? { parentID: parents[id] } : undefined),
      sync: async (id) => {
        synced.push(id)
        if (!(id in parents)) throw new Error("not found")
        loaded.add(id)
      },
    },
    shown: () => (options.shown === null ? undefined : (options.shown ?? "ses_shown")),
    autoReplied: (id) => (options.autoReplied ?? []).includes(id),
    onScreen: async () => {
      asked.screen++
      return options.onScreen ?? true
    },
  })
  return { filter, synced, asked }
}

// Each request by its kind: a permission's kind is `permission`, whatever sound it plays.
const done = (sessionID?: string) => ({ kind: "done" as const, sessionID })
const permission = (sessionID: string) => ({ kind: "permission" as const, sessionID })

describe("the chat it shows", () => {
  test("the chat it shows and its subagents at any depth raise", async () => {
    const tui = setup()
    for (const id of ["ses_shown", "ses_child", "ses_grand"]) expect(await tui.filter(done(id))).toBeUndefined()
  })

  test("any other chat raises nothing, a tab it doesn't show included, nor do their subagents", async () => {
    const tui = setup()
    for (const id of ["ses_tab", "ses_tabchild", "ses_other"])
      expect(await tui.filter(done(id))).toBe("session_not_open")
  })

  test("a TUI that shows no chat (the home screen) raises no chat's events", async () => {
    expect(await setup({ shown: null }).filter(done("ses_shown"))).toBe("session_not_open")
  })

  test("a request about no chat, or a form no chat asked for, passes as before", async () => {
    const tui = setup({ shown: null })
    expect(await tui.filter(done())).toBeUndefined()
    expect(await tui.filter(done("global"))).toBeUndefined()
  })

  test("a subagent the TUI has not loaded yet is looked up, up to its chat", async () => {
    const tui = setup({ loaded: ["ses_shown"] })
    expect(await tui.filter(done("ses_grand"))).toBeUndefined()
    expect(tui.synced).toEqual(["ses_grand", "ses_child"])
  })

  test("a session that cannot be looked up is a chat of its own, and not the one it shows", async () => {
    expect(await setup().filter(done("ses_gone"))).toBe("session_not_open")
  })
})

describe("permissions", () => {
  test("a permission the TUI accepts itself raises nothing; its other events still raise", async () => {
    const tui = setup({ autoReplied: ["ses_shown", "ses_child"] })
    expect(await tui.filter(permission("ses_child"))).toBe("permission_answered")
    expect(await tui.filter(done("ses_child"))).toBeUndefined()
  })

  test("without autoaccept every permission of the chat it shows raises", async () => {
    expect(await setup().filter(permission("ses_grand"))).toBeUndefined()
  })

  test("a permission of a chat it doesn't show raises nothing", async () => {
    expect(await setup().filter(permission("ses_tabchild"))).toBe("session_not_open")
  })
})

// The owner's PC, 2026-12-11: a TUI in a tmux session no client was attached to showed his chat on no screen, and
// took its notification. A TUI on no screen raises nothing (his ruling of 2026-12-10: only the chat a window shows).
describe("on a screen", () => {
  test("a TUI on no screen raises nothing: not its chat's events, a request about no chat, or a permission", async () => {
    const tui = setup({ onScreen: false })
    for (const request of [done("ses_shown"), done("ses_grand"), done(), permission("ses_shown")])
      expect(await tui.filter(request)).toBe("not_on_screen")
  })

  test("it asks whether it is on a screen only for what it would raise, so other chats ask nothing", async () => {
    const tui = setup({ onScreen: false, autoReplied: ["ses_shown"] })
    expect(await tui.filter(done("ses_other"))).toBe("session_not_open")
    expect(await tui.filter(permission("ses_shown"))).toBe("permission_answered")
    expect(tui.asked.screen).toBe(0)
    expect(await tui.filter(done("ses_shown"))).toBe("not_on_screen")
    expect(tui.asked.screen).toBe(1)
  })

  test("on a screen it raises as before", async () => {
    const tui = setup({ onScreen: true })
    expect(await tui.filter(done("ses_shown"))).toBeUndefined()
    expect(await tui.filter(done())).toBeUndefined()
  })
})
