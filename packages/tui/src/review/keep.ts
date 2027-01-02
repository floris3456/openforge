import { isInvalidRequestError } from "@opencode/client"
import { useStorage } from "../context/storage"
import { keptID, onOf, type Kept, type On, type Why, type Word } from "./kept"

// openforge (workspace task y7spq6trwn4h): what he wrote that isn't safe on the server, of whichever review, in the TUI's
// own storage, which every window of this machine shares: a closed screen, a closed openforge or a review that is over
// loses none of it. It goes once it is saved, sent, or thrown away by him.

/** Whose words: the review on show (`entry` of the list, `task` whose round it is), and the item, none for the whole of it. */
export type Whose = {
  readonly entry: string
  readonly task: string
  readonly title: string
  readonly on?: On
}

/** Why the server didn't take a write: the version he saw no longer stands, else its reason, or none when no answer came. */
export function refusalOf(error: unknown): { readonly why: Why; readonly said?: string } {
  if (!isInvalidRequestError(error)) return { why: "refused" }
  if (error.kind === "review.newer") return { why: "newer" }
  if (error.kind === "review.left") return { why: "left" }
  return { why: "refused", said: error.message }
}

export function useKept() {
  const [store, update] = useStorage().store<{ list: Kept[] }>("review-kept", {
    initial: { list: [] },
    perServer: true,
    immediate: true,
  })
  const put = (id: string, to: (was: Kept | undefined) => Kept | undefined) =>
    void update((draft) => {
      const at = draft.list.findIndex((one) => one.id === id)
      const next = to(draft.list[at])
      if (at === -1) {
        if (next) draft.list.push(next)
        return
      }
      draft.list.splice(at, 1, ...(next ? [next] : []))
    })
  const place = ({ entry, task, title, on }: Whose) => ({
    id: keptID(task, on),
    entry,
    task,
    title,
    ...(on ? { on: onOf(on) } : {}),
  })
  const idOf = (whose: Whose) => keptID(whose.task, whose.on)
  const without = (kept: Kept | undefined, note: string) => (kept?.words ?? []).filter((word) => word.note.id !== note)
  return {
    list: (): readonly Kept[] => store.list,
    /** What is kept of that item's version. */
    of: (whose: Whose) => store.list.find((one) => one.id === idOf(whose)),
    /** All he wrote on an item that left or has a new version, as it is now; without words nothing is kept of it. */
    hold: (whose: Whose, why: "left" | "newer", words: readonly Word[]) =>
      put(idOf(whose), () => (words.length > 0 ? { ...place(whose), why, words } : undefined)),
    /** The server didn't take `word`. */
    refused: (whose: Whose, word: Word, refusal: ReturnType<typeof refusalOf>) =>
      put(idOf(whose), (was) => ({
        ...place(whose),
        ...refusal,
        words: [...without(was, word.note.id), word],
        ...(was?.end ? { end: was.end } : {}),
      })),
    /** The server didn't take his end of the review, with his comment on the whole of it; `said` its reason. */
    notEnded: (whose: Whose, end: NonNullable<Kept["end"]>, words: readonly Word[], said?: string) =>
      put(idOf(whose), () => ({
        ...place(whose),
        why: "refused" as const,
        ...(said === undefined ? {} : { said }),
        words,
        end,
      })),
    /** The review is ended: nothing is kept of the whole of it. */
    ended(whose: Whose) {
      if (store.list.some((one) => one.id === idOf(whose))) put(idOf(whose), () => undefined)
    },
    /** The word with this note's id is on the server now, or he took it back. */
    saved(whose: Whose, note: string) {
      if (!store.list.some((one) => one.id === idOf(whose))) return
      put(idOf(whose), (was) => {
        const words = without(was, note)
        return was && (words.length > 0 || was.end) ? { ...was, words } : undefined
      })
    },
    drop: (kept: Kept) => put(kept.id, () => undefined),
    /** What he threw away, back again beside what was kept there since. */
    back: (kept: Kept) =>
      put(kept.id, (was) => ({
        ...kept,
        words: [
          ...kept.words.filter((word) => !was?.words.some((one) => one.note.id === word.note.id)),
          ...(was?.words ?? []),
        ],
      })),
  }
}
