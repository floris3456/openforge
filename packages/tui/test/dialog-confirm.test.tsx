/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { setupCommand } from "../src/clipboard-elsewhere"
import { ConfigProvider } from "../src/config"
import { Keymap } from "../src/context/keymap"
import { ThemeProvider } from "../src/context/theme"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { DialogConfirm } from "../src/ui/dialog-confirm"
import { ToastProvider } from "../src/ui/toast"
import { emptyThemeSource } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const command = setupCommand("1.2.3", "box:/home/me")!

for (const [width, size] of [
  [100, "large"],
  [80, "large"],
  [64, "medium"],
] as const)
  test(`a command breaks only at its spaces, ${width} wide`, async () => {
    function Opened() {
      const dialog = useDialog()
      onMount(() =>
        dialog.replace(() => <DialogConfirm title="Sure?" message="Run this:" command={command} />, undefined, {
          size,
        }),
      )
      return null
    }
    const app = await testRender(
      () => (
        <TestTuiContexts>
          <ConfigProvider config={createTuiResolvedConfig()}>
            <Keymap.Provider>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <ToastProvider>
                  <DialogProvider>
                    <Opened />
                  </DialogProvider>
                </ToastProvider>
              </ThemeProvider>
            </Keymap.Provider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width, height: 30 },
    )
    app.renderer.start()
    try {
      const frame = await app.waitForFrame((frame) => frame.includes("--find"))
      const lines = frame.split("\n").map((line) => line.trim())
      const from = lines.findIndex((line) => line.startsWith("curl"))
      const shown = lines.slice(from, lines.indexOf("", from))
      // The address alone can be wider than the dialog, which then breaks it anywhere.
      const address = command.split(" ").find((word) => word.startsWith("https://"))!
      const broken = new RegExp([...address].map((char) => RegExp.escape(char)).join(" ?"))
      expect(shown.join(" ").replace(broken, address)).toBe(command)
      if (size === "large" && width === 100) expect(shown.some((line) => line.includes(address))).toBe(true)
    } finally {
      app.renderer.destroy()
    }
  })
