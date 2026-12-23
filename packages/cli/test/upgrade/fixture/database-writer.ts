// Another process on a test's database, as the running service is: it opens it in WAL mode, writes `first` rows, then
// as many rows as each line it reads says, and prints the last row's number once they are committed. On `close` it closes its
// connection and exits; on `leave` it exits with the connection open, as a killed service does.
//   database-writer.ts <database> <first>
import { Database } from "bun:sqlite"

const [file, first] = process.argv.slice(2) as [string, string]
const db = new Database(file)
db.run("PRAGMA journal_mode = WAL")
db.run("PRAGMA synchronous = NORMAL")
db.run("PRAGMA busy_timeout = 5000")
db.run("CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, data BLOB NOT NULL)")
const write = () => {
  // Every third row also rewrites an old one, so pages all over the file change, not only new ones at its end.
  const id = Number(db.run("INSERT INTO note (data) VALUES (randomblob(9000))").lastInsertRowid)
  if (id % 3 === 0) db.run("UPDATE note SET data = randomblob(9000) WHERE id = ?", [id / 3])
  return id
}
for (let i = 0; i < Number(first); i++) write()
console.log(Number(first))
for await (const line of console) {
  if (line === "leave") process.kill(process.pid, "SIGKILL")
  if (line === "close") break
  console.log(Array.from({ length: Number(line) }, write).at(-1))
}
db.close(true)
