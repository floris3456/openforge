/** @jsxImportSource @opentui/solid */
import { type InputRenderable, type TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { createSignal } from "solid-js"
import { ElsewhereClipboardProvider, PasteIntoFocused, type AskClipboard } from "../src/clipboard-elsewhere"
import { ConfigProvider, resolve } from "../src/config"
import { ClientProvider } from "../src/context/client"
import { useClipboard, type ClipboardContent } from "../src/context/clipboard"
import { Keymap } from "../src/context/keymap"
import { RunFooterView } from "../src/mini/footer.view"
import { RUN_THEME_FALLBACK } from "../src/mini/theme"
import type { FooterState, FooterSubagentState, FooterView } from "../src/mini/types"
import { ToastProvider, useToast } from "../src/ui/toast"
import { tmpdir } from "./fixture/fixture"
import { createApi, createFetch, json } from "./fixture/tui-client"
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

function withoutDisplay() {
  const display = process.env.DISPLAY
  const wayland = process.env.WAYLAND_DISPLAY
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  return () => {
    if (display === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = display
    if (wayland === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = wayland
  }
}

test("with the switch missing or on, the window's Ctrl+V reads the person's clipboard; off, it keeps this host's and leaves plain fields alone", async () => {
  const restore = withoutDisplay()
  try {
    for (const experimental of [undefined, { "clipboard-elsewhere": false }, { "clipboard-elsewhere": true }]) {
      const own = { reads: 0, content: { mime: "text/plain", data: "this host's" } as ClipboardContent }
      const asked = { count: 0 }
      const calls = createFetch((url) => {
        if (url.pathname !== "/api/experimental/attention/clipboard") return undefined
        asked.count++
        return json({
          data: {
            type: "content",
            computer: "desk",
            mime: "text/plain",
            data: Buffer.from("from desk").toString("base64"),
          },
        })
      })
      let area!: TextareaRenderable
      let readClipboard!: () => Promise<ClipboardContent | undefined>
      function Fields() {
        const clipboard = useClipboard()
        readClipboard = () => clipboard.read()
        return <textarea ref={(item: TextareaRenderable) => (area = item)} focused height={3} />
      }
      const app = await testRender(
        () => (
          <TestTuiContexts clipboard={{ read: async () => (own.reads++, own.content), write: async () => {} }}>
            <ConfigProvider config={createTuiResolvedConfig(experimental ? { experimental } : {})}>
              <Keymap.Provider>
                <ToastProvider>
                  <ClientProvider api={createApi(calls.fetch)}>
                    <ElsewhereClipboardProvider>
                      <Fields />
                    </ElsewhereClipboardProvider>
                  </ClientProvider>
                </ToastProvider>
              </Keymap.Provider>
            </ConfigProvider>
          </TestTuiContexts>
        ),
        { width: 60, height: 12, kittyKeyboard: true },
      )
      try {
        await app.renderOnce()
        app.mockInput.pressKey("v", { ctrl: true })
        await Bun.sleep(20)
        await app.renderOnce()
        if (experimental?.["clipboard-elsewhere"] !== false) {
          expect([asked.count, own.reads, area.plainText]).toEqual([1, 0, "from desk"])
        } else {
          // Exact after-0169 behaviour: plain fields don't intercept Ctrl+V, and clipboard.read() uses this host's.
          expect([asked.count, own.reads, area.plainText]).toEqual([0, 0, ""])
          expect(await readClipboard()).toEqual(own.content)
          expect([asked.count, own.reads]).toEqual([0, 1])
        }
      } finally {
        app.renderer.destroy()
      }
    }
  } finally {
    restore()
  }
})

test("with the switch missing or on, mini's Ctrl+V asks the service; off, it never does", async () => {
  const restore = withoutDisplay()
  try {
    for (const experimental of [undefined, { "clipboard-elsewhere": false }, { "clipboard-elsewhere": true }]) {
      const asked = { count: 0 }
      const ask: AskClipboard = async () => {
        asked.count++
        return {
          type: "content",
          computer: "desk",
          mime: "text/plain",
          data: Buffer.from("from desk").toString("base64"),
        }
      }
      const config = resolve(experimental ? { experimental } : {}, { terminalSuspend: true })
      const [state] = createSignal<FooterState>({
        phase: "idle",
        status: "",
        notice: "",
        model: "gpt-5",
        usage: undefined,
        first: false,
        interrupt: 0,
        exit: 0,
      })
      const [view] = createSignal<FooterView>({ type: "prompt" })
      const [subagents] = createSignal<FooterSubagentState>({ tabs: [], details: {}, permissions: [], forms: [] })
      const app = await testRender(
        () => (
          <Keymap.Provider config={config}>
            <RunFooterView
              directory={() => "/tmp"}
              findFiles={async () => []}
              askClipboard={ask}
              agents={() => []}
              references={() => []}
              commands={() => []}
              providers={() => undefined}
              currentAgent={() => "Build"}
              currentAgentID={() => "build"}
              currentModel={() => undefined}
              variants={() => []}
              currentVariant={() => undefined}
              state={state}
              view={view}
              subagent={subagents}
              theme={() => RUN_THEME_FALLBACK}
              tuiConfig={config}
              miniSettings={() => ({
                thinking: "hide",
                tools: "show",
                shell_output: "hide",
                turn_summary: "show",
                footer: "show",
                splash: "show",
                work_spinner: "block-soft-slide",
                mono: false,
              })}
              mono={false}
              onSubmit={() => true}
              onPermissionReply={() => {}}
              onFormReply={() => {}}
              onFormCancel={() => {}}
              onCycle={() => {}}
              onInterrupt={() => false}
              onEditorOpen={async () => undefined}
              onInputClear={() => {}}
              onExit={() => {}}
              onAgentSelect={() => {}}
              onModelSelect={() => {}}
              onVariantSelect={() => {}}
              onRows={() => {}}
              onLayout={() => {}}
              onStatus={() => {}}
              onMiniSettingChange={() => {}}
            />
          </Keymap.Provider>
        ),
        { width: 100, height: 8, kittyKeyboard: true },
      )
      try {
        await app.renderOnce()
        app.mockInput.pressKey("v", { ctrl: true })
        await Bun.sleep(20)
        await app.renderOnce()
        if (experimental?.["clipboard-elsewhere"] !== false) {
          expect(asked.count).toBe(1)
          expect(app.renderer.currentFocusedEditor?.plainText).toBe("from desk")
        } else {
          expect(asked.count).toBe(0)
        }
      } finally {
        app.renderer.destroy()
      }
    }
  } finally {
    restore()
  }
})

test.skipIf(process.platform === "win32")(
  "mini picks up changes to cli.json on the next paste, including atomic rename (off -> on -> off)",
  async () => {
    const restore = withoutDisplay()
    await using dir = await tmpdir()
    const file = path.join(dir.path, "cli.json")
    const replace = async (value: boolean) => {
      const temp = `${file}.tmp`
      await writeFile(temp, JSON.stringify({ experimental: { "clipboard-elsewhere": value } }))
      await rename(temp, file)
    }
    const asked = { count: 0 }
    const ask: AskClipboard = async () => {
      asked.count++
      return {
        type: "content",
        computer: "desk",
        mime: "text/plain",
        data: Buffer.from(`from desk ${asked.count}`).toString("base64"),
      }
    }
    const config = resolve({ experimental: { "clipboard-elsewhere": false } }, { terminalSuspend: true })
    await replace(false)
    const [state] = createSignal<FooterState>({
      phase: "idle",
      status: "",
      notice: "",
      model: "gpt-5",
      usage: undefined,
      first: false,
      interrupt: 0,
      exit: 0,
    })
    const [view] = createSignal<FooterView>({ type: "prompt" })
    const [subagents] = createSignal<FooterSubagentState>({ tabs: [], details: {}, permissions: [], forms: [] })
    const app = await testRender(
      () => (
        <Keymap.Provider config={config}>
          <RunFooterView
            directory={() => "/tmp"}
            findFiles={async () => []}
            askClipboard={ask}
            config={{ path: file, get: () => Bun.file(file).json().catch(() => ({})) }}
            agents={() => []}
            references={() => []}
            commands={() => []}
            providers={() => undefined}
            currentAgent={() => "Build"}
            currentAgentID={() => "build"}
            currentModel={() => undefined}
            variants={() => []}
            currentVariant={() => undefined}
            state={state}
            view={view}
            subagent={subagents}
            theme={() => RUN_THEME_FALLBACK}
            tuiConfig={config}
            miniSettings={() => ({
              thinking: "hide",
              tools: "show",
              shell_output: "hide",
              turn_summary: "show",
              footer: "show",
              splash: "show",
              work_spinner: "block-soft-slide",
              mono: false,
            })}
            mono={false}
            onSubmit={() => true}
            onPermissionReply={() => {}}
            onFormReply={() => {}}
            onFormCancel={() => {}}
            onCycle={() => {}}
            onInterrupt={() => false}
            onEditorOpen={async () => undefined}
            onInputClear={() => {}}
            onExit={() => {}}
            onAgentSelect={() => {}}
            onModelSelect={() => {}}
            onVariantSelect={() => {}}
            onRows={() => {}}
            onLayout={() => {}}
            onStatus={() => {}}
            onMiniSettingChange={() => {}}
          />
        </Keymap.Provider>
      ),
      { width: 100, height: 8, kittyKeyboard: true },
    )
    const paste = async () => {
      app.mockInput.pressKey("v", { ctrl: true })
      await Bun.sleep(20)
      await app.renderOnce()
    }
    try {
      await app.renderOnce()
      // Initially off: Ctrl+V does not ask the service.
      await paste()
      expect(asked.count).toBe(0)

      // Off -> on via atomic rename: next paste asks the service.
      await replace(true)
      const onDeadline = Date.now() + 3_000
      while (asked.count === 0 && Date.now() < onDeadline) {
        await Bun.sleep(50)
        await paste()
      }
      expect(asked.count).toBe(1)
      expect(app.renderer.currentFocusedEditor?.plainText).toContain("from desk 1")

      // On -> off via atomic rename: next paste no longer asks the service.
      await replace(false)
      await Bun.sleep(150)
      const before = asked.count
      await paste()
      expect(asked.count).toBe(before)
    } finally {
      app.renderer.destroy()
      restore()
    }
  },
)
