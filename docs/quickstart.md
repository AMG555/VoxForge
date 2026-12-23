# Quickstart

Get VoxForge running locally and synthesize your first audio file in under 2 minutes.

---

## 1. Install & Launch

### Option A: `npx` (Fastest)
```bash
npx voxforge serve --open
```

### Option B: Desktop App / Release Binary
Download the latest release binary for Windows, macOS, or Linux, or run from source:
```powershell
# Windows (PowerShell)
.\run.bat

# Linux / macOS
./run.sh
```

### Option C: Docker
```bash
VOXFORGE_API_KEY="$(openssl rand -hex 32)" docker compose up -d
```
Compose binds only to `127.0.0.1:8080` and requires `VOXFORGE_API_KEY`; the optional `--profile db` starts a standalone Postgres 16 container that requires `POSTGRES_PASSWORD` and is not wired to VoxForge storage yet (current storage is in-memory `MemoryStore` plus JSON voice profiles under the data directory).

For full installation options including the optional Python neural sidecar, see [installation.md](./installation.md).

---

## 2. Verify Health

```bash
curl http://localhost:8080/health
```

Expected response: `200 OK` with server status and version info.

Open the embedded web UI at `http://localhost:8080` or the interactive OpenAPI explorer at `http://localhost:8080/docs`.

---

## 3. Generate Your First Speech File

```bash
curl http://localhost:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{
    "model": "edge-tts",
    "voice": "en-US-AriaNeural",
    "input": "VoxForge is running locally with studio-grade audio.",
    "response_format": "wav"
  }' \
  --output hello.wav
```

---

## 4. Connect an AI Agent (MCP)

Add VoxForge to Cursor, Claude Code, or Codex using the HTTP MCP endpoint (`http://localhost:8080/mcp`) or stdio (`voxforge mcp`):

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

See [MCP Reference](./mcp.md) for all 19 tools, 4 resources, and 2 prompts.

---

## Next Steps

- [Local API Overview](./local-api.md) — OpenAI SDK drop-in setup.
- [Call Local Speech](./call-local-speech.md) — Streaming and WebSocket recipes.
- [Voice Cloning Guide](./guides/voice-cloning.md) — Clone a voice from a short sample.
- [Choosing an Engine](./engine-choice.md) — Pick the right engine for latency vs. fidelity.
