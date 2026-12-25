/** The database's slow statements for the service's own record: the CLI writes it and doesn't depend on Core. */
export { takeSlowStatements, type SlowStatements } from "@opencode/core/database/statement-time"
