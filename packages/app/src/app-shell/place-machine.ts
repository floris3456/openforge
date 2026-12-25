// How a chat gets back to the place it was left at. Its rows are drawn and measured as they come into view, so the way
// there takes several frames; the reader sees none of them.

/** Where a reader is: a row, the block of text in it by number, and how far the view is scrolled past its top. */
export type Place = { readonly key: string; readonly block?: number | undefined; readonly offset: number }

/** Frames the place has to hold before the view is shown, and before it is left alone. */
const SHOWN_AFTER = 2

const DONE_AFTER = 8

export type PlaceState =
  | { readonly type: "resting" }
  | {
      readonly type: "returning"
      readonly place: Place
      /** Frames in a row in which nothing had to be moved. */
      readonly still: number
      /** The row was there in the last frame. */
      readonly seen: boolean
    }

/**
 * What a frame found. `missing`: the row isn't there yet, which means that it lies above. `pending`: the row is there,
 * but not all of its text, so where it is now can still change.
 */
export type PlaceSample =
  | { readonly type: "missing" }
  | { readonly type: "pending"; readonly off: number }
  | { readonly type: "found"; readonly off: number }

export type PlaceEvent =
  | { readonly type: "opened"; readonly place: Place | undefined }
  | { readonly type: "sampled"; readonly sample: PlaceSample }
  /** The person's finger on the chat, or their way to its end, as after sending: from here on it is theirs. */
  | { readonly type: "touched" }
  | { readonly type: "timeout" }
  | { readonly type: "left" }

export type PlaceEffect =
  | { readonly type: "hide" }
  | { readonly type: "show" }
  /** Stop following the end: a view that opens at its end takes that up again by itself. */
  | { readonly type: "detach" }
  | { readonly type: "scroll"; readonly by: number }
  | { readonly type: "page.up" }
  | { readonly type: "sample" }
  | { readonly type: "to.end" }

export type PlaceTransition = { readonly state: PlaceState; readonly effects: readonly PlaceEffect[] }

export const RESTING: PlaceState = { type: "resting" }

const none: readonly PlaceEffect[] = []

export function transitionPlace(state: PlaceState, event: PlaceEvent): PlaceTransition {
  if (event.type === "opened") {
    if (!event.place) return { state: RESTING, effects: none }

    return {
      state: { type: "returning", place: event.place, still: 0, seen: false },
      effects: [{ type: "hide" }, { type: "detach" }, { type: "sample" }],
    }
  }

  if (state.type === "resting") return { state, effects: none }

  if (event.type === "touched" || event.type === "left") return { state: RESTING, effects: [{ type: "show" }] }

  if (event.type === "timeout")
    return {
      state: RESTING,
      // The row is gone, or too far back to load in time.
      effects: state.seen ? [{ type: "show" }] : [{ type: "show" }, { type: "to.end" }],
    }

  if (event.sample.type === "missing")
    return {
      state: { ...state, still: 0, seen: false },
      effects: [{ type: "detach" }, { type: "page.up" }, { type: "sample" }],
    }

  if (Math.abs(event.sample.off) > 1)
    return {
      state: { ...state, still: 0, seen: true },
      effects: [{ type: "detach" }, { type: "scroll", by: event.sample.off }, { type: "sample" }],
    }

  const still = state.still + 1

  // Text that is still to come, as in a reply that is being written, is held in place but hides nothing.
  if (still >= DONE_AFTER && event.sample.type === "found") return { state: RESTING, effects: none }

  return {
    state: { ...state, still, seen: true },
    effects: [{ type: "detach" }, ...(still === SHOWN_AFTER ? [{ type: "show" } as const] : []), { type: "sample" }],
  }
}
