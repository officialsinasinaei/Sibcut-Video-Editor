# Native FFmpeg Export Engine for Sibcut Desktop

On Windows, **Sibcut** replaces the browser's WebCodecs + Mediabunny export path with a new **Export Engine** backed by a bundled native **FFmpeg** binary (`ffmpeg.exe`). The compositor still renders frames on the GPU via WebGL2 (preserving 100% visual parity with preview effects, retouch, and avatars) and pipes raw frames + WASM-mixed PCM audio to `ffmpeg.exe` for hardware-accelerated encoding (`NVENC`, `AMF`, `QSV`), giving desktop users broader codec/container support and reliable encoder control at the cost of a larger installer and an IPC/pipe sidecar pipeline.

## Considered Options

- **WebCodecs + Mediabunny only**: Zero extra binary size and already implemented, but lacks full Windows hardware encoder control (`NVENC`, `AMF`, `QSV`) and pro format flexibility.
- **Pure FFmpeg `filter_complex`**: Would bypass WebGL2, losing Sibcut's 92 GLSL effects, 56 transitions, 48 filters, retouch, and presenter avatars.
