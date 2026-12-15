# Audio Continuity and Motion-Gated Matte Steadiness

**Sibcut** keeps live **Timeline** audio continuous by driving media-element drift checks from the unquantized playback clock, eliminating playback-rate micro-nudging on steady-speed clips, aligning paused audio tightly on scrub completion, and never pausing audio mid-playback for transient **Alpha Matte** or video frame misses (holding the last coherent visual frame instead). For **Cutout**, **Steadiness** uses full-range `0–100` scaling with a `3×3` spatial-neighborhood motion-energy gate so static boundaries lock without boiling while coherent local motion passes through immediately without ghost trails.

## Considered Options

- **Tight 45 ms re-seek + playback-rate micro-nudging on quantized ticks (rejected)**: Frame-quantized ticks injected ~33 ms sawtooth drift into audio checks, triggering async `el.play()`/`seek()` re-seek loops and WSOLA pitch-preserver re-buffering glitches on every hiccup.
- **Mid-playback `buffering` pause when matte inference lags (rejected)**: Pausing `MediaPool` mid-playback whenever **Cutout** fell a frame behind caused audible dropouts and repeated syllables.
- **Pixel-only EMA with 0.25x scaling and hard `|d| > 0.2` bypass (rejected)**: Quartering the slider weakened stabilization, while isolated-pixel thresholding bypassed stabilization on noisy static edges and smeared soft moving hands.
