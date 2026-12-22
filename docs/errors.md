# Errors & Troubleshooting

Common HTTP status codes, runtime diagnostics, and platform-specific gotchas.

---

## HTTP Status Codes

| Status | Meaning | Common Cause |
|---|---|---|
| `400 Bad Request` | Invalid input payload | Missing required field, unsupported `response_format`, text > 50,000 chars, or invalid pitch/speed range. |
| `401 Unauthorized` | Auth failure | Missing or invalid `Authorization: Bearer` / `x-api-key` when `VOXFORGE_API_KEY` is set. |
| `404 Not Found` | Resource missing | Unknown voice profile ID, model ID, checkpoint ID, or worker ID. |
| `405 Method Not Allowed` | Wrong HTTP method | Sending `GET /mcp` when server has no SSE stream (use `POST /mcp`). |
| `500 / 502` | Engine / sidecar error | Neural sidecar unreachable, missing local model weights, or synthesis failure. |

---

## Diagnostics Endpoints

- `GET /health` — Basic liveness check.
- `GET /health/ready` — Readiness probe including subsystem checks.
- `GET /v1/system/runtimes` — Host runtime diagnostics (Python, `uv`, sidecar availability).
- `GET /v1/system/setup-status` — First-run setup wizard status.

---

## Known Gotchas

1. **Windows PowerShell `cargo test` exit code 1**: Cargo writes progress to stderr; PowerShell may report exit code 1 even when all tests pass. Always check stdout for `N passed; 0 failed` or use `.\run_tests.bat`.
2. **UI changes not visible**: `voxforge-api` embeds `crates/voxforge-api/ui_dist/` at compile time. Always run `npm run ui:build` (not `cd ui && npm run build`) and rebuild the Rust binary.
3. **Sidecar offline**: `qwen3-tts` works without Python using its Rust DSP cloning pipeline. Start the optional sidecar via `POST /v1/system/sidecar/start` or `.\run_neural_sidecar.bat` for higher-fidelity neural cloning.
4. **Devanagari routing**: All Devanagari script routes to `hi-IN` (best available Edge-TTS voice).
