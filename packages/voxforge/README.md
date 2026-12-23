# voxforge

Unified hardware-adaptive speech synthesis workstation, voice cloning studio, and DAG audio pipeline runner.

## Zero-Install Quick Start

Run the entire visual workstation and API server instantly via `npx`:

```bash
npx github:AMG555/VoxForge
```

This automatically:
1. Detects your operating system and CPU architecture.
2. Downloads the matching native binary with embedded workstation UI.
3. Launches the local daemon on `http://localhost:8080`.
4. Opens your default web browser directly into the visual workstation.

## CLI Usage

Forward any VoxForge CLI command directly through the runner:

```bash
# Direct speech synthesis to WAV file
npx github:AMG555/VoxForge synth "Acoustic neural synthesis operational." -o hello.wav

# System compute & hardware acceleration probe
npx github:AMG555/VoxForge hardware

# Speech-to-text transcription with subtitle generation
npx github:AMG555/VoxForge transcribe lecture.wav --format srt --out subtitles.srt

# Reference-conditioned voice cloning (requires ready neural sidecar, or --tone-match)
npx github:AMG555/VoxForge clone --name "Nova" --audio sample.wav --out nova.json

# Local model inventory
npx github:AMG555/VoxForge models list

# MCP server over stdio (for Claude Desktop, Cursor, etc.)
npx github:AMG555/VoxForge mcp
```

## License

GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). See [LICENSE](LICENSE) for the full license text and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for third-party notices.
