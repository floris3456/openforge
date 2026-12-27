export * as ConfigRunningWork from "./running-work.js"

import { Schema } from "effect"
import { NonNegativeInt, optional, PositiveInt } from "../schema.js"

// openforge: how a subagent's report names its background work that still runs (workspace task hcxkkkgvyavf).
export class Info extends Schema.Class<Info>("Config.RunningWork")({
  max_items: NonNegativeInt.pipe(optional).annotate({
    description:
      'How many items the list names, a whole number from 0 (default: 5). The rest are counted, as in "and 7 more". With 0 it names none and only counts them by kind, as in "7 commands, 1 agent".',
  }),
  command_characters: PositiveInt.pipe(optional).annotate({
    description:
      "How many characters the list shows of a shell command, a whole number from 1 (default: 80). A longer one is cut, its last character an ellipsis; its id stands before it.",
  }),
}) {}
