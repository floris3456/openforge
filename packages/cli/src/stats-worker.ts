// A compile entrypoint of its own: it lands next to index.js and the shared chunks in the executable, where StatsThread
// resolves "./stats-worker.js".
import "../../core/src/session/stats-worker"
