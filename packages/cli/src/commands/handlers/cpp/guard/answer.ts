import { EOL } from "node:os"
import { printJson } from "../cloud/call"

// `openforge cpp guard` (CLIProxyPacer's docs/pacer/GUARD.md): what costs the owner money, asked by the planner alone.
// The first call does nothing and prints the warning; the same with his words goes through.

/** The exit status of a warning: neither a yes (0) nor a refusal or failure (1), so that a program can tell them apart. */
export const WARNED = 3

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : {}

/** Prints an ask's answer, its text on stderr when it is the warning, and sets the exit status. */
export function answered(answer: unknown, json: boolean) {
  const said = fields(answer)
  const warned = said.answer === "warning"
  if (json) printJson(answer)
  else (warned ? process.stderr : process.stdout).write(String(said.text ?? "") + EOL)
  if (warned) process.exitCode = WARNED
}

/** What was allowed, a block each: when, what, the cost, his words and who asked. */
export function allowedLines(value: unknown, when: (ms: number) => string) {
  const one = fields(value)
  return [
    `#${String(one.id)}  ${typeof one.at === "number" ? when(one.at) : ""}  ${String(one.what)}`,
    `    ${String(one.cost)}`,
    `    “${String(one.words)}”${one.found ? "" : " (not found in what he wrote)"}, by ${String(one.by)}`,
  ]
}
