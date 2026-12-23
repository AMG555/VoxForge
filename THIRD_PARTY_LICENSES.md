# Third-Party Licenses & Notices

VoxForge itself is licensed under **GNU Affero General Public License v3.0 only**
(`AGPL-3.0-only`). See [LICENSE](LICENSE) for the full license text.

This file summarizes the third-party software, runtime dependencies, and model
backends used by or optionally installed by VoxForge. It is a notice and
inventory, not a substitute for the complete license texts shipped by each
upstream project. When an upstream package or model is downloaded, its own
license files and terms govern that component.

> **No third-party model weights are bundled in VoxForge release archives or
> installers.** Model downloads are explicit user actions, pinned to SHA-256
> digests, and restricted/non-commercial models require acknowledgment. See
> [Model Provenance, Checksums & Licences](docs/model-provenance.md).

---

## 1. Core Rust Workspace Dependencies

The workspace pins its dependency graph in `Cargo.lock`. Direct runtime/build
dependencies (versions resolved at the time of this file) are:

| Crate | Version | License |
| --- | --- | --- |
| `anyhow` | 1.0.104 | MIT OR Apache-2.0 |
| `async-trait` | 0.1.92 | MIT OR Apache-2.0 |
| `axum` | 0.8.9 | MIT |
| `chrono` | 0.4.46 | MIT OR Apache-2.0 |
| `clap` | 4.6.7 | MIT OR Apache-2.0 |
| `futures` | 0.3.34 | MIT OR Apache-2.0 |
| `hex` | 0.4.3 | MIT OR Apache-2.0 |
| `hound` | 3.5.1 | Apache-2.0 |
| `mime_guess` | 2.0.5 | MIT |
| `regex` | 1.13.2 | MIT OR Apache-2.0 |
| `reqwest` | 0.12.28 / 0.13.5 | MIT OR Apache-2.0 |
| `rust-embed` | 8.14.0 | MIT |
| `serde` | 1.0.229 | MIT OR Apache-2.0 |
| `serde_json` | 1.0.157 | MIT OR Apache-2.0 |
| `sha2` | 0.11.3 | MIT OR Apache-2.0 |
| `subtle` | 2.6.1 | BSD-3-Clause |
| `symphonia` | 0.5.5 | MPL-2.0 |
| `sysinfo` | 0.40.5 | MIT |
| `tauri` | 2.13.0 | Apache-2.0 OR MIT |
| `tauri-build` | 2.8.0 | Apache-2.0 OR MIT |
| `tauri-plugin-dialog` | 2.9.0 | Apache-2.0 OR MIT |
| `tauri-plugin-single-instance` | 2.5.5 | Apache-2.0 OR MIT |
| `thiserror` | 1.0.69 / 2.0.21 | MIT OR Apache-2.0 |
| `tokio` | 1.54.2 | MIT |
| `tokio-tungstenite` | 0.24.0 / 0.29.0 | MIT |
| `tower-http` | 0.6.11 | MIT |
| `tracing` | 0.1.44 | MIT |
| `tracing-subscriber` | 0.3.23 | MIT |
| `uuid` | 1.29.3 | Apache-2.0 OR MIT |
| `winres` | 0.1.12 | MIT |

Transitive Rust dependencies (about 598 packages in the locked graph,
including the 15 workspace crates) are all declared with an SPDX license in
Cargo metadata; no package reports an unknown license. The graph is dominated by
MIT / Apache-2.0 dual-licensed crates, with smaller counts of MIT, Apache-2.0,
BSD-3-Clause, ISC, MPL-2.0, Zlib, Unicode-3.0, Unlicense, and compatible
combinations. `symphonia` is MPL-2.0 (file-level copyleft); VoxForge does not
modify its files. To regenerate the exact locked inventory:

```bash
cargo metadata --format-version 1 --locked
```

Full license texts for crates.io packages are available from each crate's
`LICENSE*` files in the Cargo registry cache and from
<https://crates.io/>.

### Desktop system webviews (not bundled)

The Tauri desktop app uses the host OS webview (WebView2 on Windows, WebKitGTK
on Linux, WKWebView on macOS) and platform libraries such as GTK. These are
provided by the operating system or Linux distribution and are not bundled in
VoxForge's standalone archives. Distributors packaging the Linux desktop app
must comply with the system library licenses (for example WebKitGTK's
LGPL/BSD terms and GTK's LGPL terms).

---

## 2. Piper C++ Runtime & Native Speech Components

VoxForge's native Piper path downloads a pinned upstream Piper C++ release
archive on explicit user request (`rhasspy/piper` tag `2023.11.14-2`); it is
**not** compiled into or bundled with VoxForge binaries.

| Component | License | Notes |
| --- | --- | --- |
| `rhasspy/piper` (Piper C++ executable, tag `2023.11.14-2`) | MIT | Copyright (c) 2022 Michael Hansen. Upstream: <https://github.com/rhasspy/piper> |
| `rhasspy/piper-phonemize` | MIT | Phonemization wrapper included by the pinned Piper release (`piper_phonemize.dll` / shared library). Upstream: <https://github.com/rhasspy/piper-phonemize> |
| `espeak-ng` (embedded in the Piper release) | GPL-3.0-or-later | Includes `espeak-ng.dll` / shared library and `espeak-ng-data/` language dictionaries. Upstream: <https://github.com/espeak-ng/espeak-ng> |
| ONNX Runtime (embedded in the Piper release) | MIT | Includes `onnxruntime.dll` / shared library. Upstream: <https://github.com/microsoft/onnxruntime> |

Because the pinned Piper archive contains espeak-ng components, users who
redistribute that downloaded archive must comply with the GPL-3.0-or-later
terms for espeak-ng and the MIT terms for Piper, piper-phonemize, and ONNX
Runtime. VoxForge itself remains `AGPL-3.0-only`; GPLv3 and AGPLv3 components
are compatible when their respective notices and source-offer obligations are
met.

The optional Python `piper-tts==1.9.2` package is from the upstream
`OHF-Voice/piper1-gpl` project and is **GPL-3.0-or-later**. It is installed
only when a user chooses the Python Piper runtime; it is not required for the
native Piper path.

---

## 3. Web UI / Frontend Dependencies

The embedded React UI is built from `ui/` and committed as a build artifact.
Runtime dependencies:

| Package | License | Notes |
| --- | --- | --- |
| `react`, `react-dom` | MIT | Meta Platforms, Inc. |
| `@reduxjs/toolkit` | MIT | Redux Toolkit |
| `react-redux` | MIT | React bindings for Redux |
| `lucide-react` | ISC | Lucide icons |
| `@tauri-apps/api` | Apache-2.0 OR MIT | Tauri frontend API |
| `@fontsource-variable/*` | MIT (package) | Font files under SIL Open Font License 1.1: Inter, JetBrains Mono, Noto Sans Arabic/Bengali/Devanagari/Gujarati/Gurmukhi/Kannada/Malayalam/Tamil/Telugu |

Build-time dependencies (not shipped as separate runtime libraries): Vite
(MIT), TypeScript (Apache-2.0), Tailwind CSS (MIT), PostCSS (MIT),
Autoprefixer (MIT), `@vitejs/plugin-react` (MIT), `tailwindcss-animate` (MIT),
and `@tauri-apps/cli` (Apache-2.0 OR MIT).

---

## 4. Optional Python Sidecar Packages

VoxForge installs optional neural sidecar packages only when a user requests
them. Exact `==` pins are enforced in the Rust runtime profiles and sidecar
launch scripts.

| Package (pinned) | License | Used for |
| --- | --- | --- |
| `kokoro==0.9.4` | Apache-2.0 | Kokoro-82M synthesis |
| `misaki[en]==0.9.4` | Apache-2.0 | Kokoro phonemization |
| `soundfile==0.14.0` | BSD-3-Clause | Audio file I/O |
| `scipy==1.15.3` | BSD-3-Clause | Signal/resampling helpers |
| `piper-tts==1.9.2` | GPL-3.0-or-later | Optional Python Piper runtime |
| `pathvalidate==3.3.1` | MIT | Path validation |
| `openai-whisper==20250625` | MIT | Whisper ASR |
| `faster-whisper==1.2.1` | MIT | Faster Whisper ASR |
| `chatterbox-tts==0.1.7` | MIT | Chatterbox TTS |
| `kittenml==0.9.9` | Apache-2.0 | KittenTTS 2 |
| `canto-tts==0.1.4` | Apache-2.0 | Canto-TTS Nano |
| `pydub==0.25.1` | MIT | Audio segment silence trimming |
| `safetensors==0.8.0` | Apache-2.0 | Safe tensor loading |
| `huggingface-hub==2.7.0` | Apache-2.0 | Pinned Hugging Face file resolution |
| `f5-tts==1.2.0` | MIT | Optional legacy `f5tts` backend code only (weights are CC-BY-NC-4.0; not used by IndicF5) |
| `transformers==5.3.0` | Apache-2.0 | HF model loading |
| `accelerate==1.16.0` | Apache-2.0 | HF device/loading helpers |
| `omnivoice==0.2.1` | Apache-2.0 (code) | OmniVoice code (weights are CC-BY-NC) |
| `torch==2.6.0` | BSD-3-Clause | PyTorch runtime (Linux/CPU/CUDA variants as installed) |
| `torchaudio==2.6.0` | BSD-3-Clause | PyTorch audio I/O |
| `demucs==4.1.0` | MIT | Stem separation |
| `pocket-tts==4.0.1` | MIT (code) | Kyutai Pocket TTS CPU backend (weights are CC-BY-4.0) |
| `voxcpm==2.0.3` | Apache-2.0 (code) | Optional isolated VoxCPM2 backend (not in default pins) |

Upstream packages may pull additional transitive Python dependencies with
their own licenses (for example NumPy's BSD-3-Clause, Hugging Face Hub's
Apache-2.0, and audio codec libraries). The installed environment's
`*.dist-info` metadata and license files govern those transitive packages.
`voxcpm==2.0.3` is intentionally not part of default runtime profiles because
its Python/CUDA constraints and heavy dependencies conflict with the pinned
default stack; install it in an isolated environment if you choose to use it.

IndicF5 inference code is inlined into `scripts/neural_sidecar.py` under MIT
attribution from F5-TTS 0.6.2 (Copyright (c) 2024 SWivid), x-transformers
rotary helpers (Copyright (c) 2021 Phil Wang), torchdiffeq fixed-grid Euler
semantics (Copyright (c) 2018 Ricky T. Q. Chen), and Vocos 0.1.0
(Copyright (c) 2024 Charactr Inc.). The sidecar neither installs nor executes
the `f5-tts` package or mirror-bundled Python code for IndicF5; `f5-tts==1.2.0`
remains only for the optional legacy `f5tts` backend.

The inlined portions are distributed under the MIT License:

```text
Copyright (c) 2024 SWivid
Copyright (c) 2021 Phil Wang
Copyright (c) 2018 Ricky T. Q. Chen
Copyright (c) 2024 Charactr Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 5. Model Backends & Weight Licenses

The curated catalog is defined in `crates/voxforge-catalog/src/store.rs` and
documented with SHA-256 pins in
[docs/model-provenance.md](docs/model-provenance.md). Model licenses are the
terms declared by their upstream model cards; they are not a legal review.

### Permissive / installable without acknowledgment

| Catalog / backend | Upstream | License |
| --- | --- | --- |
| `piper-en-lessac-medium` and Piper voices | `rhasspy/piper-voices` | MIT repository / per-voice terms (check each `MODEL_CARD`) |
| `kokoro-v0_19` | `onnx-community/Kokoro-82M-v1.0-ONNX` | Apache-2.0 |
| `whisper-base`, `whisper-small` | `onnx-community/whisper-*` | MIT (upstream Whisper) |
| `silero-vad` | `snakers4/silero-vad` | MIT |
| `pocket-tts` | `kyutai/pocket-tts-without-voice-cloning` | CC-BY-4.0 (weights) / MIT (code) |
| `voxcpm2` | `openbmb/VoxCPM2` | Apache-2.0 |
| `sherpa-onnx-asr` | `csukuangfj/sherpa-onnx-whisper-tiny.en` | Apache-2.0 (sherpa-onnx) / MIT (upstream Whisper) |
| `chatterbox-turbo`, `chatterbox-multilingual` | `ResembleAI/chatterbox*` | MIT |
| `canto-tts-nano` | `typangaa/canto-tts-nano` | Apache-2.0 |

**Pocket TTS note:** the non-gated catalog weights provide preset voices only.
Reference-audio cloning requires the gated `kyutai/pocket-tts` weights,
Hugging Face authentication, and acceptance of the upstream model terms.

### Restricted / unknown — explicit acknowledgment required

| Catalog / backend | Upstream | License / restriction |
| --- | --- | --- |
| `omnivoice-base` (and `omnivoice` sidecar/runtime profile) | `k2-fsa/OmniVoice` | CC-BY-NC (weights) / Apache-2.0 (code); **non-commercial** |
| `f5-tts-v1` (and `f5tts` sidecar) | `SWivid/F5-TTS` | CC-BY-NC-4.0; **non-commercial** |
| `kitten-tts-2` (and `kitten` sidecar/runtime package) | `KittenML/kitten-tts-2` | Stellon Labs Community License; review upstream terms |
| `supertonic-3` | `Supertone/supertonic` | OpenRAIL-M (weights) / MIT (sample code); use restrictions apply |
| `indextts-2_5` | `IndexTeam/IndexTTS-2` | No license declared upstream; treated as all-rights-reserved/unknown |
| `indicf5-indic` (and `indicf5` sidecar/runtime package) | `Aditya02/IndicF5` mirror + `charactr/vocos-mel-24khz` | Mirror license **unverified**; upstream `AI4Bharat/IndicF5` is MIT and gated; sidecar-owned inline F5/Vocos runtime loads pinned data files only (never mirror Python code); disabled unless `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` |

Restricted/unknown models, sidecar backends, runtime packages, and the
`full_cloning` runtime profile (which installs `omnivoice==0.2.1`) are excluded
from default max-setup plans and require explicit acknowledgment through the UI,
API (`acknowledge_license=true`), MCP, or CLI before download or start. See
[docs/model-provenance.md](docs/model-provenance.md) for the full gate behavior
and SHA-256 list.

Sidecar model downloads use pinned upstream commit SHAs (OmniVoice, Kokoro-82M,
KittenTTS, faster-whisper-base, and opt-in IndicF5) unless explicitly overridden
through the documented `*_REVISION` environment variables.

### Cloud engines and external services

| Service | Terms |
| --- | --- |
| `edge-tts` (Microsoft Edge neural speech relay) | Microsoft service terms; text leaves the device; UI shows a first-use disclosure |
| `openai-router` (OpenAI / OpenRouter) | User's API provider terms; BYO API key; no local weights |

### Auxiliary model files fetched by upstream runtimes

Some upstream sidecars fetch additional files when they load a model (for
example Pocket TTS tokenizers/language files and VoxCPM2's `audiovae.pth`,
tokenizer, and config). Those files are governed by the same upstream
repository licenses listed above. VoxForge's catalog pins the primary weight
file shown in the provenance table; auxiliary downloads happen through the
upstream library after the user starts that backend.

---

## 6. Bundled Assets & Tooling

- **Logo / icon / screenshots** in `assets/` are VoxForge project assets
  distributed under the project's AGPL-3.0-only license.
- **Optional external tools** such as `ffmpeg` (used by media workflows or
  present in the Docker image) are not compiled into the Rust binary. If
  installed via a distribution package or container image, their own licenses
  apply (Debian's `ffmpeg` build is GPL/LGPL depending on enabled components).
- **Inno Setup**, Node.js, npm, Rust, and GitHub Actions** are build/packaging
  tools and are not part of the distributed VoxForge runtime.

---

## 7. Distribution Checklist

Release archives, the Inno Setup installer, Docker images, and npm packages
include `LICENSE` and this `THIRD_PARTY_LICENSES.md` alongside the binaries (or
in the package file list). Before adding a new dependency, model backend, or
bundled asset:

1. Confirm its license and record it here and in
   [docs/model-provenance.md](docs/model-provenance.md) if it is a model.
2. Pin exact versions/checksums where downloads are involved.
3. Do not bundle CC-BY-NC, OpenRAIL-M, unknown-license, or unverified weights.
4. Keep restricted-model acknowledgment gates intact.
