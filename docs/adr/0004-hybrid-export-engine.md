# Hybrid Export Engine (Zero-Copy WebCodecs + Native FFmpeg)

**Sibcut** uses a hybrid **Export Engine** that pairs GPU-direct WebCodecs encoding (via Mediabunny streaming to disk) for fast, universal exports with a bundled native **FFmpeg** sidecar (`ffmpeg.exe`) for pro formats, constant quality (`CRF`/`CQ`), 10-bit color, `ProRes`, `MKV`, and `palettegen` GIFs. Both paths render frames on the GPU via WebGL2 to preserve 100% visual parity with preview effects, retouch, and presenter avatars, and the native FFmpeg path pre-mixes audio to a temporary WAV file before streaming video frames over a single pipe to eliminate dual-pipe deadlocks.

## Considered Options

- **Native FFmpeg dual-pipe only (dropped — formerly ADR-0003)**: Piping raw RGBA frames on `stdin` and PCM audio on a concurrent Windows named pipe caused interleaving deadlocks and high CPU/IPC overhead from synchronous `gl.readPixels` per frame.
- **Pure WebCodecs + Mediabunny only**: Eliminates pipe overhead and memory copies via `VideoFrame(canvas)`, but lacks `CRF`/`CQ` rate control, 10-bit output, `ProRes`, `MKV`, and fine-grained software encoder presets (`libx264`/`libx265`/`libsvtav1`).
- **Custom WebGL2 YUV-packing shaders + PBO `fenceSync`**: Would cut raw pipe bandwidth to FFmpeg, but introduces high maintenance risk across GPU drivers and odd-resolution stride edge cases when WebCodecs already handles the speed-critical GPU path.
