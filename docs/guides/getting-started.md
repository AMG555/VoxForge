# Getting Started Guide

Walk through your first launch of VoxForge, runtime setup, and first audio export.

---

## 1. Launch VoxForge

Start the desktop app or local server:

- **npx**: `npx voxforge serve --open`
- **Windows**: `.\run.bat`
- **Linux / macOS**: `./run.sh`
- **Docker**: `VOXFORGE_API_KEY="<your-key>" docker compose up -d` (binds only to `127.0.0.1:8080` and requires `VOXFORGE_API_KEY`)

The embedded React SPA opens at `http://localhost:8080`.

---

## 2. First-Run Setup Wizard

On first launch, VoxForge checks host runtimes via `GET /v1/system/setup-status` and `GET /v1/system/runtimes`:

- **Rust Core** works immediately with no Python required for core synthesis.
- **Optional Python Sidecar** (`scripts/neural_sidecar.py`) can be provisioned through the wizard (managed `uv`/Python environment) or pointed to an existing remote URL.

---

## 3. Synthesize Your First Clip

1. Select an engine (`edge-tts` for fastest setup, `piper` for offline CPU, `qwen3-tts` / VoxForge Studio Engine for cloning with a ready neural sidecar or explicit Tone Match opt-in).
2. Pick a voice (130+ BCP-47 locales supported).
3. Enter text, adjust speed/pitch/loudness (`-14.0` LUFS for podcasting).
4. Click **Synthesize** and play or download the WAV.

---

## Next Steps

- [Voice Cloning Guide](./voice-cloning.md)
- [Models & Settings](./models-settings.md)
- [Local API](../local-api.md)
