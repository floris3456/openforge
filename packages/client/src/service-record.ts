export * as ServiceRecord from "./service-record.js"

// The service record: one line per start, stop and stall of the background service and per message a person sends, in
// service-record.log beside its registration file, each `<ISO time> <service pid> <event>: <text>`. A client writes why
// and from where it stops a service before it signals it, and passes why it starts one in `reason`; the service writes the rest
// (packages/cli/src/service-record.ts). Node APIs only, as the Promise client loads no Effect.

import { appendFile, appendFileSync } from "node:fs"
import { dirname, join } from "node:path"

/** The environment variable a client starts a service with, saying why. */
export const reason = "OPENFORGE_SERVICE_START"

/** The record beside a registration file. */
export function file(registration: string) {
  return join(dirname(registration), "service-record.log")
}

/** Appends one line. A record that can't be written never stops what it records. */
export function write(registration: string, pid: number, event: string, text: string) {
  try {
    appendFileSync(file(registration), line(pid, event, text))
  } catch {}
}

/** `write`, for a line that nothing waits for: the caller goes on, however slow the disk is. */
export function append(registration: string, pid: number, event: string, text: string) {
  appendFile(file(registration), line(pid, event, text), () => {})
}

function line(pid: number, event: string, text: string) {
  return `${new Date().toISOString()} ${pid} ${event}: ${text}\n`
}

/** This process as a record names it: its pid and command line. */
export function caller() {
  const command = ["openforge", ...process.argv.slice(2)].join(" ").replace(/\s+/g, " ")
  return `pid ${process.pid} (${command.length > 160 ? command.slice(0, 159) + "…" : command})`
}
