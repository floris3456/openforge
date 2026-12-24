import type { DatabaseMigration } from "../migration.js"

// openforge: up to 0.0.166 what a restart wakes a chat for carried the mark `owed`; the doorbell wakes it from here on.
// A silent note keeps the mark, which is `SubagentOwed`'s own.
const migration: DatabaseMigration.Migration = {
  id: "20261224060000_owed_notes_ring",
  statements: [
    `UPDATE \`session_v2\` SET \`doorbell\` = 1 WHERE \`id\` IN (SELECT \`session_id\` FROM \`session_inbox\` WHERE \`type\` = 'synthetic' AND json_extract(\`payload\`, '$.metadata.owed') = 1 AND coalesce(json_extract(\`payload\`, '$.metadata.silent'), 0) = 0);`,
  ],
}

export default migration
