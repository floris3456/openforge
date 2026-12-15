import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { call, eventLine, items, print, printJson, sequence, textOf } from "./call"

/** How often the session is read, and how many reads go between two of its state. */
const EVERY = "2 seconds"
const STATE_EVERY = 3
/** The most pages one read goes back for events not yet printed. */
const BACK_PAGES = 10

// A session's events as they come, read through the transcript route (newest page first) every two seconds: from its
// start, or after --from. It ends when the session is archived, or with --until-idle once a turn has ended and it is
// idle. CLIProxyPacer's own `…/events` stream serves programs that call it directly.
export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.follow,
  Effect.fn("cli.cpp.cloud.follow")(function* (input) {
    const account = Option.getOrUndefined(input.account)
    const path = `sessions/${encodeURIComponent(input.id)}`
    let last = Option.getOrUndefined(input.from) ?? 0
    let ended = false
    for (let read = 0; ; read++) {
      if (read > 0) yield* Effect.sleep(EVERY)
      const fresh: unknown[] = []
      let cursor: string | undefined
      for (let page = 0; page < BACK_PAGES; page++) {
        const answer = yield* call("GET", `${path}/transcript`, { account, cursor }, input.json)
        if (answer === undefined) return
        const events = items(answer, "events")
        fresh.push(...events.filter((e) => sequence(e) > last))
        cursor = textOf(answer, "next") || undefined
        if (!cursor || events.length === 0 || sequence(events[0]) <= last + 1) break
      }
      fresh.sort((a, b) => sequence(a) - sequence(b))
      for (const event of fresh) {
        if (sequence(event) <= last) continue
        last = sequence(event)
        if (input.json) printJson(event)
        else print([eventLine(event)])
        if (textOf(event, "event_type") === "result") ended = true
      }
      if (read % STATE_EVERY !== 0 && !ended) continue
      const session = yield* call("GET", path, { account }, input.json)
      if (session === undefined) return
      if (textOf(session, "status") === "archived") {
        if (!input.json) print([`${input.id} is archived.`])
        return
      }
      if (input.untilIdle && ended && textOf(session, "activity") === "idle") return
      ended = false
    }
  }),
)
