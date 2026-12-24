import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { points } from "./fixture/prompt-killed"
import { configure, fakeModel } from "./fixture/turns"

// openforge (task e6satmz6yr7f): a prompt to a chat at rest is stored in one commit with its turn's start and its
// delivery, and the model is asked only then. A service killed anywhere before has asked nothing yet.
const run = (directory: string, thread: string, point?: string) =>
  Effect.promise(async () => {
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, "fixture/prompt-killed.ts"), directory, ...(point ? [point] : [])],
      { env: { ...process.env, OPENFORGE_STORE_THREAD: thread }, stdout: "pipe", stderr: "inherit" },
    )
    const said = await new Response(child.stdout).text()
    await child.exited
    return { said: said.match(/^(answered|ended|lost)$/gm) ?? [], signal: child.signalCode, code: child.exitCode }
  })

for (const thread of ["1", "0"])
  for (const point of points)
    it.live(
      `a prompt is answered once by the next service when one is killed at "${point}", thread ${thread === "1" ? "on" : "off"}`,
      () =>
        Effect.gen(function* () {
          const asked = new Array<string>()
          const model = yield* fakeModel((text) => {
            if (text.includes("the prompt")) asked.push(text)
          })
          const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("prompt-killed-")))
          yield* Effect.promise(() => configure(tmp.path, model.port!))

          const killed = yield* run(tmp.path, thread, point)
          expect(killed.signal).toBe("SIGKILL")
          expect(asked).toEqual([])
          expect(yield* run(tmp.path, thread)).toEqual({ said: ["answered", "ended"], signal: null, code: 0 })

          expect(asked).toHaveLength(1)
          const store = new Database(path.join(tmp.path, "store.db"), { readonly: true })
          const messages = store
            .query(
              "select type, json_extract(data, '$.text') text, json_extract(data, '$.finish') finish from session_message where session_id = 'ses_prompt_killed' and type in ('user', 'assistant') order by seq",
            )
            .all()
          store.close()
          expect(messages).toEqual([
            { type: "user", text: "a turn before", finish: null },
            { type: "assistant", text: null, finish: "stop" },
            { type: "user", text: "the prompt", finish: null },
            { type: "assistant", text: null, finish: "stop" },
          ])
        }).pipe(Effect.scoped),
      120_000,
    )
