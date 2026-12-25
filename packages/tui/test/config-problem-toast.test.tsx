/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { ConfigProvider, resolve, type Interface } from "../src/config"
import { ThemeProvider } from "../src/context/theme"
import { Toast, ToastProvider, useToast, type ToastContext } from "../src/ui/toast"
import { emptyThemeSource } from "./fixture/fixture"
import { onMount } from "solid-js"

test("ConfigProblemToast shows startup and live config problems via Toast without inventing a new notice", async () => {
  const { ConfigProblemToast } = await import("../src/component/config-problem-toast")
  let listener: ((problems: readonly any[]) => void) | undefined
  const service: Interface & { onProblem?: (cb: (problems: readonly any[]) => void) => () => void } = {
    get: async () => ({}),
    update: async () => ({}),
    onProblem: (cb) => {
      listener = cb
      return () => {
        if (listener === cb) listener = undefined
      }
    },
  }

  let toast: ToastContext | undefined
  function Capture() {
    const t = useToast()
    onMount(() => (toast = t))
    return null
  }

  const app = await testRender(
    () => (
      <ConfigProvider config={resolve({}, { terminalSuspend: true })} service={service}>
        <ToastProvider>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Capture />
            <ConfigProblemToast />
            <Toast />
          </ThemeProvider>
        </ToastProvider>
      </ConfigProvider>
    ),
    { width: 90, height: 15 },
  )

  try {
    await app.waitFor(() => toast !== undefined && listener !== undefined)
    listener!([
      {
        kind: "value",
        file: "/tmp/cli.json",
        setting: "leader.timeout",
        actual: '"soon"',
        expected: "a whole number greater than 0",
        key: 'value:leader.timeout:"soon"',
      },
    ])
    await app.renderOnce()
    expect(toast!.currentToast?.variant).toBe("warning")
    expect(toast!.currentToast?.title).toContain("cli.json")
    expect(toast!.currentToast?.message).toContain("leader.timeout")
    expect(toast!.currentToast?.message).toContain('"soon"')
    expect(toast!.currentToast?.message).toContain("whole number")
    expect(app.captureCharFrame()).toContain("leader.timeout")

    listener!([
      {
        kind: "parse",
        file: "/tmp/cli.json",
        line: 4,
        column: 1,
        reason: "missing closing brace '}'",
        keptPrevious: false,
        key: "parse:4:CloseBraceExpected",
      },
    ])
    await app.renderOnce()
    expect(toast!.currentToast?.variant).toBe("error")
    expect(toast!.currentToast?.message).toContain("Line 4")
    expect(toast!.currentToast?.message).toContain("Default settings apply.")
    expect(toast!.currentToast?.message).not.toContain("Previous settings kept.")
    expect(app.captureCharFrame().replace(/[┃\s]+/g, " ")).toContain("Default settings apply.")

    listener!([
      {
        kind: "parse",
        file: "/tmp/cli.json",
        line: 5,
        column: 1,
        reason: "missing closing brace '}'",
        keptPrevious: true,
        key: "parse:5:CloseBraceExpected",
      },
    ])
    await app.renderOnce()
    expect(toast!.currentToast?.variant).toBe("error")
    expect(toast!.currentToast?.message).toContain("Line 5")
    expect(toast!.currentToast?.message).toContain("Previous settings kept.")
    expect(app.captureCharFrame().replace(/[┃\s]+/g, " ")).toContain("Previous settings kept.")

    listener!([
      { kind: "value", file: "/tmp/cli.json", setting: "animations", actual: '"no"', expected: "true or false", key: "v1" },
      { kind: "value", file: "/tmp/cli.json", setting: "mouse", actual: '"no"', expected: "true or false", key: "v2" },
      { kind: "value", file: "/tmp/cli.json", setting: "theme.mode", actual: '"purple"', expected: '"system", "dark", or "light"', key: "v3" },
      { kind: "value", file: "/tmp/cli.json", setting: "leader.timeout", actual: '"soon"', expected: "a whole number greater than 0", key: "v4" },
      { kind: "value", file: "/tmp/cli.json", setting: "debug.turn_tokens", actual: '"all"', expected: 'true, false, or "verbose"', key: "v5" },
    ])
    await app.renderOnce()
    expect(toast!.currentToast?.message).toContain("animations")
    expect(toast!.currentToast?.message).toContain("mouse")
    expect(toast!.currentToast?.message).toContain("theme.mode")
    expect(toast!.currentToast?.message).toContain("leader.timeout")
    expect(toast!.currentToast?.message).toContain("debug.turn_tokens")
    expect(toast!.currentToast?.message).not.toContain("more invalid")
  } finally {
    app.renderer.destroy()
  }
})

test("createProblemBuffer delivers startup problems emitted before ConfigProblemToast mounts", async () => {
  const { createProblemBuffer } = await import("../src/config")
  const { ConfigProblemToast } = await import("../src/component/config-problem-toast")
  let emit: ((problems: readonly any[]) => void) | undefined
  const buffer = createProblemBuffer((cb) => {
    emit = cb
    return () => {
      if (emit === cb) emit = undefined
    }
  })

  // Emit before the TUI renders (as happens during Tui.run's initial input.config.get())
  emit!([
    {
      kind: "value",
      file: "/tmp/cli.json",
      setting: "theme.mode",
      actual: '"purple"',
      expected: '"system", "dark", or "light"',
      key: 'value:theme.mode:"purple"',
    },
  ])

  let toast: ToastContext | undefined
  function Capture() {
    const t = useToast()
    onMount(() => (toast = t))
    return null
  }

  const app = await testRender(
    () => (
      <ConfigProvider
        config={resolve({}, { terminalSuspend: true })}
        service={{ get: async () => ({}), update: async () => ({}), onProblem: buffer.onProblem }}
      >
        <ToastProvider>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Capture />
            <ConfigProblemToast />
            <Toast />
          </ThemeProvider>
        </ToastProvider>
      </ConfigProvider>
    ),
    { width: 90, height: 15 },
  )

  try {
    await app.waitFor(() => toast?.currentToast !== null && toast?.currentToast !== undefined)
    expect(toast!.currentToast?.variant).toBe("warning")
    expect(toast!.currentToast?.message).toContain("theme.mode")
    expect(toast!.currentToast?.message).toContain('"purple"')
  } finally {
    buffer.dispose()
    app.renderer.destroy()
  }
})
