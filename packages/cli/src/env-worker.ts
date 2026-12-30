// A compile entrypoint of its own: it lands next to index.js and the shared chunks in the executable, where EnvThread
// resolves "./env-worker.js".
import "../../core/src/pacer/env-worker"
