import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261220222646_prompt_start_images_cut",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_prompt_start\` ADD \`images_cut\` integer;`)
    })
  },
}

export default migration
