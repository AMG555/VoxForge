<div align="center">

<img src="assets/logo.png" alt="VoxForge Logo" width="128" height="128" />

# VoxForge

**Rust-first Tauri studio for local speech synthesis, optional neural sidecar cloning & 130+ Edge-TTS locales**

[![Download VoxForge](https://img.shields.io/badge/⬇️_Download-VoxForge_v0.14.2-20bf6b?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik0xMiAyQzYuNDggMiAyIDYuNDggMiAxMnM0LjQ4IDEwIDEwIDEwIDEwLTQuNDggMTAtMTBTMTcuNTIgMiAxMiAyem0tMiAxNWwtNS01IDEuNDEtMS40MUwxMCAxNC4xN2w3LjU5LTcuNTlMMTkgOGwtOSA5eiIvPjwvc3ZnPg==&logoColor=white)](https://github.com/AMG555/VoxForge/releases/latest)
[![Release](https://img.shields.io/badge/Release-v0.14.2-brightgreen.svg?style=for-the-badge)](https://github.com/AMG555/VoxForge/releases)

[![Status](https://img.shields.io/badge/Status-Public_Beta_v0.14.2-orange.svg)](docs/architecture.md)
[![License](https://img.shields.io/badge/License-AGPL_3.0-blue.svg)](#license)
[![Rust](https://img.shields.io/badge/Rust-1.80%2B-orange.svg)](https://www.rust-lang.org)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%2B_React_19-61dafb.svg)](https://v2.tauri.app)
[![API](https://img.shields.io/badge/API-OpenAI_TTS_Compatible-green.svg)](docs/api.md)
[![Platform](https://img.shields.io/badge/Platform-Linux_%7C_macOS_%7C_Windows-lightgrey.svg)](docs/architecture.md)

*Rust-first Tauri studio. No Python required for core synthesis — Python is optional and used only when you choose a neural sidecar model; Pocket TTS runs CPU-only via the optional sidecar. Cloning requires a ready, cloning-capable neural sidecar (OmniVoice, Chatterbox-Turbo, CosyVoice, F5-TTS, gated Pocket TTS, optional isolated VoxCPM2) or explicit non-neural Tone Match opt-in (`allow_tone_match`), with 130+ Edge-TTS locales and native-script routing, optional PyTorch extensions (Chatterbox-Turbo, KittenTTS 2, F5-TTS, Canto-TTS, Kokoro, isolated VoxCPM2), broadcast DSP mastering, and a 19-tool MCP server.*

[Downloads](#-direct-downloads--instant-setup) • [Docs Hub](docs/README.md) • [Quickstart](docs/quickstart.md) • [Guides](docs/guides/README.md) • [API Reference](docs/api-reference/README.md) • [TTS Engines & Models](docs/tts-engines.md) • [Benchmarks](docs/benchmarks.md) • [Installation Guide](docs/installation.md) • [User Manual](docs/user-guide.md) • [Architecture](docs/architecture.md) • [API Spec](docs/api.md) • [MCP](docs/mcp.md) • [Wireframes](docs/wireframes.md)

</div>

---

> [!NOTE]
> **Project Status: Public Beta — Desktop + API v0.14.2**  
> Built as a 15-crate Rust workspace with a native **Tauri v2 Desktop App** (`voxforge-desktop`) + CLI/API daemon (`voxforge`): no Python required for core synthesis (`Native Rust Core` + 1-click standalone native Piper C++ runtime) plus optional PyTorch sidecar engines (Chatterbox-Turbo, KittenTTS 2, F5-TTS, Canto-TTS, OmniVoice, CosyVoice, Kokoro, Pocket TTS, and optional isolated VoxCPM2). The legacy `qwen3-tts` engine ID now displays as **VoxForge Studio Engine**: cloning extracts a 512-D handcrafted acoustic feature vector and requires a ready, cloning-capable sidecar (otherwise requests fail closed); explicit `allow_tone_match: true` opts into non-neural Edge-TTS + DSP Tone Match. Pocket TTS is the CPU-first option (~219 MB preset-voice weights); reference cloning with Pocket requires gated upstream weights and Hugging Face auth. Also includes voice blend studio, Whisper ASR, visual DAG pipeline builder, 19-tool MCP server, SHA-256 verified auto-updater, and OpenAI-compatible API.

> [!TIP]
> **Local-first by default — know which engine leaves the machine**  
> Piper, Kokoro, Pocket TTS and Whisper run on your hardware. Edge-TTS is a Microsoft cloud relay and streams the requested text for synthesis; the UI shows a first-use disclosure before the first Edge-TTS request or Tone Match opt-in, and you can select a local engine for air-gapped work. Restricted or non-commercial model weights and sidecars (OmniVoice, F5-TTS, KittenTTS 2, unverified IndicF5 mirror) are never bundled and require explicit license acknowledgment before download or start; `full_cloning` setup, restricted runtime installs, and gated sidecar starts enforce the same gate. Optional Python sidecar dependencies are pinned to exact versions, and sidecar model downloads for OmniVoice, Kokoro-82M, KittenTTS, faster-whisper-base, and opt-in IndicF5 default to pinned Hugging Face commit SHAs. IndicF5 runs a sidecar-owned inline F5/Vocos runtime over pinned data files and is disabled unless `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` (mirror Python code is never executed). VoxCPM2 is an optional isolated backend, not part of default pins. The auto-updater checks GitHub Releases at startup unless `VOXFORGE_DISABLE_UPDATE_CHECK=1` is set. No telemetry, no voice recordings uploaded, no tracking.

---

## ⚡ Quick Start — Run in 1 Step

### 🤖 1-Prompt Setup for Any AI Agent (Cursor, Claude Code, Windsurf, Antigravity)

Running an AI coding assistant? Copy-paste this single prompt to have your agent clone, build, launch, and verify VoxForge automatically:

```text
Clone https://github.com/AMG555/VoxForge.git, navigate into VoxForge, launch the speech synthesis server and visual workstation (run `cargo run --bin voxforge` or use `./run.bat` on Windows / `./run.sh` on macOS/Linux; fallback to `npx github:AMG555/VoxForge` or `docker compose up -d` if no Rust compiler is installed), and verify that http://localhost:8080/health returns `"status":"healthy"`.
```

---

### 🚀 Instant Run for Humans

| Method | Command | What It Does |
| :--- | :--- | :--- |
| **Instant (Zero Install)** | `npx github:AMG555/VoxForge` | Auto-detects OS, downloads pre-built binary, launches server & opens browser |
| **Clone & Run (Cargo)** | `git clone https://github.com/AMG555/VoxForge.git`<br>`cd VoxForge && cargo run --bin voxforge` | Builds Rust daemon + embedded React 19 UI, opens `http://localhost:8080` |
| **Windows 1-Click** | Double-click `run.bat` | Auto-detects MSVC compiler, builds & opens workstation |
| **Linux / macOS 1-Click** | `./run.sh` | Shell launcher for workstation daemon |
| **Docker (prebuilt, local-only)** | `docker run -p 127.0.0.1:8080:8080 -e VOXFORGE_HOST=0.0.0.0 -e VOXFORGE_API_KEY=<your-key> -v voxforge-data:/app/data ghcr.io/amg555/voxforge:latest` | Pulls the release image (backend + embedded UI). The image binds loopback inside the container by default; exposing it requires `VOXFORGE_HOST=0.0.0.0` and an API key. |
| **Docker Compose (source)** | `VOXFORGE_API_KEY=$(openssl rand -hex 32) docker compose up -d` | Builds locally, binds only to `127.0.0.1:8080`, and requires `VOXFORGE_API_KEY` |

---

## 📚 Documentation & Guides

Full documentation mirroring every workflow, engine, and API route is available in [`docs/`](docs/README.md) (and live at `http://localhost:8080/docs` when running locally):

| Section | Links |
| :--- | :--- |
| **Start Here** | [Docs Hub](docs/README.md) · [Quickstart](docs/quickstart.md) · [Local API](docs/local-api.md) · [Call Local Speech](docs/call-local-speech.md) · [MCP Integration](docs/mcp.md) |
| **Guides** | [Getting Started](docs/guides/getting-started.md) · [Voice Cloning](docs/guides/voice-cloning.md) · [Voice Design](docs/guides/voice-design.md) · [Dubbing](docs/guides/dubbing.md) · [Audiobooks](docs/guides/audiobooks.md) · [Models & Settings](docs/guides/models-settings.md) |
| **Core Concepts** | [Choosing an Engine](docs/engine-choice.md) · [Authentication](docs/authentication.md) · [Errors & Troubleshooting](docs/errors.md) · [Architecture](docs/architecture.md) |
| **API Reference** | [Overview](docs/api-reference/README.md) · [Audio](docs/api-reference/audio.md) · [Voices](docs/api-reference/voices.md) · [Dubbing](docs/api-reference/dubbing.md) · [Long-Form](docs/api-reference/long-form.md) · [Engines & Models](docs/api-reference/engines-and-models.md) · [Pronunciation](docs/api-reference/pronunciation.md) · [Watermarking](docs/api-reference/watermarking.md) · [System](docs/api-reference/system-and-settings.md) · [Workers](docs/api-reference/distributed-workers.md) |

---

## 🧪 Proof: What Actually Runs

| Voice Lab — studio console & language detection | Model Catalog — host fit & verified weights |
| :---: | :---: |
| ![Voice Lab with studio controls, auto-detect language selector, and voice roster](assets/screenshots/voice-lab.png) | ![Model Catalog showing local runtimes, hardware fit filters, and Verified badges](assets/screenshots/catalog.png) |

Both screenshots were captured from the `0.13.1` UI build on Windows 11.
The left panel shows Voice Lab with the searchable voice roster, auto-detect language
bar, and single primary action; the right panel shows Model Catalog with local runtime
telemetry, quality/hardware filters, and digest-backed `Verified` badges. Measured
latency and the reproduction commands: [docs/benchmarks.md](docs/benchmarks.md).

---

## 📦 System Install & 🗑️ Clean Uninstall

Install the `voxforge` CLI and browser studio into system PATH or cleanly remove it with 1 command:

| Platform | 1-Line Terminal Install | 1-Line Clean Uninstall |
| :--- | :--- | :--- |
| **Windows (PowerShell)** | `irm https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.ps1 \| iex` | `irm https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/uninstall.ps1 \| iex` |
| **Linux & macOS** | `curl -fsSL https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.sh \| sh` | `curl -fsSL https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/uninstall.sh \| sh` |
| **Cloned Repo** | Run `./run.bat` (Win) or `./run.sh` (Unix) | Run `./uninstall.bat` (Win) or `./uninstall.sh` (Unix) |

> [!TIP]
> **What the 1-line terminal installers install:** the `voxforge` CLI with license/third-party notices, plus PATH and browser-studio shortcuts. Launch the browser studio with `voxforge serve --open`. Native desktop binaries ship in the Windows Setup/ZIP and the macOS/Linux release tarballs.
>
> **Need to delete models and voice profiles too?** Pass `-PurgeData` (Windows PowerShell: `.\scripts\uninstall.ps1 -PurgeData`) or `--purge-data` (Linux/macOS: `./scripts/uninstall.sh --purge-data`).

---

## ✨ Key Capabilities

- **🎙️ Unified Multi-Engine Speech Synthesis**: Abstract local neural and cloud speech engines (OmniVoice, CosyVoice 3, Kokoro-82M, Piper ONNX, CPU-first Pocket TTS, optional isolated VoxCPM2, Edge-TTS, and OpenAI Router) behind a single OpenAI-compatible API (`/v1/audio/speech`).
- **🧬 Reference-Conditioned Voice Cloning & Voice Lab**: Extract a 512-D handcrafted acoustic feature vector (F0, formants, HNR, shimmer, cepstra — not a learned neural embedding) from 3-second reference audio (`POST /v1/voices/clone`). Cloning requires a ready, cloning-capable neural sidecar and fails closed without one; explicit `allow_tone_match: true` opts into non-neural Edge-TTS + DSP Tone Match. Includes 80Hz Butterworth filtering, adaptive energy VAD, peak normalization (-0.5 dBFS), 5-axis Director AI controls, and portable `.voxpersona` bundle sharing.
- **🌐 Multi-Language & Cross-Lingual Synthesis**: Native script detection for 23 writing systems (Devanagari, Arabic, CJK, Malayalam, Cyrillic, Latin) routes text to the best available voice. Edge-TTS exposes 130+ BCP-47 locales; Piper/Kokoro/sidecar coverage depends on the installed weights (see [TTS Engines & Models](docs/tts-engines.md)).
- **🔀 Voice Blend Studio & Biometric Verification**: Interpolate continuous acoustic feature vectors between two voice profiles with spherical linear interpolation (`POST /v1/voices/profiles/blend`), and verify speaker identity similarity across 5 acoustic dimensions (`POST /v1/voices/verify`).
- **🎛️ Visual DAG Pipeline Studio**: Infinite node canvas with focal zoom (`0.25x` to `2.5x`), Kahn's topological execution, magnetic snapping, multi-node clipboard copying (`Ctrl+C`), video dubbing time-stretching (WSOLA), and audiobook resumption checkpointing (`resume.json`).
- **🤖 Model Context Protocol (MCP) Server**: Built-in JSON-RPC 2.0 server over `stdio` and Streamable HTTP (`POST /mcp`) providing 19 speech tools, 4 resource streams, and 2 prompts with 1-click config export in the Studio navbar (`MCP Bridge`) for Claude Desktop, Cursor, Google Antigravity, and Windsurf.
- **🔄 Release & Auto-Update Manager**: Built-in GitHub Releases checker (`GET /v1/system/update`) and SHA-256 verified atomic binary self-updater (`voxforge update --yes` and in-app Release Manager modal).
- **🎧 Studio Broadcast DSP Mastering**: Two-pass EBU R128 LUFS loudness normalization (-16 LUFS voice target), true 5ms look-ahead brickwall limiter, slow phrase leveler with speech gate, and room-tone gap filling.
- **🛡️ Hardware Profiler**: Automated hardware detection for AVX2/AVX-512, NVIDIA CUDA, and Apple MPS; SLA policy routing; real-time Acoustic Echo Cancellation (NLMS); and spread-spectrum acoustic watermarking (`0x5658`).

---

## 📥 Direct Downloads & Instant Setup

Pre-compiled, standalone release binaries with the embedded React 19 UI:

| Platform | Download | Package Format | Details |
| :--- | :--- | :--- | :--- |
| **Windows 10 / 11 (Installer)** | [**Download Setup (.exe)**](https://github.com/AMG555/VoxForge/releases/latest/download/VoxForge_Setup_x64.exe) | Setup Wizard (`.exe`) | Installs native Desktop App (`voxforge-desktop.exe`), CLI (`voxforge.exe`) & Start Menu shortcuts |
| **Windows 10 / 11 (Zip Bundle)** | [**Download VoxForge-Windows-x64.zip**](https://github.com/AMG555/VoxForge/releases/latest/download/VoxForge-Windows-x64.zip) | Portable Bundle (`.zip`) | Includes native Desktop App (`voxforge-desktop.exe`), CLI (`voxforge.exe`), and launcher |
| **Windows 10 / 11 (Portable CLI .exe)** | [**Download voxforge.exe**](https://github.com/AMG555/VoxForge/releases/latest/download/voxforge.exe) | Portable Executable | Single zero-install headless/browser daemon & CLI binary with embedded studio UI |
| **macOS (Universal)** | [**Download Universal (.tar.gz)**](https://github.com/AMG555/VoxForge/releases/latest/download/voxforge-macos-universal.tar.gz) | Universal Tarball | Native Desktop (`voxforge-desktop-macos-universal`) & CLI (`voxforge-macos-universal`) for Apple Silicon + Intel |
| **Linux (x86_64)** | [**Download .tar.gz**](https://github.com/AMG555/VoxForge/releases/latest/download/voxforge-linux-x86_64.tar.gz) | Tarball Archive | Native Desktop (`voxforge-desktop-linux-x86_64`) & CLI (`voxforge-linux-x86_64`) executables |
| **Integrity Checksums** | [**checksums.txt**](https://github.com/AMG555/VoxForge/releases/latest/download/checksums.txt) | SHA-256 Signatures | Verify asset integrity across all releases |

> **ℹ️ Note on Windows SmartScreen / Browser Warnings:**
> VoxForge binaries are built transparently on GitHub Actions. Releases are unsigned unless an Authenticode certificate is configured in the release pipeline; SmartScreen is very likely to show an "Unrecognized app" notice for unsigned releases, and Windows Defender SmartScreen or Chromium browsers may also show download warnings on new releases:
> * **Browser Download Notice**: Click `...` next to download -> **Keep** -> **Keep anyway**.
> * **SmartScreen Popup**: Click **More info** -> **Run anyway**.
> * **Instant Unblock via PowerShell**: Run `Unblock-File .\voxforge.exe` or use the [1-line installer](#-system-install--clean-uninstall) above.

---

## System Architecture

VoxForge is built as a high-performance modular workspace in Rust:

```
                          ┌────────────────────────┐
                          │   Client Application   │
                          │ (OpenAI SDK / Web / UI)│
                          └───────────┬────────────┘
                                      │ HTTP / WebSocket
                                      ▼
┌────────────────────────────────────────────────────────────────────────┐
│                              VOXFORGE DAEMON                            │
│                                                                        │
│  ┌───────────────────────┐             ┌────────────────────────────┐  │
│  │     voxforge-api       │             │      voxforge-hardware      │  │
│  │ (Axum 0.8 / Security) │             │ (CUDA/MPS/AVX Auto-Detect) │  │
│  └───────────┬───────────┘             └─────────────┬──────────────┘  │
│              │                                       │                 │
│              ▼                                       ▼                 │
│  ┌───────────────────────┐             ┌────────────────────────────┐  │
│  │   voxforge-pipeline    │◄────────────┤      Engine Scheduler      │  │
│  │  (DAG Graph Runner)   │             │   (Tiered Auto-Fallback)   │  │
│  └───────────┬───────────┘             └─────────────┬──────────────┘  │
│              │                                       │                 │
│              ▼                                       ▼                 │
│  ┌───────────────────────┐             ┌────────────────────────────┐  │
│  │     voxforge-audio     │             │       voxforge-engine       │  │
│  │ (Normalizer/WAV/MP3)  │◄────────────┤  (Piper/Kokoro/Edge/Studio) │  │
│  └───────────┬───────────┘             └────────────────────────────┘  │
│              │                                                         │
│              ▼                                                         │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │                           voxforge-core                           │  │
│  │      (DataStore: MemoryStore + JSON voice profiles)              │  │
│  └──────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────┘
```

For complete technical specifications, sequence diagrams, and lifecycle documentation, refer to:
- [Installation Guide](docs/installation.md)
- [User Manual & CLI Reference](docs/user-guide.md)
- [Architecture Deep-Dive](docs/architecture.md)
- [Model Context Protocol (MCP) Integration](docs/mcp.md)
- [UI/UX Wireframes & Component Specs](docs/wireframes.md)
- [REST & WebSocket API Reference](docs/api.md)
- [Client Recipes (cURL, Python, OpenAI SDK, Node, MCP)](docs/client-recipes.md)
- [Model Provenance, Checksums & Licences](docs/model-provenance.md)
- [Measured Benchmarks & Reproducible Methodology](docs/benchmarks.md)
- [Install VoxForge as an Agent](docs/install/agent.md)
- [Architecture Decision Records (ADRs)](docs/decisions/)

---

## 🛠️ Integrations & Developer Tools

### 1. AI Agent Integration via Model Context Protocol (MCP)

Connect Claude Desktop, Cursor, Google Antigravity, Windsurf, or Roo Code directly to VoxForge with zero manual compilation:

**Zero-Install via NPX (Windows x64, Linux x64, and macOS universal prebuilt binaries):**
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

**Or using the installed `voxforge` binary (or `cargo run` from source):**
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
*Equips AI agents with 19 speech tools (`synthesize_speech`, `clone_voice`, `refine_voice`, `transcribe_audio`, `speech_to_speech`, `execute_pipeline`, `manage_pronunciation`, `refine_text`, `embed_watermark`, `verify_watermark`, `list_voices`, `list_models`, `install_model`, `benchmark_engine`, `get_cluster_status`, `check_audio`, `parse_manuscript`, `export_voice_profile`, `import_voice_profile`), 4 resource streams, 2 prompts, and Streamable HTTP on `http://localhost:8080/mcp`.* See the [MCP Integration Guide](docs/mcp.md).

---

### 2. Docker Containers (All-in-One & Neural Stack)

Pull the release image (backend + embedded visual UI):

```bash
docker run -d --name voxforge -p 127.0.0.1:8080:8080 \
  -e VOXFORGE_HOST=0.0.0.0 -e VOXFORGE_API_KEY=<your-key> \
  -v voxforge-data:/app/data -v voxforge-models:/app/models \
  ghcr.io/amg555/voxforge:latest
```
The image binds loopback inside the container by default; the example publishes the port on host loopback only and requires `VOXFORGE_HOST=0.0.0.0` plus an API key inside the container.

Or build from a cloned repository:

```bash
docker compose up -d
```
Current storage uses in-memory `MemoryStore` for pipelines plus JSON voice profiles under the data directory (no external database service required). The neural stack compose file is a source-build path:
```bash
docker compose -f docker-compose.neural.yml up -d
```

---

### 3. Run Single Binary (CLI)

Download the release binary for your platform or build from source:

```bash
# Build binary
cargo build --release --bin voxforge

# Verify hardware environment
./target/release/voxforge hardware

# Run automated QA A/B benchmark between voices
./target/release/voxforge ab-test --iterations 3

# Start Model Context Protocol (MCP) server for LLM agents
./target/release/voxforge mcp

# Launch HTTP/WS server
./target/release/voxforge serve --port 8080 --data-dir ./data
```

### 4. OpenAI Drop-In Replacement

VoxForge provides a drop-in replacement for the OpenAI Audio Speech API (`/v1/audio/speech`).

Using `curl`:

Loopback requests need no `Authorization` header unless `VOXFORGE_API_KEY` is configured; when it is set, add `-H "Authorization: Bearer $VOXFORGE_API_KEY"`.

```bash
curl http://localhost:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{
    "model": "edge-tts",
    "input": "VoxForge is now operational.",
    "voice": "en-US-ChristopherNeural",
    "response_format": "wav",
    "speed": 1.0
  }' \
  --output test.wav
```

Using the official OpenAI Python SDK (the SDK requires a non-empty `api_key`; use your `VOXFORGE_API_KEY` if configured, otherwise any placeholder works on loopback):

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8080/v1",
    api_key=os.environ.get("VOXFORGE_API_KEY", "not-needed-on-loopback")
)

response = client.audio.speech.create(
    model="edge-tts",
    voice="en-US-AriaNeural",
    input="VoxForge returns audio through the OpenAI-compatible endpoint."
)

response.stream_to_file("speech.wav")
```

---

### 5. n8n Workflow Automation Integration

Connect VoxForge to [n8n](https://n8n.io) to automate speech pipelines, customer voice replies, and multi-speaker podcast generation:

- **OpenAI Node (Drop-in)**: Point your n8n OpenAI node's Base URL to `http://localhost:8080/v1` to generate speech without changing your existing workflow logic.
- **HTTP Request Node**: Invoke `POST http://localhost:8080/v1/audio/speech` with response format set to `File (Binary)` to dispatch audio to Telegram, WhatsApp, Slack, or Discord bots.
- **Webhook DAG Execution**: Trigger full multi-speaker DAG pipelines with `POST http://localhost:8080/v1/pipeline/execute` passing exported pipeline JSON.
- **Automated Voice Cloning**: Conditionally clone caller voices via `POST http://localhost:8080/v1/voices/clone`.

---

## Engine Comparison Matrix

VRAM values are minimum/recommended targets; "speed" is qualitative because real-time factor depends on CPU, GPU, text length, and batch size. Full model cards, checksums, and license gates live in [TTS Engines & Models](docs/tts-engines.md) and [Model Provenance](docs/model-provenance.md).

| Engine / Model | Runtime | RAM / VRAM | Speed | Voice Cloning | License / Notes |
|---|---|---|---|---|---|
| `edge-tts` | Cloud relay (Rust WebSocket) | ~128 MB / 0 | Fast network | No | Microsoft service terms; text leaves device; first-use disclosure |
| `piper-tts` | Native Piper C++ ONNX (or Python runtime) | 512 MB / 0 | Very fast on CPU | No (preset voices) | Piper C++ MIT; bundled espeak-ng GPL-3.0-or-later; `piper-tts` Python 1.9.2 GPL-3.0-or-later; per-voice terms |
| `kokoro` | CPU/GPU ONNX + optional Python sidecar | 2 GB / 0–4 GB | Fast on CPU/entry GPU | No (curated voicepacks) | Apache-2.0 |
| `qwen3-tts` | VoxForge Studio Engine: native Rust + optional neural sidecars | 1–4 GB / 4 GB ideal | Fast native; backend-dependent | Sidecar-gated reference cloning; explicit non-neural Tone Match opt-in | Legacy ID retained; AGPL-3.0 VoxForge code; sidecar backend licenses vary (OmniVoice/F5 CC-BY-NC require acknowledgment) |
| `pocket-tts` | CPU-first Python sidecar (`pocket-tts==4.0.1`) | 1 GB / 0 | Very fast on CPU | Preset only with non-gated weights; yes with gated `kyutai/pocket-tts` + HF auth | CC-BY-4.0 weights / MIT code; ~219 MB English weights |
| `voxcpm2` | Optional isolated Python 3.10–3.12 + CUDA 12+ | 8 GB / 8 GB | Heavy; GPU recommended | Yes (reference-conditioned) | Apache-2.0; ~4.6 GB + ~377 MB AudioVAE; not in default pins |
| `chatterbox-turbo` | PyTorch sidecar | 4 GB / 4 GB | Very fast (GPU) | Yes | MIT; English-focused |
| `omnivoice-base` | PyTorch sidecar | 4 GB / 4 GB | Slow on CPU; medium GPU | Yes (600+ languages) | Apache-2.0 code / CC-BY-NC weights — restricted, explicit acknowledgment |
| `f5-tts-v1` | PyTorch sidecar | 4 GB / 4 GB | Medium (GPU) | Yes | CC-BY-NC-4.0 weights — restricted, explicit acknowledgment |
| `kitten-tts-2` | Python sidecar | 1 GB / 0 | Fast on CPU | No (synthesis-only sidecar path) | Stellon Labs Community License — restricted, explicit acknowledgment |
| `canto-tts-nano` | Python sidecar | 1 GB / 0 | Fast on CPU | No | Apache-2.0; Cantonese/English |

---

## Hardware Profiler

VoxForge probes real host capabilities at startup and maps them to a deterministic tier. It does **not** invent a GPU from environment variables or registry hints:

- **CPU**: brand, physical cores, logical threads, and runtime SIMD flags (`AVX`, `AVX2`, `AVX-512`, `NEON`).
- **Memory**: total and available system RAM from `sysinfo`.
- **NVIDIA GPUs**: parsed from `nvidia-smi --query-gpu=name,memory.total`; malformed output is ignored and no GPU is reported if the probe fails.
- **Apple Silicon**: on macOS `aarch64`, the integrated GPU is reported as Metal/MPS using the real installed unified-memory size (not a hardcoded value).
- **No fabricated accelerators**: no `CUDA_PATH`-derived fake GPU, no assumed Windows DirectML adapter, and no hardcoded 16 GB Apple VRAM.

Tier assignment (`HardwareProbe::determine_tier`):

| Tier | Criteria | Recommended Engine IDs |
|---|---|---|
| **Tier 1: Minimal** | No CUDA/MPS GPU, no AVX2/NEON, RAM < 6 GB | `piper-tts`, `edge-tts` |
| **Tier 2: Standard** | AVX2 or NEON, or RAM >= 6 GB (below Tier 3) | `piper-tts`, `pocket-tts`, `kokoro`, `edge-tts` |
| **Tier 3: Pro** | CUDA/MPS GPU with >= 4 GB VRAM, or RAM >= 12 GB (below Tier 4) | `kokoro`, `piper-tts`, `pocket-tts`, `edge-tts` |
| **Tier 4: Workstation (`TIER_4_ENTERPRISE`)** | CUDA/MPS GPU with >= 8 GB VRAM **and** RAM >= 16 GB | `qwen3-tts`, `kokoro`, `piper-tts`, `edge-tts` |

To inspect system capability:

```bash
voxforge hardware
```

Example output:
```
=== VoxForge Hardware Analysis ===
OS:                  Windows
Architecture:        x86_64
CPU:                 AMD Ryzen 9 5900X 12-Core Processor
Physical Cores:      12
Logical Threads:     24
Total System RAM:    32768 MB
Available RAM:       24120 MB
SIMD Capabilities:   AVX: true, AVX2: true, AVX-512: false, NEON: false
GPU Adapters:        1
  [0] NVIDIA GeForce RTX 3080 (VRAM: 10240 MB) [CUDA: true, MPS: false, DirectML: false]
---------------------------------
Assigned Tier:       TIER_4_ENTERPRISE
Recommended Engines: qwen3-tts, kokoro, piper-tts, edge-tts
```

---

## Visual Pipeline Nodes

The visual workflow editor (`ui/`) supports real-time DAG composition:

- **Text Input / Ingestion**: Raw text, Markdown parser, SSML injector, Document chunker.
- **Voice Allocation**: Regex-based speaker detection (`Alice: ...`, `Bob: ...`), dynamic voice assigner.
- **Audio Processing**: Pitch shift, tempo scale, stereo panning, dynamic range compressor.
- **Assembly**: Concatenation with configurable crossfades, background music ducking, stem export.

---

## Project Structure

```
voxforge/
├── Cargo.toml                  # Virtual workspace manifest
├── README.md                   # Project overview & documentation index
├── docker-compose.yml          # Container configuration
├── docs/
│   ├── architecture.md         # Full architecture diagrams & specifications
│   ├── wireframes.md           # Visual UI specifications & layout blueprints
│   ├── api.md                  # REST & WebSocket API documentation
│   └── decisions/              # Architecture Decision Records (ADR-001 - 005)
├── crates/
│   ├── voxforge-core/           # Domain models, DataStore trait, error taxonomy
│   ├── voxforge-hardware/       # CPU/GPU hardware detection & tier assignment
│   ├── voxforge-engine/         # TTS Engine traits, registry, Edge-TTS, sidecar-gated Studio Engine
│   ├── voxforge-router/         # SLA policy routing and multi-objective scoring
│   ├── voxforge-pronunciation/  # Text normalization and custom pronunciation dictionary
│   ├── voxforge-audio/          # Audio manipulation, transcoding, DSP & metrics
│   ├── voxforge-pipeline/       # DAG execution engine, time stretch, dubbing/audiobook templates
│   ├── voxforge-benchmark/      # Engine benchmarking sentence suite & scorecard store
│   ├── voxforge-worker/         # Distributed cluster worker pool & lease management
│   ├── voxforge-asr/            # Automated Speech Recognition abstraction, Whisper, VAD
│   ├── voxforge-catalog/        # Open-weights model catalog & hardware validation
│   ├── voxforge-mcp/            # Model Context Protocol JSON-RPC 2.0 stdio server
│   ├── voxforge-api/            # Axum REST & WebSocket server, OpenAPI 3.1, metrics
│   └── voxforge-cli/            # Unified CLI binary (serve, synth, hardware, bench, ab-test, mcp)
└── ui/                         # React 19 + TypeScript + Tailwind UI
```

---

## Development & Testing

### Prerequisites

- Rust 1.80+ (`cargo`, `rustc`)
- Node.js 20+ & npm (for Web UI development)
- No external database is required (pipelines are in-memory; voice profiles are JSON files). Python 3.10+ is optional and only needed for neural sidecar runtimes.

### Running Rust Workspace Tests

The workspace test suite covers acoustic quality metrics, DAG scheduling, topological sorting, storage isolation, hardware tiering, voice cloning, SSRF/update integrity verification, ASR transcriptions, model catalogue checksum pinning, MCP protocol, and REST/WebSocket API endpoints:

```bash
# Run all unit and integration tests across crates
cargo test --workspace

# Run dedicated audio metrics and QA benchmark tests
cargo test -p voxforge-audio --lib metrics
cargo test -p voxforge-engine --lib ab_test
cargo test -p voxforge-api --lib tests

# Run security linting
cargo clippy --workspace -- -D warnings
```

---

## Security Policy

VoxForge treats audio generation security with rigor:
- **Secret Handling**: Daemon master configs, model downloads, and server-side environment secrets stay on the host. When you explicitly enter an optional router BYOK key (`voxforge_api_key`) or `--api-key` daemon bearer token (`voxforge_server_token`) in the browser UI, the SPA stores it in browser `localStorage` for convenience — avoid entering secrets on shared or untrusted browsers.
- **Input Sanitization**: Text and SSML input is validated against injection attacks and buffer overrun limits.
- **Path Traversal Protection**: Export directories, custom audio models, and voice assets are strictly scoped to designated storage roots.
- **Rate Limiting**: Configurable token bucket rate limiting prevents denial-of-service on local inference engines.

To report security vulnerabilities, please contact `amgt503@gmail.com`.

---

## License

VoxForge is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). See [LICENSE](LICENSE) for the full license text and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for third-party Rust, Piper C++, optional Python, UI, and model-backend notices.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more details.

If you run a modified version of VoxForge as a network service, the AGPL requires you to offer its users the corresponding source code (see sections 5 and 13 of the license). Model weights downloaded by VoxForge remain governed by their own upstream licenses; see [Model Provenance, Checksums & Licences](docs/model-provenance.md). VoxForge does not bundle third-party weights, requires explicit acknowledgment for restricted/non-commercial or unverified models, and gates cloud engines such as Edge-TTS behind a first-use disclosure.
