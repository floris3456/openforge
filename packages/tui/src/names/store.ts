import type { ExperimentalPacerNamesOutput } from "@opencode/client"
import type { Clock } from "@opentui/core"
import { createEffect, createSignal, on, onCleanup } from "solid-js"
import { useClient } from "../context/client"
import type { Pacer } from "../context/pacer"

// openforge: what the chats' texts name on CLIProxyPacer (its CLIENT-GUIDE 4.14a), which reads them itself: a text as
// written, a reply's block or a message of the person's, answers with the places in it that stand for something, each
// with its kind and name. Texts drawn together are asked in one read and kept. Nothing is read without `names` in CPP's
// features.

export type Place = ExperimentalPacerNamesOutput["texts"][number][number]

/** Texts kept; past it the oldest goes. */
const KEPT = 5_000
/** How long a text that named nothing isn't asked again when it draws: what it names may be made after it. */
export const NOTHING_MS = 60_000

export function createNames(input: { readonly pacer: Pacer; readonly clock: Clock }) {
  const client = useClient()
  const offered = () => input.pacer.names()
  /** By chat and text, as another chat's own project is another. */
  const known = new Map<string, { readonly places: readonly Place[]; readonly at: number }>()
  const asked = new Map<string, Set<string>>()
  const inFlight = new Set<string>()
  const [version, setVersion] = createSignal(0)
  let flushing = false
  const key = (sessionID: string, text: string) => `${sessionID}\n${text}`

  const flush = () => {
    flushing = false
    if (!offered()) return
    const batches = [...asked]
    asked.clear()
    batches.forEach(([sessionID, words]) => {
      const texts = [...words]
      texts.forEach((text) => inFlight.add(key(sessionID, text)))
      void client.api.experimental.pacer
        .names({ sessionID, texts })
        .then(
          (answer) => {
            texts.forEach((text, index) => {
              known.delete(key(sessionID, text))
              known.set(key(sessionID, text), { places: answer.texts[index] ?? [], at: input.clock.now() })
              if (known.size > KEPT) known.delete(known.keys().next().value!)
            })
            setVersion((value) => value + 1)
          },
          // Asked again with the next text, or once CPP is back.
          () => texts.forEach((text) => wait(sessionID, text)),
        )
        .finally(() => texts.forEach((text) => inFlight.delete(key(sessionID, text))))
    })
  }
  const wait = (sessionID: string, text: string) => {
    const texts = asked.get(sessionID) ?? new Set<string>()
    texts.add(text)
    asked.set(sessionID, texts)
  }
  const soon = () => {
    if (flushing) return
    flushing = true
    queueMicrotask(flush)
  }
  createEffect(on([offered, () => input.pacer.epoch()], () => asked.size > 0 && soon(), { defer: true }))
  onCleanup(() => asked.clear())

  return {
    on: offered,
    /** Changes each time texts are answered: what is drawn from {@link places} draws again. */
    version,
    /** What `text` names, undefined while CPP hasn't said: then it is asked, with the chat's other new texts. */
    places(sessionID: string, text: string): readonly Place[] | undefined {
      if (!offered() || !text.trim()) return []
      const held = known.get(key(sessionID, text))
      if (held && (held.places.length > 0 || input.clock.now() - held.at < NOTHING_MS)) return held.places
      if (!inFlight.has(key(sessionID, text))) {
        wait(sessionID, text)
        soon()
      }
      return held?.places
    },
    /** What `text` names now, undefined when CPP doesn't say. */
    read: (sessionID: string, text: string): Promise<readonly Place[] | undefined> =>
      client.api.experimental.pacer.names({ sessionID, texts: [text] }).then(
        (answer) => answer.texts[0],
        () => undefined,
      ),
    /** What is known of `text` now, without asking. */
    held: (sessionID: string, text: string) => known.get(key(sessionID, text))?.places,
  }
}

export type Names = ReturnType<typeof createNames>
