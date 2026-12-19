// A compile entrypoint of its own: it lands next to index.js and the shared chunks in the executable, where StoreThread
// resolves "./store-worker.js".
import "../../core/src/database/store-worker"
