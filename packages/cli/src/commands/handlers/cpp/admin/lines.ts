// `openforge cpp admin` (workspace spec docs/specs/admin-switch.md): CLIProxyPacer's admin answers as lines.

type Fields = Readonly<Record<string, unknown>>

const record = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {}
const text = (value: unknown) =>
  typeof value === "string" ? value : value === null || value === undefined ? "" : String(value)

/** A time in this machine's own zone, named: "Sun 27 Dec 16:20 CET". */
export function when(ms: number) {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  })
    .format(new Date(ms))
    .replace(",", "")
}

/** A value as it reads in a change: JSON, `unset` for none. */
const shown = (value: unknown) => (value === null || value === undefined ? "unset" : JSON.stringify(value))

/** Where a change was made, in words. */
function target(value: unknown) {
  if (value === "server") return "the server"
  const t = record(value)
  const role = t.role ? ` for ${text(t.role)}` : ""
  if (t.job !== undefined) return `job ${text(t.job)}`
  if (t.key !== undefined) return `key ${text(t.key)}${role}`
  if (t.project !== undefined) return `project ${text(t.project)}${role}`
  return "?"
}

/** One change as a line: when, what changed where, before → after, who and why, and whether undone; a setting by its
 * title, who and where by the names CPP gives, else by their names and ids. */
export function changeLine(value: unknown) {
  const c = record(value)
  const by = record(c.by)
  const who = text(c.by_name) || [text(by.role), text(by.chat)].filter(Boolean).join(" ")
  const undone = record(c.undone)
  return [
    `#${text(c.id)}`,
    typeof c.at === "number" ? when(c.at) : "",
    `${text(c.title) || text(c.name)} of ${text(c.target_name) || target(c.target)}: ${shown(c.before)} → ${shown(c.after)}`,
    who ? `by ${who}` : "",
    `“${text(c.why)}”`,
    typeof undone.at === "number" ? `undone ${when(undone.at)}` : "",
  ]
    .filter(Boolean)
    .join("  ")
}

/** Whether the chat holds admin, and until when; a lead that was replaced hears who leads now and has the switch. */
export function statusLine(answer: unknown) {
  const a = record(answer)
  if (a.leads_now)
    return `Admin is off for this chat: ${text(a.leads_now)} leads its work now, and the switch went with it. Ask that lead.`
  if (a.on !== true) return "Admin is off for this chat: only the owner turns it on, in CLIProxyPacer's settings."
  return typeof a.until === "number"
    ? `Admin is on for this chat until ${when(a.until)}.`
    : "Admin is on for this chat until the owner turns it off."
}
