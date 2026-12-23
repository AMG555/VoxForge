# Dubbing & Multi-Speaker Scripts Guide

Produce multi-speaker dialogue, dub scripts across languages, and perform neural speech-to-speech voice conversion.

---

## 1. Multi-Speaker Script Dubbing

Send a structured multi-speaker script to `POST /v1/audio/dub` assigning a voice ID or cloned profile to each character line. VoxForge synthesizes each turn and assembles the mastered output.

---

## 2. Speech-to-Speech (Voice Conversion)

Transform an existing recording into a different target voice while preserving timing and delivery:

- `POST /v1/audio/speech-to-speech`
- `POST /v1/audio/voice-conversion` (alias)
- MCP tool: `speech_to_speech`

Responses include `x-voxforge-backend` for both standard target voices and cloned profiles, plus `x-voxforge-target-voice`, `x-voxforge-language`, `x-voxforge-source-duration-sec`, and sidecar `x-voxforge-device` / `x-voxforge-warnings` headers when reported.

---

## 3. Refine Text Before Synthesis

Clean verbal fillers and artifacts before dubbing using `POST /v1/audio/refine` (MCP: `refine_text`).

---

## 4. Custom Pronunciation

Fix brand names, acronyms, and domain terms via `/v1/pronunciation/dictionary` before running dubbing batches. See [Pronunciation API Reference](../api-reference/pronunciation.md).
