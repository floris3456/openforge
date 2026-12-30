import { parentPort } from "node:worker_threads"
import type { Limits } from "../image.js"
import { PhotonCut } from "./photon-cut.js"
import { PhotonNormalize } from "./photon-normalize.js"

export type Request =
  | { readonly _tag: "Normalize"; readonly content: PhotonNormalize.Content; readonly limits: Readonly<Limits> }
  | { readonly _tag: "Cut"; readonly cut: PhotonCut.Job }
export type Reply =
  | { readonly _tag: "Ready" }
  | { readonly _tag: "Done"; readonly result: PhotonNormalize.Result }
  | { readonly _tag: "Cut"; readonly drawn: PhotonCut.Drawn }
  | { readonly _tag: "Failed"; readonly name: string; readonly message: string }

const port = parentPort
if (port) {
  // A photon load failure throws out of the worker before Ready, so the server
  // falls back to resizing in-process. A throw while resizing (a wasm panic
  // leaves the instance unusable) is left uncaught so it kills the worker
  // instead of serving later requests from a poisoned heap.
  void PhotonNormalize.load().then((photon) => {
    // openforge: a cut's failure goes back whole, so it reads as it did in-process; the server then ends this worker.
    const cut = (job: PhotonCut.Job) => {
      try {
        const drawn = PhotonCut.cut(photon, job)
        port.postMessage({ _tag: "Cut", drawn } satisfies Reply, [drawn.bytes.buffer])
      } catch (cause) {
        // Its parts, as a copied wasm error loses its name.
        const error = cause instanceof Error ? cause : new Error(String(cause))
        port.postMessage({ _tag: "Failed", name: error.name, message: error.message } satisfies Reply)
      }
    }
    port.on("message", (request: Request) => {
      if (request._tag === "Cut") return cut(request.cut)
      port.postMessage({
        _tag: "Done",
        result: PhotonNormalize.normalize(photon, request.content, request.limits),
      } satisfies Reply)
    })
    port.postMessage({ _tag: "Ready" } satisfies Reply)
  })
}
