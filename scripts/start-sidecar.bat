@echo off
setlocal
echo.
echo [VoxForge] Starting Local Neural Cloning Sidecar (OmniVoice 646-Lang)...
echo.

where python >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python 3.10+ not found on PATH.
  pause
  exit /b 1
)

python -c "import importlib.metadata as m; raise SystemExit(0 if m.version('omnivoice') == '0.2.1' else 1)" >nul 2>nul
if errorlevel 1 (
  echo [INFO] Installing pinned OmniVoice neural runtime (omnivoice==0.2.1)...
  python -m pip install "omnivoice==0.2.1" "torch==2.6.0" "torchaudio==2.6.0" "transformers==5.3.0"
  if errorlevel 1 (
    echo [ERROR] Pinned OmniVoice install failed. Fix pip/network access and retry; refusing to start an unpinned or partial runtime.
    exit /b 1
  )
)

python "%~dp0neural_sidecar.py" --port 9000 %*
