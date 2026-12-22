// Makes an importable chat of a given size without any real chat: the shape of a long working chat (per 1,000 messages
// about 900 steps with a shell or edit call each, 440 reasonings, 95 texts, 25 prompts with their idle markers, and
// a compaction whenever the context since the last one is full), its last stretch left uncompacted at `context` tokens.
// Its text is generated from a fixed seed, so two runs give the same chat. Models point at fake-model.ts.
// Usage: bun synth.ts <out.json> <messages> [context tokens]
const [out, count, contextArg] = process.argv.slice(2)
const total = Number(count)
const context = Number(contextArg ?? 480_000)

// The chat's first word, whose letters are nowhere else in it: feel.ts sees by it that the whole chat is loaded.
const FIRST = "ΞΨΩΦΛΔ"

let seed = 7
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}
const words =
  "transcript renderer measures every row again when a part changes scene asset vehicle light texture build landing worker review picture card frame export verify the of and to in with from path const return await".split(
    " ",
  )
const prose = (length: number) => {
  const parts: string[] = []
  for (let size = 0; size < length; ) {
    const word = words[Math.floor(random() * words.length)]!
    parts.push(word, random() < 0.1 ? "\n" : " ")
    size += word.length + 1
  }
  return parts.join("")
}
const start = Date.UTC(2026, 10, 1)
let at = start
let made = 0
const id = (prefix: string) => {
  made++
  const time = (BigInt(at) * 0x1000n + BigInt(made % 4096)).toString(16).padStart(12, "0").slice(-12)
  return `${prefix}_${time}${String(made).padStart(14, "0")}`
}
const model = { id: "slow", providerID: "fake" }
// About 4 characters a token, and 7 KB of output the model reads per call; the rest of a call is metadata.
const steps = Math.max(1, Math.round((context * 4) / 7_600))
const messages: Record<string, unknown>[] = []
const push = (message: Record<string, unknown>) => messages.push({ id: id("msg"), time: { created: at }, ...message })
let since = 0
let turn = 0
let settled = false
while (messages.length < total) {
  // The last compaction leaves one stretch as long as the context after it.
  const final: boolean = !settled && total - messages.length <= steps * 1.06
  if (final || (!settled && since >= steps)) {
    settled = final
    at += 60_000
    push({ type: "compaction", status: "completed", reason: "auto", model, summary: prose(12_000) })
    since = 0
  }
  at += 30_000
  push({ type: "user", text: `${turn ? "Prompt" : FIRST} ${++turn}: ${prose(400)}` })
  const calls = 20 + Math.floor(random() * 32)
  for (let i = 0; i <= calls && messages.length < total - 1; i++) {
    at += 9_000
    const last = i === calls || messages.length === total - 2
    const edit = random() < 0.25
    const output = prose(7_000)
    push({
      type: "assistant",
      agent: "build",
      model,
      finish: last ? "stop" : "tool-calls",
      cost: 0.4,
      tokens: { input: 1200, output: 600, reasoning: 200, cache: { read: context, write: 4000 } },
      content: [
        ...(random() < 0.49
          ? [{ type: "reasoning", text: prose(500), time: { created: at, completed: at + 2_000 } }]
          : []),
        ...(last || random() < 0.07 ? [{ type: "text", text: prose(700) }] : []),
        ...(last
          ? []
          : [
              {
                type: "tool",
                id: id("call"),
                name: edit ? "edit" : "shell",
                state: {
                  status: "completed",
                  input: edit
                    ? { path: `src/file-${made % 90}.ts`, oldString: prose(300), newString: prose(300) }
                    : { command: `bun run check ${made}` },
                  content: [{ type: "text", text: output }],
                  metadata: edit ? { diff: prose(12_000) } : { exit: 0, output: prose(12_000) },
                },
                time: { created: at + 2_000, ran: at + 2_100, completed: at + 6_000 },
              },
            ]),
      ],
      time: { created: at, firstToken: at + 900, streamed: at + 2_000, completed: at + 6_100 },
    })
    since++
  }
  at += 1_000
  push({ type: "idle", outcome: "succeeded" })
}
const info = {
  id: id("ses"),
  projectID: "global",
  agent: "build",
  model,
  cost: 5271,
  tokens: { input: 1200, output: 600, reasoning: 200, cache: { read: context, write: 4000 } },
  time: { created: start, updated: at, busy: at - 60_000, idle: at },
  title: "Long synthetic chat",
  location: { directory: "/" },
}
await Bun.write(out!, JSON.stringify({ info, messages }))
const parts = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
const last = messages.findLastIndex((message) => message.type === "compaction")
console.log(
  JSON.stringify({
    messages: messages.length,
    parts: parts.length,
    tools: parts.filter((part) => part.type === "tool").length,
    compactions: messages.filter((message) => message.type === "compaction").length,
    sinceCompaction: messages.length - last - 1,
    contextTokens: Math.round(
      messages
        .slice(last + 1)
        .flatMap((message) => (Array.isArray(message.content) ? message.content : [message]))
        .reduce(
          (sum, part) =>
            sum + (part.type === "tool" ? part.state.content[0].text.length + 200 : (part.text?.length ?? 0)),
          0,
        ) / 4,
    ),
    bytes: Bun.file(out!).size,
  }),
)
