# Local-First Windows Filesystem Storage (Desktop-Only)

On Windows, Sibcut stores **Projects** and **Media Assets** directly on the **Local Filesystem** with no sign-in or cloud dependency. Puter cloud storage, cloud review sharing, and Puter-backed AI services have been removed so desktop users get predictable disk locations, zero browser quota limits, strict main-process media allowlisting, and full offline editing, while preserving the `src/storage/backends.js` storage interface.

## Consequences

- The Electron IPC **Storage Backend** (`desktopBackend`) implements the `src/storage/backends.js` contract (`readJSON`, `writeJSON`, `readBlob`, `writeBlob`, `remove`, `list`) against `%LocalAppData%\Sibcut\Library` and `%LocalAppData%\Sibcut\Cache`, streaming large blobs through chunked IPC streams (`openStream` / `writeStream` / `closeStream` / `abortStream`).
- `memoryBackend` (tests) and `opfsBackend` (browser/dev fallback) share the same contract; `puterBackend` is removed.
- `electron/media-ipc.cjs` enforces a fail-closed `allowedPaths` allowlist populated only by trusted main-process entry points (`pickFiles`, launch args, and project opens via `allowProjectMediaPaths`) and caches ranged-read `FileHandle`s in a bounded LRU pool closed on idle/quit.
