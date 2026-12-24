import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261224073547_session_indexes_at_rest",
  statements: [
    `DROP INDEX IF EXISTS \`session_v2_parent_time_updated_idx\`;`,
    `DROP INDEX IF EXISTS \`session_v2_doorbell_idx\`;`,
    `CREATE INDEX \`session_v2_parent_idx\` ON \`session_v2\` (\`parent_id\`);`,
  ],
}

export default migration
