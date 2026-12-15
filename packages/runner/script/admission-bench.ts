#!/bin/bun
// What asking an admission service adds to a command: the median time from a start request to its exit for a short
// command, through a runner in its own process, without and with an admission service. With `--socket` it asks the
// service there; without, a service in this process that starts every command at once. The runner is started here
// unless `--runner` names the folder of one already running (in a container, for example).
// Usage: bun script/admission-bench.ts [--binary <openforge>] [--runner <folder>] [--socket <path>] [--runs <n>]
//                                      [--command <argv as JSON>] [--session <id>] [--project <id>] [--out <file.json>]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Effect, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { service, start } from "../test/fixture/admission.js"
import { command, environment } from "../test/fixture/runner.js"

const { values } = parseArgs({
  options: {
    binary: { type: "string" },
    runner: { type: "string" },
    socket: { type: "string" },
    runs: { type: "string", default: "300" },
    command: { type: "string", default: '["/bin/true"]' },
    session: { type: "string", default: "ses_admission_bench" },
    project: { type: "string", default: "prj_admission_bench" },
    out: { type: "string" },
  },
})
const runs = Number(values.runs)
const argv = JSON.parse(values.command) as [string, ...string[]]
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "admission-bench-")))
const directory = values.runner ?? path.join(root, "runner")
const launch = values.binary
  ? [values.binary, "runner", directory]
  : [process.execPath, path.join(import.meta.dir, "..", "test", "fixture", "serve.ts"), directory]

let jobs = 0
const fake = values.socket
  ? undefined
  : await service(path.join(root, "admission.sock"), { onAsk: (asked) => asked.reply(start(++jobs)) })
const socket = values.socket ?? path.join(root, "admission.sock")

const median = (samples: number[]) => samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)]!
const quantile = (samples: number[], q: number) =>
  samples.toSorted((a, b) => a - b)[Math.min(samples.length - 1, Math.floor(samples.length * q))]!
const round = (value: number) => Math.round(value * 1000) / 1000

const program = Effect.gen(function* () {
  const connection = values.runner
    ? yield* RunnerClient.connect(directory)
    : yield* RunnerClient.connectOrStart(directory, RunnerClient.launch(launch, directory, environment()))
  const once = (admitted: boolean) =>
    Effect.gen(function* () {
      const input = command(root, "", {
        argv,
        cwd: os.tmpdir(),
        meta: {},
        ...(admitted
          ? {
              admission: {
                socket,
                command: argv,
                session: values.session,
                project: values.project,
              },
            }
          : {}),
      })
      const began = performance.now()
      yield* connection.start(input)
      const events = yield* connection.watch(input.id, { offset: 0, output: false }).pipe(Stream.runCollect)
      const took = performance.now() - began
      const last = events.at(-1)
      if (last?.type !== "exit" || last.exit.code !== 0) throw new Error(`${input.id} did not exit 0`)
      yield* connection.signal(input.id, "SIGTERM", { remove: true })
      return took
    })
  // Warm both paths, then alternate so a change in the machine's load falls on both alike.
  for (let index = 0; index < 20; index++) {
    yield* once(false)
    yield* once(true)
  }
  const plain: number[] = []
  const admitted: number[] = []
  for (let index = 0; index < runs; index++) {
    plain.push(yield* once(false))
    admitted.push(yield* once(true))
  }
  return { plain, admitted }
})

const result = await Effect.runPromise(Effect.scoped(program))
const summary = {
  host: os.hostname(),
  platform: `${process.platform}-${process.arch}`,
  service: values.socket ?? "a service in this process that starts every command at once",
  command: argv,
  runs,
  plain_ms: { median: round(median(result.plain)), p90: round(quantile(result.plain, 0.9)) },
  admitted_ms: { median: round(median(result.admitted)), p90: round(quantile(result.admitted, 0.9)) },
  added_ms: round(median(result.admitted) - median(result.plain)),
}
console.log(JSON.stringify(summary, null, 2))
if (values.out) fs.writeFileSync(values.out, JSON.stringify({ ...summary, samples: result }, null, 2))
await fake?.[Symbol.asyncDispose]()
fs.rmSync(root, { recursive: true, force: true })
process.exit(0)
