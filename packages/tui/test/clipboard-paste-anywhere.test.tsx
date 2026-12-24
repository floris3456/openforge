/** @jsxImportSource @opentui/solid */
import { type InputRenderable, type TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { PasteIntoFocused } from "../src/clipboard-elsewhere"
import { ConfigProvider } from "../src/config"
import type { ClipboardContent } from "../src/context/clipboard"
import { Keymap } from "../src/context/keymap"
import { ToastProvider, useToast } from "../src/ui/toast"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

test("the paste key fills the field that has the focus, unless the field has a paste of its own", async () => {
  const held = { content: { mime: "text/plain", data: "one\r\ntwo" } as ClipboardContent, reads: 0 }
  const clipboard = { read: async () => (held.reads++, held.content), write: async () => {} }
  const [own, setOwn] = createSignal(false)
  const [on, setOn] = createSignal(false)
  const pasted: string[] = []
  let area!: TextareaRenderable
  let line!: InputRenderable
  let toast!: ReturnType<typeof useToast>
  function Fields() {
    toast = useToast()
    Keymap.createLayer(() => ({
      enabled: own(),
      commands: [{ id: "prompt.paste", title: "Own", run: () => void pasted.push("own") }],
    }))
    return (
      <box>
        <textarea ref={(item: TextareaRenderable) => (area = item)} focused height={3} />
        <input ref={(item: InputRenderable) => (line = item)} />
      </box>
    )
  }
  const app = await testRender(
    () => (
      <TestTuiContexts clipboard={clipboard}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <PasteIntoFocused enabled={on} />
              <Fields />
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 60, height: 12, kittyKeyboard: true },
  )
  const press = async () => {
    app.mockInput.pressKey("v", { ctrl: true })
    await Bun.sleep(0)
    await app.renderOnce()
  }
  try {
    await press()
    expect([held.reads, area.plainText]).toEqual([0, ""])

    setOn(true)
    await press()
    expect(area.plainText).toBe("one\ntwo")
    line.focus()
    await press()
    expect(line.value).toBe("onetwo")

    held.content = { mime: "image/png", data: "iVBORw==" }
    await press()
    expect(line.value).toBe("onetwo")
    expect(toast.currentToast?.message).toContain("only into a message")

    setOwn(true)
    const { reads } = held
    await press()
    expect([pasted, held.reads]).toEqual([["own"], reads])
  } finally {
    app.renderer.destroy()
  }
})
