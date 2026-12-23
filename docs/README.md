# VoxForge Documentation

Enterprise documentation and developer guides for **VoxForge** (`v0.14.0`) — a Rust-first, local-first AI speech synthesis, reference-conditioned voice cloning, transcription, dubbing, and MCP server platform with a native Tauri v2 desktop app.

> **Interactive OpenAPI Reference:** When VoxForge is running locally, visit [`http://localhost:8080/docs`](http://localhost:8080/docs) (Scalar UI) or fetch the raw schema at [`http://localhost:8080/openapi.json`](http://localhost:8080/openapi.json).

---

## Start Here

| Page | Description |
|---|---|
| [Quickstart](./quickstart.md) | Install, launch, and generate your first WAV in under 2 minutes. |
| [Local API](./local-api.md) | Connect OpenAI SDKs, `curl`, Python, and Node.js to `http://localhost:8080/v1`. |
| [Call Local Speech](./call-local-speech.md) | Copy-paste recipes for REST, chunked streaming, and WebSocket PCM synthesis. |
| [MCP Integration](./mcp.md) | Connect Cursor, Claude Code, Codex, and Windsurf to VoxForge's 19 MCP tools. |
| [Installation](./installation.md) | Desktop installer, CLI, npx launcher, Docker, and source builds. |
| [Agent Install Guide](./install/agent.md) | Automated setup instructions for AI coding agents. |
| [Third-Party Licenses](../THIRD_PARTY_LICENSES.md) | Core Rust/C++, Piper, Python sidecar, UI, and model-backend license notices. |

---

## Guides

Step-by-step workflows for every major capability in the desktop app and studio UI.

- [Guides Overview](./guides/README.md)
- [Getting Started](./guides/getting-started.md) — First launch, runtime setup wizard, and hardware probe.
- [Voice Cloning](./guides/voice-cloning.md) — Reference-conditioned cloning, refinement, `.voxpersona` export/import, and neural sidecar. (Deep technical reference: [voice-cloning.md](./voice-cloning.md))
- [Voice Design](./guides/voice-design.md) — Create synthetic voices, blend profiles, and compose in-character.
- [Dubbing & Multi-Speaker Scripts](./guides/dubbing.md) — Multi-voice script dubbing and speech-to-speech conversion.
- [Audiobooks & Long-Form](./guides/audiobooks.md) — Manuscript parsing, chapter checkpointing, and resumable rendering.
- [Models & Settings](./guides/models-settings.md) — Model catalog installs, max setup, runtime diagnostics, and self-updates.
- [Full User Guide](./user-guide.md) — End-to-end manual for all desktop and studio features.

---

## Core Concepts

| Topic | Description |
|---|---|
| [Choosing an Engine](./engine-choice.md) | Compare Edge-TTS, Kokoro-82M, Piper, VoxForge Studio Engine (legacy `qwen3-tts`), and optional Python sidecar models. |
| [TTS Engines Deep Dive](./tts-engines.md) | Architecture, voice tables, and cross-lingual script routing (130+ BCP-47 locales). |
| [Architecture](./architecture.md) | 15-crate Rust workspace, embedded SPA, `McpServer` singleton, and DSP pipeline. |
| [Authentication & Security](./authentication.md) | Opt-in Bearer / `x-api-key` auth, constant-time comparison, and loopback safety. |
| [Errors & Troubleshooting](./errors.md) | Standard error codes, exit codes, streaming failures, and Windows/Linux gotchas. |
| [Benchmarks](./benchmarks.md) | Latency, RTF, and hardware profiling metrics. |
| [Model Provenance](./model-provenance.md) | Model licenses, sources, and checksum verification. |
| [Code Signing & Verification](./CODE_SIGNING_AND_VERIFICATION.md) | Release integrity, SHA-256 checksums, and self-update trust model. |
| [Client Recipes](./client-recipes.md) | Integration snippets for OpenAI SDK, LiveKit, Twilio, and CLI pipelines. |

---

## API Reference

Modular reference mirroring `crates/voxforge-api/src/routes/mod.rs`. (Single-file spec: [api.md](./api.md))

- [API Reference Overview](./api-reference/README.md)
- [Audio (TTS, Streaming, WS, ASR, Conversion)](./api-reference/audio.md)
- [Voices & Voice Cloning](./api-reference/voices.md)
- [Dubbing & Text Refinement](./api-reference/dubbing.md)
- [Long-Form Jobs & Checkpoints](./api-reference/long-form.md)
- [Engines, Models & Benchmarks](./api-reference/engines-and-models.md)
- [Pronunciation Dictionary](./api-reference/pronunciation.md)
- [Audio Watermarking](./api-reference/watermarking.md)
- [MCP over HTTP](./api-reference/mcp.md)
- [System, Runtimes & Updates](./api-reference/system-and-settings.md)
- [Distributed Workers](./api-reference/distributed-workers.md)

---

## Architecture Decision Records (ADRs)

- [ADR-001: Rust Core Engine](./decisions/ADR-001-rust-core-engine.md)
- [ADR-002: Tri-Tier Persistence Datastore](./decisions/ADR-002-tri-tier-persistence-datastore.md)
- [ADR-003: Axum and OpenAI Drop-In Spec](./decisions/ADR-003-axum-and-openai-drop-in-spec.md)
- [ADR-004: Hardware-Adaptive Dispatch](./decisions/ADR-004-hardware-adaptive-dispatch.md)
- [ADR-005: Tauri v2 Desktop Architecture](./decisions/ADR-005-tauri-v2-desktop-architecture.md)
