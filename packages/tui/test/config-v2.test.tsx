/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { copyMode, resolve, ConfigProvider, Info, useConfig, type Interface } from "../src/config"
import { settings } from "../src/component/dialog-config"
import { TuiKeybind } from "../src/config/keybind"
import { CommandMap, Definitions } from "../src/config/v1/keybind"

const decodeInfo = Schema.decodeUnknownSync(Info)

test("validates the explicit diff source defaults", () => {
  for (const source of ["branch", "committed", "working", "turn"] as const) {
    expect(decodeInfo({ diffs: { source } })).toEqual({ diffs: { source } })
  }
  expect(decodeInfo({ diffs: {} })).toEqual({ diffs: {} })
  expect(() => decodeInfo({ diffs: { source: "auto" } })).toThrow()
})

test("validates mini replay and work spinner settings", () => {
  expect(decodeInfo({ mini: { tools: "hide", replay: false, replay_limit: 50 } })).toEqual({
    mini: { tools: "hide", replay: false, replay_limit: 50 },
  })
  expect(() => decodeInfo({ mini: { tools: "quiet" } })).toThrow()
  expect(() => decodeInfo({ mini: { replay_limit: 0 } })).toThrow()
  expect(() => decodeInfo({ mini: { replay_limit: 1.5 } })).toThrow()
  expect(decodeInfo({ mini: { work_spinner: "quadrant-orbit" } })).toEqual({
    mini: { work_spinner: "quadrant-orbit" },
  })
  expect(() => decodeInfo({ mini: { work_spinner: "unknown" } })).toThrow()
})

test("validates the session tabs setting", () => {
  const decode = Schema.decodeUnknownSync(Info)

  expect(decode({ tabs: { mode: "on", layout: "vertical", indicators: "numbers" } })).toEqual({
    tabs: { mode: "on", layout: "vertical", indicators: "numbers" },
  })
  expect(() => decode({ tabs: { indicators: "unknown" } })).toThrow()
  expect(() => decode({ tabs: { layout: true } })).toThrow()
  expect(() => decode({ tabs: { mode: true } })).toThrow()
  expect(decode({ tabs: { enabled: false } })).toEqual({ tabs: { enabled: false } })
  expect(decode({ prompt: { image_preview: true } })).toEqual({ prompt: { image_preview: true } })
  expect(decode({ session: { image_preview: true } })).toEqual({ session: { image_preview: true } })
  expect(decode({ session: { tps: false } })).toEqual({ session: { tps: false } })
  expect(decode({ session: { new_location: "inherit" } })).toEqual({ session: { new_location: "inherit" } })
  expect(() => decode({ session: { new_location: "current" } })).toThrow()
})

test("resolves nested config and keybind defaults", () => {
  const config = resolve(
    {
      keybinds: { leader: "ctrl+o" },
      leader: { timeout: 500 },
      scroll: { speed: 2, acceleration: true },
      diffs: { view: "split" },
      debug: { devtools: true },
    },
    { terminalSuspend: true, environment: {} },
  )

  expect(config.leader.timeout).toBe(500)
  expect(config.keybinds.get("leader")?.[0]?.key).toBe("ctrl+o")
  expect(config.scroll).toEqual({ speed: 2, acceleration: true })
  expect(config.diffs).toEqual({ view: "split" })
  expect(config.debug).toEqual({ devtools: true })
  expect(config.tabs).toEqual({
    mode: "auto",
    enabled: true,
    scope: "cwd",
    layout: "horizontal",
    indicators: "status",
  })
  expect(config.session.new_location).toBe("launch")
  expect(config.session.tps).toBe(true)
  expect(config.cursor).toEqual({ style: "block", blinking: true })
  expect(resolve({ cursor: { style: "line" } }, { terminalSuspend: true }).cursor).toEqual({
    style: "line",
    blinking: true,
  })
  expect(resolve({ cursor: { blinking: false } }, { terminalSuspend: true }).cursor).toEqual({
    style: "block",
    blinking: false,
  })
})

test("resolves automatic tabs from the terminal environment", () => {
  expect(resolve({}, { terminalSuspend: true, environment: {} }).tabs.enabled).toBe(true)
  expect(resolve({}, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).tabs.enabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "term-1" } }).tabs.enabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "" } }).tabs.enabled).toBe(true)
  expect(
    resolve({ tabs: { mode: "on" } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).tabs.enabled,
  ).toBe(true)
  expect(resolve({ tabs: { mode: "off" } }, { terminalSuspend: true, environment: {} }).tabs.enabled).toBe(false)
  expect(resolve({ tabs: { enabled: false } }, { terminalSuspend: true, environment: {} }).tabs).toMatchObject({
    mode: "off",
    enabled: false,
  })
  expect(
    resolve({ tabs: { mode: "on", enabled: false } }, { terminalSuspend: true, environment: {} }).tabs,
  ).toMatchObject({ mode: "on", enabled: true })
})

test("shows resolved tab defaults in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "tabs.mode")).toMatchObject({
    default: "auto",
    values: ["off", "on", "auto"],
  })
  expect(settings.find((setting) => setting.path.join(".") === "tabs.scope")?.default).toBe("cwd")
  expect(settings.find((setting) => setting.path.join(".") === "tabs.layout")?.default).toBe("horizontal")
  expect(settings.find((setting) => setting.path.join(".") === "tabs.indicators")).toMatchObject({
    default: "status",
    values: ["status", "numbers"],
  })
})

// openforge: notifications and sounds are on by default; the notification protocol is detected unless it is set.
test("turns notifications and sounds on by default, and detects the notification protocol", () => {
  expect(resolve({}, { terminalSuspend: true, environment: {} }).attention).toMatchObject({
    notifications: true,
    sound: true,
    volume: 0.4,
    sound_pack: "opencode.default",
    sounds: {},
    away_after: 3,
    protocol: "auto",
  })
  expect(
    resolve({ attention: { notifications: false, sound: false, protocol: "osc777" } }, { terminalSuspend: true })
      .attention,
  ).toMatchObject({ notifications: false, sound: false, protocol: "osc777" })
  for (const protocol of ["auto", "osc99", "osc777", "osc9"] as const)
    expect(decodeInfo({ attention: { protocol } })).toEqual({ attention: { protocol } })
  expect(() => decodeInfo({ attention: { protocol: "none" } })).toThrow()
  expect(
    ["notifications", "sound", "away_after", "protocol"].map(
      (key) => settings.find((setting) => setting.path.join(".") === `attention.${key}`)?.default,
    ),
  ).toEqual([true, true, 3, "auto"])
})

test("shows the new session location default in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.new_location")?.default).toBe("launch")
})

test("shows the TPS default in session settings", () => {
  const setting = settings.find((setting) => setting.path.join(".") === "session.tps")
  expect(setting?.category).toBe("Session")
  expect(setting?.default).toBe(true)
})

test("shows transcript verbosity in session settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.verbosity")).toMatchObject({
    category: "Session",
    // openforge: each tool call shows by default.
    default: "medium",
    values: ["low", "medium", "high"],
  })
})

test("names tool grouping explicitly in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.grouping")).toMatchObject({
    title: "Tool grouping",
    category: "Session",
    default: "auto",
    values: ["none", "auto"],
  })
})

test("validates terminal copy behavior", () => {
  for (const copy of ["manual", "select", "primary", "both"] as const) {
    expect(decodeInfo({ terminal: { copy } })).toEqual({ terminal: { copy } })
    expect(copyMode({ terminal: { copy } })).toBe(copy)
  }
  expect(() => decodeInfo({ terminal: { copy: "always" } })).toThrow()
  expect(copyMode({})).toBe(process.platform === "win32" ? "manual" : process.platform === "linux" ? "both" : "select")

  const setting = settings.find((setting) => setting.path.join(".") === "terminal.copy")
  expect(setting?.values).toEqual(["manual", "select", "primary", "both"])
  expect(setting?.default).toBe(copyMode({}))
})

test("uses command IDs as keybind keys", () => {
  const config = resolve({ keybinds: { "session.list": "ctrl+l" } }, { terminalSuspend: true })

  expect(config.keybinds.get("session.list")).toMatchObject([{ key: "ctrl+l" }])
  expect(TuiKeybind.unknownKeys({ session_list: "ctrl+l" })).toEqual(["session_list"])
  expect(
    Object.keys(TuiKeybind.Definitions)
      .filter((key) => key !== "leader")
      .every((key) => key.includes(".")),
  ).toBe(true)
})

test("preserves current navigation defaults", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.keybinds.get("open.menu")).toMatchObject([{ key: "ctrl+o" }])
  expect(config.keybinds.get("session.tab.next")).toMatchObject([{ key: "ctrl+tab,alt+down" }])
  expect(config.keybinds.get("session.tab.previous")).toMatchObject([{ key: "ctrl+shift+tab,alt+up" }])
  expect(config.keybinds.get("session.tab.next_unread")).toMatchObject([{ key: "alt+shift+down" }])
  expect(config.keybinds.get("session.tab.previous_unread")).toMatchObject([{ key: "alt+shift+up" }])
  expect(config.keybinds.get("session.tab.reopen")).toMatchObject([{ key: "ctrl+shift+t" }])
  expect(config.keybinds.get("session.tab.select.10")).toMatchObject([{ key: "<leader>0,ctrl+0" }])
  expect(config.keybinds.get("session.message.next")).toEqual([])
  expect(config.keybinds.get("session.message.previous")).toEqual([])
  expect(config.keybinds.get("session.message.user.next")).toMatchObject([{ key: "super+alt+]" }])
  expect(config.keybinds.get("session.message.user.previous")).toMatchObject([{ key: "super+alt+[" }])
  expect(config.keybinds.get("input.buffer.home")).toEqual([])
  expect(config.keybinds.get("input.buffer.end")).toEqual([])
  expect(config.keybinds.get("prompt.images.view")).toMatchObject([{ key: "<leader>i" }])
})

test("preserves migrated v1 keybind defaults", () => {
  const pairs = [
    ["app.exit", "app_exit"],
    ["prompt.paste", "input_paste"],
    ["prompt.queue", "prompt_queue"],
    ["session.delete", "session_delete"],
    ["session.list", "session_list"],
    ["agent.list", "agent_list"],
  ] as const

  pairs.forEach(([command, name]) => {
    expect(CommandMap[name]).toBe(command)
    expect(TuiKeybind.Definitions[command].default).toEqual(Definitions[name].default)
  })
})

test("accepts every v2-only named command ID", () => {
  const commands = [
    "server.pair",
    "session.toggle.exploration_grouping",
    "composer.subagent.up",
    "composer.subagent.down",
    "composer.subagent.select",
    "composer.subagent.interrupt",
    "composer.shell.up",
    "composer.shell.down",
    "composer.shell.kill",
    "diff.down",
    "diff.up",
    "diff.page.down",
    "diff.page.up",
    "diff.half_page.down",
    "diff.half_page.up",
    "diff.first",
    "diff.last",
    "diff.mark_reviewed",
    "opencode.settings",
    "service.restart",
    "session.cd",
    "app.scrap",
  ]
  const config = resolve(
    decodeInfo({ keybinds: Object.fromEntries(commands.map((command) => [command, "ctrl+alt+z"])) }),
    { terminalSuspend: true },
  )

  commands.forEach((command) => expect(config.keybinds.get(command)).toMatchObject([{ key: "ctrl+alt+z" }]))
})

test("centralizes named command defaults and resolves explicit none", () => {
  const defaults = {
    "composer.subagent.up": "up",
    "composer.subagent.down": "down",
    "composer.subagent.select": "return",
    "composer.subagent.interrupt": "ctrl+d",
    "composer.shell.up": "up",
    "composer.shell.down": "down",
    "composer.shell.kill": "ctrl+d",
    "diff.down": "j,down",
    "diff.up": "k,up",
    "diff.page.down": "pagedown,ctrl+f",
    "diff.page.up": "pageup,ctrl+b",
    "diff.half_page.down": "ctrl+d",
    "diff.half_page.up": "ctrl+u",
    "diff.first": "gg,home",
    "diff.last": "shift+g,end",
    "diff.next_file": "n,alt+down",
    "diff.previous_file": "p,alt+up",
    "diff.next_hunk": "]",
    "diff.previous_hunk": "[",
    "diff.mark_reviewed": "m",
    "diff.toggle_fullscreen": "f",
    "diff.help": "?,shift+?,shift+/",
  }
  const config = resolve({}, { terminalSuspend: true })
  Object.entries(defaults).forEach(([command, key]) => expect(config.keybinds.get(command)).toMatchObject([{ key }]))

  const disabled = resolve(
    decodeInfo({ keybinds: Object.fromEntries(Object.keys(defaults).map((command) => [command, "none"])) }),
    { terminalSuspend: true },
  )
  Object.keys(defaults).forEach((command) => expect(disabled.keybinds.get(command)).toEqual([]))
})

test("retired diff tree keybinds remain accepted but have no default bindings", () => {
  const ids = ["diff.toggle", "diff.expand", "diff.expand_all", "diff.collapse", "diff.switch_focus"]
  const defaults = resolve({}, { terminalSuspend: true })
  const overrides = Object.fromEntries(ids.map((id) => [id, "ctrl+alt+x"]))
  expect(decodeInfo({ keybinds: overrides }).keybinds).toEqual(overrides)
  ids.forEach((id) => expect(defaults.keybinds.get(id)).toEqual([]))
})

test("rejects orphaned keybind definitions", () => {
  expect(decodeInfo({ keybinds: { "app.heap_snapshot": "ctrl+h" } })).toEqual({ keybinds: {} })
})

test("uses ctrl+z for input undo when terminal suspend is unavailable", () => {
  const config = resolve({}, { terminalSuspend: false })
  expect(config.keybinds.has("terminal.suspend")).toBe(false)
  expect(config.keybinds.get("input.undo")).toMatchObject([{ key: "ctrl+z,ctrl+-,super+z" }])

  const overridden = resolve(
    { keybinds: { "terminal.suspend": "ctrl+s", "input.undo": "ctrl+u" } },
    { terminalSuspend: false },
  )
  expect(overridden.keybinds.has("terminal.suspend")).toBe(false)
  expect(overridden.keybinds.get("input.undo")).toMatchObject([{ key: "ctrl+u" }])
})

test("keeps turn token usage inside developer tools", () => {
  expect(settings.find((setting) => setting.path.join(".") === "debug.devtools")?.title).toBe("Developer tools")
  expect(settings.some((setting) => setting.path.join(".") === "debug.turn_tokens")).toBe(false)
})

test("provides config and its host interface", async () => {
  const config = resolve({}, { terminalSuspend: true })
  let current = {}
  const service: Interface = {
    get: async () => current,
    update: async (update) => {
      const draft: Record<string, any> = { ...current }
      update(draft)
      current = draft
      return draft
    },
  }
  let context: ReturnType<typeof useConfig> | undefined

  function Consumer() {
    context = useConfig()
    return <text>{`${context.data.mouse ? "mouse" : "none"} ${context.data.keybinds.get("leader")?.[0]?.key}`}</text>
  }

  const app = await testRender(() => (
    <ConfigProvider config={config} service={service}>
      <Consumer />
    </ConfigProvider>
  ))
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("mouse ctrl+x")
    if (!context) throw new Error("Config context was not provided")
    await context.update((draft) => {
      draft.mouse = false
      draft.keybinds = { leader: "ctrl+o" }
    })
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("none ctrl+o")
  } finally {
    app.renderer.destroy()
  }
})

// openforge (notifications step 2): attention.events, each event's notification and sound.
describe("attention.events", () => {
  const events = (attention: unknown) =>
    resolve(decodeInfo({ attention }), { terminalSuspend: true, environment: {} }).attention.events

  test("defaults: Done, Look, Decision, Blocked, Question, Error and CLIProxyPacer on with their sounds; Reply and Subagent done off, levels 1", () => {
    expect(events(undefined)).toEqual({
      done: { notification: true, sound: "bip-bop-01" },
      look: { notification: true, sound: "bip-bop-05" },
      decision: { notification: true, sound: "bip-bop-04" },
      blocked: { notification: true, sound: "alert-02" },
      reply: { notification: false, sound: "off" },
      subagent_done: { notification: false, sound: "off", levels: 1 },
      question: { notification: true, sound: "bip-bop-03", permission: "bip-bop-03" },
      error: { notification: true, sound: "nope-03" },
      pacer: { notification: true, sound: "alert-01" },
    })
  })

  test("a sound is off, a built-in sound, or an absolute path", () => {
    expect(
      events({
        events: {
          done: { sound: "off" },
          reply: { notification: true, sound: "yup-06" },
          error: { sound: "/home/me/fail.mp3" },
          subagent_done: { levels: 9 },
        },
      }),
    ).toMatchObject({
      done: { notification: true, sound: "off" },
      reply: { notification: true, sound: "yup-06" },
      error: { sound: "/home/me/fail.mp3" },
      subagent_done: { levels: 9 },
    })
  })

  test("an invalid value falls back to its default, field by field, and takes no other setting with it", () => {
    const info = decodeInfo({
      animations: true,
      attention: {
        volume: 0.7,
        events: {
          done: { notification: "yes", sound: "beep" },
          reply: { notification: true, sound: "sounds/relative.wav" },
          subagent_done: { notification: true, levels: 12 },
          question: 5,
          error: { sound: "nope-03", extra: 1 },
        },
      },
    })
    expect(info.animations).toBe(true)
    expect(info.attention?.volume).toBe(0.7)
    expect(resolve(info, { terminalSuspend: true, environment: {} }).attention.events).toEqual({
      done: { notification: true, sound: "bip-bop-01" },
      look: { notification: true, sound: "bip-bop-05" },
      decision: { notification: true, sound: "bip-bop-04" },
      blocked: { notification: true, sound: "alert-02" },
      reply: { notification: true, sound: "off" },
      subagent_done: { notification: true, sound: "off", levels: 1 },
      question: { notification: true, sound: "bip-bop-03", permission: "bip-bop-03" },
      error: { notification: true, sound: "nope-03" },
      pacer: { notification: true, sound: "alert-01" },
    })
    expect(events({ events: "loud" })).toEqual(events(undefined))
    expect(events({ events: { subagent_done: { levels: 2.5 } } }).subagent_done.levels).toBe(1)
  })

  test("a file in the old attention.sounds is used for its event while that event's sound is unset", () => {
    const sounds = {
      done: "/old/done.wav",
      subagent_done: "/old/sub.wav",
      question: "/old/q.wav",
      permission: "/old/p.wav",
      error: "/old/e.wav",
    }
    expect(events({ sounds })).toMatchObject({
      done: { sound: "/old/done.wav" },
      reply: { sound: "off" },
      subagent_done: { sound: "/old/sub.wav" },
      question: { sound: "/old/q.wav", permission: "/old/p.wav" },
      error: { sound: "/old/e.wav" },
    })
    expect(events({ sounds, events: { done: { sound: "alert-02" }, question: { sound: "off" } } })).toMatchObject({
      done: { sound: "alert-02" },
      question: { sound: "off", permission: "off" },
    })
    // Without the old permission file, a permission plays the question's default, not the old question file.
    expect(events({ sounds: { question: "/old/q.wav" } }).question.permission).toBe("bip-bop-03")
  })

  test("the cli.json schema describes them", () => {
    const document = Schema.toJsonSchemaDocument(Info)
    expect(document).toHaveProperty([
      "schema",
      "properties",
      "attention",
      "anyOf",
      0,
      "properties",
      "events",
      "anyOf",
      0,
      "properties",
      "subagent_done",
      "anyOf",
      0,
      "properties",
      "levels",
      "anyOf",
      0,
    ])
  })
})
