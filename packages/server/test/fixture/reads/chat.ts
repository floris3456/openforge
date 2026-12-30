import fs from "node:fs/promises"
import path from "node:path"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { SessionID } from "@opencode/schema/session-id"
import { Effect } from "effect"
import { initRepo } from "../../../../core/test/fixture/git"
import { tmpdirScoped } from "../../../../core/test/fixture/tmpdir"
import type { Counter, Read } from "./counter"
import { startCpp } from "./cpp"
import { lengthen, type Size } from "./long-chat"
import { startService } from "./service"

/** What is counted, by name: from what starts a turn to its end. */
export const CASES = {
  alone: "a chat woken by board news long after his last message",
  returned: "his first message for long",
  rest: "his message to a chat at rest",
  tools: "a turn of four steps with tools",
  news: "a chat woken by board news",
  beside: "a turn that takes board news along",
  compacted: "the first turn after a compaction",
  started: "the first turn after the service started",
  others: "a turn of four steps after the turns of chats that are new",
} as const
export type Case = keyof typeof CASES

/** Counted once, as the first turns after the long history: later ones find near by what these looked for in all of it. */
export const ONCE: ReadonlyArray<Case> = ["alone", "returned"]

/**
 * A chat of `size` in a store and a project of its own, its service running. What memory leaves in a chat is all through
 * the history of one that is `remembering`; in another's a search for it finds nothing.
 */
export const longChat = Effect.fnUntraced(function* (size: Size, remembering: boolean) {
  const cpp = yield* startCpp
  const directory = (yield* tmpdirScoped("reads-project-")).path
  const file = path.join((yield* tmpdirScoped("reads-store-")).path, "store.db")
  cpp.state.offering = cpp.state.telling = remembering
  yield* Effect.promise(async () => {
    await initRepo(directory)
    await fs.writeFile(path.join(directory, "notes.txt"), "a note\n")
    // Its values are handed to CLIProxyPacer, which asks for that.
    await fs.writeFile(path.join(directory, ".env"), `VALUE=${"made up ".repeat(3).trim()}\n`)
  })
  const start = () => startService(directory, file, cpp.url)
  const running = yield* Effect.acquireRelease(
    Effect.promise(async () => ({ service: await start() })),
    (running) => Effect.promise(() => running.service.stop()),
  )

  return yield* Effect.promise(async () => {
    await running.service.ready()
    const made = async (title: string): Promise<string> =>
      (
        await running.service.send("POST", "/api/session", {
          title,
          location: { directory },
          model: { id: "chat", providerID: "cliproxypacer" },
        })
      ).data.id
    const chat = await made("Floors")
    const named = { session: PacerSessionID.make(SessionID.make(chat)), chat }
    cpp.state.named = named
    const turn = async (text: string, tools = 0, of = chat) => {
      cpp.state.tools = tools
      await running.service.send("POST", `/api/session/${of}/prompt`, {
        text,
      })
      await running.service.settled(of)
    }
    const compact = async () => {
      await running.service.send("POST", `/api/session/${chat}/compact`, {})
      await running.service.settled(chat)
    }
    const news = () => {
      const id = `n${cpp.state.asked.length}`
      cpp.state.news.push({
        id,
        kind: "done",
        task: "t1",
        summary: "The floors are done",
        text: "News\nThe floors are done",
      })
    }

    // What openforge writes for them is what the older history is made of.
    await turn("How are the floors?")
    if (remembering) {
      cpp.state.tool = "recall"
      await turn("What do you remember of them?", 1)
      cpp.state.tool = "read"
    }
    await turn("Look at the notes", 1)
    await compact()
    await turn("Go on")
    await running.service.stop()
    lengthen(file, chat, size)
    cpp.state.offering = true
    running.service = await start()
    await running.service.ready()

    const woken = async () => {
      const before = cpp.state.asked.length
      news()
      // News that comes as a run ends is kept for the chat's next step: it is named again until it wakes the chat.
      while (cpp.state.asked.length === before) {
        cpp.tell("news", { sessions: [named] })
        await Bun.sleep(100)
      }
      await running.service.settled(chat)
    }
    const run: Record<Case, () => Promise<void>> = {
      alone: woken,
      returned: () => turn("And now?"),
      rest: () => turn("Is it done?"),
      tools: () => turn("Look at all of it", 3),
      news: woken,
      // The service marks the chat a moment after the notice: a turn that came before it leaves the news to the next.
      beside: async () => {
        news()
        cpp.tell("quiet", { sessions: [named] })
        while (cpp.state.news.length > 0) await turn("What else?")
      },
      compacted: () => turn("Where were we?"),
      started: () => turn("Good morning"),
      others: () => turn("Look at all of it again", 3),
    }
    const before: Partial<Record<Case, () => Promise<void>>> = {
      alone: compact,
      compacted: compact,
      // What the service reads for itself as it starts is asked for before this ends, and is no turn's.
      started: async () => {
        await running.service.stop()
        running.service = await start()
        await running.service.ready()
      },
      // The store thread reads ahead for every chat what it learned from others, which ask differently while new.
      others: async () => {
        for (const title of ["Walls", "Doors", "Stairs"]) {
          const other = await made(title)
          for (const tools of [3, 0, 3]) await turn("Look at these", tools, other)
        }
      },
    }
    return {
      cpp,
      file,
      chat,
      /** What the statements of these cases read, one case after the other. */
      count: async (counter: Counter, names: ReadonlyArray<Case>) => {
        const counted = new Map<Case, ReadonlyArray<Read>>()
        for (const name of names) {
          await before[name]?.()
          counted.set(name, (await counter.during(run[name])).reads)
        }
        return counted
      },
    }
  })
})
export type LongChat = Effect.Success<ReturnType<typeof longChat>>
