import { Database } from "bun:sqlite"
import { PacerNewsWaking } from "@opencode/core/pacer/news-waking"
import { SessionMark } from "@opencode/core/session/mark"

// A chat as long as asked for, whose messages are made up. What openforge itself wrote for the chat's first turns is
// written again and again behind them, as older history: so each row is as openforge writes it, whatever that becomes.

/** The person's largest chat holds 40,000 messages and 240 compactions, a third of them messages of the service's own. */
export const LONG = { messages: 40_000, compactions: 240 }
/** A quarter of it. Both are large enough that SQLite's trees are equally deep: a row costs the same pages in both. */
export const SHORT = { messages: 10_000, compactions: 60 }
export type Size = typeof LONG

/** Sizes in KB, taken by turns. A summary of his chats has 35 KB on average and 87 at most, a message of the service's own
 *  26 on average. */
const SUMMARY = [16, 20, 24, 28, 31, 34, 40, 87]
const NOTICE = [2, 4, 8, 14, 20, 30, 50, 80]
const OUTPUT = [1, 2, 3, 6]

/** One of these rows a chat has for so many messages. */
const EACH = 100

const words = "the floor of the hall is laid with oak and every board is screwed down before the next one goes in \\n"
const text = (at: number, kb: number) => {
  const length = kb * 1024
  return `${at} ${words.repeat(Math.ceil(length / words.length))}`.slice(0, length)
}

interface Row {
  readonly id: string
  readonly type: string
  readonly data: string
}

/** Puts older history behind the rows the chat has, up to `size`, and an entry in each table that keeps rows of a chat. */
export const lengthen = (file: string, chat: string, size: Size) => {
  const db = new Database(file)
  try {
    db.run("pragma busy_timeout = 5000")
    db.run("pragma foreign_keys = on")
    const own = db
      .query<
        Row & { seq: number },
        [string]
      >("select id, type, seq, data from session_message where session_id = ? order by seq")
      .all(chat)
    const of = (type: string) => own.filter((row) => row.type === type)
    const [users, answers, rests, summaries] = [of("user"), of("assistant"), of("idle"), of("compaction")]
    if (![users, answers, rests, summaries].every((rows) => rows.length > 0))
      throw new Error("The chat's first turns left no message, answer, rest or summary to write again")
    // Board news, and what memory left in the chat if it was offered.
    const notices = [
      { source: PacerNewsWaking.SOURCE },
      ...of("synthetic").map((row) => JSON.parse(row.data).metadata ?? {}),
    ]
    const marked = db.query<{ mark: string }, [string]>("select mark from session_mark where message_id = ?")
    const marks = new Map(answers.map((row) => [row.id, marked.all(row.id).map((found) => found.mark)]))
    const mark = db.query("insert into session_mark (message_id, session_id, mark, seq) values (?, ?, ?, ?)")
    const { seq } = db
      .query<{ seq: number }, [string]>("select seq from event_sequence where aggregate_id = ?")
      .get(chat)!
    const every = Math.floor(size.messages / size.compactions)
    const start = Date.now() - (size.messages + 1_000) * 1_000
    const insert = db.query(
      "insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)",
    )
    const part = db.query(
      `insert into session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
      select ?1, session_id, ordinal, type, call_id, ?2, ?2,
        iif(type = 'tool', json_set(data, '$.state.content[0].text', ?3), data)
      from session_part where message_id = ?4`,
    )
    const add = (at: number) => {
      const time = start + at * 1_000
      const id = `msg_0${at.toString(16).padStart(11, "0")}ReadsOfALongChat`
      const put = (type: string, data: object) =>
        insert.run(
          id,
          chat,
          type,
          seq + at,
          time,
          time,
          JSON.stringify({ ...data, time: { created: time, completed: time } }),
        )
      if (at % every === 0) {
        const like = JSON.parse(summaries.at(-1)!.data)
        const n = at / every
        return put("compaction", {
          ...like,
          metadata: undefined,
          summary: `## Objective\n- ${text(at, SUMMARY[n % SUMMARY.length]!)}`,
        })
      }
      // A turn: the person's message, an answer with a call and one without, what the service adds between, and the rest.
      const place = at % 6
      const n = Math.floor(at / 6)
      if (place === 1 || place === 3) {
        const like = notices[(place === 1 ? 2 * n : 2 * n + 1) % notices.length]!
        const metadata = like.source === PacerNewsWaking.SOURCE ? { ...like, ids: [String(at)] } : like
        put("synthetic", { text: text(at, NOTICE[n % NOTICE.length]!), description: "A report", metadata })
        for (const name of SessionMark.of(metadata)) mark.run(id, chat, name, seq + at)
        return
      }
      // The person wrote in the first of it alone: since then the chat worked on what the service told it.
      if (place === 0 && at < every)
        return put("user", {
          ...JSON.parse(users[n % users.length]!.data),
          text: text(at, 0.3),
        })
      if (place === 5) return put("idle", JSON.parse(rests[n % rests.length]!.data))
      const like = answers[at % answers.length]!
      put("assistant", JSON.parse(like.data))
      part.run(id, time, text(at, OUTPUT[n % OUTPUT.length]!), like.id)
      for (const name of marks.get(like.id)!) mark.run(id, chat, name, seq + at)
    }
    db.transaction(() => {
      // The first turns happened before all of it.
      db.run("update session_message set time_created = ?1, time_updated = ?1 where session_id = ?2", [start, chat])
      for (let at = 1; at <= size.messages; at++) add(at)
      db.run("update event_sequence set seq = ? where aggregate_id = ?", [seq + size.messages, chat])
      besides(db, chat, size.messages / EACH, start)
    })()
    db.run("pragma wal_checkpoint(truncate)")
  } finally {
    db.close()
  }
}

/** The chat's subagents with their jobs, and its pictures. */
const besides = (db: Database, chat: string, count: number, start: number) => {
  const columns = (table: string) =>
    db
      .query<{ name: string }, []>(`select name from pragma_table_info('${table}')`)
      .all()
      .map((column) => column.name)
  const session = columns("session_v2")
  const child = db.query(
    `insert into session_v2 (${session.join(", ")}) select ${session
      .map((name) =>
        name === "id" || name === "slug" ? "?1" : name === "parent_id" ? "?2" : name === "title" ? "'A worker'" : name,
      )
      .join(", ")} from session_v2 where id = ?2`,
  )
  const job = db.query(
    `insert into job (notification_id, id, session_id, child_session_id, kind, title, status, output, recovery, time_created, time_updated)
    values (?1, ?2, ?3, ?4, 'subagent', 'A worker', 'completed', ?5, ?6, ?7, ?7)`,
  )
  const blob = db.query(
    `insert into blob_v2 (id, session_id, hash, mime, bytes, width, height, time_created, time_updated)
    values (?1, ?2, ?3, 'image/png', 1000, 10, 10, ?4, ?4)`,
  )
  const used = db.query("insert into blob_ref_v2 (session_id, message_id, blob_id, seq) values (?, ?, ?, ?)")
  const image = db.query(
    `insert into session_image (session_id, number, hash, name, width, height, shown_width, shown_height, time_created)
    values (?1, ?2, ?3, 'floor.png', 10, 10, 10, 10, ?4)`,
  )
  const asset = db.query(
    `insert into session_asset (id, session_id, message_id, seq, position, source, type, mime, name, key, blob_id, bytes, width, height, time_created, time_updated)
    values (?1, ?2, ?3, ?4, 0, 'tool', 'image', 'image/png', 'floor.png', ?5, ?6, 1000, 10, 10, ?7, ?7)`,
  )
  const messages = db
    .query<
      { id: string; seq: number },
      [string]
    >("select id, seq from session_message where session_id = ? and type = 'assistant' order by seq")
    .all(chat)
  for (let n = 0; n < count; n++) {
    const name = n.toString(16).padStart(12, "0")
    const [time, worker] = [start + n * EACH * 1_000, `ses_0${name}ReadsOfAWorker`]
    const message = messages[Math.floor((n * messages.length) / count)]!
    const hash = new Bun.CryptoHasher("sha256").update(name).digest("hex")
    child.run(worker, chat)
    const recovery = {
      kind: "subagent",
      sessionID: chat,
      childSessionID: worker,
      description: "A worker",
    }
    job.run(`msg_0${name}ReadsOfAJob`, `job_${name}`, chat, worker, text(n, 2), JSON.stringify(recovery), time)
    blob.run(`blob_${name}`, chat, hash, time)
    used.run(chat, message.id, `blob_${name}`, message.seq)
    image.run(chat, n + 1, hash, time)
    asset.run(`ast_${name}`, chat, message.id, message.seq, `blob:${hash}`, `blob_${name}`, time)
  }
}
