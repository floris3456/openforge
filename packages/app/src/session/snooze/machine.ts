import { SessionSnooze } from "@opencode/schema/session-snooze"

// The snooze control of an end-of-turn check (workspace spec `docs/specs/check-snooze.md`): the menu's choices save
// at once; Custom opens a field whose text must be a time SessionSnooze.parse takes, else it stays open, says so and
// saves nothing.

export type State =
  | { readonly type: "idle"; readonly attempt: number }
  | { readonly type: "custom"; readonly attempt: number; readonly text: string; readonly wrong: boolean }
  | { readonly type: "saving"; readonly attempt: number }

export type Event =
  | { readonly type: "chosen"; readonly until: number | null }
  | { readonly type: "custom.opened" }
  | { readonly type: "typed"; readonly text: string }
  | { readonly type: "submitted"; readonly now: number }
  | { readonly type: "cancelled" }
  | { readonly type: "saved"; readonly attempt: number }
  | { readonly type: "failed"; readonly attempt: number; readonly message: string }

export type Effect =
  | { readonly type: "save"; readonly attempt: number; readonly until: number | null }
  | { readonly type: "toast"; readonly message: string }

export const initial: State = { type: "idle", attempt: 0 }

export function transition(state: State, event: Event): { state: State; effects: readonly Effect[] } {
  if (event.type === "chosen" && state.type !== "saving") return save(state, event.until)
  if (event.type === "custom.opened" && state.type === "idle")
    return { state: { type: "custom", attempt: state.attempt, text: "", wrong: false }, effects: [] }
  if (event.type === "typed" && state.type === "custom")
    return { state: { ...state, text: event.text, wrong: false }, effects: [] }
  if (event.type === "submitted" && state.type === "custom") {
    const duration = SessionSnooze.parse(state.text)
    if (duration === undefined) return { state: { ...state, wrong: true }, effects: [] }
    return save(state, event.now + duration)
  }
  if (event.type === "cancelled" && state.type === "custom")
    return { state: { type: "idle", attempt: state.attempt }, effects: [] }
  if (event.type === "saved" && state.type === "saving" && event.attempt === state.attempt)
    return { state: { type: "idle", attempt: state.attempt }, effects: [] }
  if (event.type === "failed" && state.type === "saving" && event.attempt === state.attempt)
    return { state: { type: "idle", attempt: state.attempt }, effects: [{ type: "toast", message: event.message }] }
  return { state, effects: [] }
}

function save(state: State, until: number | null) {
  const attempt = state.attempt + 1
  return { state: { type: "saving", attempt } as const, effects: [{ type: "save", attempt, until } as const] }
}
