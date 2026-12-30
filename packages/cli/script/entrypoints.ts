// The executable's entrypoints and the folder they are named from. Each worker has to lie next to index.js and the shared
// chunks, where `new URL("./<worker>.js", import.meta.url)` looks for it: without `root`, Bun 1.4.4 puts nine or more
// entrypoints of one folder into a folder of that name, and no worker starts.
export const entrypoints = {
  entrypoints: [
    "./src/index.ts",
    "./src/photon-worker.ts",
    "./src/database-worker.ts",
    "./src/media-worker.ts",
    "./src/archive-worker.ts",
    "./src/store-worker.ts",
    "./src/stats-worker.ts",
    "./src/env-worker.ts",
    "./src/claude-folder-worker.ts",
  ],
  root: "./src",
}
