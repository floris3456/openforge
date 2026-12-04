import { createEffect, createSignal, onCleanup } from "solid-js"
import type { MachineStatus } from "@opencode/client/promise"
import { useClient } from "../context/client"

// openforge: a chat in a folder on a machine (`devbox:/path`) shows the machine's state while its link is down, as
// "devbox: reconnecting since 01:12", until it is back.

/** A folder on a machine, `devbox:/root/x`. */
export const MACHINE_PATH = /^((?!local:)[a-z][a-z0-9-]{1,62}):(\/.*)$/

const POLL = 2_000

export function useMachineNotice(directory: () => string | undefined) {
  const client = useClient()
  const [notice, setNotice] = createSignal<string>()
  createEffect(() => {
    const machine = MACHINE_PATH.exec(directory() ?? "")?.[1]
    setNotice(undefined)
    if (!machine) return
    const state = { stopped: false, timer: undefined as ReturnType<typeof setTimeout> | undefined }
    const poll = () =>
      void client.api.experimental.machine
        .list()
        .then(
          (machines) => {
            const found = machines.find((item) => item.id === machine)
            setNotice(found ? describe(machine, found.status) : `${machine}: no such machine`)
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
  return notice
}

function describe(machine: string, status: MachineStatus) {
  if (status.type === "reconnecting") return `${machine}: reconnecting since ${clock(status.since)}`
  if (status.type === "incompatible") return `${machine}: refused`
  return undefined
}

const clock = (at: number) => {
  const time = new Date(at)
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
}
