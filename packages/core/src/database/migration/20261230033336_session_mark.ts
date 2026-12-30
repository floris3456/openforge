import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261230033336_session_mark",
  statements: [
    `
        CREATE TABLE \`session_mark\` (
          \`message_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`mark\` text NOT NULL,
          \`seq\` integer NOT NULL,
          CONSTRAINT \`session_mark_pk\` PRIMARY KEY(\`message_id\`, \`mark\`),
          CONSTRAINT \`fk_session_mark_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `CREATE INDEX \`session_mark_session_mark_seq_idx\` ON \`session_mark\` (\`session_id\`,\`mark\`,\`seq\`);`,
  ],
}

export default migration
