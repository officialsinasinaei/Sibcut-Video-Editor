# Local-First Windows Filesystem Storage with Optional Puter Cloud

On Windows, Video Studio stores **Projects** and **Media Assets** directly on the **Local Filesystem** by default with no sign-in required, treating Puter cloud storage as an optional sign-in feature. We chose this over Puter-first or browser-OPFS-only storage so desktop users get predictable disk locations, zero browser quota limits, and full offline editing, while preserving the existing `backends.js` storage interface.

## Consequences

- A new Electron IPC **Storage Backend** must implement the `src/storage/backends.js` contract (`readJSON`, `writeJSON`, `readBlob`, `writeBlob`, `remove`, `list`) against the Windows filesystem.
- Cloud backup, review sharing, and Puter AI features remain gated behind an optional Puter sign-in.
