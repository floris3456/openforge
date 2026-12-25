import { createSignal, onCleanup, untrack } from "solid-js"
import type { PlaceLinks } from "@opencode/session-ui/markdown-place-links"
import { useServer } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { mentions, type Mention } from "../../../tui/src/review/ids"
import { tellShell } from "./bridge"
import { askTasks, placeName, type NamedTask, writtenTask } from "./place-names"

// openforge: tasks and reviews named in a reply, as links in the app. Which words name one is the terminal's own finder;
// whether there is such a task, and what it is called, CLIProxyPacer says through the chat's server. A tap goes over the
// bridge to the app's pages.

/** Words asked together, so that a reply that names many asks once. */
const GATHER_MS = 40

/** An unknown word may be a task soon, as one an agent just made: it is asked again after this. */
const UNKNOWN_MS = 60_000

/** The most words one request takes. */
const MOST = 200

export function createReviewLinks(sessionID: () => string | undefined): PlaceLinks<Mention> {
  const sdk = useServerSDK()
  const server = useServer()
  const [version, setVersion] = createSignal(0)
  // By how the word is asked and the word: a reference reaches every project, a plain id the chat's own.
  const known = new Map<string, { readonly task?: NamedTask; readonly unsure?: true; readonly at: number }>()
  const wanted = new Map<string, Mention>()
  const writtenProject = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const keyOf = (mention: Mention) => `${mention.named ? "ref" : "word"} ${mention.id}`

  const ask = async (chat: string, asked: readonly Mention[]) => {
    const answers = await askTasks(sdk.api.experimental.pacer.review, chat, asked)
    const at = Date.now()

    asked.forEach((one, index) => known.set(keyOf(one), { ...answers[index], at }))

    if (answers.some((one) => one.task || one.unsure)) setVersion((value) => value + 1)
  }

  const flush = () => {
    timer = undefined
    const chat = untrack(sessionID)
    const asked = [...wanted.values()].slice(0, MOST)
    asked.forEach((one) => wanted.delete(keyOf(one)))

    if (wanted.size > 0) timer = setTimeout(flush, GATHER_MS)

    if (chat && asked.length > 0) void ask(chat, asked)
  }

  onCleanup(() => clearTimeout(timer))

  return {
    find: (text) => mentions(text),
    name(mention, source) {
      version()
      const held = known.get(keyOf(mention))

      if (held?.task) return placeName(held.task, mention)

      if (!held || Date.now() - held.at > UNKNOWN_MS) {
        wanted.set(keyOf(mention), mention)
        timer ??= setTimeout(flush, GATHER_MS)
      }

      const written = held?.unsure && writtenTask(source)

      if (!written) return
      writtenProject.set(mention.id, written.project.name)

      return placeName(written, mention)
    },
    open(mention) {
      const task = known.get(keyOf(mention))?.task
      const chat = untrack(sessionID)
      const session = chat ? server.ctx.data.session.get(chat) : undefined
      const own = session && server.ctx.projects.forSession(session)?.name
      // The id decides; the name is there for a reader.
      const project = (task?.project?.name ?? (task ? undefined : writtenProject.get(mention.id)) ?? own ?? "project")
        .trim()
        .replace(/[\s/]+/g, "-")

      const place = [
        ...(mention.round === undefined ? [] : [`/round-${mention.round}`]),
        ...(mention.item === undefined ? [] : [`/item-${mention.item}`]),
      ].join("")

      const review = mention.named || place !== ""

      tellShell({
        type: "open",
        what: review ? "review" : "task",
        ref: `${review ? "review" : "task"}:${project}/${mention.id}${place}`,
      })
    },
  }
}
