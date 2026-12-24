import type { ClipboardSelection } from "@opentui/core"
import { createContext, type JSX, useContext } from "solid-js"

export type ClipboardContent = Readonly<{ data: string; mime: string }>
// The first selection decides whether a write succeeds; later selections are best effort.
export type ClipboardSelections = readonly [ClipboardSelection, ...ClipboardSelection[]]
export type ClipboardService = Readonly<{
  read(): Promise<ClipboardContent | undefined>
  write(text: string, selections?: ClipboardSelections): Promise<void>
  /** Empties the clipboard on every route it was written to. */
  clear?(): Promise<void>
  /**
   * The clipboard's text as far as openforge can know it: the local desktop's, else the text openforge last wrote;
   * `""` when it holds no text, `undefined` when unknown.
   */
  text?(signal: AbortSignal): Promise<string | undefined>
}>

const ClipboardContext = createContext<ClipboardService>()

export function ClipboardProvider(props: { value: ClipboardService; children: JSX.Element }) {
  return <ClipboardContext.Provider value={props.value}>{props.children}</ClipboardContext.Provider>
}

export function useClipboard() {
  const value = useContext(ClipboardContext)
  if (!value) throw new Error("useClipboard must be used within a ClipboardProvider")
  return value
}
