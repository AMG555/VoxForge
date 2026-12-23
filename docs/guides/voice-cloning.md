# Voice Cloning Guide

Clone an authorized voice from a short reference audio clip using VoxForge's reference-conditioned voice cloning pipeline. Neural cloning requires a ready, cloning-capable sidecar; without one, clone requests fail closed unless you explicitly opt in to non-neural Tone Match (`allow_tone_match: true`, Edge-TTS + DSP heuristics).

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
- Restricted sidecar backends require explicit `acknowledge_license` before start; without a ready neural sidecar, add `allow_tone_match: true` for non-neural Edge-TTS + DSP Tone Match.

---

## 3. Refine & Manage Profiles

- **Refine**: Add more clean samples via `POST /v1/voices/profiles/{id}/refine` (MCP: `refine_voice`) to improve acoustic-feature stability. Neural refinement requires a ready sidecar; Tone Match profiles stay on the explicit non-neural path.
- **Compare**: `POST /v1/voices/profiles/compare`
- **Blend**: `POST /v1/voices/profiles/blend`
- **Verify**: `POST /v1/voices/verify`

---

## 4. Portable `.voxpersona` Bundles

Export a self-contained `.voxpersona` bundle (metadata, 512-D handcrafted acoustic feature vector, prosody defaults, reference audio) to move voices between machines:

- **Export**: `GET /v1/voices/profiles/{id}/export` (MCP: `export_voice_profile`)
- **Import**: `POST /v1/voices/import` (MCP: `import_voice_profile`)

---

## 5. Neural Sidecar vs. Rust Core

1. If a ready, cloning-capable Python neural sidecar (`scripts/neural_sidecar.py`) is running, VoxForge uses it for neural cloning and returns early on a valid WAV.
2. Without a ready sidecar, clone requests fail closed (no silent downgrade). Only when you explicitly opt in with `allow_tone_match: true` does the Rust core execute the non-neural Tone Match chain: prosody transfer → `VocalTractResonator` 4-band formant morph → `HarmonicWarmth` → micro-tremor → de-esser → phrase leveler → `BrickwallLimiter` → mastering → breath → EBU R128 LUFS normalization. Tone Match uses the Edge-TTS cloud relay for base synthesis.
