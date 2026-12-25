import { Option, Schema } from "effect"
import { createEffect, on, onCleanup, type Accessor } from "solid-js"
import type { TimelineFollow } from "@/session/timeline/follow"
import {
  RESTING,
  transitionPlace,
  type Place,
  type PlaceEffect,
  type PlaceEvent,
  type PlaceSample,
} from "./place-machine"

// openforge: inside the app a chat is shown again where it was left, not at its end: after a helper's chat, and after
// the app was started anew. A browser's tab goes to the end, as upstream has it.

const STORED = "openforge.app-shell.place"

/** How long a chat may take to load back to its place before it is shown where it is, or at its end. */
const LIMIT_MS = 5_000

/** After a scroll the place is written down this often, and once more when nothing moved in between. */
const SAVE_MS = 150

/** The blocks of text a place is told by: a row can be many screens high, and grow above the reader. */
const BLOCKS = "p, li, pre, tr, h1, h2, h3, h4, h5, h6"

const PENDING = '[data-component="markdown"]:not([data-markdown-ready])'

const Places = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({ key: Schema.String, block: Schema.optional(Schema.Int), offset: Schema.Finite }),
  ),
)

type Places = Record<string, Place>

function read(): Places {
  try {
    return { ...Option.getOrUndefined(Schema.decodeUnknownOption(Places)(localStorage.getItem(STORED))) }
  } catch {
    // Without storage a place lasts as long as the page.
    return {}
  }
}

function write(places: Places) {
  try {
    // The chats read last, so that the list never grows without end.
    localStorage.setItem(STORED, JSON.stringify(Object.fromEntries(Object.entries(places).slice(-50))))
  } catch {
    // As above.
  }
}

/** The first row in view and the first block of text in it. */
function placeOf(scroller: HTMLElement): Place | undefined {
  const top = scroller.getBoundingClientRect().top
  const inView = (one: HTMLElement) => one.getBoundingClientRect().bottom > top + 1
  const row = [...scroller.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(inView)

  if (!row) return
  const blocks = [...row.querySelectorAll<HTMLElement>(BLOCKS)]
  const block = blocks.findIndex(inView)
  const from = blocks[block] ?? row

  return {
    key: row.dataset.timelineKey!,
    block: block < 0 ? undefined : block,
    offset: Math.round(top - from.getBoundingClientRect().top),
  }
}

function sample(scroller: HTMLElement, place: Place): PlaceSample {
  const row = scroller.querySelector<HTMLElement>(`[data-timeline-key="${CSS.escape(place.key)}"]`)

  if (!row) return { type: "missing" }
  const block = place.block === undefined ? row : row.querySelectorAll<HTMLElement>(BLOCKS)[place.block]
  const off = Math.round((block ?? row).getBoundingClientRect().top - scroller.getBoundingClientRect().top)

  // Without its block the row's top is as near as it gets for now.
  if (!block) return { type: "pending", off }

  return { type: row.querySelector(PENDING) ? "pending" : "found", off: off + place.offset }
}

export function keepPlace(input: {
  readonly sessionID: Accessor<string | undefined>
  readonly scroller: Accessor<HTMLElement | undefined>
  readonly follow: TimelineFollow
  readonly toEnd: () => void
}) {
  const places = read()
  // After a switch the view of the chat before is still the one in hand for a moment.
  const owners = new WeakMap<HTMLElement, string>()

  createEffect(
    on([input.sessionID, input.scroller], ([id, scroller]) => {
      if (!id || !scroller) return

      if (!owners.has(scroller)) owners.set(scroller, id)

      if (owners.get(scroller) !== id) return
      onCleanup(watch(id, scroller))
    }),
  )

  function watch(id: string, scroller: HTMLElement) {
    let state = RESTING
    let saving: ReturnType<typeof setTimeout> | undefined
    let frame = 0
    let limit: ReturnType<typeof setTimeout> | undefined

    const dispatch = (event: PlaceEvent) => {
      const next = transitionPlace(state, event)
      state = next.state

      if (state.type === "resting") {
        cancelAnimationFrame(frame)
        clearTimeout(limit)
      }

      next.effects.forEach(run)
    }

    const run = (effect: PlaceEffect) => {
      if (effect.type === "hide") scroller.style.opacity = "0"

      if (effect.type === "show") scroller.style.opacity = ""

      if (effect.type === "detach") input.follow.dispatch({ type: "detach" })

      if (effect.type === "scroll") scroller.scrollTop += effect.by

      if (effect.type === "page.up") scroller.scrollTop -= scroller.clientHeight

      if (effect.type === "to.end") input.toEnd()

      if (effect.type === "sample")
        frame = requestAnimationFrame(() => {
          if (state.type === "returning") dispatch({ type: "sampled", sample: sample(scroller, state.place) })
        })
    }

    const save = () => {
      saving = undefined

      if (state.type !== "resting" || !scroller.isConnected) return
      const place = input.follow.following() ? undefined : placeOf(scroller)
      const before = places[id]

      if (place?.key === before?.key && place?.block === before?.block && place?.offset === before?.offset) return
      delete places[id]

      if (place) places[id] = place
      write(places)
      // Rows that were held still under a finger settle without a scroll of their own.
      scrolled()
    }

    const scrolled = () => {
      saving ??= setTimeout(save, SAVE_MS)
    }

    const touched = () => dispatch({ type: "touched" })

    scroller.addEventListener("scroll", scrolled, { passive: true })
    scroller.addEventListener("touchstart", touched, { passive: true })
    limit = setTimeout(() => dispatch({ type: "timeout" }), LIMIT_MS)
    dispatch({ type: "opened", place: places[id] })
    createEffect(() => {
      if (input.follow.state().type === "returning") touched()
    })

    return () => {
      dispatch({ type: "left" })
      clearTimeout(saving)
      scroller.removeEventListener("scroll", scrolled)
      scroller.removeEventListener("touchstart", touched)
    }
  }
}
