---
name: voxforge
description: Install, run, and drive VoxForge — a local Rust speech workstation with a 19-tool MCP server for synthesis, voice cloning, transcription, and dubbing pipelines. Use when a user asks for local TTS, voice cloning, audio transcription, or agent speech tooling.
---

# VoxForge

VoxForge is a local-first speech server: a Rust daemon with an embedded React
Studio, an OpenAI-compatible HTTP API, and an MCP server (stdio or
`POST /mcp`). Native Piper/Kokoro/ONNX paths run offline. Edge-TTS is a cloud
relay; the update check contacts GitHub unless disabled.

Repository: <https://github.com/AMG555/VoxForge>
API + MCP reference: `docs/api.md`, `docs/mcp.md`

## Install and verify

Pick the first option that works on the machine:

```bash
# 1. Pre-built binary (no Rust toolchain)
npx github:AMG555/VoxForge serve --open

# 2. Container (backend + embedded Studio)
docker run -p 8080:8080 -v voxforge-data:/app/data ghcr.io/amg555/voxforge:latest

# 3. From source
git clone https://github.com/AMG555/VoxForge.git
cd VoxForge && cargo run --bin voxforge -- serve --open
```

Verify before doing anything else:

```bash
curl -fsS http://localhost:8080/health
curl -fsS http://localhost:8080/health/ready
```

`/health` returns `status: healthy` when the daemon is up. `/health/ready` reports
engine/model readiness; a missing optional sidecar is not a failure.

## Connect an agent

Stdio (Claude Desktop, Cursor, Windsurf, Cline):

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

Streamable HTTP (already running server):

```json
{
  "mcpServers": {
    "voxforge": {
      "type": "http",
      "url": "http://localhost:8080/mcp"
    }
  }
}
```

Omit the `headers` block when `VOXFORGE_API_KEY` is unset on loopback. When
authentication is enabled, add
`"headers": { "Authorization": "Bearer <your-voxforge-api-key>" }` using the same
token configured on the server.

The HTTP transport is gated by the same `VOXFORGE_API_KEY` bearer token as
`/v1/*`. Never expose it without a key.

## Tool cheat sheet

| Goal | Tool | Minimum arguments |
| --- | --- | --- |
| Speak text | `synthesize_speech` | `text`, `voice` |
| Clone from a sample | `clone_voice` | `name`, `reference_audio_path` (or `_base64`) |
| Transcribe / subtitles | `transcribe_audio` | `audio_path`, `response_format` |
| Voice conversion | `speech_to_speech` | `target_voice`, `source_audio_path` |
| Dubbing / audiobook | `execute_pipeline` | `template`, `input_text` |
| Fix names / acronyms | `manage_pronunciation` | `action` |
| Clean transcript | `refine_text` | `text` |
| Provenance mark | `embed_watermark` / `verify_watermark` | `audio_path` |
| Discover | `list_voices`, `list_models` | — |
| Install weights | `install_model` | model id from `list_models` |
| Benchmark | `benchmark_engine` | — |
| Health | `get_cluster_status`, `check_audio` | — |
| Manuscript → segments | `parse_manuscript` | `text` |
| Portable voice | `export_voice_profile` / `import_voice_profile` | profile id / path |

Full parameter tables: `docs/mcp.md`.

## Working rules

1. **Ask for an output path.** `synthesize_speech` returns audio as hex unless
   `output_file` is set (or `VOXFORGE_MCP_OUTPUT_MODE=files`). Hex audio floods
   model context and can truncate a response. Always pass `output_file` for
   takes longer than a sentence.
2. **Use a real voice.** Call `list_voices` before `synthesize_speech`; voice IDs
   differ per engine (`en-US-AriaNeural`, `piper-en-lessac-medium`, or a cloned
   profile id).
3. **Pick an engine you installed.** `list_models` shows what is on disk.
   `edge-tts` needs network; `piper`/`kokoro` run offline; cloning requires a
   ready cloning-capable optional Python sidecar (or explicit `allow_tone_match` opt-in).
4. **Check the length caps.** Text is bounded (50,000 chars HTTP, 100,000 MCP);
   oversized requests return RFC 7807 `ProblemDetails`, not a truncated file.
5. **Do not silently retry a checksum failure.** A pinned SHA-256 mismatch means
   upstream bytes changed or the transfer was corrupted. Report it; do not edit
   the pin to make the install pass.
6. **Licence-aware models.** Some catalogue weights are non-commercial
   (`omnivoice-base`, `f5-tts-v1`) or have custom terms (`kitten-tts-2`). Check
   `docs/model-provenance.md` before recommending a voice for paid work.

## HTTP equivalents

```bash
# Synthesis (add -H "Authorization: Bearer $VOXFORGE_API_KEY" if auth is enabled)
curl -fsS http://localhost:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{"model":"piper","voice":"piper-en-lessac-medium","input":"Hello from VoxForge."}' \
  --output hello.wav

# Transcription
curl -fsS http://localhost:8080/v1/audio/transcriptions \
  -F file=@hello.wav -F model=whisper-base
```

## Troubleshooting

- `connection refused`: the daemon is not running, or `VOXFORGE_HOST` binds a
  different interface. Start with `voxforge serve`.
- `401`: set the same `VOXFORGE_API_KEY` on the server and in the client header.
- `429`: lower concurrency or raise `VOXFORGE_RATE_LIMIT_RPM` (default 600/min).
- Install fails at `Verifying checksum`: the pinned file changed upstream or the
  download was corrupted. Re-run once; if it repeats, stop and report the model
  id and expected digest from `docs/model-provenance.md`.
- Studio shows a stale UI after source changes: run `npm run ui:build` — the UI
  is embedded from the committed `crates/voxforge-api/ui_dist/` artifact.
