# Contributing to VoxForge

Thank you for your interest in contributing to VoxForge! Whether you are fixing a bug, adding new neural TTS engines, improving the audio workstation UI, or writing documentation, all contributions are welcome.

---

## Code of Conduct

Please read and follow our [Code of Conduct](CODE_OF_CONDUCT.md) in all project interactions.

---

## Development Setup

### Prerequisites

- **Rust**: 1.80+ (`rustup default stable`)
- **Node.js**: 20+ & npm (for UI development)
- **Git**
- *(Windows optional)*: Inno Setup 6 for building the Windows installer

### Build and Run

1. **Clone the repository**:
   ```bash
   git clone https://github.com/AMG555/VoxForge.git
   cd VoxForge
   ```

2. **Run tests**:
   ```bash
   cargo test --workspace
   ```

3. **Check formatting and lints**:
   ```bash
   cargo fmt --all --check
   cargo clippy --workspace --all-targets -- -D warnings
   ```

4. **Run the Studio locally**:
   ```bash
   cargo run -p voxforge-cli -- serve --open
   ```

---

## How to Contribute

### 1. Reporting Bugs
Check existing [Issues](https://github.com/AMG555/VoxForge/issues) before opening a new one. Provide:
- OS and architecture (e.g. Windows 11 x64, Ubuntu 24.04)
- Exact steps to reproduce
- Expected vs actual behavior
- Relevant log output

### 2. Suggesting Features & Engine Adapters
We welcome ideas for new engines, audio processing nodes, or UI workflows!
- Open a feature request on [Discussions](https://github.com/AMG555/VoxForge/discussions) or [Issues](https://github.com/AMG555/VoxForge/issues).

### 3. Pull Requests
- Branch from `main` with descriptive name (`fix/audio-buffer-overflow`, `docs/add-engine-guide`).
- Keep PRs focused on a single change.
- Ensure `cargo test --workspace` and `cargo fmt --all --check` pass.
- Submit PR against `main`.

---

## Architecture Overview

- `crates/voxforge-core`: Domain models, audio buffers, error taxonomy, `DataStore` trait.
- `crates/voxforge-engine`: TTS engine adapters (Piper, Kokoro, Edge-TTS, VoxForge Studio Engine, OpenAI router).
- `crates/voxforge-api`: Axum REST/WebSocket server, embedded Studio UI, OpenAPI, MCP HTTP bridge.
- `crates/voxforge-audio`: DSP, mastering, watermarking, media demux/mux.
- `crates/voxforge-catalog`: Curated model catalogue, checksum-verified downloads.
- `crates/voxforge-mcp`: JSON-RPC 2.0 MCP server (19 tools, 4 resources, 2 prompts).
- `crates/voxforge-cli`: Unified CLI (`serve`, `synth`, `bench`, `ab-test`, `models`, `mcp`, `update`).
- `ui/`: React 19 + TypeScript + Tailwind Studio (embedded from `crates/voxforge-api/ui_dist/`).

See `AGENTS.md` for the canonical module map and the gotchas that bite most often.

---

## Commit & PR Conventions

- Use conventional commits: `fix(api): ...`, `feat(engine): ...`, `docs: ...`,
  `ci: ...`, `chore(release): ...`.
- Keep each commit atomic and buildable; do not mix a refactor with a behaviour
  change.
- Run the same gates CI runs before pushing:

  ```bash
  cargo fmt --all --check
  cargo clippy --workspace --all-targets -- -D warnings
  cargo test --workspace
  npm --prefix ui run lint
  npm run ui:build   # only if ui/ changed; commit crates/voxforge-api/ui_dist/
  ```

- Do not weaken a test, a lint, or a checksum pin to get a green build. If a
  gate looks wrong, say so in the PR instead of editing it.
- New model catalogue entries must include a pinned `sha256`, `license`, and
  `license_url`; `cargo test -p voxforge-catalog` enforces this.
