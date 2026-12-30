// A compile entrypoint of its own: it lands next to index.js and the shared chunks in the executable, where MediaArchive
// resolves "./archive-worker.js".
import "../../core/src/media/archive-worker"
