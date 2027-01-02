# VoxForge TTS Engines & Open-Weight Model Guide

VoxForge routes speech synthesis, voice cloning, transcription, and voice activity detection across pure-Rust native engines and optional Python neural sidecars. Every curated model and engine links directly to its official upstream documentation and exposes pros, cons, download size, RAM/VRAM targets, and live compatibility checks in **Model Catalog**, **Hardware & Engines**, and **Voice Lab**.

---

## Core Synthesis Engines (Hardware & Engines / Voice Lab)

| Engine ID | Engine Name | Footprint & Runtime | Min RAM / VRAM | Best For | Pros | Cons | Official Docs |
|---|---|---|---|---|---|---|---|
| `edge-tts` | Microsoft Edge Cloud Relay | `0 MB` local · No Python required (Rust WebSocket) | `128 MB` RAM · CPU Only | Zero-setup instant multilingual speech (Malayalam, Hindi, Arabic, Cantonese, English) | Instant boot, 130+ languages, studio prosody on any laptop | Needs internet; text sent to Microsoft relay under its service terms; first-use acknowledgment gate | [Microsoft Neural TTS Docs](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support?tabs=tts) |
| `piper-tts` | Piper Local Neural ONNX | `~22 MB` CLI + `~60 MB`/voice · No Python required | `512 MB` RAM · CPU Only | Air-gapped offline narration & low-latency CPU voice agents | 100% offline deterministic VITS ONNX; faster than real-time on CPU | Single-speaker preset per weight; no reference cloning | [Piper Official Repository](https://github.com/rhasspy/piper) |
| `kokoro` | Kokoro-82M Neural Engine | `310 MB` + Optional Kokoro Python sidecar (`:8880`) | `2.0 GB` RAM · CPU or Entry GPU | Audiobooks & podcasts needing permissive Apache-2.0 quality | Top naturalness at just 82M params; fast on CPU & 4 GB GPUs | Uses curated voicepacks rather than open reference cloning | [Kokoro-82M Model Card](https://huggingface.co/hexgrad/Kokoro-82M) |
| `qwen3-tts` | VoxForge Studio Engine (legacy ID: `qwen3-tts`) | `0 MB` native Rust · `0.5–4.6 GB` optional PyTorch sidecars (`:9000`) | `1–8 GB` RAM · `4–8 GB` VRAM ideal | Custom reference-cloning via a ready neural sidecar, 130+ locale Edge-TTS synthesis, explicit non-neural Tone Match, and Director controls | Display name is `VoxForge Studio Engine`; the legacy engine ID stays for API/profile compatibility. Cloning fails closed unless a ready, cloning-capable sidecar is reachable; explicit Tone Match opt-in (`allow_tone_match: true`) uses non-neural Edge-TTS + DSP | PyTorch neural sidecars need ~4 GB+ CUDA/MPS VRAM; OmniVoice/F5 weights are CC-BY-NC and require acknowledgment; VoxCPM2 needs an isolated env; IndicF5 uses an opt-in sidecar-owned inline runtime (never mirror Python code) | [OmniVoice Official Page](https://huggingface.co/k2-fsa/OmniVoice) |
| `openai-router` | OpenAI & OpenRouter Cloud Gateway | `0 MB` local (BYO API Key) | `128 MB` RAM · Cloud | Hybrid production fallback & OpenAI commercial voices | Zero local CPU/GPU load | Paid metered API; no local cloning | [OpenAI TTS Docs](https://platform.openai.com/docs/guides/text-to-speech) |
| `mock-tts` | In-Memory Synthesis Test Harness | `0 MB` built-in Rust | `64 MB` RAM | Automated CI & DSP pipeline diagnostics only | Sub-ms deterministic WAV output | Emits 440 Hz test tone, not human speech | [Architecture Docs](architecture.md) |

---

## Curated Downloadable Catalog Models (`GET /v1/catalog/models`)

| Catalog ID | Model Name | Format · Size | Min RAM · Rec VRAM | System Tier Fit | Pros | Cons | Best For | Official Model Card |
|---|---|---|---|---|---|---|---|---|
| `piper-en-lessac-medium` (+6 voices) | Piper ONNX Voices (`en-US`, `en-GB`, `es-ES`, `fr-FR`, `de-DE`) | ONNX · `27–60 MB` | `0.5 GB` · CPU | Every machine (incl. Tier 1 Minimal) | No Python required via native Piper CLI; tiny size; real-time CPU | Preset single speakers only | Offline desktop/embedded assistants | [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices) |
| `kokoro-v0_19` | Kokoro 82M Multilingual ONNX | ONNX · `310 MB` | `2.0 GB` · CPU/GPU | 4 GB+ RAM CPU or entry GPU | Strong Apache-2.0 prosody & multi-voice blending | No reference cloning; needs Kokoro package | Commercial narration & audiobooks | [onnx-community/Kokoro-82M-v1.0-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) |
| `pocket-tts` | PocketTTS Real-Time CPU Voice | Safetensors · `219 MB` (English) + `pocket-tts==4.0.1` sidecar | `1.0 GB` · CPU | CPU-only laptops | Tiny 219 MB CPU-first model; faster-than-real-time preset voices; optional int8 quantization | Non-gated weights have no voice cloning (preset voices only); cloning needs gated `kyutai/pocket-tts` weights + Hugging Face auth; limited European languages | CPU dictation, screen readers, live agents | [kyutai/pocket-tts-without-voice-cloning](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning) |
| `pocket-tts-multilingual` | Pocket TTS Multilingual (`.voxpack` bake) | Safetensors · `438 MB` (3 pinned files) + `pocket-tts==4.0.1` sidecar | `2.0 GB` · CPU | CPU-only / standard tier | Pinned `Thanushttk/pocket-tts-multilingual` release; one baked `.voxpack` reusable on CPU without re-encoding; en-US, hi-IN, mr-IN, kn-IN, ta-IN, te-IN, ml-IN | Pocket clone quality only (not OmniVoice parity); Malayalam weaker; GPU baking and cross-host reuse unverified until measured | Portable `.voxpack` voice packs for CPU hosts | [Thanushttk/pocket-tts-multilingual](https://huggingface.co/Thanushttk/pocket-tts-multilingual) |
| `voxcpm2` | VoxCPM2 Tokenizer-Free Multilingual TTS | Safetensors · `~4.6 GB` + `~377 MB` AudioVAE | `8.0 GB` · `8.0 GB` VRAM | 8 GB+ CUDA workstation | 44.1 kHz tokenizer-free synthesis; high-fidelity multilingual zero-shot cloning; Apache-2.0 | Heavy download; upstream needs Python `>=3.10,<3.13`, PyTorch `>=2.5`, CUDA `>=12.0`; optional isolated env only, not in default pins | Chinese/English cloning on CUDA workstations | [openbmb/VoxCPM2](https://huggingface.co/openbmb/VoxCPM2) |
| `kitten-tts-2` | KittenTTS 2 Lightweight Engine | PyTorch · `510 MB` | `1.0 GB` · CPU | CPU-only or 8 GB laptops | Compact CPU synthesis + tags without CUDA | English-focused; VoxForge sidecar path is synthesis-only (no reference cloning); Stellon Labs license requires acknowledgment | Private CPU English synthesis | [KittenML/kitten-tts-2](https://huggingface.co/KittenML/kitten-tts-2) |
| `canto-tts-nano` | Canto-TTS Nano (HK Cantonese) | ONNX · `421 MB` | `1.0 GB` · CPU | CPU-only machines | ~84% Cantonese tone accuracy + mixed HK English on CPU | Cantonese & English specialized | Offline Hong Kong Cantonese speech | [typangaa/canto-tts-nano](https://huggingface.co/typangaa/canto-tts-nano) |
| `supertonic-3` | Supertonic High-Fidelity Predictor | ONNX · `2 MB` | `1.0 GB` · CPU | Any CPU host | Very fast ONNX duration prediction | Catalog metadata only; no VoxForge sidecar loader is implemented yet (not runnable from VoxForge); component weight only; OpenRail-M terms | Fast ONNX timing pipelines | [Supertone/supertonic](https://huggingface.co/Supertone/supertonic) |
| `chatterbox-turbo` | Chatterbox-Turbo 350M | Safetensors · `1.8 GB` | `4.0 GB` · `4.0 GB` VRAM | GPU >= 4 GB CUDA/MPS | Sub-150ms TTFB, 5s cloning, 19 tags (`[laugh]`, `[sigh]`), MIT license | English-only; slow on pure CPU | Real-time English voice agents | [ResembleAI/chatterbox-turbo](https://huggingface.co/ResembleAI/chatterbox-turbo) |
| `omnivoice-base` | OmniVoice 600+ Multilingual | Safetensors · `2.3 GB` | `4.0 GB` · `4.0 GB` VRAM | GPU >= 4 GB CUDA/MPS | Covers 600+ langs & cross-lingual cloning | CC-BY-NC weights; 2.3 GB size; explicit acknowledgment required; slow on CPU-only hosts | Indic, Arabic, European & global non-commercial cloning | [k2-fsa/OmniVoice](https://huggingface.co/k2-fsa/OmniVoice) |
| `indicf5-indic` | IndicF5 11 Indic Languages (unverified mirror) | Inline F5/Vocos runtime · sidecar | `4.0 GB` · `4.0 GB` VRAM | CPU/GPU sidecar | 11 Indic languages | License **unverified** (community `Aditya02/IndicF5` mirror of gated MIT upstream); sidecar-owned inline runtime never executes mirror Python code; explicit acknowledgment plus `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` required; never auto-selected | Indic narration after verifying terms | [Aditya02/IndicF5](https://huggingface.co/Aditya02/IndicF5) |
| `f5-tts-v1` | F5-TTS v1 Base Flow-Matching | Safetensors · `1.3 GB` | `4.0 GB` · `4.0 GB` VRAM | GPU >= 4 GB CUDA/MPS | Very smooth non-robotic cadence across paragraphs | CC-BY-NC-4.0 weight license; needs CUDA for speed | Research & non-commercial narration | [SWivid/F5-TTS](https://huggingface.co/SWivid/F5-TTS) |
| `indextts-2_5` | IndexTTS 2 Expressive Emotion | PyTorch · `3.3 GB` | `4.0 GB` · `6.0 GB` VRAM | Workstation GPU (6+ GB VRAM) | Top-tier emotion separation & dubbing duration control | Catalog metadata only; no VoxForge sidecar loader is implemented yet (not runnable from VoxForge); no licence declared upstream (gated as unverified); largest 3.3 GB footprint; batch-slow on 4 GB / CPU | Dramatic character acting & film dubbing after verifying terms | [IndexTeam/IndexTTS-2](https://huggingface.co/IndexTeam/IndexTTS-2) |
| `whisper-base` / `whisper-small` / `sherpa-onnx-asr` | Whisper Base · Small · Sherpa Int8 | ONNX · `79` / `336` / `13 MB` | `0.5–2 GB` · CPU | Every machine | Fast offline transcription for clone prep | Small slower on weak CPUs; Sherpa English-only | Reference clip Auto-Transcribe & dictation | [whisper-base](https://huggingface.co/onnx-community/whisper-base) · [whisper-small](https://huggingface.co/onnx-community/whisper-small) · [sherpa-onnx](https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny.en) |
| `silero-vad` | Silero Voice Activity Detector | ONNX · `2 MB` | `256 MB` · CPU | Every machine | 2 MB, <1ms speech/silence segmentation | VAD filter only | Cleaning noisy reference recordings | [snakers4/silero-vad](https://github.com/snakers4/silero-vad) |

---

## License, cloud-service and dependency notes

- **Unsupported catalog entries are metadata only.** `supertonic-3`, `indextts-2_5`, and `chatterbox-multilingual` exist in the curated catalog for inventory/provenance and cannot be run by any VoxForge sidecar backend yet. The `chatterbox` sidecar backend loads Chatterbox-Turbo (`chatterbox.tts_turbo.ChatterboxTurboTTS`) with a base `chatterbox.tts.ChatterboxTTS` fallback, not a 23-language multilingual loader.
- **Edge-TTS is a cloud relay.** VoxForge streams requested text to Microsoft's
  online neural speech service. The UI shows a first-use disclosure before the
  first Edge-TTS synthesis and stores the acknowledgment locally. It is not
  private or offline; choose Piper/Kokoro for local synthesis.
- **Restricted / non-commercial weights are opt-in.** `omnivoice-base` and
  `f5-tts-v1` carry CC-BY-NC weights, `supertonic-3` uses OpenRAIL-M,
  `kitten-tts-2` uses the Stellon Labs Community License, `indextts-2_5`
  declares no licence, and `indicf5-indic` is an unverified community mirror.
  VoxForge requires explicit acknowledgment (UI dialog, API
  `acknowledge_license=true`, MCP `acknowledge_license`, or CLI
  `--acknowledge-license`) before installing, starting, or including them in the
  default max setup plan, and records excluded IDs in `skipped_restricted_ids`.
  The same gate covers `full_cloning` runtime setup (`omnivoice`),
  `indicf5`/`kitten` runtime installs, and sidecar starts (`auto`, `omnivoice`,
  `indicf5`, `f5tts`, `kitten`).
- **Optional Python dependencies are pinned.** Core-neural and cloning profiles
  plus the sidecar launch scripts install exact `==` versions (for example
  `kokoro==0.9.4`, `omnivoice==0.2.1`, `torch==2.6.0`, `transformers==5.3.0`,
  `pocket-tts==4.0.1`) and fail closed on partial/unpinned installs. Sidecar
  model downloads for OmniVoice, Kokoro-82M, KittenTTS, faster-whisper-base, and
  opt-in IndicF5 are pinned to Hugging Face commit SHAs unless overridden via
  `*_REVISION` env vars. **IndicF5** runs a sidecar-owned inline F5/Vocos
  runtime over pinned data files (never executes mirror Python code); it is
  disabled unless `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` is set and is never
  selected by sidecar `auto`. Because
  upstream backends can conflict (Chatterbox pins `transformers==5.2.0`,
  OmniVoice needs `transformers>=5.3.0`), install separate backends in
  isolated environments.
- **Pocket TTS cloning is opt-in via gated upstream weights.** The catalog pins
  the non-gated `kyutai/pocket-tts-without-voice-cloning` English weights and
  exposes only preset voices (`alba`, `cosette`, `marius`, ...). To enable
  reference-audio cloning, accept the upstream terms on Hugging Face, sign in
  locally (`hf auth login`), and install the gated `kyutai/pocket-tts` weights.
  The sidecar detects the loaded model's `has_voice_cloning` capability and
  rejects reference audio with a clear error when the non-gated model is active.
- **VoxCPM2 is an optional isolated backend.** Its package (`voxcpm==2.0.3`)
  and model files are not part of default pinned profiles or installers. Use a
  separate Python 3.10–3.12 environment with CUDA/PyTorch and launch
  `neural_sidecar.py --backend voxcpm`; the Docker/desktop default runtime is
  unchanged and VoxCPM2 is excluded from automatic max-setup plans.

---

## How "System Fit" Works

Every catalog item (`GET /v1/catalog/models`) and engine card calls VoxForge's live hardware profiler (`HardwareProbe::probe()`):
- **Best for Your System (Score 94–96):** Meets or exceeds RAM headroom + CPU SIMD (`AVX2`/`AVX-512`/`NEON`) for CPU/ONNX models, or meets recommended CUDA/MPS VRAM for neural diffusion models.
- **Runs Well / Tight VRAM (Score 76–82):** Compatible RAM and mid-range GPU (e.g., 4 GB GTX 1650 / M-series Mac) — works smoothly with FP16 or short segments.
- **CPU Slow / Batch Only (Score 52):** RAM fits, but CUDA/MPS VRAM is below recommended target; falls back to CPU for offline rendering slower than real-time.
- **Low RAM / GPU Required (Score 15–20):** Host RAM falls under model minimum requirement (`min_ram_mb`).
