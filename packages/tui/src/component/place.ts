import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 8): where a chat is, for the prompt bar and the
// sidebar. A chat is home unless it entered a folder on a machine (its `inside`); while it is inside, the machine list is
// polled for the machine's link, so a machine that is down shows since when.

const POLL = 2_000

export interface Place {
  readonly machine: string
  readonly folder: string
  /** The folder's project, when it is one. */
  readonly project?: { readonly id: string; readonly name: string }
  /** When the machine's link went down, while it is down. */
  readonly down?: number
}

export function usePlace(sessionID: () => string | undefined) {
  const client = useClient()
  const data = useData()
  const inside = createMemo(() => {
    const id = sessionID()
    return id ? data.session.get(id)?.inside : undefined
  })
  const machine = createMemo(() => inside()?.machine)
  const [down, setDown] = createSignal<number>()
  createEffect(() => {
    const name = machine()
    setDown(undefined)
    if (!name) return
    const state = { stopped: false, timer: undefined as ReturnType<typeof setTimeout> | undefined }
    const poll = () =>
      void client.api.experimental.machine
        .list()
        .then(
          (machines) => {
            const status = machines.find((item) => item.id === name)?.status
            setDown(status?.type === "reconnecting" ? status.since : undefined)
          },
          () => undefined,
        )
        .finally(() => {
          if (!state.stopped) state.timer = setTimeout(poll, POLL)
        })
    poll()
    onCleanup(() => {
      state.stopped = true
      clearTimeout(state.timer)
    })
  })
  return createMemo((): Place | undefined => {
    const value = inside()
    if (!value) return undefined
    const since = down()
    return { ...value, ...(since === undefined ? {} : { down: since }) }
  })
}

/** A place as the person writes it: `devbox:/root/app`. */
export const placePath = (place: Pick<Place, "machine" | "folder">) => `${place.machine}:${place.folder}`

/** A time of day on this computer's clock: `17:40`. */
export const clock = (at: number) => {
  const time = new Date(at)
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
}
