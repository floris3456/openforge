// Folds a database's write-ahead log in and waits for its readers, for as long as this process runs: until then every
// other checkpoint finds the log taken, as one does that meets the running service's own.
import { Database } from "bun:sqlite"

const db = new Database(process.argv[2]!)
db.run("PRAGMA busy_timeout = 600000")
db.query("PRAGMA wal_checkpoint(TRUNCATE)").all()
