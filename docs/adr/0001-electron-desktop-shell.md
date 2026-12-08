# Use Electron as the Windows Desktop Shell

We chose **Electron** over Tauri 2 and Edge/Chrome PWA to package Video Studio as a Windows desktop app. Because Video Studio relies heavily on WebCodecs hardware encoding/decoding, WebGL2 shaders, ES-module Web Workers, and MediaPipe WASM, bundling a fixed Chromium runtime in Electron guarantees identical media and GPU behavior across all Windows 10/11 machines, while providing mature Node.js/IPC hooks for Explorer integration and NSIS auto-updates.

## Considered Options

- **Tauri 2 (WebView2 + Rust)**: Much smaller installer (~10–15 MB vs. ~120 MB), but WebCodecs/GPU behavior varies with the user's system Edge WebView2 version.
- **PWA (Edge/Chrome)**: Zero-install, but lacks native Explorer file associations, real local-folder project management, and desktop-grade UX.
