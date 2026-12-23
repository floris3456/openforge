import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261222151804_prompt_start_marks",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_prompt_start\` ADD \`marks\` text;`)
      yield* tx.run(`ALTER TABLE \`session_prompt_start\` ADD \`shares\` integer;`)
    })
  },
}

export default migration
