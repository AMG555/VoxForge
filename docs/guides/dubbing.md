# Dubbing & Multi-Speaker Scripts Guide

Produce multi-speaker dialogue, dub scripts across languages, and perform neural speech-to-speech voice conversion.

---

## 1. Multi-Speaker Script Dubbing

Send a structured multi-speaker script to `POST /v1/audio/dub` assigning a voice ID or cloned profile to each character line. VoxForge synthesizes each turn and assembles the mastered output.

---

## 2. Speech-to-Speech (Voice Conversion)

Transcribe an existing recording and re-voice the text in a different target voice. Source content and language are carried over; original pauses, breaths, and exact timing are not preserved (optional `preserve_tempo` estimates a playback speed from source duration, and `speed` scales it):

- `POST /v1/audio/speech-to-speech`
- `POST /v1/audio/voice-conversion` (alias)
- MCP tool: `speech_to_speech`

Accepted source audio: WAV, MP3, OGG/Vorbis, FLAC, M4A/AAC (or legacy raw 16-bit PCM at 16 kHz on the REST endpoint). WebM/Opus is rejected by the server decoder — the Studio Voice Changer normalizes microphone recordings and browser-decodable files to WAV before upload. Transcription uses the neural sidecar first when no explicit `asr_model` is requested; otherwise the configured ASR registry engine (`whisper-base` fails closed when no sidecar/Whisper endpoint is available — request `asr_model: "mock-asr"` only for plumbing tests).

Responses include `x-voxforge-backend` for both standard target voices and cloned profiles, plus `x-voxforge-target-voice`, `x-voxforge-language`, `x-voxforge-source-duration-sec`, and sidecar `x-voxforge-device` / `x-voxforge-warnings` headers when reported.

---

## 3. Refine Text Before Synthesis

Clean verbal fillers and artifacts before dubbing using `POST /v1/audio/refine` (MCP: `refine_text`).

---

## 4. Custom Pronunciation

Fix brand names, acronyms, and domain terms via `/v1/pronunciation/dictionary` before running dubbing batches. See [Pronunciation API Reference](../api-reference/pronunciation.md).
