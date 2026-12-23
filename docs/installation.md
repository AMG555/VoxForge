# VoxForge Installation & Deployment Guide

Comprehensive setup and deployment guide for the VoxForge Speech Synthesis Workstation, DAG Pipeline Engine, and Turnkey Runtime.

---

## 1. Turnkey Quick Start (Zero-Setup)

For the vast majority of users, developers, and creators, VoxForge can be launched or installed immediately with a single command without configuring compilers, Node.js, or external database services.

### 1.1 Pre-Compiled Standalone Releases (Direct Download)

Download zero-install executables directly from GitHub Releases:

| Platform | Asset Name | Format | Instructions |
| :--- | :--- | :--- | :--- |
| **Windows 10/11** | [`VoxForge_Setup_x64.exe`](https://github.com/AMG555/VoxForge/releases/latest/download/VoxForge_Setup_x64.exe) | Setup Wizard | Double click setup wizard to install with desktop icons |
| **Windows 10/11** | [`VoxForge-Windows-x64.zip`](https://github.com/AMG555/VoxForge/releases/latest/download/VoxForge-Windows-x64.zip) | Portable Bundle | Extract zip, double-click `VoxForge-Start.bat` |
| **Windows 10/11** | [`voxforge-windows-x86_64.exe`](https://github.com/AMG555/VoxForge/releases/latest/download/voxforge-windows-x86_64.exe) | Standalone .exe | Zero-install standalone binary |
| **macOS** (Universal) | [`voxforge-macos-universal`](https://github.com/AMG555/VoxForge/releases/latest/download/voxforge-macos-universal) | Mach-O FAT Binary | `chmod +x voxforge-macos-universal && ./voxforge-macos-universal` |
| **Linux** (x86_64) | [`voxforge-linux-x86_64.tar.gz`](https://github.com/AMG555/VoxForge/releases/latest/download/voxforge-linux-x86_64.tar.gz) | Tarball | `tar -xzf voxforge-linux-x86_64.tar.gz && ./voxforge-linux-x86_64` |

---

### 1.2 Instant Run via NPX (No Installation Required)

Launch the unified workstation and local engine server immediately:

```bash
npx github:AMG555/VoxForge
```

What this does:
1. Automatically queries system OS (`linux`, `darwin`, `win32`) and CPU architecture (`x64`, `arm64`). Prebuilt binaries cover Windows x64, Linux x64, and macOS universal; Linux arm64 is rejected with build-from-source guidance.
2. Downloads the native pre-compiled CLI binary with embedded UI assets into `~/.voxforge/bin/` (SHA-256 verified against `checksums.txt` when present).
3. Clears macOS Gatekeeper quarantine flags automatically.
4. Starts the local daemon on `http://localhost:8080`.
5. Automatically opens your default web browser to the visual workstation.

---

### 1.3 One-Line Terminal Installers

Install the `voxforge` CLI and browser-studio launcher permanently into your system `PATH`:

#### Linux & macOS (POSIX Shell)
```bash
curl -fsSL https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.sh | sh
```

#### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.ps1 | iex
```

Once installed, start the visual workstation anytime with:
```bash
voxforge serve --open
```

> These one-line installers install the `voxforge` CLI plus `LICENSE` and `THIRD_PARTY_LICENSES.md`. They do not install the native desktop binary. Use `VoxForge_Setup_x64.exe` / `VoxForge-Windows-x64.zip` on Windows or the macOS/Linux release tarballs for the Tauri desktop app. Linux arm64 has no prebuilt release binary; build from source with `cargo install --git https://github.com/AMG555/VoxForge.git voxforge-cli`.

---

### 1.3 Clean Uninstallation

To cleanly remove VoxForge, desktop/start-menu shortcuts, and PATH configuration:

#### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/uninstall.ps1 | iex
```
*To also delete downloaded neural weights and cloned voice profiles, run with `-PurgeData`:*
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -PurgeData
```

#### Linux & macOS (POSIX Shell)
```bash
curl -fsSL https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/uninstall.sh | sh
```
*To also purge data:*
```bash
./scripts/uninstall.sh --purge-data
```

#### Cloned Repository (1-Click)
```bash
./uninstall.bat       # Windows (or double-click)
./uninstall.sh        # Linux / macOS
```

---

### 1.4 Docker Container (All-in-One)

Build and launch the self-contained workstation (daemon + embedded visual UI) from a cloned repository:

```bash
VOXFORGE_API_KEY="$(openssl rand -hex 32)" docker compose up -d
```

Compose binds only to `127.0.0.1:8080` and requires `VOXFORGE_API_KEY`. Open `http://localhost:8080` in your web browser.

For a prebuilt local-only container: `docker run -p 127.0.0.1:8080:8080 -e VOXFORGE_HOST=0.0.0.0 -e VOXFORGE_API_KEY=<your-key> -v voxforge-data:/app/data ghcr.io/amg555/voxforge:latest`. The image binds loopback inside the container by default; exposing it requires `VOXFORGE_HOST=0.0.0.0` and an API key.

---

## 2. Building From Source

If you are developing custom engines, modifying the core DAG scheduler, or building in air-gapped environments, you can compile from source.

### 2.1 Prerequisites

| Component | Minimum Version | Recommended | Notes |
| :--- | :--- | :--- | :--- |
| **Rust Toolchain** | `1.80.0+` | Latest Stable | `cargo`, `rustc`, `rustup` |
| **Node.js** | `v20.0.0+` | `v22 LTS` | Only required if modifying the React UI frontend |
| **Git** | `2.30+` | Latest | For cloning repository |
| **C/C++ Compiler** | GCC 10+ / Clang 12+ / MSVC | Host default | Required for native audio decoding and SIMD primitives |

---

### 2.2 Platform-Specific Dependencies

#### Linux (Ubuntu / Debian / Linux Mint)
```bash
sudo apt-get update
sudo apt-get install -y \
    build-essential \
    pkg-config \
    libssl-dev \
    libasound2-dev \
    ffmpeg \
    curl \
    git

# Install Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

#### macOS (Apple Silicon & Intel)
```bash
# Install Homebrew dependencies
brew install openssl pkg-config ffmpeg

# Install Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

#### Windows 10 / 11 (PowerShell)
1. Install [Visual Studio C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) ("Desktop development with C++").
2. Install [Rust via rustup-init.exe](https://rustup.rs/) (`x86_64-pc-windows-msvc`).
3. Optional: Install FFmpeg via Scoop (`scoop install ffmpeg`) or Winget (`winget install Gyan.FFmpeg`).

---

### 2.3 Compilation Steps

#### Step 1: Clone Repository
```bash
git clone https://github.com/AMG555/VoxForge.git
cd VoxForge
```

#### Quick 1-Step Launch (Embedded UI Pre-Compiled)
To immediately start the visual workstation without additional compilation:
```bash
# Option A: Standard Cargo
cargo run --bin voxforge

# Option B: 1-Click Launchers
./run.bat          # Windows
./run.sh           # Linux / macOS

# Option C: NPM
npm start
```
*Opens `http://localhost:8080` in your browser automatically.*

#### Step 2: (Optional) Recompile Webstation UI
The repository includes pre-built production assets in `crates/voxforge-api/ui_dist/`. If you modified the React application in `ui/`:
```bash
cd ui
npm install
npm run build
cd ..

# Copy updated distribution to API crate for binary embedding
cp -r ui/dist/* crates/voxforge-api/ui_dist/
```

#### Step 3: Build Rust Workspace
```bash
# Build optimized release binary
cargo build --release --bin voxforge

# Binary location:
# Linux/macOS: ./target/release/voxforge
# Windows:     .\target\release\voxforge.exe
```

#### Step 4: Verify Workspace Tests
```bash
cargo test --workspace
```
*Expected: the full workspace suite passes across 15 crates, 0 failed.*

---

## 3. Hardware Acceleration Setup

VoxForge auto-probes compute hardware on initialization. You can verify available tiers using:

```bash
./target/release/voxforge hardware
```

### 3.1 NVIDIA CUDA Setup (Linux / Windows)
- Install NVIDIA Driver 550+ and CUDA Toolkit 12.0+.
- Verify driver with `nvidia-smi`.
- VoxForge's `HardwareProbe` detects CUDA VRAM and enables local heavy neural models.

### 3.2 Apple Silicon (Metal / MPS)
- macOS Apple Silicon systems (M1 through M4) automatically leverage unified memory and Accelerate framework vector accelerators.

### 3.3 AVX2 / AVX-512 CPU SIMD
- On x86_64 CPUs, VoxForge detects AVX2 and AVX-512 instruction sets for real-time DSP biquad filtering and gain normalization.

---

## 4. Multi-Service Container Orchestration

### 4.1 Turnkey Neural Stack (`docker-compose.neural.yml`)
To launch VoxForge with dedicated offline neural containers:
- **VoxForge Daemon**: HTTP API, WebSocket streaming, and embedded Webstation UI on loopback `127.0.0.1:8080` (requires `VOXFORGE_API_KEY`).
- **Faster-Whisper Container**: Local OpenAI-compatible ASR engine exposed only on the internal Docker network (`expose`, no host port).
- **Kokoro-FastAPI Container**: Ultra-fast local neural TTS engine exposed only on the internal Docker network (`expose`, no host port).
- **Neural cloning container** (optional profile): OmniVoice (`omnivoice==0.2.1`) with CC-BY-NC weights; requires explicit license acknowledgment and `acknowledge_license` handling. IndicF5 is opt-in only and runs a sidecar-owned inline runtime over pinned data files (no mirror Python code).

```bash
VOXFORGE_API_KEY="$(openssl rand -hex 32)" docker compose -f docker-compose.neural.yml up -d
```

### 4.2 Standalone Container & Optional PostgreSQL (`docker-compose.yml`)
Launch VoxForge as a self-contained non-root container (binds only to `127.0.0.1:8080`, requires `VOXFORGE_API_KEY`):

```bash
VOXFORGE_API_KEY="$(openssl rand -hex 32)" docker compose up -d
```

To also launch an accompanying standalone PostgreSQL 16 service (requires `POSTGRES_PASSWORD`; no host port is published; not wired to VoxForge storage yet — current storage is in-memory `MemoryStore` plus JSON voice profiles under the data directory):

```bash
VOXFORGE_API_KEY="$(openssl rand -hex 32)" POSTGRES_PASSWORD="$(openssl rand -hex 16)" docker compose --profile db up -d
```

---

## 5. Verification Checklist

1. **Check Hardware Profiler**:
   ```bash
   voxforge hardware
   ```
2. **List Registered Engines & Voices**:
   ```bash
   voxforge engines
   ```
3. **List Curated Neural Models**:
   ```bash
   voxforge models list
   ```
4. **Synthesize Test Audio**:
   ```bash
   voxforge synth "VoxForge workstation operational." --voice en-US-AriaNeural --out test.wav
   ```
5. **Check & Apply Updates (Installed Binary)**:
   ```bash
   voxforge update --check
   ```
6. **Launch Server with Browser Auto-Launch**:
   ```bash
   voxforge serve --open
   ```
7. **Verify Endpoints**:
   - Webstation Workstation: `http://localhost:8080/`
   - Interactive OpenAPI Docs: `http://localhost:8080/docs`
   - Health Check: `http://localhost:8080/health`
   - Prometheus Telemetry: `http://localhost:8080/metrics`
