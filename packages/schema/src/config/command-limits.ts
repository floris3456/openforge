export * as ConfigCommandLimits from "./command-limits.js"

import { Schema } from "effect"

// openforge: what the shell commands of agents may take of the computer openforge runs on.
export class Info extends Schema.Class<Info>("Config.CommandLimits")({
  cpus: Schema.String.check(Schema.isPattern(/^\d+(-\d+)?(,\d+(-\d+)?)*$/))
    .pipe(Schema.optional)
    .annotate({
      description:
        'The CPUs commands may run on, as Linux numbers them, for example "0-3,8". openforge itself keeps all of them. Linux only.',
    }),
  priority: Schema.Union([Schema.Literal("idle"), Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 19 }))])
    .pipe(Schema.optional)
    .annotate({
      description:
        'The commands\' CPU priority: a nice value from 0 to 19, or "idle" for only the CPU time nothing else wants (nice 19 where the system has no such class).',
    }),
  disk: Schema.Literals(["low", "idle"]).pipe(Schema.optional).annotate({
    description:
      "The commands' disk priority: low, or idle for only when nothing else uses the disk. Linux only, and only on a disk whose scheduler has priorities (bfq, mq-deadline).",
  }),
}) {}
