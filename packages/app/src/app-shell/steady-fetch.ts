import { inAppShell } from "./bridge"

// openforge: a phone changes networks and sleeps, and a request that was under way then fails or never hears back. The
// client asks for a chat's messages once, so the chat stayed empty. Inside the app a read is asked again; anything that
// changes something is not, as nobody can tell whether it arrived.

type Fetch = typeof globalThis.fetch

/** How long each try waits for the server to begin its answer. The last waits as long as the caller lets it. */
const PATIENCE_MS = [6_000, 15_000]

/** The pause before each new try while the phone has a network. */
const PAUSE_MS = [300, 1_500]

export function steadyFetch(base: Fetch): Fetch {
  if (!inAppShell) return base

  return createSteadyFetch(base)
}

export function createSteadyFetch(base: Fetch): Fetch {
  const steady = async (resource: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(resource, init)

    // The event stream has its own way back.
    if (request.method !== "GET" || new URL(request.url).pathname.endsWith("/api/event")) return base(request)

    for (let failures = 0; ; failures++) {
      const answer = await ask(base, request, PATIENCE_MS[failures])

      if (answer.type === "answered") return answer.response

      if (request.signal.aborted) throw request.signal.reason
      const pause = PAUSE_MS[failures]

      if (pause === undefined) throw answer.error

      // Without a network the next try waits for one.
      await (navigator.onLine ? wait(pause, request.signal) : online(request.signal))
    }
  }

  // Bun's fetch type carries preconnect; the browser never calls it.
  return Object.assign(steady, { preconnect: () => {} })
}

type Answer =
  | { readonly type: "answered"; readonly response: Response }
  | { readonly type: "failed"; readonly error: unknown }

/** One try, with the whole answer: a body can break off as well. Another network ends it at once. */
async function ask(base: Fetch, request: Request, patience: number | undefined): Promise<Answer> {
  const attempt = new AbortController()
  const end = () => attempt.abort(new DOMException("The network changed or the server didn't answer", "NetworkError"))
  const given = () => attempt.abort(request.signal.reason)
  const timer = patience === undefined ? undefined : setTimeout(end, patience)

  if (request.signal.aborted) given()
  request.signal.addEventListener("abort", given, { once: true })
  window.addEventListener("online", end)

  try {
    const response = await base(new Request(request, { signal: attempt.signal }))
    clearTimeout(timer)

    // These have no body to wait for, and a Response made with one would throw.
    if (!response.body || response.status === 204 || response.status === 304) return { type: "answered", response }
    const body = await response.arrayBuffer()

    return {
      type: "answered",
      response: new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
    }
  } catch (error) {
    return { type: "failed", error }
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener("abort", given)
    window.removeEventListener("online", end)
  }
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }

    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

function online(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      window.removeEventListener("online", done)
      signal.removeEventListener("abort", done)
      resolve()
    }

    window.addEventListener("online", done)
    signal.addEventListener("abort", done, { once: true })
  })
}
