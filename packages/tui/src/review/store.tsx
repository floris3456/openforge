import type { PacerActiveTasks, PacerReview, PacerReviewKnown, PacerReviewWaiting } from "@opencode/client"
import type { Clock, TimerHandle } from "@opentui/core"
import { createContext, createSignal, onCleanup, useContext, type ParentProps } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import type { Pacer } from "../context/pacer"
import { NamesContext } from "../names/context"
import { createNames } from "../names/store"
import { createHeld } from "./held"
import type { NamedTask } from "./names"
import { createOnward, newestRead } from "./onward"
import { waitingOf } from "./two"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`): the TUI's one store of the person's review on
// CLIProxyPacer. Which words of the chats are tasks, asked in batches of up to 200 words and kept (a task for the run,
// a word that is none a minute); what waits for the person by chat, the newest first, read when a chat shows, when asked
// again, and every 30 s while shown; a task's review, read ahead for the sidebar's lines so it opens at once; and the person's writes,
// sent one at a time in the order made. Nothing is read without `review` in CPP's features.

export type KnownTask = PacerReviewKnown["items"][number]

/** How long a word CPP said is no task stays so. */
export const UNKNOWN_MS = 60_000
/** How often what waits for the person is read again while a chat shows it. */
export const WAITING_MS = 30_000
/** Words asked at once: CPP's limit. */
export const BATCH = 200
/** Reviews read ahead per chat. */
export const AHEAD = 5
/** How long a review that couldn't be read ahead is left alone; opening it always reads it. */
export const AHEAD_AGAIN_MS = 10 * 60_000
/** After a step of a chat's tree ends, what waits is read again this much later, once for steps close together. */
export const AFTER_STEP_MS = 2_000

/** The time a review that waits is known by: its newest item's, though another in it may have waited longer. */
export const handedIn = (item: PacerReviewWaiting["items"][number]) => item.newest ?? item.since

export function createReview(input: { readonly pacer: Pacer; readonly clock: Clock }) {
  const client = useClient()
  const data = useData()
  const event = useEvent()
  const on = () => input.pacer.review()
  const references = () => on() && input.pacer.reviewLinks()
  /** By word: the task, or `null` for a word that is none, with when it was learnt. */
  const [known, setKnown] = createStore<Record<string, { task: KnownTask | null; at: number }>>({})
  /** By task: what a reference names, of any project he can see, or `null` for nothing. */
  const [named, setNamed] = createStore<Record<string, { task: NamedTask | null; at: number }>>({})
  const [waiting, setWaiting] = createStore<
    Record<string, { list: PacerReviewWaiting; asOf: number; failed: boolean }>
  >({})
  /** By chat: its active tasks and those of the chats under it, as last read. */
  const [tasks, setTasks] = createStore<Record<string, PacerActiveTasks["items"]>>({})
  /** The chats whose active tasks some screen shows. */
  const listed = new Map<string, number>()
  /** The chats whose list was never read, though it was asked for. */
  const [unread, setUnread] = createStore<Record<string, boolean>>({})
  const reads = new Map<string, Promise<PacerReview>>()
  /** When a review couldn't be read ahead, by the same key as {@link reads}. */
  const missed = new Map<string, number>()
  /** The words to ask, by chat: which are tasks, and what references name. */
  const asked = { known: new Map<string, Set<string>>(), refs: new Map<string, Set<string>>() }
  /** Words asked of CPP whose answer hasn't come: a draw meanwhile asks them again no more. */
  const inFlight = { known: new Set<string>(), refs: new Set<string>() }
  let flushing = false
  const watched = new Map<string, number>()
  const timers = new Map<string, TimerHandle>()
  let writes: Promise<unknown> = Promise.resolve()
  const [version, setVersion] = createSignal(0)

  const flush = () => {
    flushing = false
    const api = client.api.experimental.pacer.review
    send(
      "known",
      (chat, ids) => api.known({ sessionID: chat, ids }),
      (id, task, at) => setKnown(id, { task, at }),
    )
    send(
      "refs",
      (chat, ids) => api.refs({ sessionID: chat, ids }),
      (id, task, at) => setNamed(id, { task, at }),
    )
  }

  const send = <Task extends { readonly id: string }>(
    what: keyof typeof asked,
    read: (sessionID: string, ids: string[]) => Promise<{ readonly items: readonly Task[] }>,
    keep: (id: string, task: Task | null, at: number) => void,
  ) => {
    const batches = [...asked[what]]
    asked[what].clear()
    batches.forEach(([sessionID, words]) => {
      const list = [...words]
      for (let at = 0; at < list.length; at += BATCH) {
        const ids = list.slice(at, at + BATCH)
        ids.forEach((id) => inFlight[what].add(id))
        void read(sessionID, ids)
          .then(
            (answer) => {
              const now = input.clock.now()
              const found = new Map(answer.items.map((task) => [task.id, task]))
              ids.forEach((id) => keep(id, found.get(id) ?? null, now))
              setVersion((value) => value + 1)
            },
            () => undefined,
          )
          .finally(() => ids.forEach((id) => inFlight[what].delete(id)))
      }
    })
  }

  const ask = (what: keyof typeof asked, sessionID: string, word: string) => {
    const words = asked[what].get(sessionID) ?? new Set<string>()
    words.add(word)
    asked[what].set(sessionID, words)
    if (flushing) return
    flushing = true
    queueMicrotask(flush)
  }

  const readTasks = (sessionID: string) => {
    if (!on() || !listed.has(sessionID)) return
    client.api.experimental.pacer.tasks.active({ sessionID }).then(
      ({ items }) => setTasks(sessionID, reconcile(items)),
      () => undefined,
    )
  }

  const taking = new Map<string, ReturnType<typeof newestRead>>()
  /** Whether an answer came. */
  const readOwn = async (sessionID: string) => {
    if (!on()) return false
    readTasks(sessionID)
    const take = taking.get(sessionID) ?? newestRead()
    taking.set(sessionID, take)
    const came = await take(client.api.experimental.pacer.review.waiting({ sessionID }), ({ held: holds, ...read }) => {
      // CPP gives the one waiting longest first, as its other clients show them: here the newest stands on top.
      const list = { ...read, items: read.items.toReversed().toSorted((a, b) => handedIn(b) - handedIn(a)) }
      setWaiting(sessionID, reconcile({ list, asOf: input.clock.now(), failed: false }))
      setUnread(sessionID, false)
      waitingOf(list)
        .slice(0, AHEAD)
        .forEach((item) => readAhead(sessionID, item.task.id))
      return held.follow(holds)
    })
    if (!came && waiting[sessionID]) setWaiting(sessionID, "failed", true)
    if (!came && !waiting[sessionID]) setUnread(sessionID, true)
    return came
  }
  const onward = createOnward({
    api: () => client.api.experimental.pacer.review,
    own: (sessionID) => waiting[sessionID]?.list,
    readOwn,
  })
  const readWaiting = onward.refresh

  const readAhead = (sessionID: string, task: string) => {
    const key = `${sessionID}\n${task}`
    const at = missed.get(key)
    if (at !== undefined && input.clock.now() - at < AHEAD_AGAIN_MS) return
    read(sessionID, task).then(
      () => missed.delete(key),
      () => missed.set(key, input.clock.now()),
    )
  }

  /** A review's key among the reads: one read as it is held stands apart. */
  const keyOf = (sessionID: string, task: string, held = false) => `${sessionID}\n${task}${held ? "\nheld" : ""}`
  const read = (sessionID: string, task: string, fresh = false, held = false) => {
    const key = keyOf(sessionID, task, held)
    const was = reads.get(key)
    if (was && !fresh) return was
    const reading = client.api.experimental.pacer.review.get({
      sessionID,
      task,
      ...(held ? { held: "1" as const } : {}),
    })
    reads.set(key, reading)
    reading.catch(() => {
      if (reads.get(key) === reading) reads.delete(key)
    })
    return reading
  }

  const write = <T,>(send: () => Promise<T>): Promise<T> => {
    const next = writes.then(send, send)
    writes = next.catch(() => undefined)
    return next
  }
  const held = createHeld({
    api: () => client.api.experimental.pacer.review,
    write,
    refresh: () => Promise.all([...watched.keys()].map(readWaiting)),
  })

  // A step that ended in a watched chat's tree may have handed work in, or had it answered: read again soon.
  const after = new Map<string, TimerHandle>()
  onCleanup(
    event.on("session.step.ended", (ended) => {
      if (!on() || watched.size === 0) return
      const root = data.session.root(ended.data.sessionID)
      watched.forEach((_, sessionID) => {
        if (data.session.root(sessionID) !== root || after.has(sessionID)) return
        after.set(
          sessionID,
          input.clock.setTimeout(() => {
            after.delete(sessionID)
            if (watched.has(sessionID)) void readWaiting(sessionID)
          }, AFTER_STEP_MS),
        )
      })
    }),
  )

  onCleanup(event.on("pacer.reviews.updated", () => watched.forEach((_, sessionID) => void readWaiting(sessionID))))

  return {
    on,
    /** Whether references to reviews are links; task ids are while {@link on}. */
    references,
    /** Whether his note on a task itself can be sent: what he wrote on an item that left its review. */
    notesTasks: () => on() && input.pacer.taskNote(),
    /** Whether an item's earlier versions can be read. */
    earlier: () => on() && input.pacer.reviewEarlier(),
    /** The time on the TUI's clock. */
    now: () => input.clock.now(),
    /** The TUI's clock, for what waits on time. */
    clock: input.clock,
    /** Changes each time words become known: links drawn from {@link task} draw again. */
    version,
    /**
     * The task a word is, `null` when it is none, undefined while not known: then it is asked of CPP with the chat's
     * other new words, in one read.
     */
    task(sessionID: string, word: string): KnownTask | null | undefined {
      if (!on()) return null
      const held = known[word]
      if (held && (held.task !== null || input.clock.now() - held.at < UNKNOWN_MS)) return held.task
      if (inFlight.known.has(word)) return held?.task
      ask("known", sessionID, word)
      return undefined
    },
    /** The task a reference names, of any project he can see, as {@link task} gives a word's. */
    ref(sessionID: string, id: string): NamedTask | null | undefined {
      if (!references()) return null
      const held = named[id]
      if (held && (held.task !== null || input.clock.now() - held.at < UNKNOWN_MS)) return held.task
      if (inFlight.refs.has(id)) return held?.task
      ask("refs", sessionID, id)
      return undefined
    },
    /** What waits for the person in the chat's project, the newest first; read while some screen watches it ({@link watch}). */
    waiting(sessionID: string) {
      const read = on() ? waiting[sessionID] : undefined
      const list = read && onward.without(read.list)
      return read && list && list !== read.list ? { ...read, list } : read
    },
    /** Whether that couldn't be read yet: nothing is known of it then, not even that nothing waits. */
    unread: (sessionID: string) => on() && unread[sessionID] === true,
    /** Reads what waits for the chat now and every 30 s until the returned function stops it. */
    watch(sessionID: string) {
      watched.set(sessionID, (watched.get(sessionID) ?? 0) + 1)
      if (!timers.has(sessionID)) {
        const tick = () => {
          void readWaiting(sessionID)
          timers.set(sessionID, input.clock.setTimeout(tick, WAITING_MS))
        }
        tick()
      }
      return () => {
        const count = (watched.get(sessionID) ?? 1) - 1
        if (count > 0) return void watched.set(sessionID, count)
        watched.delete(sessionID)
        const timer = timers.get(sessionID)
        if (timer !== undefined) input.clock.clearTimeout(timer)
        timers.delete(sessionID)
      }
    },
    /** The active tasks of the chat and the chats under it, the last changed first ({@link list}). */
    tasks: (sessionID: string) => (on() ? tasks[sessionID] : undefined),
    /** Reads them now and whenever what waits for the chat is read, until the returned function stops it. */
    list(sessionID: string) {
      listed.set(sessionID, (listed.get(sessionID) ?? 0) + 1)
      readTasks(sessionID)
      return () => {
        const count = listed.get(sessionID)! - 1
        if (count > 0) return void listed.set(sessionID, count)
        listed.delete(sessionID)
      }
    },
    /** Reads what waits for the chat again now, as after a task call. */
    refresh: (sessionID: string) => readWaiting(sessionID),
    /** A task's review: the one read ahead when there is one, unless `fresh`; `held` as he left one that is held. */
    read,
    /** Tasks' reviews once every write made so far has its answer: read again when one was made meanwhile. */
    async reread(sessionID: string, tasks: readonly string[], held = false): Promise<readonly PacerReview[]> {
      while (true) {
        const made = writes
        await made
        const found = await Promise.all(tasks.map((task) => read(sessionID, task, true, held)))
        if (made === writes) return found
      }
    },
    /** The task's review as last read, if it was: shown while it is read again. */
    ahead: (sessionID: string, task: string, held = false) => reads.get(keyOf(sessionID, task, held)),
    /** A file's bytes: a picture's copy at most 2560 or 320 px long, or a text whole. */
    file: (sha256: string, copy?: "2560" | "320") => client.api.experimental.pacer.review.file({ sha256, copy }),
    /**
     * Sends one of the person's writes once every write before it has its answer, so CPP takes them in the order made
     * (the workspace's spec `docs/specs/task-review.md`, "The server keeps what was given, in the order given").
     */
    write,
    /** What he ended and hasn't sent while his reviews are held. */
    held,
    /** Where a review leads once he is done with it. */
    onward,
    api: () => client.api.experimental.pacer.review,
    dispose() {
      timers.forEach((timer) => input.clock.clearTimeout(timer))
      timers.clear()
      after.forEach((timer) => input.clock.clearTimeout(timer))
      after.clear()
    },
  }
}

export type Review = ReturnType<typeof createReview>

const ReviewContext = createContext<Review>()

export function ReviewProvider(props: ParentProps<{ pacer: Pacer; clock: Clock }>) {
  const review = createReview({ pacer: props.pacer, clock: props.clock })
  const names = createNames({ pacer: props.pacer, clock: props.clock })
  onCleanup(() => review.dispose())
  return (
    <ReviewContext.Provider value={review}>
      <NamesContext.Provider value={names}>{props.children}</NamesContext.Provider>
    </ReviewContext.Provider>
  )
}

/** The store, or undefined where none is mounted. */
export function useReview(): Review | undefined {
  return useContext(ReviewContext)
}
