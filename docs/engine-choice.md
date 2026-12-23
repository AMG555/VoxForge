# Choosing an Engine

VoxForge supports multiple TTS and voice-cloning engines so you can trade off latency, offline operation, hardware footprint, and voice fidelity.

---

## Engine Comparison

| Engine / model ID | Mode | Voice Cloning | Best For | Python Required |
|---|---|---|---|---|
| `edge-tts` | Online Neural | No | Lowest-setup, 130+ BCP-47 locales, fast synthesis | No |
| `kokoro` / `kokoro-v0_19` | Local Neural / ONNX + optional sidecar | No (curated voices) | High-quality local English/multilingual synthesis | Optional (sidecar) |
| `piper-tts` / `piper-en-lessac-medium` | Local ONNX (native Piper C++ or Python) | No (preset voices) | Ultra-fast, lightweight offline CPU synthesis | No (optional for Python path) |
| `pocket-tts` | CPU-first neural sidecar | Preset only with non-gated weights; **yes** with gated weights + HF auth | Fast CPU-only synthesis on low-RAM laptops | Yes (`pocket-tts==4.0.1`) |
| `qwen3-tts` | VoxForge Studio Engine (local Rust + optional neural sidecar) | **Yes**, only with a ready cloning-capable neural sidecar; explicit non-neural Tone Match opt-in otherwise | Reference-conditioned neural cloning via sidecar, cross-lingual DSP Tone Match (opt-in), expressive instruct | No Python for core synthesis; optional sidecar required for neural cloning |
| `voxcpm2` | Optional isolated neural sidecar | **Yes** | High-fidelity 44.1 kHz multilingual cloning on 8 GB+ CUDA GPUs | Yes (isolated Python 3.10–3.12 + CUDA) |
| `auto` | Router | Auto | SLA policy routing via `VoiceRouter` | Depends on target |

VRAM, speed, cloning, and license details for every engine and catalog model are
summarized in the [README engine comparison matrix](../README.md#engine-comparison-matrix)
and [TTS Engines & Models](./tts-engines.md).

---

## Language & Script Resolution

For `qwen3-tts` cloning, `resolve_cross_lingual_base_voice()` resolves the target voice in strict priority order:

1. **Script detection short-circuits** (`detect_script_lang`) — 23 non-Latin scripts automatically override `profile_lang`.
2. **Exact BCP-47 match** in `EDGE_TTS_LANG_TABLE` (130+ locales, e.g. `en-GB`, `ml-IN`).
3. **Language-prefix match** (e.g. `de` → first `de-*` row).
4. **English fallback** (`en-US-GuyNeural` / `en-US-AriaNeural`).

> **Note:** Malayalam-prefixed text containing ASCII letters routes to Indian-English voices (`en-IN-*`) to avoid Edge-TTS glitches on Latin input.

For deeper architecture details, see [tts-engines.md](./tts-engines.md) and [voice-cloning.md](./voice-cloning.md).
