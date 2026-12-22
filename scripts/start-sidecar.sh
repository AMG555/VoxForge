#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
echo "[VoxForge] Starting Local Neural Cloning Sidecar (OmniVoice 646-Lang)..."

if ! command -v python3 >/dev/null 2>&1; then
  echo "[ERROR] python3 not found on PATH." >&2
  exit 1
fi

if ! python3 -c "import importlib.metadata as m; raise SystemExit(0 if m.version('omnivoice') == '0.2.1' else 1)" >/dev/null 2>&1; then
  echo "[INFO] Installing pinned OmniVoice neural runtime (omnivoice==0.2.1)..."
  if ! python3 -m pip install "omnivoice==0.2.1" "torch==2.6.0" "torchaudio==2.6.0" "transformers==5.3.0"; then
    echo "[ERROR] Pinned OmniVoice install failed. Fix pip/network access and retry; refusing to start an unpinned or partial runtime." >&2
    exit 1
  fi
fi

exec python3 "$SCRIPT_DIR/neural_sidecar.py" --port 9000 "$@"
