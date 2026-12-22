import { createEffect, createSignal, on, onCleanup } from "solid-js"
import { isFileNotFoundError, isLocationNotFoundError, isLocationUnavailableError } from "@opencode/client"
import { useClient } from "../context/client"
import { parsePlacePath } from "./place"

// openforge: whether a folder on a machine can be opened now, for the notice over the prompt (component/reach-notice.tsx).
// The service is asked for the folder, which also starts the machine's link; while the answer is no it is asked again by
// itself, so a machine that comes back is gone on with. A machine that is only slow stays `connecting`, however long.

/** How long after a refusal the folder is asked for again. */
const AGAIN = 5_000

export type Reach =
  | { readonly type: "connecting"; readonly since: number }
  /** `title` says what can't be opened and why. */
  | { readonly type: "refused"; readonly title: string }
  | { readonly type: "ready" }

/**
 * `folder`: the folder as the person writes it, `devbox:/root/app`; undefined for none. `down`: why its machine's link is
 * down, when that is already known: it is then not called connecting meanwhile, and asked for again once it is back.
 */
export function useReach(folder: () => string | undefined, down: () => string | undefined = () => undefined) {
  const client = useClient()
  const [reach, setReach] = createSignal<Reach>()
  const [trying, setTrying] = createSignal(false)
  const waiting: { again?: () => void } = {}

  createEffect(
    on([folder, down], ([path, reason]) => {
      const place = path === undefined ? undefined : parsePlacePath(path)
      if (!path || !place) return setReach(undefined)
      const controller = new AbortController()
      onCleanup(() => {
        controller.abort()
        waiting.again?.()
        setTrying(false)
      })
      const ask = async () => {
        setReach(
          reason === undefined
            ? { type: "connecting", since: Date.now() }
            : refused(`${place.machine} can't be reached`, reason),
        )
        while (!controller.signal.aborted) {
          // Its files, not the folder's info: the service keeps an open folder's through the machine's absence.
          const answer = await client.api.file
            .list({ location: { directory: path } }, { signal: controller.signal })
            .then((): Reach => ({ type: "ready" }))
            .catch((error: unknown) => {
              if (isLocationUnavailableError(error))
                return refused(
                  error.machine ? `${error.machine} can't be reached` : `${path} can't be opened`,
                  error.reason,
                )
              if (isLocationNotFoundError(error) || isFileNotFoundError(error))
                return refused(`No such folder on ${place.machine}`, place.folder)
              // The service itself didn't answer, which says nothing of the machine: asked again.
              return undefined
            })
          if (controller.signal.aborted) return
          setTrying(false)
          if (answer) setReach(answer)
          if (answer?.type === "ready") return
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, AGAIN)
            waiting.again = () => {
              clearTimeout(timer)
              resolve()
            }
          })
        }
      }
      void ask()
    }),
  )

  return {
    reach,
    /** The person asked for another try, and it has not answered yet. */
    trying,
    /** Tries again now; false when there is nothing to try again. */
    retry() {
      if (reach()?.type !== "refused") return false
      setTrying(true)
      waiting.again?.()
      return true
    },
  }
}

const refused = (what: string, why: string): Reach => ({ type: "refused", title: `${what}: ${why}` })
