# Changelog

All notable changes to VoxForge are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning: [Semantic Versioning](https://semver.org/).

---

## [0.14.32] — 2027-01-03

### Removed
- **Experimental `.voxpack` baking & `pocket-tts-multilingual` catalog entry** (`voxpack.rs`, `voxpack_bake.rs`, `POST /v1/voices/profiles/{id}/voxpack`, MCP `bake_voice_pack`, sidecar `/bake`, `Bake .voxpack` UI action): removed after live benchmarks showed lower clone fidelity than OmniVoice and export-only limits. Keeps **`.voxpersona`** as the single portable voice-transfer format and keeps regular Kyutai **`pocket-tts`** intact.
- Removed unused download-filename helpers in `crates/voxforge-api/src/routes/cloning.rs` and unused `sha2`/`hex` dependencies from `crates/voxforge-core/Cargo.toml`.
- Synced MCP tool counts from **35 → 34** across server, UI, manifests, README, and docs.

### Fixed
- **13× faster offline `/health` probe** (`crates/voxforge-api/src/routes/health.rs`): probe sidecar ports concurrently (`join_all`, `250 ms` timeout) and report `Ok(false)` as `unavailable` (offline latency `3,638 ms → 279 ms`).
- **GPU detection retry** (`crates/voxforge-hardware/src/probe.rs`): retry `nvidia-smi` once (`150 ms`) on transient miss when binary exists.
- **Migrated 273 error URIs** from `https://voxforge.org/errors/` to `https://www.voxforge.run.place/errors/` across crates and docs.
- **Filler comma cleanup & inline cue tokenization** (`refine.rs`, `voiceHelpers.ts`): strip dangling commas left around removed English fillers; split attached cue tags and fold orphaned punctuation chips.
- **Honest UI/OpenAPI status copy**: `Navigation.tsx` (`5 voice engines registered`), `ModelCatalog.tsx` (`Installed · starts on demand`), `AgentBeacon.tsx` (`Streamable HTTP Endpoint` / `HTTP POST`), `docs.rs` + `openapi.rs` (`GET /mcp` returns `405`).

### Changed
- Version `0.14.32` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.31] — 2027-01-02

### Added
- **Opt-in expressive delivery controls across Audiobooks, Dubbing, and Story Timeline** (`ui/src/utils/expressionPresets.ts`, `ui/src/components/common/ExpressionToolbar.tsx`): shared `Delivery style` preset dropdown (`Default`, `Whisper / Secret`, `Storyteller / Dramatic`, `Urgent / Excited`, `Cheerful / Warm`, `Calm / Melancholic`, `Tense / Angry`, `Authoritative / Deep`, `Soothing / Tender`), cue chips, and idempotent `Suggest cues` preview (`Apply` / `Dismiss`) — zero silent rewrites, empty `instruct` omitted from payloads and cache fingerprints.
- **Storytelling mood aliases in pure-Rust DSP** (`crates/voxforge-audio/src/dsp/modulation.rs`): `secret`, `hushed`, `conspiratorial`, `melancholy`, `sorrow`, `grief`, `angry`, `furious`, `fierce`, `tense`, `soothing`, `comforting`, and `tender`.

### Fixed
- **`.voxpack` lazy sidecar start & recovery UX** (`crates/voxforge-api/src/routes/cloning.rs`, `crates/voxforge-engine/src/voxpack_bake.rs`, `ui/src/components/voices/VoiceLab.tsx`): `POST /v1/voices/profiles/{id}/voxpack` now calls `begin_request_lease()` + `ensure_ready_for_request()`, surfaces actionable offline errors with a toast recovery button (`Start OmniVoice (:9000)` / `Start IndicF5 (:9000)` / `Runtime Setup`), and refreshes live sidecar status immediately after a bake succeeds.
- **Honest live sidecar status badges** (`ui/src/store/uiSlice.ts`, `ui/src/components/desktop/TitleBar.tsx`, `ui/src/services/engineMetadata.ts`, `ui/src/components/voices/VoiceLab.tsx`): `TitleBar` reflects live sidecar state (`Offline` / `Starting` / `Error` instead of a false green dot), offline CUDA hosts report `GPU Ready · Sidecar Offline` (`tier: good`), and Voice Lab header badge uses merged `neuralSidecar` state colored by `fit.tier`.
- **Edge-TTS empty audio stream crash after inline cues** (`crates/voxforge-api/src/routes/speech.rs`, `crates/voxforge-api/src/routes/dub.rs`): skip punctuation-only segments (such as `.` after `[sigh]` or `".` after `[/whisper]`) via `has_speakable_text()` across REST, `/stream`, `/ws`, and `/v1/audio/dub`.
- **Audiobooks re-render after delivery style change** (`ui/src/components/studio/AudiobooksStudio.tsx`): clear stale in-session chapter audio when changing default or per-chapter `Delivery style` so `Render` immediately re-enables (original WAV stays cached under its old fingerprint).
- Synced remaining `34-tool` → `35-tool MCP server` metadata in `ui/index.html` and embedded `ui_dist/`.

---

## [0.14.30] — 2027-01-02

### Fixed
- **`.voxpack` downloads now use the voice profile display name**: `POST /v1/voices/profiles/{id}/voxpack` emits a sanitized display-name `Content-Disposition` (for example `tstclone222.voxpack`) with profile-ID fallback, Windows reserved-name guards, and RFC 5987 `filename*` encoding for Unicode names. The Studio UI now prefers `filename*` when saving `.voxpack` and batch ZIP downloads, while the server-side cache path remains keyed by profile ID for stable collision-free storage.

### Changed
- Version `0.14.30` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.29] — 2027-01-02

### Added
- **Portable `.voxpack` baking & 35th MCP tool (`bake_voice_pack`)**: added `crates/voxforge-core/src/voxpack.rs`, `crates/voxforge-engine/src/voxpack_bake.rs`, `POST /v1/voices/profiles/{id}/voxpack`, Pocket TTS Multilingual (`pocket-tts==4.0.1`) sidecar baking support, UI actions in `VoiceLab` / `VoiceLabToolsMenu`, and the `bake_voice_pack` MCP tool (bringing the registry from 34 to **35 tools**).
- **Native macOS `.dmg` & Linux `.deb` installers**: `release.yml` now builds `VoxForge-macOS-universal.dmg` (drag-to-Applications `.app` bundle via `hdiutil`) and `voxforge-linux-x86_64.deb` (desktop entry, 256×256 icon, runtime deps via `dpkg-deb`), included in unified `checksums.txt`.
- **MCP directory manifests**: added `glama.json` and `smithery.yaml` alongside `server.json` (now 35 tools).

### Changed
- Updated `README.md` with `VoxForge.org` disambiguation, `Simple to Pro mode morph` alt text, verified footprint badge (`13.2 MiB Win · 17.4 MB RSS`), and `35 Tools` MCP badge.
- Version `0.14.29` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- Moved `PocketMultilingualAssets` helpers above `mod tests` in `crates/voxforge-catalog/src/installed.rs` (`clippy::items_after_test_module`) and installed `pyyaml` in the CI Python sidecar pytest job.

---

## [0.14.28] — 2027-01-02

### Changed
- **68.9% smaller cold-start UI transfer (`1,283.1 KB` → `398.7 KB`)**: added `.vf-roster-name` so sidebar voice roster rows render native scripts with OS system fonts while keeping self-hosted Noto variable subsets active in the voice header, editor, and teleprompter (`notoCount: 8 → 0`, `-836.4 KB`).
- **Removed duplicate `favicon.ico` embedding & cold fetch (`-49.2 KB` binary, `-48.3 KB` transfer)**: removed `<link rel="alternate icon" href="/favicon.ico" />` in `ui/index.html` (modern browsers load the `2.2 KB` `favicon.svg`) and stripped the unreachable `crates/voxforge-api/ui_dist/favicon.ico` copy during `npm run ui:build`. `/favicon.ico` remains served via `docs::favicon_handler`.
- **Dropped unused `tower-http` `fs` feature** from workspace `Cargo.toml` (removing `http-range-header` and unused `tower-http` transitive deps).
- Version `0.14.28` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- **Deduplicated redundant boot/tab API requests**: added in-flight promise deduplication for `checkSystemUpdate(false)`, `getRuntimeStatus()`, and `prewarmSidecar()` (with 15 s cooldown), and prevented `VoiceLab`'s 5 s retry timer from stacking concurrent `/v1/system/runtimes` probes.
- **Voice roster RTL bidi isolation**: wrapped native-script suffixes in `<bdi dir="auto">` so mixed-direction names such as `Gul (Neural - اردو)` preserve closing parenthesis placement.
- **UX polish**: replaced Command Palette jargon (`sidecar-gated cloning`) with plain wording, changed unconfigured `OpenRouter & OpenAI Cloud Gateway` status from green `Router ready` to muted `Key not set`, and made `Generate Audio` full-width on narrow mobile viewports (`375px`).

---

## [0.14.27] — 2027-01-01

### Fixed
- **GitHub API rate-limit fallback for update checks & 1-click updates**: on HTTP `403`/`429` from the default `api.github.com` endpoint, `updates.rs` now resolves the latest release tag via `https://github.com/AMG555/VoxForge/releases/latest` redirect (no REST API quota), fetches `checksums.txt`, and probes primary/sibling assets via `HEAD` with direct `Content-Length` header parsing. Custom `VOXFORGE_RELEASE_API_URL` mirrors remain isolated.
- **Guard `Update & Restart` during mid-release uploads**: disabled the apply button with `Waiting for release upload…` until both `asset_url` and `checksum_sha256` are present (also enforced inside `handleApplyAndRestart`), preventing premature `No pre-built asset found` errors while CI platform builds finish.

### Changed
- Version `0.14.27` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.26] — 2026-12-31

### Changed
- **Removed double-embedded UI in Desktop binary**: gated `voxforge-api`'s `rust-embed` / `mime_guess` behind default feature `embedded-ui`, disabled it in `voxforge-desktop`, and split `release.yml` builds (`-p voxforge-cli` vs `-p voxforge-desktop`) so Cargo never unifies `embedded-ui` back into the Desktop executable. CLI, Docker, and browser builds keep full embedded UI unchanged.
- **Trimmed duplicate font subsets (`-495.8 KB` / `-22` `.woff2` files)**: replaced bare `@fontsource-variable/noto-sans-*` imports with `ui/src/fonts/scriptFallbacks.css` keeping only the 9 native-script variable subsets (`devanagari`, `malayalam`, `tamil`, `telugu`, `kannada`, `bengali`, `gujarati`, `gurmukhi`, `arabic`).
- **Dependency & feature cleanup**: dropped `tokio = ["full"]` in `voxforge-cli`, `voxforge-engine`, and `voxforge-pipeline` (adding explicit `"io-std"` to `voxforge-mcp`), and unified `tokio-tungstenite` from `0.24` to `0.29`.
- Version `0.14.26` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- **Sibling `.old` update backup cleanup**: `cleanup_stale_update_backups()` now also removes allowlisted sibling `voxforge*.old` backups left behind by CLI/desktop self-update swaps.

---

## [0.14.25] — 2026-12-31

### Added
- **Pipeline Canvas workflow library sync**:
  - Added persistent server pipeline library endpoints `GET/POST /v1/pipelines`, `GET/DELETE /v1/pipelines/{id}` with upsert semantics, DAG/limit validation, and round-tripping for Canvas metadata (`category`, `tags`, `sticky_notes`).
  - Workflows Dashboard **Sync** now pulls newer server edits, pushes local changes with a bounded concurrency-4 worker pool and deterministic error reporting, and re-creates linked server copies missing from the library while keeping local state on failure; Save, Duplicate, Import, and Delete sync best-effort.
  - Added workflow import validation limits, unsupported-node rejection, and server-link helpers in `WorkflowStorage`.
- **Pipeline execution telemetry and honest stage semantics**:
  - Pipeline executor now reports measured per-stage latency plus output summaries (text chars, segments, speakers, rendered/background/master audio duration) through the `x-voxforge-pipeline-telemetry` header and the Canvas execution timeline/node inspector.
  - MCP `execute_pipeline` accepts custom Canvas-compatible DAGs (object or JSON string) and base64 audio inputs, and returns `total_ms`, `node_count`, and per-stage output summaries.
  - Added browser-uploaded background beds for `AudioMux`, editable watermark payloads, and clearer DSP-only `voice_conversion` and heuristic `diarization` labeling.
- **Raw pipeline background audio transport**:
  - Added authenticated `POST /v1/pipeline/assets` for raw WAV/16-bit PCM bytes (20 MB cap) returning UUID asset IDs with one-hour TTL cleanup; `POST /v1/pipeline/execute` accepts optional `background_audio_asset_id` alongside existing `background_audio_base64` (mutually exclusive).
  - Canvas uploads the selected background once, reuses the asset ID on reruns, and falls back to inline base64 on upload failure or expired-asset `404`.
  - Added content-addressed rendered-audio caching (IndexedDB with memory fallback) so unchanged pipeline outputs restore without re-rendering.

### Changed
- **Pipeline store persistence**: `MemoryStore` persists pipeline/voice mutations to an append-only `store.json.wal` journal with generation-tagged atomic `store.json` snapshots, periodic compaction every 128 records, truncated-tail recovery, explicit eviction records, a 1000-pipeline cap, and legacy snapshot compatibility.
- Version `0.14.25` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- Explicit pipeline voices now fail closed with `VoiceNotFound` instead of silently substituting another speaker; only bare nodes choose a default fallback voice.
- Stereo/multichannel background WAVs loaded from `background_audio_path` are downmixed to mono and resampled to the pipeline rate instead of doubling duration or garbling audio.
- Executing an unsaved pipeline no longer overwrites existing library entries; validated definitions are added only when missing.

---

## [0.14.24] — 2026-12-31

### Fixed
- **Desktop 1-click self-update CSRF check**: allowed explicitly validated `Origin` headers (including Tauri v2 `http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`, and `http://localhost:*`) when WebView2/Chromium attaches `Sec-Fetch-Site: cross-site` to requests against the embedded `127.0.0.1:8080` API. Missing-`Origin` `Sec-Fetch-Site: cross-site` requests, `Origin: null`, and untrusted origins remain blocked (`403`).
- **Origin matching hardening**: switched `is_allowed_origin` for `tauri.localhost` and loopback hosts to exact case-insensitive host matching so prefix spoofs like `http://tauri.localhost.evil.com` are rejected with `403`.
- Added `test_csrf_allows_trusted_tauri_origin_with_cross_site_fetch_metadata` regression test (`#80`).

### Changed
- Version `0.14.24` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.23] — 2026-12-31

### Added
- **Story Timeline DAW parity**:
  - Added an adaptive time ruler with sticky playhead, professional zoom range (10–240 px/s), zoom controls/mouse-wheel zoom, and Fit-to-project.
  - Added magnetic snapping to grid (off / 0.1 s / 0.5 s / 1 s), playhead, clip edges, and markers with Alt bypass and a live snap guide.
  - Added loop-region playback with `L` toggle and `[` / `]` In/Out shortcuts, plus timeline markers/chapter cues (`M`, click to jump, double-click to rename/delete, and Copy chapters as YouTube/podcast timestamps).
  - Added non-destructive per-clip gain trim (`-24` to `+12` dB) and fade-in/out (up to 5 s) shared across master mix, VO stem export, and clip audition, with clip-editor controls and waveform fade overlays.
  - Added track lock/unlock protection, ripple delete (`Shift+Delete`), cross-track clip move with speaker reassignment, and copy/cut/paste/duplicate clip shortcuts with undo/redo and project persistence coverage (`ui/tests/timelineDaw.test.mjs`).
- **Motion-graphics demo**: replaced the README screenshot slideshow with a 26.5 s HD motion-graphics demo (`assets/demo.gif` and `assets/demo.mp4`) narrated offline with Piper, and updated the banner MCP badge to 34 tools.

### Changed
- Moved the Simple/Pro workspace mode switcher from the top bar to the sidebar footer, aligned user-facing labels to Simple/Pro (internal `simple`/`studio` IDs unchanged), renamed navigation entries to Canvas, Catalog, and Hardware, and added an “Unlock 4 Pro tools” CTA and Pro-mode catalog guidance.
- Updated dependencies: `@fontsource-variable/inter`, `noto-sans-devanagari`, `noto-sans-kannada`, and `noto-sans-malayalam` 6.0.0; `react-redux` 9.3.3; `vite` 8.4.6; Rust `async-trait` 0.1.95, `tracing` 0.1.45, and `tracing-attributes` 0.1.32.
- Version `0.14.23` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- Aligned the E2E browser smoke flow with the Catalog heading and Unlock 4 Pro tools workspace switch.
- Clip gain/fade edits now invalidate the master-mix cache without discarding cached clip synthesis.

---

## [0.14.22] — 2026-12-30

### Added
- **Story Timeline voice-over and video export**:
  - Added a voice-over workflow with video preview, local thumbnail filmstrip scrubbing (click or drag to seek), and SRT/VTT caption import and export.
  - Added a music-bed lane with live Web Audio ducked preview, SVG ducking/fade envelope, optional looping, shared envelope automation for preview and offline renders, and ducked master WAV export.
  - Added pitch-preserving WSOLA time-stretch (`Fit`) with no TTS re-synthesis, dry VO and ducked bed stereo WAV stem exports, and `POST /v1/video/mux` for streaming video + master voice-over into MP4 with mix/replace audio and optional embedded softsub captions. FFmpeg is required for MP4 export; WAV mixes, ducking, preview, and SRT/VTT work offline.
  - Added voice-over persistence in timeline storage, Redux state, API upload progress reporting, and unit coverage (`ui/tests/voiceover.test.mjs`).
- **Simpler Essentials experience**:
  - Simplified Essentials navigation into focused Create and Models groups with collapsible More tools, plain-English labels, and clearer empty/placeholder copy across Voice Lab, cloning, timeline, audiobooks, dubbing, and Model Catalog.
  - Streamlined Voice Cloning in Essentials by hiding advanced URL/options surfaces, improved plain-language hardware/model guidance, and tightened header spacing at 1280px.
- **README refresh**: simplified hero section, added a 19s demo GIF/MP4 with real VoxForge audio, and refreshed Voice Lab and Model Catalog screenshots.

### Changed
- Split `routes/system.rs` into focused modules (`runtime_install`, `runtime_probe`, `self_restart`, `sidecar_lifecycle`, `updates`, `tests`) and `qwen3/mod.rs` into `f0_probe`, `sidecar_client`, and `tests`; renamed the legacy `qwen3` engine module to `studio_engine` while keeping `qwen3` compatibility aliases.
- Extracted `VoiceCloningModal`, `VoiceLabDiagnostics`, and `VoiceLabTransport` from `VoiceLab` and polished `VoiceTipsModal`.
- Version `0.14.22` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- Qualified `std::time::Instant` in the API sidecar shutdown wait so non-Windows builds compile cleanly.
- Updated the sidecar language routing test path to `studio_engine/lang.rs` after the module rename.
- Polished Essentials placeholder copy and 1280px header spacing.

---

## [0.14.21] — 2026-12-29

### Security
- **HTTP & WebSocket origin enforcement**: state-changing `/v1/*` and `/mcp` requests now reject cross-origin `Origin` / `Sec-Fetch-Site` values while allowing same-origin, loopback, explicit `VOXFORGE_ALLOWED_ORIGINS`, and non-browser clients; speech WebSocket upgrades enforce the same origin check and add 1 MiB message/rate limits.
- **Neural sidecar authentication**: managed sidecar launches receive a per-process `VOXFORGE_SIDECAR_TOKEN`; Rust health/shutdown/synthesis/transcription clients send `X-VoxForge-Sidecar-Token`, and the Python sidecar requires it on POST requests while keeping GET `/health` open. Sidecar also enforces loopback `Host`, rejects cross-origin requests, and rejects local filesystem path audio payloads over HTTP.
- **SSRF, traversal & input bounds**: router dispatch validates public IPs, pins resolved addresses, and disables redirects; worker registration/leases reject offline/draining states and non-public addresses with response caps/timeouts; Piper clips reject unsafe voice IDs and enforce timeouts; MCP tools validate paths and cap file reads; setup rejects non-HTTP remote URLs; lexicon import is capped at 8 MB.
- **Fail-closed installer checksums**: `install.sh`, `install.ps1`, and the `npx` launcher require `checksums.txt` with a matching asset hash (explicit `VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1` opt-out) and fall back to source builds instead of installing unverified binaries.

### Fixed
- Low-sample-rate LUFS normalization no longer loops forever on long audio; watermarking clamps sample rate and strength.
- Checkpoint saves use unique atomic temp files and reject manifests over 8 MB.
- Edge-TTS sends and receive loops now have deadlines and a 64 MB MP3 cap; yt-dlp audio extraction enforces its size cap while reading.
- UI server tokens are bound to the API origin (with legacy migration) and first-run remote server URLs are validated before switching.

### Changed
- Version `0.14.21` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.20] — 2026-12-28

### Added
- **Non-destructive Story Timeline editing**:
  - Added trim handles, split at playhead (`S`), duplicate (`Ctrl+D`), copy/cut (`Ctrl+C`/`Ctrl+X`), paste at playhead (`Ctrl+V`), delete (`Del`), and undo/redo (`Ctrl+Z`, `Ctrl+Shift+Z`/`Ctrl+Y`) with toolbar and context-menu actions, disabled states, and status feedback.
  - Added non-destructive clip window metadata (`sourceAudioClipId`, `sourceOffsetSec`, `sourceDurationSec`) layered over cached rendered audio.

### Changed
- Geometry edits (trim, split, duplicate, move, copy/cut/paste, delete, undo/redo) reuse cached clip audio and never call `/v1/audio/speech`; only text, voice, or speed changes invalidate clip audio and trigger synthesis.
- Saved clip windows and cached audio restore across reloads. Trimmed/split clip playback, download, and master mix slice cached PCM locally; master cache fingerprint includes clip windows so cuts invalidate the master while clip cache persists.
- Version `0.14.20` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.19] — 2026-12-28

### Added
- **REST-parity MCP tool surface (34 tools total)**:
  - Added 15 MCP tools mirroring existing REST endpoints: `assess_reference_audio`, `clean_reference_audio`, `verify_voice`, `compare_voice_profiles`, `blend_voice_profiles`, `design_voice`, `compose_in_character`, `dub_script`, `batch_render`, `manage_jobs`, `manage_workers`, `voice_ci`, `run_ab_test`, `manage_voice_identities`, and `list_asr_engines`.
  - Extended `manage_pronunciation` with `import` / `export` (`pls` and `json`) plus entry notes.
  - Added shared `voxforge-benchmark` voice-CI logic used by both REST (`/v1/voice-ci/*`) and MCP, preserving validation messages and response shapes.
  - Hardened MCP inputs with text/audio payload length limits and safe input/output path validation.
- **Reuse rendered audio across reloads**:
  - Added shared IndexedDB rendered-audio cache (`voxforge-rendered-audio`) storing blobs with execution metadata and content fingerprints.
  - Pipeline Canvas now skips re-execution for unchanged workflows and restores node states, stage order, latencies, and output audio from cache.
  - Dubbing Studio now restores cached renders without re-synthesizing lines, preserving cue timing and cast metadata.
  - Audiobooks Studio now restores cached chapter WAVs, durations, and SHA-256 metadata and only renders missing chapters.
  - Story Timeline clips and master mixes are cached by content fingerprint; Undo restores previously rendered audio without re-synthesis.

### Changed
- **Story Timeline UX polish**:
  - Renamed the user-facing workspace from “Stories & Podcasts” to **Story Timeline** while keeping `#/timeline` and existing route aliases.
  - Added clip selection, multi-step Undo/Redo, keyboard shortcuts (Space play/pause, Delete, Arrow nudge, Shift+Arrow 1 s, Home/End, Escape, Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z / Ctrl+Y), and a shortcut hint strip.
  - Added complete paralinguistic tag palette and `[` autocomplete for all 12 supported emotion/paralinguistic tags.
  - Manual pinned overlaps are preserved and styled separately from accidental unpinned overlaps, which auto-sequence when enabled.
  - Master/export wording and timeline render status are clearer and more honest.
- **Studio clarity and naming**:
  - Hidden legacy Qwen labels from user-facing engine/voice surfaces while keeping internal IDs compatible.
  - Renamed new-user mode to **Essentials** while preserving `simple` / `studio` route compatibility.
  - Voice Lab filters now reflect installed models/engines and support language filtering; persona and audio downloads use friendly display names.
- Version `0.14.19` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- Voice Changer (STS) now normalizes browser microphone/upload input to WAV, decodes compressed sources consistently across UI/REST/MCP, and honors Edge cloud consent.
- Canvas disabled-node bridging matches execution graph behavior and hidden nodes are handled consistently.
- Export/tool download feedback and naming are reliable, with sanitized filenames.
- Fixed Update Center accessible-name drift and assorted Studio polish issues.

### Security
- Maintained explicit license acknowledgment gates for restricted/unknown models, opt-in IndicF5 remote-code gating, and no bundled non-commercial model weights.

---

## [0.14.18] — 2026-12-27

### Added
- **VoiceStudio-parity Dubbing, Audiobooks, and Stories & Podcasts workspaces**:
  - Added **Dubbing Studio** (`DubbingStudio.tsx`): multi-speaker script parsing with `[mm:ss]` offsets and continuation lines, audio-only WAV rendering with client-side SRT export, pitch/mastering controls in Studio mode, and Cloud Edge disclosure via the shared `ConsentModal`.
  - Added **Audiobooks Studio** (`AudiobooksStudio.tsx`): manuscript upload/parse (`.txt`/`.md`, 10 MB cap), chapter-by-chapter browser rendering, server-side metadata checkpoints with resume, and ZIP export containing per-chapter WAVs plus `manifest.json` (duration and SHA-256 per chapter).
  - Renamed Timeline to **Stories & Podcasts** while keeping `#/timeline` as the canonical route; `#/stories`, `#/podcast`, `#/podcasts`, and `#/stories-podcasts` alias to it. Simple/Studio modes now consistently show or hide advanced controls across Timeline, Dubbing, and Audiobooks.
- **Real generation progress and cancellation**:
  - Added streaming NDJSON endpoint `POST /v1/audio/dub/stream` with per-line progress events, pre-stream request validation, and cancellation on client disconnect, preserving `POST /v1/audio/dub`.
  - Added `POST /v1/jobs/{id}/complete` so browser-rendered audiobook chapters are checkpointed authoritatively on the server; manuscript parsing with no readable chapters no longer creates an orphan checkpoint.
  - Added shared `GenerationProgress` panel (ARIA progressbar, monotonic percent, stage/line/chapter detail, elapsed timer, cancel) wired into Dubbing, Audiobooks, and Timeline clip/master renders.

### Fixed
- **Audit reliability and security hardening**:
  - Setup/install validation now blocks path traversal and non-Python interpreters; remote audio fetching canonicalizes symlinks/junctions, caps reads against file swaps, bounds total transfer time, and restricts yt-dlp fallback hosts to public media platforms.
  - Serialized sidecar start/restart, runtime/package installs, native runtime installs, and update-apply operations; bounded Piper archive downloads; hardened atomic sidecar/job markers; catalog install progress now distinguishes queued, assembling, verifying, and stalled phases and prevents concurrent reinstalls.
  - UI audit fixes: Update Center error states, First Run Wizard progress tracking, VoiceLab/Studio behavior, Command Palette focus/navigation, Dictation bar cleanup, accessible Navigation drawer and shared modal focus/Escape handling, and validated Pipeline/Workflow JSON imports with node/edge limits.
- **Stories & Podcasts / Audiobooks E2E follow-ups**:
  - New Timeline characters/tracks now prefer available zero-key Edge-TTS voices via explicit engine ordering instead of defaulting to uninstalled Piper voices.
  - Completed audiobook chapters whose browser audio is gone after reload/resume are included in bulk re-render, restoring `Render remaining` and ZIP export.

### Changed
- Version `0.14.18` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.17] — 2026-12-27

### Added
- **Isolated Apache-2.0 Qwen3-TTS support** (`neural_sidecar.py`, `system.rs`, `store.rs`, `engineMetadata.ts`, `api.ts`, `docs/model-provenance.md`):
  - Added optional `qwen3_tts` zero-shot cloning backend (`Qwen3TTSModel.generate_voice_clone`) in `neural_sidecar.py` with Windows symlink-free materialization, 10-language mapping (`zh/en/ja/ko/de/fr/ru/pt/es/it`), sentence splitting, and explicit warnings on unsupported `speed`, `instruct`, missing `reference_transcript`, and non-core languages (explicitly **not** added to `auto` order so existing OmniVoice users are unaffected).
  - Allowed `qwen3_tts` in `POST /v1/system/sidecar/start` and `startSidecar()` TypeScript types.
  - Added commercial-safe **Apache-2.0** (`Commercial OK`) Catalog entries `qwen3-tts-0_6b-base` (`1,745 MB`, ~4 GB VRAM) and `qwen3-tts-1_7b-base` (`3,679 MB`, ~6–8 GB VRAM) with pinned SHA-256 digests and `isolated_python_sidecar` requirement (excluded from `max_setup` because `qwen-tts==0.1.1` pins `transformers==4.57.3`, conflicting with OmniVoice `>=5.3.0`).
  - Added `test_qwen3_tts_backend_load_and_synthesize` (`127` pytest tests passing) and catalog isolation/license assertions.

### Changed
- Version `0.14.17` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.16] — 2026-12-27

### Added
- **Simple / Studio workspace modes** (`uiSlice.ts`, `Navigation.tsx`, `VoiceLab.tsx`, `VoiceRoster.tsx`): added a persistent **Simple / Studio** segmented switch in the top header (defaulting to calm **Simple** mode for new users while preserving **Studio** for existing `voxforge_studio_pro_mode` users). Simple mode streamlines the sidebar (with a `More tools` toggle for `Workflows`, `Hardware`, and `QA Lab`), simplifies the Voice Roster, hides the Inspector and Mastering Rack until needed, adds a compact VoiceStudio-inspired footer bar (`Auto` language · `Fast / Balanced / High` preset on Studio voices · `Sample` · `Open Studio controls` · `+ Emotion tags` · `Generate Audio`), and exposes a header `Takes (N)` button once takes exist.
- **VoiceStudio-style Catalog license chips** (`ModelCatalog.tsx`, `engineMetadata.ts`): every model row now shows a crisp commercial badge — green **Commercial OK**, red **Non-commercial**, or amber **Community mirror** / **Check terms** — with a cleaner **Accept license** button while preserving all explicit consent modals and backend `409` license gates.

### Fixed
- **Studio settings honesty & fidelity** (`VoiceLab.tsx`, `audioProcessor.ts`, `engineMetadata.ts`, `neural_sidecar.py`):
  - Gated the deterministic `Seed` lock/dice controls strictly to `qwen3-tts` / Studio voices (with an honest inline note for other engines).
  - Updated `AudioProcessor.encodePcmWav` / `applyStudioMastering` to preserve native sample rate and true **16-bit PCM**, **24-bit PCM**, and **32-bit IEEE float** WAV encoding instead of silently downsampling and downgrading to 16-bit 24 kHz.
  - Surfaced a visible `Sound polish skipped` notice and left `effectsApplied = false` whenever client-side mastering fails instead of silently falling back.
  - Added `getSidecarBackendCapabilities` hints in the Voice Lab Inspector (including capping `voxcpm` refinement steps to `4–16`) and explicit `_meta_warn` notices in `neural_sidecar.py` when a backend ignores `speed` or `instruct`.
- **Tab switch dim flash** (`index.css`): changed `.vf-enter` from `opacity: 0` (`backwards` fill) to `opacity: 0.92` → `1` over `120ms` (`both` fill) and disabled it under `prefers-reduced-motion: reduce`, eliminating heavy lazy-tab dim flashes on switches such as **Model Catalog**.

### Changed
- Version `0.14.16` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.15] — 2026-12-27

### Added
- **Persistent Stories Timeline (Redux Toolkit + IndexedDB)**: migrated `MultiTrackTimeline` to `timelineSlice.ts` (survives tab switches) backed by `localStorage` project metadata and an `IndexedDB` audio-blob vault (`timelineStorage.ts`), so all added characters, clips, mix settings, waveforms, and rendered audio survive tab switches, reloads, and app restarts.
- **Multi-character scripting workflow**: added **Paste script** (`Speaker: Dialogue` parser auto-creating character tracks), **10-color studio palette** with clickable color cycling, quick `+` character button, **Auto-sequence** (`After conversation`) placement, **Auto-arrange** de-overlapping button, inline clip **speaker reassignment & speed control**, **Render all** batch pre-synthesis with progress bar, per-clip **WAV download**, **Save/Open Project JSON**, and safe inline delete confirmation.

### Fixed
- **Dual-audio master collision & wrong default voices**: replaced detached `new Audio()` master playback with one unified `<audio>` element shared by top transport and bottom `StudioAudioDeck`, passed explicit `model` (`voice.engine_id`) so Piper/Kokoro voices no longer route to `edge-tts`, excluded `openai-router` / `mock-tts` stubs from `pickReadyDefaultVoice()`, labeled voice engines inside track dropdowns, fixed ruler/playhead container width alignment, added cursor-aware emotion tag insertion to both Insert Line and Clip Editor bars, replaced fake `FileAudio` icons with truthful `Saved`/`Pending` badges, raised minimum clip width to `156px` so header actions never crush short clips, and fixed decimal rounding in `computeNextClipStart()`.

### Changed
- Version `0.14.15` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.14] — 2026-12-27

### Fixed
- **Stale in-memory sidecar persisted across upgrades**: `neural_sidecar.py` `/health` now exposes its own 64-bit FNV-1a `script_hash` (matching Rust's `embedded_sidecar_hash()`), and `system.rs` (`sidecar_probe_is_stale`, `has_managed_sidecar_on_port`, `stop_managed_sidecar_on_port`) now detects and replaces orphaned/pre-`v0.14.10` `neural_sidecar.py --port <port>` processes even when `job.json` is missing or `/health` omits `script_hash` (plus Windows `uv` trampoline child workers). Previously, upgrading to `v0.14.13` updated `scripts/neural_sidecar.py` on disk while silently keeping an older pre-`v0.14.11` sidecar running in RAM on `:9000`, so new emotion-tag fixes never ran.
- **Clearer inline `[whisper]` contrast on mixed OmniVoice utterances**: added `_apply_gentle_whisper_contour()` (220 Hz high-pass blend + `-5.5 dB` level trim, no synthetic white-noise hiss) for whispered spans inside multi-segment OmniVoice prompts so `[whisper]` stands out distinctly against normal voiced speech.

### Changed
- Version `0.14.14` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.13] — 2026-12-26

### Fixed
- **Inline emotion tag insertion at cursor in Voice Lab**: replaced end-of-prompt appending in `handleInsertTag` with `insertTagAtSelection()` (`textareaRef` + `selectionStart`/`selectionEnd` tracking + `onMouseDown` focus preservation). Tags now insert cleanly between words or sentences with smart spacing (no double spaces or space before punctuation), selecting text and clicking `[whisper]` wraps it as `[whisper]…[/whisper]`, and caret restores immediately after the inserted tag for sequential insertion.
- **Effective OmniVoice emotion, whisper, and pause tag handling**: added `parse_omnivoice_segments()` in `scripts/neural_sidecar.py` to normalize `[laugh]`/`[chuckle]` → `[laughter]` and `[gasp]` → `[breath]`, remove leading whitespace before native OmniVoice tags (`Qwen2Tokenizer` compatibility for English/Malayalam/space-separated scripts, per upstream OmniVoice Issue #28/#178), split `[whisper]…[/whisper]` into spans using native `instruct="whisper"`, splice exact silence frames for `[pause:Xms]`/`[pause:Xs]`, strip unsupported tags (`[cough]`, `[groan]`, `[clear throat]`) with clear warnings instead of reading them aloud, and exclude bracket text from `_estimate_omnivoice_fallback_duration` while adding a light tag allowance.
- **Teleprompter multi-word cue tokens & `[breath]` DSP parity**: `Synchronized Teleprompter` now uses `tokenizeTeleprompterPrompt()` so tags like `[clear throat]` render as single atomic monospace chips; `crates/voxforge-audio/src/paralinguistics.rs` now recognizes and synthesizes `[breath]` and `[laughter]` on non-neural/Edge-TTS/Piper paths.
- **Honest tag guidance**: Voice Lab's tag bar and Voice Tips Modal now include `[breath]`, `[sniff]`, and `[pause:350ms]`, dim unsupported OmniVoice tags when OmniVoice is active, and document exact engine support.

### Changed
- Version `0.14.13` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.12] — 2026-12-26

### Fixed
- **Audio playback frozen at `00:00.00` on Take 2+ / re-record**: fixed `AudioVisualizer.tsx` closing the element-bound `AudioContext` and deleting its `WeakMap` entry whenever `setAudioUrl(null)` unmounted the visualizer between takes (or across voice-changer/clone preview remounts). Per the Web Audio spec, `createMediaElementSource()` permanently binds an `<audio>` element to one `AudioContext` for its entire DOM lifetime — closing it left subsequent takes stuck showing the Pause icon at `00:00.00` with `InvalidStateError` and silence. The entry now persists in `WeakMap` until the `<audio>` element itself is garbage-collected.

### Changed
- Version `0.14.12` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.11] — 2026-12-26

### Fixed
- **Windows RedirectionTrust (`WinError 448`) across all remaining HF loaders**: extended the symlink-free hardlink resolver in `scripts/neural_sidecar.py` to `faster-whisper` (`WhisperModel`, base prefetch, and cached tokenizer lookup across all `HF_HOME` / `HF_HUB_CACHE` / `HUGGINGFACE_HUB_CACHE` roots), `hf_hub_download` results (IndicF5 pinned downloads & Whisper tokenizer fallback), `Kokoro-82M` (`KModel` local `config`/`model` + blocked voice `.pt` resolution), `Chatterbox` (`from_local` fallback), `KittenTTS`, and `VoxCPM`.
- **Truthful live `python_executable` reporting**: `/health` from `neural_sidecar.py` now reports `sys.executable`, forwarded through `health.rs`, `system.rs`, and `VoiceLab.tsx` so CPU warnings distinguish `Sidecar Python:` from `Host Python:` instead of mislabeling the host probe as the live sidecar interpreter.

### Changed
- Version `0.14.11` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.10] — 2026-12-26

### Fixed
- **Fail-closed runtime repair & sidecar lifecycle**: `/v1/system/runtimes/install` now returns `424 managed-python-unusable` instead of pip-installing into a fallback system Python when managed-venv repair fails; sidecar job markers are written atomically, validated against process status and start time (rejecting zombies and reused PIDs), and cleaned up by a child reaper so stale launches no longer stick on “starting”.
- **Truthful GPU fallback reporting**: sidecar `/health`, runtime status probes, `/health` bridge, start-sidecar responses, and Studio surfaces now carry and display `device_fallback` / `device_fallback_reason`; stale fallback reasons are cleared when a backend fails to load, and CPU fallback is labeled distinctly from “CPU-only PyTorch”.
- **Managed sidecar lifecycle across updates & exits**: desktop `RunEvent::Exit` now calls `stop_managed_sidecars()` (matching PID command lines against `neural_sidecar.py` before terminating), `neural_sidecar_{port}.job.json` records `script_hash`, `start_sidecar_handler` accepts `restart: true`, and `maybe_autostart_sidecar()` automatically replaces unhealthy (`503`) or outdated managed sidecars so updates never inherit a broken orphaned engine.
- **Clone Studio recovery & visibility**: added a 1-click **`Restart Engine`** button when the local voice engine is unhealthy (`503`), auto-scrolled `Quality & Multi-Clip Options` into view on expand, and added a plain-English CPU render-time hint (`15–60s` for short clips; pick `Fast (16)` for quicker previews).
- **UI truncation, Canvas zoom & macOS CI**: fixed clipped sidebar `Update v0.1... v0.14.x` button to show `Update to vX.Y.Z` cleanly, raised initial Canvas auto-fit floor to `78%` for readable nodes on `1440×900`, hid contradictory green `"already installed"` banner in `FirstRunWizard` whenever `python_warning` is present, and restricted `path_has_reparse_in_chain()` ancestor traversal to Windows so macOS `/var -> /private/var` temp paths pass CI (`test_scan_canonical_python_bases_picks_real_requested_version`).

### Changed
- **Plain-English UX across Studio**: simplified developer-heavy topbar/screen labels for non-technical users (`Ready · N voice engines`, `Connect Apps`, `Voice Enhancer`, `Audio Format & Advanced`, `Remove background music`, `Sound style`, `ready locally`, `+ Pocket TTS (extra)`, `Kokoro-82M (fast English)`, reassuring note on `Max setup` when OmniVoice is already active, and friendlier subtitles across Voice Cloning Studio, Workflows, Timeline, and QA Lab) without removing any advanced controls.
- Version `0.14.10` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.9] — 2026-12-26

### Fixed
- **Windows RedirectionTrust managed-venv repair**: `setup.rs` / `system.rs` now detect uv-trampoline launchers, junction-backed `pyvenv.cfg` homes, and uv-style venv configs, repair the launcher from the canonical CPython base, and provision new venvs with canonical `python -m venv` instead of `uv venv`. Managed runtime failures surface an actionable `python_warning` in `/v1/system/runtimes` and `/v1/system/setup-status` instead of silently reporting a ready venv.
- **No CPU fallback on a broken managed runtime**: `/v1/system/sidecar/start` and sidecar autostart return HTTP `424` (`managed-python-unusable`) when the managed venv exists but cannot be repaired/started in the `full_cloning` runtime profile.
- **Truthful sidecar device reporting**: sidecar `/health` returns `torch_version` and `cuda_available`; runtime status exposes them and the Studio (Voice Cloning Studio, Model Catalog, Runtime Setup, Engine Guide, hardware fit) prefers the live sidecar's device over the host package probe. CPU-only PyTorch and CPU-running sidecars on CUDA hosts now show clear warnings instead of contradictory “GPU Accelerated” labels.
- **Clone resilience**: the sidecar ignores client disconnects while sending WAV/error responses, and Voice Cloning Studio maps timeouts, client aborts/resets, and corrupted/incomplete weight errors to actionable messages; catalog sidecar ports reflect the live URL instead of a hardcoded `:9000`.

### Changed
- Version `0.14.9` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.8] — 2026-12-26

### Fixed
- **Windows RedirectionTrust (`WinError 448`) HuggingFace cache loading**: added pure `os.readlink`/`normpath` symlink resolution and zero-extra-byte NTFS hardlink snapshot materialization (`<hf_home>/voxforge_resolved/models--<org>--<repo>/<rev>/`, cross-volume copy fallback) in `scripts/neural_sidecar.py` so `k2-fsa/OmniVoice` and pinned single-file downloads (IndicF5) load cleanly when Windows enforces `ProcessRedirectionTrustPolicy = 1` on the desktop process and its child Python sidecar (without weakening OS security mitigations or deleting healthy cached symlinks).
- **Non-destructive HF repair & legacy cache env var**: updated `_repair_corrupt_hf_snapshot()` to walk snapshots with `followlinks=False` and skip `WinError 448` entries; `_resolve_hf_hub_cache_dir()` now honors `HUGGINGFACE_HUB_CACHE` alongside `HF_HUB_CACHE` / `HF_HOME`.
- **OpenAI ASR port auto-discovery hijack**: updated `crates/voxforge-asr/src/openai.rs` to verify HTTP `200` `GET /v1/models` JSON (`object == "list"` + `data` array) instead of bare TCP connect on `:8000`, preventing unrelated local servers from being adopted as `openai-asr`.
- **Setup & Clone Studio polish**: replaced remaining `"Full PyTorch Sidecar profile"` validation text with `"Full Voice Cloning"` (`FirstRunWizard.tsx`), suppressed duplicate red error banner when `cloneError` matches the sidecar error summary, added friendly `WinError 448` guidance, and removed duplicate `CPU · CPU` device label in `VoiceLab.tsx`.

### Changed
- Version `0.14.8` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.7] — 2026-12-26

### Fixed
- **Full-viewport modal backdrops & click-outside dismissal**: switched `.vf-enter` (`ui/src/index.css`) from `animation-fill-mode: both` to `backwards` so `<main>` no longer retains `transform: matrix(1,0,0,1,0,0)` and traps `position: fixed` dialogs; added `onMouseDown` backdrop dismissal (safe against text-selection drags; gated on `!isRunning` / `!isUpdatingActive` during active jobs) to `FirstRunWizard`, `PipelineCanvas` (Paste JSON & Shortcuts), `UpdateCenter`, `BatchRenderModal`, `ManuscriptModal`, `VoiceTipsModal`, `WorkflowsDashboard` (Import JSON), and `VoiceLab` (Voice Cloning Studio).
- **Hidden Windows subprocesses (`CREATE_NO_WINDOW`)**: applied `0x0800_0000` across remaining unhidden Windows child spawns in `cloning.rs` (`ffmpeg`, `yt-dlp`), `setup.rs` (`nvidia-smi`), `system.rs` (staged update probe, Python version probe, `pip install`), `media.rs` (`where.exe`, `ffmpeg`), `piper.rs` (one-shot `piper` / `python -m piper` and probes), `voxforge-cli/src/main.rs` (`cmd /C start`), and `neural_sidecar.py` (`_hidden_subprocess_kwargs()` on all 3 `subprocess.run()` sites) so desktop users never see flashing terminal/PowerShell windows.
- **Guided transcript sync across languages**: added `isBuiltInCalibrationScript()` (`calibrationScripts.ts`) and updated `VoiceLab.tsx` (`openCloneModalClean`, guided sync effect, `startRecording`, `runCloneTranscription`) so built-in passages never stay stuck in English when switching to Malayalam (or other languages) while preserving custom user-typed transcripts.
- **Sidecar auto-discovery port hijack**: updated `qwen3/mod.rs` (`is_voxforge_sidecar_health_response`) and `health.rs` (`identifies_as_sidecar`) so auto-discovery rejects unrelated `/health` servers on shared local ports (such as `:8000` / `:5000`) that lack VoxForge sidecar metadata (`backend` / `cloning_capable` / `available_backends`); added `'unknown backend'` fallback on sidecar ready label and aligned `"Full PyTorch Sidecar"` → `"Full Voice Cloning"`.

### Changed
- Version `0.14.7` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.6] — 2026-12-26

### Added
- **Offline audio proofs & local-first framing**: added real offline `assets/audio/kokoro-af-heart.mp3` and `assets/audio/omnivoice-cloned-en.mp3` samples, removed `assets/audio/edge-en-us-aria.mp3`, and reframed `README.md` / `assets/banner.svg` with Edge-TTS marked as optional cloud fallback (no cloning).
- **Python version guard for runtime installs**: `POST /v1/system/runtimes/install` now probes the target Python version before invoking `pip` and returns an actionable HTTP `422` for `kokoro` on Python `<3.10` or `>=3.13` pointing to `Runtime Setup → Offline Studio Voices` (isolated Python 3.11), plus deduplicated pip error formatting.
- **Auto-repair for incomplete/corrupt HF cache**: `neural_sidecar.py` detects missing/empty cached weight errors, removes only non-symlink 0-byte blobs and broken/empty symlinks, and retries `OmniVoice.from_pretrained` once cleanly.

### Changed
- **Honest Studio labels & seed profiles**: renamed `qwen3-tts` display chip `'QWEN3'` → `'STUDIO'`, renamed default seeds to `"VoxForge Studio Female"` / `"VoxForge Studio Male"` with legacy-name migration in both `profile_store.rs` and `qwen3/mod.rs`, and only append ` (Cloned)` / `cloned` tags when a profile has reference audio (`sample_count > 0` or reference path/base64).
- **Enterprise UI/UX & leftover cleanup**: removed fake `Test Speech Beacon` button from MCP popover; reported live ready-engine count & `Sidecar error (:9000)` / `Loading weights (:9000)` accurately in Hardware and Catalog (instead of hardcoded `5 online` / green dot on failed sidecar); fixed duplicate `· •` separator, duplicate Piper `No Python required`, `Neural cloning sidecar` header, `Multi-Speaker Podcast` `nodeCount: 6` → `7`, inaccurate `neural translation` copy, `Host`/`Guest` Timeline tracks, `spread-spectrum audio watermarks` QA copy, and softened user-facing `DAG`/`WSOLA`/`512-D` jargon.
- **Clearer onboarding & cloning errors**: streamlined `FirstRunWizard` (removed duplicate top `Finish setup` button, tucked raw venv path under `Show path`, moved `Reinstall sidecar` + reinstall license ack into `Options`, unified profile titles `Quick Start (No Setup)` / `Offline Studio Voices` / `Full Voice Cloning`, fixed `~1.4 GB · Py 3.11` badge wrap); added plain-English `formatFriendlyCloneError()` with `Open Runtime Setup` button and collapsible `Technical details` in Voice Cloning Studio; clarified `IndicF5` badge to `Community mirror` (upstream `AI4Bharat/IndicF5` MIT, third-party host — acknowledgment gate retained).
- **Assets**: refreshed `assets/screenshots/voice-lab.png`.
- Version `0.14.6` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.5] — 2026-12-25

### Fixed
- **Actionable `Max setup` restricted-model prompts**: `build_max_setup_plan` (`voxforge-catalog`) now reports `skipped_restricted_ids` only for restricted/unknown models that acknowledging licenses would actually promote into the lean `3/4/4/4` plan (preventing dead `"Include restricted models"` prompts on CPU-only Tier 2/3 hosts and narrowing Tier 3/4 GPU prompts to the single promoted TTS, e.g. `omnivoice-base`).
- **Deterministic cross-platform tests**: stabilized `test_max_setup_excludes_restricted_unless_acknowledged` (`voxforge-api`) across both Tier 3 GPU and Tier 3 CPU-only hardware profiles (previously failed on CPU-only CI runners) and added `cpu_only_tier3_reports_no_unselectable_restricted_models`.

### Changed
- Version `0.14.5` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.4] — 2026-12-25

### Fixed
- **Canvas & sticky-note interaction**: fixed `handleCanvasPointerDown` stealing pointer capture on clicks hitting SVG icons inside sticky-note buttons, added `node-card-interactive` to sticky-note wrappers, gave all 5 sticky-note colors visible muted dark accent stripes, and moved Canvas toast notifications from top-right (overlapping toolbar) to bottom-right (`bottom-12 right-5`).
- **VoiceConversion pitch shift**: replaced no-op pitch-shift handling in `voxforge-pipeline` with real `WsolaTimeStretch` + resample shifting with inclusive `(0.5..=2.0)` ratio bounds and unit test coverage.
- **Audio streaming & cloning hardening**: shared `synthesize_cloned_profile_chunks` across `/v1/audio/speech`, `/stream`, and `/ws`; rejected compressed streaming formats with `406`; awaited first chunk before HTTP `200`; propagated mid-stream errors; extended fail-closed `VoiceNotFound` (`404`) handling across `designed-`, `persona-`, and `custom-` IDs; decoded full WAV bit depths and multi-channel downmix in `kokoro.rs`; routed cloned S2S through `process_neural_narration`; populated `_LOAD_ERROR` and transcript/speed warnings in `neural_sidecar.py`.
- **API docs & lock/error hygiene**: replaced `innerHTML` rendering in `/docs` with safe DOM creation (`textContent`), restyled `/docs` to match Forge Instrument dark/amber with endpoint filtering and an optional in-memory Bearer API key input, added `rel="noopener noreferrer"` on external links, replaced 4 `RwLock::unwrap()` calls in `pronunciation.rs` with poison recovery, and logged `create_dir_all` failures in `system.rs`.
- **CSP, compression, & accessibility**: moved embedded UI fallback inside `CompressionLayer`/`security_headers`/`cors` (`index.js` gzipped ~`59 KB`) with `blob: data:` in `connect-src` for waveform rendering; added `role="dialog"`/`aria-modal`/`Escape` dismissal and `h-10` mobile drawer tap targets in `Navigation.tsx`; fixed missing `type="button"`, `aria-label`, `<label htmlFor>`, empty filter states, and keyboard/touch rename visibility across modals.

### Changed
- **Lean tier-aware `Max setup`**: streamlined non-redundant role-based planner to `3/4/4/4` models (saving ~1.8 GB on Tier 3) and updated `docs/api.md`.
- **Engine-aware Voice Lab Inspector**: gated `Refinement steps`, `Split long text`, `Preprocess reference prompt`, `Demucs`, `Neural mastering`, and OmniVoice hints to `qwen3-tts` / Studio voices; wrapped `VoiceLab.tsx` `localStorage` access in safe helpers.
- **SEO, copy, & repo assets**: updated `robots.txt`, `sitemap.xml`, JSON-LD, OpenGraph dimensions (`1440×900`), refreshed `assets/banner.svg` and `assets/screenshots/voice-lab.png`, added factual comparison matrix + FAQ + exact 15-node list + `voxforge-desktop/` to `README.md`, and removed remaining hype copy (`seamlessly`, `zero latency`, `effortless`).
- **Bundle splitting**: lazy-loaded `WorkflowsDashboard`, `CommandPalette`, `UpdateCenter`, `ApiDocsModal`, and `ServerAccessToken`.
- Version `0.14.4` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

---

## [0.14.3] — 2026-12-24

### Fixed
- **Windows sidecar port dual-bind guard**: added `SidecarHTTPServer` (`allow_reuse_address = os.name != "nt"` with `SO_EXCLUSIVEADDRUSE` on Windows) so a second sidecar fails loudly instead of silently dual-binding `:9000` and shadowing requests.
- **Hardware tier RAM floor**: `HardwareProbe::determine_tier` now requires `total_ram_mb >= 4096` before promoting AVX2/NEON hosts to `TIER_2_STANDARD`, keeping 2 GB ARM64/AVX2 devices on `TIER_1_MINIMAL`.
- **Hardware tier serialization**: unified `HardwareTier` `serde` and `Display` names (`TIER_1_MINIMAL` .. `TIER_4_ENTERPRISE`) and added 7-machine × 4-tier E2E matrix test.
- **Core hardening**: honored `VOXFORGE_DATA_DIR`, hardened scoped local file reads and Piper LRU worker pool, persisted profile store, honest SHA-256 update copy, and logged sidecar exception handlers.

### Changed
- **Piper persistent worker**: reused native Piper process via `--json-input` (warm median `0.967s` / RTF `0.151` vs old `2.153s` / RTF `0.331`).
- **Modularization & proof**: split `qwen3.rs` into submodules, extracted `VoiceLab` subcomponents, added `node --test` UI suite, tightened README with audio demos and refreshed screenshots, and removed unwired Postgres Compose profile.
- Version `0.14.3` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

## [0.14.2] — 2026-12-23

### Fixed
- **IndicF5 runtime isolation**: the `indicf5` sidecar now runs a sidecar-owned inline F5-TTS 0.6.2 + Vocos 0.1.0 inference runtime over pinned data files instead of `transformers` `trust_remote_code` / mirror Python code. It verifies SHA-256 digests for the pinned `Aditya02/IndicF5` commit `2e5d2a01831de19cad0255fb4ce89e0fcd2c377e` and `charactr/vocos-mel-24khz` commit `0feb3fdd929bcd6649e0e7c5a688cf7dd012ef21`, refuses unpinned non-default repositories before any Hugging Face lookup, keeps the explicit `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` opt-in, and never executes the mirror's bundled `f5_tts` overlay.
- **Lightweight IndicF5 install**: the `indicf5` runtime profile no longer installs `transformers`, `accelerate`, or `f5-tts`; it pins `torch==2.6.0`, `torchaudio==2.6.0`, `soundfile==0.14.0`, `scipy==1.15.3`, `pydub==0.25.1`, `safetensors==0.8.0`, and `huggingface-hub==2.7.0`. Runtime detection and Model Catalog copy match the lightweight opt-in runtime; the optional legacy `f5tts` backend still requires `f5-tts`.
- **Reference window parity**: IndicF5 and legacy F5-TTS slice overlong reference clips at 15s while OmniVoice keeps its 20s limit, dropping the full-length transcript consistently when a window is selected.

### Changed
- Third-party licenses now include MIT attribution and license text for the inlined F5-TTS, x-transformers, torchdiffeq, and Vocos inference portions.
- Version `0.14.2` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

## [0.14.1] — 2026-12-23

### Changed
- **Release packaging**: Windows binaries are Authenticode-signed before the portable ZIP and Inno Setup installer are built, and the installer itself is signed afterward; a configured certificate now fails the release if `signtool` is missing or signing fails. Release uploads use explicit per-platform asset lists, and the checksum job verifies every expected asset before hashing only those files.
- **Installer and launcher honesty**: Windows/Unix one-line installers clearly install the CLI + browser studio (not the native desktop app), reject unsupported Linux arm64 prebuilt downloads, resolve releases through `VOXFORGE_VERSION` / the GitHub latest API / the `releases/latest/download` alias instead of a hardcoded version, and the npm launcher rejects Linux arm64 with build-from-source guidance. Added `VOXFORGE_VERSION` tag normalization in the npm launcher.
- **Launch docs and copy**: removed `dev-key-123` placeholder auth examples, added required env vars to the `docker run` example, pinned manual sidecar install commands in `docs/voice-cloning.md`, pinned the neural Compose sidecar package install, and replaced remaining "Neural Speech Studio" / marketing wording with accurate product descriptions.
- Version `0.14.1` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.
- **README truthfulness**: removed unsupported Chatterbox 23-language, SQLite-default storage, Supertonic, and IndexTTS runtime claims plus marketing "Enterprise" labels from the README. The README now states the actual in-memory `MemoryStore` plus JSON voice-profile persistence and notes that the optional Compose Postgres container is not wired to VoxForge storage.
- **Voice conversion backend header**: `POST /v1/audio/speech-to-speech` and `/v1/audio/voice-conversion` now return `x-voxforge-backend` for standard target voices as well as cloned profiles (with sidecar device/warning headers when reported).
- **Fail-closed voice cloning**: `POST /v1/voices/clone`, profile refinement, and cloned synthesis now require a ready, cloning-capable neural sidecar. Requests without one return HTTP `503` (`cloning-failed`) unless the caller explicitly opts in with `allow_tone_match=true` for non-neural Edge-TTS + DSP Tone Match. Opt-in profiles record `cloning_mode=tone-match`, `cloning_backend=local-dsp`, `zero_shot=false`, and a non-neural warning; default routing, DSP quality chain, ASR defaults, and profile format are unchanged.
- **Honest engine display name**: the legacy `qwen3-tts` engine ID displays as **VoxForge Studio Engine** (with Studio voices `VoxForge Conversational Female` / `VoxForge Studio Narrator`). IDs remain unchanged for API, profile, and alias compatibility.
- **Runtime license acknowledgment**: restricted/unknown model installs and sidecar starts require explicit acknowledgment across REST (`409 license-acknowledgment-required`), UI, MCP, and CLI; default max setup excludes restricted models and reports `skipped_restricted_ids`.
- **Sidecar and container hardening**: optional Python backends use pinned revisions, IndicF5 remote code is opt-in, Docker defaults to loopback with required API/database credentials and no exposed Postgres port, and stale zero-Python/neural-embedding claims were corrected.
- `THIRD_PARTY_LICENSES.md` ships in release archives, Windows installer, Docker image, install scripts, and npm package; embedded Studio UI rebuilt.

## [0.14.0] — 2026-12-22

### Added
- **Pocket TTS backend**: optional CPU-first `pocket` sidecar (`pocket-tts==4.0.1`) and curated `pocket-tts` catalog model (CC-BY-4.0 non-gated weights). Preset voices work offline; reference cloning is detected from the loaded model's `has_voice_cloning` capability and rejected clearly when the non-gated weights are active.
- **VoxCPM2 backend**: optional isolated-environment `voxcpm` sidecar (`voxcpm==2.0.3`, Apache-2.0) and curated `voxcpm2` catalog model for 44.1 kHz multilingual cloning on CUDA workstations. Excluded from automatic max-setup plans and default runtime pins.
- **Explicit license gating**: restricted/unknown catalog models require explicit acknowledgment across UI, API (`acknowledge_license=true`, HTTP 409 `license-acknowledgment-required`), MCP, and CLI (`--acknowledge-license`). Edge-TTS requires a first-use cloud disclosure. Default max setup stays permissive-only and reports `skipped_restricted_ids`; acknowledged restricted models become opt-in extras.
- **Third-party notices**: `THIRD_PARTY_LICENSES.md` ships in Windows ZIP, macOS/Linux tarballs, Inno Setup installer, Docker image, install scripts, and npm package. MCP directory metadata (`server.json`) and README engine matrix added.

### Changed
- **Hardware probe precision**: GPU detection uses real `nvidia-smi` results and real Apple Silicon unified memory; fabricated CUDA/DirectML fallbacks removed. Tiering is deterministic, and recommended engine IDs match registered engines (`qwen3-tts`, `kokoro`, `piper-tts`, `edge-tts`, `pocket-tts`).
- **Pinned optional Python runtimes**: runtime profiles and sidecar launch scripts pin exact `==` package versions and fail closed; synthesis, ASR, and DSP quality thresholds are unchanged.
- Version `0.14.0` synchronized across workspace, desktop app, npm package, MCP server manifest, installers, documentation, Winget manifest, and embedded Studio UI.

### Fixed
- **Consent dialog accessibility**: license acknowledgment modal traps focus, sets initial focus, closes on Escape, and restores focus to the invoking control.
- **Studio polish**: replaced the remaining Sparkles icon with `Layers` and moved PyTorch/CUDA runtime status onto a readable separate line.
- Embedded Studio UI rebuilt for `0.14.0`.

## [0.13.5] — 2026-12-22

### Changed
- **License**: Relicensed VoxForge from `Apache-2.0 OR MIT` to the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). Previous releases remain available under their original licenses. Release archives, container images, the Windows installer, local installers, and the npm package now ship the AGPL-3.0 license text.
- **Version metadata**: Synchronized `0.13.5` across workspace, desktop app, npm package, MCP server manifest, installers, documentation, and embedded Studio UI.

## [0.13.4] — 2026-12-22

### Fixed
- **Pipeline Canvas workflow view**: the quick-add node menu is now searchable, portaled above clipped panels, and clamped to the viewport; workflows auto-fit on mount, switch, import, arrange, and inspector open/close (including sticky notes); a floating zoom toolbar and keyboard shortcuts cover zoom, reset, and fit; menus close on outside click and Escape.
- **Timeline voice selector and clip editor**: `StudioSelect` menus render in a viewport-clamped portal with keyboard navigation, fixing overlap and clipping inside the timeline; clip editor interactions were polished.
- **A/B Testing Lab**: `/v1/qa/ab-test?include_audio=true` returns exact WAVs from the same synthesis used for metrics; recommendations prefer audible audio, then fewer clipped samples, then lower latency; the UI adds double-blind audition/reveal, request cancellation, error recovery, stale-result invalidation, and a WAV-only watermark verifier (including payload `0`).
- **Hermetic API tests**: transcription sidecar auto-discovery on well-known local ports is disabled in API unit tests, so a developer's running sidecar cannot leak into test results; explicit `VOXFORGE_SIDECAR_URL`/`VOXFORGE_QWEN3_URL` configuration still works.

### Changed
- **Discoverability metadata**: canonical landing-page URL (`voxforge.run.place`), Open Graph card, JSON-LD, `robots.txt`, `sitemap.xml`, and expanded npm keywords.
- Embedded Studio UI rebuilt for `0.13.4` version labels.

## [0.13.3] — 2026-12-21

### Added
- **System-wide model install detection**: the catalog now reconciles managed/AppData model directories, HuggingFace hub snapshots, OpenAI Whisper caches, and Silero runtime caches. Detected installs report `installed_source`, skip redundant downloads, and cannot be removed by catalog uninstall (`409 Conflict`).
- **Tier-aware one-click max setup**: `GET /v1/catalog/max-setup` and `POST /v1/catalog/max-setup/install` build and install a hardware-tier plan covering TTS, ASR, VAD, and compatible extras, with background progress reporting.
- **Full language-catalog regression coverage**: Rust and sidecar tests cover all 646 catalog language IDs and the Edge locale routing matrix.

### Fixed
- **Cross-lingual cloning targeting**: explicit request language wins; non-Latin script detection and confidently detected Latin-script text can override a mismatched profile language, while matching regional variants and short/ambiguous text keep the profile language; `AUTO` infers from text.
- **OmniVoice catalog language collapse**: raw catalog IDs (`acm`, `aeb`, `apc`, `apd`, `arb`, `ary`, `arz`, `no`, `npi`, and others) are preserved end to end across cloned REST routes, MCP, and the sidecar. The UI language selector no longer hides distinct catalog IDs behind substring name matching and renders pinned catalog language names correctly.
- **Cloning honesty and reference BGM handling**: reference audio is stored and analyzed as-is; `isolate_vocals` is opt-in on cloned synthesis, uses Demucs when available on the neural sidecar, and warns before falling back to the raw clip (the local DSP path never runs Demucs). Docs and UI clarify that delivery/emotion cloning is approximate and `instruct` is not exact reference-emotion extraction.
- **ASR, runtime recovery, and API/UI parity**: hardened transcription and catalog store recovery, Kokoro/Piper/Qwen3 runtime paths, voice-profile refine transcript handling, deterministic OmniVoice seed fallback warnings, and REST/MCP/UI parity.

### Changed
- Embedded Studio UI rebuilt for `0.13.3` version labels.
- README Voice Lab and Model Catalog screenshots refreshed.

## [0.13.2] — 2026-12-20

### Fixed
- **Studio UI polish and layout cleanup**: desktop TitleBar now uses the real Logo mark and the duplicate sidebar brand is hidden on the desktop rail; Logo SVG IDs are scoped with `useId`; uppercase labels are softened; the Pipeline Canvas bottom toolbar is docked and the Mini-Map is tucked top-right; Mastering Rack and Signal Report are de-boxed; secondary amber CTAs are demoted; Timeline uses 84-bucket track-colored waveforms; Workflows date column is widened; QA Lab callback-ref audio duration is fixed; literal backticks and raw CPUID strings are stripped.
- **Local Cargo update hint**: update-check message no longer includes markdown backticks.

### Changed
- Embedded Studio UI rebuilt for `0.13.2` version labels.

---

## [0.13.1] — 2026-12-19

### Fixed
- **Malayalam cloned-voice stale/poisoned transcript cache**: prompt cache schema is now `v4`; raw transcript cache aliases are stored or probed only when a supplied transcript remains aligned with the clip, never for auto-transcribed or window-dropped references.
- **Repeat Malayalam auto-transcription latency**: validated auto-transcripts persist in a separate transcript cache keyed by cleaned reference WAV, language, and ASR tag, so repeat requests skip expensive Malayalam ASR while still warning that the transcript was auto-generated.
- **Malayalam ASR readiness reporting**: health now requires both the fine-tuned model and the `faster-whisper` package, with an explicit unavailable reason when either is missing.
- **OmniVoice audio-only fallback collapse**: fallback synthesis now derives an explicit duration from the target text instead of relying on a dummy duration that produced ~1s output.

### Changed
- Embedded Studio UI rebuilt for `0.13.1` version labels.
- Release workflow npm publishing is idempotent: an already-published version is skipped with a notice instead of failing.

---

## [0.13.0] — 2026-12-19

### Added
- **Graphite Studio console UI overhaul**: added hardware-style `StudioControls` primitives (switch, fader, select, VU meter, audio deck), upgraded visualizers, and rebuilt Voice Lab with voice roster, mastering rack, voice design, and voice blend flows. Catalog, Hardware, QA Lab (double-blind metrics gated until reveal), Timeline (stereo panning + unified scroll), Pipeline Canvas (shoulder ports + docked execution drawer), and Workflows (inline JSON validation + Comms workflows) were refreshed in the same pass.
- **Fine-tuned Malayalam ASR routing**: faster-whisper now routes Malayalam to the fine-tuned CT2 model with tokenizer fallback, silence-aware chunking, model prefetch, and health reporting. Sidecar warnings, backend, device, and transcript-source metadata propagate through the engine, REST headers, and UI notices, and runtime installs include both `openai-whisper` and `faster-whisper`.
- **All-language parity**: alias and `zh` variant handling is aligned across Rust, the sidecar, and the UI; script detection is expanded; Whisper hints and OmniVoice fallbacks cover all 151 Edge locales and all 646 catalog language IDs; dead Edge locales map to live voices; language codes are validated against the bundled catalog.
- **Cross-script TTS fallbacks**: Edge synthesis falls back to verified same-gender multilingual voices when a locale voice fails or returns silence (`ru`, `el`, `th`, `hy`), and `Qwen3TtsEngine` routes scripts with no working Edge voice (`pa` Gurmukhi, `or` Odia) to the local OmniVoice sidecar with explicit errors when the sidecar is missing or returns invalid/silent audio.

### Fixed
- **`faster-whisper` non-Malayalam decode failure**: WAV input is decoded once to a 16 kHz float32 array before `model.transcribe`, avoiding the PyAV 19 `metadata_errors` `TypeError` triggered by passing a file path; the path fallback remains only if decode fails.
- **Corrupt reference uploads accepted as raw PCM**: sidecar `/transcribe` now runs in container-only mode and the legacy headerless raw-PCM heuristic requires at least 4,800 bytes. Corrupt uploads return sidecar 400 → API 502 quickly while valid WAV/MP3/OGG/FLAC/M4A/AAC uploads still transcribe normally.
- **Bad auto-transcripts and silent sidecar failures**: invalid auto-transcripts are rejected with a UI notice instead of creating profiles; configured sidecar transport errors fail loudly, and local-DSP fallback is reported.
- **Voice Lab 1280×800 crash guard**: null-safe custom-voice handling and guarded generation prevent the narrow-viewport crash; cloned-HQ chunk errors propagate instead of being dropped.
- **Edge locale table cleanup**: duplicate `az-AZ` removed, `as-IN` region mapping corrected, and dead locales mapped to live voices while preserving all selectable catalog codes.
- **Installed runtime setup**: setup reuses the installed managed runtime without slow re-probing.

### Changed
- Embedded Studio UI rebuilt to ship `0.13.0` version labels and the audited UX fixes.

---

## [0.12.0] — 2026-12-18

### Added
- **Direct audio language detection for cloned reference clips**: Whisper's `/transcribe` language and confidence are now captured by the neural sidecar and returned by `POST /v1/audio/transcriptions` (`language`, `language_probability`) and `POST /v1/voices/clone` profile metadata. With `language: "AUTO"`, cloning detects the spoken language directly from the uploaded clip even when a transcript is supplied, falling back to transcript-text detection only when audio detection is unavailable or low-confidence. CLI and MCP clones share the same resolver.
- **Voice Lab auto-detects clip language**: uploading, recording, fetching from URL, or loading a demo reference while the language selector is on Auto-detect now runs Whisper automatically once the sidecar is ready, shows the detected language + confidence, selects the matching regional locale, and fills the reference transcript when empty (or still synced to a guided script).

### Fixed
- **Auto language resolution forced regional codes**: bare Whisper codes (`ml`, `hi`, `en`, …) now map to selectable regional BCP-47 tags (`ml-IN`, `hi-IN`, `en-US`, …) instead of failing to match the UI voice catalog.
- **Concurrent `/transcribe` requests could race the shared Whisper model**: ASR load/transcribe/release and the openai-whisper `detect_language` capture wrapper are now serialized with a re-entrant lock, preventing duplicate CUDA model loads and mid-inference releases.
- **Sidecar transcription parity and validation**: `POST /v1/audio/transcriptions` now rejects invalid `language` values with `400`, the neural sidecar serves `json`, `text`, `srt`, `vtt`, and `verbose_json` with real segments, and only absent or Whisper-compatible model ids route to it (`mock-asr` and unknown ids stay on the registry, unknown → `404`). Invalid sidecar transcripts expose no segments across REST, MCP, CLI, and pipeline; `/transcribe` always reports an explicit `valid` flag. Sidecar disable sentinels (`off`/`none`/`disabled`), trimmed endpoint URLs, malformed/empty sidecar responses, and `/transcribe` probe overrides are all honored.
- **Cloning dedupe ignored resolved language**: reuse checks now run after language resolution and compare the resolved language, so the same clip/transcript cloned as `en-US` and `fr-FR` yields distinct profiles while exact retries still return the existing profile.
- **Non-English text refinement was stripping lexical words**: `POST /v1/audio/refine`, MCP `refine_text`, and Studio dictation now respect the language (English filler rules apply only to English or omitted), so German “er/um” or other lexical tokens are preserved. Docs now cover `/v1/audio/refine` and the corrected path.
- **Language-code normalization narrowed**: Chinese script/region mapping (`Hans`/`Hant`/`CN`/`TW`) now applies only when the base language is `zh`, preserving tags such as `en-HK` and `de-CH`.
- **Studio UI error handling and validation sweep**: API failures share one robust RFC 7807/OpenAI/validation error extractor; native `alert()` dialogs were replaced with inline notices/toasts; clone detection, dictation, manuscript parsing, transcription, and text refinement abort cleanly with stale-response guards; file inputs validate type/size/empty/read errors; clipboard failures are surfaced; modals support Escape/focus trap/restore; workflow JSON import is bounded; watermark verification rejects empty/oversized files; First-Run Wizard surfaces Python probe failures instead of hiding them.

### Changed
- Embedded Studio UI rebuilt to ship `0.12.0` version labels and the audited UX fixes.

---

## [0.11.1] — 2026-12-17

### Fixed
- **CUDA voice cloning failed without `triton`**: Transformers 5.x auto-applied Hub kernels (`kernels-community/liger-kernels`) during OmniVoice load, which import `triton`. The neural sidecar now sets `USE_HUB_KERNELS=NO` by default (explicit user override still wins), so CUDA loads with no `triton` install.
- **Turing/sm_75 CUDA dtype regression**: the old heuristic chose fp16, which runs at ~0.3 TFLOPS on GTX 1650 versus ~1.5 TFLOPS for bf16. The sidecar now probes fp16 vs bf16 matmul throughput once during load and falls back to a capability heuristic; `VOXFORGE_OMNIVOICE_DTYPE` still overrides. Live 16-step browser synthesis dropped from ~72s (CPU) to 12.5s.
- **VRAM spill on 4 GB GPUs**: when CUDA VRAM is under 6 GB, the OmniVoice `audio_tokenizer` is offloaded to CPU after load, freeing ~0.8 GB and preventing the ~4.6 GB WDDM spill observed with fp16 + GPU tokenizer.
- **Demucs vocal isolation was never installed**: `demucs` is now part of the `full_cloning` runtime profile and the First-Run Wizard copy names it. `isolate_vocals_demucs()` uses CUDA when ≥1500 MB VRAM is free, falls back to CPU adaptively, retries CPU on failure, extends the timeout, reports `demucs_device`, and emits explicit warnings when separation fails or is unavailable.
- **Neural sidecar and cloning hardening**: Voice Lab now surfaces sidecar readiness, backend, device, and errors instead of failing silently, auto-starts an installed OmniVoice sidecar, exposes neural synthesis options (steps, precision, prompt preprocessing, sentence splitting/pauses, vocal isolation, mastering profile), preserves `AUTO` cloned-voice language, accepts more reference formats, and validates clone/synthesis requests; sidecar startup and MCP HTTP clone/refine paths were hardened in the same pass.
- **Live self-update progress**: the update centre now animates progress while applying an update.
- Dependency and embedded UI refreshes: `lucide-react`, `@types/react`, `@fontsource-variable/*`, `chrono`, `tokio`, `thiserror`, `serde_json`, and `clap`; Docker/GitHub Actions bumps.

### Changed
- `full_cloning` setup now installs Demucs alongside OmniVoice, so `isolate_vocals` works out of the box.
- Embedded Studio UI rebuilt to ship `0.11.1` version labels and updated setup copy.

---

## [0.11.0] — 2026-12-15

### Added
- **Every curated model now pins an upstream SHA-256**. All 17 catalogue entries carry the exact digest of the weight file VoxForge downloads, plus an upstream licence and licence URL. Downloads already hashed the `.part` file and failed closed on a mismatch; before this release every entry shipped an empty pin, so the check never ran. A new catalogue test rejects empty, malformed, or placeholder digests, missing licence URLs, and download URLs outside the host allow-list. See [Model Provenance, Checksums & Licences](docs/model-provenance.md).
- **Licence and verification are visible before install**: the Studio catalogue shows a `Verified` badge (with the digest in a tooltip) and a `License` link beside the existing Docs link, both driven by the same catalogue fields the downloader enforces.
- **Agent distribution**: a VoxForge agent skill (`skills/voxforge/SKILL.md`), an agent-oriented install guide (`docs/install/agent.md`), and a `server.json` MCP registry manifest. The npm package declares `mcpName: io.github.amg555/voxforge` so a published version can be listed in the MCP Registry.
- **Prebuilt container image**: the release workflow now builds and pushes `ghcr.io/amg555/voxforge` (`latest` + version tag), and `docker-compose.yml` uses it with a local build fallback.
- **npm release path**: the release workflow publishes `packages/voxforge` when `NPM_TOKEN` is configured; an unset token skips the job with a notice instead of failing the release.

### Changed
- **README claims match the code**: replaced "646+ language zero-shot cloning" with the actual paths (Qwen3 reference cloning; 130+ Edge-TTS locales; script routing), replaced "100% local" with a local-first statement that names Edge-TTS as a cloud relay and the update check as an outbound call, and downgraded the status badge to Public Beta. Docker instructions no longer imply Postgres is part of the default stack.
- `SECURITY.md` now lists 0.11.x / 0.10.x as supported instead of 0.6.x / 0.5.x.
- `CONTRIBUTING.md` now describes the real 15-crate workspace, the CI gates, conventional commits, and the catalogue pinning requirement.

### Added (docs)
- `docs/model-provenance.md`, `docs/benchmarks.md`, `docs/install/agent.md`, and `skills/voxforge/SKILL.md`.

---

## [0.10.3] — 2026-12-15

### Fixed
- **A new data directory inherited the previous install's runtime**: the managed-Piper lookup searched `%APPDATA%\VoxForge` and `~/.voxforge` in addition to the active data directory, so a server started on a fresh `--data-dir` reported `piper_native_installed: true`, the UI self-heal marked setup complete, and first-run setup never appeared. The lookup is now scoped to the data directory this process is using: reproduced on 0.10.2 with a stub `%APPDATA%\VoxForge\bin\piper\piper.exe` and an empty data dir (`piper_native_installed: true`), now `false` with the wizard showing, and `true` only once the binary exists inside that data directory.

---

## [0.10.2] — 2026-12-15

### Fixed
- **Parallel model downloads never actually ran**: the downloader probed the file size with a `HEAD` request and required `Accept-Ranges` on the answer. The CDN in front of the curated catalog does not return that header for `HEAD`, so every install silently fell back to one blocking stream — the four-connection downloader shipped in 0.10.1 was dead code in practice. The size probe is now a one-byte `Range: bytes=0-0` `GET`, which is the same request the downloader is about to make and carries the length in `Content-Range`. On this link a single connection moved 0.17–0.4 MB/s while four ranges moved 3.8 MB/s.
- **Interrupted multi-connection downloads started over from zero**: each range was written to a temporary `.chunkN` file that was deleted on failure, so a cancelled or crashed install lost every byte and left the scratch files behind. Range files are now kept and treated as valid prefixes — the next attempt requests only the tail of each range. Resuming a 63 MB voice after killing the server at 18 MB announced `cached_bytes=18299858` and finished the remainder.
- **Progress text froze at "Preparing download"** for the whole transfer. The install now reports `Resuming partial download`, `Downloading weights over N connections`, `Assembling downloaded ranges`, `Verifying checksum`, and `Installed`.
- **Speed and ETA were lifetime averages, not current throughput**: a resumed download reported the cached bytes as if they had just arrived, and the estimate collapsed to zero once byte updates became dense because the sample buffer filled with same-millisecond readings. Throughput is now a mean over the last six seconds, one sample per 100 ms, and the resumed prefix restarts the window instead of counting as speed. Percent also includes cached bytes, so a resumed install no longer sits at 0% while a third of the file is on disk.
- **The catalog now says `stalled`** instead of `starting…` when a download has moved bytes but is no longer moving any, and the progress block shows the phase message as a tooltip.

---

## [0.10.1] — 2026-12-15

### Added
- **Cloned voices keep the language of their reference**: `POST /v1/voices/clone` with `language` empty or `"AUTO"` now detects the language from `reference_transcript` (16 stop-word sets, diacritic hints, and a confidence margin over the runner-up) instead of inheriting whatever the main text box held. Explicit codes still win, and a reference with no transcript stays honestly `AUTO` rather than guessing.
- **Live install progress and true background downloads**: model weights download resumably from a `.part` file via `Range`, verify their SHA-256 from disk after transfer (so a resumed stream still verifies), and split files of 32 MiB and up across four ranged connections for throughput. `POST /v1/catalog/models/{id}/install?background=true` returns `202 Accepted` and detaches the job from the request, `GET /v1/catalog/installs` and `/v1/catalog/installs/{id}` report `queued → downloading → verifying → installed|failed` with bytes, percent, speed, and ETA, and the UI polls them so a closed tab no longer aborts a download.
- **The studio says what it actually spoke**: the cadence humanizer and romanized-to-native transliteration rewrote the prompt invisibly. The Voice Lab now records the source text and every rewrite it applied, and offers an `Adjusted for speech` panel with *You typed* / *Actually spoken*.
- **`Ctrl`/`Cmd`+`Enter` renders** from the script editor.

### Fixed
- **Cloned voices all landed in the same register**: clone pitch was calibrated against a nominal base-voice F0 table that is wrong on real voices (Guy is listed at 118 Hz and measures 147), so clones from different speakers came out within a few Hz of each other. Pitch is now calibrated against the measured F0 of the chosen base voice (cached per process), with the table kept only as a fallback; speaker identity is decided from pitch and formant agreement rather than the 512-D cosine.
- **Onboarding asked to install what was already installed**: dismissing the wizard never persisted `setup_completed`, so it re-opened on every load, and the "is anything installed" check only looked at Python packages. Dismissal, Escape, and the close button now persist it, `/v1/system/setup-status` reports the installed catalog model ids and whether the managed Piper binary exists, and an install that is already present marks setup complete instead of prompting again.
- **The Back button did nothing**: the active tab lived only in React state, so browser and desktop Back either left the app or was ignored. The tab is mirrored into the URL hash with `pushState`, restored from `popstate`, and kept on reload; the first entry uses `replaceState` so Back at the start of a session still leaves.

### Changed
- **Voice Lab clarity**: roster rows show the engine's human name plus a full-name tooltip instead of repeating a raw id, the language bar reads `All 646 languages` and labels its chip `Detected` or `Pinned`, the empty stage states the next action, and the inspector is full width under `sm`. The catalog header counts weights in words.

---

## [0.10.0] — 2026-12-15

### Added
- **Pronunciation lexicon import/export (W3C PLS)**: The Pronunciation Lexicon panel can now import and export lexicons as W3C Pronunciation Lexicon Specification (`PLS`) XML or JSON. New endpoints `POST /v1/pronunciation/dictionary/import` (merge or replace-all) and `GET /v1/pronunciation/dictionary/export?format=pls|json` make medical, brand, and acronym dictionaries shareable and backs them up, with a drag-free file picker, paste box, and clipboard copy in the UI.
- **Inline `[whisper]` delivery tag**: Wrap any span of a prompt in `[whisper]…[/whisper]` (a bare `[whisper]` runs to the end) to colorize just that span with the whisper delivery style — reduced pitch span, gentler dynamics, and added aspiration — matching the request-level `instruct: "whisper"` directive. Available from the studio's tag inserter and honored by both the workstation and clone pipelines.
- **MCP tools to move cloned voices between machines**: `export_voice_profile` writes a cloned profile as a self-contained `.voxpersona` bundle (profile, embedding, prosody defaults, and inlined reference audio) either inline or to a local file, and `import_voice_profile` registers such a bundle (inline object or file) as a persistent clone. Agents can now carry a voice from one host to another without re-cloning.

### Fixed
- **An exported `.voxpersona` bundle was not actually portable**: a profile cloned from a local `reference_audio_path` stored only that path, so `GET /v1/voices/{id}/export` (and the Voice Lab's Export button) produced a bundle whose reference audio existed on the exporter's machine alone — importing it elsewhere gave a profile that could not clone. Export now reads the referenced file, inlines the bytes as Base64, and clears the path, so the bundle is self-contained; a bundle whose referenced file is gone fails loudly with `422` instead of shipping an unusable profile. The Export action is also only offered for custom (profile-backed) voices, which are the only ones that can be exported.
- **The lexicon tester's offline fallback could crash on punctuation terms**: when the live preview request failed, the "Interactive Rule Tester" built a regex straight from each term, so a term like `C++` or `(sic)` threw a `SyntaxError` and aborted the fallback. Terms are now regex-escaped.
- **A pipeline let the last voice's sample rate re-time every segment**: the Synthesizer node overwrote the execution context's sample rate with each voice's rate as it went, so in a multi-voice pipeline every earlier segment was merged and processed at the *last* voice's rate — a Piper line (22.05 kHz) rendered after a 24 kHz voice came out mis-timed, and vice versa. Each segment is now resampled to the pipeline's rate as it is produced.
- **A dubbed line from a different-rate engine played at the wrong speed**: `/v1/audio/dub` mixed every speaker into a fixed 24 kHz buffer and discarded each engine chunk's own sample rate, so a line rendered by Piper (22.05 kHz) played ~8.8% fast and high and its reported `duration_seconds` did not match the audio it described. Each line is now resampled to the mix rate before placement.
- **Push-to-talk dictation recorded nothing**: the global-hotkey effect was keyed on `isRecording`, so the moment `startRecording()` set that flag React ran the effect cleanup — which stopped the `MediaRecorder` and closed the audio context it had just created — and capture was aborted before the first chunk. The listener now registers once (reading state through refs) and the recorder teardown runs only on unmount.
- **The Twilio media-stream gateway accepted the WebSocket then went silent**: `GET /v1/telephony/twilio/stream` upgraded the socket and dropped every inbound `media` packet, so callers sat on dead air with no error. It now returns `501 Not Implemented` (documented as such) until the ASR→TTS media pipeline exists.
- **An audio path could escape the sensitive-directory rules**: `POST /v1/audio/transcriptions` blocked relative `..` traversal but accepted any absolute path, so `/etc/…wav` or `C:\Windows\…wav` was opened and its contents leaked back as a transcript. Absolute paths into the known system directories (`/etc`, `/proc`, `C:\Windows`, `C:\Program Files`, …) are now rejected, matching the documented path-sandboxing policy.
- **Hex-encoded audio was silently mis-decoded, and a bad payload became garbage**: the shared audio decoder skipped any character outside the base64 alphabet and never failed, so the documented "base64 **or hex**" input never actually took the hex branch — a hex payload was base64-decoded into noise and transcribed. A hex string is also valid base64, so hex is now detected first, the base64 decode is strict, and unparseable input is a clear error instead of silent garbage.
- **A benchmark panic wedged the endpoint**: the run-in-progress flag was cleared only after `run_all()` returned, so any panic left it set forever and every later `POST /v1/benchmark/run` answered `409` until restart. The flag is now released by a drop guard.
- **Dubbing scripts past the mix cap were silently truncated**: lines whose samples fell beyond the internal length cap were dropped from the mixed buffer while still listed in the response's per-line breakdown (timings for audio that was not there). Such a request now returns `400` instead.
- **The model list reported a hardcoded creation time**: `GET /v1/models` stamped every card with the constant `1700000000`, so a client sorting or filtering by `created` saw a fixed 2023 timestamp. The field now carries the server's start time, which is stable for the process and honest about when this catalog was served.
- **The UI hid several failure modes**: the MCP bridge badge never showed "offline" and its health probe never re-ran after the base URL changed; the API-docs modal and the MCP flyout — both `role="dialog"` — could not be dismissed with Escape; the pronunciation tester silently swapped in a local regex guess when the server call failed; audio play failures were dropped; and a failed voice-list fetch was swallowed with no log. Each now reports the failure it hid.
- **Interrupted clip auditions leaked an object URL, and the undo stack could double-record**: the timeline only revoked a clip's `URL.createObjectURL` on `ended`, so pausing or switching clips leaked one per audition; and `pushHistory` pushed a snapshot from inside a `setPipeline` updater, so React StrictMode's double-invoked updaters recorded every canvas edit twice. The clip URL is revoked on stop/switch/unmount and duplicate consecutive history snapshots are ignored.
- **Every cloned voice was listed twice, and a typed clone name was discarded**: A cloned profile is known to both the engine that owns it and the shared profile store, so `GET /v1/voices`, the `voxforge://voices` MCP resource, and the `list_voices` MCP tool returned two entries per clone (the MCP copy also mislabelled the engine one as `is_cloned: false`). All three now deduplicate by id. Loading the Host/Dispatch demo reference also overwrote a name the user had already typed; it is only suggested when the field is blank.
- **Cloned voices that no longer exist stayed selectable**: The voice list merged cloned voices cached in the browser ahead of the server list and never reconciled them, so a fresh data directory, a second machine, or a profile deleted elsewhere still showed phantom clones; choosing one synthesized a different speaker. When the server answers, cached clones it does not return are dropped (designed/persona/imported voices are client-side and kept).
- **Voice profile verification could resolve the wrong profile**: `/v1/voices/verify` fell back to a suffix/prefix and case-insensitive name match, so `voice_profile_id: ""` resolved to the first stored profile (a seeded default) and any non-exact id (e.g. `"female"`) silently produced a biometric verdict for a *different* speaker. Resolution is now exact (by id, or case-insensitively by name) and a named-but-missing profile returns 404. A profile with no stored embedding and unreadable reference audio now returns 422 instead of scoring a confident mismatch against an all-zero vector.
- **Dub, pipeline, and conversion silently substituted a different voice/mixer**: `/v1/audio/dub` fell back to the first registered voice when a line's speaker did not resolve, and a cloned-line synthesis failure was swallowed into an empty segment (the line vanished); the pipeline `Synthesizer` node did the same first-voice fallback; and a failed video mux reported success with no video written. All now fail loudly with a clear error (or, for the pipeline's *default* voice only, use any available voice). `gap_ms` is capped, `speed` is clamped, and `precision` is validated to `16|24|32` so an unsupported value can no longer silently downgrade the output.
- **Voice routes returned plain-text errors and fabricated success**: `GET /v1/voices`, `/v1/voices/{id}/export`, `/v1/voices/{id}/compose`, `/v1/voices/design`, `/v1/voices/import`, and `POST /v1/audio/refine` returned bare-text error bodies (or, for `compose`, a hard-coded persona for any id) instead of the JSON problem-details contract used everywhere else. They now return JSON `ProblemDetails`, `compose` resolves the named profile and 404s when it is missing, the voice list no longer hides a registry failure as an empty list, and an imported persona with a blank id/name is rejected.
- **Job checkpoints accepted empty ids and swallowed save failures**: `POST /v1/jobs/checkpoint` accepted an empty `job_id` (silently colliding every such job in a shared `jobs/unknown/` directory) with no validation of `job_type`/`title`/chapter `title`/`voice_id`, and chapter `speed` was unclamped. `parse-manuscript` dropped the checkpoint save error, reporting a registered job while nothing was written. Empty fields are now rejected, `speed` is clamped, and a failed save returns 500.
- **Unknown API paths answered `200 text/html`**: The SPA fallback served `index.html` for *any* unmatched path, so a mistyped or removed endpoint (`/v1/nope`) returned HTTP 200 with the UI shell instead of a JSON 404 — making a dead endpoint look alive to API clients. Paths under the reserved API prefixes (`/v1/*`, `/mcp/*`, `/health*`, `/metrics`, `/openapi.json`, `/docs`, `/favicon.ico`) now return a JSON 404; non-API paths keep the SPA fallback.
- **An unknown voice was silently replaced with a different speaker**: `/v1/audio/speech` (and its stream/WebSocket variants) fell back to the named engine's *first* voice when the requested voice could not be resolved — so `voice: "totally-not-a-voice"` returned byte-identical audio to `en-US-AriaNeural` with HTTP 200 and no error. An unknown concrete voice now returns 404, and the engine default is used only when the voice is blank or is the engine/model id. The engine registry also no longer accepts an arbitrary token (e.g. `"foo"`) as an ad-hoc custom voice.
- **`serve --data-dir` ignored for profiles/models**: The CLI configured the data directories twice — once from the default location before command dispatch, then again with the requested `--data-dir`. Because the second call honoured the `VOXFORGE_PROFILES_DIR`/`VOXFORGE_MODELS_DIR` env set by the first, profiles and models stayed at the default location while only jobs/runtime moved. The CLI now configures once from the command's own data dir, so `--data-dir` relocates everything together.
- **Runtime installs, sidecar script, and logs used the default data dir**: With `--data-dir` set, the native runtime installer (`/v1/system/runtimes/install-native`), the embedded sidecar materialization, and the sidecar log directory still wrote under `%APPDATA%\VoxForge`, while the engine looked for the binary under the active data dir — so an installed Piper binary could be invisible. All three now resolve through the active data dir.
- **Delivery style (`instruct`) was ignored on cloud/base voices**: `instruct` was only consumed by the cloned-voice pipeline, so setting a delivery style (e.g. `"whisper"`, `"urgent"`, `"cheerful"`) on an edge-tts, Piper, or Kokoro voice silently did nothing. The non-streaming, streaming, and WebSocket speech routes now apply the same instruct-driven targets (pitch-span, dynamic contrast, spectral tilt, breathiness) to non-clone synthesis, so the studio delivery control has an audible effect everywhere.
- **Streaming speech endpoints panicked per request**: `/v1/audio/speech/stream` wrapped the engine's chunk receiver in `futures::stream::unfold`, which panics (`Unfold must not be polled after it returned Poll::Ready(None)`) as soon as the response body is polled again after completion — every request aborted the connection with a socket reset and killed a worker thread. Replaced with a `poll_fn` adapter over the receiver, which is safe to poll after end-of-stream.
- **Pronunciation rule tester parity**: The panel's tester and the speech endpoint re-implemented dictionary matching with an ASCII `\b` regex, so previews could disagree with real output and never matched non-Latin terms. Both now call the shared Unicode-aware whole-word matcher.
- **Muted text contrast**: Raised the muted text token so 11px labels (voice language badges, counters, hints) clear WCAG AA against the elevated surface instead of sitting at 4.21:1.
- **Paralinguistic tags on `/v1/audio/speech/stream` and `/v1/audio/speech/ws`**: These surfaces passed the prompt straight to the engine, so `[laugh]`, `[pause:…]`, and `[whisper]…[/whisper]` were spoken literally instead of being performed. Both now parse the segment script, splice procedural emotion events inline, and apply the whisper style to whisper spans — matching the non-streaming endpoint.
- **ASR invented transcripts when no backend was available**: `whisper-base` returned three hardcoded English sentences with fabricated word timestamps, Whisper token ids, speakers, and probabilities as a successful transcription whenever no upstream endpoint answered, and the OpenAI-compatible engine returned a placeholder string on any transport/HTTP failure. Both now return a clear error (or an empty transcript for genuinely silent audio), so a placeholder can no longer be mistaken for a real transcript. `speech-to-speech` gains an `asr_model` field so the source transcription can be pinned to a real engine, and returns 404 for an unknown one.
- **Model downloads left truncated files and faked the installed state**: A failed or tampered weight download wrote directly to the final path, leaving a partial file a later run would treat as installed; installs with no downloadable weights were marked `Installed` anyway; a failed `uninstall` was reported as clean; and the catalog write lock was held across the whole multi-GB transfer, blocking every listing. Downloads now stream to a `.part` file and rename on verified success, the installed state is only set when weights exist, removal errors propagate, and the lock is held only to record the result.
- **Rewriting an upsampled signal lost level, and other DSP safety**: Polyphase upsampling attenuated output by the interpolation factor (`16 kHz → 24 kHz` came out ~9.5 dB quiet); the paralinguistic event synthesizer allocated from an unvalidated sample rate; the `ffmpeg` probe treated any successful spawn as an install; and the update client followed redirects anywhere. Upsampling now preserves level, the sample rate is clamped, the probe checks the exit status, and update redirects are confined to the release-download allowlist.
- **Update check never offered a newer pre-release, and self-update could strand the install**: `is_newer_version` only reported a newer build when the current one was a pre-release, so `rc.2` was never offered over `rc.1`; the Windows binary swap discarded the result of restoring the backup when activation failed; and a malformed `sidecar/start` body was silently ignored. Pre-release identifiers are now compared per semver, a failed restore is reported, and a bad sidecar body is a 400.
- **MCP `execute_pipeline` spoke the template's demo script**: the pipeline's `TextInput` node overwrote a caller-supplied `input_text`, so the tool returned success while synthesizing placeholder dialogue instead of the requested script. A caller script now takes precedence.
- **An MCP path could escape the sandbox via a symlink or Windows 8.3 name**: the path check was purely lexical, so a symlink inside an allowed directory (or a `PROGRA~1` short name) reached a system file. The target — or its nearest existing ancestor, for a not-yet-created output — is now canonicalized and re-checked against the denylist.
- **MCP swallowed errors and truncated input**: `voxforge://voices` returned a success response listing no voices when engine enumeration failed; an unknown resource/prompt returned the argument-error code `-32602` instead of `-32002`; an oversized stdio message was buffered whole instead of rejected; and `embed_watermark` truncated an out-of-range `payload` to `u16`. Each now reports the correct error.
- **MCP advertised parameters its handlers ignored**: `synthesize_speech.response_format` and `refine_voice.transcript` were declared but unused, `speech_to_speech` claimed to preserve tempo when it re-synthesizes, and `embed_watermark.output_mode` was honoured but undeclared. The schemas now match the handlers.
- **MCP audio tools could not be validated before the call**: `clone_voice`, `transcribe_audio`, `speech_to_speech`, `embed_watermark`, `verify_watermark` and `check_audio` reject a call that supplies neither the inline (`*_base64`) nor the path (`*_path`) audio argument, yet their schemas advertised no such constraint. Each now declares `anyOf` requiring one of the two, so a schema-validating client catches the mistake up front.
- **An MCP request with an explicit `null` id was dropped as a notification**: the server keyed notification detection on the deserialized `Option` id, so `"id": null` (a request per JSON-RPC 2.0) never got its response. It now keys on whether the `id` member is present.
- **MCP ran file IO and DSP on the async runtime**: `clone_voice`, `check_audio`, `embed_watermark`, `verify_watermark`, and `speech_to_speech` read files, decoded WAV, and ran watermark DSP directly on a Tokio worker thread; that work now runs on the blocking pool.
- **Refining or deleting a voice replayed stale audio**: a refinement keeps the profile id but changes its embedding, and a delete leaves no profile, yet both left the profile's cached audio in place, so the next synthesis could serve the pre-edit voice. Both now clear the audio cache.
- **CORS accepted a spoofed loopback host**: origin matching used a string prefix, so `http://localhost.evil.com` (or `127.0.0.1.evil.com`) passed as if it were the local workstation. It now matches the exact loopback host.
- **The engine accepted junk as audio**: a sidecar response that was not RIFF was bit-reinterpreted as raw PCM whenever the content type was not exactly PCM (a JSON error page became noise); an Edge-TTS MP3 that decoded to zero samples was returned as a silent success; a multi-segment join adopted the last segment's sample rate; and reference-WAV decode failures were dropped without a log. Each is now validated or reported.
- **Cloning could write outside the profile store**: `refine_voice` wrote the refined profile using an unsanitized id, so an id containing `..` or a path separator could target an arbitrary `*.json` on disk. The id is sanitized before the write.
- **WAV decoding accepted impossible specs and DSP hop math could stall**: sample rates outside 8 kHz–192 kHz and zero-channel headers are now rejected by both decoders, and prosody/silence frame math is clamped so a short buffer cannot drive a zero-length hop.

### Changed
- **`GET /mcp` now answers `405 Method Not Allowed`**: the streamable-HTTP transport returns every JSON-RPC response inline on `POST /mcp`, so the old `GET /mcp` SSE handshake opened a stream that never carried a message (a legacy HTTP+SSE client would POST and then hang). Per the MCP streamable-HTTP spec a server that offers no server-initiated stream must reject `GET`; the endpoint is gone.
- **API keys are header-only again**: with the SSE transport removed, the `GET /mcp` query-string token exception (`?api_key=` / `?token=`) is gone. Every endpoint accepts the key only from `Authorization: Bearer` or `x-api-key`, so a query-string secret can no longer leak through logs, proxies, or browser history.
- **`serve` binds loopback by default**: `voxforge serve` previously bound `0.0.0.0` with authentication disabled unless an API key was set, exposing every endpoint (including `/mcp`) to the network. The default is now `127.0.0.1`; pass `--host 0.0.0.0` (with `--api-key`) to opt in. `POST /v1/system/setup/test-remote` no longer probes loopback, link-local (including cloud metadata) or internal-only names, and a saved `custom_python` must look like an interpreter.

---

## [0.9.5] — 2026-12-13

### Added
- **Static peak waveform preview in `Audio Monitor`**: Decodes newly synthesized audio into a 96-bar amber waveform envelope with synced playhead cursor even when paused, plus live VU micro-bars during playback.
- **Hardware-grade studio micro-animations**: Added GPU-composited `180ms` view crossfades, `150ms` modal pop-in transitions, and tactile button press feedback (respecting `prefers-reduced-motion`).

### Fixed
- **Canvas Mini-Map, note card & hint bar polish**: Aligned `CanvasMiniMap` viewport reticle and `StickyNoteCard` styling to the obsidian/amber palette, calibrated `AudioVisualizer` baseline ticks, and prevented `PipelineCanvas` hint pill overlap against `Mini-Map`.

---

## [0.9.4] — 2026-12-12

### Added
- **Desktop single-instance guard**: Integrated `tauri-plugin-single-instance` so accidental duplicate launches focus the active VoxForge desktop window instead of spawning a duplicate tray instance.
- **Sibling binary self-update sync**: Updating in-app now atomically verifies and syncs the companion `voxforge` / `voxforge-desktop` binary alongside the active executable when bundled together.
- **Headless E2E Playwright CI smoke & ASR round-trip harness**: Added `scripts/e2e_smoke.mjs` CI gate across core studio routes and `scripts/verify_asr_roundtrip.py` for offline Indic/Malayalam numeral recall scoring.

### Changed
- **Automated WinGet checksum sync & unified docs**: `release.yml` now stamps release tags and `VoxForge_Setup_x64.exe` SHA-256 hashes into `AMG555.VoxForge.yaml`; `AGENT.md` and `CLAUDE.md` now point cleanly to `AGENTS.md`.

---

## [0.9.3] — 2026-12-11

### Changed
- **1-click automatic update & restart**: Clicking the update action now downloads, verifies SHA-256 integrity, installs atomically, and restarts VoxForge automatically in a single step without extra restart prompts or external GitHub release links.
- **Core dependency & framework upgrades**: Upgraded workspace runtime stack to `axum 0.8.9`, `tower-http 0.6.11`, `sysinfo 0.40.5`, `sha2 0.11.3`, `tauri-plugin-dialog 2.9.0`, `lucide-react 1.88.0`, and `vite 8.4.2`.

### Fixed
- **Windows updater & external URL launcher hardening**: Removed `cmd.exe start ""` indirection in fallback restart and desktop URL opening so extended paths and quotes can never trigger Windows Explorer path errors, and raised pre-exit flush window to ensure reliable UI reconnect.

---

## [0.9.2] — 2026-12-08

### Added
- **IndicF5 cloning backend & catalog entry**: Added local `IndicF5` zero-shot cloning support in the Python sidecar, catalog metadata with `quality_tier` ratings, and adaptive CPU/VRAM resource tuning.
- **Close-Mic Intimate DSP & per-sentence pauses**: Added the `CloseMicIntimate` mastering preset and per-sentence pause synthesis to prevent rushed multi-sentence runs.
- **Malayalam & Indic narration guardrails**: Added pronunciation and Indic phrasing rules (`fix_indic_tts_phrasing`) to stabilize numerals, chillus, and utterance-initial short tokens.
- **Quality Advisor & catalog/voice filters**: Added sort and filter controls across Languages, Models, and Voices along with an interactive Quality Advisor to steer users away from low-fidelity configurations.

### Changed
- **Forge Instrument UI redesign**: Refined the workspace visual system, elevated Clone Studio controls, integrated the generation dock, and improved Catalog, Hardware, and Workflows layouts.

### Fixed
- **Windows updater restart & sidecar stability**: Fixed Windows updater restart command escaping, CPU `float32` inference fallback, raw PCM WAV wrapping, and CUDA device probing.

---

## [0.9.1] — 2026-12-07

### ✨ Guided Voice Cloning & Language Alignment
- **Guided multilingual calibration scripts**: Added `ui/src/services/calibrationScripts.ts` covering 30+ native scripts (Malayalam, Hindi, Tamil, Telugu, Kannada, Bengali, Marathi, Gujarati, Punjabi, Urdu, Arabic, Chinese, Cantonese, Japanese, Korean, French, German, Spanish, Italian, Portuguese, Russian, Turkish, Vietnamese, Thai, Indonesian, Dutch, Polish, English variants, and romanized dialects) directly inside `Voice Cloning Studio`.
- **Exact `ref_text` alignment & pacing meter**: Pre-populates ground-truth transcript in native script without browser speech-recognition overwrite during guided microphone capture, paired with an interactive `0–20s` pacing bar highlighting the `8–18s` optimal zone and `< 7s` API quality recommendations.
- **Step speed presets**: Added `Fast (16) | Balanced (24) | Studio (32)` presets with `24` balanced default.

### ⚡ Neural Sidecar & Hardware Optimizations
- **Auto-CUDA PyTorch setup**: `Full Cloning Studio` runtime installer detects NVIDIA GPUs via `nvidia-smi` and automatically fetches CUDA-enabled PyTorch wheels (`cu124`) before remaining dependencies.
- **Half-precision & 4 GB VRAM protection**: Sidecar automatically loads `OmniVoice` in native `float16` (Turing/older GPUs) or `bfloat16` (Ampere+) with hybrid GPU/CPU `device_map="auto"` OOM offload fallback, persistent `VoiceClonePrompt` `.pt` caching on disk, `torch.inference_mode()`, and safe `tn`-gated text normalization.
- **Honest sidecar `/health` & live polling**: Sidecar returns HTTP `503` (and exits non-zero when no backend loads) instead of binding an empty `200` zombie server; backend `probe_http_health` verifies `backend != "none"` and Model Catalog polls cleanly until `:9000` is active.

### 📱 Responsive UI Polish
- De-congested `Voice Lab`, `Workflows`, `Model Catalog`, and `Hardware` layouts across mobile (`375px`), tablet (`768px`), and desktop (`1280px`–`1440px`), synced `crates/voxforge-api/ui_dist/` embedded UI with `v0.9.1` metadata.

---

## [0.9.0] — 2026-12-05

### ✨ UI & Studio Shell
- **Enterprise Studio Shell**: Redesigned layout with collapsible studio rail, 3-zone Voice Lab composer/inspector, and `Ctrl+K` Command Palette (`bc47229` / `0341164`).

---

## [0.8.3] — 2026-12-05

### 🐛 Fixes
- **Slow downloads no longer aborted by a total timeout.** Native runtime installs (Piper ~22 MB), release-binary updates and catalog model downloads (up to the GBs) were bounded by a *total* request timeout (180 s / 120 s). A transfer that was still progressing but slow — the Piper archive took 180 s on a slower link — was cut off mid-body and reported as "failed reading archive payload". These paths now bound only connection setup and per-read inactivity, so a download that keeps making progress is never cancelled. The Python (pip) runtime install budget is raised from 3 to 30 minutes for multi-GB sidecars.

---

## [0.8.2] — 2026-12-05

### 🐛 Fixes
- **Long-running operations no longer abort at 20 s.** Every request used a 20 s hard timeout, so native Piper (~45 s), model weights (up to the GBs), runtime packages and update applies were cancelled client-side while the server finished them — surfacing a spurious "install failed" that turned into "already installed" on retry. Heavy endpoints now use a long-timeout path in the REST client and the setup RTK query.
- **Honest offline hardware panel.** When the readiness probe failed, the tier, platform and engine cards still showed `TIER_3_PRO`, `Windows (x86_64)` and "Multi-engine dispatch active" while the engine list read "0 Online". They now report `Unknown` and an explicit offline note instead of inventing capability.

---

## [0.8.1] — 2026-11-29

### 🛡️ Reliability & Security
- **Rate limiting**: bucket keys now come from the unspoofable TCP peer address; the forwarding headers are only trusted under `VOXFORGE_TRUST_PROXY=1`. Query-string API keys are rejected everywhere except the header-less `GET /mcp` SSE transport, and CORS is an explicit origin/method/header allowlist.
- **Input bounds**: dubbing cue times are range-checked, pronunciation truncation counts characters (no more non-ASCII panic), longform checkpoints live in the private data dir with per-chapter caps, and malformed JSON bodies return `400` instead of being silently defaulted.
- **Native installs**: the Piper installer pins a fixed release tag, allowlists the GitHub hosts, logs/enforces a SHA-256, and health-probes the extracted binary. Catalog downloads are restricted to HuggingFace/GitHub, validate the Piper companion config, and fail closed under `VOXFORGE_REQUIRE_MODEL_CHECKSUMS=1`.
- **uv bootstrap**: the installer is downloaded to a file and run locally with explicit install-dir/PATH env instead of being piped straight into a shell.

### ⚡ Performance
- Speech PCM/WAV encoding, pipeline media work (video extract/merge/encode/mux), MCP transcription IO/ffmpeg/decode, and the Piper CLI subprocess now run on the blocking pool instead of stalling async worker threads.
- UI: the canvas shortcut listener binds once via a stable ref; object URLs and reference samples are keyed by stable ids.

### 🐛 Fixes
- Language detection gains Odia, Urdu disambiguation and 39 backend-synced locales; native-script transliteration is restricted to romanised codes; reference audio decodes at its native rate; `trimSilence` no longer reads past the buffer.
- Voice Lab errors surface as in-app toasts instead of blocking `alert()`; the app shows an honest offline state when the readiness probe fails.

---

## [0.8.0] — 2026-11-29

### 🎨 Forge Instrument Studio Redesign
- Rebuilt the React studio UI on the **Forge Instrument** design system: a single amber accent, dark studio surfaces, a unified type scale, and a measured WCAG AA contrast floor for muted text.
- Accessibility sweep: one `h1` per panel, labelled form controls across Voice Lab / A-B Lab / Pipeline Canvas, `role="dialog"` on the agent flyout and paste modal, larger nav scroll targets, and a `robots.txt`.

### ⚡ Performance
- Code-split the six non-default panels (Voice Lab, Pipeline Canvas, Timeline, Catalog, Hardware, QA Lab) behind a Suspense fallback and widened the vendor chunk. Initial JS dropped from ~900 kB to ~450 kB (entry 683 → 120 kB).

### 🛡️ Reliability & Security
- **API layer**: every request now carries a 20 s timeout that keeps real cancels intact, success responses parse defensively, and `getVoices` validates the array it receives.
- **Storage**: workflow and preset helpers deep-clone their presets instead of handing out shared references, guard every `localStorage` read/write, and backfill starter presets added by a newer build.
- **Component lifecycle**: object URLs are owned by their creator (no more revoking a live take or reference preview), the audio visualizer reference-counts its `AudioContext`, sticky notes are draggable on the canvas, the dictation hotkey opens the bar instead of recording invisibly, and silent `catch {}` blocks now log.
- **Link safety**: external links are restricted to `http(s)`/`mailto`, and the remote-audio URL field rejects non-`http(s)` schemes.
- **Backend**: fixed a `mask_secret` panic on multi-byte secrets, repaired the MCP file-path blocklist so it actually covers POSIX paths, gated `probe-python` to files that look like a Python interpreter, and returned `cargo fmt` to green.

---

## [0.7.3] — 2026-11-27

### 🛠️ Desktop Runtime, GPU Telemetry & Bug Fixes
- **Embedded Self-Healing Neural Sidecar Script**: Embedded `scripts/neural_sidecar.py` into `voxforge-api` via `include_str!` and materialized it automatically to `<data_dir>/scripts/neural_sidecar.py` (with writable `<data_dir>/logs` sidecar logs), fixing `"Could not locate scripts/neural_sidecar.py relative to the executable or working directory"` when clicking **Start Sidecar** in installed desktop builds. Also bundled `scripts/neural_sidecar.py` in Inno Setup (`voxforge.iss`) and release archives.
- **Exact NVIDIA GPU & VRAM Detection (`nvidia-smi`)**: Replaced the hardcoded `8192 MB` `CUDA_PATH` guess in `voxforge-hardware` with real `nvidia-smi` telemetry, accurately reporting GPU model name and actual VRAM (e.g., `NVIDIA GeForce GTX 1650`, `4.0 GB VRAM`).
- **Auto-Opening First-Run Runtime Wizard**: `App.tsx` now checks `/v1/system/setup-status` on boot so new installations open `FirstRunWizard` automatically after install until completed or dismissed.
- **Edge-TTS Cross-Script Routing & Piper ID Resolution**: Segmented Edge-TTS requests by Unicode script so English neural voices (`AriaNeural`) cleanly route non-Latin script runs (such as Malayalam) to gender-matched Edge-TTS neural voices instead of returning empty streams. Added `en_US-lessac-medium` → `piper-en-lessac-medium` catalog alias resolution.

### 🎙️ Expressive Modulation Transfer in Zero-Shot Cloning
- **Pure-Rust `ModulationTransfer` (`voxforge-audio`)**: Captures 8-point F0 pitch contours (`f0_contour_8`) and dynamic energy range (`energy_dynamic_range_db`) in `ProsodyMirror::analyze` and persists them on cloned `VoiceProfile` metadata. Applies voiced-only Hann overlap-add pitch-span/contour modulation, syllabic stress contrast, spectral tilt shelves, `instruct` mood presets (`whisper`, `urgent`, `cheerful`, `storyteller`, `authoritative`, `calm`), and sentence-by-clause prosody phrasing in `qwen3.rs` so cross-lingual clones (including Malayalam) preserve expressive speaker cadence.

### ✨ Studio Simplification, Canvas, Workflows, Timeline, Dictation & API Docs
- **Streamlined Studio Header & Expandable Catalog/Hardware Cards**: Removed duplicate `[VF]` title-bar/nav branding, condensed top tabs, and tucked Model Catalog & Hardware pros/cons/languages/docs behind per-card **More / Less** toggles.
- **Pipeline Canvas, Workflows & Stories Timeline**: Added the missing `Video Dubbing & Audio Mux` workflow preset, added `Watermark` & `Voice Conversion` canvas nodes, bypassed disabled nodes and cyclic loops safely in layout/execution, fixed `MultiTrackTimeline` Transport Play/sync audio playback, and replaced WebView2-broken `alert()`/`confirm()`/`prompt()` dialogs with inline UI controls.
- **Dictate & Offline API Docs**: Fixed `/v1/audio/refine` payload serialization, added WebView2/Chromium `SpeechRecognition` live capture alongside Whisper sidecar transcription, and added both an in-app `ApiDocsModal` and zero-CDN offline `/docs` interactive explorer.

---

## [0.7.2] — 2026-11-27

### 🛠️ Desktop WebView Boot Fix & Installer Polish
- **Fixed Standalone Desktop `localhost refused to connect` Bug**: Enabled `custom-protocol` by default in `crates/voxforge-desktop/Cargo.toml` and pointed `frontendDist` to embedded `../voxforge-api/ui_dist` in `tauri.conf.json`, so `voxforge-desktop` always serves bundled React UI assets offline without hitting `localhost:3000`.
- **Disabled Post-Install README Auto-Open**: Removed `isreadme` flag from `scripts/installer/voxforge.iss` so `VoxForge_Setup_x64.exe` launches cleanly straight into the Studio without popping `README.md`.

### 📚 TTS Official Docs, Pros/Cons & System Fit Recommendations
- **Enriched `voxforge-catalog` & Hardware Profiler**: Added verified official documentation URLs (`docs_url`), `license`, `pros`, `cons`, `best_for`, `min_vram_mb`, `runtime_requirement`, and live host `assess_system_fit()` scoring (`Optimal` / `Good` / `CpuSlow` / `Insufficient`) to `GET /v1/catalog/models` and `/health/ready`.
- **Upgraded Model Catalog, Hardware & Engines & Voice Lab UI**: Displays full TTS descriptions, sizes (Disk/RAM/VRAM), Pros/Cons, Best For tags, live System Fit badges with hardware reasons, `"Recommended for my system"` filter, and OS browser-opening **Official Docs** links (`openExternalUrl` in Desktop), plus [`docs/tts-engines.md`](docs/tts-engines.md).
- **Dependabot Cargo Config**: Added `.github/dependabot.yml` documenting and ignoring `glib < 0.20.0` (locked transitively by Tauri v2's `gtk 0.18` Linux stack) so Dependabot stops failing with `security_update_not_possible` on every push.

---

## [0.7.1] — 2026-11-27

### 🦀 Rust-First Runtime Architecture & Zero-Python Offline TTS
- **Removed Blocking Python/uv First-Run Popup**: VoxForge now boots straight into the Studio on **Native Rust Core** (zero Python required). `uv`/Python sidecar setup (`Optional Kokoro + Whisper`, `Full PyTorch Sidecar`) is now strictly opt-in from the **Runtime Extensions** drawer only when PyTorch-only sidecar models are desired.
- **Standalone Native Piper C++ Installer (`POST /v1/system/runtimes/install-native`)**: Added 1-click cross-platform installation of official pre-built `rhasspy/piper` native binaries (Windows/macOS/Linux) with **zero Python dependency**, prioritized automatically by `voxforge-engine`.

### 🎙️ Latest Open-Weight TTS Engines & Cantonese Support
- **Chatterbox-Turbo 350M & Chatterbox-23Lang (`ResembleAI`)**: Added sub-150ms TTFB 5-second zero-shot cloning with paralinguistic emotion tags plus 23-language cross-lingual cloning in `voxforge-catalog` and `scripts/neural_sidecar.py`.
- **KittenTTS 2, F5-TTS v1 & Canto-TTS Nano**: Added lightweight ultra-fast `kitten-tts-2` (534 MB), `f5-tts-v1` (1.34 GB), and CPU ONNX `canto-tts-nano` (441 MB Hong Kong Cantonese + English code-switching) models plus native zero-Python Hong Kong Cantonese (`zh-HK-HiuGaaiNeural`, `zh-HK-WanLungNeural`), Korean, Portuguese, and Arabic Edge-TTS voices.

---

## [0.7.0] — 2026-11-27

### 🖥️ Standalone Native Desktop App & First-Run Runtime Wizard
- **Native Tauri v2 Desktop App (`voxforge-desktop`)**: Embedded Axum engine, multi-engine TTS dispatcher, WebView2 UI, frameless dark custom titlebar, system tray menu, and OS folder/file dialogs inside a standalone desktop executable (alongside headless/CLI `voxforge`).
- **Guided First-Run Setup Wizard**: Redux Toolkit + RTK Query onboarding flow letting users launch immediately with **Instant Rust Core (0 GB)**, install an isolated Python 3.11 runtime via `uv` (**Core Neural Studio** or **Full Cloning Studio**), change runtime storage directory with live free disk space & CUDA/GPU detection, discover/select Python interpreters, stream live install logs with cancellation, or connect to a remote VoxForge server.
- **Synthesis, Cloning & Catalog Fixes**:
  - Added generation **Cancel** buttons + `AbortController` across Voice Lab TTS/STS, Pipeline Canvas, A/B Lab, and Multi-Track Timeline.
  - Fixed Malayalam neural voice English/mixed-script glitching via `segment_malayalam_latin_runs()` routing, repaired retired Edge-TTS voice IDs, and added transient WebSocket retry handling.
  - Honored explicit clone Gender Target selection, stopped silent canned Whisper fallback transcripts, repaired model catalog URLs + all 7 Piper `.onnx`/`.onnx.json` entries, removed Kokoro silent beep fallback (returns HTTP `424` + inline runtime guide), fixed Voice Clone Reference Preview player across all input tabs, and floored subnormal `-676 dBFS` peaks to `-96 dBFS`.

---

## [0.6.0] — 2026-11-25

### 🔄 Enterprise Auto-Updater, Unified Versioning & MCP Bridge
- **In-App & CLI Release Self-Updater**: Added `GET /v1/system/update`, `POST /v1/system/update/apply`, `POST /v1/system/restart`, and `voxforge update [--check|--yes]` with GitHub Releases polling (15m TTL cache), SemVer comparison, trusted asset origin allowlist, `checksums.txt` SHA-256 verification, pre-swap `--version` execution health check, atomic replacement, and the Studio `UpdateCenter` modal.
- **One-Click MCP Agent Bridge & Stdio Hardening**: Upgraded the navbar MCP Bridge flyout with live 17-tool / 4-resource / 2-prompt telemetry and 1-click JSON config presets (`npx -y github:AMG555/VoxForge mcp`, local `voxforge mcp`, and Streamable HTTP `/mcp`). Isolated NPX runner logs to `stderr`, added automatic cached-version refresh, and added SHA-256 verification across `install.ps1`, `install.sh`, and `voxforge.js`.
- **Unified Versioning Everywhere**: Synchronized workspace crates, npm packages, installers, OpenAPI `docs.rs` schema, `cloning.rs` user-agent, and Vite build-time `__APP_VERSION__` (`Logo.tsx`, `VoiceTipsModal.tsx`, `UpdateCenter.tsx`, `HardwareInspector.tsx`).

---

## [0.5.0] — 2026-11-25

### 🎙️ Voice Cloning & Multilingual Upgrade
- **646-Language Cross-Lingual Cloning**: Full ISO 639-3 macrolanguage normalization (`arb`/`cmn`/`mal`/`hin`/etc.), 23 Unicode script detectors (`ml`, `hi`, `ta`, `te`, `kn`, `bn`, `gu`, `pa`, `ar`, `ja`, `zh`, `ko`, `ru`, `el`, `he`, `th`, `ka`, `hy`, `am`, `si`, `km`, `lo`, `my`), and UI `LanguageDialectBar` preserving active cloned speaker across target languages.
- **Lossless 24/32-Bit Mastering & Sidecar Hardening**: Fixed speaker embedding integer overflow (`qwen3.rs`), repaired sidecar 80Hz high-pass filter, added phase-safe mono downmix, `-55 dBFS` silence floor protection, LRU prompt caching, CPU `bfloat16`/`float32` auto-fallback for OmniVoice, and `POST /v1/audio/transcriptions` + Clone Modal `"Auto-Transcribe Clip"` live Whisper integration.
- **URL Reference Importing & Security**: Added SSRF-hardened `POST /v1/voices/fetch-url` (`is_public_ip`, DNS pinning, manual redirect validation, `yt-dlp`/`ffmpeg` extraction fallback) and `"Import URL"` source tab in Voice Cloning Studio.
- **Full Endpoint Parity**: Upgraded `POST /v1/audio/speech-to-speech`, `POST /v1/audio/dub`, `/v1/audio/speech/stream`, and MCP `synthesize_speech` with `language`, `instruct`, `seed`, `precision`, and `synthesize_cloned_hq`.
- **Native Verbalizers & Chunker**: Added native Malayalam (`ദശാംശം`, `ശതമാനം`, chillu sandhi) and Urdu number verbalizers plus bracket-safe dense-script sentence chunker.
- **Diagnostics & UX**: Replaced silent synthesis fallback with visible UI error alerts and added live neural sidecar status indicator (`/health`).

---

## [0.4.1] — 2026-11-19

### 🛠️ Studio & Installer Enhancements
- Added standalone Windows Inno Setup wizard (`VoxForge_Setup_x64.exe`), macOS universal tarball, Linux binary, and turnkey one-line installers (`install.ps1` / `install.sh`).
- Expanded VoiceBlend Studio, `.voxpersona` portability, and embedded React 19 UI workstation.

---

## [0.3.1] — 2026-11-14

### 🚀 Performance & Memory
- **Streaming Base64 Decoding**: Replaced intermediate vector allocation across all 5 crates
  (`asr`, `cloning`, `conversion`, `qwen3`, `mcp`) with single-pass direct iterator, cutting heap
  usage by 50% (~10–35 MB memory freed per audio upload).
- **Sidecar Probing Latency**: Added 10-second cache TTL and reduced connection timeout from 50ms to 15ms,
  eliminating up to 250ms synchronous blocking stalls on the Tokio runtime.
- **DSP Zero-Alloc Enhancements**: Switched filterbank band powers in speaker embedding extraction
  to stack-allocated `[f32; 16]`; eliminated temporary heap vector allocation during breath pause generation.
- **Hardware Probing**: Scoped `sysinfo` queries to CPU and Memory specifics only, speeding up hardware
  initialization by over 55%.
- **Transfer & Storage Footprint**: Enabled runtime Gzip compression on Axum router (70–80% transfer size reduction)
  and compile-time flate compression on embedded UI assets.
- **Idle CPU/GPU Kill**: Stopped canvas `requestAnimationFrame` render loop when audio playback is idle or paused.

### 🎙 Engine & Voice Cloning
- **Multi-Port Sidecar Discovery**: Added auto-connect support across local neural sidecar ports
  (9000, 8880, 9880, 8000, 5000) with `VOXFORGE_SIDECAR_URL` override.
- **Model Catalog Expansion**: Added five high-fidelity open-weights models (`omnivoice-base`, `pocket-tts`,
  `supertonic-3`, `indextts-2_5`, `sherpa-onnx-asr`) with mirror-race download support.

---

## [0.3.0] — 2026-11-13

### 🚀 Performance
- **`AudioCache`**: Replaced dual-RwLock design (TOCTOU window + O(n) deque scan) with
  single `Mutex<CacheInner>` and monotonic generation counter — eliminates lock
  contention and O(n) eviction overhead.
- **`AlgorithmicReverb`**: Refactored from unit struct (8 `CombFilter` + 4 `AllpassFilter`
  delay-line heap allocations per call) to stateful struct pre-allocated in `new()`.
  Added `reset()`, `process_once()` static helper.
- **`WsolaTimeStretch`**: Pre-compute Hann window in `new()`; zero allocation per
  `stretch_by_ratio()` call.
- **`VocalChorus`**: Refactored from unit struct to stateful struct; circular delay buffer
  pre-allocated once. Added `process_once()` backward-compat helper.
- **`EchoDelay`**: Same pattern — stateful struct, pre-allocated delay line. `new()`
  returns `Option<Self>` and rejects non-finite parameters early.
- **Watermark DSP**: `generate_chip_carrier` switched from `Vec<f32>` (5,600+ heap
  allocations per 30-second audio) to `[f32; 128]` stack array.
- **Audio merge**: `concatenate_with_equal_power_crossfade` now pre-allocates the final
  output buffer instead of folding through O(n) intermediate allocations.
- **Speaker embedding**: Autocorrelation capped to 480-sample (20 ms) window in
  `extract_speaker_embedding`; cosine fast-path skips two `sqrt()` calls for
  unit-normalized vectors.

### 🔒 Security
- **`sanitize_job_id` (jobs.rs)**: Replaced denylist (`.replace("..","")` bypassable via
  `...`) with allowlist — only ASCII alphanumeric, `-`, `_`; 64-char cap.
- **`AudioMux` pipeline node**: `background_audio_path` from untrusted pipeline JSON now
  validated with an allowlist (no `ParentDir` components, no null bytes, no UNC prefixes,
  `.wav`/`.wave` extension only). Arbitrary file read path traversal is blocked.
- **Watermark endpoints**: Added 32 MB size guard on `audio_base64` before decode on both
  `POST /v1/audio/watermark` and `POST /v1/audio/verify-watermark`.
- **Refine-text endpoint**: Added 50 K character guard on input before regex passes.
- **Pronunciation apply endpoint**: Input capped at 50 K characters before O(n) regex
  substitution loop.

### 🏗 Build
- **`[profile.release]`**: Added `overflow-checks = false` for extra throughput.
- **`[profile.release-small]`**: New size-optimised profile (`opt-level = "s"`,
  `lto = "fat"`). Distributed release binaries now built with this profile,
  producing ~25–35% smaller executables versus the previous `release` profile.
- **Tokio features**: Narrowed from `"full"` to 9 explicit features — eliminates
  unused async I/O backends from the dependency graph.
- **CI**: Fixed `--all-targets` clippy gate (test-code lints now pass on all three
  OS runners). Node.js upgraded to 22 in release workflow.

### 🧪 Tests
- **`DynamicCompressor`**: Added 4-test module (was the only DSP module without tests):
  loud-signal attenuation, silent passthrough, NaN parameter safety, makeup-gain boost.
- **`VocalChorus` / `EchoDelay`**: Added `reset()` and `process_once == stateful`
  parity tests for both refactored structs.
- **Total**: 290 tests, 0 failures, 0 clippy warnings (`--all-targets`), 0 TypeScript errors.

### 🔧 Quality
- Completed full deep audit of all 25 API routes, 17 DSP modules, pipeline executor,
  graph validator, benchmark runner, ASR, telephony, voice CI, conversion, watermark,
  checkpoint, and all UI service/type files.
- All files reviewed: `aec.rs`, `compressor.rs`, `prosody.rs`, `silence.rs`,
  `speech.rs`, `voices.rs`, `pipeline.rs`, `refine.rs`, `voice_identity.rs`,
  `benchmark.rs`, `voice_ci.rs`, `conversion.rs`, `telephony.rs`, `asr.rs`,
  `pronunciation.rs`, `qa.rs`, `executor.rs`, `graph.rs`, `runner.rs`.

---

## [0.2.0] — 2026-11-12

### Added
- Voice cloning pipeline: `POST /v1/voices/clone`, `/refine`, `/verify`, `/assess`
- Portable Persona Bundle export/import (`PersonaBundle`)
- Dub endpoint: `POST /v1/audio/dub` (multi-speaker script synthesis with timing)
- VoiceLab React component with biometric verification panel
- CLI `clone` subcommand with persistent data directory
- 14 MCP tools: voice cloning, design, biometric verification
- Voice CI regression testing: `POST /v1/voice-ci/profiles` + `/compare`
- Spread-spectrum audio watermarking (embed + detect, `POST /v1/audio/watermark`)
- Speech-to-speech voice conversion (`POST /v1/audio/speech-to-speech`)
- Acoustic Echo Cancellation (NLMS with double-talk detection)
- 5-axis Director AI taxonomy (energy, emotion, pace, intimacy, formality)
- Prosody mirroring with formant estimation, HNR, shimmer, jitter
- Comprehensive studio parity: 27/27 audio workflow areas matched or exceeded

### Fixed
- Atomic write (temp+rename) in `VoiceProfileStore`
- Path traversal guard on `reference_audio_path` in clone route
- `MockTtsEngine::refine_voice_embedding` returning `Err` on lifecycle tests

---

## [0.1.0] — 2026-11-11

### Added
- Initial release: 14-crate Rust workspace (Axum + Tokio)
- OpenAI-compatible TTS API (`POST /v1/audio/speech`)
- Edge-TTS engine integration
- Visual pipeline builder (React + TypeScript UI)
- Node types: TextInput, Synthesizer, AudioFilter, AudioMerge, OutputSink
- WebSocket streaming synthesis
- Distributed worker pool
- Hardware profiler (CPU/GPU tier detection)
- Model catalog with mirror-race download
- Benchmark runner
