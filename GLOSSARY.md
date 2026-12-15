# Sibcut Desktop

Domain language for **Sibcut** (the Video Studio multi-track video editor) and its Windows **Desktop Shell**.

## Language

**Project**:
An editable editing workspace containing one or more **Timelines**, references to **Media Assets**, and metadata, saved as a `.sibcut` file.
_Avoid_: Document, workspace, file

**Timeline**:
An ordered sequence of tracks (base, overlay, text, effect, filter, color, audio) with its own aspect ratio, resolution, and frame rate inside a **Project**.
_Avoid_: Sequence, composition, cut

**Media Asset**:
A source video, audio, or image referenced by file path (or bundled in a **Portable Bundle**) inside a **Project** for use on a **Timeline**.
_Avoid_: Footage, clip, file

**Proxy Media**:
A lightweight 720p copy of a **Media Asset** cached locally for smooth **Timeline** scrubbing, never used in final export.
_Avoid_: Cache copy, preview file

**Storage Backend**:
The persistence adapter that reads and writes **Projects** and **Media Assets** (e.g., **Local Filesystem**, Puter cloud, or browser OPFS).
_Avoid_: Driver, store, provider

**Desktop Shell**:
The Electron host process that provides the native Windows frame, File Explorer integration (`.sibcut` and media associations), **Local Filesystem** access, native **Export Engine** sidecars, and auto-updates around the editor UI.
_Avoid_: Wrapper, container, launcher

**Export Engine**:
The rendering and encoding pipeline that produces final video, audio, GIF, and caption files via GPU-accelerated encoding or the bundled native encoder.
_Avoid_: Exporter, transcoder, encoder

**Portable Bundle**:
A self-contained `.zip` archive containing a **Project** and copies of all its **Media Assets** for backup or transfer between machines.
_Avoid_: Exported project, archive

**Cutout**:
Automatic foreground extraction on a **Media Asset** that isolates a person from the background using a continuous **Alpha Matte**, optionally refined by user brush strokes.
_Avoid_: Green screen, chroma key, mask

**Alpha Matte**:
A high-resolution, continuous per-pixel opacity map (`0` to `1`) representing foreground membership for **Cutout**, retouching, body effects, and selective color grading.
_Avoid_: Binary mask, confidence blob

**Steadiness**:
Temporal boundary stabilization applied across consecutive frames of an **Alpha Matte** to suppress edge shimmer on static subjects while preserving sharp fast motion.
_Avoid_: Temporal blur, ghosting, smoothing factor
