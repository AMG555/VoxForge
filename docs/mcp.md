# Model Context Protocol (MCP) & AI Agent Integration Guide

VoxForge provides a first-class, enterprise-hardened **Model Context Protocol (MCP)** implementation (`crates/voxforge-mcp`). This enables any agentic IDE or AI coding framework (Cursor, Claude Desktop, Google Antigravity, Windsurf, VSCode Cline / Roo Code, AutoGen, CrewAI, LangChain) to connect to VoxForge, discover capabilities, inspect real-time compute hardware, synthesize studio-quality speech, clone voices, transcribe media, and orchestrate complex audio DAG pipelines.

---

## 1. Architectural Transports

VoxForge supports two distinct MCP communication transports:

```
┌──────────────────────────────────────────────────────────┐
│                   Agentic IDE / Client                   │
│   (Claude Desktop, Cursor, Antigravity, Windsurf, Roo)   │
└──────────────┬────────────────────────────┬──────────────┘
               │ Local Process              │ Remote / Network
               │ (JSON-RPC 2.0 via STDIO)   │ (Streamable HTTP)
               ▼                            ▼
┌──────────────────────────────┐ ┌─────────────────────────┐
│     voxforge-cli (mcp)        │ │   voxforge-api (serve)   │
│  - Dedicated stdio pipes     │ │  - /mcp (HTTP POST)     │
│  - Stderr-routed logging     │ │  - Constant-time Auth   │
│  - Zero network port binding │ │  - Strict CORS Policy   │
│  - Strict Path Sandboxing    │ │  - Header-only API key  │
└──────────────┬───────────────┘ └──────────┬──────────────┘
               │                            │
               ▼                            ▼
┌──────────────────────────────────────────────────────────┐
│                   VoxForge Core Runtimes                  │
│  - Engines: Edge, Kokoro, Piper, VoxForge Studio, Pocket,  │
│    optional VoxCPM2, OpenAI Router                       │
│  - Whisper ASR & Video Demuxer                           │
│  - Audio DSP: Watermarking, Time-Stretch, Equalizer      │
│  - Hardware Probe (real SIMD, RAM, NVIDIA/Apple GPU)     │
└──────────────────────────────────────────────────────────┘
```

### Transport 1: Local Standard I/O (`stdio`)
- **Invocation:** `voxforge mcp` or `cargo run -p voxforge-cli -- mcp`
- **Mechanism:** Standard JSON-RPC 2.0 messages delimited by newlines over `stdin` and `stdout`.
- **Log Isolation:** All internal tracing and debug logs are routed strictly to `stderr` (`.with_writer(std::io::stderr)`), guaranteeing zero non-JSON pollution on `stdout`.
- **Security:** Zero network exposure. Bounded entirely to the local operating system process permissions and IDE lifecycle.

### Transport 2: Streamable HTTP (POST)
- **Invocation:** `voxforge serve --port 8080 --api-key <secret>`
- **HTTP POST Endpoint:** `POST /mcp` — processes individual JSON-RPC requests and returns each response inline.
- **`GET /mcp`:** answers `405 Method Not Allowed`. The server offers no server-initiated SSE stream, so per the MCP streamable-HTTP spec it must not accept a `GET`.
- **Security:** Enforced token authentication (header only), DNS rebinding validation, payload length limits, and strict origin allowlists.

---

## 2. Complete MCP Tool Registry (19 Tools)

VoxForge exposes 19 tools covering the full spectrum of speech engineering:

### 1. `synthesize_speech`
Synthesizes speech using local TTS engines (Edge-TTS cloud relay, Kokoro, Piper, VoxForge Studio Engine / legacy `qwen3-tts`, Pocket TTS, optional VoxCPM2 sidecar), upstream routers, or cloned voices. Cloning requires a ready cloning-capable neural sidecar or explicit `allow_tone_match: true` opt-in.
- **Inputs:**
  - `text` (*string, required*): Text content to speak (max 100,000 characters).
  - `voice` (*string, required*): Voice ID, persona name, or cloned profile ID.
  - `speed` (*number, optional, default: 1.0*): Speech rate multiplier (0.25 to 4.0).
  - `pitch` (*number, optional, default: 0.0*): Pitch shift in semitones (-12.0 to 12.0).
  - `language` (*string, optional*): BCP-47/ISO language code (e.g. `ml-IN`, `en-US`, `arb`) for cross-lingual synthesis.
  - `instruct` (*string, optional*): Expressive delivery instruction (e.g. `cheerful`, `whisper`, `storytelling`).
  - `seed` (*integer, optional*): Deterministic seed for reproducible takes.
  - `precision` (*integer, optional, enum: `[16, 24, 32]`, default: `16`*): WAV output bit depth.
  - `output_file` (*string, optional*): Local filesystem path to save audio directly. **Recommended for Agentic IDEs** to avoid polluting model token context with large base64/hex audio data.
  - `output_mode` (*string, optional, enum: `["hex", "file"]`*): Return the audio inline as hex or write it to `output_file` and return the path. Can also be set globally via `VOXFORGE_MCP_OUTPUT_MODE=files`.
- **Output:** Returns status, voice profile, duration in seconds, sample rate, and either `output_file` metadata or `audio_wav_hex`.

### 2. `clone_voice`
Extracts a 512-D **handcrafted acoustic feature vector** (not a learned neural embedding) from reference audio to create a persistent cloned voice profile. Requires a ready cloning-capable neural sidecar, or explicit `allow_tone_match: true` for non-neural Tone Match; otherwise fails closed.
- **Inputs:**
  - `name` (*string, required*): Display name for the new cloned voice profile.
  - `reference_audio_path` (*string, optional; one of `reference_audio_path`/`reference_audio_base64` required*): Local filesystem path to reference audio file (.wav, .mp3).
  - `reference_audio_base64` (*string, optional; the other of the required pair*): Base64 or hex encoded reference audio.
  - `engine_id` (*string, optional, default: `"qwen3-tts"`*): Target cloning engine (legacy ID retained for compatibility).
  - `language` (*string, optional, default: `"en-US"`*): ISO language code.
  - `reference_transcript` (*string, optional*): Exact text spoken in reference audio to boost cloning fidelity.
  - `allow_tone_match` (*boolean, optional, default false*): Explicit opt-in to non-neural Tone Match (Edge-TTS + DSP) when no cloning-capable neural sidecar is ready.
- **Output:** Returns `profile_id`, name, handcrafted acoustic feature dimension (e.g. 512), and language.

### 3. `transcribe_audio`
Transcribes speech audio or video media into text or timed subtitles using Whisper ASR engines.
- **Inputs:**
  - `audio_path` (*string, optional; one of `audio_path`/`audio_base64` required*): Local path to audio or video file (`.wav`, `.mp3`, `.mp4`, `.mkv`, `.webm`). Automatically demuxes video tracks using `MediaProcessor`.
  - `audio_base64` (*string, optional; the other of the required pair*): Base64 or hex encoded WAV/PCM audio.
  - `model` (*string, optional*): ASR model identifier (e.g. `whisper-base`).
  - `language` (*string, optional*): Language code hint (e.g. `en`, `es`).
  - `response_format` (*string, optional, enum: `["json", "verbose_json", "srt", "vtt", "text"]`, default: `"json"`*).
- **Output:** Structured transcript with word-level timestamps, SRT subtitles, VTT, or plain text.

### 4. `speech_to_speech`
Converts a source voice recording into a target voice persona: the source is transcribed and re-synthesized in the target voice (content and language carry over; the original timing and cadence are not preserved).
- **Inputs:**
  - `target_voice` (*string, required*): Target voice ID or profile to convert into.
  - `source_audio_path` (*string, optional; one of `source_audio_path`/`source_audio_base64` required*): Path to source speech audio file.
  - `source_audio_base64` (*string, optional; the other of the required pair*): Base64 or hex encoded source speech.
  - `speed` (*number, optional, default: 1.0*): Speed multiplier (0.5 to 2.5).
  - `preserve_tempo` (*boolean, optional*): Whether to preserve exact source duration.
  - `output_file` (*string, optional*): Local path to save converted WAV audio.
- **Output:** Transcribed text, target voice, duration, and output file path or audio hex.

### 5. `execute_pipeline`
Executes pre-built production speech DAG pipelines.
- **Inputs:**
  - `template` (*string, required, enum: `["video_dubbing", "audiobook"]`*).
  - `title` (*string, optional*): Pipeline execution title.
  - `voice` (*string, optional*): Primary voice identifier.
  - `input_text` (*string, optional*): Manuscript or dialogue text.
  - `output_file` (*string, optional*): Path to save pipeline master WAV audio.
- **Output:** Pipeline ID, execution name, output byte size, and output audio file.

### 6. `manage_pronunciation`
Runtime management of custom phonetic replacements, brand names, and heteronyms.
- **Inputs:**
  - `action` (*string, required, enum: `["list", "add", "remove", "apply"]`*).
  - `term` (*string, optional*): Term to override (e.g. `"SQL"`, `"nginx"`).
  - `replacement` (*string, optional*): Phonetic replacement (e.g. `"sequel"`, `"engine X"`).
  - `text` (*string, optional*): Sample text to test against dictionary normalization.
- **Output:** List of dictionary entries, addition confirmation, or normalized text.

### 7. `refine_text`
Cleans dictated, transcribed, or LLM-drafted speech text by removing conversational filler words and Whisper hallucination repetition loops.
- **Inputs:**
  - `text` (*string, required*): Raw text to refine.
  - `strip_fillers` (*boolean, optional, default: true*): Removes `um`, `uh`, `like`, `you know`, etc.
  - `strip_hallucinations` (*boolean, optional, default: true*): Removes Whisper loop repetitions.
- **Output:** Original text, refined text, count of fillers removed, count of loops removed.

### 8. `embed_watermark`
Embeds an invisible spread-spectrum provenance watermark signature into a WAV recording.
- **Inputs:**
  - `audio_path` (*string, optional; one of `audio_path`/`audio_base64` required*): Path to source WAV audio file.
  - `audio_base64` (*string, optional; the other of the required pair*): Base64 WAV data.
  - `payload` (*integer, optional, default: 0x5658*): 16-bit payload signature (0 - 65535).
  - `output_file` (*string, optional*): Path to save watermarked WAV audio.
- **Output:** Status, signature payload, repetition count, duration, output file.

### 9. `verify_watermark`
Detects and verifies invisible provenance watermarks in an audio recording.
- **Inputs:**
  - `audio_path` (*string, optional; one of `audio_path`/`audio_base64` required*): Path to WAV audio file.
  - `audio_base64` (*string, optional; the other of the required pair*): Base64 WAV data.
- **Output:** `is_detected` (bool), `payload` (u16), `payload_hex` (string), `confidence` (float), `signature_match` (bool).

### 10. `list_voices`
Lists all available voices across registered TTS engines, portable voice identities, and persistent cloned profiles.
- **Inputs:**
  - `language` (*string, optional*): ISO language filter (e.g. `en`, `es`, `fr`).
- **Output:** Array of voice objects with ID, engine, language, gender, and cloned flag.

### 11. `list_models`
Browses the local open-weights neural model catalogue.
- **Inputs:**
  - `type` (*string, optional, enum: `["tts", "asr", "vad", "diarizer"]`*).
  - `installed_only` (*boolean, optional*): Only show downloaded models.
- **Output:** Model count and models with ID, type, status, size, and minimum RAM requirement.

### 12. `install_model`
Downloads and verifies neural model weight packages into the local cache.
- **Inputs:**
  - `model_id` (*string, required*): Model package ID (e.g. `kokoro-v0_19`, `piper-en-lessac-medium`).
  - `acknowledge_license` (*boolean, optional, default false*): Required to install restricted or unverified-licence models (for example `omnivoice-base`, `f5-tts-v1`, `supertonic-3`, `kitten-tts-2`, `indextts-2_5`, `indicf5-indic`). Without it, the tool returns an error naming the upstream terms.
- **Output:** Installation status, model ID, display name, and local cache path.

### 13. `benchmark_engine`
Runs latency, throughput, and Real-Time Factor (RTF) benchmarks on any registered TTS engine.
- **Inputs:**
  - `engine_id` (*string, optional, default: `"mock-tts"`*).
- **Output:** Engine ID, sentences tested, average latency in milliseconds, RTF, quality MOS score.

### 14. `get_cluster_status`
Inspects local compute accelerators and active distributed cluster worker nodes.
- **Inputs:** None.
- **Output:** Host OS, CPU architecture, total RAM, GPU device list, active worker count, worker metrics.

### 15. `refine_voice`
Refines an existing cloned voice profile by incorporating an additional reference audio clip, updating the 512-D handcrafted acoustic feature centroid and incrementing profile version. Neural refinement requires a ready sidecar; Tone Match profiles stay on the explicit non-neural path.
- **Inputs:** `profile_id` (*string, required*), `audio_path` / `audio_base64`, `transcript` (*string, optional*).
- **Output:** Updated profile ID, sample count, and version.

### 16. `check_audio`
Scans a WAV or PCM recording for clipping runs, extended silence holes (>850ms), DC offset drift, and sudden volume jumps.
- **Inputs:** `audio_path` or `audio_base64` (one required).
- **Output:** Signal metrics (peak/RMS dBFS, SNR estimate) and timestamped anomaly warnings.

### 17. `parse_manuscript`
Parses raw markdown books or long-form articles into structured chapters with word counts and duration estimates for audiobook production.
- **Inputs:** `manuscript_text` (*string, required*), `title` (*string, optional*), `default_voice`, `default_speed`.
- **Output:** Chapter list with word counts, SHA-256 hashes, and total duration estimates.

### 18. `export_voice_profile`
Exports a cloned voice profile as a self-contained `.voxpersona` persona bundle (profile metadata, 512-D handcrafted acoustic feature vector, prosody defaults, and Base64-inlined reference audio) suitable for import on any machine.
- **Inputs:**
  - `profile_id` (*string, required*): ID of the voice profile to export (see `list_voices`).
  - `output_file` (*string, optional*): Local path to write the bundle JSON (e.g. `voice.voxpersona`). When omitted the full bundle is returned inline.
- **Output:** Status, profile ID, name, format version, whether reference audio was inlined, and either the inline `bundle` object or the written `output_file` path with byte size. A profile cloned from a local path has that file read and inlined, so the export never depends on the exporter's disk.

### 19. `import_voice_profile`
Imports a `.voxpersona` persona bundle and registers it as a persistent cloned voice profile, so a voice cloned on one machine can be used on another.
- **Inputs:**
  - `bundle` (*object, optional; one of `bundle`/`bundle_path` required*): The persona bundle object as returned by `export_voice_profile`.
  - `bundle_path` (*string, optional; the other of the required pair*): Local path to a `.voxpersona`/`.json` bundle file.
- **Output:** Status, profile ID, name, engine, language, handcrafted acoustic feature dimension, and whether reference audio was inlined.

---

## 3. MCP Resources

Agents can read system state directly without invoking tools:

| Resource URI | Description | MIME Type |
|---|---|---|
| `voxforge://voices` | Complete JSON inventory of voices, engines, and cloned profiles | `application/json` |
| `voxforge://models` | Neural models in catalogue and their installation state | `application/json` |
| `voxforge://hardware` | CPU SIMD features, system memory, GPUs, VRAM allocations | `application/json` |
| `voxforge://cluster` | Active distributed worker nodes, status, and health metrics | `application/json` |

---

## 4. MCP Prompts

Pre-engineered prompt workflows available to agents:
- `speech_production`: Guided workflow to take raw text script, run pronunciation dictionary normalization, refine fillers, and synthesize master audio.
- `audio_transcription_and_dubbing`: Workflow to take video/audio media path, transcribe with word timestamps, and synthesize dubbed track in a target voice.

---

## 5. Security & Enterprise Hardening

The MCP implementation follows a defense-in-depth security model:

1. **Authentication Enforcement (`auth_middleware`):**
   When `VOXFORGE_API_KEY` is configured, both `/v1/*` and `/mcp` endpoints require authentication. Tokens can be provided via `Authorization: Bearer <key>` or `x-api-key: <key>`. Query-string secrets (`?api_key=` / `?token=`) are rejected everywhere so they cannot leak via logs. Tokens are compared strictly using constant-time equality (`subtle::ConstantTimeEq`).
2. **Restricted CORS Policy:**
   Wildcard CORS (`*`) is strictly blocked. Only requests from `localhost`, `127.0.0.1`, `[::1]`, IDE extension origins (`vscode-webview://`, `app://`), or explicit `VOXFORGE_ALLOWED_ORIGINS` are accepted. Prevents malicious web pages from interacting with local VoxForge instances.
3. **Host Header Validation:**
   Protects local loopback endpoints from DNS rebinding attacks. Rejects requests with non-whitelisted Host headers.
4. **Strict Path Sandboxing:**
   All tool arguments accepting filesystem paths (`output_file`, `audio_path`, `reference_audio_path`, `source_audio_path`) are sanitized:
   - Traversal sequences (`..`) are strictly rejected.
   - Null bytes (`\0`) are forbidden.
   - Operating system protected paths (`C:\Windows`, `C:\Program Files`, `/etc`, `/proc`, `/sys`) are blocked.
   - File extensions are validated against an allowlist (`.wav`, `.pcm`, `.json`, `.srt`, `.vtt`, `.txt`, `.mp3`, `.mp4`, `.mkv`).
5. **Memory Caps & DoS Protection:**
   Text inputs are capped at 100,000 characters. Audio base64 payloads are capped at 32MB string length before memory allocation.

---

## 6. Client Configuration Snippets

### A. Cursor (`.cursor/mcp.json` or `.mcp.json`)
```json
{
  "mcpServers": {
    "voxforge": {
      "command": "cargo",
      "args": ["run", "-p", "voxforge-cli", "--", "mcp"],
      "env": {
        "RUST_LOG": "info",
        "VOXFORGE_PROFILES_DIR": "./data/profiles",
        "VOXFORGE_MODELS_DIR": "./data/models"
      }
    }
  }
}
```

### B. Claude Desktop (`%APPDATA%\Claude\claude_desktop_config.json` / macOS `~/Library/Application Support/Claude/claude_desktop_config.json`)
Zero-install via `npx` (downloads and verifies native binary automatically) or using the installed `voxforge` binary:
```json
{
  "mcpServers": {
    "voxforge": {
      "command": "npx",
      "args": ["-y", "github:AMG555/VoxForge", "mcp"]
    }
  }
}
```
*If `voxforge` is already installed on your `PATH`, you can set `"command": "voxforge", "args": ["mcp"]` for instant zero-overhead startup.*

### C. Windsurf (`~/.codeium/windsurf/mcp_config.json`)
```json
{
  "mcpServers": {
    "voxforge": {
      "command": "voxforge",
      "args": ["mcp"]
    }
  }
}
```

### D. VSCode Cline / Roo Code (`cline_mcp_settings.json`)
```json
{
  "mcpServers": {
    "voxforge": {
      "command": "cargo",
      "args": ["run", "-p", "voxforge-cli", "--", "mcp"]
    }
  }
}
```

### E. Remote / Daemon Mode (Streamable HTTP, Any Client)
Start server:
```bash
cargo run -p voxforge-cli -- serve --port 8080 --api-key your-secure-token
```
Client configuration (the token is sent as a header, e.g. `Authorization: Bearer <token>`):
```json
{
  "mcpServers": {
    "voxforge-remote": {
      "url": "http://127.0.0.1:8080/mcp",
      "headers": {
        "Authorization": "Bearer your-secure-token"
      }
    }
  }
}
```

---

## 7. MCP Directory Listings & Submission Metadata

VoxForge's canonical MCP metadata lives in the repository root:

- **`server.json`** — official MCP Registry manifest (`io.github.amg555/voxforge`)
  using the npm package `voxforge@0.14.0`, stdio transport, and package
  argument `mcp` (so `npx -y voxforge mcp` launches pure JSON-RPC on stdio).
- **`.mcp.json`** — local Cursor/Claude-style workspace configuration; includes
  the source checkout command (`cargo run -p voxforge-cli -- mcp`).
- **`packages/voxforge/package.json`** — npm package metadata with `mcpName`
  matching the `server.json` name. Directory services use this to verify
  package ownership.

Before submitting a new release, keep `version` in `server.json`,
`packages/voxforge/package.json`, `Cargo.toml`, and the release tag aligned,
then validate the manifest against the schema URL at the top of `server.json`.

| Directory | Submission target | Notes |
| --- | --- | --- |
| Official MCP Registry | <https://registry.modelcontextprotocol.io/> / <https://github.com/modelcontextprotocol/registry> | Publish from the root `server.json` with the MCP publisher CLI; requires npm package ownership verification and matching `mcpName`/version. |
| Smithery | <https://smithery.ai/> | Submit the GitHub repository or hosted server URL; point setup at `npx -y voxforge mcp` or the installed `voxforge mcp` binary. |
| Glama | <https://glama.ai/mcp/servers> | Submit the repository URL; Glama indexes MCP servers from GitHub and package metadata. |
| PulseMCP | <https://www.pulsemcp.com/> | Submit via the PulseMCP listing form; use the description, repository, and npm package metadata above. |
| Official `modelcontextprotocol/servers` list | <https://github.com/modelcontextprotocol/servers> | Community server listing requires a PR against the upstream list following its current contribution requirements. |

Submission is an account-holder action; these files prepare the metadata and
keep the install command consistent across directories. Do not claim a
listing is live until the directory confirms it.
