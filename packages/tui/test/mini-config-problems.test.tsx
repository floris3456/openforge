/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { resolve, type Config } from "../src/config"
import { Keymap } from "../src/context/keymap"
import { RunFooterView } from "../src/mini/footer.view"
import { RUN_THEME_FALLBACK } from "../src/mini/theme"
import type { FooterState, FooterSubagentState, FooterView } from "../src/mini/types"

test("mini RunFooterView forwards config problems to its notice channel instead of stderr", async () => {
  const config = resolve({}, { terminalSuspend: true })
  let listener: ((problems: readonly any[]) => void) | undefined
  let unsubscribed = false
  const [state, setState] = createSignal<FooterState>({
    phase: "idle",
    status: "",
    notice: "",
    model: "",
    interrupt: 0,
    exit: 0,
    usage: undefined,
    first: false,
  })
  const [view] = createSignal<FooterView>({ type: "prompt" })
  const [subagents] = createSignal<FooterSubagentState>({ tabs: [], details: {}, permissions: [], forms: [] })
  const statuses: string[] = []
  const configService: Partial<Pick<Config.Interface, "path" | "get" | "onProblem">> = {
    onProblem: (cb) => {
      listener = cb
      return () => {
        unsubscribed = true
        if (listener === cb) listener = undefined
      }
    },
  }

  const app = await testRender(
    () => (
      <Keymap.Provider config={config}>
        <RunFooterView
          directory={() => "/tmp"}
          findFiles={async () => []}
          config={configService}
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
          onStatus={(text) => {
            statuses.push(text)
            setState((prev) => ({ ...prev, notice: text }))
          }}
          onMiniSettingChange={() => {}}
        />
      </Keymap.Provider>
    ),
    { width: 100, height: 8, kittyKeyboard: true },
  )

  try {
    await app.renderOnce()
    expect(listener).toBeDefined()
    listener!([
      {
        kind: "value",
        file: "/tmp/cli.json",
        setting: "leader.timeout",
        actual: '"soon"',
        expected: "a whole number greater than 0",
        key: "v1",
      },
    ])
    await app.renderOnce()
    expect(statuses).toHaveLength(1)
    expect(statuses[0]).toContain("leader.timeout")
    expect(statuses[0]).toContain('"soon"')
    expect(app.captureCharFrame()).toContain("leader.timeout")

    listener!([
      {
        kind: "parse",
        file: "/tmp/cli.json",
        line: 3,
        column: 1,
        reason: "missing closing brace '}'",
        keptPrevious: true,
        key: "p1",
      },
    ])
    await app.renderOnce()
    expect(statuses).toHaveLength(2)
    expect(statuses[1]).toContain("line 3")
    expect(statuses[1]).toContain("Previous settings kept.")
    expect(app.captureCharFrame()).toContain("line 3")
  } finally {
    app.renderer.destroy()
  }
  expect(unsubscribed).toBe(true)
})
