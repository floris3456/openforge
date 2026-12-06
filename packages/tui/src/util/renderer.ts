import { RendererControlState, type CliRenderer } from "@opentui/core"

type TitleRenderer = Pick<CliRenderer, "isDestroyed" | "controlState" | "setTerminalTitle">

// OpenTUI rejects terminal control from suspend() until resume() completes, e.g. while $EDITOR runs.
export function setTerminalTitle(renderer: TitleRenderer, title: string) {
  if (renderer.isDestroyed || renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED) return
  renderer.setTerminalTitle(title.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " "))
}

export function destroyRenderer(renderer: TitleRenderer & Pick<CliRenderer, "destroy">) {
  if (renderer.isDestroyed) return
  setTerminalTitle(renderer, "")
  renderer.destroy()
}

type SuspendHooks = { readonly before: () => Promise<void>; readonly after: () => void }
const suspendHooks = new WeakMap<object, SuspendHooks>()

// openforge: what must happen around a suspend, such as giving Shift with the mouse back to the terminal before it.
export function onSuspend(renderer: object, hooks: SuspendHooks) {
  suspendHooks.set(renderer, hooks)
  return () => {
    if (suspendHooks.get(renderer) === hooks) suspendHooks.delete(renderer)
  }
}

export async function suspendRenderer(renderer: Pick<CliRenderer, "suspend">) {
  await suspendHooks.get(renderer)?.before()
  await renderer.suspend()
}

export async function resumeRenderer(renderer: Pick<CliRenderer, "resume">) {
  await renderer.resume()
  suspendHooks.get(renderer)?.after()
}
