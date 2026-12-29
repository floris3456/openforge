export * as Front from "./front"

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { Attention } from "@opencode/schema/attention"

// Where the person is, across the services this computer's players follow, so that a reply makes one sound whichever of
// them it comes from. Each service knows only its own clients. A player follows one service and passes its word on to
// the players of the others, through a folder they share; each of those tells it to its own service.

/** Where the person is, and when the client that says so was last used, by this computer's clock. */
export interface Word {
  readonly at: Attention.Front["at"]
  readonly time: number
  /** The kinds of notification the app makes a sound for; without it all. */
  readonly kinds?: ReadonlyArray<string>
}

/** The word a service or a relay says, `ago` ms old, and how it is said. */
export const wordOf = (said: Pick<Attention.Front, "ago" | "kinds"> & { readonly at?: Word["at"] }): Word | undefined =>
  said.at && { at: said.at, time: Date.now() - (said.ago ?? 0), ...(said.kinds && { kinds: said.kinds }) }
export const sayOf = (word: Word) => ({
  at: word.at,
  ago: Math.max(0, Date.now() - word.time),
  ...(word.kinds && { kinds: word.kinds }),
})

export interface Fronts {
  /** The word of the service this one follows; undefined when none of its clients has the person, or it is gone. */
  readonly heard: (word: Word | undefined) => void
  /** The latest word of the other services. */
  readonly others: () => Word | undefined
  readonly onChange: (listener: () => void) => () => void
}

/** How often a player says that its word still holds. */
export const BEAT_MS = 15_000
/** A word not said again for this long is of a player that ended without taking it back. */
export const GONE_MS = 45_000

/** A word others set, for the relay: its player says it on the relay's stdin. */
export function held(heard: Fronts["heard"]) {
  const listeners = new Set<() => void>()
  const state = { word: undefined as Word | undefined }
  return {
    heard,
    others: () => state.word,
    onChange(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    set(word: Word | undefined) {
      if (isDeepStrictEqual(word, state.word)) return
      state.word = word
      for (const listener of listeners) listener()
    },
  }
}

/**
 * The words in `folder`, one file per player, named by its route: a player that restarts leaves a stand-in on the same
 * route, whose word is the same service's.
 */
export function shared(
  folder: string,
  route: string,
  times: { readonly beatMs?: number; readonly goneMs?: number } = {},
) {
  const goneMs = times.goneMs ?? GONE_MS
  const name = `${route}.${process.pid}.json`
  const file = path.join(folder, name)
  const mine = { word: undefined as Word | undefined }
  mkdirSync(folder, { recursive: true })

  const write = () => {
    try {
      if (mine.word === undefined) return rmSync(file, { force: true })
      writeFileSync(`${file}.new`, JSON.stringify({ ...mine.word, said: Date.now() }))
      renameSync(`${file}.new`, file)
    } catch {}
  }
  const fronts = held((word) => {
    mine.word = word
    write()
  })
  const read = () => {
    const words = names(folder)
      .filter((other) => other.endsWith(".json") && !other.startsWith(`${route}.`))
      .flatMap((other) => {
        const found = parse(path.join(folder, other))
        if (found === undefined) return []
        if (Date.now() - found.said < goneMs) return [found.word]
        rmSync(path.join(folder, other), { force: true })
        return []
      })
    fronts.set(
      words.reduce<Word | undefined>((best, word) => (best && best.time >= word.time ? best : word), undefined),
    )
  }

  const watcher = watch(folder, (_event, changed) => {
    if (changed === null || !changed.startsWith(`${route}.`)) read()
  })
  watcher.on("error", () => {})
  const beat = setInterval(() => {
    if (mine.word !== undefined) write()
    read()
  }, times.beatMs ?? BEAT_MS)
  read()
  return {
    ...fronts,
    dispose() {
      clearInterval(beat)
      watcher.close()
      fronts.heard(undefined)
    },
  }
}

function names(folder: string) {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

function parse(file: string) {
  try {
    const found = JSON.parse(readFileSync(file, "utf8")) as {
      at?: unknown
      time?: unknown
      said?: unknown
      kinds?: unknown
    }
    if ((found.at !== "phone" && found.at !== "pc") || typeof found.time !== "number" || typeof found.said !== "number")
      return undefined
    const kinds = Array.isArray(found.kinds) && found.kinds.filter((kind) => typeof kind === "string")
    return { word: { at: found.at, time: found.time, ...(kinds && { kinds }) }, said: found.said } as const
  } catch {
    return undefined
  }
}
