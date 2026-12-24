// A fake OpenAI-compatible model that keeps a chat busy the way a working agent does: each step streams reasoning and
// text at a steady rate, then calls the shell tool, until the turn has taken `[steps N]` steps (from the latest user
// message, 8 by default); the last step only replies. With `[fast]` in that message, each step streams a few chunks
// at once and its command prints about 30 KB, as a long-running chat's tool output does, to grow a transcript
// quickly; `[lines N]` sets how many lines (about 115 bytes each) a step's command prints. Requests without `stream`
// (titles) are answered at once.
// Usage: bun fake-model.ts <port> [chunks per second] [chunks per step]
const port = Number(process.argv[2])
const rate = Number(process.argv[3] ?? 25)
const perStep = Number(process.argv[4] ?? 60)

type Message = { role?: string; content?: unknown }
type Body = { messages?: Message[]; tools?: { function?: { name?: string } }[]; stream?: boolean }

const words =
  "the renderer measures each row again when a part changes so the cost of one frame follows the length of the transcript".split(
    " ",
  )

const chunk = (delta: Record<string, unknown>, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "fake",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "slow",
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: perStep, total_tokens: 1000 + perStep } } : {}),
  })}\n\n`

const text = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ")
      : ""

let count = 0
Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0,
  async fetch(request) {
    const received = performance.timeOrigin + performance.now()
    const url = new URL(request.url)
    if (url.pathname.endsWith("/models"))
      return Response.json({ object: "list", data: [{ id: "slow", object: "model", owned_by: "fake" }] })
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
    const body = (await request.json()) as Body
    const messages = body.messages ?? []
    const lastUser = messages.findLastIndex(
      (message) => message.role === "user" && !text(message.content).startsWith("<"),
    )
    const prompt = text(messages[lastUser]?.content)
    const steps = Number(/\[steps (\d+)\]/.exec(prompt)?.[1] ?? 8)
    const fast = prompt.includes("[fast]")
    const chunks = fast ? 12 : perStep
    const lines = Number(/\[lines (\d+)\]/.exec(prompt)?.[1] ?? (fast ? 280 : 0))
    const done = messages.slice(lastUser + 1).filter((message) => message.role === "tool").length
    const shell = body.tools?.map((tool) => tool.function?.name ?? "").find((name) => name.includes("shell"))
    // A model openforge doesn't know gets the shell inside `execute` alone.
    const script = body.tools?.some((tool) => tool.function?.name === "execute")
    const command = lines
      ? `echo step ${done + 1}; yes '${words.join(" ")}' | head -n ${lines}`
      : `echo step ${done + 1}`
    const call =
      done + 1 >= steps
        ? undefined
        : shell
          ? { name: shell, arguments: JSON.stringify({ command }) }
          : script
            ? {
                name: "execute",
                arguments: JSON.stringify({ code: `return await tools.shell(${JSON.stringify({ command })})` }),
              }
            : undefined
    const n = ++count
    console.log(
      JSON.stringify({
        n,
        at: Date.now(),
        received,
        stream: !!body.stream,
        messages: messages.length,
        steps,
        done,
        call: !!call,
        prompt: prompt.slice(-80),
      }),
    )
    if (!body.stream)
      return Response.json({
        id: "fake",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "slow",
        choices: [{ index: 0, message: { role: "assistant", content: "Fake title" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      })
    const stream = new ReadableStream({
      async start(controller) {
        const send = (value: string) => controller.enqueue(new TextEncoder().encode(value))
        for (let i = 0; i < chunks; i++) {
          const word = `${words[i % words.length]} `
          send(chunk(i < chunks / 3 ? { reasoning_content: word } : { content: word }, null))
          if (!fast) await Bun.sleep(1000 / rate)
        }
        if (call) {
          send(chunk({ tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: call }] }, null))
          send(chunk({}, "tool_calls"))
        } else send(chunk({}, "stop"))
        send("data: [DONE]\n\n")
        controller.close()
      },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
  },
})
console.log(`fake model on 127.0.0.1:${port}`)
