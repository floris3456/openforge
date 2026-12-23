export * as PacerInspectPlugin from "./pacer-inspect.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { PacerInspect } from "../pacer/inspect.js"

/** Whatever tool reads a command's token of `openforge cpp` (`env`, a saved output, `/proc`), no result shows it. */
export const Plugin = define({
  id: "openforge.pacer-inspect",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.sync(() => {
        if (event.status === "completed") {
          event.result = PacerInspect.hide(event.result)
          return
        }
        const { message, error, metadata } = event.error
        const hidden = PacerInspect.hide({ message, metadata })
        if (hidden.message !== message || hidden.metadata !== metadata)
          event.error = new ToolFailure({ ...hidden, error })
      }),
    )
  }),
})
