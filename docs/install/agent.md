# Install VoxForge as an Agent

This page is written for an AI coding agent that has shell access. Follow the
steps in order and verify each one before moving on. Do not invent flags; if a
step fails twice, stop and report the exact command and output.

Repository: <https://github.com/AMG555/VoxForge>

## 1. Choose a launch path

Try these in order and keep the first that succeeds:

| Path | Command | Requirements |
| --- | --- | --- |
| npm runner | `npx github:AMG555/VoxForge serve --open` | Node.js 16+ |
| Container | `docker run -d -p 127.0.0.1:8080:8080 -e VOXFORGE_HOST=0.0.0.0 -e VOXFORGE_API_KEY=<your-key> -v voxforge-data:/app/data ghcr.io/amg555/voxforge:latest` | Docker (loopback-only publish + API key required) |
| Source | `git clone https://github.com/AMG555/VoxForge.git && cd VoxForge && cargo run --bin voxforge -- serve --open` | Rust 1.80+, Node 20+ for UI rebuilds |

Windows source builds need the MSVC toolchain. The repository ships
`run.bat` / `run_tests.bat` / `scripts/cargo_msvc.bat` wrappers that load the
Visual Studio environment; prefer them over a bare `cargo` call on Windows.

## 2. Verify the daemon

```bash
curl -fsS http://localhost:8080/health
```

Expected: JSON with `"status":"healthy"`. Then check readiness:

```bash
curl -fsS http://localhost:8080/health/ready
```

Readiness may report optional engines as unavailable. That is not a failed
install; it means the PyTorch sidecar or a model weight is not present.

If the Studio is needed, open <http://localhost:8080>. The UI is embedded in the
binary (`crates/voxforge-api/ui_dist/`), so no separate UI server is required.

## 3. Connect MCP

### stdio (recommended for desktop agents)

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

If VoxForge is already installed on PATH:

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

### Streamable HTTP

```json
{
  "mcpServers": {
    "voxforge": {
      "type": "http",
      "url": "http://localhost:8080/mcp",
      "headers": { "Authorization": "Bearer <your-voxforge-api-key>" }
    }
  }
}
```

Omit the `headers` block when `VOXFORGE_API_KEY` is unset on loopback. Set
`VOXFORGE_API_KEY` on the server to the same token when authentication is
enabled. An unauthenticated public bind exposes speech synthesis and
file-writing tools to the network.

## 4. Smoke-test the tool surface

Ask the agent to call, in order:

1. `list_voices` — confirms the MCP server is reachable and returns voices.
2. `list_models` — shows which weights are installed.
3. `synthesize_speech` with `text: "VoxForge is online."`, a voice from step 1,
   and `output_file` pointing into a scratch directory.

A successful call returns a file path and duration. Always use `output_file` for
anything longer than a sentence; inline audio is hex-encoded and will flood the
context window.

## 5. Optional: install weights

`install_model` downloads with progress and verifies the pinned SHA-256 before
the file is moved into place. Every curated entry is pinned (see
`docs/model-provenance.md`). Restricted or unknown-licence models require
`acknowledge_license: true`, and the default max-setup plan excludes them
unless acknowledged. For shared or multi-tenant hosts set:

```bash
VOXFORGE_REQUIRE_MODEL_CHECKSUMS=1
```

This makes an unpinned install fail closed. Do not disable it to work around a
checksum mismatch — report the model id and the expected digest instead.

## 6. Optional: disable outbound calls

| Variable | Effect |
| --- | --- |
| `VOXFORGE_DISABLE_UPDATE_CHECK=1` | No GitHub release check at startup. |
| `VOXFORGE_SIDECAR_URL=off` | Never probe the Python neural sidecar. |
| `VOXFORGE_ALLOWED_HOSTS` | Restrict accepted `Host` headers. |
| `VOXFORGE_ALLOWED_ORIGINS` | Restrict CORS origins. |

Edge-TTS synthesis itself is a Microsoft cloud call. Choose `piper`, `kokoro`, or
another local engine when the audio must never leave the machine.

## 7. What to report back

- Which launch path worked.
- The output of `/health` and `/health/ready`.
- Whether MCP `list_voices` succeeded.
- Any checksum or model-install error verbatim.

Do not claim the install works from a successful `curl /health` alone; the
synthesis smoke test in step 4 is the proof.
