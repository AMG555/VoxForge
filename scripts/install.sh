#!/usr/bin/env sh
# VoxForge Turnkey One-Line Installer for Linux & macOS
# Usage: curl -fsSL https://raw.githubusercontent.com/AMG555/VoxForge/main/scripts/install.sh | sh

set -e

REPO="AMG555/VoxForge"
INSTALL_DIR="${VOXFORGE_INSTALL_DIR:-$HOME/.local/bin}"

printf "\033[1;33m"
cat << 'EOF'
  _    _            ______                 
 | |  | |          |  ____|                
 | |  | | _____  __| |__ ___  _ __ __ _    
 | |  | |/ _ \ \/ /|  __/ _ \| '__/ _` |   
  \ \/ / (_) >  < | | | (_) | | | (_| |   
   \__/ \___/_/\_\|_|  \___/|_|  \__, |   
                                  __/ |   
                                 |___/    
EOF
printf "\033[0m"
printf "\033[1;37mVoxForge CLI + Browser Studio Installer (Linux & macOS)\033[0m\n\n"

# 1. Detect OS and Architecture
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$OS" in
    linux*)
        PLATFORM="linux"
        ;;
    darwin*)
        PLATFORM="macos"
        ;;
    *)
        printf "\033[1;31mError: Unsupported operating system: %s\033[0m\n" "$OS"
        exit 1
        ;;
esac

case "$ARCH" in
    x86_64|amd64)
        TARGET_ARCH="x86_64"
        ;;
    arm64|aarch64)
        TARGET_ARCH="aarch64"
        ;;
    *)
        printf "\033[1;31mError: Unsupported CPU architecture: %s\033[0m\n" "$ARCH"
        exit 1
        ;;
esac

BINARY_NAME="voxforge-${PLATFORM}-${TARGET_ARCH}"
if [ "$PLATFORM" = "windows" ]; then
    BINARY_NAME="${BINARY_NAME}.exe"
fi

printf "Detected Platform: \033[1;32m%s\033[0m (%s)\n" "$PLATFORM" "$TARGET_ARCH"

if [ "$PLATFORM" = "linux" ] && [ "$TARGET_ARCH" != "x86_64" ]; then
    printf "\033[1;31mError: Prebuilt Linux releases support x86_64 only (detected %s). Build from source with Rust: cargo install --git https://github.com/%s.git voxforge-cli\033[0m\n" "$TARGET_ARCH" "$REPO"
    exit 1
fi

# 2. Determine target install directory
mkdir -p "$INSTALL_DIR"
TARGET_FILE="$INSTALL_DIR/voxforge"

# 3. Resolve release download base URL (env override, latest API, or latest alias)
RELEASE_BASE_URL="https://github.com/${REPO}/releases/latest/download"
RELEASE_LABEL="latest"
if [ -n "${VOXFORGE_VERSION:-}" ]; then
    REQUESTED_TAG="$(printf '%s' "$VOXFORGE_VERSION" | tr -d '[:space:]')"
    case "$REQUESTED_TAG" in
        v*) ;;
        *) REQUESTED_TAG="v${REQUESTED_TAG}" ;;
    esac
    RELEASE_BASE_URL="https://github.com/${REPO}/releases/download/${REQUESTED_TAG}"
    RELEASE_LABEL="$REQUESTED_TAG"
else
    LATEST_TAG=$(curl -s "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | grep '"tag_name":' | sed -E 's/.*"([^"]+)".*/\1/' || true)
    if [ -n "$LATEST_TAG" ]; then
        RELEASE_BASE_URL="https://github.com/${REPO}/releases/download/${LATEST_TAG}"
        RELEASE_LABEL="$LATEST_TAG"
    fi
fi

# 4. Resolve candidate asset filenames for platform
if [ "$PLATFORM" = "macos" ]; then
    # Universal FAT binary preferred, followed by arch-specific fallbacks
    CANDIDATES="voxforge-macos-universal voxforge-macos-${TARGET_ARCH} voxforge-macos-arm64 voxforge-macos-x86_64"
else
    CANDIDATES="voxforge-linux-${TARGET_ARCH}"
fi

printf "Fetching release \033[1;36m%s\033[0m from GitHub...\n" "$RELEASE_LABEL"

CHECKSUMS_FILE="$(mktemp 2>/dev/null || echo "/tmp/voxforge-checksums-$$.txt")"
CHECKSUMS_URL="${RELEASE_BASE_URL}/checksums.txt"
if ! curl -fsSL "$CHECKSUMS_URL" -o "$CHECKSUMS_FILE" 2>/dev/null; then
    rm -f "$CHECKSUMS_FILE"
    CHECKSUMS_FILE=""
fi

# Downloads are verified against the published SHA-256 manifest by default.
# VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1 is an explicit opt-out for local testing.
ALLOW_UNVERIFIED="${VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD:-0}"

verify_sha256() {
    local_file="$1"
    asset_name="$2"
    if [ -z "$CHECKSUMS_FILE" ] || [ ! -s "$CHECKSUMS_FILE" ]; then
        if [ "$ALLOW_UNVERIFIED" = "1" ]; then
            printf "\033[1;33mWarning: checksums.txt unavailable; proceeding without verification (VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1)\033[0m\n"
            return 0
        fi
        printf "\033[1;31mRefusing unverified download: checksums.txt is unavailable for %s\033[0m\n" "$asset_name"
        printf "\033[1;31mSet VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1 to override, or install from source with cargo.\033[0m\n"
        return 1
    fi
    expected=$(grep -E "[[:space:]](\*|\./)?${asset_name}\$" "$CHECKSUMS_FILE" | awk '{print $1}' | head -n 1 || true)
    if [ -z "$expected" ]; then
        if [ "$ALLOW_UNVERIFIED" = "1" ]; then
            printf "\033[1;33mWarning: no checksum entry for %s in checksums.txt; proceeding (VOXFORGE_ALLOW_UNVERIFIED_DOWNLOAD=1)\033[0m\n" "$asset_name"
            return 0
        fi
        printf "\033[1;31mRefusing unverified download: checksums.txt has no entry for %s\033[0m\n" "$asset_name"
        return 1
    fi
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$local_file" | awk '{print $1}')
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 "$local_file" | awk '{print $1}')
    elif command -v openssl >/dev/null 2>&1; then
        actual=$(openssl dgst -sha256 "$local_file" | awk '{print $NF}')
    else
        printf "\033[1;31mRefusing unverified download: no SHA-256 tool (sha256sum, shasum, or openssl) found\033[0m\n"
        return 1
    fi
    if [ "$actual" != "$expected" ]; then
        printf "\033[1;31mSHA-256 verification failed for %s\033[0m\n" "$asset_name"
        return 1
    fi
    printf "\033[1;32mSHA-256 verified (%s)\033[0m\n" "$actual"
    return 0
}

TMP_FILE="${TARGET_FILE}.tmp.$$"
DOWNLOAD_SUCCESS=0
for CANDIDATE in $CANDIDATES; do
    DOWNLOAD_URL="${RELEASE_BASE_URL}/${CANDIDATE}"
    printf "Attempting download: \033[1;34m%s\033[0m\n" "$CANDIDATE"
    if curl -fL --progress-bar "$DOWNLOAD_URL" -o "$TMP_FILE" 2>/dev/null; then
        if verify_sha256 "$TMP_FILE" "$CANDIDATE"; then
            chmod +x "$TMP_FILE"
            mv -f "$TMP_FILE" "$TARGET_FILE"
            if [ "$PLATFORM" = "macos" ]; then
                # Strip macOS quarantine attribute to prevent Gatekeeper popup
                xattr -d com.apple.quarantine "$TARGET_FILE" 2>/dev/null || true
            fi
            printf "\033[1;32mSuccessfully installed voxforge binary to %s\033[0m\n" "$TARGET_FILE"
            DOWNLOAD_SUCCESS=1
            break
        fi
    fi
    rm -f "$TMP_FILE"
done
[ -n "$CHECKSUMS_FILE" ] && rm -f "$CHECKSUMS_FILE"

if [ "$DOWNLOAD_SUCCESS" -eq 0 ]; then
    # Fallback to local source compilation if binary release asset is unavailable
    printf "\033[1;33mRelease binary not directly downloadable; attempting local cargo build...\033[0m\n"
    if command -v cargo >/dev/null 2>&1; then
        cargo install --git "https://github.com/${REPO}.git" voxforge-cli --root "$HOME/.local"
        printf "\033[1;32mSuccessfully compiled and installed via cargo.\033[0m\n"
    else
        printf "\033[1;31mDownload failed and cargo was not found. Please install Rust or check repository releases.\033[0m\n"
        exit 1
    fi
fi

# 4b. Install license text alongside the binary
SCRIPT_DIR=""
if [ -f "$0" ]; then
    SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
fi
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../LICENSE" ]; then
    cp "$SCRIPT_DIR/../LICENSE" "$INSTALL_DIR/LICENSE"
elif curl -fsSL "${RELEASE_BASE_URL}/LICENSE" -o "$INSTALL_DIR/LICENSE" 2>/dev/null; then
    :
elif curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/LICENSE" -o "$INSTALL_DIR/LICENSE" 2>/dev/null; then
    :
else
    printf "\033[1;33mWarning: could not install LICENSE text alongside the binary\033[0m\n"
fi

# 4c. Install third-party notices alongside the binary
NOTICES_TARGET="$INSTALL_DIR/THIRD_PARTY_LICENSES.md"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../THIRD_PARTY_LICENSES.md" ]; then
    cp "$SCRIPT_DIR/../THIRD_PARTY_LICENSES.md" "$NOTICES_TARGET"
elif curl -fsSL "${RELEASE_BASE_URL}/THIRD_PARTY_LICENSES.md" -o "$NOTICES_TARGET" 2>/dev/null; then
    :
elif curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/THIRD_PARTY_LICENSES.md" -o "$NOTICES_TARGET" 2>/dev/null; then
    :
else
    printf "\033[1;33mWarning: could not install THIRD_PARTY_LICENSES.md alongside the binary\033[0m\n"
fi

# 5. PATH verification & persistence
case ":$PATH:" in
    *":$INSTALL_DIR:"*)
        ;;
    *)
        printf "\n\033[1;33mNote: %s is not in your current PATH.\033[0m\n" "$INSTALL_DIR"
        SHELL_RC=""
        if [ "$PLATFORM" = "macos" ]; then
            [ -f "$HOME/.zprofile" ] && SHELL_RC="$HOME/.zprofile"
            [ -z "$SHELL_RC" ] && [ -f "$HOME/.zshrc" ] && SHELL_RC="$HOME/.zshrc"
        elif [ -f "$HOME/.bashrc" ]; then
            SHELL_RC="$HOME/.bashrc"
        elif [ -f "$HOME/.zshrc" ]; then
            SHELL_RC="$HOME/.zshrc"
        fi

        if [ -n "$SHELL_RC" ] && [ -f "$SHELL_RC" ]; then
            if ! grep -q "$INSTALL_DIR" "$SHELL_RC" 2>/dev/null; then
                printf "\nexport PATH=\"%s:\$PATH\"\n" "$INSTALL_DIR" >> "$SHELL_RC"
                printf "\033[1;32mAdded %s to %s for future terminal sessions.\033[0m\n" "$INSTALL_DIR" "$SHELL_RC"
            fi
        else
            printf "Add it to your environment by running:\n"
            printf "  export PATH=\"%s:\$PATH\"\n\n" "$INSTALL_DIR"
        fi
        ;;
esac

# 6. Create Desktop application launcher entry for Linux users
if [ "$PLATFORM" = "linux" ]; then
    APPS_DIR="$HOME/.local/share/applications"
    mkdir -p "$APPS_DIR"
    DESKTOP_ENTRY="$APPS_DIR/voxforge.desktop"
    cat <<EOF > "$DESKTOP_ENTRY"
[Desktop Entry]
Name=VoxForge Studio
Comment=Speech Synthesis & Voice Workstation (browser mode)
Exec=$TARGET_FILE serve --open
Icon=audio-card
Terminal=false
Type=Application
Categories=AudioVideo;Audio;Development;
EOF
    chmod +x "$DESKTOP_ENTRY"
    printf "Created desktop application entry: \033[1;36m%s\033[0m\n" "$DESKTOP_ENTRY"
fi

# 6. Verify system hardware profile
printf "\nValidating installation...\n"
"$TARGET_FILE" hardware || true

printf "\n\033[1;32m=== VoxForge CLI + browser studio ready! ===\033[0m\n"
printf "Run visual workstation:  \033[1;37mvoxforge serve --open\033[0m\n"
printf "Start MCP server:        \033[1;37mvoxforge mcp\033[0m\n"
printf "Self-update anytime:     \033[1;37mvoxforge update --yes\033[0m\n"
printf "Run speech synthesis:    \033[1;37mvoxforge synth \"Hello from VoxForge\"\033[0m\n"
printf "Documentation & API:     \033[1;37mhttp://localhost:8080/docs\033[0m\n\n"
