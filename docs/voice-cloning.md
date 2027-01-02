# Voice Cloning — VoxForge

> **Reference-Conditioned Voice Cloning**  
> VoxForge uses a fail-closed cloning pipeline: reference analysis extracts a 512-D
> handcrafted acoustic feature vector (not a learned neural embedding), and synthesis
> requires a ready, cloning-capable [Neural Sidecar](#neural-sidecar). Explicit
> non-neural Tone Match (`allow_tone_match: true`) opts into Edge-TTS + DSP heuristics
> only; there is no silent fallback.

---

## Table of Contents

1. [How Voice Cloning Works](#how-voice-cloning-works)
2. [Quick Start — REST API](#quick-start)
3. [Reference Audio Requirements](#reference-audio-requirements)
4. [Multi-Sample Aggregation](#multi-sample-aggregation)
5. [Language Support (130+ languages)](#language-support)
6. [Neural Sidecar — Reference-Conditioned Cloning](#neural-sidecar)
7. [Exporting & Importing Voice Profiles](#exporting--importing-voice-profiles)
8. [Speaker Verification & Comparison](#speaker-verification--comparison)
9. [DSP Tone Match Quality Chain](#dsp-tone-match-quality-chain)
10. [FAQ](#faq)

---

## How Voice Cloning Works

```mermaid
flowchart LR
    REF["Reference Audio\n(5–30s WAV)"] --> TRIM["Silence Trimmer\n70Hz HPF • RMS Norm"]
    TRIM --> EMB["512-D Handcrafted Acoustic\nFeature Extractor\n(F0 parabolic interp • formants\nHNR • shimmer • cepstra — not learned)"]
    EMB --> CENTROID["Outlier-Filtered\nL2 Centroid\n(2σ rejection)"]
    CENTROID --> PROFILE[("VoiceProfile\n.json / .voxpersona")]

    PROFILE --> SYNTH["synthesize_cloned()"]
    TEXT["Synthesis Text"] --> SYNTH
    SYNTH --> BASE["Base Voice\n(Edge-TTS, language-matched)"]
    BASE --> FORMANT["Formant Morph\nVocalTractResonator 4-band"]
    FORMANT --> TREMOR["Jitter & Shimmer\nHumanMicroTremor"]
    TREMOR --> MASTER["Broadcast Mastering\nEQ • Compress • De-ess • Limit"]
    MASTER --> WAV["Output WAV\n24kHz 16-bit"]

    SIDECAR["Optional Neural Sidecar\n(OmniVoice / Chatterbox / F5 / CosyVoice / VoxCPM)"]
    SIDECAR -.->|"ready + cloning-capable"| SYNTH
```

**Without a neural sidecar** (default): cloning **fails closed** for new
requests. Reference analysis still extracts a 512-D handcrafted acoustic feature
vector (not a learned neural embedding), but synthesis is not silently
downgraded. Pass `"allow_tone_match": true` (CLI `--tone-match`, MCP
`allow_tone_match`) to opt in explicitly to non-neural Tone Match: VoxForge
extracts acoustic features and bends an Edge-TTS base voice to approximate the
speaker's pitch, formants, jitter, shimmer, and timbre. Tone Match is **not
neural cloning** and sends synthesis text to Microsoft's Edge-TTS cloud relay.

**With a neural sidecar**: a ready, cloning-capable local sidecar must be
reachable. The raw reference audio and text are forwarded to a local neural
model (for example OmniVoice, Chatterbox-Turbo, F5-TTS, CosyVoice, gated Pocket TTS, or optional isolated VoxCPM2).
The model performs reference-conditioned speaker transfer. GPU recommended
(CUDA/MPS), with CPU fallback where supported. Profiles previously created in
explicit Tone Match mode keep their `cloning_mode=tone-match` metadata and can
be refined/synthesized without a neural sidecar.

---

## Quick Start

### 1. Clone a voice

```bash
curl -X POST http://localhost:8080/v1/voices/clone \
  -H "Content-Type: application/json" \
  -d '{
    "name": "My Speaker",
    "engine_id": "qwen3-tts",
    "language": "en-US",
    "reference_audio_base64": "<base64-WAV>",
    "reference_transcript": "The quick brown fox jumps over the lazy dog."
  }'
```

Response includes a `profile_id` (e.g. `qwen3-cloned-<uuid>`). Without a ready
neural sidecar this returns HTTP 503 unless you explicitly opt in to non-neural
Tone Match by adding `"allow_tone_match": true`.

### 2. Synthesize with the cloned voice

```bash
curl -X POST http://localhost:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen3-tts",
    "voice": "qwen3-cloned-<uuid>",
    "input": "Hello, this is my cloned voice speaking."
  }' \
  --output cloned.wav
```

### 3. Assess your reference audio quality first (recommended)

```bash
curl -X POST http://localhost:8080/v1/voices/assess \
  -H "Content-Type: application/json" \
  -d '{"audio_base64": "<base64-WAV>"}'
```

Returns `clarity_rating`, SNR estimate, clipping detection, and improvement recommendations.

---

## Reference Audio Requirements

| Property | Minimum | Optimal |
|---|---|---|
| Duration | 3 seconds | 10–20 seconds |
| Sample rate | 16 kHz | 24 kHz or 48 kHz |
| Format | WAV (PCM 16-bit) | WAV 24kHz 16-bit mono |
| SNR | 10 dB | ≥ 25 dB (studio quality) |
| Content | Continuous speech | Natural spoken sentences |
| Clipping | Allowed (minor) | None |

**Tips for best results:**
- Record in a quiet room; room noise is the #1 quality killer.
- Keep the speaker close to the microphone (20–40 cm).
- Avoid music, reverb, and background voices in the reference clip.
- **Background music is not removed by default.** The raw reference is saved in the profile and used as-is. On neural sidecar synthesis you can opt in to Demucs vocal isolation with `isolate_vocals: true` (requires Demucs installed; otherwise the response carries a warning and the raw clip is used). The local DSP path never runs Demucs and warns when `isolate_vocals` is requested.
- For cross-lingual synthesis, include a few seconds in the target language if possible.

---

## Multi-Sample Aggregation

Pass up to **7 additional reference clips** to build a more robust handcrafted acoustic feature centroid:

```bash
curl -X POST http://localhost:8080/v1/voices/clone \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Narrator — Aggregated",
    "engine_id": "qwen3-tts",
    "language": "en-US",
    "reference_audio_base64": "<clip1-base64>",
    "additional_reference_audio_base64": [
      "<clip2-base64>",
      "<clip3-base64>",
      "<clip4-base64>"
    ]
  }'
```

**How aggregation works:**

1. Each clip is independently analyzed into a 512-D handcrafted acoustic feature vector (not a learned neural embedding).
2. 48 kHz inputs are automatically decimated to 24 kHz before extraction.
3. A preliminary L2 centroid is computed across all feature vectors.
4. Any feature vector whose cosine distance from the centroid exceeds **2σ** is rejected
   (outlier rejection — protects against background noise contaminating the profile).
5. The final centroid of remaining feature vectors is L2-normalized and stored.

The response includes:
- `sample_count` — how many clips were used.
- `intra_sample_similarity` — pairwise cosine similarity; near 1.0 means consistent
  reference samples; near 0.5 means inconsistent (consider re-recording).

**Incremental refinement** (add samples to an existing profile):

```bash
curl -X POST http://localhost:8080/v1/voices/profiles/<id>/refine \
  -H "Content-Type: application/json" \
  -d '{"audio_base64": "<new-clip-base64>"}'
```

---

## Language Support

VoxForge routes to a base voice for **130+ BCP-47 locales** (the built-in Edge-TTS voice
table), chosen by:
1. **Explicit request language** — `language` on synthesis always wins.
2. **Unicode script detection** — detects the script of the synthesis text directly (23 scripts) and overrides a mismatched profile language.
3. **Latin-script text language detection** — for cloned profiles, confidently detected Latin-script text (e.g. German or French) overrides a mismatched profile language; matching regional variants and short/ambiguous snippets keep the profile tag.
4. **BCP-47 profile tag** — uses the `language` field set at clone time.

The table below lists the most common locales; it is a subset of the full table.

| Language | BCP-47 | Script Detection | Male Voice | Female Voice |
|---|---|---|---|---|
| English (US) | `en-US` | Latin (default) | GuyNeural | AriaNeural |
| English (UK) | `en-GB` | Latin + profile | RyanNeural | SoniaNeural |
| Malayalam | `ml-IN` | U+0D00–0D7F | MidhunNeural | SobhanaNeural |
| Hindi | `hi-IN` | U+0900–097F | MadhurNeural | SwaraNeural |
| Tamil | `ta-IN` | U+0B80–0BFF | ValluvarNeural | PallaviNeural |
| Telugu | `te-IN` | U+0C00–0C7F | MohanNeural | ShrutiNeural |
| Kannada | `kn-IN` | U+0C80–0CFF | GaganNeural | SapnaNeural |
| Bengali | `bn-IN` | U+0980–09FF | BashkarNeural | TanishaaNeural |
| Gujarati | `gu-IN` | U+0A80–0AFF | NiranjanNeural | DhwaniNeural |
| Punjabi | `pa-IN` | U+0A00–0A7F | OjasNeural | VaaniNeural |
| Japanese | `ja-JP` | U+3040–30FF | — | NanamiNeural |
| Chinese | `zh-CN` | U+4E00–9FFF | — | XiaoxiaoNeural |
| Korean | `ko-KR` | U+AC00–D7A3 | InJoonNeural | SunHiNeural |
| Arabic | `ar-SA` | U+0600–06FF | HamedNeural | ZariyahNeural |
| German | `de-DE` | profile tag | ConradNeural | KatjaNeural |
| French | `fr-FR` | profile tag | HenriNeural | DeniseNeural |
| Spanish | `es-ES` | profile tag | AlvaroNeural | ElviraNeural |
| Portuguese | `pt-BR` | profile tag | AntonioNeural | FranciscaNeural |
| Italian | `it-IT` | profile tag | DiegoNeural | ElsaNeural |
| Dutch | `nl-NL` | profile tag | MaartenNeural | FennaNeural |
| Swedish | `sv-SE` | profile tag | MattiasNeural | SofieNeural |
| Polish | `pl-PL` | profile tag | MarekNeural | ZofiaNeural |
| Russian | `ru-RU` | profile tag | DmitryNeural | SvetlanaNeural |
| Turkish | `tr-TR` | profile tag | AhmetNeural | EmelNeural |
| Urdu/Marathi/Other | varies | Devanagari/profile | — | — |

> **Neural Sidecar note**: coverage depends on the active backend — OmniVoice
> advertises 646 languages, CosyVoice 3/2 and Chatterbox cover multilingual
> subsets, F5-TTS covers English, Chinese, and common European languages, and
> Pocket TTS is English-focused. When the sidecar is active, it handles language
> routing internally.

---

## Neural Sidecar — Reference-Conditioned Cloning & 646 Languages

The optional Neural Sidecar provides **reference-conditioned neural cloning
with up to 646 languages** when a local backend is installed and ready:

### Supported Neural Backends

| Backend | Quality | GPU Required | Languages | Key Advantage |
|---|---|---|---|---|
| **OmniVoice** (`k2-fsa/OmniVoice`) | ⭐⭐⭐⭐⭐ | Recommended (CUDA/MPS) | **646 languages** (581k hrs) | Massive multilingual reference cloning — **CC-BY-NC weights**, explicit acknowledgment required |
| **CosyVoice 3 / CosyVoice 2** (`Fun-CosyVoice3-0.5B`) | ⭐⭐⭐⭐⭐ | Recommended (CUDA/MPS) | Multilingual (varies by release) | Voice cloning and cross-lingual transfer |
| **Chatterbox-Turbo / Chatterbox** | ⭐⭐⭐⭐ | Recommended (CUDA/MPS) | EN-focused (Turbo / `ChatterboxTTS`; no 23-language multilingual loader) | Expressive reference cloning with inline tags such as `[laugh]` and `[sigh]` |
| **F5-TTS** | ⭐⭐⭐⭐⭐ | Recommended | EN, ZH, multilingual | Fast flow-matching with high audio fidelity — **CC-BY-NC-4.0 weights**, explicit acknowledgment required |
| **Pocket TTS** (`pocket-tts==4.0.1`) | ⭐⭐⭐ | No (CPU-first) | English-focused | Non-gated weights provide preset voices only; reference cloning requires gated `kyutai/pocket-tts` weights and Hugging Face auth |
| **VoxCPM2** (optional isolated env) | ⭐⭐⭐⭐⭐ | CUDA 12+ recommended | EN, ZH, multilingual | 44.1 kHz tokenizer-free synthesis — Apache-2.0; not part of default pins |
| **IndicF5** | ⭐⭐⭐ | CPU/GPU | 11 Indic languages | Disabled by default (unverified `Aditya02/IndicF5` mirror); runs sidecar-owned inline F5/Vocos runtime over pinned data files (no mirror Python code); requires acknowledgment and `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1`; never auto-selected |
| **Kokoro-82M** | ⭐⭐⭐⭐ | No (CPU OK) | EN, FR, JA, KO, ZH, PT, ES, IT, HI | Synthesis-only sidecar backend with curated voicepacks; **not cloning-capable** in VoxForge |
| **KittenTTS 2** | ⭐⭐⭐ | No (CPU OK) | EN-focused | Synthesis-only sidecar path in VoxForge; restricted Stellon Labs license, explicit acknowledgment required; **not reference cloning** |
| **Canto-TTS Nano** | ⭐⭐⭐ | No (CPU OK) | HK Cantonese / mixed English | Synthesis-only sidecar path in VoxForge; Apache-2.0; **not reference cloning** |

Restricted or unverified backends require explicit acknowledgment before
starting (UI consent dialog, API `acknowledge_license=true`, or MCP
`acknowledge_license`). VoxForge does not bundle these weights. Sidecar model
downloads for OmniVoice, Kokoro-82M, KittenTTS, faster-whisper-base, and opt-in
IndicF5 are pinned to upstream commit SHAs unless deliberately overridden via
`OMNIVOICE_REVISION`, `KOKORO_REVISION`, `KITTEN_REVISION`,
`VOXFORGE_WHISPER_REVISION`, or `INDICF5_REVISION`. IndicF5 also pins its Vocos
decoder to `charactr/vocos-mel-24khz@0feb3fdd929bcd6649e0e7c5a688cf7dd012ef21`
and verifies SHA-256 digests before loading. Other backends
(Chatterbox, CosyVoice, F5-TTS, Pocket TTS, VoxCPM2) rely on upstream package
defaults or explicit local paths/env vars (`COSYVOICE_MODEL_DIR`,
`F5TTS_MODEL`, `VOXCPM_MODEL`).

### Automatic Whisper ASR Reference Transcriber

Diffusion models (OmniVoice, CosyVoice, F5-TTS, IndicF5) require aligned transcript text from the reference clip to condition speaker timbre without slurring or hallucinating.
The sidecar automatically invokes local Whisper (`faster-whisper` or PyTorch `whisper`) to transcribe reference audio if the user does not provide text.

### Broadcast Mastering & Export Precision

- **Highpass Filter**: 80Hz cutoff eliminates rumble and plosives.
- **Slow Phrase Leveler**: Pure NumPy leveler (400ms window, 200ms smoothing, 8dB max gain) evens out phrase volume without flattening peaks or lifting room noise.
- **Look-Ahead Peak Limiter**: -1.0 dBFS ceiling prevents digital clipping with zero distortion.
- **Precision Export**: Supports 16-bit PCM, 24-bit PCM, and 32-bit float WAV exports.

### Installation & Run

The recommended path is VoxForge Runtime Setup (UI, or `POST /v1/system/setup/install`), which applies the exact pinned package versions and license gates. For a manual environment, use the same pinned versions:

```bash
# 1. OmniVoice + Whisper (weights are CC-BY-NC; requires explicit acknowledgment):
pip install "omnivoice==0.2.1" "torch==2.6.0" "torchaudio==2.6.0" "transformers==5.3.0" "faster-whisper==1.2.1" "soundfile==0.14.0"

# 2. IndicF5 inline runtime (unverified Aditya02/IndicF5 mirror; requires
#    explicit acknowledgment and VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1):
pip install "torch==2.6.0" "torchaudio==2.6.0" "soundfile==0.14.0" "scipy==1.15.3" "pydub==0.25.1" "safetensors==0.8.0" "huggingface-hub==2.7.0"

# 3. Legacy F5-TTS backend (optional; CC-BY-NC-4.0 weights; requires explicit acknowledgment):
pip install "f5-tts==1.2.0" "faster-whisper==1.2.1" "soundfile==0.14.0"

# 4. CosyVoice 3 is not managed by the pinned runtime installer; install it
#    from upstream per its own instructions and point COSYVOICE_MODEL_DIR at the model.

# 5. Start the sidecar (listens on port 9000):
python scripts/neural_sidecar.py

# Force specific engine:
python scripts/neural_sidecar.py --backend omnivoice
python scripts/neural_sidecar.py --backend cosyvoice
```

### Connecting to VoxForge

```bash
# Set environment variable before starting VoxForge:
export VOXFORGE_SIDECAR_URL=http://127.0.0.1:9000

# Or in docker-compose.yml:
# environment:
#   - VOXFORGE_SIDECAR_URL=http://neural-sidecar:9000
```

VoxForge auto-detects sidecar ports 9000, 8880, 9880, 8000, and 5000 even without the
environment variable.

### How the Sidecar Path Works

```mermaid
sequenceDiagram
    participant UI as Client / Web UI
    participant API as VoxForge API
    participant Engine as VoxForge Studio Engine (qwen3-tts)
    participant Sidecar as Neural Sidecar
    participant Model as OmniVoice / F5-TTS / Chatterbox

    UI->>API: POST /v1/voices/clone { ref_audio }
    API->>Engine: clone_voice(request)
    Engine->>Engine: Require ready cloning sidecar (or explicit Tone Match)
    Engine-->>API: VoiceProfile { id, embedding, metadata }

    UI->>API: POST /v1/audio/speech { voice: profile_id }
    API->>Engine: synthesize_cloned(request)
    Engine->>Sidecar: POST / { text, reference_audio, language, speed }
    Sidecar->>Model: reference-conditioned synthesis
    Model-->>Sidecar: float32 audio
    Sidecar-->>Engine: audio/wav
    Engine-->>API: AudioChunk (24kHz PCM)
    API-->>UI: WAV stream
```

### Sidecar Health Check

```bash
curl http://127.0.0.1:9000/health
# { "status": "ok", "ready": true, "backend": "omnivoice", "cloning_capable": true, ... }
```

---

## Exporting & Importing Voice Profiles

### Export a profile as a `.voxpersona` bundle

```bash
curl http://localhost:8080/v1/voices/profiles/<id>/export > my_voice.voxpersona
```

The bundle includes the full 512-D handcrafted acoustic feature vector, all acoustic metadata, and the profile
version history. It can be imported on any VoxForge instance.

### Import a `.voxpersona` bundle

```bash
curl -X POST http://localhost:8080/v1/voices/import \
  -H "Content-Type: application/json" \
  -d @my_voice.voxpersona
```

### Export from the original persona route (backward-compatible)

```bash
curl http://localhost:8080/v1/voices/<id>/export
```

### Bake a portable `.voxpack` for Pocket TTS Multilingual (CPU reuse)

```bash
curl -X POST http://localhost:8080/v1/voices/profiles/<id>/voxpack \
  -o my_voice.voxpack
```

`.voxpack` is a ZIP archive containing exactly `manifest.json` and
`state.safetensors`. Baking normalizes the profile's reference audio to a 24 kHz
mono 16-bit WAV and encodes it once into pinned Pocket TTS Multilingual streaming
state (18 tensors). `manifest.reference_sha256` is the SHA-256 of the normalized
`ref.wav` bytes, not the original upload; export the matching `.voxpersona`
bundle alongside the pack so a compatible receiver can validate the reference
hash after importing the profile.

Pinned contract: model `Thanushttk/pocket-tts-multilingual` at revision
`80c7f2835138c62750d76a93d4333c5c5bb6a754`, runtime `pocket-tts==4.0.1`,
schema `pocket-tts-multilingual-state-v1`, pack format `voxpilot-voice-pack`
(version 1). Caps: 64 KB manifest, 32 MB state, 32 MB pack; only stored (uncompressed)
entries are accepted. The catalog installs the three pinned assets
(`config.yaml`, `model.safetensors`, `tokenizer.model`) and verifies their hashes.

Honest limits:

- One bake produces a state that a receiver can reuse on CPU without re-encoding
  the reference audio. VoxForge itself synthesizes through its existing engine
  path; the pack is the portable artifact.
- This is Pocket clone quality only, not OmniVoice parity.
- Malayalam (`ml-IN`) is supported but weaker than the other six languages.
- Baking has been verified on CPU only. GPU baking and cross-host reuse remain
  unverified until measured; do not promise GPU-only baking or cross-host
  behavior.

The matching UI action is **Tools → Bake .voxpack (Pocket CPU)** in Voice Lab
for a cloned voice profile, and the MCP tool is `bake_voice_pack`.

---

## Speaker Verification & Comparison

### Verify a synthesized clip against its source profile

```bash
curl -X POST http://localhost:8080/v1/voices/verify \
  -H "Content-Type: application/json" \
  -d '{
    "voice_profile_id": "qwen3-cloned-<uuid>",
    "test_audio_base64": "<synthesized-clip-base64>"
  }'
```

Returns `is_match`, `confidence_rating` (high/medium/low), and per-axis match percentages:
`pitch_match_percent`, `formant_match_percent`, `timbre_match_percent`, `cadence_match_percent`.

### Compare two stored profiles (same-speaker detection)

```bash
curl -X POST http://localhost:8080/v1/voices/profiles/compare \
  -H "Content-Type: application/json" \
  -d '{
    "profile_id_a": "qwen3-cloned-<uuid-a>",
    "profile_id_b": "qwen3-cloned-<uuid-b>"
  }'
```

Returns `cosine_similarity`, `is_same_speaker` (threshold: 0.78), and `confidence`.

---

## DSP Tone Match Quality Chain

When a profile is created in explicit non-neural Tone Match mode (`allow_tone_match: true`), or synthesized with that explicit opt-in, the Edge-TTS + DSP path applies a 14-step processing chain for broadcast-grade mastering:

| Step | Processor | Purpose |
|---|---|---|
| 1 | `SilenceTrimmer` | Strip dead air (−45 dBFS, 40ms pad) |
| 2 | `ParametricEq.high_pass` | 70 Hz HPF — remove mic rumble |
| 3 | `AudioNormalizer.rms_normalize` | 0.18 target RMS conditioning |
| 4 | `ProsodyMirror.analyze` | F0 (parabolic interp), formants, HNR, shimmer |
| 5 | `resolve_cross_lingual_base_voice` | Language-matched Edge-TTS base voice |
| 6 | Pitch alignment | F0 delta → SSML Hz-for-Hz pitch correction |
| 7 | Cadence alignment | Syllable rate → speed parameter |
| 8 | `ParametricEq.process_3band` | Spectral timbre morphing (low/mid/high) |
| 9 | `VocalTractResonator.process_4band` | F1/F2/F3 + presence resonance match |
| 10 | `HarmonicWarmth.process` | Voicing-ratio-driven harmonic saturation |
| 11 | `HumanMicroTremor.process` | Jitter + shimmer physiological realism |
| 12 | `DeEsser.process` | 6500 Hz sibilance control |
| 13 | `BrickwallLimiter` + `MasteringProfile::Broadcast` | Studio peak + broadcast EQ/compress/de-ess |
| 14 | `NaturalBreath` injection | Pre-speech inhalation aspiration |
| 15 | Paralinguistic events | `[laugh]`, `[sigh]`, `[gasp]`, `[pause:Xms]`, `[whisper]…[/whisper]` |

### Broadcast Mastering Profile

Applied at step 13, provides studio-grade audio quality post-chain:
- **Pre-EQ**: 80 Hz HPF, 5 kHz presence boost (+2 dB), 12 kHz air shelf (+1.5 dB)
- **Compressor**: 3:1 ratio, −20 dBFS threshold, 5 ms attack, 50 ms release
- **De-esser**: 6.5 kHz dynamic suppression (−3 dB)
- **Peak safety**: True peak ≤ −1 dBTP

---

## FAQ

**Q: Why does my clone sound like the base voice?**  
A: This happens when the reference audio is too short (< 3s) or too noisy. Use
`POST /v1/voices/assess` to check your audio quality. For the highest identity fidelity,
install the [Neural Sidecar](#neural-sidecar).

**Q: Can I clone a voice in one language and synthesize in another?**  
A: Yes. Pass `language` on `POST /v1/audio/speech` with the target locale (for example an
English-cloned profile speaking `ml-IN`, `ja-JP`, or `ar-SA`). The neural sidecar (OmniVoice)
uses the reference clip only for the voice-clone prompt and sends the target `language`
separately to `generate()`, so the speaker identity carries across languages while the target
phonology comes from the requested language. The Rust API forwards an explicit `language` to the
sidecar and, when it is omitted, prefers the profile language only if it matches the text;
an unmistakable non-Latin script in the text (Malayalam, Arabic, Japanese, Cyrillic, etc.)
overrides a mismatched profile language instead of forcing English-style decoding. For
Latin-script text, a confident different language detected in the text (for example German text
with an English-cloned profile) also overrides the profile language, while matching regional
variants (e.g. `en-GB` for English text) and short/ambiguous snippets keep the profile language.
The DSP Tone Match path extracts speaker-independent acoustic features (pitch, formants, timbre) that
transfer across languages. Identity is approximate across languages and languages absent from the
OmniVoice/tokenizer catalog fall back to language-agnostic decoding with a warning.

**Q: Does cloning reproduce the exact emotion of my reference clip?**
A: No — not as an exact emotion label. The DSP path measures and transfers approximate prosody
and timbre cues (F0 mean/range/contour, energy dynamic range, spectral tilt, HNR/breathiness,
jitter, shimmer, formants) from the reference. Neural sidecars condition on the reference audio
and prompt transcript for speaker identity; they do not run an explicit reference-emotion
classifier or forward an exact emotion label. The optional `instruct` field steers delivery
using the backend's supported controls (for OmniVoice: canonical tokens for gender, age, pitch,
whisper, and accent; other wording is mapped where safe or reported in `x-voxforge-warnings` and
dropped). Other sidecar backends (CosyVoice, F5-TTS, Chatterbox, IndicF5) do not expose a
style/instruction parameter and ignore `instruct`. Use `instruct` or expression tags for
deliberate emotion shaping rather than expecting exact reference emotion reproduction.

**Q: Is background music in the reference filtered out?**
A: Not by default. The reference clip is stored and analyzed as-is. `isolate_vocals: true` is an
explicit opt-in on `POST /v1/audio/speech` for neural cloning: the sidecar runs two-stem Demucs
vocal isolation before creating the clone prompt. If Demucs is not installed or isolation fails,
the sidecar warns and falls back to the raw clip. The local DSP path does not run Demucs and
returns a warning when `isolate_vocals` is requested. For best results, supply a clean reference
without music.

**Q: How many reference clips should I use?**  
A: 3–5 clips of 10 seconds each from different recording sessions gives the best feature centroid
stability. The outlier rejection filter automatically handles inconsistent clips.

**Q: What is `intra_sample_similarity` in the clone response?**  
A: It measures how acoustically consistent your reference clips are (pairwise cosine
similarity). A score > 0.85 means the clips are from the same speaker in similar conditions
(good). A score < 0.60 suggests different microphones, rooms, or speakers — consider
re-recording.

**Q: Does VoxForge store my reference audio?**  
A: By default, the reference audio base64 is stored in the profile JSON in
`$VOXFORGE_PROFILES_DIR` (default: `data/voice_profiles/`). Set the env var to a
secure location, or delete the reference audio after cloning by calling the refine endpoint
(the feature vector is stored separately and is sufficient for synthesis).
