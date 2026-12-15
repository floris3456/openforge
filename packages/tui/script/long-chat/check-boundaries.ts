// Checks on a real chat that the transcript's per-row boundary (rowBoundaryAt) gives what messageBoundaryIDs gives
// over all rows, for every row at every verbosity. Run from packages/tui.
// Usage: bun script/long-chat/check-boundaries.ts <export.json>
import type { SessionMessageInfo } from "@opencode/client"
import { messageBoundaryIDs, reduceSessionRows } from "../../src/routes/session/rows"
import { rowBoundaryAt } from "../../src/routes/session/window"

const exported = await Bun.file(process.argv[2]!).json()
const messages: SessionMessageInfo[] = (exported.data ?? exported).messages
const byID = new Map(messages.map((message) => [message.id, message]))
const verbosities = ["low", "medium", "high"] as const
const results = verbosities.map((verbosity) => {
  const rows = reduceSessionRows(messages, new Set(), false, verbosity)
  const all = messageBoundaryIDs(rows, messages)
  const differ = rows.flatMap((_, index) => {
    const each = rowBoundaryAt(rows, index, (id) => byID.get(id))
    return each === all[index] ? [] : [{ index, all: all[index], each }]
  })
  return {
    verbosity,
    rows: rows.length,
    boundaries: all.filter(Boolean).length,
    differ: differ.length,
    first: differ[0],
  }
})
console.log(JSON.stringify({ messages: messages.length, results }, null, 2))
process.exit(results.some((result) => result.differ > 0) ? 1 : 0)
