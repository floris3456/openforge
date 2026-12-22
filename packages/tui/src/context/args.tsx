import { createSignal, mergeProps } from "solid-js"
import { createSimpleContext } from "./helper"

export interface Args {
  model?: string
  agent?: string
  prompt?: string
  continue?: boolean
  sessionID?: string
  newSessionID?: string
  fork?: boolean
  auto?: boolean
  /**
   * openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 10): a folder on a machine
   * (`devbox:/path`) the first new chat enters as it starts, at its home: `openforge devbox:/path`.
   */
  enter?: string
}

export const { use: useArgs, provider: ArgsProvider } = createSimpleContext({
  name: "Args",
  init: (props: Args) => {
    // The first new session created from home takes this ID; later ones mint their own.
    let pending = props.newSessionID
    // The startup prompt fills one composer: the session that --session or --continue opens, or else the first home view.
    let prompt = props.prompt
    // The folder the next new chat enters: the command line's, or one the person names with /enter before the chat starts.
    const [entering, setEntering] = createSignal(props.enter)
    // The chat that is entering its folder with its first message, until it has or couldn't.
    const [joining, setJoining] = createSignal<{ readonly sessionID: string; readonly folder: string }>()
    return mergeProps(props, {
      entering,
      setEntering,
      joining,
      setJoining,
      takeEnter() {
        const folder = entering()
        setEntering(undefined)
        return folder
      },
      restoreEnter(folder: string) {
        if (entering() === undefined) setEntering(folder)
      },
      takePrompt() {
        const text = prompt
        prompt = undefined
        return text
      },
      takeNewSessionID() {
        const id = pending
        pending = undefined
        return id
      },
      restoreNewSessionID(id: string) {
        pending ??= id
      },
    })
  },
})
