# Choosing an Engine

VoxForge supports multiple TTS and voice-cloning engines so you can trade off latency, offline operation, hardware footprint, and voice fidelity.

---

## Engine Comparison

| Engine ID | Mode | Voice Cloning | Best For | Python Required |
|---|---|---|---|---|
| `edge-tts` | Online Neural | No | Lowest-setup, 130+ BCP-47 locales, fast synthesis | No |
| `kokoro-82m` | Local Neural | No | High-quality local English/multilingual synthesis | Optional / ONNX |
| `piper` | Local ONNX | No | Ultra-fast, lightweight offline CPU synthesis | No |
| `qwen3-tts` | Local Hybrid / Sidecar | **Yes** | Zero-shot cloning, cross-lingual DSP chain, expressive instruct | No (optional sidecar for higher fidelity) |
| `auto` | Router | Auto | SLA policy routing via `VoiceRouter` | Depends on target |

---

## Language & Script Resolution

For `qwen3-tts` cloning, `resolve_cross_lingual_base_voice()` resolves the target voice in strict priority order:

1. **Script detection short-circuits** (`detect_script_lang`) — 23 non-Latin scripts automatically override `profile_lang`.
2. **Exact BCP-47 match** in `EDGE_TTS_LANG_TABLE` (130+ locales, e.g. `en-GB`, `ml-IN`).
3. **Language-prefix match** (e.g. `de` → first `de-*` row).
4. **English fallback** (`en-US-GuyNeural` / `en-US-AriaNeural`).

> **Note:** Malayalam-prefixed text containing ASCII letters routes to Indian-English voices (`en-IN-*`) to avoid Edge-TTS glitches on Latin input.

For deeper architecture details, see [tts-engines.md](./tts-engines.md) and [voice-cloning.md](./voice-cloning.md).
