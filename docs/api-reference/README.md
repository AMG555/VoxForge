# API Reference Overview

Modular REST & WebSocket API reference derived from `crates/voxforge-api/src/routes/mod.rs`.

- **Base URL**: `http://localhost:8080`
- **Live Explorer**: `GET /docs` (Scalar UI)
- **OpenAPI 3.1 Schema**: `GET /openapi.json`
- **Single-File Full Spec**: [docs/api.md](../api.md)

## Sections

| Section | Endpoints Covered |
|---|---|
| [Audio](./audio.md) | Speech synthesis, streaming, WS, ASR, voice conversion, telephony stub (`501`) |
| [Voices & Cloning](./voices.md) | Voices, design, import/export, compose, cloning, profiles, identities |
| [Dubbing & Refinement](./dubbing.md) | Multi-speaker dubbing, text refinement, pipeline execution, A/B QA |
| [Long-Form Jobs](./long-form.md) | Manuscript parsing, checkpoints, job resumption |
| [Engines, Models & Benchmarks](./engines-and-models.md) | Models inventory, catalog installs, max setup, benchmarks, Voice CI |
| [Pronunciation](./pronunciation.md) | Dictionary CRUD, lexicon import/export, text apply |
| [Watermarking](./watermarking.md) | Embed & verify provenance watermarks |
| [MCP over HTTP](./mcp.md) | Streamable HTTP JSON-RPC 2.0 endpoint (`/mcp`) |
| [System & Settings](./system-and-settings.md) | Health, metrics, updates, restart, runtimes, setup wizard |
| [Distributed Workers](./distributed-workers.md) | Cluster worker registration, heartbeat, management |
