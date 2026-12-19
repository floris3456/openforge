import net from "node:net"

export type Asked = {
  readonly ask: Record<string, unknown>
  readonly reply: (value: object) => void
  readonly socket: net.Socket
}

/**
 * An admission service on a Unix socket: `onAsk` answers each ask; a `place` is answered `placed` unless `onPlace`
 * says otherwise. Everything it hears is kept, in order, and can be waited for (`heardOf`).
 */
export async function service(
  socket: string,
  handlers: {
    readonly onAsk: (asked: Asked) => void
    readonly onPlace?: (pid: number, asked: Asked) => boolean
  },
) {
  const heard: Array<Record<string, unknown>> = []
  const waiting: Array<{ readonly op: string; readonly resolve: () => void }> = []
  /** Keeps what it heard, and settles each wait for it. */
  const hear = (request: Record<string, unknown>) => {
    heard.push(request)
    for (const wait of waiting.filter((item) => item.op === request.op)) {
      waiting.splice(waiting.indexOf(wait), 1)
      wait.resolve()
    }
  }
  const server = net.createServer((connection) => {
    connection.setEncoding("utf8")
    const reply = (value: object) => void (connection.destroyed || connection.write(JSON.stringify(value) + "\n"))
    let pending = ""
    let asked: Asked | undefined
    connection.on("error", () => {})
    connection.on("close", () => hear({ op: "closed" }))
    connection.on("data", (chunk: string) => {
      pending += chunk
      for (let index = pending.indexOf("\n"); index !== -1; index = pending.indexOf("\n")) {
        const request = JSON.parse(pending.slice(0, index)) as Record<string, unknown>
        pending = pending.slice(index + 1)
        hear(request)
        if (request.op === "ask") {
          asked = { ask: request.ask as Record<string, unknown>, reply, socket: connection }
          handlers.onAsk(asked)
        }
        if (request.op === "place" && asked) {
          const pid = request.pid as number
          if (handlers.onPlace?.(pid, asked) ?? true) reply({ op: "placed", job: request.job, pid })
        }
        if (request.op === "end") reply({ op: "ended", job: request.job })
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return {
    heard,
    /** Once it has heard `op` (a connection's close is `closed`), at once if it has already. */
    heardOf: (op: string) =>
      heard.some((request) => request.op === op)
        ? Promise.resolve()
        : new Promise<void>((resolve) => void waiting.push({ op, resolve })),
    [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

export const start = (job: number) => ({
  op: "start",
  job,
  group: `job-${job}`,
  slot: 0,
  light: true,
  memory_available_gb: 1,
})
