# Models & Settings Guide

Manage local model weights, runtime diagnostics, optional sidecar provisioning, and verified self-updates.

---

## 1. Model Catalog

Browse, install, and uninstall local TTS/ASR weights:

- `GET /v1/catalog/models` — List all catalog models.
- `GET /v1/catalog/models/{id}` — Inspect a model.
- `POST /v1/catalog/models/{id}/install` — Install weights.
- `DELETE /v1/catalog/models/{id}` — Uninstall weights.
- `GET /v1/catalog/installs` — Track active/past install jobs.
- `GET /v1/catalog/max-setup` / `POST /v1/catalog/max-setup/install` — View and install the recommended full setup plan.

### License and cloud gates

- Every catalog item reports `license_risk` (`permissive`, `restricted`, or `unknown`). Restricted and unknown models require explicit acknowledgment before install: tick the dialog in the UI, pass `?acknowledge_license=true` to the API, use `acknowledge_license: true` in MCP `install_model`, or run `voxforge models install <id> --acknowledge-license`.
- Max setup excludes restricted/unknown models by default and reports them in `skipped_restricted_ids`; the catalog offers an explicit “Include N restricted…” review flow.
- Edge-TTS is a Microsoft cloud relay. The Voice Lab shows a first-use disclosure before the first Edge-TTS render; the acknowledgment is stored locally in the browser. For offline/private work, choose Piper or Kokoro.
- Optional Python sidecar packages are pinned to exact `==` versions; backend conflicts (for example Chatterbox vs OmniVoice `transformers` pins) should be installed in isolated environments. See [Model Provenance](../model-provenance.md) and [TTS Engines](../tts-engines.md).

---

## 2. Runtime Diagnostics & Sidecar

- `GET /v1/system/runtimes` — Probe host runtimes (Python, `uv`, CUDA/CPU, sidecar).
- `POST /v1/system/sidecar/start` — Launch the optional Python neural sidecar.
- `POST /v1/system/runtimes/install` / `install-native` — Install allowlisted runtime packages.

---

## 3. Self-Updates & Controlled Restart

VoxForge supports SHA-256 verified updates:

- `GET /v1/system/update` — Check for updates.
- `GET /v1/system/update/progress` — Poll download/apply progress.
- `POST /v1/system/update/apply` — Apply verified update.
- `POST /v1/system/restart` — Trigger controlled server restart.
