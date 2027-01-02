import type { OpenCodeClient, PacerReviewAnswer, PacerReviewItem, PacerReviewWaiting } from "@opencode/client"
import { createSignal, untrack } from "solid-js"
import type { Part } from "./needs"

// openforge (workspace task k3az8f5vxj6k; the owner, 2 Jan 2027: "when I review something, it sometimes hangs again after
// having reviewed it rather than sending you somewhere else useful"): where a review leads once he is done with it, the
// one way on for every end, and what an end that is saved behind him needs. The rules are the website's (CLIProxyPacer's
// `onward.ts`, its `docs/pacer/UI.md`, "A review always leads on"). CLIProxyPacer's lists name what waits for him alone,
// never a worker's round for its lead.

/** An entry of his lists, as far as the way on needs it; without a project it is of the same one. */
export type Row = {
  readonly task: { readonly id: string; readonly parent?: { readonly id: string } }
  readonly project?: { readonly id: string }
  readonly goal?: { readonly id: string }
  readonly since: number
  readonly newest?: number
  readonly part?: "waiting" | "passed"
}

/** The review he is done with: its task, its task's top-level one, its goal and project, and its entry as he opened it. */
export type From = {
  readonly task: string
  readonly top: string
  readonly goal?: string
  readonly project?: string
  readonly row?: Row
}

const timeOf = (row: Row) => row.newest ?? row.since

/**
 * The next of `rows` after `from`: what is left of its own task, else its goal's newest, else its project's next by its
 * place in the list (the one before it at the end), else the newest of his other projects; none when nothing waits. With
 * the list in `two` parts one that waits for his answer, or, from one its reviewer passed, those first.
 */
export function nextFor<T extends Row>(rows: readonly T[], from: From, two: boolean): T | undefined {
  const his = rows.filter((row) => row.task.id !== from.task).toSorted((a, b) => timeOf(b) - timeOf(a))
  const among = (rows: readonly T[]) => {
    const own = rows.filter((row) => (row.project?.id ?? from.project) === from.project)
    const place = from.row ? own.filter((row) => timeOf(row) > timeOf(from.row!)).length : 0
    return (
      own.find((row) => (row.task.parent?.id ?? row.task.id) === from.top) ??
      (from.goal === undefined ? undefined : rows.find((row) => row.goal?.id === from.goal)) ??
      own[Math.min(place, own.length - 1)] ??
      rows[0]
    )
  }
  if (!two) return among(his)
  const passed = from.row?.part === "passed" ? among(his.filter((row) => row.part === "passed")) : undefined
  return passed ?? among(his.filter((row) => row.part !== "passed"))
}

/** A part as the answers given in it are kept by. */
export const partKey = (part: { readonly task: string; readonly round?: number }) => `${part.task} ${part.round}`

/**
 * The task's own that wait after the part `at` is ended: those with what needs him, and those where he answered one of
 * the others (`answered`, by {@link partKey}), which his end has to send too. One whose end is held waits no more.
 */
export const partsAfter = (
  parts: readonly Part[] | undefined,
  at: number,
  answered: ReadonlyMap<string, ReadonlySet<number>>,
): readonly Part[] =>
  (parts ?? []).flatMap((part, place) => {
    if (place === at || part.held) return []
    const more = answered.get(partKey(part))
    const his = part.his && more ? part.items.filter((n) => part.his!.includes(n) || more.has(n)) : part.his
    return his?.length === 0 ? [] : [{ ...part, ...(his ? { his } : {}) }]
  })

export type Answer = { readonly verdict: PacerReviewAnswer | null; readonly choice?: number }

/** An answer he gave on an item as he saw it; `lost` once the server didn't take it. */
export type Given = { readonly on: PacerReviewItem; readonly answer: Answer; lost?: boolean }

/**
 * His end, `send`, once his answers before it are in: those the server didn't take are given again first, and with one of
 * them still not taken nothing is ended.
 */
export async function answersFirst<T>(
  given: Iterable<Given>,
  again: (one: Given) => Promise<unknown>,
  send: () => Promise<T>,
) {
  for (const one of given) {
    if (!one.lost) continue
    await again(one)
    one.lost = false
  }
  return send()
}

/** Takes what a read gives unless a later one's answer is in already; whether an answer came. */
export function newestRead() {
  let asked = 0
  let taken = 0
  return async <T>(read: Promise<T>, take: (value: T) => unknown) => {
    const at = ++asked
    return read.then(
      async (value) => {
        if (at < taken) return true
        taken = at
        await take(value)
        return true
      },
      () => false,
    )
  }
}

/** What waits for him wherever it is, while a review shows, without those whose end is on its way. */
export function createOnward(input: {
  readonly api: () => OpenCodeClient["experimental"]["pacer"]["review"]
  /** What waits in the chat's project, as last read, and its read: whether it came. */
  readonly own: (sessionID: string) => PacerReviewWaiting | undefined
  readonly readOwn: (sessionID: string) => Promise<boolean>
}) {
  const [everywhere, setEverywhere] = createSignal<readonly Row[]>()
  /** The list of the project of the review on show, where that isn't the chat's own. */
  const [near, setNear] = createSignal<{
    readonly project: string
    readonly task: string
    readonly list?: PacerReviewWaiting
  }>()
  /** By entry: a review he ended, until the lists are read after its save. */
  const [ended, setEnded] = createSignal<ReadonlyMap<string, { readonly saved: boolean }>>(new Map())
  const [failures, setFailures] = createSignal(0)
  let showing = 0
  const takeEverywhere = newestRead()
  const takeNear = newestRead()

  const put = (entry: string, as?: { readonly saved: boolean }) =>
    setEnded((was) => new Map([...was].filter(([task]) => task !== entry).concat(as ? [[entry, as]] : [])))
  const readEverywhere = () =>
    takeEverywhere(input.api().everywhere(), (read) => showing > 0 && setEverywhere(read.items))
  const readNear = async (sessionID: string) => {
    const at = untrack(near)
    if (!at) return true
    return takeNear(input.api().waiting({ sessionID, task: at.task }), (list) => {
      const items = list.items.toSorted((a, b) => timeOf(b) - timeOf(a))
      if (near()?.project === at.project) setNear({ ...at, list: { ...list, items } })
    })
  }

  return {
    /** Keeps the lists of his other projects while a review shows, until the returned function stops it. */
    follow() {
      showing += 1
      void readEverywhere()
      return () => {
        showing -= 1
        if (showing > 0) return
        setEverywhere(undefined)
        setNear(undefined)
      }
    },
    /** Whether a review shows: what is said of another is said there, as a message would lie over its answer buttons. */
    showing: () => showing > 0,
    /** The review on show, `task`, is of another `project` than the chat's. */
    beside(sessionID: string, task: string, project: string) {
      if (near()?.project === project) return
      setNear({ project, task })
      void readNear(sessionID)
    },
    near: () => near()?.list,
    /** Whether all his lists were read, so that none left is none. */
    known: (sessionID: string) => input.own(sessionID) !== undefined && everywhere() !== undefined,
    /** Reads them again; whether all came. */
    async refresh(sessionID: string) {
      // Asked from an effect too, which mustn't follow what is read here.
      const saved = [...untrack(ended)].filter(([, one]) => one.saved)
      const came = await Promise.all([
        input.readOwn(sessionID),
        ...(showing > 0 ? [readEverywhere(), readNear(sessionID)] : []),
      ])
      if (came.includes(false)) return false
      saved.forEach(([task, one]) => {
        if (ended().get(task) === one) put(task)
      })
      return true
    },
    /** The entry of `task` in the lists that say all of it, rather than that it waits alone. */
    listed: (sessionID: string, task: string): Row | undefined =>
      [...(input.own(sessionID)?.items ?? []), ...(near()?.list?.items ?? [])].find((row) => row.task.id === task),
    /** All that waits for him: a project's own list where that is read, his other projects' by their tasks. */
    rows(sessionID: string): readonly Row[] {
      const own: readonly Row[] = input.own(sessionID)?.items ?? []
      const there = near()?.list && near()
      const whole = [
        ...own,
        ...(there?.list?.items ?? []).filter((row) => own.every((one) => one.task.id !== row.task.id)),
      ]
      const tasks = new Set(whole.map((row) => row.task.id))
      const listed = new Set([...own.flatMap((row) => row.project?.id ?? []), ...(there ? [there.project] : [])])
      return [
        ...whole,
        ...(everywhere() ?? []).filter((row) => !tasks.has(row.task.id) && !listed.has(row.project?.id ?? "")),
      ].filter((row) => !ended().has(row.task.id))
    },
    /** A list without the reviews whose end is on its way. */
    without: (list: PacerReviewWaiting): PacerReviewWaiting =>
      list.items.some((item) => ended().has(item.task.id))
        ? { ...list, items: list.items.filter((item) => !ended().has(item.task.id)) }
        : list,
    /** He ended `entry`: it waits no more, whatever a list read before its save says. */
    end: (entry: string) => put(entry, { saved: false }),
    /** Whether an end of his is on its way. */
    saving: (entry: string) => ended().get(entry)?.saved === false,
    saved: (entry: string) => ended().has(entry) && put(entry, { saved: true }),
    /** It waits for him again: taken back, or its end wasn't saved. */
    back: (entry: string) => put(entry),
    /** Counts the ends that weren't saved: each is told where he is then. */
    failures,
    failed: () => setFailures((count) => count + 1),
  }
}
