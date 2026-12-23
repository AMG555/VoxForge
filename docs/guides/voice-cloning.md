# Voice Cloning Guide

Clone any authorized voice from a short reference audio clip using VoxForge's zero-shot voice cloning pipeline.

> For deep DSP and acoustic internals, see the technical reference: [docs/voice-cloning.md](../voice-cloning.md).

---

## 1. Prepare Reference Audio

- **Format**: WAV, MP3, OGG, FLAC, or M4A.
- **Quality**: Clean speech, minimal background noise, 10–30 seconds recommended.
- Check signal quality before cloning via `POST /v1/audio/check` or `POST /v1/voices/assess`.
- Optional **Auto-Clean** (`POST /v1/voices/clean`, or the Auto-Clean button after
  uploading a clip in the Voice Lab clone dialog) applies an 80 Hz high-pass
  filter, trims head/tail silence with padding, and normalizes the peak with a
  bounded boost. It is preview-only and non-destructive: **Apply** swaps the
  reference to the cleaned WAV, and **Restore original** brings back the
  byte-identical original clip. The original file is never overwritten.

---

## 2. Create a Cloned Profile

Call `POST /v1/voices/clone` or use the Voice Lab UI (or MCP tool `clone_voice`):

- Provide a display `name` and reference audio (upload, base64, path, or URL via `POST /v1/voices/fetch-url`).
- Optionally supply `reference_transcript` for higher alignment accuracy (auto-transcribed via sidecar when omitted).
- Set `language` (e.g. `en-US`, `ml-IN`, or `AUTO`).

---

## 3. Refine & Manage Profiles

- **Refine**: Add more clean samples via `POST /v1/voices/profiles/{id}/refine` (MCP: `refine_voice`) to improve speaker embedding stability.
- **Compare**: `POST /v1/voices/profiles/compare`
- **Blend**: `POST /v1/voices/profiles/blend`
- **Verify**: `POST /v1/voices/verify`

---

## 4. Portable `.voxpersona` Bundles

Export a self-contained `.voxpersona` bundle (metadata, 512-D embedding, prosody defaults, reference audio) to move voices between machines:

- **Export**: `GET /v1/voices/profiles/{id}/export` (MCP: `export_voice_profile`)
- **Import**: `POST /v1/voices/import` (MCP: `import_voice_profile`)

---

## 5. Neural Sidecar vs. Rust Core

1. If the optional Python neural sidecar (`scripts/neural_sidecar.py`) is running, VoxForge uses it for neural cloning and returns early on valid WAV.
2. Otherwise, the Rust core executes its full DSP chain: prosody transfer → `VocalTractResonator` 4-band formant morph → `HarmonicWarmth` → micro-tremor → de-esser → phrase leveler → `BrickwallLimiter` → mastering → breath → EBU R128 LUFS normalization.
