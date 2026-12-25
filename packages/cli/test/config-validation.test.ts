import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { expect, test } from "bun:test"
import { parse } from "jsonc-parser"
import path from "path"
import { Config } from "../src/config"
import { tmpdir } from "./fixture/tmpdir"

function provide<A, E>(directory: string, effect: Effect.Effect<A, E, Config.Service>) {
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(Config.layer),
      Effect.provide(Global.layerWith({ config: directory, state: directory })),
      Effect.provide(NodeFileSystem.layer),
    ),
  )
}

test("only the wrong setting counts as unset while all other settings stay in force", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    JSON.stringify({
      theme: { name: "dracula", mode: "purple" },
      animations: false,
      mouse: false,
      leader: { timeout: "soon" },
      scroll: { speed: 0, acceleration: true },
      attention: { volume: 2, notifications: false },
      tabs: true,
      keybinds: { "app.exit": 42, "session.list": "ctrl+l" },
      experimental: { "new-designs": false, broken_flag: "yes" },
    }),
  )

  const seen: unknown[] = []
  const loaded = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (service as { onProblem?: (cb: (items: readonly unknown[]) => void) => () => void }).onProblem?.(
        (items) => seen.push(...items),
      )
      try {
        return yield* service.get()
      } finally {
        unsub?.()
      }
    }),
  )

  expect(loaded).toEqual({
    theme: { name: "dracula" },
    animations: false,
    mouse: false,
    leader: {},
    scroll: { acceleration: true },
    attention: { notifications: false },
    keybinds: { "session.list": "ctrl+l" },
    experimental: { "new-designs": false },
  })
  expect(seen.length).toBeGreaterThanOrEqual(7)
})

test("while running, a setting changed to a wrong value keeps its last good value and reports once per distinct wrong value", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, JSON.stringify({ theme: { name: "dracula" }, animations: false, leader: { timeout: 500 } }))

  const batches: unknown[][] = []
  const result = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (service as { onProblem?: (cb: (items: readonly unknown[]) => void) => () => void }).onProblem?.(
        (items) => batches.push([...items]),
      )
      try {
        const first = yield* service.get()

        // Break leader.timeout while updating theme.name
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ theme: { name: "nord" }, animations: false, leader: { timeout: "soon" } })),
        )
        const second = yield* service.get()

        // Reading the exact same broken file again does not re-notify
        const third = yield* service.get()

        // Changing leader.timeout to another wrong value notifies again and still keeps 500
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ theme: { name: "nord" }, animations: false, leader: { timeout: -5 } })),
        )
        const fourth = yield* service.get()

        // Fixing leader.timeout applies the new value immediately
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ theme: { name: "nord" }, animations: false, leader: { timeout: 750 } })),
        )
        const fifth = yield* service.get()

        // Breaking it back to "soon" after it was fixed notifies again
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ theme: { name: "nord" }, animations: false, leader: { timeout: "soon" } })),
        )
        const sixth = yield* service.get()

        // Removing leader.timeout altogether clears it to unset
        yield* Effect.promise(() => Bun.write(file, JSON.stringify({ theme: { name: "nord" }, animations: false })))
        const seventh = yield* service.get()

        return { first, second, third, fourth, fifth, sixth, seventh }
      } finally {
        unsub?.()
      }
    }),
  )

  expect(result.first.leader?.timeout).toBe(500)
  expect(result.second).toMatchObject({ theme: { name: "nord" }, animations: false, leader: { timeout: 500 } })
  expect(result.third.leader?.timeout).toBe(500)
  expect(result.fourth.leader?.timeout).toBe(500)
  expect(result.fifth.leader?.timeout).toBe(750)
  expect(result.sixth.leader?.timeout).toBe(750)
  expect(result.seventh.leader).toBeUndefined()

  expect(batches).toHaveLength(3)
  expect(batches[0]?.[0]).toMatchObject({ kind: "value", setting: "leader.timeout", actual: '"soon"' })
  expect(batches[1]?.[0]).toMatchObject({ kind: "value", setting: "leader.timeout", actual: "-5" })
  expect(batches[2]?.[0]).toMatchObject({ kind: "value", setting: "leader.timeout", actual: '"soon"' })
})

test("an unreadable file with a syntax error reports the line once and keeps last good settings", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, JSON.stringify({ theme: { name: "dracula" }, animations: false }))

  const batches: unknown[][] = []
  const result = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (service as { onProblem?: (cb: (items: readonly unknown[]) => void) => () => void }).onProblem?.(
        (items) => batches.push([...items]),
      )
      try {
        const good = yield* service.get()
        yield* Effect.promise(() => Bun.write(file, '{\n  "theme": { "name": "nord" },\n  "animations": true\n'))
        const broken1 = yield* service.get()
        const broken2 = yield* service.get()
        // Different syntax error on another line re-alerts
        yield* Effect.promise(() => Bun.write(file, '{\n  "animations": nope\n}\n'))
        const broken3 = yield* service.get()
        // Mended file applies again
        yield* Effect.promise(() => Bun.write(file, JSON.stringify({ theme: { name: "nord" }, animations: true })))
        const fixed = yield* service.get()
        return { good, broken1, broken2, broken3, fixed }
      } finally {
        unsub?.()
      }
    }),
  )

  expect(result.good).toEqual({ theme: { name: "dracula" }, animations: false })
  expect(result.broken1).toEqual({ theme: { name: "dracula" }, animations: false })
  expect(result.broken2).toEqual({ theme: { name: "dracula" }, animations: false })
  expect(result.broken3).toEqual({ theme: { name: "dracula" }, animations: false })
  expect(result.fixed).toEqual({ theme: { name: "nord" }, animations: true })

  expect(batches).toHaveLength(2)
  expect(batches[0]?.[0]).toMatchObject({ kind: "parse", line: 4, keptPrevious: true })
  expect(batches[1]?.[0]).toMatchObject({ kind: "parse", line: 2, keptPrevious: true })
})

test("an unreadable file at start reports default settings apply rather than previous settings kept", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, '{\n  "theme": { "name": "dracula" },\n  "animations": false\n')

  const chunks: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
    return true
  }) as typeof process.stderr.write

  try {
    const loaded = await provide(
      directory.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        return yield* service.get()
      }),
    )
    expect(loaded).toEqual({})
  } finally {
    process.stderr.write = original
  }

  const line = chunks.join("").trim()
  expect(line).toContain("cli.json:4:")
  expect(line).toContain("default settings apply")
  expect(line).not.toContain("previous settings kept")

  // While running after a good read, stderr says previous settings kept instead.
  const whileRunningChunks: string[] = []
  process.stderr.write = ((chunk: string | Uint8Array) => {
    whileRunningChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
    return true
  }) as typeof process.stderr.write

  try {
    await Bun.write(file, JSON.stringify({ animations: false }))
    await provide(
      directory.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        yield* service.get()
        yield* Effect.promise(() => Bun.write(file, '{\n  "animations": true\n'))
        yield* service.get()
      }),
    )
  } finally {
    process.stderr.write = original
  }

  const runningLine = whileRunningChunks.join("").trim()
  expect(runningLine).toContain("cli.json:3:")
  expect(runningLine).toContain("previous settings kept")
  expect(runningLine).not.toContain("default settings apply")
})

test("without a window subscriber, problems are written once to stderr with the setting, value, and expectation", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, JSON.stringify({ animations: false, leader: { timeout: "soon" } }))

  const chunks: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
    return true
  }) as typeof process.stderr.write

  try {
    await provide(
      directory.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        yield* service.get()
        yield* service.get()
        yield* Effect.promise(() => Bun.write(file, JSON.stringify({ animations: false, leader: { timeout: -1 } })))
        yield* service.get()
      }),
    )
  } finally {
    process.stderr.write = original
  }

  const output = chunks.join("")
  const lines = output.trim().split("\n").filter(Boolean)
  expect(lines).toHaveLength(2)
  expect(lines[0]).toContain("leader.timeout")
  expect(lines[0]).toContain('"soon"')
  expect(lines[0]).toContain("whole number")
  expect(lines[1]).toContain("leader.timeout")
  expect(lines[1]).toContain("-1")
})

test("update succeeds while a wrong value stands in cli.json and leaves the wrong value untouched on disk", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    [
      "{",
      "  // User comment",
      '  "theme": { "name": "dracula", "mode": "purple" },',
      '  "leader": { "timeout": "soon" },',
      '  "animations": false',
      "}",
      "",
    ].join("\n"),
  )

  const batches: unknown[][] = []
  const updated = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (service as { onProblem?: (cb: (items: readonly unknown[]) => void) => () => void }).onProblem?.(
        (items) => batches.push([...items]),
      )
      try {
        yield* service.get()
        return yield* service.update((draft) => {
          draft.animations = true
          draft.theme = { ...draft.theme, name: "nord" }
        })
      } finally {
        unsub?.()
      }
    }),
  )

  expect(updated).toEqual({
    theme: { name: "nord" },
    leader: {},
    animations: true,
  })
  const text = await Bun.file(file).text()
  expect(text).toContain("// User comment")
  expect(parse(text)).toEqual({
    theme: { name: "nord", mode: "purple" },
    leader: { timeout: "soon" },
    animations: true,
  })
  // Only the initial get() reported the pre-existing bad values; update() did not repeat them
  expect(batches).toHaveLength(1)
})

test("unknown keys stay ignored and debug.turn_tokens shows its actual wrong value", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    JSON.stringify({
      unknown_top_level: 123,
      animations: false,
      keybinds: { "unknown.command": "ctrl+k", "session.list": "ctrl+l" },
      debug: { turn_tokens: "all" },
    }),
  )

  const seen: { setting?: string; actual?: string; expected?: string }[] = []
  const loaded = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (
        service as {
          onProblem?: (cb: (items: readonly { setting?: string; actual?: string; expected?: string }[]) => void) => () => void
        }
      ).onProblem?.((items) => seen.push(...items))
      try {
        return yield* service.get()
      } finally {
        unsub?.()
      }
    }),
  )

  expect(loaded).toMatchObject({
    animations: false,
    keybinds: { "session.list": "ctrl+l" },
    debug: {},
  })
  expect(seen.some((item) => item.setting?.includes("unknown"))).toBe(false)
  expect(seen).toContainEqual(
    expect.objectContaining({
      setting: "debug.turn_tokens",
      actual: '"all"',
      expected: 'true, false, or "verbose"',
    }),
  )
})

test("lenient sections (attention.events, projects, theme.agent) also report invalid values while keeping valid siblings", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    JSON.stringify({
      theme: { name: "dracula", agent: { base: "nord", strength: "extreme", follow: ["panels", "invalid"] } },
      projects: { proj_a: { theme: { name: "nord" } }, proj_bad: 3, proj_odd: { theme: { name: 7 } } },
      attention: { events: { done: { sound: "beep", notification: false }, subagent_done: { levels: 99 } } },
    }),
  )

  const seen: { setting?: string }[] = []
  const loaded = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (
        service as { onProblem?: (cb: (items: readonly { setting?: string }[]) => void) => () => void }
      ).onProblem?.((items) => seen.push(...items))
      try {
        return yield* service.get()
      } finally {
        unsub?.()
      }
    }),
  )

  expect(loaded).toEqual({
    theme: { name: "dracula", agent: { base: "nord", follow: ["panels"] } },
    projects: { proj_a: { theme: { name: "nord" } }, proj_odd: { theme: {} } },
    attention: { events: { done: { notification: false }, subagent_done: {} } },
  })
  const settings = seen.map((item) => item.setting)
  expect(settings).toContain("theme.agent.strength")
  expect(settings).toContain("theme.agent.follow[1]")
  expect(settings).toContain("projects.proj_bad")
  expect(settings).toContain("projects.proj_odd.theme.name")
  expect(settings).toContain("attention.events.done.sound")
  expect(settings).toContain("attention.events.subagent_done.levels")
})

test("update rejects an invalid update draft and refuses to overwrite a syntactically broken file", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, JSON.stringify({ animations: true }))

  const invalidDraft = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service
        .update((draft) => {
          ;(draft as Record<string, unknown>).animations = "nope"
        })
        .pipe(Effect.flip)
    }),
  )
  expect(invalidDraft).toBeInstanceOf(Error)
  expect(await Bun.file(file).json()).toEqual({ animations: true })

  const brokenText = '{\n  "animations": true\n'
  await Bun.write(file, brokenText)
  const brokenWrite = await provide(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      const unsub = (service as { onProblem?: (cb: () => void) => () => void }).onProblem?.(() => {})
      try {
        return yield* service
          .update((draft) => {
            draft.mouse = false
          })
          .pipe(Effect.flip)
      } finally {
        unsub?.()
      }
    }),
  )
  expect(brokenWrite).toBeInstanceOf(Error)
  expect(await Bun.file(file).text()).toBe(brokenText)
})

