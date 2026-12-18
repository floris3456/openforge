/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider, useToast } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

// A toast raised while a dialog is open is drawn over the dialog, whichever dialog it is: the layers are ordered where
// the dialogs are drawn (task m5y148tgs6pn: a refused answer's toast stayed hidden behind the full-window review screen).

function Opener(props: { size?: "full" }) {
  const dialog = useDialog()
  const toast = useToast()
  onMount(() => {
    dialog.replace(
      () => (
        <box flexGrow={1}>
          <text>DIALOG BODY</text>
        </box>
      ),
      undefined,
      props.size ? { size: props.size } : undefined,
    )
    toast.show({ variant: "error", message: "Not saved: the server said no" })
  })
  return <text>CHAT UNDER IT</text>
}

for (const size of [undefined, "full"] as const) {
  test(`a toast shows over an open ${size ?? "regular"} dialog`, async () => {
    await using temporary = await tmpdir()
    const app = await testRender(
      () => (
        <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
          <ConfigProvider config={createTuiResolvedConfig({})}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <Keymap.Provider>
                <ToastProvider>
                  <DialogProvider>
                    <Opener size={size} />
                  </DialogProvider>
                </ToastProvider>
              </Keymap.Provider>
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 100, height: 30 },
    )
    try {
      app.renderer.start()
      const frame = await app.waitForFrame((frame) => frame.includes("DIALOG BODY"))
      const shown = frame.includes("Not saved: the server said no")
        ? frame
        : await app.waitForFrame((frame) => frame.includes("Not saved: the server said no"), { maxPasses: 30 })
      // Drawn once, in the top-right corner, over the dialog's dimmed backdrop.
      expect(shown.split("Not saved: the server said no").length).toBe(2)
      expect(shown.split("\n").findIndex((row) => row.includes("Not saved"))).toBeLessThan(4)
    } finally {
      app.renderer.destroy()
    }
  })
}
