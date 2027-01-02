"""
VoxForge Neural TTS & Voice Cloning Sidecar Server

Provides an HTTP inference microservice bridging VoxForge's Rust API server
to state-of-the-art local neural TTS models with true zero-shot voice cloning,
reference audio windowing, prompt caching, deterministic seeding, and broadcast mastering.

Supported Neural Backends (tried in priority order):
  1. OmniVoice (k2-fsa/OmniVoice) — Default engine.
     - Massively multilingual: 646 languages.
     - Diffusion flow-matching with configurable refinement steps (8-64, default 24).
     - Automatic reference transcription via faster-whisper / openai-whisper.
     - Prompt caching + automatic best-window slicing for long references.
  2. IndicF5 (11 Indic languages; disabled by default — requires explicit mirror opt-in)
     - 11 Indic languages (Malayalam, Hindi, Tamil, Telugu, Kannada, Bengali, Marathi, Gujarati, Punjabi, Odia, Assamese)
     - Default Aditya02/IndicF5 is an unverified community mirror; set VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1 to enable
     - Runs a sidecar-owned inline F5/Vocos runtime over pinned data files; never executes mirror Python code
  3. Chatterbox / Chatterbox-Turbo (ResembleAI)
  4. CosyVoice 3 / 2 (FunAudioLLM/Fun-CosyVoice3-0.5B)
  5. F5-TTS (SWivid/F5-TTS)
  6. Kokoro-82M (hexgrad/Kokoro-82M)

Usage:
  python scripts/neural_sidecar.py                     # Auto-detect, port 9000
  python scripts/neural_sidecar.py --backend omnivoice # Force OmniVoice (646 langs)
  python scripts/neural_sidecar.py --backend indicf5   # Force IndicF5 (11 Indic langs)
  python scripts/neural_sidecar.py --backend cosyvoice # Force CosyVoice 3
  python scripts/neural_sidecar.py --backend f5tts     # Force F5-TTS
  python scripts/neural_sidecar.py --backend kokoro    # Force Kokoro-82M
  python scripts/neural_sidecar.py --port 9000         # Custom port

Environment variables:
  VOXFORGE_SIDECAR_PORT    Default port (9000)
  VOXFORGE_SIDECAR_TOKEN   Shared secret required on POST requests when set
                           (managed launches set this automatically)
  VOXFORGE_SIDECAR_DEVICE  Force device: cuda, mps, cpu (default: auto)
  VOXFORGE_CPU_THREADS     Explicit CPU intra-op thread cap for PyTorch/OMP
  VOXFORGE_WHISPER_MODEL   Whisper ASR model size override (tiny, base, small)
  VOXFORGE_MALAYALAM_ASR_MODEL  Malayalam ASR model path/HF repo override
  VOXFORGE_ASR_CACHE_DIR   Cache directory for downloaded ASR models
  OMNIVOICE_CHECKPOINT     HuggingFace ID or local path (default: k2-fsa/OmniVoice)
  OMNIVOICE_REVISION       Pinned commit SHA override for OmniVoice downloads
  INDICF5_MODEL            HuggingFace ID or local path (default: Aditya02/IndicF5)
  INDICF5_REVISION         Pinned commit SHA override for IndicF5 downloads
  VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1  Opt in to the unverified IndicF5 mirror runtime (off by default)
  KOKORO_REVISION          Pinned commit SHA override for hexgrad/Kokoro-82M
  KITTEN_REVISION          Pinned commit SHA override for KittenTTS model download
  VOXFORGE_WHISPER_REVISION Pinned commit SHA override for faster-whisper-base fetches
  COSYVOICE_MODEL_DIR      Local CosyVoice 3 model dir
  F5TTS_MODEL              F5-TTS model checkpoint
"""

import argparse
import base64
import binascii
import contextlib
import functools
import gc
import hashlib
import hmac
import http.server
import importlib.util
import inspect
import io
import json
import logging
import math
import os
import random
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import wave
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

import numpy as np

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
log = logging.getLogger("voxforge-sidecar")

_SCRIPT_DIR = Path(__file__).resolve().parent
_REPO_ROOT = _SCRIPT_DIR.parent

# Transformers 5.x automatically applies Hub "kernels" (e.g. liger-kernels) when
# loading models on CUDA. Those kernels require triton and may download extra
# artifacts; OmniVoice runs its native PyTorch path cleanly without them, even
# offline on Windows. Respect an explicit user override if one is set.
os.environ.setdefault("USE_HUB_KERNELS", "NO")

CLONE_REF_TEXT_MAX_SECONDS = 20.0
TARGET_BEST_WINDOW_SECONDS = 15.0
SILENCE_FLOOR_DBFS = -50.0
SILENCE_FLOOR_AMP = 10.0 ** (SILENCE_FLOOR_DBFS / 20.0)
REF_TARGET_RMS = 0.1
MAX_PROMPT_CACHE_ENTRIES = 8
# Upper bound on a single request body. Reference audio and text arrive inline as
# base64, so payloads can be sizeable, but the server must never trust the client's
# `Content-Length` and read an unbounded amount into memory.
MAX_REQUEST_BYTES = 64 * 1024 * 1024
PROMPT_CACHE_SCHEMA = "v4"
DEFAULT_OMNIVOICE_STEPS = 32
# Deterministic default for OmniVoice diffusion sampling. Without a seed the
# gumbel position sampling can occasionally pick a degenerate trajectory that
# sounds garbled even for simple sentences. Callers can still pass an explicit
# seed to vary takes.
DEFAULT_OMNIVOICE_SEED = 0
# Pinned upstream Hugging Face commits for models the sidecar downloads at
# runtime. Pinning by commit SHA prevents a moving `main` branch from silently
# changing weights or code. Each default can be overridden with the matching
# environment variable when intentionally upgrading.
PINNED_OMNIVOICE_REVISION = "3fc979d1cd72492cd679c5ac2611e0d7ac047ba1"
PINNED_INDICF5_REVISION = "2e5d2a01831de19cad0255fb4ce89e0fcd2c377e"
PINNED_VOCOS_REPO = "charactr/vocos-mel-24khz"
PINNED_VOCOS_REVISION = "0feb3fdd929bcd6649e0e7c5a688cf7dd012ef21"
PINNED_KOKORO_REVISION = "f3ff3571791e39611d31c381e3a41a3af07b4987"
PINNED_KITTEN_REVISION = "c02725660cea441db4c383af69f1f26f5cd00947"
PINNED_WHISPER_BASE_REVISION = "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"
DEFAULT_INDICF5_MODEL = "Aditya02/IndicF5"
# SHA-256 digests for the pinned IndicF5 mirror files and the pinned Vocos
# decoder. The sidecar-owned runtime loads these files directly and never runs
# repository Python code (no trust_remote_code, no bundled f5_tts overlay).
INDICF5_CONFIG_SHA256 = "9d2bc0d96078b6914e9d77d3b7236c473fa11220a12b7ac0e3fdd148d0533591"
INDICF5_VOCAB_SHA256 = "d3a5ff6aac12ea4fb50628a66a97b20c1e83b9e5ca356e5afae17b511cda96df"
INDICF5_WEIGHTS_SHA256 = "ba7f3671180fb7784e24bd1dafc96e729a38ce02e7f6d3877cdef32525a1865c"
VOCOS_CONFIG_SHA256 = "da9033922f969a47f0c160010226919e59f27761fd5066f3828d46de6650b0fc"
VOCOS_WEIGHTS_SHA256 = "97ec976ad1fd67a33ab2682d29c0ac7df85234fae875aefcc5fb215681a91b2a"
# Lightweight dependencies imported by the sidecar-owned IndicF5 runtime. The
# optional f5-tts and transformers packages are not required.
_INDICF5_RUNTIME_MODULES = (
    "numpy",
    "torch",
    "torchaudio",
    "soundfile",
    "scipy",
    "pydub",
    "safetensors",
    "huggingface_hub",
)
INDICF5_REF_TEXT_MAX_SECONDS = 15.0
INDICF5_TARGET_WINDOW_SECONDS = 15.0
# If the deterministic default seed yields an empty/silent waveform (observed
# with some language/text combinations), retry a short deterministic list before
# failing so default-seed requests stay reproducible yet don't 500.
OMNIVOICE_FALLBACK_SEEDS = (1, 42)
MAX_PITCH_SEMITONES = 24.0
MIN_REFERENCE_SECONDS = 0.25

def _compute_script_hash() -> str:
    """64-bit FNV-1a digest matching Rust's embedded_sidecar_hash() byte-for-byte."""
    try:
        data = Path(__file__).read_bytes()
    except OSError:
        return ""
    h = 0xCBF29CE484222325
    mask = 0xFFFFFFFFFFFFFFFF
    for b in data:
        h ^= b
        h = (h * 0x100000001B3) & mask
    return f"{h:016x}"


_SCRIPT_HASH = _compute_script_hash()

ACTIVE_BACKEND: Optional[str] = None
ACTIVE_DEVICE: Optional[str] = None
_ACTIVE_MODEL_TAG: Optional[str] = None
_POCKET_CLONING: bool = False
_DEVICE_FALLBACK_REASON: Optional[str] = None
_LOAD_ERROR: Optional[str] = None
_LAST_DECODE_ERROR: Optional[str] = None
_LAST_SYNTH_META: Dict[str, Any] = {}
_tts_model: Any = None
_asr_model: Any = None
_asr_model_size: Optional[str] = None
_asr_ml_model: Any = None
_asr_ml_model_spec: Optional[str] = None
_asr_ml_download_lock = threading.Lock()
_asr_ml_download_error: Optional[str] = None

# Fine-tuned Malayalam Whisper (CTranslate2 int8, ~785 MB). The upstream repo
# omits tokenizer.json, so the loader materializes one from the standard
# multilingual Whisper tokenizer on first use. General Whisper is still used
# for language detection and non-Malayalam transcription.
DEFAULT_MALAYALAM_ASR_MODEL = "smcproject/vegam-whisper-medium-ml-int8"
ASR_SAMPLE_RATE = 16000
ASR_CHUNK_MIN_SECONDS = 3.0
ASR_CHUNK_MAX_SECONDS = 9.5
ASR_CHUNK_GAP_SECONDS = 0.30
ASR_CHUNK_LEADING_TRIM_SECONDS = 0.08
ASR_CHUNK_TRAILING_PAD_SECONDS = 0.20
# Bump whenever the chunking/decoding strategy changes, so transcripts cached
# by an older ASR pipeline (e.g. one that dropped later merged sentences) are
# not reused.
ASR_TRANSCRIPT_CACHE_SCHEMA = "v2-chunked"
_lock = threading.Lock()
# Whisper's lazy model cache and openai-whisper's per-model detect_language
# hook are process-wide. Serialize ASR load/transcribe/release so concurrent
# /transcribe requests cannot load duplicate CUDA copies, release a model mid-
# inference, or race mutating detect_language. Re-entrant because the detailed
# transcription helper calls transcribe_reference_audio and release helpers.
_asr_lock = threading.RLock()


def _synchronized_asr(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with _asr_lock:
            return fn(*args, **kwargs)

    return wrapper
_INDIC_LANG_PREFIXES = ("ml", "hi", "ta", "te", "kn", "bn", "mr", "gu", "pa", "or", "as")
_CLONING_CAPABLE_BACKENDS = {
    "omnivoice",
    "indicf5",
    "chatterbox",
    "cosyvoice3",
    "cosyvoice",
    "f5tts",
    "voxcpm",
    "qwen3_tts",
}


def _default_prompt_cache_dir() -> Path:
    override = os.environ.get("VOXFORGE_PROMPT_CACHE_DIR", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "VoxForge" / "cache" / "prompts"
    return Path.home() / ".cache" / "voxforge" / "prompts"


class VoiceClonePromptCache:
    """Bounded LRU cache for encoded reference voice clone prompts (with optional disk store)."""

    def __init__(
        self,
        max_entries: int = MAX_PROMPT_CACHE_ENTRIES,
        cache_dir: Optional[Path] = None,
    ):
        self.max_entries = max(1, int(max_entries))
        self.cache_dir = cache_dir
        self._entries: "OrderedDict[str, Any]" = OrderedDict()
        self._schema_checked = False
        self._schema_lock = threading.Lock()

    def _ensure_schema(self) -> None:
        """Purge prompt files created by an older cache schema before using disk cache."""
        if self._schema_checked or self.cache_dir is None:
            return
        with self._schema_lock:
            if self._schema_checked:
                return
            try:
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                marker = self.cache_dir / ".cache_schema_version"
                current = marker.read_text(encoding="utf-8").strip() if marker.is_file() else ""
                if current != PROMPT_CACHE_SCHEMA:
                    removed = 0
                    for stale in self.cache_dir.glob("*.pt"):
                        try:
                            stale.unlink()
                            removed += 1
                        except OSError:
                            pass
                    marker.write_text(PROMPT_CACHE_SCHEMA, encoding="utf-8")
                    if removed:
                        log.info(
                            "Purged %d stale voice-prompt cache entries (schema %s)",
                            removed,
                            PROMPT_CACHE_SCHEMA,
                        )
                self._schema_checked = True
            except Exception as exc:
                log.debug("Prompt cache schema check failed: %s", exc)
                self._schema_checked = True

    @staticmethod
    def compute_key(
        backend: str,
        audio_bytes: bytes,
        ref_text: Optional[str],
        preprocess_tag: str = PROMPT_CACHE_SCHEMA,
        context: str = "",
    ) -> str:
        hasher = hashlib.sha256()
        hasher.update(backend.encode("utf-8"))
        hasher.update(b":")
        hasher.update(audio_bytes)
        hasher.update(b":")
        hasher.update((ref_text or "").encode("utf-8"))
        hasher.update(b":")
        hasher.update(preprocess_tag.encode("utf-8"))
        hasher.update(b":")
        hasher.update(context.encode("utf-8"))
        return hasher.hexdigest()

    def get(self, key: str) -> Any:
        if key in self._entries:
            self._entries.move_to_end(key)
            return self._entries[key]
        if self.cache_dir is not None:
            self._ensure_schema()
            disk_path = self.cache_dir / f"{key}.pt"
            if disk_path.is_file():
                try:
                    from omnivoice.models.omnivoice import VoiceClonePrompt

                    prompt = VoiceClonePrompt.load(str(disk_path), map_location="cpu")
                    self.put(key, prompt, persist=False)
                    return prompt
                except Exception as exc:
                    log.debug("Ignoring unreadable prompt cache %s: %s", disk_path, exc)
        return None

    def put(self, key: str, value: Any, persist: bool = True) -> None:
        if key in self._entries:
            self._entries.move_to_end(key)
        self._entries[key] = value
        while len(self._entries) > self.max_entries:
            self._entries.popitem(last=False)

        if persist and self.cache_dir is not None and hasattr(value, "save"):
            self._ensure_schema()
            try:
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                disk_path = self.cache_dir / f"{key}.pt"
                tmp_path = self.cache_dir / f"{key}.tmp.pt"
                value.save(str(tmp_path))
                os.replace(tmp_path, disk_path)
                cap = max(self.max_entries * 4, 32)
                cached_files = sorted(
                    self.cache_dir.glob("*.pt"),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                for stale in cached_files[cap:]:
                    stale.unlink(missing_ok=True)
            except Exception as exc:
                log.debug("Failed persisting voice prompt %s: %s", key, exc)

    def clear(self) -> None:
        self._entries.clear()


_PROMPT_CACHE = VoiceClonePromptCache(
    max_entries=MAX_PROMPT_CACHE_ENTRIES,
    cache_dir=_default_prompt_cache_dir(),
)


class VoiceCloneTranscriptCache:
    """Bounded cache of validated auto-transcripts keyed by cleaned reference audio.

    Prompt creation is fast once the reference transcript is known, but running
    Malayalam ASR on every request is expensive. Caching the validated transcript
    separately lets repeat requests with no supplied transcript skip ASR while
    keeping the prompt cache keyed honestly by (audio, transcript).
    """

    def __init__(
        self,
        max_entries: int = MAX_PROMPT_CACHE_ENTRIES,
        cache_dir: Optional[Path] = None,
    ):
        self.max_entries = max(1, int(max_entries))
        self.cache_dir = cache_dir
        self._entries: "OrderedDict[str, str]" = OrderedDict()
        self._lock = threading.Lock()

    @staticmethod
    def compute_key(
        audio_bytes: bytes,
        language: Optional[str],
        asr_tag: str = "",
    ) -> str:
        hasher = hashlib.sha256()
        hasher.update(b"transcript:")
        hasher.update(audio_bytes)
        hasher.update(b":")
        hasher.update((language or "").encode("utf-8"))
        hasher.update(b":")
        hasher.update(asr_tag.encode("utf-8"))
        return hasher.hexdigest()

    def get(self, key: str) -> Optional[str]:
        with self._lock:
            if key in self._entries:
                self._entries.move_to_end(key)
                return self._entries[key]
        if self.cache_dir is not None:
            disk_path = self.cache_dir / f"{key}.json"
            if disk_path.is_file():
                try:
                    data = json.loads(disk_path.read_text(encoding="utf-8"))
                    text = str(data.get("text") or "").strip()
                    if text:
                        self.put(key, text, persist=False)
                        return text
                except Exception as exc:
                    log.debug("Ignoring unreadable transcript cache %s: %s", disk_path, exc)
        return None

    def put(self, key: str, text: str, persist: bool = True) -> None:
        cleaned = str(text or "").strip()
        if not cleaned:
            return
        with self._lock:
            if key in self._entries:
                self._entries.move_to_end(key)
            self._entries[key] = cleaned
            while len(self._entries) > self.max_entries:
                self._entries.popitem(last=False)
        if persist and self.cache_dir is not None:
            try:
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                disk_path = self.cache_dir / f"{key}.json"
                tmp_path = self.cache_dir / f"{key}.tmp.json"
                tmp_path.write_text(
                    json.dumps({"text": cleaned}, ensure_ascii=False),
                    encoding="utf-8",
                )
                os.replace(tmp_path, disk_path)
                cap = max(self.max_entries * 4, 32)
                cached_files = sorted(
                    self.cache_dir.glob("*.json"),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                for stale in cached_files[cap:]:
                    stale.unlink(missing_ok=True)
            except Exception as exc:
                log.debug("Failed persisting transcript %s: %s", key, exc)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


_TRANSCRIPT_CACHE = VoiceCloneTranscriptCache(
    max_entries=MAX_PROMPT_CACHE_ENTRIES,
    cache_dir=_default_prompt_cache_dir() / "transcripts",
)

_MACROLANGUAGE_MAP: Dict[str, str] = {
    "arb": "ar",
    "arz": "ar",
    "acm": "ar",
    "apc": "ar",
    "ary": "ar",
    "ajp": "ar",
    "aeb": "ar",
    "apd": "ar",
    "cmn": "zh",
    "zho": "zh",
    "wuu": "zh",
    "jw": "jv",
    "jav": "jv",
    "tl": "fil",
    "tgl": "fil",
    "no": "nb",
    "nor": "nb",
    "nob": "nb",
    "nno": "nn",
    "msa": "ms",
    "zsm": "ms",
    "sun": "su",
    "mal": "ml",
    "hin": "hi",
    "tam": "ta",
    "tel": "te",
    "kan": "kn",
    "ben": "bn",
    "urd": "ur",
    "npi": "ne",
    "nep": "ne",
    "jpn": "ja",
    "kor": "ko",
    "fra": "fr",
    "fre": "fr",
    "deu": "de",
    "ger": "de",
    "spa": "es",
    "por": "pt",
    "rus": "ru",
    "ita": "it",
    "nld": "nl",
    "dut": "nl",
    "tur": "tr",
    "vie": "vi",
    "ind": "id",
    "tha": "th",
    "ell": "el",
    "gre": "el",
    "heb": "he",
    "ukr": "uk",
    "pol": "pl",
    "ces": "cs",
    "cze": "cs",
    "swe": "sv",
    "ron": "ro",
    "rum": "ro",
    "hun": "hu",
    "fas": "fa",
    "per": "fa",
    "mar": "mr",
    "guj": "gu",
    "pan": "pa",
    "ori": "or",
    "asm": "as",
    "sin": "si",
    "khm": "km",
    "lao": "lo",
    "mya": "my",
    "bur": "my",
    "amh": "am",
    "kat": "ka",
    "geo": "ka",
    "hye": "hy",
    "arm": "hy",
}

_VARIANT_NAME_MAP: Dict[str, str] = {
    "portuguese (brazil)": "pt-BR",
    "brazilian portuguese": "pt-BR",
    "portuguese (portugal)": "pt-PT",
    "european portuguese": "pt-PT",
    "chinese (simplified)": "zh-CN",
    "chinese (traditional)": "zh-TW",
    "chinese (hong kong)": "zh-HK",
    "ml-latn": "ml",
    "hi-latn": "hi",
    "ta-latn": "ta",
}

_MARKUP_TAG_RE = re.compile(r"\[[^\[\]]*\]")
_PHONETIC_PAIR_RE = re.compile(r"\[\[[^|\]]*\|([^\]]+)\]\]")


def normalize_language_code(lang: Optional[str]) -> str:
    """Normalize BCP-47, ISO 639-3 macrolanguage codes, and display names."""
    if not lang:
        return "en-US"
    raw = str(lang).strip()
    if not raw or raw.upper() == "AUTO":
        return "en-US"

    lower = raw.lower().replace("_", "-")
    if lower in _VARIANT_NAME_MAP:
        return _VARIANT_NAME_MAP[lower]
    if lower in _MACROLANGUAGE_MAP:
        return _MACROLANGUAGE_MAP[lower]

    parts = [p for p in lower.split("-") if p]
    if len(parts) >= 2:
        base = _MACROLANGUAGE_MAP.get(parts[0], parts[0])
        region = parts[1]
        if region == "latn":
            return base
        if base == "zh":
            if region in ("hans", "cn", "sg"):
                if region == "cn" and len(parts) >= 3 and parts[2] == "liaoning":
                    return "zh-CN-liaoning"
                return "zh-CN"
            if region == "hk":
                return "zh-HK"
            if region in ("hant", "tw"):
                return "zh-TW"
        if len(region) == 2:
            return f"{base}-{region.upper()}"
        return f"{base}-{region}"
    return _MACROLANGUAGE_MAP.get(parts[0], parts[0])


def strip_script_markup(text: Optional[str]) -> Optional[str]:
    """Strip inline cue/pause tags and bracketed phonetic notation from reference text."""
    if not text:
        return None
    cleaned = _PHONETIC_PAIR_RE.sub(r"\1", str(text))
    cleaned = _MARKUP_TAG_RE.sub(" ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or None


_SCRIPT_PATTERNS: Dict[str, re.Pattern] = {
    "latin": re.compile(r"[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]"),
    "malayalam": re.compile(r"[\u0D00-\u0D7F]"),
    "devanagari": re.compile(r"[\u0900-\u097F]"),
    "tamil": re.compile(r"[\u0B80-\u0BFF]"),
    "telugu": re.compile(r"[\u0C00-\u0C7F]"),
    "kannada": re.compile(r"[\u0C80-\u0CFF]"),
    "bengali": re.compile(r"[\u0980-\u09FF]"),
    "gujarati": re.compile(r"[\u0A80-\u0AFF]"),
    "gurmukhi": re.compile(r"[\u0A00-\u0A7F]"),
    "odia": re.compile(r"[\u0B00-\u0B7F]"),
    "sinhala": re.compile(r"[\u0D80-\u0DFF]"),
    "arabic": re.compile(r"[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF]"),
    "cyrillic": re.compile(r"[\u0400-\u04FF]"),
    "cjk": re.compile(r"[\u4E00-\u9FFF\u3400-\u4DBF]"),
    "kana": re.compile(r"[\u3040-\u30FF\u31F0-\u31FF]"),
    "hangul": re.compile(r"[\uAC00-\uD7AF\u1100-\u11FF]"),
    "greek": re.compile(r"[\u0370-\u03FF]"),
    "hebrew": re.compile(r"[\u0590-\u05FF]"),
    "thai": re.compile(r"[\u0E00-\u0E7F]"),
    "lao": re.compile(r"[\u0E80-\u0EFF]"),
    "myanmar": re.compile(r"[\u1000-\u109F]"),
    "khmer": re.compile(r"[\u1780-\u17FF]"),
    "tibetan": re.compile(r"[\u0F00-\u0FFF]"),
    "georgian": re.compile(r"[\u10A0-\u10FF]"),
    "armenian": re.compile(r"[\u0530-\u058F]"),
    "ethiopic": re.compile(r"[\u1200-\u137F]"),
}

# Scripts written without reliable word spaces; pacing is measured in characters.
_CHAR_BASED_SCRIPTS: Tuple[str, ...] = (
    "cjk",
    "kana",
    "thai",
    "lao",
    "myanmar",
    "khmer",
    "tibetan",
)

_LATIN_SCRIPT_LANGS = (
    "en", "fr", "de", "es", "pt", "it", "nl", "sv", "da", "nb", "nn",
    "fi", "pl", "cs", "sk", "hu", "ro", "tr", "vi", "id", "ms", "fil",
    "sw", "ca", "hr", "bs", "sl", "lt", "lv", "et", "is", "ga", "cy",
    "eu", "gl", "af", "zu", "ha", "yo", "ig", "so", "sq", "mt", "az",
    "uz", "tk", "jv", "su", "ht", "qu", "br", "fo", "haw", "la", "lb",
    "ln", "mg", "mi", "oc", "sn",
)
_CYRILLIC_SCRIPT_LANGS = ("ru", "uk", "bg", "sr", "be", "mk", "kk", "ky", "mn", "tt", "ba", "tg")
_ARABIC_SCRIPT_LANGS = ("ar", "fa", "ur", "ps", "sd", "ug")

_LANG_SCRIPT: Dict[str, Tuple[str, ...]] = {
    "ml": ("malayalam",),
    "hi": ("devanagari",),
    "mr": ("devanagari",),
    "ne": ("devanagari",),
    "sa": ("devanagari",),
    "ta": ("tamil",),
    "te": ("telugu",),
    "kn": ("kannada",),
    "bn": ("bengali",),
    "as": ("bengali",),
    "gu": ("gujarati",),
    "pa": ("gurmukhi",),
    "or": ("odia",),
    "si": ("sinhala",),
    "my": ("myanmar",),
    "km": ("khmer",),
    "lo": ("lao",),
    "bo": ("tibetan",),
    "zh": ("cjk",),
    "yue": ("cjk",),
    "wuu": ("cjk",),
    "ja": ("kana", "cjk"),
    "ko": ("hangul",),
    "el": ("greek",),
    "he": ("hebrew",),
    "yi": ("hebrew",),
    "th": ("thai",),
    "ka": ("georgian",),
    "hy": ("armenian",),
    "am": ("ethiopic",),
    **{lang: ("cyrillic",) for lang in _CYRILLIC_SCRIPT_LANGS},
    **{lang: ("arabic",) for lang in _ARABIC_SCRIPT_LANGS},
    **{lang: ("latin",) for lang in _LATIN_SCRIPT_LANGS},
}

# Whisper's language table is not identical to BCP-47 / OmniVoice. Map aliases
# and return None for unsupported bases so Whisper auto-detects instead of
# raising on an unknown hint.
_WHISPER_ALIASES: Dict[str, str] = {
    "jv": "jw",
    "fil": "tl",
    "nb": "no",
}
_WHISPER_UNSUPPORTED: frozenset = frozenset(
    {
        "ga", "ig", "ky", "or", "qu", "su", "wuu", "zu",
    }
)
_WHISPER_SUPPORTED_BASES: frozenset = frozenset(
    {
        "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo", "br",
        "bs", "ca", "cs", "cy", "da", "de", "el", "en", "es", "et", "eu",
        "fa", "fi", "fo", "fr", "gl", "gu", "ha", "haw", "he", "hi", "hr",
        "ht", "hu", "hy", "id", "is", "it", "ja", "jw", "ka", "kk", "km",
        "kn", "ko", "la", "lb", "ln", "lo", "lt", "lv", "mg", "mi", "mk",
        "ml", "mn", "mr", "ms", "mt", "my", "ne", "nl", "nn", "no", "oc",
        "pa", "pl", "ps", "pt", "ro", "ru", "sa", "sd", "si", "sk", "sl",
        "sn", "so", "sq", "sr", "sv", "sw", "ta", "te", "tg", "th", "tk",
        "tl", "tr", "tt", "uk", "ur", "uz", "vi", "yi", "yo", "zh", "yue",
    }
)


def _map_whisper_language_code(language: Optional[str]) -> Optional[str]:
    """Return a Whisper-valid language hint, or None when Whisper must auto-detect."""
    if not language or str(language).strip().upper() == "AUTO":
        return None
    lower = str(language).strip().lower().replace("_", "-")
    raw_base = lower.split("-")[0]
    # Wu Chinese has no Whisper code (normalization collapses wuu -> zh); keep
    # explicit Wu hints on auto-detect instead of forcing Mandarin decoding.
    if raw_base == "wuu":
        return None
    if lower.startswith("zh-hk"):
        return "yue" if "yue" in _WHISPER_SUPPORTED_BASES else None
    base = normalize_language_code(language).split("-")[0].lower()
    if not base or base in _WHISPER_UNSUPPORTED:
        return None
    mapped = _WHISPER_ALIASES.get(base, base)
    return mapped if mapped in _WHISPER_SUPPORTED_BASES else None

_GLUED_LOOP_RE = re.compile(r"(\S{2,40}?)\1{3,}", re.UNICODE)
_SINGLE_CHAR_LOOP_RE = re.compile(r"([^\W\d_])\1{5,}", re.UNICODE)


def contains_degenerate_repetition(text: Optional[str]) -> bool:
    """Detect Whisper repetition loops, including glued loops inside one token.

    Token-level checks miss outputs where a smaller model repeats a syllable or
    phrase without spaces (e.g. ``விட்டுவிட்டுவிட்டு…``). Treat that as a failed
    decode so callers can retry instead of storing or returning garbage.
    """
    cleaned = strip_script_markup(text)
    if not cleaned:
        return False
    low = cleaned.lower()
    if _GLUED_LOOP_RE.search(low) or _SINGLE_CHAR_LOOP_RE.search(cleaned):
        return True
    tokens = [t.strip(".,!?;:\"'()[]{}") for t in cleaned.split()]
    tokens = [t for t in tokens if t]
    if len(tokens) >= 6:
        if len({t.lower() for t in tokens}) / float(len(tokens)) < 0.35:
            return True
        max_run = 1
        run = 1
        for prev_tok, cur_tok in zip(tokens, tokens[1:]):
            if cur_tok.lower() == prev_tok.lower():
                run += 1
                max_run = max(max_run, run)
            else:
                run = 1
        if max_run >= 4:
            return True
    return False


_HALLUCINATION_PREFIX_RE = re.compile(
    r"^(?:"
    r"thank(?:s| you) for watching|"
    r"please subscribe|"
    r"subscribe to (?:my|our) channel|"
    r"like and subscribe|"
    r"see you (?:next time|in the next video)|"
    r"(?:transcribed|subtitled) by|"
    r"amara\.org|"
    r"mbc news|"
    r"www\.|"
    r"https?://"
    r")",
    re.IGNORECASE,
)


def _count_script_chars(text: str, scripts: Tuple[str, ...]) -> int:
    return sum(len(_SCRIPT_PATTERNS[s].findall(text)) for s in scripts if s in _SCRIPT_PATTERNS)


# Unicode blocks for the Brahmic scripts share a common ISCII-derived layout:
# consonants, vowel signs, and virama sit at identical offsets inside each
# 128-codepoint block. Whisper's smaller models are known to collapse Indic
# audio into the wrong script (e.g. Devanagari for Telugu/Bengali or Tamil for
# Telugu). When the caller supplied an explicit language hint, remap the
# recognized phonemes into the requested script before rejecting the result.
_BRAHMIC_SCRIPT_BASES: Dict[str, int] = {
    "devanagari": 0x0900,
    "bengali": 0x0980,
    "gurmukhi": 0x0A00,
    "gujarati": 0x0A80,
    "odia": 0x0B00,
    "tamil": 0x0B80,
    "telugu": 0x0C00,
    "kannada": 0x0C80,
    "malayalam": 0x0D00,
}


def brahmic_script_counts(text: str) -> Dict[str, int]:
    return {
        script: _count_script_chars(text, (script,))
        for script in _BRAHMIC_SCRIPT_BASES
    }


def transliterate_brahmic_script(text: str, target_script: str) -> Optional[str]:
    """Remap Brahmic text from its dominant source script into ``target_script``.

    Returns ``None`` unless the input is predominantly another Brahmic script
    and every remapped codepoint exists in the target block. This keeps the
    repair conservative: Latin/unknown text or scripts with incompatible
    inventories (e.g. Devanagari aspirates into Tamil) are left untouched so
    the caller falls back to normal validation/detection.
    """
    src_base = _BRAHMIC_SCRIPT_BASES.get(target_script)
    if src_base is None or not text:
        return None
    counts = brahmic_script_counts(text)
    source_script = max(counts, key=counts.get)
    if counts[source_script] == 0 or source_script == target_script:
        return None
    source_base = _BRAHMIC_SCRIPT_BASES[source_script]
    delta = src_base - source_base
    remapped: List[str] = []
    changed = 0
    for ch in text:
        cp = ord(ch)
        if source_base <= cp <= source_base + 0x7F:
            mapped_cp = cp + delta
            if mapped_cp > src_base + 0x7F:
                return None
            mapped = chr(mapped_cp)
            if unicodedata.category(mapped) in ("Cn", "Co", "Cs"):
                return None
            remapped.append(mapped)
            changed += 1
        else:
            remapped.append(ch)
    if changed == 0:
        return None
    return "".join(remapped)


def _repair_indic_script_collapse(
    candidate: str, language: Optional[str], audio_duration_s: Optional[float]
) -> Optional[str]:
    """Transliterate a wrong-script Indic transcript into the hinted script."""
    if not language or str(language).strip().upper() == "AUTO":
        return None
    base = normalize_language_code(language).split("-")[0].lower()
    target_scripts = [
        script
        for script in _LANG_SCRIPT.get(base, ())
        if script in _BRAHMIC_SCRIPT_BASES
    ]
    for target_script in target_scripts:
        converted = transliterate_brahmic_script(candidate, target_script)
        if not converted:
            continue
        validated, _reason = validate_auto_transcript(
            converted, language, audio_duration_s
        )
        if validated:
            return validated
    return None


def _transcript_unit_count(cleaned: str) -> Tuple[int, bool]:
    """Return (unit_count, is_char_based) using the same metric as validation."""
    char_based_units = _count_script_chars(cleaned, _CHAR_BASED_SCRIPTS)
    if char_based_units > 0 and " " not in cleaned:
        return char_based_units, True
    tokens = [t.strip(".,!?;:\"'()[]{}") for t in cleaned.split()]
    tokens = [t for t in tokens if t]
    return len(tokens), False


def _min_transcript_units(audio_duration_s: float, char_based: bool) -> int:
    # Character-based scripts (CJK/Thai) have no word spaces; everything else
    # is word-based. Require plausible pacing for both so a 1-word hallucination
    # on a multi-second clip is always rejected.
    rate = 1.5 if char_based else 0.7
    return max(2, int(audio_duration_s * rate))


def validate_auto_transcript(
    text: Optional[str],
    language: Optional[str],
    audio_duration_s: Optional[float] = None,
) -> Tuple[Optional[str], Optional[str]]:
    """Screen Whisper guesses before they poison voice-clone conditioning.

    Returns ``(cleaned_text, None)`` when acceptable, or ``(None, reason)`` when
    the auto-transcription is empty, repetitive, hallucinated, too short for the
    audio duration, or written in the wrong script for the requested language.
    """
    cleaned = strip_script_markup(text)
    if not cleaned:
        return None, "transcript was empty"
    if "\ufffd" in cleaned:
        return None, "transcript contained replacement characters"
    low = cleaned.lower().strip()
    if _HALLUCINATION_PREFIX_RE.search(low):
        return None, "transcript matched a known Whisper hallucination pattern"
    if re.fullmatch(r"[\W_]+", cleaned, flags=re.UNICODE):
        return None, "transcript contained no words"

    tokens = [t.strip(".,!?;:\"'()[]{}") for t in cleaned.split()]
    tokens = [t for t in tokens if t]
    if not tokens and _count_script_chars(cleaned, _CHAR_BASED_SCRIPTS) == 0:
        return None, "transcript contained no words"

    if _GLUED_LOOP_RE.search(low) or _SINGLE_CHAR_LOOP_RE.search(cleaned):
        return None, "transcript contained a repeated-substring loop"

    if len(tokens) >= 6:
        unique_ratio = len({t.lower() for t in tokens}) / float(len(tokens))
        if unique_ratio < 0.35:
            return None, "transcript was overly repetitive"
        max_run = 1
        run = 1
        for prev_tok, cur_tok in zip(tokens, tokens[1:]):
            if cur_tok.lower() == prev_tok.lower():
                run += 1
                max_run = max(max_run, run)
            else:
                run = 1
        if max_run >= 4:
            return None, "transcript contained a repeated-token loop"

    if audio_duration_s and audio_duration_s >= 1.5:
        unit_count, char_based = _transcript_unit_count(cleaned)
        min_units = _min_transcript_units(audio_duration_s, char_based)
        if unit_count < min_units:
            return (
                None,
                f"transcript too short for {audio_duration_s:.1f}s audio "
                f"({unit_count} < {min_units} expected units)",
            )

    base = ""
    if language and str(language).strip().upper() != "AUTO":
        base = normalize_language_code(language).split("-")[0].lower()
    expected = _LANG_SCRIPT.get(base) if base else None
    if expected:
        matched = _count_script_chars(cleaned, expected)
        total_alpha = sum(1 for ch in cleaned if ch.isalpha())
        if total_alpha >= 3:
            if matched == 0:
                return None, f"script mismatch for language '{base}'"
            if matched / float(total_alpha) < 0.35:
                return None, f"mostly wrong script for language '{base}'"
    return cleaned, None


@_synchronized_asr
def auto_transcribe_reference_detailed(
    wav_path: str,
    language: Optional[str],
    audio_duration_s: Optional[float],
    *,
    allow_language_fallback: bool = True,
) -> Tuple[Optional[str], Optional[str], Optional[str], Optional[float]]:
    """Transcribe + validate a reference clip and return the language observed
    by Whisper on the audio, when detection ran (no language hint).

    ``allow_language_fallback`` retries with auto-detected language when an
    explicit hint is rejected. Reference-audio prep keeps that recovery path,
    while the public ``/transcribe`` endpoint disables it by default so an
    explicit language request is never silently relabelled."""
    has_hint = bool(language and str(language).strip().upper() != "AUTO")
    hints: List[Optional[str]] = [language if has_hint else None]
    if has_hint and allow_language_fallback:
        hints.append(None)
    last_reason: Optional[str] = "transcription unavailable"
    last_language: Optional[str] = None
    last_probability: Optional[float] = None
    for idx, hint in enumerate(hints):
        _clear_last_asr_detection()
        raw = transcribe_reference_audio(
            wav_path, language=hint, release_after=idx == len(hints) - 1
        )
        detected_language, detected_probability = _get_last_asr_detection()
        if detected_language:
            last_language = detected_language
            last_probability = detected_probability
        candidate = strip_script_markup(raw)
        if not candidate:
            error = _get_last_asr_error()
            last_reason = (
                f"transcription failed: {error}"
                if error
                else "transcript was empty"
            )
            continue
        # When no language hint was supplied (AUTO), validate against the
        # language Whisper detected from the audio itself so wrong-script
        # hallucinations are rejected instead of stored as reference text.
        validated, reason = validate_auto_transcript(
            candidate, hint or detected_language, audio_duration_s
        )
        if not validated and hint and reason and "script" in reason:
            repaired = _repair_indic_script_collapse(
                candidate, hint, audio_duration_s
            )
            if repaired:
                validated = repaired
                reason = None
                candidate = repaired
                log.info(
                    "Repaired Whisper Indic script collapse for %s", hint
                )
        if validated:
            if idx < len(hints) - 1:
                # transcribe_reference_audio only auto-releases on the final
                # hint; free the ASR model now that a valid transcript is found.
                _release_implicit_asr()
            return validated, None, detected_language, detected_probability
        last_reason = reason
    return None, last_reason, last_language, last_probability


def auto_transcribe_reference(
    wav_path: str,
    language: Optional[str],
    audio_duration_s: Optional[float],
) -> Tuple[Optional[str], Optional[str]]:
    """Transcribe + validate a reference clip, retrying with auto-detected
    language if the hinted language produces a rejected result (common when
    the reference is English and the requested synthesis language is Indic)."""
    validated, reason, _, _ = auto_transcribe_reference_detailed(
        wav_path, language, audio_duration_s
    )
    return validated, reason


_ML_CHILLU_CARRIER_MAP: Dict[str, str] = {
    "ഒന്ന്": "ഒന്നു",
    "രണ്ട്": "രണ്ടു",
    "മൂന്ന്": "മൂന്നു",
    "നാല്": "നാലു",
    "അഞ്ച്": "അഞ്ചു",
    "ആറ്": "ആറു",
    "ഏഴ്": "ഏഴു",
}
_ML_CHILLU_CARRIER_RE = re.compile(
    r"(?<![\u0D00-\u0D7F])("
    + "|".join(re.escape(k) for k in _ML_CHILLU_CARRIER_MAP)
    + r")(?![\u0D00-\u0D7F])"
)
_SPACED_DASH_RE = re.compile(r"\s*[—–]+\s*")


def prepare_indic_narration_text(text: str, language: Optional[str] = None) -> str:
    """Clean em/en dashes for clause phrasing and add Malayalam chillu vowel carriers for neural TTS."""
    if not text:
        return text
    cleaned = _SPACED_DASH_RE.sub(", ", text)
    base_lang = normalize_language_code(language).split("-")[0].lower() if language else ""
    has_ml_script = any("\u0d00" <= ch <= "\u0d7f" for ch in cleaned)
    if base_lang == "ml" or has_ml_script:
        cleaned = _ML_CHILLU_CARRIER_RE.sub(lambda m: _ML_CHILLU_CARRIER_MAP[m.group(1)], cleaned)
    cleaned = re.sub(r"\s+,", ",", cleaned)
    cleaned = re.sub(r",\s*,+", ", ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _configure_runtime_resources() -> int:
    """Cap CPU threads near physical cores so PyTorch OpenMP does not thrash desktop hosts."""
    raw = os.environ.get("VOXFORGE_CPU_THREADS", "").strip()
    logical = os.cpu_count() or 4
    if raw.isdigit() and int(raw) > 0:
        threads = int(raw)
    elif logical >= 6:
        threads = min(8, max(2, logical // 2))
    else:
        threads = max(1, logical)

    os.environ.setdefault("OMP_NUM_THREADS", str(threads))
    os.environ.setdefault("MKL_NUM_THREADS", str(threads))
    if "torch" in sys.modules:
        try:
            sys.modules["torch"].set_num_threads(threads)
        except Exception as exc:
            log.debug("Could not apply torch.set_num_threads(%s): %s", threads, exc)
    return threads


def _cleanup_vram_if_tight(force: bool = False) -> None:
    """Release temporary CUDA cache blocks on <=4.5 GB VRAM GPUs to avoid long-text OOM."""
    if "torch" not in sys.modules:
        return
    t = sys.modules["torch"]
    try:
        if not t.cuda.is_available():
            return
        vram_mib = int(t.cuda.get_device_properties(0).total_memory // (1024 * 1024))
        if force or vram_mib <= 4608:
            t.cuda.empty_cache()
    except Exception as exc:
        log.debug("Skipped CUDA cache cleanup: %s", exc)


def detect_device() -> str:
    override = os.environ.get("VOXFORGE_SIDECAR_DEVICE", "").strip().lower()
    if override:
        return override
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
    except ImportError:
        pass
    return "cpu"


def _current_device() -> str:
    """Device actually hosting the active backend (may be CPU after a CUDA fallback)."""
    return ACTIVE_DEVICE or detect_device()


def _body_bool(body: Dict[str, Any], key: str, default: bool) -> bool:
    """Read an optional JSON boolean, treating explicit null as the default."""
    value = body.get(key, default)
    if value is None:
        return bool(default)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def _default_num_steps() -> int:
    raw = os.environ.get("VOXFORGE_OMNIVOICE_STEPS", "").strip()
    if raw:
        try:
            parsed = int(raw)
            if parsed > 0:
                return max(4, min(64, parsed))
        except ValueError:
            log.warning("Ignoring invalid VOXFORGE_OMNIVOICE_STEPS=%r", raw)
    # Upstream OmniVoiceGenerationConfig defaults to 32 refinement steps; fewer
    # steps (especially 16 on CPU) produce unstable/garbled diffusion output.
    return DEFAULT_OMNIVOICE_STEPS


def _pinned_revision(env_name: str, default_sha: str) -> str:
    """Resolve an explicit env override or the pinned upstream commit SHA."""
    return os.environ.get(env_name, "").strip() or default_sha


def _is_local_model_path(repo_id: str) -> bool:
    candidate = os.path.expanduser(str(repo_id or "").strip())
    return bool(candidate) and os.path.exists(candidate)


def _pass_supported_kwargs(fn: Any, kwargs: Dict[str, Any], label: str) -> Dict[str, Any]:
    """Filter optional kwargs (like `revision`) to those accepted by `fn`.

    Some third-party loaders do not forward a Hugging Face `revision` argument.
    Dropping an unsupported pin is logged loudly instead of failing startup, so
    a library upgrade cannot break the default engine while still surfacing the
    unpinned download in logs.
    """
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return dict(kwargs)
    params = sig.parameters
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return dict(kwargs)
    supported = {k: v for k, v in kwargs.items() if k in params}
    dropped = sorted(set(kwargs) - set(supported))
    if dropped:
        log.warning(
            "%s loader does not accept %s; downloading without a pinned revision",
            label,
            ", ".join(dropped),
        )
    return supported


def _indicf5_remote_code_allowed() -> bool:
    """Explicit opt-in for the unverified IndicF5 mirror runtime.

    VoxForge no longer executes repository remote code, but the mirror weights
    remain unverified and opt-in only. The historical environment variable name
    is kept for compatibility with existing installations and documentation.
    """
    raw = os.environ.get("VOXFORGE_ALLOW_INDICF5_REMOTE_CODE", "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _is_cloning_capable(backend: Optional[str]) -> bool:
    if backend == "pocket":
        return bool(_POCKET_CLONING)
    return bool(backend) and backend in _CLONING_CAPABLE_BACKENDS


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _available_backends() -> Dict[str, bool]:
    available = {
        name: _module_available(mod)
        for name, mod in (
            ("omnivoice", "omnivoice"),
            ("chatterbox", "chatterbox"),
            ("cosyvoice", "cosyvoice"),
            ("f5tts", "f5_tts"),
            ("kokoro", "kokoro"),
            ("kitten", "kittenml"),
            ("canto", "canto_tts"),
            ("pocket", "pocket_tts"),
            ("voxcpm", "voxcpm"),
            ("qwen3_tts", "qwen_tts"),
            ("whisper", "whisper"),
            ("faster_whisper", "faster_whisper"),
            ("demucs", "demucs"),
        )
    }
    # IndicF5 uses the sidecar-owned inline runtime over pinned data files, so
    # it needs only the lightweight offline inference dependencies (no
    # transformers remote code or f5_tts package) and remains opt-in.
    available["indicf5"] = (
        all(_module_available(mod) for mod in _INDICF5_RUNTIME_MODULES)
        and _indicf5_remote_code_allowed()
    )
    return available


def _get_last_meta() -> Dict[str, Any]:
    return _LAST_SYNTH_META


def _meta_warn(message: str) -> None:
    msg = str(message)
    warnings = _LAST_SYNTH_META.setdefault("warnings", [])
    if msg not in warnings:
        warnings.append(msg)
    log.warning("%s", msg)


def _malayalam_asr_health() -> Dict[str, Any]:
    """Read-only status of the fine-tuned Malayalam ASR cache for /health."""
    spec = _malayalam_asr_model_spec()
    path = Path(spec).expanduser()
    cache_dir = path if path.is_dir() else _asr_cache_root() / _safe_model_dir_name(spec)
    model_cached = bool(cache_dir.is_dir() and _has_ct2_whisper_model(cache_dir))
    package_available = _module_available("faster_whisper")
    return {
        "malayalam_asr_model": _malayalam_asr_model_label(),
        "malayalam_asr_ready": bool(model_cached and package_available),
        "malayalam_asr_model_cached": model_cached,
        "faster_whisper_available": package_available,
        "malayalam_asr_downloading": _asr_ml_download_lock.locked(),
        "malayalam_asr_error": _asr_ml_download_error,
    }


def _health_payload() -> Dict[str, Any]:
    device = _current_device()
    requested_device = detect_device()
    cuda_ready = False
    torch_ver = None
    device_name = None
    vram_total_mb = None
    vram_free_mb = None
    if "torch" in sys.modules:
        _t = sys.modules["torch"]
        torch_ver = getattr(_t, "__version__", None)
        try:
            cuda_ready = bool(_t.cuda.is_available())
            if cuda_ready:
                props = _t.cuda.get_device_properties(0)
                vram_total_mb = int(props.total_memory // (1024 * 1024))
                free_bytes, _ = _t.cuda.mem_get_info(0)
                vram_free_mb = int(free_bytes // (1024 * 1024))
                if device == "cuda":
                    device_name = _t.cuda.get_device_name(0)
        except Exception:
            cuda_ready = False
    if device_name is None:
        if device == "cuda":
            device_name = "CUDA GPU unavailable" if not cuda_ready else "CUDA GPU"
        elif device == "mps":
            device_name = "Apple Silicon GPU (MPS)"
        elif device == "cpu":
            cpu_threads = os.cpu_count() or 1
            device_name = (
                f"CPU fallback ({cpu_threads} threads)"
                if _DEVICE_FALLBACK_REASON
                else f"{cpu_threads} CPU threads"
            )
        else:
            device_name = str(device)

    ready = bool(ACTIVE_BACKEND)
    backend_id = ACTIVE_BACKEND or "none"
    return {
        "status": "ok" if ready else "unavailable",
        "ready": ready,
        "backend": backend_id,
        "cloning_capable": _is_cloning_capable(ACTIVE_BACKEND),
        "device": device,
        "device_requested": requested_device,
        "device_fallback": bool(_DEVICE_FALLBACK_REASON),
        "device_fallback_reason": _DEVICE_FALLBACK_REASON,
        "error": None if ready else (_LOAD_ERROR or "No neural TTS backend loaded"),
        "cuda_available": cuda_ready,
        "torch_version": torch_ver,
        "python_executable": sys.executable,
        "script_hash": _SCRIPT_HASH,
        "device_name": device_name,
        "vram_total_mb": vram_total_mb,
        "vram_free_mb": vram_free_mb,
        "cpu_threads": _configure_runtime_resources(),
        "available_backends": _available_backends(),
        **_malayalam_asr_health(),
        "languages_supported": (
            646
            if ACTIVE_BACKEND == "omnivoice"
            else 11
            if ACTIVE_BACKEND == "indicf5"
            else len(load_languages_catalog())
        ),
        "precision_supported": [16, 24, 32],
        "mastering_available": True,
        "num_step_default": _default_num_steps(),
    }


def _set_deterministic_seed(seed: Optional[int]) -> None:
    if seed is None:
        return
    try:
        s = int(seed)
    except (TypeError, ValueError):
        return
    s32 = s % (2**32)
    random.seed(s32)
    np.random.seed(s32)
    try:
        import torch

        # Keep the seed within PyTorch's signed 64-bit range even if a caller
        # supplies a full u64 value.
        torch.manual_seed(s32)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(s32)
    except ImportError:
        pass


@_synchronized_asr
def _load_whisper_asr(model_size: Optional[str] = None, local_files_only: bool = False):
    """Lazy load faster-whisper or standard whisper for automatic reference audio transcription."""
    global _asr_model, _asr_model_size
    desired = (
        os.environ.get("VOXFORGE_WHISPER_MODEL", "").strip()
        or model_size
        or "base"
    )
    if _asr_model is not None and _asr_model_size == desired:
        return _asr_model
    if _asr_model is not None and _asr_model_size != desired:
        _release_implicit_asr()

    device = _current_device()
    try:
        from faster_whisper import WhisperModel

        compute_type = "float16" if device == "cuda" else "int8"
        whisper_repo = desired if "/" in desired else f"Systran/faster-whisper-{desired}"
        whisper_target = desired
        if not Path(desired).expanduser().is_dir():
            resolved_asr = _materialize_hf_snapshot_without_symlinks(whisper_repo)
            if resolved_asr:
                whisper_target = resolved_asr
        log.info(
            "Loading faster-whisper (%s) on %s (%s) for reference audio ASR...",
            desired,
            device,
            compute_type,
        )
        try:
            loaded_asr = WhisperModel(
                whisper_target,
                device=device,
                compute_type=compute_type,
                local_files_only=local_files_only,
            )
        except Exception as asr_exc:
            if (
                whisper_target == desired
                and not Path(desired).expanduser().is_dir()
                and (
                    _is_untrusted_mount_point_error(asr_exc)
                    or "model.bin" in str(asr_exc).lower()
                )
            ):
                resolved_asr = _materialize_hf_snapshot_without_symlinks(whisper_repo)
                if resolved_asr:
                    loaded_asr = WhisperModel(
                        resolved_asr,
                        device=device,
                        compute_type=compute_type,
                        local_files_only=True,
                    )
                else:
                    raise
            else:
                raise
        _asr_model = ("faster_whisper", loaded_asr)
        _asr_model_size = desired
        log.info("faster-whisper ASR (%s) loaded successfully", desired)
        return _asr_model
    except Exception as exc:
        log.debug("faster-whisper unavailable (%s), trying openai-whisper...", exc)

    whisper_cache = Path.home() / ".cache" / "whisper" / f"{desired}.pt"
    if local_files_only and not whisper_cache.is_file():
        return None

    try:
        import whisper
    except Exception as exc:
        log.warning("No local Whisper ASR available (%s)", exc)
        return None

    load_devices = [device] if device == "cpu" else [device, "cpu"]
    for load_dev in load_devices:
        try:
            log.info("Loading openai-whisper (%s) on %s for reference audio ASR...", desired, load_dev)
            _asr_model = ("whisper", whisper.load_model(desired, device=load_dev))
            _asr_model_size = desired
            log.info("openai-whisper ASR (%s) loaded successfully on %s", desired, load_dev)
            return _asr_model
        except Exception as exc:
            log.warning("openai-whisper (%s) failed to load on %s: %s", desired, load_dev, exc)
    return None


def _asr_cache_root() -> Path:
    override = os.environ.get("VOXFORGE_ASR_CACHE_DIR", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "VoxForge" / "cache" / "asr"
    return Path.home() / ".cache" / "voxforge" / "asr"


def _malayalam_asr_model_spec() -> str:
    return (
        os.environ.get("VOXFORGE_MALAYALAM_ASR_MODEL", "").strip()
        or DEFAULT_MALAYALAM_ASR_MODEL
    )


def _safe_model_dir_name(spec: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", spec.strip())
    return cleaned.strip("._") or "malayalam_asr"


def _has_ct2_whisper_model(model_dir: Path) -> bool:
    return (
        model_dir.is_dir()
        and (model_dir / "model.bin").is_file()
        and (model_dir / "tokenizer.json").is_file()
    )


def _find_cached_whisper_tokenizer() -> Optional[Path]:
    env_tok = os.environ.get("VOXFORGE_WHISPER_TOKENIZER", "").strip()
    if env_tok:
        candidate = Path(env_tok)
        if candidate.is_file():
            return candidate
    for hub in _hf_cache_roots():
        try:
            if not hub.is_dir():
                continue
        except OSError:
            continue
        for repo in sorted(hub.glob("models--Systran--faster-whisper-*")):
            snapshots = repo / "snapshots"
            try:
                if not snapshots.is_dir():
                    continue
            except OSError:
                continue
            for snapshot in snapshots.iterdir():
                hit = _probe_cached_snapshot_file(hub, repo.name, snapshot.name, "tokenizer.json")
                if hit is not None:
                    return hit
    # Local development/model directories checked only when explicitly configured.
    for raw in (
        os.environ.get("VOXFORGE_WHISPER_BASE_DIR", "").strip(),
        os.environ.get("VOXFORGE_WHISPER_MODEL_DIR", "").strip(),
    ):
        if raw:
            candidate = Path(raw) / "tokenizer.json"
            if candidate.is_file():
                return candidate
    return None


def _ensure_whisper_tokenizer_files(model_dir: Path, local_files_only: bool) -> bool:
    """Guarantee a CTranslate2 Whisper model dir has tokenizer.json.

    Fine-tuned community repos (e.g. vegam-whisper-medium-ml-int8) ship only
    config.json/model.bin/vocabulary.txt. faster-whisper needs tokenizer.json,
    which is identical across multilingual Whisper checkpoints, so copy it from
    any cached faster-whisper snapshot or fetch the tiny file as fallback.
    """
    tokenizer = model_dir / "tokenizer.json"
    if tokenizer.is_file():
        return True
    try:
        model_dir.mkdir(parents=True, exist_ok=True)
        cached = _find_cached_whisper_tokenizer()
        if cached is not None:
            shutil.copyfile(cached, tokenizer)
            pre_src = cached.parent / "preprocessor_config.json"
            pre_dst = model_dir / "preprocessor_config.json"
            if pre_src.is_file() and not pre_dst.exists():
                shutil.copyfile(pre_src, pre_dst)
            log.info("Materialized Whisper tokenizer for %s from %s", model_dir, cached)
            return True
        if local_files_only:
            return False
        try:
            from huggingface_hub import hf_hub_download
        except Exception as exc:
            log.warning("Cannot fetch Whisper tokenizer fallback: %s", exc)
            return False
        tokenizer_revision = _pinned_revision(
            "VOXFORGE_WHISPER_REVISION", PINNED_WHISPER_BASE_REVISION
        )
        downloaded = hf_hub_download(
            "Systran/faster-whisper-base", "tokenizer.json", revision=tokenizer_revision
        )
        downloaded = _resolve_downloaded_hf_path(
            downloaded, "Systran/faster-whisper-base", tokenizer_revision, "tokenizer.json"
        )
        shutil.copyfile(downloaded, tokenizer)
        try:
            pre = hf_hub_download(
                "Systran/faster-whisper-base",
                "preprocessor_config.json",
                revision=tokenizer_revision,
            )
            pre = _resolve_downloaded_hf_path(
                pre,
                "Systran/faster-whisper-base",
                tokenizer_revision,
                "preprocessor_config.json",
            )
            shutil.copyfile(pre, model_dir / "preprocessor_config.json")
        except Exception as exc:
            log.debug("Could not copy Whisper preprocessor_config.json: %s", exc)
        log.info("Fetched Whisper tokenizer fallback into %s", model_dir)
        return True
    except Exception as exc:
        log.warning("Could not materialize Whisper tokenizer in %s: %s", model_dir, exc)
        return False


def _materialize_malayalam_asr_dir(
    spec: str, local_files_only: bool = False
) -> Optional[Path]:
    global _asr_ml_download_error
    path = Path(spec).expanduser()
    if path.is_dir():
        if (path / "model.bin").is_file():
            if _ensure_whisper_tokenizer_files(path, local_files_only):
                return path
        log.warning(
            "Malayalam ASR model directory %s is missing model.bin/tokenizer.json",
            path,
        )
        return None

    cache_dir = _asr_cache_root() / _safe_model_dir_name(spec)
    if _has_ct2_whisper_model(cache_dir):
        return cache_dir
    if (cache_dir / "model.bin").is_file() and _ensure_whisper_tokenizer_files(
        cache_dir, local_files_only
    ):
        return cache_dir
    if local_files_only:
        return None
    disable = os.environ.get("VOXFORGE_ASR_DISABLE_DOWNLOAD", "").strip().lower()
    if disable in ("1", "true", "yes"):
        log.warning("Malayalam ASR model download disabled via VOXFORGE_ASR_DISABLE_DOWNLOAD")
        return None
    try:
        from huggingface_hub import snapshot_download
    except Exception as exc:
        log.warning("huggingface_hub unavailable; cannot download Malayalam ASR model: %s", exc)
        _asr_ml_download_error = f"huggingface_hub unavailable: {exc}"
        return None
    # Non-blocking: never hold an HTTP request for a ~785 MB model download.
    # A background prefetch (or a later request) completes the transfer; while
    # it runs the caller falls back with an explicit "still downloading" reason.
    if not _asr_ml_download_lock.acquire(blocking=False):
        log.info(
            "Malayalam ASR model %s is already downloading in the background; skipping wait",
            spec,
        )
        return None
    try:
        if _has_ct2_whisper_model(cache_dir):
            return cache_dir
        if (cache_dir / "model.bin").is_file() and _ensure_whisper_tokenizer_files(
            cache_dir, False
        ):
            return cache_dir
        cache_dir.mkdir(parents=True, exist_ok=True)
        log.info(
            "Downloading Malayalam ASR model %s into %s (one-time, ~785 MB)...",
            spec,
            cache_dir,
        )
        snapshot_download(
            repo_id=spec,
            local_dir=str(cache_dir),
            local_files_only=False,
            allow_patterns=["*.json", "*.txt", "*.bin", "*.model"],
        )
        if not (cache_dir / "model.bin").is_file():
            _asr_ml_download_error = "downloaded model is missing model.bin"
            log.warning("Downloaded Malayalam ASR model %s but model.bin is missing", spec)
            return None
        if not _ensure_whisper_tokenizer_files(cache_dir, False):
            _asr_ml_download_error = "downloaded model has no usable tokenizer.json"
            log.warning("Malayalam ASR model %s has no usable tokenizer.json", spec)
            return None
        _asr_ml_download_error = None
        return cache_dir
    except Exception as exc:
        _asr_ml_download_error = str(exc)
        log.warning("Failed to download Malayalam ASR model %s: %s", spec, exc)
        return None
    finally:
        _asr_ml_download_lock.release()


@_synchronized_asr
def _load_malayalam_asr(local_files_only: bool = False):
    """Lazy load the fine-tuned Malayalam Whisper CT2 model."""
    global _asr_ml_model, _asr_ml_model_spec
    spec = _malayalam_asr_model_spec()
    if _asr_ml_model is not None and _asr_ml_model_spec == spec:
        return _asr_ml_model
    if _asr_ml_model is not None:
        _asr_ml_model = None
        _asr_ml_model_spec = None
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        log.debug("faster-whisper unavailable for Malayalam ASR: %s", exc)
        return None
    model_dir = _materialize_malayalam_asr_dir(spec, local_files_only=local_files_only)
    if model_dir is None:
        return None
    device = _current_device()
    load_devices = [device] if device == "cpu" else [device, "cpu"]
    compute_types = ("float16", "int8") if device == "cuda" else ("int8",)
    for load_dev in load_devices:
        for compute_type in compute_types:
            try:
                log.info(
                    "Loading Malayalam ASR model (%s) on %s (%s)...",
                    model_dir,
                    load_dev,
                    compute_type,
                )
                model = WhisperModel(
                    str(model_dir),
                    device=load_dev,
                    compute_type=compute_type,
                    local_files_only=True,
                )
                _asr_ml_model = model
                _asr_ml_model_spec = spec
                log.info("Malayalam ASR model loaded: %s", spec)
                return model
            except Exception as exc:
                log.warning(
                    "Malayalam ASR model failed to load on %s (%s): %s",
                    load_dev,
                    compute_type,
                    exc,
                )
    return None


def _malayalam_asr_model_label() -> str:
    spec = _malayalam_asr_model_spec()
    path = Path(spec)
    return path.name if path.is_dir() else spec


def _malayalam_asr_unavailable_reason() -> str:
    if _asr_ml_download_lock.locked():
        return (
            "Malayalam ASR model is still downloading in the background "
            f"({_malayalam_asr_model_label()}, one-time ~785 MB); retry after it completes"
        )
    if _asr_ml_download_error:
        return f"Malayalam ASR model unavailable: {_asr_ml_download_error}"
    if not _module_available("faster_whisper"):
        return (
            "faster-whisper package is not installed in the neural sidecar runtime; "
            "install it from Runtime Setup (or `pip install faster-whisper`) to enable "
            "Malayalam auto-transcription"
        )
    return (
        "Malayalam ASR model unavailable; set VOXFORGE_MALAYALAM_ASR_MODEL to a local "
        "CTranslate2 directory or allow the one-time download"
    )


def _transcript_cache_asr_tag(language: Optional[str]) -> str:
    """Identify which ASR backend produced a cached auto-transcript."""
    base = ""
    if language and str(language).strip().upper() != "AUTO":
        base = normalize_language_code(language).split("-")[0].lower()
    if base == "ml":
        return f"ml:{_malayalam_asr_model_label()}:{ASR_TRANSCRIPT_CACHE_SCHEMA}"
    override = os.environ.get("VOXFORGE_WHISPER_MODEL", "").strip()
    return f"general:{override or 'small-unless-cached'}:{ASR_TRANSCRIPT_CACHE_SCHEMA}"


def _prefetch_general_asr_async() -> None:
    """Warm the general faster-whisper cache used for AUTO language detection."""
    if os.environ.get("VOXFORGE_WHISPER_MODEL", "").strip():
        return
    if not _module_available("faster_whisper"):
        return

    def _worker() -> None:
        try:
            from huggingface_hub import snapshot_download

            rev = _pinned_revision(
                "VOXFORGE_WHISPER_REVISION", PINNED_WHISPER_BASE_REVISION
            )
            snapshot_download(
                repo_id="Systran/faster-whisper-base",
                revision=rev,
                local_files_only=False,
                allow_patterns=["*.json", "*.txt", "*.bin"],
            )
            _materialize_hf_snapshot_without_symlinks("Systran/faster-whisper-base", rev)
            log.info("General faster-whisper base prefetch complete")
        except Exception as exc:
            log.warning("General faster-whisper base prefetch failed: %s", exc)

    try:
        threading.Thread(
            target=_worker, name="voxforge-base-asr-prefetch", daemon=True
        ).start()
    except Exception as exc:
        log.warning("Could not start general ASR prefetch thread: %s", exc)


def _prefetch_malayalam_asr_async() -> None:
    """Warm the Malayalam ASR cache in the background so first cloning is fast.

    Opt out with VOXFORGE_ASR_DISABLE_DOWNLOAD=1 (or configure a local model
    path via VOXFORGE_MALAYALAM_ASR_MODEL).
    """
    disable = os.environ.get("VOXFORGE_ASR_DISABLE_DOWNLOAD", "").strip().lower()
    if disable in ("1", "true", "yes"):
        return
    if not _module_available("faster_whisper"):
        return
    spec = _malayalam_asr_model_spec()
    local_spec_dir = Path(spec).expanduser().is_dir()
    if not local_spec_dir:
        _prefetch_general_asr_async()
    if local_spec_dir:
        return
    cache_dir = _asr_cache_root() / _safe_model_dir_name(spec)
    if _has_ct2_whisper_model(cache_dir):
        return

    def _worker() -> None:
        try:
            resolved = _materialize_malayalam_asr_dir(spec, local_files_only=False)
            if resolved is not None:
                log.info("Malayalam ASR model prefetch complete: %s", resolved)
        except Exception as exc:
            log.warning("Malayalam ASR background prefetch failed: %s", exc)

    try:
        threading.Thread(
            target=_worker, name="voxforge-ml-asr-prefetch", daemon=True
        ).start()
    except Exception as exc:
        log.warning("Could not start Malayalam ASR prefetch thread: %s", exc)


def _resample_for_asr(samples: np.ndarray, sr: int, target_sr: int = ASR_SAMPLE_RATE) -> np.ndarray:
    x = np.asarray(samples, dtype=np.float32)
    if x.size == 0 or sr <= 0 or sr == target_sr:
        return x
    try:
        from scipy.signal import resample_poly

        divisor = math.gcd(int(target_sr), int(sr))
        return resample_poly(x, target_sr // divisor, sr // divisor).astype(np.float32)
    except Exception:
        duration = x.size / float(sr)
        n_out = max(1, int(round(duration * target_sr)))
        if x.size == 1:
            return np.full(n_out, x[0], dtype=np.float32)
        x_old = np.linspace(0.0, duration, num=x.size, endpoint=False, dtype=np.float64)
        x_new = np.linspace(0.0, duration, num=n_out, endpoint=False, dtype=np.float64)
        return np.interp(x_new, x_old, x.astype(np.float64)).astype(np.float32)


def _decode_wav_to_asr_audio(wav_path: str) -> Optional[np.ndarray]:
    try:
        raw = Path(wav_path).read_bytes()
    except Exception:
        return None
    decoded = _decode_wav_bytes(raw)
    if decoded is None:
        return None
    samples, sr = decoded
    if samples.size == 0 or sr <= 0:
        return None
    return _resample_for_asr(samples, sr, ASR_SAMPLE_RATE)


def _plan_asr_chunks(
    x: np.ndarray,
    sr: int = ASR_SAMPLE_RATE,
) -> List[Tuple[int, int]]:
    """Silence-aware reference chunking (20ms RMS islands, pause-boundary splits).

    Whisper's 448-token decode budget truncates long multilingual clips. Splitting
    on pauses yields complete sentences and avoids leading/trailing silence loops.
    """
    max_s = ASR_CHUNK_MAX_SECONDS
    min_s = ASR_CHUNK_MIN_SECONDS
    gap_s = ASR_CHUNK_GAP_SECONDS
    frame_len = int(0.02 * sr)
    n = len(x) // frame_len if frame_len > 0 else 0
    if n <= 0:
        return [(0, len(x))]
    frames = np.sqrt(np.mean(x[: n * frame_len].reshape(n, frame_len) ** 2, axis=1))
    floor = float(np.percentile(frames, 15))
    peak = float(np.percentile(frames, 95))
    # A clip with mostly continuous speech can have a "15th percentile" that
    # is itself speech energy; cap the noise-floor term below half the speech
    # peak so the threshold can never classify every frame as silence.
    floor_term = min(floor * 3.0, max(peak * 0.5, 0.006))
    thr = max(0.006, peak * 0.06, floor_term)
    voiced = frames >= thr
    islands: List[List[int]] = []
    start: Optional[int] = None
    for i, is_voiced in enumerate(voiced):
        if is_voiced and start is None:
            start = i
        elif not is_voiced and start is not None:
            islands.append([start, i])
            start = None
    if start is not None:
        islands.append([start, n])
    merged: List[List[int]] = []
    for s, e in islands:
        if merged and (s - merged[-1][1]) * 0.02 < 0.20:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    if not merged:
        return [(0, len(x))]
    chunks: List[Tuple[int, int]] = []
    cur_s, cur_e = merged[0]
    for s, e in merged[1:]:
        gap = (s - cur_e) * 0.02
        span = (e - cur_s) * 0.02
        if span <= max_s and not (gap >= gap_s and (cur_e - cur_s) * 0.02 >= min_s):
            cur_e = e
        else:
            chunks.append((cur_s, cur_e))
            cur_s, cur_e = s, e
    chunks.append((cur_s, cur_e))

    split_frames: List[Tuple[int, int]] = []
    for s, e in chunks:
        if (e - s) * 0.02 <= max_s:
            split_frames.append((s, e))
            continue
        cs = s
        while (e - cs) * 0.02 > max_s:
            limit = cs + int(max_s / 0.02)
            lo = cs + int(min_s / 0.02)
            hi = min(e, limit)
            if hi <= lo:
                hi = limit
            segment = frames[lo:hi]
            k = lo + int(np.argmin(segment)) if segment.size else hi
            split_frames.append((cs, k))
            cs = k
        split_frames.append((cs, e))

    result: List[Tuple[int, int]] = []
    for s, e in split_frames:
        ss = max(
            0,
            int((s * 0.02 - ASR_CHUNK_LEADING_TRIM_SECONDS) * sr),
        )
        ee = min(
            len(x),
            int((e * 0.02 + ASR_CHUNK_TRAILING_PAD_SECONDS) * sr),
        )
        if ee > ss:
            result.append((ss, ee))
    return result or [(0, len(x))]


def _call_faster_detect_language(model: Any, audio_16k: np.ndarray) -> Any:
    detect = getattr(model, "detect_language", None)
    if not callable(detect):
        return None
    try:
        return detect(audio=audio_16k)
    except TypeError:
        return detect(audio_16k)


def _parse_faster_detection_result(det: Any) -> Tuple[Optional[str], Optional[float]]:
    if isinstance(det, str):
        cleaned = det.strip().lower()
        return (cleaned or None), None
    if isinstance(det, (tuple, list)) and det:
        raw_lang = det[0]
        language = raw_lang.strip().lower() if isinstance(raw_lang, str) and raw_lang.strip() else None
        probability: Optional[float] = None
        if len(det) > 1 and det[1] is not None:
            try:
                parsed = float(det[1])
                if math.isfinite(parsed):
                    probability = max(0.0, min(1.0, parsed))
            except (TypeError, ValueError):
                probability = None
        return language, probability
    return None, None


def _collect_segments(segments: Any, offset_s: float = 0.0) -> Tuple[str, List[Dict[str, Any]]]:
    text_parts: List[str] = []
    collected: List[Dict[str, Any]] = []
    for seg in segments or []:
        seg_text = str(getattr(seg, "text", "") or "").strip()
        if not seg_text:
            continue
        text_parts.append(seg_text)
        try:
            start = float(getattr(seg, "start", 0.0) or 0.0)
        except (TypeError, ValueError):
            start = 0.0
        try:
            end = float(getattr(seg, "end", start) if getattr(seg, "end", None) is not None else start)
        except (TypeError, ValueError):
            end = start
        if not math.isfinite(start):
            start = 0.0
        if not math.isfinite(end):
            end = start
        start = max(0.0, start)
        collected.append(
            {
                "start": round(offset_s + start, 3),
                "end": round(offset_s + max(start, end), 3),
                "text": seg_text,
            }
        )
    return " ".join(text_parts).strip(), collected


def _transcribe_malayalam_chunked(
    model: Any,
    audio_16k: np.ndarray,
    sr: int = ASR_SAMPLE_RATE,
) -> Tuple[str, List[Dict[str, Any]]]:
    all_parts: List[str] = []
    all_segments: List[Dict[str, Any]] = []
    for chunk_start, chunk_end in _plan_asr_chunks(audio_16k, sr):
        chunk = audio_16k[chunk_start:chunk_end]
        if chunk.size < int(sr * 0.15):
            continue
        segments, _info = model.transcribe(
            chunk,
            language="ml",
            beam_size=3,
            without_timestamps=True,
            condition_on_previous_text=False,
            vad_filter=False,
            temperature=0.0,
        )
        text, collected = _collect_segments(segments, offset_s=chunk_start / float(sr))
        if text:
            all_parts.append(text)
        all_segments.extend(collected)
    return " ".join(all_parts).strip(), all_segments


@_synchronized_asr
def _release_implicit_asr() -> None:
    """Release lazily loaded ASR models to free GPU/CPU RAM before heavy TTS decoding."""
    global _asr_model, _asr_model_size, _asr_ml_model, _asr_ml_model_spec
    if _asr_model is None and _asr_ml_model is None:
        return
    _asr_model = None
    _asr_model_size = None
    _asr_ml_model = None
    _asr_ml_model_spec = None
    gc.collect()
    _cleanup_vram_if_tight(force=True)


# Per-request Whisper language detection metadata. Thread-local because the
# sidecar serves requests on ThreadingHTTPServer and /transcribe may detect
# while /synthesize uses the ASR model.
_ASR_DETECTION_TLS = threading.local()


def _clear_last_asr_detection() -> None:
    _ASR_DETECTION_TLS.detection = (None, None)
    _ASR_DETECTION_TLS.segments = []
    _ASR_DETECTION_TLS.model = None
    _ASR_DETECTION_TLS.error = None


def _set_last_asr_model(model_size: Optional[str]) -> None:
    _ASR_DETECTION_TLS.model = model_size


def _get_last_asr_model() -> Optional[str]:
    return getattr(_ASR_DETECTION_TLS, "model", None)


def _set_last_asr_error(error: Optional[str]) -> None:
    _ASR_DETECTION_TLS.error = error


def _get_last_asr_error() -> Optional[str]:
    return getattr(_ASR_DETECTION_TLS, "error", None)


def _set_last_asr_segments(segments: Any) -> None:
    cleaned: List[Dict[str, Any]] = []
    if isinstance(segments, list):
        for seg in segments:
            if not isinstance(seg, dict):
                continue
            text = str(seg.get("text") or "").strip()
            if not text:
                continue
            try:
                start = float(seg.get("start", 0.0))
                end = float(seg.get("end", start))
            except (TypeError, ValueError):
                start = 0.0
                end = 0.0
            if not math.isfinite(start):
                start = 0.0
            if not math.isfinite(end):
                end = start
            start = max(0.0, start)
            cleaned.append({"start": start, "end": max(start, end), "text": text})
    _ASR_DETECTION_TLS.segments = cleaned


def _get_last_asr_segments() -> List[Dict[str, Any]]:
    return list(getattr(_ASR_DETECTION_TLS, "segments", []))


def _set_last_asr_detection(
    language: Optional[str], probability: Optional[float]
) -> None:
    normalized = None
    prob = None
    if isinstance(language, str) and language.strip():
        normalized = normalize_language_code(language.strip())
    if probability is not None:
        try:
            prob = float(probability)
        except (TypeError, ValueError):
            prob = None
        if prob is not None and not math.isfinite(prob):
            prob = None
        elif prob is not None:
            prob = max(0.0, min(1.0, prob))
    _ASR_DETECTION_TLS.detection = (normalized, prob)


def _get_last_asr_detection() -> Tuple[Optional[str], Optional[float]]:
    return getattr(_ASR_DETECTION_TLS, "detection", (None, None))


def _openai_transcript_needs_retry(
    text: Optional[str], audio_duration_s: Optional[float]
) -> bool:
    """Flag decodes worth retrying with temperature fallback.

    Covers hard repetition loops as well as outputs that are empty or
    implausibly short for the audio length (a small Whisper model can lock onto
    only the first word at temperature 0, e.g. Arabic clips).
    """
    cleaned = strip_script_markup(text)
    if not cleaned:
        return bool(audio_duration_s and audio_duration_s >= 1.5)
    if contains_degenerate_repetition(cleaned):
        return True
    if audio_duration_s and audio_duration_s >= 1.5:
        units, char_based = _transcript_unit_count(cleaned)
        if units < _min_transcript_units(audio_duration_s, char_based):
            return True
    return False


def _retry_openai_transcript_without_loop(
    model: Any,
    wav_path: str,
    kw: Dict[str, Any],
    original_text: str,
    audio_duration_s: Optional[float] = None,
) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Retry a degenerate or truncated openai-whisper decode with sampling.

    The primary decode stays deterministic (temperature 0 + beam search), but a
    small model can still collapse into a repetition loop or stop after the
    first word on some clips. Sampling at a low fallback temperature usually
    recovers the utterance; if every retry is still bad, return the original
    text so validation rejects it.
    """
    for temperature in (0.2, 0.3, 0.4, 0.5, 0.6):
        retry_kw = dict(kw)
        retry_kw["temperature"] = temperature
        retry_kw["beam_size"] = None
        try:
            res = model.transcribe(wav_path, **retry_kw)
        except Exception as exc:
            log.warning(
                "Whisper fallback retry failed at temperature %.1f: %s",
                temperature,
                exc,
            )
            continue
        if not isinstance(res, dict):
            continue
        text = str(res.get("text", "")).strip()
        if text and not _openai_transcript_needs_retry(text, audio_duration_s):
            log.info(
                "Repaired Whisper decode at temperature %.1f (%s -> %s)",
                temperature,
                original_text[:80],
                text[:120],
            )
            return text, res
    return original_text, None


@_synchronized_asr
def transcribe_reference_audio(
    wav_path: str,
    language: Optional[str] = None,
    release_after: bool = False,
) -> Optional[str]:
    """Transcribe a reference WAV file so zero-shot diffusion has aligned conditioning text."""
    _clear_last_asr_detection()
    requested_base = None
    if language and str(language).strip().upper() != "AUTO":
        requested_base = normalize_language_code(language).split("-")[0].lower()
    lang_hint = _map_whisper_language_code(language)

    # Explicit Malayalam reference always uses the fine-tuned chunked model
    # directly. Loading the general Whisper first would waste a model download
    # and still produce Devanagari/Tamil gibberish for Malayalam audio.
    if requested_base == "ml":
        ml_model = _load_malayalam_asr(local_files_only=True)
        if ml_model is None:
            ml_model = _load_malayalam_asr(local_files_only=False)
        if ml_model is None:
            reason = _malayalam_asr_unavailable_reason()
            log.warning("Malayalam fine-tuned ASR unavailable: %s", reason)
            _set_last_asr_error(reason)
            return None
        _set_last_asr_model(_malayalam_asr_model_label())
        audio_16k = _decode_wav_to_asr_audio(wav_path)
        try:
            if audio_16k is None or audio_16k.size == 0:
                _set_last_asr_error("reference audio could not be decoded for Malayalam ASR")
                return None
            text, collected = _transcribe_malayalam_chunked(
                ml_model, audio_16k, ASR_SAMPLE_RATE
            )
            _set_last_asr_segments(collected)
            return text or None
        except Exception as exc:
            log.warning("Malayalam reference transcription failed: %s", exc)
            _set_last_asr_error(str(exc))
            return None
        finally:
            if release_after:
                _release_implicit_asr()

    asr = None
    override = os.environ.get("VOXFORGE_WHISPER_MODEL", "").strip()
    if override:
        asr = _load_whisper_asr(override)
    else:
        # Whisper small is dramatically more reliable than base on real reference
        # clips; prefer it when cached locally, then fall back to base.
        asr = _load_whisper_asr("small", local_files_only=True)
        if asr is None:
            asr = _load_whisper_asr("base")
    if asr is None:
        return None
    kind, model = asr
    if kind == "faster_whisper":
        _set_last_asr_model(_asr_model_size)
        try:
            detected_lang: Optional[str] = None
            detected_prob: Optional[float] = None
            effective_lang = lang_hint
            needs_detection = lang_hint is None and callable(
                getattr(model, "detect_language", None)
            )
            audio_16k: Optional[np.ndarray] = _decode_wav_to_asr_audio(wav_path)
            if needs_detection and audio_16k is not None and audio_16k.size > 0:
                try:
                    det = _call_faster_detect_language(model, audio_16k)
                    detected_lang, detected_prob = _parse_faster_detection_result(det)
                except Exception as exc:
                    log.debug("faster-whisper language detection failed: %s", exc)
                if detected_lang:
                    _set_last_asr_detection(detected_lang, detected_prob)
                    effective_lang = detected_lang

            is_malayalam = detected_lang == "ml"
            if is_malayalam:
                ml_model = _load_malayalam_asr(local_files_only=True)
                if ml_model is None:
                    ml_model = _load_malayalam_asr(local_files_only=False)
                if ml_model is not None:
                    _set_last_asr_model(_malayalam_asr_model_label())
                    if audio_16k is not None and audio_16k.size > 0:
                        text, collected = _transcribe_malayalam_chunked(
                            ml_model, audio_16k, ASR_SAMPLE_RATE
                        )
                        _set_last_asr_segments(collected)
                        return text or None
                    # WAV could not be decoded for chunking; still use ML model
                    # directly on the path so real callers are never downgraded.
                    segments, _info = ml_model.transcribe(
                        wav_path,
                        language="ml",
                        beam_size=3,
                        without_timestamps=True,
                        condition_on_previous_text=False,
                        vad_filter=False,
                        temperature=0.0,
                    )
                    text, collected = _collect_segments(segments)
                    _set_last_asr_segments(collected)
                    return text or None
                reason = _malayalam_asr_unavailable_reason()
                log.warning("Malayalam fine-tuned ASR unavailable: %s", reason)
                _set_last_asr_error(reason)
                return None

            kw: Dict[str, Any] = {"beam_size": 3, "vad_filter": True}
            if effective_lang:
                kw["language"] = effective_lang
            # Pass decoded 16 kHz samples instead of a path so faster-whisper
            # never falls back to PyAV decoding (newer PyAV releases reject
            # the metadata_errors kwarg used by faster-whisper's decode_audio).
            transcribe_input: Any = (
                audio_16k
                if audio_16k is not None and audio_16k.size > 0
                else wav_path
            )
            # Split long multi-sentence references (e.g. a refined profile whose
            # merged reference contains two separate utterances) on long pauses.
            # Without this, Whisper conditions on the first sentence and drops
            # later ones, which then mis-aligns the OmniVoice clone prompt.
            plan: List[Tuple[int, int]] = []
            if audio_16k is not None and audio_16k.size > 0:
                plan = _plan_asr_chunks(audio_16k, ASR_SAMPLE_RATE)
            if len(plan) > 1:
                parts: List[str] = []
                all_segments: List[Dict[str, Any]] = []
                chunk_info_lang: Optional[str] = None
                chunk_info_prob: Optional[float] = None
                for cs, ce in plan:
                    chunk = audio_16k[cs:ce]
                    if chunk.size < int(ASR_SAMPLE_RATE * 0.15):
                        continue
                    segs, info = model.transcribe(chunk, **kw)
                    if info is not None:
                        if chunk_info_lang is None and getattr(info, "language", None):
                            chunk_info_lang = getattr(info, "language", None)
                            chunk_info_prob = getattr(
                                info, "language_probability", None
                            )
                    text_part, collected = _collect_segments(
                        segs, offset_s=cs / float(ASR_SAMPLE_RATE)
                    )
                    if text_part:
                        parts.append(text_part)
                    all_segments.extend(collected)
                if not lang_hint and not detected_lang and chunk_info_lang:
                    _set_last_asr_detection(chunk_info_lang, chunk_info_prob)
                _set_last_asr_segments(all_segments)
                return " ".join(parts).strip() or None
            segments, info = model.transcribe(transcribe_input, **kw)
            if not lang_hint and not detected_lang and info is not None:
                _set_last_asr_detection(
                    getattr(info, "language", None),
                    getattr(info, "language_probability", None),
                )
            text, collected = _collect_segments(segments)
            _set_last_asr_segments(collected)
            return text or None
        except Exception as exc:
            log.warning("Reference transcription failed: %s", exc)
            _set_last_asr_error(str(exc))
            return None
        finally:
            if release_after:
                _release_implicit_asr()

    _set_last_asr_model(_asr_model_size)

    detected_probability: Optional[float] = None
    original_detect_language = None
    detected_language_from_probs: Optional[str] = None
    if not lang_hint:
        detect_language = getattr(model, "detect_language", None)
        if callable(detect_language):
            def _capture_detect_language(mel: Any) -> Any:
                nonlocal detected_probability, detected_language_from_probs
                tokens, probs = detect_language(mel)
                if isinstance(probs, dict) and probs:
                    try:
                        lang_name, best = max(
                            probs.items(),
                            key=lambda kv: float(kv[1]) if isinstance(kv[1], (int, float)) else -1.0,
                        )
                        detected_probability = float(best)
                        if isinstance(lang_name, str) and lang_name.strip():
                            detected_language_from_probs = lang_name.strip().lower()
                    except (TypeError, ValueError):
                        detected_probability = None
                return tokens, probs

            try:
                original_detect_language = model.detect_language
                model.detect_language = _capture_detect_language
            except Exception:
                original_detect_language = None

    try:
        # Deterministic decoding: temperature 0 with no previous-text
        # conditioning prevents repetition loops, and beam search avoids the
        # greedy degenerate output that openai-whisper produces for some
        # Indic scripts (seen as repeated Telugu/Tamil syllables).
        kw: Dict[str, Any] = {
            "temperature": 0.0,
            "beam_size": 5,
            "condition_on_previous_text": False,
            "fp16": "cuda" in str(getattr(model, "device", "cpu")).lower(),
        }
        if lang_hint:
            kw["language"] = lang_hint
        openai_audio = _decode_wav_to_asr_audio(wav_path)
        openai_duration_s = (
            float(openai_audio.size) / float(ASR_SAMPLE_RATE)
            if openai_audio is not None and openai_audio.size > 0
            else None
        )
        openai_plan: List[Tuple[int, int]] = []
        if openai_audio is not None and openai_audio.size > 0:
            openai_plan = _plan_asr_chunks(openai_audio, ASR_SAMPLE_RATE)
        if len(openai_plan) > 1:
            parts: List[str] = []
            chunk_segments: List[Dict[str, Any]] = []
            first_lang: Optional[str] = None
            for cs, ce in openai_plan:
                chunk = openai_audio[cs:ce]
                if chunk.size < int(ASR_SAMPLE_RATE * 0.15):
                    continue
                chunk_res = model.transcribe(chunk, **kw)
                if not isinstance(chunk_res, dict):
                    continue
                if first_lang is None and isinstance(chunk_res.get("language"), str):
                    first_lang = chunk_res["language"]
                part = str(chunk_res.get("text", "")).strip()
                if part:
                    parts.append(part)
                for seg in chunk_res.get("segments") or []:
                    if isinstance(seg, dict):
                        copied = dict(seg)
                        try:
                            start = float(copied.get("start", 0.0))
                            end = float(copied.get("end", start))
                        except (TypeError, ValueError):
                            start = end = 0.0
                        offset_s = cs / float(ASR_SAMPLE_RATE)
                        copied["start"] = start + offset_s
                        copied["end"] = end + offset_s
                        chunk_segments.append(copied)
            res = {
                "text": " ".join(parts).strip(),
                "language": first_lang,
                "segments": chunk_segments,
            }
        else:
            res = model.transcribe(wav_path, **kw)
        if isinstance(res, dict) and _openai_transcript_needs_retry(
            str(res.get("text", "")), openai_duration_s
        ):
            retry_text, retry_res = _retry_openai_transcript_without_loop(
                model,
                wav_path,
                kw,
                str(res.get("text", "")),
                audio_duration_s=openai_duration_s,
            )
            if retry_res is not None:
                retry_res = dict(retry_res)
                if not retry_res.get("language") and res.get("language"):
                    retry_res["language"] = res.get("language")
                retry_res["text"] = retry_text
                res = retry_res
        res_language = res.get("language") if isinstance(res, dict) else None
        if not lang_hint:
            _set_last_asr_detection(
                res_language or detected_language_from_probs,
                detected_probability,
            )
        if isinstance(res, dict):
            _set_last_asr_segments(res.get("segments"))
        text = res.get("text", "").strip() if isinstance(res, dict) else ""
        effective_detected = (
            str(res_language).strip().lower()
            if isinstance(res_language, str) and res_language.strip()
            else detected_language_from_probs
        )
        # Auto-detected Malayalam on general Whisper is unreliable; rerun on the
        # fine-tuned chunked Malayalam model instead of storing gibberish.
        if not lang_hint and effective_detected and effective_detected.split("-")[0] == "ml":
            ml_model = _load_malayalam_asr(local_files_only=True)
            if ml_model is None:
                ml_model = _load_malayalam_asr(local_files_only=False)
            if ml_model is not None:
                audio_16k = _decode_wav_to_asr_audio(wav_path)
                if audio_16k is not None and audio_16k.size > 0:
                    _set_last_asr_model(_malayalam_asr_model_label())
                    ml_text, ml_segments = _transcribe_malayalam_chunked(
                        ml_model, audio_16k, ASR_SAMPLE_RATE
                    )
                    _set_last_asr_segments(ml_segments)
                    return ml_text or None
            reason = _malayalam_asr_unavailable_reason()
            log.warning("Auto-detected Malayalam but fine-tuned ASR unavailable: %s", reason)
            _set_last_asr_error(reason)
            return None
        return text or None
    except Exception as exc:
        log.warning("Reference transcription failed: %s", exc)
        _set_last_asr_error(str(exc))
        return None
    finally:
        if original_detect_language is not None:
            try:
                model.detect_language = original_detect_language
            except Exception as exc:
                log.debug("Could not restore Whisper detect_language hook: %s", exc)
        if release_after:
            _release_implicit_asr()


# ---------------------------------------------------------------------------
# Backend loaders
# ---------------------------------------------------------------------------


_OMNIVOICE_OFFLOAD_DIR: Optional[Path] = None


def _get_offload_dir() -> str:
    global _OMNIVOICE_OFFLOAD_DIR
    if _OMNIVOICE_OFFLOAD_DIR is None:
        import atexit
        import shutil

        tmp = Path(tempfile.mkdtemp(prefix="voxforge_ov_offload_"))
        _OMNIVOICE_OFFLOAD_DIR = tmp
        atexit.register(lambda: shutil.rmtree(tmp, ignore_errors=True))
    return str(_OMNIVOICE_OFFLOAD_DIR)


def _pick_omnivoice_cuda_dtype(torch: Any) -> Any:
    """Pick the fastest half-precision dtype for OmniVoice on this CUDA device.

    Compute capability alone is misleading: a GTX 1650 (sm_75, no Tensor Cores)
    runs PyTorch cu124 fp16 GEMM at ~0.3 TFLOPS but bf16 emulation at ~1.5 TFLOPS,
    while Ampere+ runs both natively. Probe a small matmul once and fall back to
    the capability heuristic when probing is unavailable.
    """
    try:
        major, _ = torch.cuda.get_device_capability(0)
    except Exception:
        major = 0
    bf16_ok = False
    try:
        is_bf16 = getattr(torch.cuda, "is_bf16_supported", None)
        if callable(is_bf16):
            bf16_ok = bool(is_bf16())
        elif major >= 8:
            bf16_ok = True
    except Exception:
        bf16_ok = major >= 8

    if not bf16_ok:
        return torch.float16

    def _throughput(dtype: Any) -> Optional[float]:
        try:
            a = torch.randn((512, 512), device="cuda", dtype=dtype)
            b = torch.randn((512, 512), device="cuda", dtype=dtype)
            for _ in range(2):
                a @ b
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            for _ in range(4):
                a @ b
            torch.cuda.synchronize()
            dt = time.perf_counter() - t0
            return 4.0 / dt if dt > 0 else None
        except Exception:
            return None

    fp16_rate = _throughput(torch.float16)
    bf16_rate = _throughput(torch.bfloat16)
    if bf16_rate is not None and (fp16_rate is None or bf16_rate >= fp16_rate * 0.9):
        return torch.bfloat16
    if fp16_rate is not None:
        return torch.float16
    return torch.bfloat16 if major >= 8 else torch.float16


def _resolve_hf_hub_cache_dir() -> Path:
    """Resolve the active HuggingFace hub cache directory."""
    for env_name in ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        env_hub = os.environ.get(env_name, "").strip()
        if env_hub:
            return Path(env_hub)
    env_home = os.environ.get("HF_HOME", "").strip()
    if env_home:
        return Path(env_home) / "hub"
    try:
        from huggingface_hub import constants as hf_constants

        hub_cache = getattr(hf_constants, "HF_HUB_CACHE", None)
        if hub_cache:
            return Path(hub_cache)
    except Exception as exc:
        log.debug("Could not read huggingface_hub.constants.HF_HUB_CACHE: %s", exc)
    return Path.home() / ".cache" / "huggingface" / "hub"


def _is_untrusted_mount_point_error(exc: Union[BaseException, str]) -> bool:
    """Return True for Windows RedirectionTrust symlink traversal failures (WinError 448)."""
    if isinstance(exc, BaseException) and getattr(exc, "winerror", None) == 448:
        return True
    low = str(exc or "").lower()
    return "winerror 448" in low or "untrusted mount point" in low


def _resolve_symlink_no_traverse(path: Path, max_hops: int = 16) -> Path:
    """Follow symlink targets purely via os.readlink + normpath without OS traversal."""
    cur = path
    for _ in range(max_hops):
        try:
            target = os.readlink(cur)
        except OSError:
            return cur
        if os.path.isabs(target):
            cur = Path(os.path.normpath(target))
        else:
            cur = Path(os.path.normpath(os.path.join(str(cur.parent), target)))
    return cur


def _hf_resolved_cache_root(hub_dir: Path) -> Path:
    """Return a symlink-free mirror root, preferring the same volume for NTFS hardlinks."""
    candidate = hub_dir.parent / "voxforge_resolved"
    try:
        candidate.mkdir(parents=True, exist_ok=True)
        return candidate
    except OSError as exc:
        log.debug("Resolved HF cache dir %s unavailable (%s); using user cache", candidate, exc)
    fallback = Path.home() / ".cache" / "voxforge_resolved"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


def _locate_hf_snapshot_dir(
    repo_id: str, revision: Optional[str] = None
) -> Optional[Tuple[Path, str, Path]]:
    """Locate (hub_dir, repo_dir_name, snapshot_dir) for a cached HF repo."""
    if not repo_id or "/" not in repo_id:
        return None
    repo_dir_name = f"models--{repo_id.replace('/', '--')}"
    roots: List[Path] = [_resolve_hf_hub_cache_dir()]
    for root in _hf_cache_roots():
        if root not in roots:
            roots.append(root)
    for hub_dir in roots:
        repo_dir = hub_dir / repo_dir_name
        snapshots_dir = repo_dir / "snapshots"
        try:
            if not snapshots_dir.is_dir():
                continue
        except OSError:
            continue
        candidates: List[Path] = []
        if revision:
            candidates.append(snapshots_dir / revision)
        ref_main = repo_dir / "refs" / "main"
        try:
            if ref_main.is_file():
                ref_rev = ref_main.read_text(encoding="utf-8").strip()
                if ref_rev:
                    candidates.append(snapshots_dir / ref_rev)
        except OSError:
            pass
        for cand in candidates:
            try:
                if cand.is_dir():
                    return (hub_dir, repo_dir_name, cand)
            except OSError:
                continue
        try:
            dirs = [
                p
                for p in snapshots_dir.iterdir()
                if os.path.isdir(os.fspath(p))
            ]
        except OSError:
            dirs = []
        if dirs:
            dirs.sort(key=lambda p: os.lstat(p).st_mtime, reverse=True)
            return (hub_dir, repo_dir_name, dirs[0])
    return None


def _snapshot_has_untrusted_mount_point(snapshot_dir: Path) -> bool:
    """Detect whether any symlink inside snapshot_dir fails stat() with WinError 448."""
    for dirpath, _dirnames, filenames in os.walk(snapshot_dir, followlinks=False):
        for fn in filenames:
            entry = os.path.join(dirpath, fn)
            try:
                if not os.path.islink(entry):
                    continue
                os.stat(entry)
            except OSError as exc:
                if _is_untrusted_mount_point_error(exc):
                    return True
    return False


def _materialize_file_without_symlink(src: Path, dst: Path) -> Optional[Path]:
    """Link (or copy across volumes) a real blob file to dst without symlinks."""
    real = _resolve_symlink_no_traverse(src)
    try:
        real_stat = os.stat(real)
    except OSError as exc:
        log.warning("Could not stat resolved HF blob %s (from %s): %s", real, src, exc)
        return None
    if real_stat.st_size <= 0:
        return None
    try:
        if dst.exists() and not os.path.islink(dst) and os.stat(dst).st_size == real_stat.st_size:
            return dst
    except OSError:
        pass
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        if os.path.lexists(dst):
            os.unlink(dst)
        os.link(real, dst)
        return dst
    except OSError as link_exc:
        log.debug("Hardlink %s -> %s failed (%s); falling back to copy", real, dst, link_exc)
    tmp_dst = dst.with_name(f".{dst.name}.tmp.{os.getpid()}")
    try:
        shutil.copy2(real, tmp_dst)
        os.replace(tmp_dst, dst)
        return dst
    except OSError as copy_exc:
        log.warning("Could not materialize HF file %s -> %s: %s", real, dst, copy_exc)
        try:
            if tmp_dst.exists():
                tmp_dst.unlink()
        except OSError:
            pass
        return None


def _materialize_hf_snapshot_without_symlinks(
    repo_id: str, revision: Optional[str] = None
) -> Optional[str]:
    """When Windows RedirectionTrust blocks HF symlinks (WinError 448), materialize a
    symlink-free hardlink snapshot pointing straight to the real cached blobs.
    """
    located = _locate_hf_snapshot_dir(repo_id, revision)
    if not located:
        return None
    hub_dir, repo_dir_name, snapshot_dir = located
    if not _snapshot_has_untrusted_mount_point(snapshot_dir):
        return None
    dst_root = _hf_resolved_cache_root(hub_dir) / repo_dir_name / snapshot_dir.name
    dst_root.mkdir(parents=True, exist_ok=True)
    count = 0
    for dirpath, _dirnames, filenames in os.walk(snapshot_dir, followlinks=False):
        for fn in filenames:
            src = Path(dirpath) / fn
            rel = src.relative_to(snapshot_dir)
            if _materialize_file_without_symlink(src, dst_root / rel) is None:
                log.warning(
                    "Incomplete or unreadable HF blob while resolving %s/%s (%s)",
                    repo_id,
                    snapshot_dir.name,
                    rel,
                )
                return None
            count += 1
    if count == 0:
        return None
    log.info(
        "Detected Windows RedirectionTrust (WinError 448) blocking HF cache symlinks; "
        "materialized %d-file symlink-free snapshot for %s at %s",
        count,
        repo_id,
        dst_root,
    )
    return str(dst_root)


def _resolve_downloaded_hf_path(
    downloaded_path: str,
    repo_id: str,
    revision: Optional[str],
    filename: str,
) -> str:
    """If hf_hub_download returned a symlink blocked by WinError 448, materialize a real file."""
    path = Path(downloaded_path)
    try:
        if os.path.islink(path):
            os.stat(path)
        return downloaded_path
    except OSError as exc:
        if not _is_untrusted_mount_point_error(exc):
            return downloaded_path
    rev_name = revision or path.parent.name or "main"
    hub_dir = _resolve_hf_hub_cache_dir()
    repo_dir_name = f"models--{repo_id.replace('/', '--')}"
    dst = _hf_resolved_cache_root(hub_dir) / repo_dir_name / rev_name / filename
    resolved = _materialize_file_without_symlink(path, dst)
    if resolved is not None:
        log.info(
            "Detected Windows RedirectionTrust (WinError 448) on %s/%s; materialized %s",
            repo_id,
            filename,
            resolved,
        )
        return str(resolved)
    return downloaded_path


def _repair_corrupt_hf_snapshot(repo_id: str) -> int:
    """Remove only 0-byte blobs and broken/empty symlinks for a cached HF repo."""
    if not repo_id or "/" not in repo_id:
        return 0
    hub_dir = _resolve_hf_hub_cache_dir()
    repo_dir = hub_dir / f"models--{repo_id.replace('/', '--')}"
    if not repo_dir.is_dir():
        return 0

    removed = 0
    empty_blob_names = set()
    blobs_dir = repo_dir / "blobs"
    if blobs_dir.is_dir():
        for blob in blobs_dir.iterdir():
            try:
                if os.path.islink(blob):
                    continue
                if blob.is_file() and blob.stat().st_size == 0:
                    empty_blob_names.add(blob.name)
                    blob.unlink()
                    removed += 1
                    log.warning("Removed 0-byte cached HF blob: %s", blob)
            except OSError as exc:
                if _is_untrusted_mount_point_error(exc):
                    log.debug("Skipping HF blob blocked by RedirectionTrust: %s", blob)
                    continue
                log.warning("Could not inspect/remove cached HF blob %s: %s", blob, exc)

    snapshots_dir = repo_dir / "snapshots"
    if snapshots_dir.is_dir():
        for dirpath, _dirnames, filenames in os.walk(snapshots_dir, followlinks=False):
            for fn in filenames:
                entry = Path(dirpath) / fn
                try:
                    if os.path.islink(entry):
                        target = os.readlink(entry)
                        target_name = Path(target).name
                        try:
                            st = os.stat(entry)
                            is_broken = st.st_size == 0
                        except OSError as stat_exc:
                            if _is_untrusted_mount_point_error(stat_exc):
                                log.debug(
                                    "Skipping HF snapshot symlink blocked by RedirectionTrust: %s",
                                    entry,
                                )
                                continue
                            is_broken = True
                        if target_name in empty_blob_names or is_broken:
                            entry.unlink()
                            removed += 1
                            log.warning("Removed broken/empty cached HF symlink: %s", entry)
                    elif entry.is_file() and entry.stat().st_size == 0:
                        entry.unlink()
                        removed += 1
                        log.warning("Removed 0-byte cached HF snapshot file: %s", entry)
                except OSError as exc:
                    if _is_untrusted_mount_point_error(exc):
                        log.debug(
                            "Skipping HF snapshot entry blocked by RedirectionTrust: %s", entry
                        )
                        continue
                    log.warning("Could not inspect/remove snapshot entry %s: %s", entry, exc)

    return removed


def _is_incomplete_weight_error(message: str) -> bool:
    low = (message or "").lower()
    return any(
        needle in low
        for needle in (
            "no file named model.safetensors",
            "no file named pytorch_model.bin",
            "safetensorserror",
            "header too small",
            "eof while parsing",
        )
    )


def _load_omnivoice(device: str, _allow_cpu_fallback: bool = True) -> bool:
    """Load k2-fsa/OmniVoice with optimal half-precision dtype & CPU fallback."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _LOAD_ERROR, _DEVICE_FALLBACK_REASON
    global _ACTIVE_MODEL_TAG
    try:
        log.info("Attempting to load k2-fsa/OmniVoice on %s...", device)
        import torch
        from omnivoice import OmniVoice
    except Exception as exc:
        _LOAD_ERROR = str(exc)
        log.warning("OmniVoice unavailable on %s: %s", device, exc)
        return False

    try:
        checkpoint = os.environ.get("OMNIVOICE_CHECKPOINT", "k2-fsa/OmniVoice")
        revision = _pinned_revision("OMNIVOICE_REVISION", PINNED_OMNIVOICE_REVISION)
        env_dtype = os.environ.get("VOXFORGE_OMNIVOICE_DTYPE", "").strip().lower()
        vram_mib = 0
        is_cuda = device == "cuda" and torch.cuda.is_available()
        major = 0
        minor = 0
        if is_cuda:
            major, minor = torch.cuda.get_device_capability(0)
            vram_mib = int(torch.cuda.get_device_properties(0).total_memory // (1024 * 1024))

        if env_dtype == "float32":
            base_dtype = torch.float32
        elif env_dtype == "float16":
            base_dtype = torch.float16
        elif env_dtype == "bfloat16":
            base_dtype = torch.bfloat16
        elif is_cuda:
            base_dtype = _pick_omnivoice_cuda_dtype(torch)
            log.info(
                "Detected CUDA GPU (%d MiB VRAM, sm_%d%d); loading OmniVoice in %s",
                vram_mib,
                major,
                minor,
                base_dtype,
            )
        elif device == "cpu":
            # Zen 2 / non-AVX512 CPUs emulate bfloat16 in software (~3-5x slower); stay on float32
            base_dtype = None
        else:
            base_dtype = None

        attempts: List[Dict[str, Any]] = []
        primary: Dict[str, Any] = {
            "device_map": device,
            "load_asr": False,
            "low_cpu_mem_usage": True,
        }
        if base_dtype is not None:
            primary["dtype"] = base_dtype
        attempts.append(primary)

        if device == "cuda":
            gpu_budget_mib = max(1400, int((vram_mib or 4096) * 0.72))
            attempts.append(
                {
                    "device_map": "auto",
                    "max_memory": {0: f"{gpu_budget_mib}MiB", "cpu": "6144MiB"},
                    "offload_folder": _get_offload_dir(),
                    "load_asr": False,
                    "low_cpu_mem_usage": True,
                    **({"dtype": base_dtype} if base_dtype is not None else {}),
                }
            )
        elif device == "cpu":
            attempts.append(
                {
                    "device_map": "auto",
                    "max_memory": {"cpu": "2400MiB"},
                    "offload_folder": _get_offload_dir(),
                    "load_asr": False,
                    "low_cpu_mem_usage": True,
                }
            )

        last_exc: Optional[Exception] = None
        repaired_cache_once = False
        resolved_local_dir: Optional[str] = None
        if not _is_local_model_path(checkpoint):
            resolved_local_dir = _materialize_hf_snapshot_without_symlinks(checkpoint, revision)
        for idx, load_kw in enumerate(attempts):
            try:
                call_kw = dict(load_kw)
                load_target = resolved_local_dir or checkpoint
                if not resolved_local_dir and not _is_local_model_path(checkpoint):
                    call_kw["revision"] = revision
                call_kw = _pass_supported_kwargs(
                    OmniVoice.from_pretrained, call_kw, "OmniVoice"
                )
                try:
                    _tts_model = OmniVoice.from_pretrained(load_target, **call_kw)
                except Exception as load_exc:
                    if (
                        not resolved_local_dir
                        and not _is_local_model_path(checkpoint)
                        and (
                            _is_incomplete_weight_error(str(load_exc))
                            or _is_untrusted_mount_point_error(load_exc)
                        )
                    ):
                        resolved_local_dir = _materialize_hf_snapshot_without_symlinks(
                            checkpoint, revision
                        )
                        if resolved_local_dir:
                            retry_kw = {k: v for k, v in call_kw.items() if k != "revision"}
                            _tts_model = OmniVoice.from_pretrained(resolved_local_dir, **retry_kw)
                        elif not repaired_cache_once:
                            repaired_cache_once = True
                            removed = _repair_corrupt_hf_snapshot(checkpoint)
                            if removed > 0:
                                log.warning(
                                    "Removed %d empty/broken cached files for %s; retrying load/download once...",
                                    removed,
                                    checkpoint,
                                )
                                _tts_model = OmniVoice.from_pretrained(checkpoint, **call_kw)
                            else:
                                raise
                        else:
                            raise
                    else:
                        raise
                ACTIVE_BACKEND = "omnivoice"
                ACTIVE_DEVICE = "cpu" if load_kw.get("device_map") == "cpu" else device
                _ACTIVE_MODEL_TAG = (
                    f"omnivoice:{checkpoint}:"
                    f"{getattr(load_kw.get('dtype', 'auto'), '__name__', load_kw.get('dtype', 'auto'))}:"
                    f"{ACTIVE_DEVICE}"
                )
                _LOAD_ERROR = None
                # On <=4-6 GB GPUs prompt encoding keeps ~2.6 GB of transient
                # activations on the audio tokenizer; offloading it to CPU frees
                # ~0.8 GB VRAM and avoids WDDM shared-memory spills (4.6 GB peak
                # on a 4 GB GTX 1650). Prompt encoding/decoding stays fast on CPU.
                if ACTIVE_DEVICE == "cuda" and vram_mib and vram_mib < 6144:
                    tokenizer = getattr(_tts_model, "audio_tokenizer", None)
                    if tokenizer is not None and hasattr(tokenizer, "to"):
                        try:
                            tokenizer.to("cpu")
                            if torch.cuda.is_available():
                                torch.cuda.empty_cache()
                            log.info(
                                "Offloaded OmniVoice audio tokenizer to CPU on %d MiB VRAM GPU",
                                vram_mib,
                            )
                        except Exception as offload_exc:
                            log.warning(
                                "Could not offload OmniVoice audio tokenizer to CPU: %s",
                                offload_exc,
                            )
                log.info(
                    "k2-fsa/OmniVoice loaded successfully (%s, device_map=%s, device=%s, 646 languages supported)",
                    load_kw.get("dtype", "auto"),
                    load_kw.get("device_map"),
                    ACTIVE_DEVICE,
                )
                return True
            except Exception as attempt_exc:
                last_exc = attempt_exc
                gc.collect()
                if device == "cuda" and torch.cuda.is_available():
                    try:
                        torch.cuda.empty_cache()
                    except Exception as exc:
                        log.debug("Skipped CUDA cache cleanup after failure: %s", exc)
                log.warning(
                    "OmniVoice load attempt %d (device_map=%s, dtype=%s) failed: %s",
                    idx + 1,
                    load_kw.get("device_map"),
                    load_kw.get("dtype", "auto"),
                    attempt_exc,
                )
                # Missing module/dependency errors are deterministic across load
                # configs; don't waste minutes retrying the same accelerator.
                if isinstance(attempt_exc, ModuleNotFoundError) or "No module named" in str(attempt_exc):
                    break

        accel_error = str(last_exc) if last_exc is not None else "unknown accelerator error"
        if device != "cpu" and _allow_cpu_fallback:
            _DEVICE_FALLBACK_REASON = f"OmniVoice on {device} failed ({accel_error}); using CPU fallback"
            log.warning("%s — retrying OmniVoice on CPU (float32)", _DEVICE_FALLBACK_REASON)
            if _load_omnivoice("cpu", _allow_cpu_fallback=False):
                return True
            # No backend is active after a failed CPU fallback; do not report a
            # stale device fallback for a later backend or an unavailable state.
            _DEVICE_FALLBACK_REASON = None
            cpu_error = _LOAD_ERROR or "CPU load failed"
            _LOAD_ERROR = f"{device} load failed ({accel_error}); CPU fallback failed ({cpu_error})"
            return False

        _LOAD_ERROR = accel_error
        log.warning("OmniVoice unavailable on %s: %s", device, accel_error)
        return False
    except Exception as exc:
        _LOAD_ERROR = str(exc)
        log.warning("OmniVoice unavailable on %s: %s", device, exc)
        return False


def _load_cosyvoice3(device: str) -> bool:
    """Load Fun-CosyVoice3-0.5B or CosyVoice2."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _LOAD_ERROR
    try:
        log.info("Attempting to load CosyVoice 3 / 2 on %s...", device)
        from cosyvoice.cli.cosyvoice import AutoModel, CosyVoice2

        model_dir = os.environ.get(
            "COSYVOICE_MODEL_DIR",
            os.path.join(
                os.path.expanduser("~"),
                ".cache",
                "modelscope",
                "hub",
                "FunAudioLLM",
                "Fun-CosyVoice3-0.5B",
            ),
        )
        if os.path.exists(model_dir):
            try:
                _tts_model = AutoModel(model_dir=model_dir)
                ACTIVE_BACKEND = "cosyvoice3"
                ACTIVE_DEVICE = device
                _LOAD_ERROR = None
                log.info("Fun-CosyVoice3 loaded from %s", model_dir)
                return True
            except Exception as inner_exc:
                log.debug("CosyVoice3 AutoModel load failed (%s), trying CosyVoice2...", inner_exc)
                _tts_model = CosyVoice2(model_dir=model_dir)
                ACTIVE_BACKEND = "cosyvoice"
                ACTIVE_DEVICE = device
                _LOAD_ERROR = None
                log.info("CosyVoice 2 loaded from %s", model_dir)
                return True
        _LOAD_ERROR = f"CosyVoice model directory not found: {model_dir}"
    except Exception as exc:
        _LOAD_ERROR = f"CosyVoice unavailable: {exc}"
        log.debug("CosyVoice unavailable: %s", exc)
    return False


def _load_f5tts(device: str) -> bool:
    """Load F5-TTS flow matching model."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _LOAD_ERROR
    try:
        from f5_tts.api import F5TTS

        checkpoint = os.environ.get("F5TTS_MODEL")
        log.info("Loading F5-TTS on %s...", device)
        _tts_model = F5TTS(model_type="F5TTS", device=device, ckpt_file=checkpoint or "")
        ACTIVE_BACKEND = "f5tts"
        ACTIVE_DEVICE = device
        _LOAD_ERROR = None
        log.info("F5-TTS loaded (%s)", device)
        return True
    except Exception as exc:
        _LOAD_ERROR = f"F5-TTS unavailable: {exc}"
        log.debug("F5-TTS unavailable: %s", exc)
        return False


_KOKORO_LANG_ALIASES = {
    "a": "a",
    "b": "b",
    "e": "e",
    "f": "f",
    "h": "h",
    "i": "i",
    "p": "p",
    "j": "j",
    "z": "z",
    "en-us": "a",
    "en": "a",
    "en-gb": "b",
    "es": "e",
    "es-es": "e",
    "fr": "f",
    "fr-fr": "f",
    "hi": "h",
    "hi-in": "h",
    "it": "i",
    "it-it": "i",
    "pt": "p",
    "pt-br": "p",
    "ja": "j",
    "ja-jp": "j",
    "zh": "z",
    "zh-cn": "z",
    "cmn": "z",
}
_KOKORO_VALID_VOICE_PREFIXES = {"a", "b", "e", "f", "h", "i", "p", "j", "z"}


def resolve_kokoro_lang_code(voice: Optional[str], language: Optional[str] = None) -> str:
    """Map a Kokoro voice prefix (e.g. ``bf_emma``) or BCP-47 language to a KPipeline lang_code."""
    v = str(voice or "").strip().lower()
    if (
        len(v) >= 3
        and v[0] in _KOKORO_VALID_VOICE_PREFIXES
        and v[1] in ("f", "m")
        and v[2] == "_"
    ):
        return v[0]
    lang = normalize_language_code(language).lower().replace("_", "-")
    if lang in _KOKORO_LANG_ALIASES:
        return _KOKORO_LANG_ALIASES[lang]
    base = lang.split("-")[0]
    return _KOKORO_LANG_ALIASES.get(base, "a")


class _KokoroEngine:
    """Lazy multi-language Kokoro wrapper sharing one KModel across KPipelines."""

    def __init__(self, device: str):
        self.device = device
        self._model: Any = None
        self._pipelines: Dict[str, Any] = {}

    def _ensure_model(self) -> Any:
        if self._model is None:
            from kokoro import KModel

            repo_id = "hexgrad/Kokoro-82M"
            revision = _pinned_revision("KOKORO_REVISION", PINNED_KOKORO_REVISION)
            resolved_dir = _materialize_hf_snapshot_without_symlinks(repo_id, revision)
            if (
                resolved_dir
                and (Path(resolved_dir) / "config.json").is_file()
                and (Path(resolved_dir) / "kokoro-v1_0.pth").is_file()
            ):
                kwargs: Dict[str, Any] = {
                    "config": str(Path(resolved_dir) / "config.json"),
                    "model": str(Path(resolved_dir) / "kokoro-v1_0.pth"),
                }
            else:
                kwargs = {"repo_id": repo_id}
                if not _is_local_model_path(repo_id):
                    kwargs["revision"] = revision
            kwargs = _pass_supported_kwargs(KModel, kwargs, "Kokoro KModel")
            try:
                self._model = KModel(**kwargs).to(self.device).eval()
            except Exception as exc:
                if "model" not in kwargs and (
                    _is_untrusted_mount_point_error(exc)
                    or _is_incomplete_weight_error(str(exc))
                ):
                    retry_dir = _materialize_hf_snapshot_without_symlinks(repo_id, revision)
                    if (
                        retry_dir
                        and (Path(retry_dir) / "config.json").is_file()
                        and (Path(retry_dir) / "kokoro-v1_0.pth").is_file()
                    ):
                        retry_kw = _pass_supported_kwargs(
                            KModel,
                            {
                                "config": str(Path(retry_dir) / "config.json"),
                                "model": str(Path(retry_dir) / "kokoro-v1_0.pth"),
                            },
                            "Kokoro KModel",
                        )
                        self._model = KModel(**retry_kw).to(self.device).eval()
                    else:
                        raise
                else:
                    raise
        return self._model

    def pipeline_for(self, lang_code: str) -> Any:
        code = _KOKORO_LANG_ALIASES.get(str(lang_code or "a").lower(), "a")
        if code not in self._pipelines:
            from kokoro import KPipeline

            revision = _pinned_revision("KOKORO_REVISION", PINNED_KOKORO_REVISION)
            kwargs = {
                "lang_code": code,
                "repo_id": "hexgrad/Kokoro-82M",
                "model": self._ensure_model(),
            }
            if not _is_local_model_path(kwargs["repo_id"]):
                kwargs["revision"] = revision
            kwargs = _pass_supported_kwargs(KPipeline, kwargs, "Kokoro KPipeline")
            self._pipelines[code] = KPipeline(**kwargs)
        return self._pipelines[code]

    def __call__(
        self,
        text: str,
        voice: Optional[str] = None,
        speed: float = 1.0,
        language: Optional[str] = None,
    ) -> Any:
        chosen_voice = str(voice or "af_heart").strip() or "af_heart"
        lang_code = resolve_kokoro_lang_code(chosen_voice, language)
        pipeline = self.pipeline_for(lang_code)
        voice_arg = chosen_voice
        if not chosen_voice.endswith(".pt"):
            revision = _pinned_revision("KOKORO_REVISION", PINNED_KOKORO_REVISION)
            for root in _hf_cache_roots():
                hit = _probe_cached_snapshot_file(
                    root, "models--hexgrad--Kokoro-82M", revision, f"voices/{chosen_voice}.pt"
                )
                if hit is not None and "voxforge_resolved" in str(hit):
                    voice_arg = str(hit)
                    break
        try:
            return pipeline(text, voice=voice_arg, speed=speed)
        except Exception as exc:
            if not chosen_voice.endswith(".pt") and _is_untrusted_mount_point_error(exc):
                from huggingface_hub import hf_hub_download

                revision = _pinned_revision("KOKORO_REVISION", PINNED_KOKORO_REVISION)
                downloaded = hf_hub_download(
                    "hexgrad/Kokoro-82M", f"voices/{chosen_voice}.pt", revision=revision
                )
                resolved_voice = _resolve_downloaded_hf_path(
                    downloaded, "hexgrad/Kokoro-82M", revision, f"voices/{chosen_voice}.pt"
                )
                return pipeline(text, voice=resolved_voice, speed=speed)
            raise


def _load_kokoro(device: str) -> bool:
    """Load Kokoro-82M lightweight neural model."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _ACTIVE_MODEL_TAG
    try:
        log.info("Loading Kokoro-82M on %s...", device)
        engine = _KokoroEngine(device)
        # Eagerly prepare the default English pipeline so startup fails loudly
        # if weights or misaki[en] are missing instead of serving a broken /health.
        engine.pipeline_for("a")
        _tts_model = engine
        ACTIVE_BACKEND = "kokoro"
        ACTIVE_DEVICE = device
        _ACTIVE_MODEL_TAG = "kokoro:hexgrad/Kokoro-82M"
        log.info("Kokoro-82M loaded (%s)", device)
        return True
    except Exception as exc:
        log.debug("Kokoro unavailable: %s", exc)
        return False


def _load_chatterbox(device: str) -> bool:
    """Load Resemble AI Chatterbox / Chatterbox-Turbo zero-shot cloning model."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _LOAD_ERROR
    try:
        try:
            from chatterbox.tts_turbo import ChatterboxTurboTTS as CBCls
        except ImportError:
            from chatterbox.tts import ChatterboxTTS as CBCls

        log.info("Loading Chatterbox TTS on %s...", device)
        cb_repo = (
            "ResembleAI/chatterbox-turbo"
            if "Turbo" in getattr(CBCls, "__name__", "")
            else "ResembleAI/chatterbox"
        )
        try:
            _tts_model = CBCls.from_pretrained(device=device)
        except Exception as cb_exc:
            if hasattr(CBCls, "from_local") and (
                _is_untrusted_mount_point_error(cb_exc)
                or _is_incomplete_weight_error(str(cb_exc))
            ):
                resolved_cb = _materialize_hf_snapshot_without_symlinks(cb_repo)
                if resolved_cb:
                    _tts_model = CBCls.from_local(resolved_cb, device=device)
                else:
                    raise
            else:
                raise
        ACTIVE_BACKEND = "chatterbox"
        ACTIVE_DEVICE = device
        _LOAD_ERROR = None
        log.info("Chatterbox TTS loaded (%s)", device)
        return True
    except Exception as exc:
        _LOAD_ERROR = f"Chatterbox unavailable: {exc}"
        log.debug("Chatterbox unavailable: %s", exc)
        return False


def _load_kitten(device: str) -> bool:
    """Load KittenML KittenTTS 2 lightweight local engine."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE
    try:
        from kittenml import KittenTTS

        model_id = os.environ.get("KITTEN_TTS_MODEL", "KittenML/kitten-tts-mini-0.8")
        revision = _pinned_revision("KITTEN_REVISION", PINNED_KITTEN_REVISION)
        log.info("Loading KittenTTS (%s)...", model_id)
        resolved_local_dir: Optional[str] = None
        if not _is_local_model_path(model_id):
            resolved_local_dir = _materialize_hf_snapshot_without_symlinks(model_id, revision)
        load_target = resolved_local_dir or model_id
        load_kw: Dict[str, Any] = {}
        if not resolved_local_dir and not _is_local_model_path(model_id):
            load_kw["revision"] = revision
        load_kw = _pass_supported_kwargs(KittenTTS, load_kw, "KittenTTS")
        try:
            _tts_model = KittenTTS(load_target, **load_kw) if load_kw else KittenTTS(load_target)
        except Exception as k_exc:
            if (
                not resolved_local_dir
                and not _is_local_model_path(model_id)
                and (
                    _is_untrusted_mount_point_error(k_exc)
                    or _is_incomplete_weight_error(str(k_exc))
                )
            ):
                resolved_local_dir = _materialize_hf_snapshot_without_symlinks(model_id, revision)
                if resolved_local_dir:
                    retry_kw = {k: v for k, v in load_kw.items() if k != "revision"}
                    _tts_model = (
                        KittenTTS(resolved_local_dir, **retry_kw)
                        if retry_kw
                        else KittenTTS(resolved_local_dir)
                    )
                else:
                    raise
            else:
                raise
        ACTIVE_BACKEND = "kitten"
        ACTIVE_DEVICE = device
        log.info("KittenTTS loaded on %s", device)
        return True
    except Exception as exc:
        log.debug("KittenTTS unavailable: %s", exc)
        return False


# ---------------------------------------------------------------------------
# IndicF5 sidecar-owned runtime (no trust_remote_code, no f5_tts dependency)
# ---------------------------------------------------------------------------
# Inlined inference-only code, attributed under the MIT License:
#   F5-TTS 0.6.2 (https://github.com/SWivid/F5-TTS) — model/modules.py,
#     model/backbones/dit.py, model/cfm.py, model/utils.py, infer/utils_infer.py
#     Copyright (c) 2024 SWivid.
#   x-transformers rotary embedding helpers (https://github.com/lucidrains/x-transformers)
#     Copyright (c) 2021 Phil Wang.
#   torchdiffeq fixed-grid Euler semantics (https://github.com/rtqichen/torchdiffeq)
#     Copyright (c) 2018 Ricky T. Q. Chen.
#   Vocos 0.1.0 (https://github.com/gemelo-ai/vocos) — models.py, modules.py,
#     heads.py, spectral_ops.py. Copyright (c) 2024 Charactr Inc.
# The sidecar constructs its own modules and loads only pinned data files; it
# never imports repository Python modules or the mirror's bundled f5_tts overlay.

_INDICF5_RUNTIME_DEFS: Optional[Dict[str, Any]] = None


def _sha256_file(path: Any, chunk_size: int = 8 * 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _hf_cache_roots() -> List[Path]:
    roots: List[Path] = []
    for env_name in ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        value = os.environ.get(env_name, "").strip()
        if value:
            roots.append(Path(value).expanduser())
    hf_home = os.environ.get("HF_HOME", "").strip()
    if hf_home:
        roots.append(Path(hf_home).expanduser() / "hub")
    roots.append(Path.home() / ".cache" / "huggingface" / "hub")
    unique: List[Path] = []
    seen = set()
    for root in roots:
        try:
            key = os.path.normcase(os.path.abspath(str(root)))
        except Exception:
            key = str(root)
        if key not in seen:
            seen.add(key)
            unique.append(root)
    return unique


def _probe_cached_snapshot_file(
    root: Path, repo_dir_name: str, rev: str, filename: str
) -> Optional[Path]:
    candidate = root / repo_dir_name / "snapshots" / rev / filename
    try:
        if candidate.is_file():
            return candidate
    except OSError as exc:
        if _is_untrusted_mount_point_error(exc):
            dst = _hf_resolved_cache_root(root) / repo_dir_name / rev / filename
            return _materialize_file_without_symlink(candidate, dst)
    return None


def _find_cached_pinned_hf_file(
    repo_id: str,
    filename: str,
    revision: str,
    expected_sha256: Optional[str] = None,
) -> Optional[str]:
    """Resolve a verified local HF cache snapshot file without touching the network.

    Exact revision snapshots are checked first. A cached ``snapshots/main`` file is accepted
    only when its SHA-256 matches the expected pinned digest, since HF stores branches as
    mutable snapshot directories even when the requested revision is a fixed commit SHA.
    """
    repo_dir_name = "models--" + repo_id.replace("/", "--")
    exact_hits: List[Path] = []
    fallback_hits: List[Path] = []
    for root in _hf_cache_roots():
        snapshots = root / repo_dir_name / "snapshots"
        try:
            if not snapshots.is_dir():
                continue
        except OSError:
            continue
        exact = _probe_cached_snapshot_file(root, repo_dir_name, revision, filename)
        if exact is not None:
            exact_hits.append(exact)
        fallback = _probe_cached_snapshot_file(root, repo_dir_name, "main", filename)
        if fallback is not None:
            fallback_hits.append(fallback)

    for hit in exact_hits:
        if expected_sha256:
            actual = _sha256_file(hit)
            if actual.lower() != expected_sha256.lower():
                raise RuntimeError(
                    f"SHA-256 mismatch for cached {repo_id}/{filename} at {hit}: "
                    f"expected {expected_sha256}, got {actual}"
                )
        log.info("Using cached pinned file %s/%s (%s)", repo_id, filename, hit)
        return str(hit)

    for hit in fallback_hits:
        if not expected_sha256:
            continue
        actual = _sha256_file(hit)
        if actual.lower() == expected_sha256.lower():
            log.info(
                "Using offline-cached %s/%s from %s (verified against pinned SHA-256)",
                repo_id,
                filename,
                hit,
            )
            return str(hit)
        log.warning(
            "Ignoring cached %s/%s at %s: SHA-256 %s does not match pinned %s",
            repo_id,
            filename,
            hit,
            actual,
            expected_sha256,
        )
    return None


def _resolve_pinned_hf_file(
    repo_id: str,
    filename: str,
    revision: str,
    expected_sha256: Optional[str] = None,
) -> str:
    cached = _find_cached_pinned_hf_file(repo_id, filename, revision, expected_sha256)
    if cached:
        return cached
    try:
        from huggingface_hub import hf_hub_download
    except Exception as exc:
        raise RuntimeError(
            f"huggingface_hub is required to download pinned {repo_id}/{filename}"
        ) from exc
    try:
        downloaded = hf_hub_download(
            repo_id=repo_id,
            filename=filename,
            revision=revision,
        )
        downloaded = _resolve_downloaded_hf_path(downloaded, repo_id, revision, filename)
    except Exception as exc:
        raise RuntimeError(
            f"Unable to download pinned {repo_id}/{filename} at revision {revision}: {exc}"
        ) from exc
    if expected_sha256:
        actual = _sha256_file(downloaded)
        if actual.lower() != expected_sha256.lower():
            raise RuntimeError(
                f"SHA-256 mismatch for downloaded {repo_id}/{filename}: "
                f"expected {expected_sha256}, got {actual}"
            )
    return str(downloaded)


def _resolve_indicf5_vocos_files() -> Tuple[str, str]:
    """Resolve the pinned Vocos decoder data files (config + weights) only."""
    vocos_config = _resolve_pinned_hf_file(
        PINNED_VOCOS_REPO,
        "config.yaml",
        PINNED_VOCOS_REVISION,
        VOCOS_CONFIG_SHA256,
    )
    vocos_weights = _resolve_pinned_hf_file(
        PINNED_VOCOS_REPO,
        "pytorch_model.bin",
        PINNED_VOCOS_REVISION,
        VOCOS_WEIGHTS_SHA256,
    )
    try:
        vocos_cfg_text = Path(vocos_config).read_text(encoding="utf-8")
    except Exception as exc:
        raise RuntimeError(f"Unable to read pinned Vocos config at {vocos_config}: {exc}") from exc
    if (
        "class_path: vocos.heads.ISTFTHead" not in vocos_cfg_text
        or "padding: center" not in vocos_cfg_text
        or "num_layers: 8" not in vocos_cfg_text
    ):
        raise RuntimeError(
            "Pinned Vocos config does not describe the expected ISTFTHead(center) decoder"
        )
    return vocos_config, vocos_weights


def _resolve_indicf5_files(repo: str) -> Tuple[Dict[str, Any], str, str, str, str, str]:
    """Resolve IndicF5 + Vocos data files; never resolves or executes repository Python.

    Refusal checks for unpinned non-default repos run before any Hugging Face
    resolution so a refused repo never triggers a network request.
    """
    if _is_local_model_path(repo):
        base = Path(repo)
        config_path = base / "config.json"
        if not config_path.is_file():
            raise FileNotFoundError(f"IndicF5 local model is missing config.json: {base}")
        try:
            cfg = json.loads(config_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise RuntimeError(f"Invalid IndicF5 config.json at {config_path}: {exc}") from exc
        vocab_rel = str(cfg.get("vocab_path") or "checkpoints/vocab.txt")
        vocab_path = base / vocab_rel
        if not vocab_path.is_file():
            raise FileNotFoundError(f"IndicF5 local model is missing vocab file: {vocab_path}")
        weights_path = base / "model.safetensors"
        if not weights_path.is_file():
            raise FileNotFoundError(
                f"IndicF5 local model is missing model.safetensors: {weights_path}"
            )
        vocos_config, vocos_weights = _resolve_indicf5_vocos_files()
        log.info("IndicF5 local model directory: %s", base)
        return cfg, str(config_path), str(vocab_path), str(weights_path), vocos_config, vocos_weights

    default_repo = DEFAULT_INDICF5_MODEL
    env_revision = os.environ.get("INDICF5_REVISION", "").strip()
    if repo == default_repo:
        revision = env_revision or PINNED_INDICF5_REVISION
        pinned_default = revision == PINNED_INDICF5_REVISION
    elif env_revision:
        revision = env_revision
        pinned_default = False
    else:
        raise RuntimeError(
            f"Refusing to load unpinned IndicF5 repo '{repo}'; set INDICF5_REVISION "
            "to an explicit commit SHA or use a local model path"
        )
    log.info("Resolving IndicF5 repo=%s revision=%s", repo, revision)
    config_path = _resolve_pinned_hf_file(
        repo,
        "config.json",
        revision,
        INDICF5_CONFIG_SHA256 if pinned_default else None,
    )
    try:
        cfg = json.loads(Path(config_path).read_text(encoding="utf-8"))
    except Exception as exc:
        raise RuntimeError(f"Invalid IndicF5 config.json at {config_path}: {exc}") from exc
    vocab_rel = str(cfg.get("vocab_path") or "checkpoints/vocab.txt")
    vocab_path = _resolve_pinned_hf_file(
        repo,
        vocab_rel,
        revision,
        INDICF5_VOCAB_SHA256 if pinned_default else None,
    )
    weights_path = _resolve_pinned_hf_file(
        repo,
        "model.safetensors",
        revision,
        INDICF5_WEIGHTS_SHA256 if pinned_default else None,
    )
    vocos_config, vocos_weights = _resolve_indicf5_vocos_files()
    return cfg, config_path, vocab_path, weights_path, vocos_config, vocos_weights


# F5-TTS preprocessing/tokenizer helpers (no jieba/pypinyin required for Indic scripts).


def _f5_chunk_text(text: str, max_chars: int = 135) -> List[str]:
    chunks: List[str] = []
    current_chunk = ""
    sentences = re.split(r"(?<=[;:,.!?])\s+|(?<=[；：，。！？])", text)
    for sentence in sentences:
        if len(current_chunk.encode("utf-8")) + len(sentence.encode("utf-8")) <= max_chars:
            current_chunk += (
                sentence + " "
                if sentence and len(sentence[-1].encode("utf-8")) == 1
                else sentence
            )
        else:
            if current_chunk:
                chunks.append(current_chunk.strip())
            current_chunk = (
                sentence + " "
                if sentence and len(sentence[-1].encode("utf-8")) == 1
                else sentence
            )
    if current_chunk:
        chunks.append(current_chunk.strip())
    return chunks


def _f5_text_to_char_list(text: str) -> List[str]:
    """Tokenize into F5 char units, matching upstream ASCII word spacing without jieba.

    Upstream F5-TTS inserts a space before multi-character ASCII word segments
    when the previous emitted token is not a space or one of ``:'"``. Indic
    scripts (and other non-ASCII, non-Chinese text) stay one character per token.
    """
    custom_trans = str.maketrans({";": ",", "“": '"', "”": '"', "‘": "'", "’": "'"})
    translated = str(text).translate(custom_trans)
    char_list: List[str] = []
    for match in re.finditer(r"[A-Za-z0-9]+|.", translated, flags=re.DOTALL):
        token = match.group(0)
        if (
            len(token) > 1
            and token.isascii()
            and token.isalnum()
            and char_list
            and char_list[-1] not in " :'\""
        ):
            char_list.append(" ")
        char_list.extend(token)
    return char_list


def _f5_finalize_ref_text(ref_text: str) -> str:
    text = str(ref_text or "").strip()
    if not text:
        return text
    if not text.endswith(". ") and not text.endswith("。"):
        if text.endswith("."):
            text += " "
        else:
            text += ". "
    return text


def _f5_get_tokenizer(vocab_file: str) -> Tuple[Dict[str, int], int]:
    vocab_char_map: Dict[str, int] = {}
    with open(vocab_file, "r", encoding="utf-8") as handle:
        for index, char in enumerate(handle):
            vocab_char_map[char[:-1]] = index
    vocab_size = len(vocab_char_map)
    if vocab_char_map.get(" ") != 0:
        raise RuntimeError(
            f"IndicF5 vocab file {vocab_file} must map space to token 0 (found {vocab_char_map.get(' ')!r})"
        )
    return vocab_char_map, vocab_size


def _get_indicf5_runtime_defs() -> Dict[str, Any]:
    """Build and cache the torch-dependent inline F5/Vocos module definitions."""
    global _INDICF5_RUNTIME_DEFS
    if _INDICF5_RUNTIME_DEFS is not None:
        return _INDICF5_RUNTIME_DEFS

    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    def _disable_autocast(fn: Any) -> Any:
        @functools.wraps(fn)
        def inner(*args: Any, **kwargs: Any) -> Any:
            tensor_arg = next(
                arg for arg in (*args, *kwargs.values()) if torch.is_tensor(arg)
            )
            with torch.autocast(device_type=tensor_arg.device.type, enabled=False):
                return fn(*args, **kwargs)

        return inner

    def _rotate_half(x: torch.Tensor) -> torch.Tensor:
        x = x.reshape(*x.shape[:-1], -1, 2)
        x1 = x[..., 0]
        x2 = x[..., 1]
        x = torch.stack((-x2, x1), dim=-1)
        return x.reshape(*x.shape[:-2], -1)

    @_disable_autocast
    def _apply_rotary_pos_emb(
        t: torch.Tensor,
        freqs: torch.Tensor,
        scale: Any = 1,
        inverse: bool = False,
    ) -> torch.Tensor:
        rot_dim, seq_len, orig_dtype = freqs.shape[-1], t.shape[-2], t.dtype
        freqs = freqs[:, -seq_len:, :]
        if torch.is_tensor(scale):
            scale = scale[:, -seq_len:, :]
        if t.ndim == 4 and freqs.ndim == 3:
            freqs = freqs.unsqueeze(1)
            if torch.is_tensor(scale):
                scale = scale.unsqueeze(1)
        t_rot, t_unrotated = t[..., :rot_dim], t[..., rot_dim:]
        cos = freqs.cos() * scale
        sin = freqs.sin() * scale
        if inverse:
            sin = -sin
        t_rot = (t_rot * cos) + (_rotate_half(t_rot) * sin)
        out = torch.cat((t_rot, t_unrotated), dim=-1)
        return out.type(orig_dtype)

    def _precompute_freqs_cis(
        dim: int,
        end: int,
        theta: float = 10000.0,
        theta_rescale_factor: float = 1.0,
    ) -> torch.Tensor:
        theta *= theta_rescale_factor ** (dim / (dim - 2))
        freqs = 1.0 / (theta ** (torch.arange(0, dim, 2)[: (dim // 2)].float() / dim))
        t = torch.arange(end, device=freqs.device)
        freqs = torch.outer(t, freqs).float()
        freqs_cos = torch.cos(freqs)
        freqs_sin = torch.sin(freqs)
        return torch.cat([freqs_cos, freqs_sin], dim=-1)

    def _get_pos_embed_indices(
        start: torch.Tensor,
        length: int,
        max_pos: int,
        scale: float = 1.0,
    ) -> torch.Tensor:
        scale_tensor = scale * torch.ones_like(start, dtype=torch.float32)
        pos = start.unsqueeze(1) + (
            torch.arange(length, device=start.device, dtype=torch.float32).unsqueeze(0)
            * scale_tensor.unsqueeze(1)
        ).long()
        pos = torch.where(pos < max_pos, pos, max_pos - 1)
        return pos

    def _lens_to_mask(t: torch.Tensor, length: Optional[int] = None) -> torch.Tensor:
        if length is None:
            length = int(t.amax().item())
        seq = torch.arange(length, device=t.device)
        return seq[None, :] < t[:, None]

    def _list_str_to_idx(
        text: List[Any],
        vocab_char_map: Dict[str, int],
        padding_value: int = -1,
    ) -> torch.Tensor:
        list_idx_tensors = [
            torch.tensor([vocab_char_map.get(c, 0) for c in item]) for item in text
        ]
        return torch.nn.utils.rnn.pad_sequence(
            list_idx_tensors,
            padding_value=padding_value,
            batch_first=True,
        )

    def _vocos_mel_spectrogram(
        waveform: torch.Tensor,
        n_fft: int = 1024,
        n_mel_channels: int = 100,
        target_sample_rate: int = 24000,
        hop_length: int = 256,
        win_length: int = 1024,
    ) -> torch.Tensor:
        import torchaudio

        mel_stft = torchaudio.transforms.MelSpectrogram(
            sample_rate=target_sample_rate,
            n_fft=n_fft,
            win_length=win_length,
            hop_length=hop_length,
            n_mels=n_mel_channels,
            power=1,
            center=True,
            normalized=False,
            norm=None,
        ).to(waveform.device)
        if len(waveform.shape) == 3:
            waveform = waveform.squeeze(1)
        assert len(waveform.shape) == 2
        mel = mel_stft(waveform)
        mel = mel.clamp(min=1e-5).log()
        return mel

    class _F5MelSpec(nn.Module):
        def __init__(
            self,
            n_fft: int = 1024,
            hop_length: int = 256,
            win_length: int = 1024,
            n_mel_channels: int = 100,
            target_sample_rate: int = 24000,
            mel_spec_type: str = "vocos",
        ) -> None:
            super().__init__()
            if mel_spec_type != "vocos":
                raise ValueError("IndicF5 inline runtime supports only the vocos mel backend")
            self.n_fft = n_fft
            self.hop_length = hop_length
            self.win_length = win_length
            self.n_mel_channels = n_mel_channels
            self.target_sample_rate = target_sample_rate
            self.register_buffer("dummy", torch.tensor(0), persistent=False)

        def forward(self, wav: torch.Tensor) -> torch.Tensor:
            if self.dummy.device != wav.device:
                self.to(wav.device)
            return _vocos_mel_spectrogram(
                waveform=wav,
                n_fft=self.n_fft,
                n_mel_channels=self.n_mel_channels,
                target_sample_rate=self.target_sample_rate,
                hop_length=self.hop_length,
                win_length=self.win_length,
            )

    class _F5SinusPositionEmbedding(nn.Module):
        def __init__(self, dim: int) -> None:
            super().__init__()
            self.dim = dim

        def forward(self, x: torch.Tensor, scale: float = 1000) -> torch.Tensor:
            device = x.device
            half_dim = self.dim // 2
            emb = math.log(10000) / (half_dim - 1)
            emb = torch.exp(torch.arange(half_dim, device=device).float() * -emb)
            emb = scale * x.unsqueeze(1) * emb.unsqueeze(0)
            emb = torch.cat((emb.sin(), emb.cos()), dim=-1)
            return emb

    class _F5ConvPositionEmbedding(nn.Module):
        def __init__(self, dim: int, kernel_size: int = 31, groups: int = 16) -> None:
            super().__init__()
            assert kernel_size % 2 != 0
            self.conv1d = nn.Sequential(
                nn.Conv1d(dim, dim, kernel_size, groups=groups, padding=kernel_size // 2),
                nn.Mish(),
                nn.Conv1d(dim, dim, kernel_size, groups=groups, padding=kernel_size // 2),
                nn.Mish(),
            )

        def forward(
            self,
            x: torch.Tensor,
            mask: Optional[torch.Tensor] = None,
        ) -> torch.Tensor:
            if mask is not None:
                mask = mask[..., None]
                x = x.masked_fill(~mask, 0.0)
            x = x.permute(0, 2, 1)
            x = self.conv1d(x)
            out = x.permute(0, 2, 1)
            if mask is not None:
                out = out.masked_fill(~mask, 0.0)
            return out

    class _F5GRN(nn.Module):
        def __init__(self, dim: int) -> None:
            super().__init__()
            self.gamma = nn.Parameter(torch.zeros(1, 1, dim))
            self.beta = nn.Parameter(torch.zeros(1, 1, dim))

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            gx = torch.norm(x, p=2, dim=1, keepdim=True)
            nx = gx / (gx.mean(dim=-1, keepdim=True) + 1e-6)
            return self.gamma * (x * nx) + self.beta + x

    class _F5ConvNeXtV2Block(nn.Module):
        def __init__(
            self,
            dim: int,
            intermediate_dim: int,
            dilation: int = 1,
        ) -> None:
            super().__init__()
            padding = (dilation * (7 - 1)) // 2
            self.dwconv = nn.Conv1d(
                dim,
                dim,
                kernel_size=7,
                padding=padding,
                groups=dim,
                dilation=dilation,
            )
            self.norm = nn.LayerNorm(dim, eps=1e-6)
            self.pwconv1 = nn.Linear(dim, intermediate_dim)
            self.act = nn.GELU()
            self.grn = _F5GRN(intermediate_dim)
            self.pwconv2 = nn.Linear(intermediate_dim, dim)

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            residual = x
            x = x.transpose(1, 2)
            x = self.dwconv(x)
            x = x.transpose(1, 2)
            x = self.norm(x)
            x = self.pwconv1(x)
            x = self.act(x)
            x = self.grn(x)
            x = self.pwconv2(x)
            return residual + x

    class _F5AdaLayerNormZero(nn.Module):
        def __init__(self, dim: int) -> None:
            super().__init__()
            self.silu = nn.SiLU()
            self.linear = nn.Linear(dim, dim * 6)
            self.norm = nn.LayerNorm(dim, elementwise_affine=False, eps=1e-6)

        def forward(
            self,
            x: torch.Tensor,
            emb: Optional[torch.Tensor] = None,
        ) -> Tuple[torch.Tensor, ...]:
            emb = self.linear(self.silu(emb))
            shift_msa, scale_msa, gate_msa, shift_mlp, scale_mlp, gate_mlp = torch.chunk(
                emb, 6, dim=1
            )
            x = self.norm(x) * (1 + scale_msa[:, None]) + shift_msa[:, None]
            return x, gate_msa, shift_mlp, scale_mlp, gate_mlp

    class _F5AdaLayerNormZeroFinal(nn.Module):
        def __init__(self, dim: int) -> None:
            super().__init__()
            self.silu = nn.SiLU()
            self.linear = nn.Linear(dim, dim * 2)
            self.norm = nn.LayerNorm(dim, elementwise_affine=False, eps=1e-6)

        def forward(self, x: torch.Tensor, emb: torch.Tensor) -> torch.Tensor:
            emb = self.linear(self.silu(emb))
            scale, shift = torch.chunk(emb, 2, dim=1)
            x = self.norm(x) * (1 + scale)[:, None, :] + shift[:, None, :]
            return x

    class _F5FeedForward(nn.Module):
        def __init__(
            self,
            dim: int,
            dim_out: Optional[int] = None,
            mult: int = 4,
            dropout: float = 0.0,
            approximate: str = "none",
        ) -> None:
            super().__init__()
            inner_dim = int(dim * mult)
            dim_out = dim_out if dim_out is not None else dim
            activation = nn.GELU(approximate=approximate)
            project_in = nn.Sequential(nn.Linear(dim, inner_dim), activation)
            self.ff = nn.Sequential(project_in, nn.Dropout(dropout), nn.Linear(inner_dim, dim_out))

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            return self.ff(x)

    class _F5Attention(nn.Module):
        def __init__(
            self,
            dim: int,
            heads: int = 8,
            dim_head: int = 64,
            dropout: float = 0.0,
        ) -> None:
            super().__init__()
            self.dim = dim
            self.heads = heads
            self.inner_dim = dim_head * heads
            self.dropout = dropout
            self.to_q = nn.Linear(dim, self.inner_dim)
            self.to_k = nn.Linear(dim, self.inner_dim)
            self.to_v = nn.Linear(dim, self.inner_dim)
            self.to_out = nn.ModuleList([])
            self.to_out.append(nn.Linear(self.inner_dim, dim))
            self.to_out.append(nn.Dropout(dropout))

        def forward(
            self,
            x: torch.Tensor,
            mask: Optional[torch.Tensor] = None,
            rope: Any = None,
        ) -> torch.Tensor:
            batch_size = x.shape[0]
            query = self.to_q(x)
            key = self.to_k(x)
            value = self.to_v(x)
            if rope is not None:
                freqs, xpos_scale = rope
                q_xpos_scale, k_xpos_scale = (
                    (xpos_scale, xpos_scale**-1.0) if xpos_scale is not None else (1.0, 1.0)
                )
                query = _apply_rotary_pos_emb(query, freqs, q_xpos_scale)
                key = _apply_rotary_pos_emb(key, freqs, k_xpos_scale)
            inner_dim = key.shape[-1]
            head_dim = inner_dim // self.heads
            query = query.view(batch_size, -1, self.heads, head_dim).transpose(1, 2)
            key = key.view(batch_size, -1, self.heads, head_dim).transpose(1, 2)
            value = value.view(batch_size, -1, self.heads, head_dim).transpose(1, 2)
            if mask is not None:
                attn_mask = mask
                attn_mask = attn_mask.unsqueeze(1).unsqueeze(1)
                attn_mask = attn_mask.expand(
                    batch_size, self.heads, query.shape[-2], key.shape[-2]
                )
            else:
                attn_mask = None
            x = F.scaled_dot_product_attention(
                query,
                key,
                value,
                attn_mask=attn_mask,
                dropout_p=0.0,
                is_causal=False,
            )
            x = x.transpose(1, 2).reshape(batch_size, -1, self.heads * head_dim)
            x = x.to(query.dtype)
            x = self.to_out[0](x)
            x = self.to_out[1](x)
            if mask is not None:
                mask = mask.unsqueeze(-1)
                x = x.masked_fill(~mask, 0.0)
            return x

    class _F5DiTBlock(nn.Module):
        def __init__(
            self,
            dim: int,
            heads: int,
            dim_head: int,
            ff_mult: int = 4,
            dropout: float = 0.1,
        ) -> None:
            super().__init__()
            self.attn_norm = _F5AdaLayerNormZero(dim)
            self.attn = _F5Attention(
                dim=dim,
                heads=heads,
                dim_head=dim_head,
                dropout=dropout,
            )
            self.ff_norm = nn.LayerNorm(dim, elementwise_affine=False, eps=1e-6)
            self.ff = _F5FeedForward(
                dim=dim,
                mult=ff_mult,
                dropout=dropout,
                approximate="tanh",
            )

        def forward(
            self,
            x: torch.Tensor,
            t: torch.Tensor,
            mask: Optional[torch.Tensor] = None,
            rope: Any = None,
        ) -> torch.Tensor:
            norm, gate_msa, shift_mlp, scale_mlp, gate_mlp = self.attn_norm(x, emb=t)
            attn_output = self.attn(x=norm, mask=mask, rope=rope)
            x = x + gate_msa.unsqueeze(1) * attn_output
            norm = self.ff_norm(x) * (1 + scale_mlp[:, None]) + shift_mlp[:, None]
            ff_output = self.ff(norm)
            x = x + gate_mlp.unsqueeze(1) * ff_output
            return x

    class _F5TimestepEmbedding(nn.Module):
        def __init__(self, dim: int, freq_embed_dim: int = 256) -> None:
            super().__init__()
            self.time_embed = _F5SinusPositionEmbedding(freq_embed_dim)
            self.time_mlp = nn.Sequential(
                nn.Linear(freq_embed_dim, dim),
                nn.SiLU(),
                nn.Linear(dim, dim),
            )

        def forward(self, timestep: torch.Tensor) -> torch.Tensor:
            time_hidden = self.time_embed(timestep)
            time_hidden = time_hidden.to(timestep.dtype)
            return self.time_mlp(time_hidden)

    class _F5TextEmbedding(nn.Module):
        def __init__(
            self,
            text_num_embeds: int,
            text_dim: int,
            conv_layers: int = 0,
            conv_mult: int = 2,
        ) -> None:
            super().__init__()
            self.text_embed = nn.Embedding(text_num_embeds + 1, text_dim)
            if conv_layers > 0:
                self.extra_modeling = True
                self.precompute_max_pos = 4096
                self.register_buffer(
                    "freqs_cis",
                    _precompute_freqs_cis(text_dim, self.precompute_max_pos),
                    persistent=False,
                )
                self.text_blocks = nn.Sequential(
                    *[
                        _F5ConvNeXtV2Block(text_dim, text_dim * conv_mult)
                        for _ in range(conv_layers)
                    ]
                )
            else:
                self.extra_modeling = False

        def forward(
            self,
            text: torch.Tensor,
            seq_len: int,
            drop_text: bool = False,
        ) -> torch.Tensor:
            text = text + 1
            text = text[:, :seq_len]
            batch, text_len = text.shape[0], text.shape[1]
            text = F.pad(text, (0, seq_len - text_len), value=0)
            if drop_text:
                text = torch.zeros_like(text)
            text = self.text_embed(text)
            if self.extra_modeling:
                batch_start = torch.zeros((batch,), dtype=torch.long, device=text.device)
                pos_idx = _get_pos_embed_indices(
                    batch_start, seq_len, max_pos=self.precompute_max_pos
                )
                text_pos_embed = self.freqs_cis[pos_idx]
                text = text + text_pos_embed
                text = self.text_blocks(text)
            return text

    class _F5InputEmbedding(nn.Module):
        def __init__(self, mel_dim: int, text_dim: int, out_dim: int) -> None:
            super().__init__()
            self.proj = nn.Linear(mel_dim * 2 + text_dim, out_dim)
            self.conv_pos_embed = _F5ConvPositionEmbedding(dim=out_dim)

        def forward(
            self,
            x: torch.Tensor,
            cond: torch.Tensor,
            text_embed: torch.Tensor,
            drop_audio_cond: bool = False,
        ) -> torch.Tensor:
            if drop_audio_cond:
                cond = torch.zeros_like(cond)
            x = self.proj(torch.cat((x, cond, text_embed), dim=-1))
            x = self.conv_pos_embed(x) + x
            return x

    class _F5RotaryEmbedding(nn.Module):
        def __init__(
            self,
            dim: int,
            interpolation_factor: float = 1.0,
            base: float = 10000,
            base_rescale_factor: float = 1.0,
        ) -> None:
            super().__init__()
            base *= base_rescale_factor ** (dim / (dim - 2))
            inv_freq = 1.0 / (base ** (torch.arange(0, dim, 2).float() / dim))
            self.register_buffer("inv_freq", inv_freq)
            if interpolation_factor < 1.0:
                raise ValueError("interpolation_factor must be >= 1")
            self.interpolation_factor = interpolation_factor
            self.register_buffer("scale", None)

        def forward_from_seq_len(self, seq_len: int) -> Any:
            device = self.inv_freq.device
            t = torch.arange(seq_len, device=device)
            return self.forward(t)

        @_disable_autocast
        def forward(self, t: torch.Tensor, offset: int = 0) -> Tuple[torch.Tensor, float]:
            if t.ndim == 1:
                t = t.unsqueeze(0)
            freqs = (
                torch.einsum("b i , j -> b i j", t.type_as(self.inv_freq), self.inv_freq)
                / self.interpolation_factor
            )
            freqs = torch.stack((freqs, freqs), dim=-1)
            freqs = freqs.reshape(*freqs.shape[:-2], -1)
            if self.scale is None:
                return freqs, 1.0
            raise RuntimeError("IndicF5 inline runtime expects non-xpos rotary embeddings")

    class _F5DiT(nn.Module):
        def __init__(
            self,
            *,
            dim: int,
            depth: int = 8,
            heads: int = 8,
            dim_head: int = 64,
            dropout: float = 0.1,
            ff_mult: int = 4,
            mel_dim: int = 100,
            text_num_embeds: int = 256,
            text_dim: Optional[int] = None,
            conv_layers: int = 0,
            long_skip_connection: bool = False,
            checkpoint_activations: bool = False,
        ) -> None:
            super().__init__()
            self.time_embed = _F5TimestepEmbedding(dim)
            if text_dim is None:
                text_dim = mel_dim
            self.text_embed = _F5TextEmbedding(
                text_num_embeds, text_dim, conv_layers=conv_layers
            )
            self.input_embed = _F5InputEmbedding(mel_dim, text_dim, dim)
            self.rotary_embed = _F5RotaryEmbedding(dim_head)
            self.dim = dim
            self.depth = depth
            self.transformer_blocks = nn.ModuleList(
                [
                    _F5DiTBlock(
                        dim=dim,
                        heads=heads,
                        dim_head=dim_head,
                        ff_mult=ff_mult,
                        dropout=dropout,
                    )
                    for _ in range(depth)
                ]
            )
            self.long_skip_connection = (
                nn.Linear(dim * 2, dim, bias=False) if long_skip_connection else None
            )
            self.norm_out = _F5AdaLayerNormZeroFinal(dim)
            self.proj_out = nn.Linear(dim, mel_dim)
            self.checkpoint_activations = checkpoint_activations

        def forward(
            self,
            x: torch.Tensor,
            cond: torch.Tensor,
            text: torch.Tensor,
            time: torch.Tensor,
            drop_audio_cond: bool,
            drop_text: bool,
            mask: Optional[torch.Tensor] = None,
        ) -> torch.Tensor:
            batch, seq_len = x.shape[0], x.shape[1]
            if time.ndim == 0:
                time = time.repeat(batch)
            t = self.time_embed(time)
            text_embed = self.text_embed(text, seq_len, drop_text=drop_text)
            x = self.input_embed(
                x, cond, text_embed, drop_audio_cond=drop_audio_cond
            )
            rope = self.rotary_embed.forward_from_seq_len(seq_len)
            residual = x if self.long_skip_connection is not None else None
            for block in self.transformer_blocks:
                x = block(x, t, mask=mask, rope=rope)
            if self.long_skip_connection is not None:
                x = self.long_skip_connection(torch.cat((x, residual), dim=-1))
            x = self.norm_out(x, t)
            return self.proj_out(x)

    def _euler_odeint(
        fn: Any,
        y0: torch.Tensor,
        t: torch.Tensor,
    ) -> torch.Tensor:
        solution = [y0]
        y = y0
        for idx in range(t.shape[0] - 1):
            t0 = t[idx]
            t1 = t[idx + 1]
            dt = t1 - t0
            f0 = fn(t0, y)
            y = y + dt * f0
            solution.append(y)
        return torch.stack(solution, dim=0)

    class _F5CFM(nn.Module):
        def __init__(
            self,
            transformer: nn.Module,
            sigma: float = 0.0,
            mel_spec_kwargs: Optional[Dict[str, Any]] = None,
            vocab_char_map: Optional[Dict[str, int]] = None,
        ) -> None:
            super().__init__()
            self.mel_spec = _F5MelSpec(**(mel_spec_kwargs or {}))
            self.num_channels = self.mel_spec.n_mel_channels
            self.audio_drop_prob = 0.3
            self.cond_drop_prob = 0.2
            self.transformer = transformer
            self.dim = transformer.dim
            self.sigma = sigma
            self.vocab_char_map = vocab_char_map

        @property
        def device(self) -> torch.device:
            return next(self.parameters()).device

        @torch.no_grad()
        def sample(
            self,
            cond: torch.Tensor,
            text: Any,
            duration: Any,
            *,
            lens: Optional[torch.Tensor] = None,
            steps: int = 32,
            cfg_strength: float = 1.0,
            sway_sampling_coef: Optional[float] = None,
            seed: Optional[int] = None,
            max_duration: int = 4096,
            no_ref_audio: bool = False,
            duplicate_test: bool = False,
            t_inter: float = 0.1,
            edit_mask: Optional[torch.Tensor] = None,
        ) -> Tuple[torch.Tensor, torch.Tensor]:
            self.eval()
            if cond.ndim == 2:
                cond = self.mel_spec(cond)
                cond = cond.permute(0, 2, 1)
                assert cond.shape[-1] == self.num_channels
            cond = cond.to(next(self.parameters()).dtype)
            batch, cond_seq_len, device = *cond.shape[:2], cond.device
            if lens is None:
                lens = torch.full((batch,), cond_seq_len, device=device, dtype=torch.long)
            if isinstance(text, list):
                assert self.vocab_char_map is not None
                text = _list_str_to_idx(text, self.vocab_char_map).to(device)
                assert text.shape[0] == batch
            cond_mask = _lens_to_mask(lens)
            if edit_mask is not None:
                cond_mask = cond_mask & edit_mask
            if isinstance(duration, int):
                duration = torch.full((batch,), duration, device=device, dtype=torch.long)
            duration = torch.maximum(
                torch.maximum((text != -1).sum(dim=-1), lens) + 1,
                duration,
            )
            duration = duration.clamp(max=max_duration)
            max_duration_i = int(duration.amax().item())
            if duplicate_test:
                test_cond = F.pad(
                    cond,
                    (0, 0, cond_seq_len, max_duration_i - 2 * cond_seq_len),
                    value=0.0,
                )
            cond = F.pad(cond, (0, 0, 0, max_duration_i - cond_seq_len), value=0.0)
            if no_ref_audio:
                cond = torch.zeros_like(cond)
            cond_mask = F.pad(
                cond_mask, (0, max_duration_i - cond_mask.shape[-1]), value=False
            )
            cond_mask = cond_mask.unsqueeze(-1)
            step_cond = torch.where(cond_mask, cond, torch.zeros_like(cond))
            mask = _lens_to_mask(duration) if batch > 1 else None

            def fn(t: torch.Tensor, x: torch.Tensor) -> torch.Tensor:
                pred = self.transformer(
                    x=x,
                    cond=step_cond,
                    text=text,
                    time=t,
                    mask=mask,
                    drop_audio_cond=False,
                    drop_text=False,
                )
                if cfg_strength < 1e-5:
                    return pred
                null_pred = self.transformer(
                    x=x,
                    cond=step_cond,
                    text=text,
                    time=t,
                    mask=mask,
                    drop_audio_cond=True,
                    drop_text=True,
                )
                return pred + (pred - null_pred) * cfg_strength

            y0_list = []
            for dur in duration:
                if seed is not None:
                    torch.manual_seed(seed)
                y0_list.append(
                    torch.randn(
                        int(dur.item()),
                        self.num_channels,
                        device=self.device,
                        dtype=step_cond.dtype,
                    )
                )
            y0 = torch.nn.utils.rnn.pad_sequence(
                y0_list, padding_value=0, batch_first=True
            )
            t_start = 0.0
            if duplicate_test:
                t_start = t_inter
                y0 = (1 - t_start) * y0 + t_start * test_cond
                steps = int(steps * (1 - t_start))
            t = torch.linspace(
                t_start, 1, steps + 1, device=self.device, dtype=step_cond.dtype
            )
            if sway_sampling_coef is not None:
                t = t + sway_sampling_coef * (torch.cos(torch.pi / 2 * t) - 1 + t)
            trajectory = _euler_odeint(fn, y0, t)
            sampled = trajectory[-1]
            out = torch.where(cond_mask, cond, sampled)
            return out, trajectory

    # ---- Minimal Vocos decoder (pin: charactr/vocos-mel-24khz) ----

    class _VocosConvNeXtBlock(nn.Module):
        def __init__(
            self,
            dim: int,
            intermediate_dim: int,
            layer_scale_init_value: float,
        ) -> None:
            super().__init__()
            self.dwconv = nn.Conv1d(dim, dim, kernel_size=7, padding=3, groups=dim)
            self.norm = nn.LayerNorm(dim, eps=1e-6)
            self.pwconv1 = nn.Linear(dim, intermediate_dim)
            self.act = nn.GELU()
            self.pwconv2 = nn.Linear(intermediate_dim, dim)
            self.gamma = (
                nn.Parameter(layer_scale_init_value * torch.ones(dim), requires_grad=True)
                if layer_scale_init_value > 0
                else None
            )

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            residual = x
            x = self.dwconv(x)
            x = x.transpose(1, 2)
            x = self.norm(x)
            x = self.pwconv1(x)
            x = self.act(x)
            x = self.pwconv2(x)
            if self.gamma is not None:
                x = self.gamma * x
            x = x.transpose(1, 2)
            return residual + x

    class _VocosBackbone(nn.Module):
        def __init__(
            self,
            input_channels: int,
            dim: int,
            intermediate_dim: int,
            num_layers: int,
        ) -> None:
            super().__init__()
            self.embed = nn.Conv1d(input_channels, dim, kernel_size=7, padding=3)
            self.norm = nn.LayerNorm(dim, eps=1e-6)
            layer_scale_init_value = 1 / num_layers
            self.convnext = nn.ModuleList(
                [
                    _VocosConvNeXtBlock(
                        dim=dim,
                        intermediate_dim=intermediate_dim,
                        layer_scale_init_value=layer_scale_init_value,
                    )
                    for _ in range(num_layers)
                ]
            )
            self.final_layer_norm = nn.LayerNorm(dim, eps=1e-6)

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            x = self.embed(x)
            x = self.norm(x.transpose(1, 2))
            x = x.transpose(1, 2)
            for conv_block in self.convnext:
                x = conv_block(x)
            x = self.final_layer_norm(x.transpose(1, 2))
            return x

    class _VocosISTFT(nn.Module):
        def __init__(
            self,
            n_fft: int,
            hop_length: int,
            win_length: int,
            padding: str = "center",
        ) -> None:
            super().__init__()
            if padding not in ("center", "same"):
                raise ValueError("Padding must be 'center' or 'same'.")
            self.padding = padding
            self.n_fft = n_fft
            self.hop_length = hop_length
            self.win_length = win_length
            window = torch.hann_window(win_length)
            self.register_buffer("window", window)

        def forward(self, spec: torch.Tensor) -> torch.Tensor:
            if self.padding == "center":
                return torch.istft(
                    spec,
                    self.n_fft,
                    self.hop_length,
                    self.win_length,
                    self.window,
                    center=True,
                )
            raise RuntimeError("Pinned Vocos config must use center-padded ISTFT")

    class _VocosISTFTHead(nn.Module):
        def __init__(
            self,
            dim: int,
            n_fft: int,
            hop_length: int,
            padding: str = "center",
        ) -> None:
            super().__init__()
            self.out = nn.Linear(dim, n_fft + 2)
            self.istft = _VocosISTFT(
                n_fft=n_fft,
                hop_length=hop_length,
                win_length=n_fft,
                padding=padding,
            )

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            x = self.out(x).transpose(1, 2)
            mag, phase = x.chunk(2, dim=1)
            mag = torch.exp(mag)
            mag = torch.clip(mag, max=1e2)
            cos_p = torch.cos(phase)
            sin_p = torch.sin(phase)
            spec = mag * (cos_p + 1j * sin_p)
            return self.istft(spec)

    class _VocosDecoder(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.backbone = _VocosBackbone(
                input_channels=100,
                dim=512,
                intermediate_dim=1536,
                num_layers=8,
            )
            self.head = _VocosISTFTHead(
                dim=512,
                n_fft=1024,
                hop_length=256,
                padding="center",
            )

        @torch.inference_mode()
        def decode(self, features: torch.Tensor) -> torch.Tensor:
            return self.head(self.backbone(features))

    def _build_runtime(
        cfg: Dict[str, Any],
        vocab_path: str,
        weights_path: str,
        vocos_weights_path: str,
        device: str,
    ) -> Any:
        from safetensors.torch import load_file

        vocab_char_map, vocab_size = _f5_get_tokenizer(vocab_path)
        log.info("IndicF5 runtime: vocab=%d tokens", vocab_size)
        t0 = time.time()
        ema_model = _F5CFM(
            transformer=_F5DiT(
                dim=1024,
                depth=22,
                heads=16,
                ff_mult=2,
                text_dim=512,
                conv_layers=4,
                text_num_embeds=vocab_size,
                mel_dim=100,
            ),
            mel_spec_kwargs=dict(
                n_fft=1024,
                hop_length=256,
                win_length=1024,
                n_mel_channels=100,
                target_sample_rate=24000,
            ),
            vocab_char_map=vocab_char_map,
        )
        state_dict = load_file(weights_path, device="cpu")
        ema_state: Dict[str, torch.Tensor] = {}
        vocoder_state: Dict[str, torch.Tensor] = {}
        for key, value in state_dict.items():
            if key.startswith("ema_model._orig_mod."):
                ema_state[key[len("ema_model._orig_mod.") :]] = value
            elif key.startswith("ema_model."):
                ema_state[key[len("ema_model.") :]] = value
            elif key.startswith("vocoder._orig_mod."):
                vocoder_state[key[len("vocoder._orig_mod.") :]] = value
            elif key.startswith("vocoder."):
                vocoder_state[key[len("vocoder.") :]] = value
        del state_dict
        for legacy_key in (
            "mel_spec.mel_stft.mel_scale.fb",
            "mel_spec.mel_stft.spectrogram.window",
        ):
            ema_state.pop(legacy_key, None)
        for key in list(ema_state):
            if key.startswith("mel_spec."):
                ema_state.pop(key, None)
        ema_model.load_state_dict(ema_state, strict=True)
        del ema_state

        vocoder = _VocosDecoder()
        base_vocoder_state = torch.load(
            vocos_weights_path, map_location="cpu", weights_only=True
        )
        merged_vocoder_state: Dict[str, torch.Tensor] = {}
        for key, value in base_vocoder_state.items():
            if key.startswith("backbone.") or key.startswith("head."):
                merged_vocoder_state[key] = value
        for key, value in vocoder_state.items():
            if key.startswith("feature_extractor."):
                continue
            if key.startswith("backbone.") or key.startswith("head."):
                merged_vocoder_state[key] = value
        vocoder.load_state_dict(merged_vocoder_state, strict=True)
        del base_vocoder_state, merged_vocoder_state, vocoder_state

        actual_device = "cpu"
        if device == "cuda" and torch.cuda.is_available():
            try:
                ema_model = ema_model.to("cuda")
                vocoder = vocoder.to("cuda")
                actual_device = "cuda"
            except Exception as move_exc:
                log.warning(
                    "IndicF5 CUDA placement failed (%s); keeping on CPU float32",
                    move_exc,
                )
                ema_model = ema_model.to("cpu")
                vocoder = vocoder.to("cpu")
                actual_device = "cpu"
        else:
            ema_model = ema_model.to("cpu")
            vocoder = vocoder.to("cpu")
        ema_model.eval()
        vocoder.eval()
        gc.collect()
        if torch.cuda.is_available() and actual_device == "cuda":
            torch.cuda.empty_cache()
        log.info(
            "IndicF5 inline runtime weights loaded in %.1fs (device=%s)",
            time.time() - t0,
            actual_device,
        )
        return _IndicF5Runtime(
            cfg=cfg,
            ema_model=ema_model,
            vocoder=vocoder,
            device=actual_device,
            defs=_INDICF5_RUNTIME_DEFS_LOCAL,
        )

    def _infer_batch_process(
        ref_audio: Tuple[torch.Tensor, int],
        ref_text: str,
        gen_text_batches: List[str],
        model_obj: Any,
        vocoder: Any,
        speed: float,
        device: str,
    ) -> Tuple[Optional[np.ndarray], Optional[int], Optional[np.ndarray]]:
        target_sample_rate = 24000
        target_rms = 0.1
        cross_fade_duration = 0.15
        hop_length = 256
        nfe_step = 32
        cfg_strength = 2.0
        sway_sampling_coef = -1.0
        audio, sr = ref_audio
        if audio.shape[0] > 1:
            audio = torch.mean(audio, dim=0, keepdim=True)
        rms = torch.sqrt(torch.mean(torch.square(audio)))
        if rms < 1e-12:
            raise ValueError("IndicF5 reference audio is silent")
        if rms < target_rms:
            audio = audio * target_rms / rms
        if sr != target_sample_rate:
            import torchaudio

            resampler = torchaudio.transforms.Resample(sr, target_sample_rate)
            audio = resampler(audio)
        audio = audio.to(device)
        generated_waves: List[np.ndarray] = []
        spectrograms: List[np.ndarray] = []
        if len(ref_text[-1].encode("utf-8")) == 1:
            ref_text = ref_text + " "

        for gen_text in gen_text_batches:
            local_speed = speed
            if len(gen_text.encode("utf-8")) < 10:
                local_speed = 0.3
            text_list = [ref_text + gen_text]
            final_text_list = [_f5_text_to_char_list(t) for t in text_list]
            ref_audio_len = audio.shape[-1] // hop_length
            ref_text_len = len(ref_text.encode("utf-8"))
            gen_text_len = len(gen_text.encode("utf-8"))
            if ref_text_len <= 0:
                raise ValueError("IndicF5 reference transcript is empty")
            duration = ref_audio_len + int(
                ref_audio_len / ref_text_len * gen_text_len / local_speed
            )
            with torch.inference_mode():
                generated, _ = model_obj.sample(
                    cond=audio,
                    text=final_text_list,
                    duration=duration,
                    steps=nfe_step,
                    cfg_strength=cfg_strength,
                    sway_sampling_coef=sway_sampling_coef,
                )
                generated = generated.to(torch.float32)
                generated = generated[:, ref_audio_len:, :]
                generated_mel_spec = generated.permute(0, 2, 1)
                generated_wave = vocoder.decode(generated_mel_spec)
                if rms < target_rms:
                    generated_wave = generated_wave * rms.to(generated_wave.device) / target_rms
                generated_wave = generated_wave.squeeze().cpu().numpy()
                spectrograms.append(generated_mel_spec[0].cpu().numpy())
                generated_waves.append(generated_wave)

        if not generated_waves:
            return None, target_sample_rate, None
        if cross_fade_duration <= 0:
            final_wave = np.concatenate(generated_waves)
        else:
            final_wave = generated_waves[0]
            for next_wave in generated_waves[1:]:
                prev_wave = final_wave
                cross_fade_samples = int(cross_fade_duration * target_sample_rate)
                cross_fade_samples = min(cross_fade_samples, len(prev_wave), len(next_wave))
                if cross_fade_samples <= 0:
                    final_wave = np.concatenate([prev_wave, next_wave])
                    continue
                prev_overlap = prev_wave[-cross_fade_samples:]
                next_overlap = next_wave[:cross_fade_samples]
                fade_out = np.linspace(1, 0, cross_fade_samples)
                fade_in = np.linspace(0, 1, cross_fade_samples)
                cross_faded_overlap = prev_overlap * fade_out + next_overlap * fade_in
                final_wave = np.concatenate(
                    [
                        prev_wave[:-cross_fade_samples],
                        cross_faded_overlap,
                        next_wave[cross_fade_samples:],
                    ]
                )
        combined_spectrogram = np.concatenate(spectrograms, axis=1)
        return final_wave, target_sample_rate, combined_spectrogram

    def _infer_process(
        ref_audio: str,
        ref_text: str,
        gen_text: str,
        model_obj: Any,
        vocoder: Any,
        speed: float,
        device: str,
    ) -> Tuple[Optional[np.ndarray], int, Optional[np.ndarray]]:
        import torchaudio

        audio, sr = torchaudio.load(ref_audio)
        audio_seconds = audio.shape[-1] / sr
        ref_text_bytes = len(ref_text.encode("utf-8"))
        if audio_seconds <= 0:
            raise ValueError("IndicF5 reference audio has zero duration")
        max_chars = int(ref_text_bytes / audio_seconds * (25 - audio_seconds))
        if max_chars <= 0:
            max_chars = 20
        gen_text_batches = _f5_chunk_text(gen_text, max_chars=max_chars)
        return _infer_batch_process(
            (audio, sr),
            ref_text,
            gen_text_batches,
            model_obj,
            vocoder,
            speed=speed,
            device=device,
        )

    _INDICF5_RUNTIME_DEFS_LOCAL = {
        "DiT": _F5DiT,
        "CFM": _F5CFM,
        "VocosDecoder": _VocosDecoder,
        "build_runtime": _build_runtime,
        "infer_process": _infer_process,
        "infer_batch_process": _infer_batch_process,
        "apply_rotary_pos_emb": _apply_rotary_pos_emb,
        "precompute_freqs_cis": _precompute_freqs_cis,
    }
    _INDICF5_RUNTIME_DEFS = _INDICF5_RUNTIME_DEFS_LOCAL
    return _INDICF5_RUNTIME_DEFS


class _IndicF5Runtime:
    """Callable IndicF5 synthesizer backed by the sidecar-owned inline runtime."""

    sampling_rate = 24000

    def __init__(
        self,
        cfg: Dict[str, Any],
        ema_model: Any,
        vocoder: Any,
        device: str,
        defs: Dict[str, Any],
    ) -> None:
        self.config = cfg
        self.ema_model = ema_model
        self.vocoder = vocoder
        self.device = device
        self._defs = defs
        self.remove_sil = bool(cfg.get("remove_sil", True))
        raw_speed = os.environ.get("INDICF5_SPEED", "").strip()
        if raw_speed:
            try:
                self.speed = float(raw_speed)
            except ValueError:
                log.warning("Ignoring invalid INDICF5_SPEED=%r", raw_speed)
                self.speed = float(cfg.get("speed", 1.0) or 1.0)
        else:
            self.speed = float(cfg.get("speed", 1.0) or 1.0)
        if self.speed <= 0:
            self.speed = 1.0
        self.model_revision = PINNED_INDICF5_REVISION

    def _remove_silence(self, arr: np.ndarray) -> np.ndarray:
        try:
            from pydub import AudioSegment, silence
        except Exception as exc:
            log.warning(
                "IndicF5 silence trimming unavailable (%s); keeping generated audio",
                exc,
            )
            return arr
        try:
            pcm16 = np.round(np.clip(arr, -1.0, 1.0) * 32767.0).astype(np.int16)
            seg = AudioSegment(
                pcm16.tobytes(),
                sample_width=2,
                frame_rate=self.sampling_rate,
                channels=1,
            )
            non_silent_segs = silence.split_on_silence(
                seg,
                min_silence_len=1000,
                silence_thresh=-50,
                keep_silence=500,
                seek_step=10,
            )
            if not non_silent_segs:
                return arr
            combined = AudioSegment.silent(duration=0)
            for part in non_silent_segs:
                combined += part
            trimmed = (
                np.array(combined.get_array_of_samples(), dtype=np.int16).astype(np.float32)
                / 32768.0
            )
            return trimmed if trimmed.size else arr
        except Exception as exc:
            log.warning(
                "IndicF5 silence trimming failed (%s); keeping generated audio",
                exc,
            )
            return arr

    def __call__(
        self,
        text: str,
        ref_audio_path: Optional[str] = None,
        ref_text: Optional[str] = None,
        speed: Optional[float] = None,
    ) -> np.ndarray:
        if not ref_audio_path:
            raise ValueError(
                "IndicF5 is a voice-cloning backend and requires reference_audio"
            )
        if not os.path.exists(str(ref_audio_path)):
            raise FileNotFoundError(
                f"IndicF5 reference audio file not found: {ref_audio_path}"
            )
        ref_text_clean = str(ref_text or "").strip()
        if not ref_text_clean:
            duration: Optional[float] = None
            try:
                import torchaudio

                info = torchaudio.info(str(ref_audio_path))
                if getattr(info, "sample_rate", 0):
                    duration = float(info.num_frames) / float(info.sample_rate)
            except Exception:
                duration = None
            validated, reason = auto_transcribe_reference(
                str(ref_audio_path), None, duration
            )
            if not validated:
                raise ValueError(
                    "IndicF5 requires reference_transcript; automatic transcription "
                    f"was unavailable or rejected ({reason})"
                )
            ref_text_clean = validated
            _LAST_SYNTH_META["reference_transcript_source"] = "auto"
        final_ref_text = _f5_finalize_ref_text(ref_text_clean)
        effective_speed = float(speed) if speed is not None else self.speed
        if effective_speed <= 0:
            effective_speed = 1.0
        import torch

        with torch.inference_mode():
            final_wave, sr, _ = self._defs["infer_process"](
                str(ref_audio_path),
                final_ref_text,
                str(text),
                self.ema_model,
                self.vocoder,
                speed=effective_speed,
                device=self.device,
            )
        if final_wave is None or np.asarray(final_wave).size == 0:
            raise RuntimeError("IndicF5 produced no audio")
        arr = np.asarray(final_wave, dtype=np.float32).reshape(-1)
        arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
        if self.remove_sil:
            arr = self._remove_silence(arr)
        rms = float(np.sqrt(np.mean(arr.astype(np.float64) ** 2))) if arr.size else 0.0
        if rms > 1e-7:
            arr = (arr * np.float32(REF_TARGET_RMS / rms)).astype(np.float32)
        arr = np.clip(arr, -0.999, 0.999).astype(np.float32)
        return np.ascontiguousarray(arr)


def _load_indicf5(device: str) -> bool:
    """Load IndicF5 with the sidecar-owned inline F5/Vocos runtime.

    The default `Aditya02/IndicF5` mirror is an unverified community copy of
    AI4Bharat/IndicF5. VoxForge never executes repository Python code or the
    mirror's bundled f5_tts overlay: weights, vocab, and the pinned Vocos decoder
    are read as data files after SHA-256 verification. Loading remains opt-in via
    `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` and the default repo stays pinned.
    """
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _LOAD_ERROR
    if not _indicf5_remote_code_allowed():
        _LOAD_ERROR = (
            "IndicF5 is disabled by default; set VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1 "
            "to enable the sidecar-owned inline IndicF5 runtime"
        )
        log.warning("%s", _LOAD_ERROR)
        return False
    try:
        missing = [name for name in _INDICF5_RUNTIME_MODULES if not _module_available(name)]
        if missing:
            _LOAD_ERROR = (
                "IndicF5 runtime dependencies are missing: "
                + ", ".join(missing)
                + ". Install the pinned IndicF5 runtime packages."
            )
            log.warning("%s", _LOAD_ERROR)
            return False
        repo = (os.environ.get("INDICF5_MODEL", "").strip() or DEFAULT_INDICF5_MODEL)
        log.info("Loading IndicF5 (%s) on %s...", repo, device)
        cfg, _config_path, vocab_path, weights_path, vocos_config, vocos_weights = (
            _resolve_indicf5_files(repo)
        )
        defs = _get_indicf5_runtime_defs()
        runtime = defs["build_runtime"](
            cfg,
            vocab_path,
            weights_path,
            vocos_weights,
            device,
        )
        _tts_model = runtime
        ACTIVE_BACKEND = "indicf5"
        ACTIVE_DEVICE = str(runtime.device)
        _LOAD_ERROR = None
        log.info("IndicF5 loaded (%s)", ACTIVE_DEVICE)
        return True
    except Exception as exc:
        _LOAD_ERROR = f"IndicF5 failed to load: {exc}"
        log.warning("IndicF5 unavailable: %s", exc)
        log.debug("IndicF5 load failure detail", exc_info=True)
        return False


def _load_canto(_device: str) -> bool:
    """Load Canto-TTS CPU-first Hong Kong Cantonese + English ONNX engine."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE
    try:
        from canto_tts import CantoTTS

        log.info("Loading Canto-TTS (typangaa/canto-tts-nano ONNX)...")
        _tts_model = CantoTTS()
        ACTIVE_BACKEND = "canto"
        ACTIVE_DEVICE = "cpu"
        log.info("Canto-TTS loaded (CPU ONNX)")
        return True
    except Exception as exc:
        log.debug("Canto-TTS unavailable: %s", exc)
        return False


# --- Portable .voxpack bake support -------------------------------------
# Pinned Pocket TTS Multilingual release used to encode portable voice states.
POCKET_MULTILINGUAL_MODEL_ID = "Thanushttk/pocket-tts-multilingual"
POCKET_MULTILINGUAL_REVISION = "80c7f2835138c62750d76a93d4333c5c5bb6a754"
POCKET_MULTILINGUAL_CONFIG_SHA256 = (
    "80788a8610630185fc4d83769bdfac52c4c5ec39d46134726ee1f3599a48973b"
)
POCKET_MULTILINGUAL_WEIGHTS_SHA256 = (
    "0b30651a2efc229386076c85e241ded3059d9257652b86572a1a16e7550be09f"
)
POCKET_MULTILINGUAL_TOKENIZER_SHA256 = (
    "7cdecfa73a9476e4ef7c009ceacfa1d461bbcbc23b185113879855cde23be9cf"
)
POCKET_MULTILINGUAL_RUNTIME_VERSION = "4.0.1"
POCKET_MULTILINGUAL_MAX_STATE_BYTES = 32 * 1024 * 1024
_VOXPACK_MAX_REF_AUDIO_BYTES = 25 * 1024 * 1024
_VOXPACK_TARGET_SAMPLE_RATE = 24000
_VOXPACK_LEGACY_PCM_SAMPLE_RATE = 24000
_VOXPACK_MIN_LEGACY_PCM_BYTES = 4800
_VOXPACK_AUDIO_CONTAINER_PREFIXES = (
    b"RIFF",
    b"RIFX",
    b"RF64",
    b"fLaC",
    b"OggS",
    b"ID3",
    b"\xff\xfb",
    b"\xff\xf3",
    b"\xff\xf2",
    b"\xff\xfa",
)
_POCKET_LOCAL_PATH_KEYS = frozenset(
    {"weights_path", "weights_path_without_voice_cloning", "tokenizer_path"}
)
_POCKET_BAKE_MODEL: Any = None
_POCKET_BAKE_MODEL_KEY: Optional[Tuple[str, str, str]] = None
_POCKET_BAKE_CONFIG_DIR: Optional[str] = None
_pocket_bake_lock = threading.Lock()


def _voxpack_strip_audio_prefix(raw: str) -> str:
    payload = raw.strip()
    if payload.startswith("data:") and "," in payload:
        payload = payload.split(",", 1)[1].strip()
    return payload


def _voxpack_decode_hex_candidate(payload: str) -> Optional[bytes]:
    if len(payload) < 2 or len(payload) % 2 != 0:
        return None
    if not all(ch in "0123456789abcdefABCDEF" for ch in payload):
        return None
    try:
        return bytes.fromhex(payload)
    except ValueError:
        return None


def _voxpack_decode_base64_candidate(payload: str) -> Optional[bytes]:
    compact = "".join(payload.split())
    if not compact or len(compact) % 4 == 1:
        return None
    padded = compact + "=" * (-len(compact) % 4)
    try:
        return base64.b64decode(padded, altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        return None


def _voxpack_looks_like_audio_container(data: bytes) -> bool:
    if any(data.startswith(prefix) for prefix in _VOXPACK_AUDIO_CONTAINER_PREFIXES):
        return True
    return len(data) >= 12 and data[4:8] == b"ftyp"


def _voxpack_decode_audio_candidates(
    raw_payload: str, field_name: str = "reference_audio"
) -> List[bytes]:
    payload = _voxpack_strip_audio_prefix(raw_payload)
    if not payload:
        raise ValueError(f"{field_name} is empty")
    if len(payload) > 2 * _VOXPACK_MAX_REF_AUDIO_BYTES + 4096:
        raise ValueError(f"{field_name} exceeds 25 MB limit")

    decoded: List[bytes] = []
    for candidate in (
        _voxpack_decode_hex_candidate(payload),
        _voxpack_decode_base64_candidate(payload),
    ):
        if candidate is None or not candidate or candidate in decoded:
            continue
        if len(candidate) > _VOXPACK_MAX_REF_AUDIO_BYTES:
            raise ValueError(f"{field_name} exceeds 25 MB limit")
        decoded.append(candidate)

    if not decoded:
        raise ValueError(f"Invalid base64 or hex encoding in {field_name}")

    return sorted(
        decoded, key=lambda item: 0 if _voxpack_looks_like_audio_container(item) else 1
    )


def _voxpack_pcm_to_mono_float(audio_bytes: bytes) -> Tuple[np.ndarray, int]:
    if audio_bytes[:4] == b"RIFF" and audio_bytes[8:12] == b"WAVE":
        try:
            with wave.open(io.BytesIO(audio_bytes), "rb") as wf:
                channels = wf.getnchannels()
                sampwidth = wf.getsampwidth()
                rate = wf.getframerate()
                frames = wf.readframes(wf.getnframes())
        except wave.Error as exc:
            raise ValueError(f"Invalid WAV stream: {exc}") from exc

        if sampwidth == 2:
            samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        elif sampwidth == 4:
            samples = (
                np.frombuffer(frames, dtype=np.int32).astype(np.float32) / 2147483648.0
            )
        elif sampwidth == 1:
            samples = (
                np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0
            ) / 128.0
        else:
            raise ValueError(f"Unsupported WAV sample width: {sampwidth * 8}-bit")

        if channels > 1:
            samples = samples.reshape(-1, channels).mean(axis=1)
        return samples, rate

    try:
        import soundfile as sf
    except ImportError as exc:
        raise ValueError(
            "Reference audio must be WAV PCM (install soundfile for FLAC/OGG decoding)"
        ) from exc
    try:
        data, rate = sf.read(io.BytesIO(audio_bytes), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        return mono, int(rate)
    except Exception as exc:
        raise ValueError(f"Unrecognized or corrupt audio payload: {exc}") from exc


def _voxpack_wrap_legacy_pcm16_as_wav(raw_pcm: bytes) -> bytes:
    if len(raw_pcm) < _VOXPACK_MIN_LEGACY_PCM_BYTES or len(raw_pcm) % 2 != 0:
        raise ValueError("Legacy PCM16 audio payload is too short or not 16-bit aligned")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(_VOXPACK_LEGACY_PCM_SAMPLE_RATE)
        wf.writeframes(raw_pcm)
    return buf.getvalue()


def _voxpack_normalize_audio_bytes_to_wav(raw_audio: bytes) -> bytes:
    """Remove DC/rumble, trim silence, anti-alias resample to 24 kHz mono, and peak-normalize."""
    samples, src_rate = _voxpack_pcm_to_mono_float(raw_audio)
    if samples.size == 0 or src_rate <= 0:
        raise ValueError("Reference audio contains no audio samples")

    # 1. Remove DC offset so silence trimming and encoder features stay centered.
    samples = samples - float(np.mean(samples))

    # 2. High-pass rumble removal (80 Hz) and anti-aliased resampling when torchaudio is available.
    used_torchaudio = False
    try:
        import torch
        import torchaudio

        t = torch.from_numpy(np.ascontiguousarray(samples, dtype=np.float32)).unsqueeze(0)
        if src_rate >= 400:
            t = torchaudio.functional.highpass_biquad(t, src_rate, 80.0)
        if src_rate != _VOXPACK_TARGET_SAMPLE_RATE and t.shape[-1] > 1:
            t = torchaudio.functional.resample(t, src_rate, _VOXPACK_TARGET_SAMPLE_RATE)
        samples = t.squeeze(0).numpy().astype(np.float32)
        src_rate = _VOXPACK_TARGET_SAMPLE_RATE
        used_torchaudio = True
    except Exception:
        used_torchaudio = False

    if not used_torchaudio and src_rate != _VOXPACK_TARGET_SAMPLE_RATE and samples.size > 1:
        new_len = max(
            1, int(round(samples.size * _VOXPACK_TARGET_SAMPLE_RATE / src_rate))
        )
        old_idx = np.linspace(0.0, 1.0, samples.size, dtype=np.float64)
        new_idx = np.linspace(0.0, 1.0, new_len, dtype=np.float64)
        samples = np.interp(new_idx, old_idx, samples).astype(np.float32)
        src_rate = _VOXPACK_TARGET_SAMPLE_RATE

    # 3. RMS-frame silence trim (falls back to sample-amplitude threshold on short clips).
    win = max(1, int(0.02 * src_rate))
    n_frames = samples.size // win
    trimmed = False
    if n_frames > 4:
        frames = samples[: n_frames * win].reshape(n_frames, win)
        rms_f = np.sqrt(np.mean(frames ** 2, axis=1))
        thr = max(0.006, float(np.max(rms_f)) * 0.04)
        active = np.where(rms_f > thr)[0]
        if active.size > 0:
            first_slice_start = int(active[0]) * win
            first_slice = np.abs(samples[first_slice_start : min(samples.size, first_slice_start + win)])
            lead_hits = np.where(first_slice > 0.004)[0]
            first_sample = first_slice_start + (int(lead_hits[0]) if lead_hits.size > 0 else 0)

            last_slice_start = int(active[-1]) * win
            last_slice = np.abs(samples[last_slice_start : min(samples.size, last_slice_start + win)])
            trail_hits = np.where(last_slice > 0.004)[0]
            last_sample = last_slice_start + (
                int(trail_hits[-1]) if trail_hits.size > 0 else max(0, last_slice.size - 1)
            )

            start = max(0, first_sample - int(0.05 * src_rate))
            end = min(samples.size, last_sample + int(0.08 * src_rate))
            samples = samples[start:end]
            trimmed = True
    if not trimmed:
        non_silent = np.where(np.abs(samples) > 0.004)[0]
        if non_silent.size > 0:
            pad = min(int(0.05 * src_rate), int(non_silent[0]))
            start = max(0, int(non_silent[0]) - pad)
            end = min(samples.size, int(non_silent[-1]) + int(0.08 * src_rate))
            samples = samples[start:end]

    # 4. Peak-normalize to 0.92 (matches portable .voxpack receiver contract).
    peak = float(np.max(np.abs(samples)))
    if peak > 1e-6:
        samples = (samples / peak) * 0.92

    pcm16 = np.clip(samples * 32767.0, -32768, 32767).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(_VOXPACK_TARGET_SAMPLE_RATE)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def normalize_voxpack_reference_audio(
    raw_payload: str, field_name: str = "reference_audio"
) -> bytes:
    """Decode supported audio encodings into normalized 24 kHz mono WAV bytes."""
    candidates = _voxpack_decode_audio_candidates(raw_payload, field_name)
    last_error: Optional[ValueError] = None
    for candidate in candidates:
        try:
            return _voxpack_normalize_audio_bytes_to_wav(candidate)
        except ValueError as exc:
            last_error = exc

    hex_candidate = _voxpack_decode_hex_candidate(
        _voxpack_strip_audio_prefix(raw_payload)
    )
    if (
        hex_candidate is not None
        and len(hex_candidate) >= _VOXPACK_MIN_LEGACY_PCM_BYTES
        and len(hex_candidate) % 2 == 0
    ):
        try:
            return _voxpack_normalize_audio_bytes_to_wav(
                _voxpack_wrap_legacy_pcm16_as_wav(hex_candidate)
            )
        except ValueError as exc:
            last_error = exc

    detail = str(last_error) if last_error is not None else "unrecognized audio payload"
    raise ValueError(f"{field_name}: {detail}")


def _pocket_runtime_version() -> str:
    try:
        from importlib.metadata import version

        return version("pocket-tts")
    except Exception as exc:  # noqa: BLE001 - package metadata may be absent
        raise ValueError(
            f"pocket-tts {POCKET_MULTILINGUAL_RUNTIME_VERSION} is required "
            "for .voxpack baking"
        ) from exc


def _resolve_pocket_bake_config(
    config_path: Path,
    weights_path: Path,
    tokenizer_path: Path,
    temp_dir: Path,
) -> Path:
    """Copy pinned Pocket config to temp with every local path made absolute."""
    try:
        import yaml
    except ImportError as exc:  # pragma: no cover - optional runtime dependency
        raise ValueError("pocket-tts baking requires PyYAML") from exc

    if _sha256_file(config_path) != POCKET_MULTILINGUAL_CONFIG_SHA256:
        raise ValueError(
            "Pocket TTS multilingual config.yaml SHA-256 does not match the pinned release"
        )
    try:
        raw = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as exc:
        raise ValueError(f"Could not read Pocket TTS config '{config_path}': {exc}") from exc
    if not isinstance(raw, dict):
        raise ValueError(f"Pocket TTS config '{config_path}' is not a mapping")

    supplied_weights = weights_path.resolve()
    supplied_tokenizer = tokenizer_path.resolve()
    referenced_weights: List[Path] = []
    referenced_tokenizers: List[Path] = []

    def _walk(node: Dict[str, Any]) -> None:
        for key, value in list(node.items()):
            if isinstance(value, dict):
                _walk(value)
                continue
            if not isinstance(value, str) or key not in _POCKET_LOCAL_PATH_KEYS:
                continue
            cleaned = value.strip()
            if not cleaned:
                continue
            lowered = cleaned.lower()
            if lowered.startswith(("http://", "https://", "hf://")):
                raise ValueError(
                    "Pocket TTS multilingual config references a remote file; "
                    "automatic weight downloads are disabled"
                )
            candidate = Path(cleaned)
            if not candidate.is_absolute():
                candidate = config_path.parent / candidate
            resolved = candidate.resolve()
            if not resolved.is_file():
                raise ValueError(
                    f"Pocket TTS config references missing file '{cleaned}'"
                )
            if key == "tokenizer_path":
                referenced_tokenizers.append(resolved)
            else:
                referenced_weights.append(resolved)
            node[key] = str(resolved)

    _walk(raw)
    if not referenced_weights or any(
        path != supplied_weights for path in referenced_weights
    ):
        raise ValueError(
            "Pocket TTS config weight path does not match the pinned weights file"
        )
    if not referenced_tokenizers or any(
        path != supplied_tokenizer for path in referenced_tokenizers
    ):
        raise ValueError(
            "Pocket TTS config tokenizer path does not match the pinned tokenizer file"
        )
    if _sha256_file(supplied_weights) != POCKET_MULTILINGUAL_WEIGHTS_SHA256:
        raise ValueError(
            "Pocket TTS multilingual model.safetensors SHA-256 does not match the pinned release"
        )
    if _sha256_file(supplied_tokenizer) != POCKET_MULTILINGUAL_TOKENIZER_SHA256:
        raise ValueError(
            "Pocket TTS multilingual tokenizer.model SHA-256 does not match the pinned release"
        )

    temp_dir.mkdir(parents=True, exist_ok=True)
    resolved_config = temp_dir / "config.yaml"
    try:
        resolved_config.write_text(
            yaml.safe_dump(raw, sort_keys=False), encoding="utf-8"
        )
    except OSError as exc:
        raise ValueError(f"Could not write resolved Pocket TTS config: {exc}") from exc
    return resolved_config


def _load_pocket_bake_model(
    config_path: Path, weights_path: Path, tokenizer_path: Path
) -> Any:
    global _POCKET_BAKE_MODEL, _POCKET_BAKE_MODEL_KEY, _POCKET_BAKE_CONFIG_DIR
    runtime_version = _pocket_runtime_version()
    if runtime_version != POCKET_MULTILINGUAL_RUNTIME_VERSION:
        raise ValueError(
            f"pocket-tts runtime {POCKET_MULTILINGUAL_RUNTIME_VERSION} is required "
            f"for .voxpack baking; found {runtime_version}"
        )
    key = (
        str(config_path.resolve()),
        str(weights_path.resolve()),
        str(tokenizer_path.resolve()),
    )
    if _POCKET_BAKE_MODEL is not None and _POCKET_BAKE_MODEL_KEY == key:
        return _POCKET_BAKE_MODEL
    temp_dir = Path(tempfile.mkdtemp(prefix="voxforge-pocket-bake-"))
    try:
        resolved_config = _resolve_pocket_bake_config(
            config_path, weights_path, tokenizer_path, temp_dir
        )
        from pocket_tts import TTSModel

        model = TTSModel.load_model(config=str(resolved_config), quantize=False)
        if hasattr(model, "max_decoder_frames_per_call"):
            model.max_decoder_frames_per_call = 1
        sample_rate = int(getattr(model, "sample_rate", 0))
        if sample_rate <= 0:
            raise ValueError("Pocket TTS returned an invalid sample rate")
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
    previous_dir = _POCKET_BAKE_CONFIG_DIR
    _POCKET_BAKE_MODEL = model
    _POCKET_BAKE_MODEL_KEY = key
    _POCKET_BAKE_CONFIG_DIR = str(temp_dir)
    if previous_dir and previous_dir != str(temp_dir):
        shutil.rmtree(previous_dir, ignore_errors=True)
    return model


def bake_pocket_voice_pack(body: Dict[str, Any]) -> Dict[str, Any]:
    """Encode a normalized reference WAV into pinned Pocket TTS voice state."""
    ref_raw = body.get("reference_audio")
    if ref_raw is None:
        ref_raw = body.get("reference_audio_base64")
    if not isinstance(ref_raw, str) or not ref_raw.strip():
        raise ValueError("Missing 'reference_audio' field")

    model_body = body.get("model") if isinstance(body.get("model"), dict) else body

    def _required_path(field_name: str) -> Path:
        value = model_body.get(field_name)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"Missing '{field_name}' field")
        path = Path(value.strip())
        if not path.is_file():
            raise ValueError(f"Pinned Pocket TTS file not found for '{field_name}'")
        return path

    config_path = _required_path("config_path")
    weights_path = _required_path("weights_path")
    tokenizer_path = _required_path("tokenizer_path")

    normalized_wav = normalize_voxpack_reference_audio(ref_raw)
    reference_sha256 = hashlib.sha256(normalized_wav).hexdigest()

    with _pocket_bake_lock:
        model = _load_pocket_bake_model(config_path, weights_path, tokenizer_path)
        temp_dir = Path(tempfile.mkdtemp(prefix="voxforge-pocket-bake-ref-"))
        try:
            ref_path = temp_dir / "ref.wav"
            ref_path.write_bytes(normalized_wav)
            state = model.get_state_for_audio_prompt(str(ref_path), truncate=False)
            from pocket_tts import export_model_state

            state_path = temp_dir / "state.safetensors"
            export_model_state(state, str(state_path))
            state_bytes = state_path.read_bytes()
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    if not state_bytes:
        raise RuntimeError("Pocket TTS exported an empty voice state")
    if len(state_bytes) > POCKET_MULTILINGUAL_MAX_STATE_BYTES:
        raise RuntimeError("Pocket TTS exported a voice state larger than 32 MB")
    return {
        "state_base64": base64.b64encode(state_bytes).decode("ascii"),
        "state_sha256": hashlib.sha256(state_bytes).hexdigest(),
        "state_size_bytes": len(state_bytes),
        "reference_sha256": reference_sha256,
        "normalized_reference_bytes": len(normalized_wav),
        "normalized_reference_base64": base64.b64encode(normalized_wav).decode(
            "ascii"
        ),
        "runtime_version": POCKET_MULTILINGUAL_RUNTIME_VERSION,
        "model": {
            "id": POCKET_MULTILINGUAL_MODEL_ID,
            "revision": POCKET_MULTILINGUAL_REVISION,
        },
        "sample_rate": int(getattr(model, "sample_rate", 24000) or 24000),
        "tensor_count": 18,
    }


def _load_pocket(_device: str) -> bool:
    """Load Kyutai Pocket TTS (CPU-first; cloning depends on gated weights)."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _ACTIVE_MODEL_TAG, _POCKET_CLONING, _LOAD_ERROR
    try:
        from pocket_tts import TTSModel

        language = os.environ.get("POCKET_TTS_LANGUAGE", "english").strip() or "english"
        quantize = os.environ.get("POCKET_TTS_QUANTIZE", "").strip().lower() in (
            "1",
            "true",
            "yes",
            "on",
        )
        log.info("Loading Pocket TTS (language=%s, quantize=%s, CPU)...", language, quantize)
        model = TTSModel.load_model(language=language, quantize=quantize)
        _POCKET_CLONING = bool(getattr(model, "has_voice_cloning", False))
        _tts_model = model
        ACTIVE_BACKEND = "pocket"
        ACTIVE_DEVICE = "cpu"
        _ACTIVE_MODEL_TAG = f"pocket:kyutai/{language}"
        _LOAD_ERROR = None
        log.info(
            "Pocket TTS loaded (CPU, cloning=%s, sample_rate=%s)",
            _POCKET_CLONING,
            getattr(model, "sample_rate", 24000),
        )
        return True
    except Exception as exc:
        _POCKET_CLONING = False
        log.debug("Pocket TTS unavailable: %s", exc)
        return False


def _load_voxcpm(device: str) -> bool:
    """Load VoxCPM2 in an isolated environment (heavy; not part of default pins)."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _ACTIVE_MODEL_TAG, _LOAD_ERROR
    try:
        from voxcpm import VoxCPM

        repo = os.environ.get("VOXCPM_MODEL", "openbmb/VoxCPM2").strip() or "openbmb/VoxCPM2"
        target_device = "cuda" if device == "cuda" else ("mps" if device == "mps" else "cpu")
        log.info("Loading VoxCPM (%s) on %s (denoiser off, compile off)...", repo, target_device)
        resolved_local_dir: Optional[str] = None
        if not _is_local_model_path(repo):
            resolved_local_dir = _materialize_hf_snapshot_without_symlinks(repo)
        load_target = resolved_local_dir or repo
        try:
            model = VoxCPM.from_pretrained(
                load_target,
                load_denoiser=False,
                optimize=False,
                device=target_device,
            )
        except Exception as v_exc:
            if (
                not resolved_local_dir
                and not _is_local_model_path(repo)
                and (
                    _is_untrusted_mount_point_error(v_exc)
                    or _is_incomplete_weight_error(str(v_exc))
                )
            ):
                resolved_local_dir = _materialize_hf_snapshot_without_symlinks(repo)
                if resolved_local_dir:
                    model = VoxCPM.from_pretrained(
                        resolved_local_dir,
                        load_denoiser=False,
                        optimize=False,
                        device=target_device,
                    )
                else:
                    raise
            else:
                raise
        actual_device = str(getattr(getattr(model, "tts_model", None), "device", target_device))
        _tts_model = model
        ACTIVE_BACKEND = "voxcpm"
        ACTIVE_DEVICE = actual_device
        _ACTIVE_MODEL_TAG = f"voxcpm:{repo}"
        _LOAD_ERROR = None
        log.info("VoxCPM loaded (%s)", actual_device)
        return True
    except Exception as exc:
        log.debug("VoxCPM unavailable: %s", exc)
        return False


_QWEN3_TTS_LANG_MAP = {
    "zh": "Chinese",
    "cmn": "Chinese",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "de": "German",
    "fr": "French",
    "ru": "Russian",
    "pt": "Portuguese",
    "es": "Spanish",
    "it": "Italian",
}


def _resolve_qwen3_tts_language(code: str) -> Optional[str]:
    prefix = (code or "").strip().lower().split("-")[0].split("_")[0]
    return _QWEN3_TTS_LANG_MAP.get(prefix)


def _load_qwen3_tts(device: str) -> bool:
    """Load Apache-2.0 Qwen3-TTS in an isolated environment (transformers==4.57.3)."""
    global _tts_model, ACTIVE_BACKEND, ACTIVE_DEVICE, _ACTIVE_MODEL_TAG, _LOAD_ERROR
    try:
        from qwen_tts import Qwen3TTSModel

        repo = (
            os.environ.get("QWEN3_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-Base").strip()
            or "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
        )
        torch_mod = sys.modules.get("torch")
        if torch_mod is None:
            import torch as torch_mod  # type: ignore

        if device == "cuda":
            device_map = "cuda:0"
            dtype = getattr(torch_mod, "bfloat16", getattr(torch_mod, "float16", None))
            if hasattr(torch_mod, "cuda") and torch_mod.cuda.is_available():
                is_bf16 = getattr(torch_mod.cuda, "is_bf16_supported", lambda: False)()
                if not is_bf16:
                    dtype = torch_mod.float16
        elif device == "mps":
            device_map = "mps"
            dtype = torch_mod.float16
        else:
            device_map = "cpu"
            dtype = torch_mod.float32

        resolved_local_dir: Optional[str] = None
        if not _is_local_model_path(repo):
            resolved_local_dir = _materialize_hf_snapshot_without_symlinks(repo)
        load_target = resolved_local_dir or repo

        kwargs: Dict[str, Any] = {"device_map": device_map}
        if dtype is not None:
            kwargs["dtype"] = dtype

        log.info("Loading Qwen3-TTS (%s) on %s...", repo, device_map)
        try:
            model = Qwen3TTSModel.from_pretrained(load_target, **kwargs)
        except Exception as q_exc:
            if (
                not resolved_local_dir
                and not _is_local_model_path(repo)
                and (
                    _is_untrusted_mount_point_error(q_exc)
                    or _is_incomplete_weight_error(str(q_exc))
                )
            ):
                resolved_local_dir = _materialize_hf_snapshot_without_symlinks(repo)
                if resolved_local_dir:
                    model = Qwen3TTSModel.from_pretrained(resolved_local_dir, **kwargs)
                else:
                    raise
            else:
                raise

        _tts_model = model
        ACTIVE_BACKEND = "qwen3_tts"
        ACTIVE_DEVICE = device
        _ACTIVE_MODEL_TAG = f"qwen3_tts:{repo}"
        _LOAD_ERROR = None
        log.info("Qwen3-TTS loaded (%s)", device)
        return True
    except Exception as exc:
        log.debug("Qwen3-TTS unavailable: %s", exc)
        return False


def load_backend(preferred: Optional[str] = None) -> bool:
    global ACTIVE_BACKEND, ACTIVE_DEVICE, _DEVICE_FALLBACK_REASON, _LOAD_ERROR, _tts_model
    global _ACTIVE_MODEL_TAG, _POCKET_CLONING
    _configure_runtime_resources()
    ACTIVE_BACKEND = None
    ACTIVE_DEVICE = None
    _ACTIVE_MODEL_TAG = None
    _tts_model = None
    _DEVICE_FALLBACK_REASON = None
    _LOAD_ERROR = None
    _POCKET_CLONING = False
    device = detect_device()
    order = (
        [preferred]
        if preferred
        else ["omnivoice", "chatterbox", "cosyvoice3", "cosyvoice", "f5tts", "kokoro", "kitten", "canto", "pocket"]
    )
    loaders = {
        "omnivoice": _load_omnivoice,
        "indicf5": _load_indicf5,
        "chatterbox": _load_chatterbox,
        "cosyvoice3": _load_cosyvoice3,
        "cosyvoice": _load_cosyvoice3,
        "f5tts": _load_f5tts,
        "kokoro": _load_kokoro,
        "kitten": _load_kitten,
        "canto": _load_canto,
        "pocket": _load_pocket,
        "voxcpm": _load_voxcpm,
        "qwen3_tts": _load_qwen3_tts,
    }
    for name in order:
        loader = loaders.get(name)
        if loader and loader(device):
            _LOAD_ERROR = None
            log.info(
                "Active neural backend: %s (device=%s%s)",
                ACTIVE_BACKEND,
                _current_device(),
                ", cloning capable" if _is_cloning_capable(ACTIVE_BACKEND) else "",
            )
            return True
        # A device fallback reason describes the active backend only. If this
        # loader failed (even after an internal CPU retry), clear it before
        # trying the next backend so /health never reports a stale fallback.
        _DEVICE_FALLBACK_REASON = None

    if preferred and not _LOAD_ERROR:
        _LOAD_ERROR = f"Requested backend '{preferred}' could not be loaded"
    elif not _LOAD_ERROR:
        _LOAD_ERROR = "No neural TTS backend loaded"
    log.warning("NO local neural TTS backend loaded: %s", _LOAD_ERROR)
    log.info("Install one of the following optional sidecar backends if desired (or use Runtime Setup):")
    log.info('  1. pip install "omnivoice==0.2.1" "torch==2.6.0" "torchaudio==2.6.0" "transformers==5.3.0"')
    log.info('  2. pip install "chatterbox-tts==0.1.7"')
    log.info('  3. pip install "kittenml==0.9.9" | pip install "canto-tts==0.1.4" | pip install "pocket-tts==4.0.1"')
    return False


# ---------------------------------------------------------------------------
# Studio Audio Safety & Broadcast Mastering DSP (Vectorized, Zero-Loop)
# ---------------------------------------------------------------------------


def sanitize_audio(samples: np.ndarray) -> np.ndarray:
    """Convert audio array to contiguous float32 with NaN/Inf safely zeroed."""
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        return np.zeros(0, dtype=np.float32)
    return np.ascontiguousarray(np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0), dtype=np.float32)


def downmix_to_mono(samples: np.ndarray) -> np.ndarray:
    """Downmix multi-channel audio without phase-cancelling inverted dual mics."""
    arr = sanitize_audio(samples)
    if arr.ndim == 1:
        return arr
    if arr.ndim > 2:
        arr = arr.reshape(arr.shape[0], -1)

    # Normalize layout to (num_samples, num_channels)
    if arr.shape[0] < arr.shape[1] and arr.shape[0] <= 8:
        arr = arr.T

    if arr.shape[1] == 1:
        return np.ascontiguousarray(arr[:, 0], dtype=np.float32)

    mixed = np.mean(arr, axis=1, dtype=np.float32)
    mixed_rms = float(np.sqrt(np.mean(mixed * mixed)))
    chan_rms = np.sqrt(np.mean(arr * arr, axis=0))
    loudest_idx = int(np.argmax(chan_rms))
    loudest_rms = float(chan_rms[loudest_idx])
    if loudest_rms > 1e-6 and mixed_rms < 0.5 * loudest_rms:
        return np.ascontiguousarray(arr[:, loudest_idx], dtype=np.float32)
    return np.ascontiguousarray(mixed, dtype=np.float32)


def apply_highpass_80hz(samples: np.ndarray, sample_rate: int = 24000, cutoff_hz: float = 80.0) -> np.ndarray:
    """2nd-order Butterworth 80Hz high-pass filter removing desk rumble and DC offset."""
    x = sanitize_audio(samples)
    if x.size < 4 or sample_rate <= 0 or cutoff_hz <= 0.0 or cutoff_hz >= 0.45 * sample_rate:
        return x

    x = x - np.mean(x, dtype=np.float32)
    try:
        from scipy.signal import butter, sosfilt

        sos = butter(2, cutoff_hz, btype="highpass", fs=float(sample_rate), output="sos")
        return sanitize_audio(sosfilt(sos, x))
    except Exception:
        w0 = 2.0 * math.pi * cutoff_hz / float(sample_rate)
        cos_w0 = math.cos(w0)
        alpha = math.sin(w0) / (2.0 * 0.70710678)
        a0 = 1.0 + alpha
        b0 = ((1.0 + cos_w0) * 0.5) / a0
        b1 = -(1.0 + cos_w0) / a0
        b2 = b0
        a1 = (-2.0 * cos_w0) / a0
        a2 = (1.0 - alpha) / a0

        y = np.empty_like(x)
        x1 = x2 = y1 = y2 = 0.0
        for i in range(x.shape[0]):
            x0 = float(x[i])
            y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            y[i] = y0
            x2, x1 = x1, x0
            y2, y1 = y1, y0
        return sanitize_audio(y)


def _fade_out_tail(samples: np.ndarray, sample_rate: int, fade_ms: float = 25.0) -> np.ndarray:
    if samples.size == 0 or sample_rate <= 0:
        return samples
    fade_len = min(samples.size, max(1, int(round(sample_rate * fade_ms / 1000.0))))
    if fade_len <= 1:
        return samples
    out = samples.copy()
    ramp = 0.5 * (1.0 + np.cos(np.linspace(0.0, np.pi, fade_len, dtype=np.float32)))
    out[-fade_len:] *= ramp
    return out


def remove_silence_safe(
    samples: np.ndarray,
    sample_rate: int = 24000,
    thresholds_dbfs: Tuple[float, ...] = (-50.0, -60.0, -70.0),
) -> np.ndarray:
    """Trim leading/trailing silence with a progressive dBFS ladder; never empties quiet speech."""
    x = sanitize_audio(samples)
    if x.size == 0 or sample_rate <= 0:
        return x

    hop = max(1, int(round(sample_rate * 0.02)))  # 20ms frames
    pad_samples = max(1, int(round(sample_rate * 0.06)))  # 60ms breathing room
    n_frames = max(1, x.shape[0] // hop)
    trimmed_len = n_frames * hop
    if trimmed_len == 0:
        return x

    frame_rms = np.sqrt(np.mean(x[:trimmed_len].reshape(n_frames, hop) ** 2, axis=1))
    min_keep = min(x.shape[0], int(round(sample_rate * 0.15)))

    for thresh_db in thresholds_dbfs:
        thresh_amp = 10.0 ** (thresh_db / 20.0)
        active = np.flatnonzero(frame_rms >= thresh_amp)
        if active.size == 0:
            continue
        start = max(0, int(active[0]) * hop - pad_samples)
        end = min(x.shape[0], int(active[-1] + 1) * hop + pad_samples)
        if end - start >= min_keep:
            return _fade_out_tail(np.ascontiguousarray(x[start:end]), sample_rate)

    return x


def trim_passage_to_pauses(
    samples: np.ndarray,
    sample_rate: int,
    start_idx: int,
    target_len: int,
) -> Tuple[int, int]:
    """Refine slice boundaries toward nearby low-energy pause frames to avoid mid-word cuts."""
    n = samples.shape[0]
    hop = max(1, int(round(sample_rate * 0.04)))
    search_radius = int(round(sample_rate * 0.75))

    def _nearest_pause(center: int) -> int:
        lo = max(0, center - search_radius)
        hi = min(n, center + search_radius)
        seg = samples[lo:hi]
        nf = seg.shape[0] // hop
        if nf < 2:
            return max(0, min(n, center))
        rms = np.sqrt(np.mean(seg[: nf * hop].reshape(nf, hop) ** 2, axis=1))
        min_frame = int(np.argmin(rms))
        return max(0, min(n, lo + min_frame * hop + hop // 2))

    s = _nearest_pause(start_idx)
    e = _nearest_pause(min(n, start_idx + target_len))
    if e <= s + int(round(sample_rate * 4.0)):
        return max(0, start_idx), min(n, start_idx + target_len)
    return s, e


def _reference_window_limits(backend: Optional[str] = None) -> Tuple[float, float]:
    """Return (max_aligned_seconds, best_window_seconds) for a sidecar backend."""
    effective = str(backend if backend is not None else (ACTIVE_BACKEND or "")).strip().lower()
    if effective in ("indicf5", "f5tts"):
        return INDICF5_REF_TEXT_MAX_SECONDS, INDICF5_TARGET_WINDOW_SECONDS
    return CLONE_REF_TEXT_MAX_SECONDS, TARGET_BEST_WINDOW_SECONDS


def prepare_reference_window(
    samples: np.ndarray,
    sample_rate: int,
    ref_transcript: Optional[str],
    backend: Optional[str] = None,
) -> Tuple[np.ndarray, Optional[str]]:
    """Select a clean aligned reference window and prevent transcript misalignment.

    OmniVoice slices clips over 20s; IndicF5 and legacy F5-TTS slice over 15s.
    Both pick the cleanest ~15s passage and drop the full-length transcript.
    """
    max_seconds, target_seconds = _reference_window_limits(backend)
    cleaned_text = strip_script_markup(ref_transcript)
    x = remove_silence_safe(samples, sample_rate=sample_rate)
    if x.size == 0 or sample_rate <= 0:
        return x, cleaned_text

    duration_s = float(x.shape[0]) / float(sample_rate)
    if duration_s <= max_seconds:
        return x, cleaned_text

    # Clip exceeds max aligned transcript length: select best ~15s passage via adaptive voiced gate
    target_len = min(x.shape[0], int(round(target_seconds * sample_rate)))
    hop = max(1, int(round(2.0 * sample_rate)))
    frame_step = max(1, int(round(0.04 * sample_rate)))
    peak_amp = float(np.max(np.abs(x))) if x.size > 0 else 0.0
    voiced_gate = max(SILENCE_FLOOR_AMP, peak_amp * 0.06)
    best_score = -1.0
    best_start = 0

    for start in range(0, max(1, x.shape[0] - target_len + 1), hop):
        seg = x[start : start + target_len]
        rms = float(np.sqrt(np.mean(seg * seg)))
        if rms < SILENCE_FLOOR_AMP:
            continue
        nf = seg.shape[0] // frame_step
        if nf > 0:
            frames = np.sqrt(np.mean(seg[: nf * frame_step].reshape(nf, frame_step) ** 2, axis=1))
            voiced_ratio = float(np.mean(frames >= voiced_gate))
            p95 = float(np.percentile(frames, 95))
        else:
            voiced_ratio = 1.0
            p95 = rms
        score = voiced_ratio * rms * (1.0 + min(2.0, p95 / max(rms, 1e-6)))
        if score > best_score:
            best_score = score
            best_start = start

    s, e = trim_passage_to_pauses(x, sample_rate, best_start, target_len)
    best_slice = remove_silence_safe(x[s:e], sample_rate=sample_rate)
    return best_slice, None


def _box_mean(values: np.ndarray, width: int) -> np.ndarray:
    n = values.shape[0]
    if n == 0 or width <= 1:
        return values.astype(np.float32, copy=True)
    half = width // 2
    padded = np.pad(values.astype(np.float64), (half, width - 1 - half), mode="edge")
    csum = np.empty(padded.shape[0] + 1, dtype=np.float64)
    csum[0] = 0.0
    np.cumsum(padded, out=csum[1:])
    return ((csum[width : width + n] - csum[:n]) / float(width)).astype(np.float32)


def _sliding_window_min(values: np.ndarray, width: int) -> np.ndarray:
    """O(n) exact centered sliding-window minimum via van Herk / Gil-Werman block scan."""
    n = values.shape[0]
    if n == 0 or width <= 1:
        return values.astype(np.float32, copy=True)
    k = min(width, n)
    if k <= 1:
        return values.astype(np.float32, copy=True)

    pad_left = k // 2
    pad_right = k - 1 - pad_left
    padded = np.pad(values.astype(np.float32), (pad_left, pad_right), mode="edge")
    m = padded.shape[0]
    rem = (-m) % k
    if rem:
        padded = np.pad(padded, (0, rem), mode="edge")
    blocks = padded.reshape(-1, k)

    # Running suffix min within each block (forward across axis 1 = minimum.accumulate)
    prefix = np.minimum.accumulate(blocks, axis=1)
    suffix = np.minimum.accumulate(blocks[:, ::-1], axis=1)[:, ::-1]

    flat_out = np.minimum(suffix[:-1, :].ravel() if blocks.shape[0] > 1 else suffix.ravel()[:n], prefix[1:, :].ravel() if blocks.shape[0] > 1 else prefix.ravel()[:n])
    if blocks.shape[0] > 1:
        starts = np.arange(n)
        blk_idx = starts // k
        offset = starts % k
        # `np.where` evaluates both branches eagerly, so the +1 block index
        # must be clamped: when n % k == 1 the last output sits at offset 0 of
        # the final block and `blk_idx + 1` would read one block past the array.
        last_block = blocks.shape[0] - 1
        next_idx = np.minimum(blk_idx + 1, last_block)
        prev_offset = np.maximum(offset - 1, 0)
        res = np.where(
            offset == 0,
            prefix[blk_idx, k - 1],
            np.minimum(suffix[blk_idx, offset], prefix[next_idx, prev_offset]),
        )
        return res.astype(np.float32)
    return flat_out[:n].astype(np.float32)


def level_speech_numpy(
    audio: np.ndarray,
    sample_rate: int = 24000,
    target_dbfs: float = -20.0,
    gate_dbfs: float = -45.0,
    max_gain_db: float = 16.0,
    min_gain_db: float = -12.0,
) -> np.ndarray:
    """Slow phrase-level speech leveler respecting the -50 dBFS silence floor."""
    x = sanitize_audio(audio)
    if x.size < 64 or sample_rate <= 0:
        return x

    peak = float(np.max(np.abs(x)))
    if peak < SILENCE_FLOOR_AMP:
        return x

    frame_len = max(1, int(round(sample_rate * 0.04)))
    n_frames = x.shape[0] // frame_len
    if n_frames < 4:
        return x

    frames = x[: n_frames * frame_len].reshape(n_frames, frame_len)
    frame_rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    gate_amp = max(SILENCE_FLOOR_AMP, 10.0 ** (gate_dbfs / 20.0))
    speech_mask = frame_rms >= gate_amp
    if not np.any(speech_mask):
        return x

    smoothed_rms = np.interp(
        np.arange(n_frames),
        np.flatnonzero(speech_mask),
        frame_rms[speech_mask],
    )
    win_frames = max(1, int(round(0.400 / 0.04)))
    smoothed_rms = _box_mean(smoothed_rms.astype(np.float32), win_frames)

    target_amp = 10.0 ** (target_dbfs / 20.0)
    min_gain = 10.0 ** (min_gain_db / 20.0)
    max_gain = 10.0 ** (max_gain_db / 20.0)
    frame_gain = np.clip(target_amp / np.maximum(smoothed_rms, 1e-6), min_gain, max_gain)
    frame_gain = _box_mean(frame_gain, max(1, int(round(0.200 / 0.04))))

    sample_idx = np.arange(x.shape[0], dtype=np.float32) / float(frame_len) - 0.5
    gain_curve = np.interp(sample_idx, np.arange(n_frames, dtype=np.float32), frame_gain).astype(np.float32)
    return sanitize_audio(x * gain_curve)


def peak_limit_numpy(
    audio: np.ndarray,
    sample_rate: int = 24000,
    ceiling_db: float = -1.0,
    window_ms: float = 5.0,
) -> np.ndarray:
    """O(n) look-ahead peak limiter using van Herk sliding minimum and hard safety clamp."""
    x = sanitize_audio(audio)
    if x.size == 0 or sample_rate <= 0:
        return x

    ceiling = 10.0 ** (ceiling_db / 20.0)
    abs_x = np.abs(x)
    if float(np.max(abs_x)) <= ceiling:
        return x

    req_gain = np.minimum(1.0, ceiling / np.maximum(abs_x, 1e-9)).astype(np.float32)
    width = max(3, int(round(sample_rate * window_ms / 1000.0)) | 1)
    min_gain = _sliding_window_min(req_gain, width)
    smooth_gain = _box_mean(min_gain, max(1, int(round(sample_rate * 0.002))))
    gain = np.minimum(min_gain, smooth_gain)

    limited = np.clip(x * gain, -ceiling, ceiling)
    return sanitize_audio(limited)


def _biquad_coeffs_shelf_or_peak(
    kind: str, sample_rate: int, freq_hz: float, gain_db: float, q: float = 0.7071
) -> np.ndarray:
    """Compute biquad [b0, b1, b2, 1.0, a1, a2] SOS row for shelving/peaking filters."""
    sr = float(max(8000, sample_rate))
    f = min(sr * 0.48, max(20.0, float(freq_hz)))
    w0 = 2.0 * math.pi * (f / sr)
    cos_w0 = math.cos(w0)
    sin_w0 = math.sin(w0)
    a = 10.0 ** (float(gain_db) / 40.0)

    if kind == "lowshelf":
        alpha = sin_w0 / 2.0 * math.sqrt(2.0)
        sq = 2.0 * math.sqrt(a) * alpha
        a0 = (a + 1.0) + (a - 1.0) * cos_w0 + sq
        b0 = (a * ((a + 1.0) - (a - 1.0) * cos_w0 + sq)) / a0
        b1 = (2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0)) / a0
        b2 = (a * ((a + 1.0) - (a - 1.0) * cos_w0 - sq)) / a0
        a1 = (-2.0 * ((a - 1.0) + (a + 1.0) * cos_w0)) / a0
        a2 = ((a + 1.0) + (a - 1.0) * cos_w0 - sq) / a0
    elif kind == "highshelf":
        alpha = sin_w0 / 2.0 * math.sqrt(2.0)
        sq = 2.0 * math.sqrt(a) * alpha
        a0 = (a + 1.0) - (a - 1.0) * cos_w0 + sq
        b0 = (a * ((a + 1.0) + (a - 1.0) * cos_w0 + sq)) / a0
        b1 = (-2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0)) / a0
        b2 = (a * ((a + 1.0) + (a - 1.0) * cos_w0 - sq)) / a0
        a1 = (2.0 * ((a - 1.0) - (a + 1.0) * cos_w0)) / a0
        a2 = ((a + 1.0) - (a - 1.0) * cos_w0 - sq) / a0
    else:
        alpha = sin_w0 / (2.0 * max(0.1, q))
        a0 = 1.0 + alpha / a
        b0 = (1.0 + alpha * a) / a0
        b1 = (-2.0 * cos_w0) / a0
        b2 = (1.0 - alpha * a) / a0
        a1 = (-2.0 * cos_w0) / a0
        a2 = (1.0 - alpha / a) / a0
    return np.array([b0, b1, b2, 1.0, a1, a2], dtype=np.float64)


def apply_close_mic_intimate_mastering(samples: np.ndarray, sample_rate: int = 24000) -> np.ndarray:
    """Close-mic intimate polish: +3.5 dB <230 Hz warmth, -1.5 dB 2.9 kHz dip, -4.5 dB >5.8 kHz cut, 11 ms early reflection."""
    x = sanitize_audio(samples)
    if x.size == 0 or sample_rate <= 0:
        return x

    x = apply_highpass_80hz(x, sample_rate=sample_rate, cutoff_hz=70.0)
    sos = np.vstack(
        [
            _biquad_coeffs_shelf_or_peak("lowshelf", sample_rate, 230.0, 3.5),
            _biquad_coeffs_shelf_or_peak("peaking", sample_rate, 2900.0, -1.5, q=1.4),
            _biquad_coeffs_shelf_or_peak("highshelf", sample_rate, 5800.0, -4.5),
        ]
    )
    try:
        from scipy.signal import sosfilt

        x = sanitize_audio(sosfilt(sos, x.astype(np.float64)))
    except ImportError:
        freqs = np.fft.rfftfreq(x.size, d=1.0 / sample_rate)
        gain = np.ones_like(freqs, dtype=np.float64)
        gain[freqs < 230.0] *= 10.0 ** (3.5 / 20.0)
        gain[freqs > 5800.0] *= 10.0 ** (-4.5 / 20.0)
        x = sanitize_audio(np.fft.irfft(np.fft.rfft(x.astype(np.float64)) * gain, n=x.size))

    x = sanitize_audio(np.tanh(x * 1.35) / math.tanh(1.35))
    delay_samples = int(round(sample_rate * 0.011))
    if 0 < delay_samples < x.shape[0]:
        dry = x
        wet = np.zeros_like(dry)
        wet[delay_samples:] = dry[:-delay_samples] * 0.10
        x = sanitize_audio(dry + wet)

    x = level_speech_numpy(x, sample_rate=sample_rate, target_dbfs=-19.0)
    x = peak_limit_numpy(x, sample_rate=sample_rate, ceiling_db=-0.5)
    return _fade_out_tail(x, sample_rate=sample_rate, fade_ms=20.0)


def apply_broadcast_mastering(samples: np.ndarray, sample_rate: int = 24000) -> np.ndarray:
    """Apply zero-reverb broadcast polish: 80Hz HPF, mild warmth, speech leveler, look-ahead limiter."""
    x = sanitize_audio(samples)
    if x.size == 0:
        return x
    x = apply_highpass_80hz(x, sample_rate=sample_rate, cutoff_hz=80.0)
    # Subtle analog warmth saturation (20% blend, no reverb)
    warm = np.tanh(x * 1.15) / math.tanh(1.15)
    x = 0.80 * x + 0.20 * warm
    x = level_speech_numpy(x, sample_rate=sample_rate, target_dbfs=-20.0)
    x = peak_limit_numpy(x, sample_rate=sample_rate, ceiling_db=-1.0)
    return _fade_out_tail(x, sample_rate=sample_rate, fade_ms=15.0)


_OMNIVOICE_EN_INSTRUCT_VALID = frozenset(
    {
        "male",
        "female",
        "child",
        "teenager",
        "young adult",
        "middle-aged",
        "elderly",
        "very low pitch",
        "low pitch",
        "moderate pitch",
        "high pitch",
        "very high pitch",
        "whisper",
        "american accent",
        "british accent",
        "australian accent",
        "chinese accent",
        "canadian accent",
        "indian accent",
        "korean accent",
        "portuguese accent",
        "russian accent",
        "japanese accent",
    }
)
_OMNIVOICE_ZH_INSTRUCT_VALID = frozenset(
    {
        "男",
        "女",
        "儿童",
        "少年",
        "青年",
        "中年",
        "老年",
        "极低音调",
        "低音调",
        "中音调",
        "高音调",
        "极高音调",
        "耳语",
        "河南话",
        "陕西话",
        "四川话",
        "贵州话",
        "云南话",
        "桂林话",
        "济南话",
        "石家庄话",
        "甘肃话",
        "宁夏话",
        "青岛话",
        "东北话",
    }
)

# Rough natural-language aliases -> canonical OmniVoice voice-design tokens.
_OMNIVOICE_INSTRUCT_HINTS: List[tuple[tuple[str, ...], str]] = [
    (("whisper", "breathy", "hushed"), "whisper"),
    (("very low pitch", "very deep"), "very low pitch"),
    (("very high pitch", "very high"), "very high pitch"),
    (("low pitch", "deep voice", "warm chest", "close-mic", "close mic", "intimate"), "low pitch"),
    (("high pitch", "high energy", "urgent", "cheerful", "enthusiastic", "bright voice"), "high pitch"),
    (("elderly", "old", "senior"), "elderly"),
    (("middle-aged", "middle aged", "mature"), "middle-aged"),
    (("young adult", "young", "youthful"), "young adult"),
    (("teenager", "teen"), "teenager"),
    (("child", "kid"), "child"),
    (("female", "woman", "feminine"), "female"),
    (("male", "man", "masculine"), "male"),
    (("british accent", "british"), "british accent"),
    (("american accent", "american"), "american accent"),
    (("australian accent", "australian"), "australian accent"),
    (("canadian accent", "canadian"), "canadian accent"),
    (("indian accent", "indian"), "indian accent"),
    (("chinese accent", "chinese"), "chinese accent"),
    (("japanese accent", "japanese"), "japanese accent"),
    (("korean accent", "korean"), "korean accent"),
    (("russian accent", "russian"), "russian accent"),
    (("portuguese accent", "portuguese"), "portuguese accent"),
]


def normalize_omnivoice_instruct(raw_instruct: Any) -> Optional[str]:
    """Convert free-text style instructions into OmniVoice's accepted token grammar.

    OmniVoice rejects unknown instruct items with HTTP 400. Preserve exact valid
    tokens, map common descriptive wording to canonical controls, and warn about
    anything dropped instead of failing the whole synthesis.
    """
    if raw_instruct is None:
        return None
    text = str(raw_instruct).strip()
    if not text:
        return None

    tokens: List[str] = []

    def _add(token: str) -> None:
        if token and token not in tokens:
            tokens.append(token)

    for raw_item in re.split(r"\s*[,，]\s*", text):
        item = raw_item.strip()
        if not item:
            continue
        low = item.lower()
        if low in _OMNIVOICE_EN_INSTRUCT_VALID:
            _add(low)
            continue
        if item in _OMNIVOICE_ZH_INSTRUCT_VALID:
            _add(item)
            continue
        matched = False
        for needles, token in _OMNIVOICE_INSTRUCT_HINTS:
            # Match whole words so e.g. "female" never also triggers "male",
            # and "gold" never triggers "old".
            if any(
                re.search(rf"(?<![a-z]){re.escape(needle)}(?![a-z])", low)
                for needle in needles
            ):
                _add(token)
                matched = True
        if not matched:
            _meta_warn(
                f"Style instruction item '{item}' is not supported by OmniVoice; ignoring it."
            )

    if not tokens:
        _meta_warn(
            "Style instruction was not recognized by OmniVoice (supported controls: "
            "gender, age, pitch, whisper, accent); continuing without it."
        )
        return None
    joined = ", ".join(tokens)
    if joined.lower() != text.lower():
        log.info("Normalized OmniVoice instruct '%s' -> '%s'", text, joined)
    return joined


def _hidden_subprocess_kwargs() -> dict:
    """Suppress console windows for sidecar subprocesses on Windows."""
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


def _ffmpeg_rubberband_pitch_shift(
    samples: np.ndarray, sample_rate: int, semitones: float
) -> Optional[np.ndarray]:
    """Shift pitch with ffmpeg's Rubber Band filter (formants preserved, duration locked).

    Rubber Band's phase-vocoder implementation keeps substantially more speaker
    timbre than librosa's smeared STFT pitch shift, so it is preferred whenever a
    local ffmpeg with the rubberband filter is available.
    """
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    ratio = 2.0 ** (float(semitones) / 12.0)
    try:
        proc = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "wav",
                "-i",
                "pipe:0",
                "-af",
                f"rubberband=pitch={ratio:.8f}:formant=preserved",
                "-f",
                "wav",
                "-acodec",
                "pcm_s16le",
                "pipe:1",
            ],
            input=encode_wav(samples, sample_rate=sample_rate, bit_depth=16),
            capture_output=True,
            timeout=60,
            check=False,
            **_hidden_subprocess_kwargs(),
        )
        if proc.returncode != 0 or not proc.stdout:
            log.debug(
                "ffmpeg rubberband pitch shift failed (rc=%s): %s",
                proc.returncode,
                proc.stderr.decode("utf-8", errors="replace")[:300],
            )
            return None
        decoded = _decode_wav_bytes(proc.stdout)
        if decoded is None:
            return None
        shifted, _out_sr = decoded
        out = sanitize_audio(shifted)
        return out if out.size > 0 else None
    except Exception as exc:  # noqa: BLE001 - optional external dependency
        log.debug("ffmpeg rubberband pitch shift unavailable: %s", exc)
        return None


def apply_pitch_shift(
    samples: np.ndarray, sample_rate: int, semitones: float
) -> np.ndarray:
    """Shift pitch by semitones while preserving duration.

    Prefers ffmpeg Rubber Band (formant preserved) and falls back to librosa's
    phase-vocoder shift; if neither is usable, leaves audio unchanged and warns.
    """
    x = sanitize_audio(samples)
    if x.size < 64 or sample_rate <= 0 or abs(float(semitones)) < 1e-3:
        return x

    ffmpeg_shifted = _ffmpeg_rubberband_pitch_shift(x, int(sample_rate), float(semitones))
    if ffmpeg_shifted is not None:
        return ffmpeg_shifted

    if importlib.util.find_spec("librosa") is None:
        _meta_warn(
            "Pitch shift was requested but neither ffmpeg (rubberband) nor librosa is available; "
            "output pitch was left unchanged."
        )
        return x
    try:
        import librosa

        shifted = librosa.effects.pitch_shift(
            y=x, sr=int(sample_rate), n_steps=float(semitones)
        )
        out = sanitize_audio(shifted)
        return out if out.size > 0 else x
    except Exception as exc:  # noqa: BLE001 - report dependency/runtime failures
        _meta_warn(
            f"Pitch shift failed (ffmpeg rubberband unavailable and librosa error: {exc}); "
            "output pitch was left unchanged."
        )
        return x


def _demucs_device() -> str:
    """Prefer CUDA only when the loaded sidecar has enough free VRAM, else CPU."""
    env_dev = os.environ.get("VOXFORGE_DEMUCS_DEVICE", "").strip().lower()
    if env_dev in {"cpu", "cuda"}:
        return env_dev
    torch_mod = sys.modules.get("torch")
    if torch_mod is None:
        return "cpu"
    try:
        cuda = torch_mod.cuda
        if cuda.is_available():
            free_bytes, _ = cuda.mem_get_info()
            if free_bytes >= 1500 * 1024 * 1024:
                return "cuda"
    except Exception as exc:
        log.debug("Demucs CUDA probe failed (%s); using CPU", exc)
    return "cpu"


def isolate_vocals_demucs(samples: np.ndarray, sample_rate: int) -> np.ndarray:
    """Optional two-stem Demucs (htdemucs) vocal isolation removing background music/noise when installed."""
    if samples.size == 0 or sample_rate <= 0:
        return samples
    if importlib.util.find_spec("demucs") is None:
        _meta_warn(
            "Vocal isolation was requested but Demucs is not installed; "
            "using the original reference audio unchanged."
        )
        return samples

    tmp_dir = Path(tempfile.mkdtemp(prefix="voxforge_demucs_"))
    try:
        in_wav = tmp_dir / "ref.wav"
        in_wav.write_bytes(encode_wav(samples, sample_rate=sample_rate, bit_depth=16))

        devices = [_demucs_device()]
        if devices[0] != "cpu":
            devices.append("cpu")
        last_error = ""
        for dev in devices:
            out_dir = tmp_dir / f"sep_{dev}"
            try:
                proc = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "demucs",
                        "--two-stems=vocals",
                        "--device",
                        dev,
                        str(in_wav),
                        "-o",
                        str(out_dir),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=240,
                    check=False,
                    **_hidden_subprocess_kwargs(),
                )
            except subprocess.TimeoutExpired:
                last_error = f"demucs timed out on {dev}"
                log.warning("Demucs vocal isolation %s", last_error)
                continue
            except Exception as exc:
                last_error = f"demucs on {dev} failed to start: {exc}"
                log.warning("Demucs vocal isolation %s", last_error)
                continue
            stderr_lines = (proc.stderr or "").strip().splitlines()
            stderr_tail = stderr_lines[-1] if stderr_lines else ""
            vocals_path = out_dir / "htdemucs" / "ref" / "vocals.wav"
            if proc.returncode != 0 or not vocals_path.is_file():
                last_error = (
                    f"demucs on {dev} exited {proc.returncode}"
                    + (f": {stderr_tail}" if stderr_tail else "")
                )
                log.warning("Demucs vocal isolation failed (%s)", last_error)
                continue
            decoded = _decode_wav_bytes(vocals_path.read_bytes())
            if decoded is None or decoded[0].size == 0:
                last_error = f"demucs on {dev} produced an undecodable vocal stem"
                log.warning("Demucs vocal isolation failed (%s)", last_error)
                continue
            vocals, voc_sr = decoded
            if voc_sr != sample_rate:
                if importlib.util.find_spec("scipy") is not None:
                    from scipy.signal import resample_poly

                    g = math.gcd(int(voc_sr), int(sample_rate))
                    vocals = sanitize_audio(
                        resample_poly(vocals, int(sample_rate) // g, int(voc_sr) // g)
                    )
                else:
                    n_out = max(1, int(round(vocals.size * float(sample_rate) / float(voc_sr))))
                    x_old = np.linspace(0.0, 1.0, num=vocals.size, endpoint=False)
                    x_new = np.linspace(0.0, 1.0, num=n_out, endpoint=False)
                    vocals = sanitize_audio(np.interp(x_new, x_old, vocals).astype(np.float32))
            log.info("Demucs isolated vocal stem cleanly on %s (%d samples)", dev, vocals.size)
            _LAST_SYNTH_META["demucs_device"] = dev
            return vocals
        _meta_warn(
            f"Vocal isolation failed ({last_error or 'Demucs produced no vocal stem'}); "
            "using the original reference audio unchanged."
        )
    except Exception as exc:
        log.warning("Demucs vocal isolation skipped (%s)", exc)
        _meta_warn(
            f"Vocal isolation failed ({exc}); using the original reference audio unchanged."
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return samples


def encode_wav(samples_f32: np.ndarray, sample_rate: int = 24000, bit_depth: int = 16) -> bytes:
    """Vectorized RIFF WAV encoder supporting 16-bit PCM, 24-bit PCM, and 32-bit float."""
    arr = np.clip(sanitize_audio(samples_f32), -1.0, 1.0)
    buf = io.BytesIO()
    n = int(arr.size)

    if bit_depth == 32:
        data_bytes = arr.astype("<f4").tobytes()
        block_align = 4
        byte_rate = sample_rate * block_align
        fmt_chunk = struct.pack("<4sIHHIIHH", b"fmt ", 16, 3, 1, sample_rate, byte_rate, block_align, 32)
        riff_size = 4 + len(fmt_chunk) + 8 + len(data_bytes)
        buf.write(struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE"))
        buf.write(fmt_chunk)
        buf.write(struct.pack("<4sI", b"data", len(data_bytes)))
        buf.write(data_bytes)
        return buf.getvalue()

    if bit_depth == 24:
        scaled = np.clip(np.round(arr * 8388607.0), -8388608, 8388607).astype("<i4")
        data_bytes = scaled.view("<u1").reshape(n, 4)[:, :3].tobytes() if n > 0 else b""
        block_align = 3
        byte_rate = sample_rate * block_align
        fmt_chunk = struct.pack("<4sIHHIIHH", b"fmt ", 16, 1, 1, sample_rate, byte_rate, block_align, 24)
        riff_size = 4 + len(fmt_chunk) + 8 + len(data_bytes)
        buf.write(struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE"))
        buf.write(fmt_chunk)
        buf.write(struct.pack("<4sI", b"data", len(data_bytes)))
        buf.write(data_bytes)
        return buf.getvalue()

    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        pcm = np.clip(np.round(arr * 32767.0), -32768, 32767).astype("<i2")
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _decode_wav_bytes(raw: bytes) -> Optional[Tuple[np.ndarray, int]]:
    """Decode 8/16/24/32-bit PCM or 32/64-bit IEEE float RIFF WAV into float32 mono."""
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        return None

    offset = 12
    fmt_tag: Optional[int] = None
    channels = 1
    sample_rate = 24000
    bits_per_sample = 16
    data_payload: Optional[bytes] = None

    while offset + 8 <= len(raw):
        chunk_id = raw[offset : offset + 4]
        chunk_size = struct.unpack("<I", raw[offset + 4 : offset + 8])[0]
        chunk_start = offset + 8
        chunk_end = min(len(raw), chunk_start + chunk_size)
        if chunk_id == b"fmt " and chunk_size >= 16:
            fmt_tag, channels, sample_rate, _, _, bits_per_sample = struct.unpack(
                "<HHIIHH", raw[chunk_start : chunk_start + 16]
            )
            if fmt_tag == 0xFFFE and chunk_size >= 40:
                subformat = struct.unpack("<H", raw[chunk_start + 24 : chunk_start + 26])[0]
                fmt_tag = subformat
        elif chunk_id == b"data":
            data_payload = raw[chunk_start:chunk_end]
        offset = chunk_start + chunk_size + (chunk_size & 1)

    if data_payload is None or fmt_tag is None:
        return None

    if fmt_tag == 3 and bits_per_sample == 32:
        arr = np.frombuffer(data_payload[: len(data_payload) - (len(data_payload) % 4)], dtype="<f4").astype(np.float32)
    elif fmt_tag == 3 and bits_per_sample == 64:
        arr = np.frombuffer(data_payload[: len(data_payload) - (len(data_payload) % 8)], dtype="<f8").astype(np.float32)
    elif fmt_tag == 1 and bits_per_sample == 16:
        arr = np.frombuffer(data_payload[: len(data_payload) - (len(data_payload) % 2)], dtype="<i2").astype(np.float32) / 32768.0
    elif fmt_tag == 1 and bits_per_sample == 24:
        usable = len(data_payload) - (len(data_payload) % 3)
        if usable == 0:
            return np.zeros(0, dtype=np.float32), sample_rate
        raw3 = np.frombuffer(data_payload[:usable], dtype=np.uint8).reshape(-1, 3)
        padded = np.zeros((raw3.shape[0], 4), dtype=np.uint8)
        padded[:, 1:] = raw3
        arr = (padded.view("<i4").reshape(-1).astype(np.float32)) / 2147483648.0
    elif fmt_tag == 1 and bits_per_sample == 32:
        arr = np.frombuffer(data_payload[: len(data_payload) - (len(data_payload) % 4)], dtype="<i4").astype(np.float32) / 2147483648.0
    elif fmt_tag == 1 and bits_per_sample == 8:
        arr = (np.frombuffer(data_payload, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        return None

    if channels > 1:
        usable = len(arr) - (len(arr) % channels)
        arr = arr[:usable].reshape(-1, channels)
        arr = downmix_to_mono(arr)
    else:
        arr = sanitize_audio(arr)

    return arr, int(sample_rate)


def _looks_like_mp3_or_mpeg(raw: bytes) -> bool:
    """MPEG audio frame sync (MP3 without ID3) or ADTS AAC, which share 0xFFEx sync."""
    return len(raw) >= 2 and raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0


def _looks_like_compressed_audio(raw: bytes) -> bool:
    if not raw:
        return False
    if raw.startswith((b"OggS", b"fLaC", b"ID3", b"\x1a\x45\xdf\xa3")):
        return True
    if len(raw) >= 12 and raw[4:8] == b"ftyp":
        return True
    return _looks_like_mp3_or_mpeg(raw)


def _looks_like_audio_container(raw: bytes) -> bool:
    return raw.startswith((b"RIFF", b"RIFX", b"RF64")) or _looks_like_compressed_audio(raw)


def _decode_reference_payload(raw_payload: str) -> bytes:
    """Decode base64 (data URLs allowed) or explicit all-hex reference audio payloads."""
    clean = raw_payload.split(",", 1)[1] if "," in raw_payload else raw_payload
    clean = "".join(clean.split())
    if not clean:
        raise ValueError("missing reference audio payload")

    is_hex = (
        len(clean) >= 8
        and len(clean) % 2 == 0
        and all(c in "0123456789abcdefABCDEF" for c in clean)
    )
    b64_bytes: Optional[bytes] = None
    try:
        padded = clean + ("=" * ((4 - len(clean) % 4) % 4))
        b64_bytes = base64.b64decode(padded, validate=True)
    except Exception as exc:
        if not is_hex:
            raise ValueError(f"invalid base64/hex reference audio payload: {exc}") from exc

    if is_hex:
        hex_bytes = bytes.fromhex(clean)
        # Hex strings are also syntactically valid base64. Prefer hex unless the
        # base64 interpretation is unmistakably an audio container and hex is not.
        if b64_bytes is None or _looks_like_audio_container(hex_bytes) or not _looks_like_audio_container(b64_bytes):
            return hex_bytes
    if b64_bytes is None:
        raise ValueError("reference audio payload could not be decoded")
    return b64_bytes


def _decode_compressed_with_ffmpeg(raw: bytes) -> Optional[Tuple[np.ndarray, int]]:
    """Decode compressed containers (M4A/AAC/MP3/OGG/FLAC) via ffmpeg when available."""
    import shutil
    import subprocess

    ffmpeg = os.environ.get("VOXFORGE_FFMPEG", "").strip() or shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    suffix = ".audio"
    if len(raw) >= 12 and raw[4:8] == b"ftyp":
        suffix = ".m4a"
    elif raw.startswith(b"OggS"):
        suffix = ".ogg"
    elif raw.startswith(b"fLaC"):
        suffix = ".flac"
    elif raw.startswith((b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2")):
        suffix = ".mp3"

    in_path = None
    out_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as src:
            src.write(raw)
            src.flush()
            in_path = src.name
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as dst:
            out_path = dst.name
        proc = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                in_path,
                "-vn",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                out_path,
            ],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            **_hidden_subprocess_kwargs(),
        )
        if proc.returncode != 0:
            log.debug("ffmpeg reference decode failed (rc=%s): %s", proc.returncode, proc.stderr.strip())
            return None
        decoded = _decode_wav_bytes(Path(out_path).read_bytes())
        if decoded is not None and decoded[0].size > 0:
            return decoded
        return None
    except Exception as exc:  # noqa: BLE001 - optional external decoder
        log.debug("ffmpeg reference decode unavailable: %s", exc)
        return None
    finally:
        for p in (in_path, out_path):
            if p:
                try:
                    os.unlink(p)
                except OSError:
                    pass


# Legacy profiles store raw 16-bit signed LE PCM at 24 kHz without a RIFF
# header. Accept only payloads long enough to be plausible audio (>= 0.1 s =
# 4800 bytes at 24 kHz mono); otherwise arbitrary short uploads (e.g. a 38-byte
# corrupt text file) were misinterpreted as a tiny PCM clip instead of being
# rejected as undecodable audio.
_LEGACY_RAW_PCM16_MIN_BYTES = 4800
# Per-thread flag used by `/transcribe` so reference-audio uploads must be real
# audio containers (WAV/MP3/OGG/FLAC/M4A/AAC), never headerless raw PCM guesses.
_DECODE_TLS = threading.local()


def decode_ref_audio(b64_or_path: str, strict: bool = False) -> Tuple[np.ndarray, int, Optional[str]]:
    """Decode reference audio base64/hex/path into clean mono float32 samples + temp WAV path."""
    global _LAST_DECODE_ERROR
    container_only = bool(getattr(_DECODE_TLS, "container_only", False))
    disallow_paths = bool(getattr(_DECODE_TLS, "disallow_paths", False))
    strict = strict or container_only
    _LAST_DECODE_ERROR = None
    if not b64_or_path or not isinstance(b64_or_path, str):
        _LAST_DECODE_ERROR = "missing or invalid reference audio payload"
        if strict:
            raise ValueError("Missing or invalid reference audio payload")
        return np.zeros(0, dtype=np.float32), 24000, None

    try:
        samples: Optional[np.ndarray] = None
        sr = 24000

        if (
            not disallow_paths
            and len(b64_or_path) < 4096
            and os.path.exists(b64_or_path)
        ):
            raw = Path(b64_or_path).read_bytes()
        else:
            raw = _decode_reference_payload(b64_or_path)

        decoded = _decode_wav_bytes(raw)
        if decoded is not None:
            samples, sr = decoded
        else:
            # Compressed containers (MP3/OGG/FLAC/M4A/AAC) are common user
            # uploads and path-only clones. Try each decoder in order so a
            # missing optional library does not make the clip unusable.
            for decoder in ("torchaudio", "soundfile", "ffmpeg"):
                if decoder == "torchaudio":
                    try:
                        import torchaudio

                        wav_tensor, sr_t = torchaudio.load(io.BytesIO(raw))
                        samples = downmix_to_mono(wav_tensor.detach().cpu().numpy())
                        sr = int(sr_t)
                        break
                    except Exception:
                        continue
                if decoder == "soundfile":
                    try:
                        import soundfile as sf

                        data, sr_s = sf.read(io.BytesIO(raw), dtype="float32", always_2d=True)
                        if data.size > 0:
                            samples = downmix_to_mono(data)
                            sr = int(sr_s)
                            break
                    except Exception:
                        continue
                if decoder == "ffmpeg":
                    ff = _decode_compressed_with_ffmpeg(raw)
                    if ff is not None:
                        samples, sr = ff
                        break

            if samples is None or samples.size == 0:
                is_known_compressed = _looks_like_compressed_audio(raw)
                if (
                    not container_only
                    and not is_known_compressed
                    and not raw.startswith((b"RIFF", b"RIFX", b"RF64"))
                    and len(raw) >= _LEGACY_RAW_PCM16_MIN_BYTES
                    and len(raw) % 2 == 0
                ):
                    # Legacy profiles store raw 16-bit signed LE PCM at 24 kHz without RIFF header
                    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
                    sr = 24000
                elif not is_known_compressed:
                    from scipy.io import wavfile

                    sr_s, data = wavfile.read(io.BytesIO(raw))
                    if data.dtype == np.int16:
                        arr = data.astype(np.float32) / 32768.0
                    elif data.dtype == np.int32:
                        arr = data.astype(np.float32) / 2147483648.0
                    else:
                        arr = data.astype(np.float32)
                    samples = downmix_to_mono(arr)
                    sr = int(sr_s)
                else:
                    raise ValueError(
                        "Compressed audio could not be decoded by torchaudio, soundfile, or ffmpeg"
                    )

        if samples is None or samples.size == 0:
            raise ValueError("Decoded reference audio contained zero samples")

        samples = apply_highpass_80hz(samples, sample_rate=sr, cutoff_hz=80.0)
        tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        try:
            tmp.write(encode_wav(samples, sample_rate=sr, bit_depth=16))
            tmp.flush()
            return samples, sr, tmp.name
        finally:
            tmp.close()

    except Exception as exc:
        _LAST_DECODE_ERROR = str(exc)
        log.warning("Reference audio decode failed: %s", exc)
        if strict:
            raise ValueError(f"Reference audio could not be decoded: {exc}") from exc
        return np.zeros(0, dtype=np.float32), 24000, None


def _scale_reference_amplitude(samples: np.ndarray) -> Tuple[np.ndarray, float]:
    """Lift quiet reference RMS toward 0.1 before speaker encoding, preserving dynamic headroom."""
    x = sanitize_audio(samples)
    if x.size == 0:
        return x, 0.0
    rms = float(np.sqrt(np.mean(x * x)))
    if rms < SILENCE_FLOOR_AMP:
        return x, rms
    scale = min(12.0, REF_TARGET_RMS / max(rms, 1e-6))
    if abs(scale - 1.0) < 0.05:
        return x, rms
    peak = float(np.max(np.abs(x)))
    if peak * scale > 0.98:
        scale = 0.98 / max(peak, 1e-6)
    return sanitize_audio(x * scale), rms


def _extract_audio_array(res: Any) -> np.ndarray:
    obj = res[0] if isinstance(res, (list, tuple)) else res
    if isinstance(obj, dict) and "tts_speech" in obj:
        obj = obj["tts_speech"]
    if hasattr(obj, "detach"):
        obj = obj.detach()
    if hasattr(obj, "cpu"):
        obj = obj.cpu()
    if hasattr(obj, "numpy"):
        obj = obj.numpy()
    return sanitize_audio(np.asarray(obj).reshape(-1))


# ---------------------------------------------------------------------------
# Synthesis Dispatch & Catalog
# ---------------------------------------------------------------------------


def load_languages_catalog() -> List[Dict[str, Any]]:
    """Load the 646-language catalog cleanly from bundled project metadata files."""
    tsv_path = _REPO_ROOT / "data" / "lang_id_name_map.tsv"
    if tsv_path.exists():
        langs: List[Dict[str, Any]] = []
        for line in tsv_path.read_text(encoding="utf-8").splitlines()[1:]:
            parts = line.split("\t")
            if len(parts) >= 3:
                langs.append({"id": parts[0], "name": parts[1], "iso": parts[2]})
        if langs:
            return langs

    json_path = _REPO_ROOT / "ui" / "src" / "constants" / "languages646.json"
    if json_path.exists():
        raw_list = json.loads(json_path.read_text(encoding="utf-8"))
        if isinstance(raw_list, list):
            return raw_list

    return []


# OmniVoice uses a 646-entry Flavor/ISO catalog that omits several BCP-47
# macro codes. Resolve those to the closest concrete catalog ID; `su` has no
# Sundanese entry, so fall back to Indonesian (the national language of the
# same speech community) rather than passing an unknown ID to the model.
_OMNIVOICE_BASE_FALLBACKS: Dict[str, str] = {
    "ar": "arb",
    "ne": "npi",
    "or": "ory",
    "qu": "quy",
    "wuu": "zh",
    "su": "id",
}


def _resolve_omnivoice_language(language: str, model: Any) -> Optional[str]:
    """Map normalized BCP-47 tags like 'ml-IN' to OmniVoice LANG_IDS codes ('ml') when using real OmniVoice."""
    mod = getattr(type(model), "__module__", "")
    if not str(mod).startswith("omnivoice"):
        return language
    try:
        from omnivoice.utils.lang_map import LANG_IDS, LANG_NAME_TO_ID

        def _lookup(tag: str) -> Optional[str]:
            if tag in LANG_IDS:
                return tag
            lower = tag.lower()
            if lower in LANG_NAME_TO_ID:
                return LANG_NAME_TO_ID[lower]
            if lower.startswith("zh-hk"):
                return "yue" if "yue" in LANG_IDS else "zh"
            base = lower.split("-")[0]
            if base in LANG_IDS:
                return base
            fallback = _OMNIVOICE_BASE_FALLBACKS.get(base)
            if fallback and fallback in LANG_IDS:
                return fallback
            return None

        resolved = _lookup(str(language))
        if resolved is not None:
            return resolved
        # Preserve catalog IDs (e.g. acm, aeb, no) by checking the raw request
        # first, then normalize aliases like nor -> nb / jw -> jv.
        normalized = normalize_language_code(language)
        if normalized != language:
            resolved = _lookup(normalized)
            if resolved is not None:
                return resolved
        _meta_warn(
            f"Target language '{language}' is not in OmniVoice's catalog; "
            "OmniVoice will fall back to language-agnostic decoding."
        )
    except Exception as exc:
        _meta_warn(
            f"Failed resolving OmniVoice language '{language}' ({exc}); "
            "continuing with the requested language tag."
        )
    return language


_TEXT_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?।。！？\n])\s+")


def _compute_raw_prompt_key(
    backend: str,
    ref_audio_raw: Any,
    ref_text: Optional[str],
    preprocess_prompt: bool = True,
    context: str = "",
) -> Optional[str]:
    """Hash raw reference input before WAV decoding/DSP so repeat requests hit prompt cache in O(bytes)."""
    if not isinstance(ref_audio_raw, str) or not ref_audio_raw:
        return None
    disallow_paths = bool(getattr(_DECODE_TLS, "disallow_paths", False))
    if (
        not disallow_paths
        and len(ref_audio_raw) < 4096
        and os.path.exists(ref_audio_raw)
    ):
        raw_bytes = Path(ref_audio_raw).read_bytes()
    else:
        trimmed = ref_audio_raw.split(",", 1)[1] if "," in ref_audio_raw else ref_audio_raw
        raw_bytes = trimmed.strip().encode("utf-8")
    return VoiceClonePromptCache.compute_key(
        backend,
        raw_bytes,
        ref_text,
        preprocess_tag=f"raw_{PROMPT_CACHE_SCHEMA}_pre{int(bool(preprocess_prompt))}",
        context=context,
    )


def split_text_for_inference(
    text: str,
    max_chars: int = 240,
    per_sentence: bool = False,
    min_chars: int = 12,
) -> List[str]:
    """Split paragraphs into sentence chunks with short-token merge guard so small tokens never drop."""
    cleaned = " ".join(text.strip().split())
    if not cleaned:
        return []
    if not per_sentence and len(cleaned) <= max_chars:
        return [cleaned]

    sentences = [s.strip() for s in _TEXT_SENTENCE_SPLIT_RE.split(cleaned) if s.strip()]
    if len(sentences) <= 1 and len(cleaned) <= max_chars:
        return [cleaned]

    chunks: List[str] = []
    current = ""
    for sent in sentences:
        if len(sent) > max_chars:
            if current:
                chunks.append(current)
                current = ""
            words = sent.split(" ")
            part = ""
            for word in words:
                candidate = f"{part} {word}".strip() if part else word
                if len(candidate) <= max_chars:
                    part = candidate
                else:
                    if part:
                        chunks.append(part)
                    part = word
            if part:
                chunks.append(part)
            continue

        if per_sentence:
            if current:
                candidate = f"{current} {sent}".strip()
                if len(candidate) <= max_chars:
                    current = candidate
                else:
                    chunks.append(current)
                    current = sent
            elif len(sent) < min_chars:
                # Hold ultra-short fragment (e.g. bare enumerator or exclamation) so it merges cleanly
                current = sent
            else:
                chunks.append(sent)
            continue

        candidate = f"{current} {sent}".strip() if current else sent
        if len(candidate) <= max_chars:
            current = candidate
        else:
            if current:
                chunks.append(current)
            current = sent

    if current:
        if per_sentence and len(current) < min_chars and chunks and len(chunks[-1]) + 1 + len(current) <= max_chars + 24:
            chunks[-1] = f"{chunks[-1]} {current}".strip()
        else:
            chunks.append(current)
    return chunks or [cleaned]


def _stitch_audio_chunks(
    parts: List[np.ndarray],
    sample_rate: int,
    pause_ms: int = 180,
    trim_chunks: bool = True,
) -> np.ndarray:
    """Trim leading/trailing silence on sentence chunks and join with genuine silence pauses."""
    cleaned_parts: List[np.ndarray] = []
    for p in parts:
        arr = sanitize_audio(p)
        if arr.size == 0:
            continue
        if trim_chunks and arr.size > int(sample_rate * 0.18):
            arr = remove_silence_safe(arr, sample_rate=sample_rate, thresholds_dbfs=(-48.0, -58.0, -68.0))
        if arr.size > 0:
            cleaned_parts.append(arr)
    if not cleaned_parts:
        return np.zeros(0, dtype=np.float32)
    if len(cleaned_parts) == 1:
        return cleaned_parts[0]

    fade_len = min(int(sample_rate * 0.008), 192)
    safe_pause_ms = max(40, min(800, int(pause_ms)))
    gap = np.zeros(max(1, int(sample_rate * safe_pause_ms / 1000.0)), dtype=np.float32)
    out: List[np.ndarray] = []
    for idx, arr in enumerate(cleaned_parts):
        chunk = arr.copy()
        if idx > 0 and chunk.size > fade_len * 2:
            ramp = np.linspace(0.0, 1.0, fade_len, dtype=np.float32)
            chunk[:fade_len] *= ramp
        if idx < len(cleaned_parts) - 1 and chunk.size > fade_len * 2:
            ramp = np.linspace(1.0, 0.0, fade_len, dtype=np.float32)
            chunk[-fade_len:] *= ramp
        out.append(chunk)
        if idx < len(cleaned_parts) - 1:
            out.append(gap)
    return np.concatenate(out)


# Official k2-fsa/OmniVoice inline non-verbal symbols (anything outside this set
# is literalized and spoken aloud by the model).
_OMNIVOICE_NATIVE_TAGS = frozenset(
    {
        "laughter",
        "sigh",
        "breath",
        "sniff",
        "confirmation-en",
        "question-en",
        "question-ah",
        "question-oh",
        "question-ei",
        "question-yi",
        "surprise-ah",
        "surprise-oh",
        "surprise-wa",
        "surprise-yo",
        "dissatisfaction-hnn",
    }
)

_OMNIVOICE_TAG_ALIASES: Dict[str, tuple[str, Optional[str]]] = {
    "laugh": ("laughter", None),
    "laughter": ("laughter", None),
    "chuckle": ("laughter", "OmniVoice maps [chuckle] to native [laughter]."),
    "gasp": ("breath", "OmniVoice maps [gasp] to native [breath]."),
    "sigh": ("sigh", None),
    "breath": ("breath", None),
    "sniff": ("sniff", None),
}

_OMNIVOICE_UNSUPPORTED_TAGS = frozenset(
    {
        "cough",
        "groan",
        "clear throat",
        "clearthroat",
    }
)

_PAUSE_TAG_RE = re.compile(r"^pause\s*:\s*(\d+(?:\.\d+)?)\s*(ms|s)?$", re.IGNORECASE)
_INLINE_BRACKET_RE = re.compile(r"\[([^\[\]]+)\]")
# OmniVoice Issue #28 / #178: Qwen2Tokenizer splits " [sigh]" into " [" + "s" +
# "igh" instead of "[s" + "igh", which weakens or skips non-verbal tags in
# space-separated languages. Attaching native tags directly to the preceding
# token matches training tokenization cleanly.
_OMNIVOICE_TAG_LEAD_SPACE_RE = re.compile(
    r"\s+(\[(?:" + "|".join(re.escape(t) for t in sorted(_OMNIVOICE_NATIVE_TAGS)) + r")\])"
)


_PARALINGUISTIC_TAGS = frozenset(
    {
        "laugh",
        "laughter",
        "chuckle",
        "gasp",
        "breath",
        "sigh",
        "cough",
        "sniff",
        "groan",
        "clear throat",
        "clearthroat",
    }
)


def _join_plain_pieces(pieces: List[str]) -> str:
    """Join stripped text pieces while keeping punctuation attached to its word."""
    out = ""
    punctuation = frozenset(",.!?;:)]}%\u2026")
    openers = frozenset("([{")
    for piece in pieces:
        cleaned = " ".join(piece.split())
        if not cleaned:
            continue
        if not out:
            out = cleaned
            continue
        if cleaned[0] in punctuation or out[-1] in openers:
            out += cleaned
        else:
            out += " " + cleaned
    return out.strip()


def strip_paralinguistic_tags_for_tts(text: str) -> str:
    """Remove recognized emotion/pause/whisper markup for engines that only accept plain text.

    Unknown bracket content (e.g. pronunciation overrides or CMU syllables) is
    preserved verbatim. Mirrors Rust `voxforge_audio::strip_paralinguistic_tags`.
    """
    if not text:
        return ""
    if "[" not in text:
        return " ".join(text.split()).strip()
    out: List[str] = []

    def _append_text(chunk: str) -> None:
        cleaned = " ".join(chunk.split())
        if cleaned:
            out.append(cleaned)

    cursor = 0
    for match in _INLINE_BRACKET_RE.finditer(text):
        start, end = match.span()
        if start > cursor:
            _append_text(text[cursor:start])
        inner = match.group(1).strip()
        low = re.sub(r"\s+", " ", inner.lower())
        if (
            low in _PARALINGUISTIC_TAGS
            or low in ("whisper", "whispered", "/whisper", "/whispered")
            or _parse_pause_tag_ms(low) is not None
        ):
            pass
        else:
            out.append(match.group(0))
        cursor = end
    if cursor < len(text):
        _append_text(text[cursor:])
    return _join_plain_pieces(out)


def _parse_pause_tag_ms(tag_inner: str) -> Optional[int]:
    m = _PAUSE_TAG_RE.match(tag_inner.strip())
    if not m:
        return None
    val = float(m.group(1))
    unit = (m.group(2) or "ms").lower()
    ms = val * 1000.0 if unit == "s" else val
    return max(0, min(10_000, int(round(ms))))


def _merge_omnivoice_instruct_token(base_instruct: Optional[str], token: str) -> str:
    if not base_instruct:
        return token
    parts = [p.strip() for p in str(base_instruct).split(",") if p.strip()]
    if any(p.lower() == token.lower() for p in parts):
        return ", ".join(parts)
    parts.append(token)
    return ", ".join(parts)


def parse_omnivoice_segments(text: str) -> Tuple[List[Tuple[str, Any, bool]], List[str]]:
    """Parse inline emotion/pause/whisper tags for OmniVoice.

    Returns ``(segments, warnings)`` where each segment is either
    ``("speech", segment_text, is_whispered)`` or ``("pause", pause_ms, False)``.
    Native OmniVoice symbols stay inline inside speech text so the model blends
    them naturally. ``[whisper]...[/whisper]`` splits into whispered spans using
    OmniVoice's ``instruct="whisper"`` control, ``[pause:Xms]`` becomes silence,
    and unsupported tags are stripped with warnings instead of spoken literally.
    Unknown brackets (e.g. CMU pronunciation ``[B EY1 S]``) pass through intact.
    """
    segments: List[Tuple[str, Any, bool]] = []
    warnings: List[str] = []
    warned: set[str] = set()
    whispered = False
    buf: List[str] = []

    def _warn_once(msg: str) -> None:
        if msg not in warned:
            warned.add(msg)
            warnings.append(msg)

    def _flush_speech() -> None:
        joined = re.sub(r"\s+", " ", "".join(buf)).strip()
        buf.clear()
        if joined:
            joined = _OMNIVOICE_TAG_LEAD_SPACE_RE.sub(r"\1", joined)
            segments.append(("speech", joined, whispered))

    cursor = 0
    for match in _INLINE_BRACKET_RE.finditer(text or ""):
        start, end = match.span()
        if start > cursor:
            buf.append(text[cursor:start])
        inner = match.group(1).strip()
        low = re.sub(r"\s+", " ", inner.lower())

        if low in ("whisper", "whispered"):
            _flush_speech()
            whispered = True
        elif low in ("/whisper", "/whispered"):
            _flush_speech()
            whispered = False
        elif (pause_ms := _parse_pause_tag_ms(low)) is not None:
            _flush_speech()
            if pause_ms > 0:
                segments.append(("pause", pause_ms, False))
        elif low in _OMNIVOICE_TAG_ALIASES:
            canonical, note = _OMNIVOICE_TAG_ALIASES[low]
            buf.append(f" [{canonical}] ")
            if note:
                _warn_once(note)
        elif low in _OMNIVOICE_NATIVE_TAGS:
            buf.append(f" [{low}] ")
        elif low in _OMNIVOICE_UNSUPPORTED_TAGS:
            buf.append(" ")
            _warn_once(
                f"OmniVoice does not support [{low}]; skipped instead of reading it aloud."
            )
        else:
            # Preserve unknown brackets verbatim (e.g. OmniVoice CMU overrides like [B EY1 S])
            buf.append(match.group(0))
        cursor = end

    if cursor < len(text or ""):
        buf.append(text[cursor:])
    _flush_speech()
    return segments, warnings


def _apply_gentle_whisper_contour(samples: np.ndarray, sample_rate: int) -> np.ndarray:
    """Give inline [whisper] spans audible intimate contrast inside mixed scripts.

    OmniVoice's instruct="whisper" softens delivery modestly when cloning a
    voiced reference clip, so a mixed normal+[whisper] utterance can sound
    nearly uniform in level. Apply a light 1-pole high-pass (~220 Hz) and
    -5.5 dB attenuation without adding synthetic noise.
    """
    x = np.asarray(samples, dtype=np.float32).reshape(-1)
    if x.size < 32 or sample_rate <= 0:
        return x
    rc = 1.0 / (2.0 * math.pi * 220.0)
    dt = 1.0 / float(sample_rate)
    alpha = rc / (rc + dt)
    try:
        from scipy.signal import lfilter

        y = lfilter([alpha, -alpha], [1.0, -alpha], x).astype(np.float32, copy=False)
    except Exception:
        y = np.empty_like(x)
        y[0] = x[0]
        for i in range(1, x.size):
            y[i] = alpha * (y[i - 1] + x[i] - x[i - 1])
    # Blend mostly high-passed signal with slight dry warmth, then drop level -5.5 dB
    blended = (0.78 * y + 0.22 * x) * 0.53
    return sanitize_audio(blended)


def _join_omnivoice_segments(
    parts: List[Tuple[str, np.ndarray]],
    sample_rate: int,
    boundary_pause_ms: int = 40,
) -> np.ndarray:
    """Concatenate OmniVoice speech/pause segments without trimming explicit pauses."""
    if not parts:
        return np.zeros(0, dtype=np.float32)
    out: List[np.ndarray] = []
    gap = np.zeros(max(0, int(sample_rate * max(0, boundary_pause_ms) / 1000.0)), dtype=np.float32)
    prev_kind: Optional[str] = None
    for kind, arr in parts:
        if kind == "pause":
            if arr.size > 0:
                out.append(arr.astype(np.float32, copy=False))
                prev_kind = "pause"
            continue
        cleaned = sanitize_audio(arr)
        if cleaned.size == 0:
            continue
        if cleaned.size > int(sample_rate * 0.18):
            cleaned = remove_silence_safe(
                cleaned, sample_rate=sample_rate, thresholds_dbfs=(-48.0, -58.0, -68.0)
            )
        if cleaned.size == 0:
            continue
        if prev_kind == "speech" and gap.size > 0:
            out.append(gap)
        out.append(cleaned)
        prev_kind = "speech"
    return np.concatenate(out) if out else np.zeros(0, dtype=np.float32)


def _estimate_omnivoice_fallback_duration(
    text: str, language: str, speed: float = 1.0
) -> float:
    """Rough spoken duration for audio-only OmniVoice prompts.

    OmniVoice's own duration estimator substitutes ``"Nice to meet you."`` /
    25 reference tokens when the reference transcript is missing, which makes
    cloned output collapse to a second or two of gibberish. Passing an explicit
    duration keeps the target length tied to the requested text instead.
    """
    raw_in = str(text or "")
    inline_tags = sum(
        1
        for m in _INLINE_BRACKET_RE.finditer(raw_in)
        if m.group(1).strip().lower() in _OMNIVOICE_NATIVE_TAGS
    )
    stripped = _MARKUP_TAG_RE.sub(" ", raw_in)
    raw = " ".join(stripped.split())
    alpha_digits = sum(1 for ch in raw if ch.isalnum())
    if (not raw or alpha_digits == 0) and inline_tags == 0:
        return 1.5
    char_based = _count_script_chars(raw, _CHAR_BASED_SCRIPTS)
    if char_based > 0 and char_based >= alpha_digits * 0.5:
        seconds = 0.2 + alpha_digits / 5.5
    else:
        seconds = 0.25 + alpha_digits / 13.5
    seconds += inline_tags * 0.45
    safe_speed = max(0.25, min(4.0, float(speed or 1.0)))
    seconds = seconds / safe_speed
    return max(1.2, min(120.0, round(seconds, 2)))


def synthesize(body: Dict[str, Any]) -> Tuple[bytes, int]:
    global _LAST_SYNTH_META
    _LAST_SYNTH_META = {
        "backend": ACTIVE_BACKEND or "",
        "device": _current_device() if ACTIVE_BACKEND else "",
        "warnings": [],
    }
    raw_text = str(body.get("text", "")).strip()
    if not raw_text:
        raise ValueError("Missing 'text' field")

    raw_requested_language = str(body.get("language", "en-US") or "").strip()
    language = normalize_language_code(raw_requested_language or "en-US")
    raw_reference_language = body.get("reference_language")
    if raw_reference_language is None or not str(raw_reference_language).strip():
        raw_reference_language = body.get("language", "en-US")
    reference_language_str = str(raw_reference_language).strip()
    if not reference_language_str or reference_language_str.upper() == "AUTO":
        # Preserve AUTO so reference auto-transcription detects the language
        # instead of being constrained to English.
        reference_language = "AUTO"
    else:
        reference_language = normalize_language_code(reference_language_str)
    prompt_context = f"{_ACTIVE_MODEL_TAG or ACTIVE_BACKEND or ''}:{reference_language}"
    text = prepare_indic_narration_text(raw_text, language)
    ref_audio_raw = body.get("reference_audio")
    raw_transcript = body.get("reference_transcript") or body.get("ref_text")
    speed = float(body.get("speed", 1.0))
    raw_pitch = body.get("pitch", 0.0)
    try:
        requested_pitch = float(raw_pitch if raw_pitch is not None else 0.0)
    except (TypeError, ValueError):
        requested_pitch = 0.0
    if not math.isfinite(requested_pitch):
        requested_pitch = 0.0
    pitch_semitones = max(-MAX_PITCH_SEMITONES, min(MAX_PITCH_SEMITONES, requested_pitch))
    if abs(requested_pitch - pitch_semitones) > 1e-6:
        _meta_warn(
            f"Requested pitch shift {requested_pitch:+.2f} st is outside "
            f"+/-{MAX_PITCH_SEMITONES:.0f} st; clamped to {pitch_semitones:+.2f} st."
        )
    raw_steps = body.get("num_step", body.get("steps"))
    default_steps = _default_num_steps()
    try:
        requested_steps = int(raw_steps) if raw_steps is not None else int(default_steps)
    except (TypeError, ValueError):
        requested_steps = int(default_steps)
    refinement_steps = max(4, min(64, requested_steps))
    if requested_steps != refinement_steps:
        _meta_warn(
            f"Requested num_step {requested_steps} is outside 4..64; "
            f"using {refinement_steps} steps."
        )
    precision_raw = body.get("precision", body.get("bit_depth", 16))
    try:
        precision = int(precision_raw) if precision_raw is not None else 16
    except (TypeError, ValueError):
        precision = 16
    if precision not in (16, 24, 32):
        _meta_warn(
            f"Unsupported precision {precision_raw!r}; falling back to 16-bit WAV."
        )
        precision = 16
    apply_mastering = _body_bool(body, "mastering", True)
    mastering_profile = str(body.get("mastering_profile") or "").strip().lower()
    isolate_vocals = _body_bool(body, "isolate_vocals", False)
    split_sentences = _body_bool(body, "split_sentences", True)
    preprocess_prompt = _body_bool(body, "preprocess_prompt", True)
    raw_pause_sec = body.get("pause")
    raw_pause_ms = body.get("sentence_pause_ms")
    if raw_pause_ms is None:
        raw_pause_ms = (
            round(float(raw_pause_sec) * 1000.0) if raw_pause_sec is not None else 180
        )
    sentence_pause_ms = max(0, min(5000, int(raw_pause_ms)))
    raw_seed = body.get("seed")
    seed_was_explicit = raw_seed is not None
    seed = raw_seed
    if seed is None and ACTIVE_BACKEND == "omnivoice":
        seed = DEFAULT_OMNIVOICE_SEED
    instruct = body.get("instruct")
    if not mastering_profile and instruct:
        ins_low = str(instruct).lower()
        if "intimate" in ins_low or "close-mic" in ins_low or "close mic" in ins_low:
            mastering_profile = "intimate"

    # Non-OmniVoice backends cannot parse [laugh]/[whisper]/[pause:...] markup
    # and would read the brackets aloud. Strip recognized tags before they see
    # the text. OmniVoice handles the markup natively in parse_omnivoice_segments.
    if ACTIVE_BACKEND != "omnivoice":
        plain_text = strip_paralinguistic_tags_for_tts(text)
        if not plain_text:
            raise ValueError(
                "Input text contains no speakable content after processing emotion tags."
            )
        text = plain_text

    _set_deterministic_seed(seed)

    initial_transcript: Optional[str] = strip_script_markup(raw_transcript)
    cleaned_transcript: Optional[str] = initial_transcript
    _LAST_SYNTH_META["reference_transcript_source"] = "provided" if initial_transcript else "none"
    _LAST_SYNTH_META["num_step"] = refinement_steps
    _LAST_SYNTH_META["preprocess_prompt"] = preprocess_prompt

    # Fast pre-decode cache probe: on repeat OmniVoice synthesis with a supplied
    # transcript, bypass base64 decode, 80Hz highpass, temp WAV disk I/O, and
    # speaker encoder completely. Never probe or alias the raw key when the
    # transcript is missing: that key would be indistinguishable from a
    # previously cached audio-only/degraded prompt and would poison later
    # auto-transcription attempts.
    raw_prompt_key: Optional[str] = None
    cached_prompt: Any = None
    if (
        ref_audio_raw
        and ACTIVE_BACKEND == "omnivoice"
        and not isolate_vocals
        and initial_transcript
    ):
        raw_prompt_key = _compute_raw_prompt_key(
            "omnivoice",
            ref_audio_raw,
            initial_transcript,
            preprocess_prompt,
            context=prompt_context,
        )
        if raw_prompt_key is not None:
            cached_prompt = _PROMPT_CACHE.get(raw_prompt_key)

    if ref_audio_raw and cached_prompt is None:
        ref_samples, ref_sr, tmp_path = decode_ref_audio(ref_audio_raw)
        if not tmp_path or ref_samples.size == 0:
            detail = _LAST_DECODE_ERROR or "unsupported, corrupt, or empty audio"
            raise ValueError(f"Reference audio could not be decoded: {detail}")
        decoded_seconds = round(float(ref_samples.size) / float(max(ref_sr, 1)), 3)
        decoded_rms = float(np.sqrt(np.mean(ref_samples * ref_samples))) if ref_samples.size else 0.0
        _LAST_SYNTH_META["reference_decoded_seconds"] = decoded_seconds
        _LAST_SYNTH_META["reference_sample_rate"] = ref_sr
        log.info(
            "Reference audio decoded: %.2fs @ %d Hz, rms=%.4f",
            decoded_seconds,
            ref_sr,
            decoded_rms,
        )
    else:
        ref_samples, ref_sr, tmp_path = (np.zeros(0, dtype=np.float32), 24000, None)

    window_transcript_dropped = False
    try:
        if tmp_path and ref_samples.size > 0:
            if isolate_vocals:
                ref_samples = isolate_vocals_demucs(ref_samples, ref_sr)
            had_transcript = cleaned_transcript is not None
            window_max_seconds, window_target_seconds = _reference_window_limits(
                ACTIVE_BACKEND
            )
            win_samples, adjusted_transcript = prepare_reference_window(
                ref_samples, ref_sr, cleaned_transcript
            )
            _LAST_SYNTH_META["reference_window_max_seconds"] = window_max_seconds
            _LAST_SYNTH_META["reference_window_target_seconds"] = window_target_seconds
            window_transcript_dropped = had_transcript and adjusted_transcript is None
            if window_transcript_dropped:
                _LAST_SYNTH_META["reference_transcript_source"] = "none"
                _LAST_SYNTH_META["reference_window_transcript_dropped"] = True
                _meta_warn(
                    f"Reference audio exceeded {window_max_seconds:.0f}s; selected the "
                    f"cleanest ~{window_target_seconds:.0f}s passage and "
                    "dropped the full-length transcript."
                )
            if win_samples.size < int(ref_sr * MIN_REFERENCE_SECONDS):
                raise ValueError(
                    "Reference audio is empty or too short after silence trimming "
                    f"(need at least {MIN_REFERENCE_SECONDS:.2f}s of clear speech)."
                )
            scaled_samples, _ = _scale_reference_amplitude(win_samples)
            cleaned_wav_bytes = encode_wav(scaled_samples, sample_rate=ref_sr, bit_depth=16)
            Path(tmp_path).write_bytes(cleaned_wav_bytes)
            cleaned_transcript = adjusted_transcript

            # Auto-transcribe if transcript missing or invalidated after window slicing
            reference_duration_s = float(win_samples.size) / float(max(ref_sr, 1))
            if (
                not cleaned_transcript
                and ACTIVE_BACKEND != "pocket"
                and _is_cloning_capable(ACTIVE_BACKEND)
            ):
                if reference_duration_s < 1.5:
                    _meta_warn(
                        "Reference clip is shorter than 1.5s; skipping automatic "
                        "transcription. Supply reference_transcript for best fidelity."
                    )
                else:
                    transcript_cache_key = VoiceCloneTranscriptCache.compute_key(
                        cleaned_wav_bytes,
                        reference_language,
                        _transcript_cache_asr_tag(reference_language),
                    )
                    cached_auto = _TRANSCRIPT_CACHE.get(transcript_cache_key)
                    validated: Optional[str] = None
                    reason: Optional[str] = None
                    if cached_auto:
                        validated, reason = validate_auto_transcript(
                            cached_auto, reference_language, reference_duration_s
                        )
                    cache_hit = bool(validated)
                    if not validated:
                        validated, reason = auto_transcribe_reference(
                            tmp_path, reference_language, reference_duration_s
                        )
                        if validated:
                            _TRANSCRIPT_CACHE.put(transcript_cache_key, validated)
                    if validated:
                        cleaned_transcript = validated
                        _LAST_SYNTH_META["reference_transcript_source"] = "auto"
                        _meta_warn(
                            "Reference transcript was auto-transcribed"
                            + (" (cached)" if cache_hit else "")
                            + "; verify its accuracy or supply a transcript for best cloning fidelity."
                        )
                    else:
                        _meta_warn(
                            f"Auto-transcribed reference transcript rejected ({reason}); "
                            "continuing with an audio-only voice prompt (voice similarity may be reduced). "
                            "Supply reference_transcript for best fidelity."
                        )
        else:
            cleaned_wav_bytes = b""

        if ACTIVE_BACKEND == "omnivoice":
            # Resolve from the raw request so catalog-specific dialect IDs
            # (acm, aeb, arb, ary, no, npi, ...) are not collapsed by the
            # generic macro normalizer before OmniVoice sees them.
            ov_requested_language = (
                raw_requested_language
                if raw_requested_language
                and raw_requested_language.upper() != "AUTO"
                else language
            )
            ov_lang = _resolve_omnivoice_language(ov_requested_language, _tts_model)
            base_kw: Dict[str, Any] = {
                "language": ov_lang,
                "num_step": refinement_steps,
                "speed": speed,
            }
            if importlib.util.find_spec("tn") is not None:
                base_kw["normalize_text"] = True
            ov_instruct = normalize_omnivoice_instruct(instruct)
            if ov_instruct:
                base_kw["instruct"] = ov_instruct

            if "torch" in sys.modules:
                infer_ctx = sys.modules["torch"].inference_mode()
            else:
                infer_ctx = contextlib.nullcontext()

            with infer_ctx:
                prompt_cache_hit = cached_prompt is not None
                if cached_prompt is None and tmp_path:
                    prompt_key = VoiceClonePromptCache.compute_key(
                        "omnivoice",
                        cleaned_wav_bytes,
                        cleaned_transcript,
                        preprocess_tag=f"{PROMPT_CACHE_SCHEMA}_pre{int(preprocess_prompt)}",
                        context=prompt_context,
                    )
                    cached_prompt = _PROMPT_CACHE.get(prompt_key)
                    prompt_cache_hit = cached_prompt is not None
                    if cached_prompt is None and hasattr(_tts_model, "create_voice_clone_prompt"):
                        prompt_kw: Dict[str, Any] = {
                            "ref_audio": tmp_path,
                            "preprocess_prompt": preprocess_prompt,
                        }
                        if cleaned_transcript is not None:
                            prompt_kw["ref_text"] = cleaned_transcript
                        else:
                            # Never pass ref_text=None here: OmniVoice would
                            # download and run its own whisper-large-v3-turbo on
                            # the fly, which is multi-GB and minutes on CPU.
                            # An empty transcript keeps the audio-token prompt.
                            prompt_kw["ref_text"] = ""
                        cached_prompt = _tts_model.create_voice_clone_prompt(**prompt_kw)
                        _PROMPT_CACHE.put(prompt_key, cached_prompt)
                        # Only alias the pre-decode raw key when the prompt was
                        # built from the full reference with the supplied
                        # transcript. Auto-transcribed or window-dropped
                        # transcripts must not be stored under the raw key.
                        if (
                            raw_prompt_key is not None
                            and initial_transcript is not None
                            and cleaned_transcript == initial_transcript
                            and not window_transcript_dropped
                        ):
                            _PROMPT_CACHE.put(raw_prompt_key, cached_prompt)
                elif cached_prompt is not None and raw_prompt_key is not None:
                    # Keep RAM cache hot on hits loaded from disk
                    _PROMPT_CACHE.put(raw_prompt_key, cached_prompt, persist=False)
                _LAST_SYNTH_META["prompt_cache_hit"] = prompt_cache_hit

                if cached_prompt is not None:
                    base_kw["voice_clone_prompt"] = cached_prompt
                elif tmp_path:
                    base_kw["ref_audio"] = tmp_path
                    # Same guard as create_voice_clone_prompt above: empty string
                    # skips OmniVoice's bundled ASR download; None would trigger it.
                    base_kw["ref_text"] = cleaned_transcript if cleaned_transcript is not None else ""

                sr_out = int(getattr(_tts_model, "sampling_rate", 24000))
                ov_segments, tag_warnings = parse_omnivoice_segments(text)
                for tag_warn in tag_warnings:
                    _meta_warn(tag_warn)
                if not ov_segments:
                    raise ValueError(
                        "Input text contains no speakable content after processing emotion tags."
                    )

                # Audio-only clones have no aligned reference transcript, so
                # OmniVoice's dummy duration heuristic collapses target audio to
                # ~1s. Supply a text-derived duration per chunk instead. This
                # also applies when the audio-only prompt is served from cache:
                # on a cache hit `tmp_path` is None, but OmniVoice still needs
                # the explicit duration or it derives target tokens from the
                # empty reference transcript heuristic (near-zero for many
                # non-Latin scripts, which produced empty WAV payloads).
                has_reference_prompt = cached_prompt is not None or bool(tmp_path)
                audio_only_fallback = has_reference_prompt and cleaned_transcript is None

                def _generate_chunk(chunk_txt: str, instruct_override: Optional[str] = None) -> np.ndarray:
                    gen_kw = dict(base_kw)
                    if instruct_override is not None:
                        gen_kw["instruct"] = instruct_override
                    if audio_only_fallback:
                        gen_kw["duration"] = _estimate_omnivoice_fallback_duration(
                            chunk_txt, language, speed
                        )
                    res = _tts_model.generate(text=chunk_txt, **gen_kw)
                    arr = _extract_audio_array(res)
                    if seed_was_explicit or (
                        arr.size > 0 and float(np.max(np.abs(arr))) > 1e-7
                    ):
                        return arr
                    # The deterministic default seed occasionally produces an
                    # empty/silent waveform for specific language+text pairs
                    # (e.g. Amharic). Retry a small deterministic fallback list
                    # only when the caller did not choose a seed.
                    for fallback_seed in OMNIVOICE_FALLBACK_SEEDS:
                        log.warning(
                            "OmniVoice produced no usable audio with default seed "
                            "%s for language=%s; retrying with seed=%s",
                            DEFAULT_OMNIVOICE_SEED,
                            language,
                            fallback_seed,
                        )
                        _set_deterministic_seed(fallback_seed)
                        res = _tts_model.generate(text=chunk_txt, **gen_kw)
                        arr = _extract_audio_array(res)
                        if arr.size > 0 and float(np.max(np.abs(arr))) > 1e-7:
                            _meta_warn(
                                "OmniVoice default seed produced no usable audio; "
                                f"retried with seed {fallback_seed}."
                            )
                            return arr
                    return arr

                rendered_segments: List[Tuple[str, np.ndarray]] = []
                for seg_kind, seg_payload, seg_whisper in ov_segments:
                    if seg_kind == "pause":
                        pause_samples = int(round(sr_out * (float(seg_payload) / 1000.0)))
                        rendered_segments.append(
                            ("pause", np.zeros(max(0, pause_samples), dtype=np.float32))
                        )
                        continue
                    seg_instruct = (
                        _merge_omnivoice_instruct_token(ov_instruct, "whisper")
                        if seg_whisper
                        else None
                    )
                    text_chunks = split_text_for_inference(
                        seg_payload, max_chars=240, per_sentence=split_sentences, min_chars=12
                    )
                    if len(text_chunks) <= 1:
                        seg_wave = _generate_chunk(
                            text_chunks[0] if text_chunks else seg_payload,
                            instruct_override=seg_instruct,
                        )
                    else:
                        chunk_waves = [
                            _generate_chunk(chunk_txt, instruct_override=seg_instruct)
                            for chunk_txt in text_chunks
                        ]
                        seg_wave = _stitch_audio_chunks(
                            chunk_waves, sample_rate=sr_out, pause_ms=sentence_pause_ms
                        )
                        _cleanup_vram_if_tight()
                    if seg_whisper and len(ov_segments) > 1:
                        seg_wave = _apply_gentle_whisper_contour(seg_wave, sr_out)
                    rendered_segments.append(("speech", seg_wave))

                if len(rendered_segments) == 1 and rendered_segments[0][0] == "speech":
                    audio_f32 = rendered_segments[0][1]
                else:
                    audio_f32 = _join_omnivoice_segments(
                        rendered_segments, sample_rate=sr_out, boundary_pause_ms=40
                    )

        elif ACTIVE_BACKEND == "indicf5":
            if tmp_path and cleaned_transcript is None:
                _meta_warn("IndicF5 works best with an exact reference_transcript for the reference clip.")
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("IndicF5 does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("IndicF5 ignores delivery style instruct prompts.")
            infer_ctx = (
                sys.modules["torch"].inference_mode()
                if "torch" in sys.modules
                else contextlib.nullcontext()
            )
            sr_out = int(getattr(_tts_model, "sampling_rate", 24000))
            with infer_ctx:
                text_chunks = split_text_for_inference(
                    text, max_chars=240, per_sentence=split_sentences, min_chars=12
                )
                chunk_waves: List[np.ndarray] = []
                for chunk_txt in text_chunks or [text]:
                    kw: Dict[str, Any] = {}
                    if tmp_path:
                        kw["ref_audio_path"] = tmp_path
                        if cleaned_transcript is not None:
                            kw["ref_text"] = cleaned_transcript
                    out_wave = _tts_model(chunk_txt, **kw)
                    chunk_waves.append(_extract_audio_array(out_wave))
                audio_f32 = _stitch_audio_chunks(
                    chunk_waves, sample_rate=sr_out, pause_ms=sentence_pause_ms
                )
                if len(chunk_waves) > 1:
                    _cleanup_vram_if_tight()

        elif ACTIVE_BACKEND in ("cosyvoice3", "cosyvoice"):
            if instruct and str(instruct).strip():
                _meta_warn("CosyVoice zero-shot mode ignores delivery style instruct prompts.")
            lang_prefix = language.split("-")[0]
            if tmp_path and cleaned_transcript:
                gen = _tts_model.inference_zero_shot(
                    text, cleaned_transcript, tmp_path, speed=speed, stream=False
                )
            elif tmp_path:
                gen = _tts_model.inference_cross_lingual(
                    f"<|{lang_prefix}|>{text}", tmp_path, speed=speed, stream=False
                )
            else:
                spks = _tts_model.list_available_spks()
                spk = spks[0] if spks else "中文女"
                gen = _tts_model.inference_sft(text, spk, speed=speed, stream=False)
            parts = [_extract_audio_array(item) for item in list(gen)]
            parts = [p for p in parts if p.size > 0]
            audio_f32 = np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)
            sr_out = 24000

        elif ACTIVE_BACKEND == "f5tts":
            if tmp_path and not (cleaned_transcript or "").strip():
                _meta_warn("F5-TTS works best with an exact reference_transcript; empty transcript may reduce clone fidelity.")
            if instruct and str(instruct).strip():
                _meta_warn("F5-TTS ignores delivery style instruct prompts.")
            kw = {"gen_text": text, "speed": speed, "nfe_step": refinement_steps}
            if tmp_path:
                kw["ref_audio"] = tmp_path
                kw["ref_text"] = cleaned_transcript or ""
            wav, sr, _ = _tts_model.infer(**kw)
            audio_f32 = _extract_audio_array(wav)
            sr_out = int(sr)

        elif ACTIVE_BACKEND == "kokoro":
            kokoro_voice = str(body.get("voice") or "").strip() or "af_heart"
            parts = []
            try:
                results = _tts_model(
                    text, voice=kokoro_voice, speed=speed, language=language
                )
                for _, _, audio in results:
                    if audio is None:
                        continue
                    arr = _extract_audio_array(audio)
                    if arr.size > 0:
                        parts.append(arr)
            except (ImportError, ModuleNotFoundError) as exc:
                raise ValueError(
                    f"Kokoro voice '{kokoro_voice}' / language '{language}' is not "
                    f"available in this runtime: {exc}"
                ) from exc
            if not parts:
                raise RuntimeError(
                    f"Kokoro produced no audio for voice '{kokoro_voice}'"
                )
            audio_f32 = np.concatenate(parts)
            sr_out = 24000

        elif ACTIVE_BACKEND == "chatterbox":
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("Chatterbox does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("Chatterbox ignores delivery style instruct prompts.")
            kw: Dict[str, Any] = {}
            if tmp_path:
                kw["audio_prompt_path"] = tmp_path
            wav = _tts_model.generate(text, **kw)
            audio_f32 = _extract_audio_array(wav)
            sr_out = int(getattr(_tts_model, "sr", 24000))

        elif ACTIVE_BACKEND == "kitten":
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("KittenTTS does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("KittenTTS ignores delivery style instruct prompts.")
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                out_wav = tf.name
            try:
                _tts_model.generate_to_file(text, out_wav)
                with wave.open(out_wav, "rb") as wf:
                    sr_out = wf.getframerate()
                    pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16)
                    audio_f32 = pcm.astype(np.float32) / 32768.0
            finally:
                if os.path.exists(out_wav):
                    os.unlink(out_wav)

        elif ACTIVE_BACKEND == "canto":
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("Canto-TTS does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("Canto-TTS ignores delivery style instruct prompts.")
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                out_wav = tf.name
            try:
                _tts_model.synthesize(text, out_wav, quality="duration_filter")
                with wave.open(out_wav, "rb") as wf:
                    sr_out = wf.getframerate()
                    pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16)
                    audio_f32 = pcm.astype(np.float32) / 32768.0
            finally:
                if os.path.exists(out_wav):
                    os.unlink(out_wav)

        elif ACTIVE_BACKEND == "pocket":
            pocket_voice = (
                str(body.get("voice") or "").strip()
                or os.environ.get("POCKET_TTS_VOICE", "").strip()
                or "alba"
            )
            cloning = bool(getattr(_tts_model, "has_voice_cloning", False))
            if tmp_path:
                if not cloning:
                    raise ValueError(
                        "Pocket TTS voice cloning requires the gated kyutai/pocket-tts "
                        "weights and a logged-in Hugging Face account. The non-gated "
                        "pocket-tts-without-voice-cloning model only supports preset "
                        f"voices (e.g. '{pocket_voice}')."
                    )
                prompt_state = _tts_model.get_state_for_audio_prompt(
                    Path(tmp_path), truncate=True
                )
            else:
                prompt_state = _tts_model.get_state_for_audio_prompt(pocket_voice)
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("Pocket TTS does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("Pocket TTS ignores delivery style instruct prompts.")
            generated = _tts_model.generate_audio(prompt_state, text)
            if hasattr(generated, "detach"):
                generated = generated.detach()
            if hasattr(generated, "cpu"):
                generated = generated.cpu()
            if hasattr(generated, "numpy"):
                generated = generated.numpy()
            arr = np.asarray(generated, dtype=np.float32)
            if arr.ndim == 2:
                # Pocket returns [channels, samples]; average channels to mono.
                arr = arr.mean(axis=0)
            audio_f32 = sanitize_audio(arr.reshape(-1))
            sr_out = int(getattr(_tts_model, "sample_rate", 24000))

        elif ACTIVE_BACKEND == "qwen3_tts":
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("Qwen3-TTS Base does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("Qwen3-TTS Base ignores delivery style instruct prompts.")
            if not tmp_path:
                raise ValueError(
                    "Qwen3-TTS Base requires reference_audio for zero-shot voice cloning."
                )
            if not (cleaned_transcript or "").strip():
                _meta_warn(
                    "Qwen3-TTS Base works best with an exact reference_transcript for the reference clip."
                )
            q_lang = _resolve_qwen3_tts_language(language)
            if q_lang is None:
                _meta_warn(
                    f"Language '{language}' is outside Qwen3-TTS Base's 10 core languages "
                    "(zh/en/ja/ko/de/fr/ru/pt/es/it); using 'Auto'. Use OmniVoice for Malayalam/Indic."
                )
                q_lang = "Auto"
            infer_ctx = (
                sys.modules["torch"].inference_mode()
                if "torch" in sys.modules
                else contextlib.nullcontext()
            )
            sr_out = 24000
            with infer_ctx:
                text_chunks = split_text_for_inference(
                    text, max_chars=240, per_sentence=split_sentences, min_chars=12
                )
                chunk_waves: List[np.ndarray] = []
                for chunk_txt in text_chunks or [text]:
                    wavs, chunk_sr = _tts_model.generate_voice_clone(
                        text=chunk_txt,
                        language=q_lang,
                        ref_audio=tmp_path,
                        ref_text=cleaned_transcript or "",
                    )
                    sr_out = int(chunk_sr or sr_out)
                    first_wav = wavs[0] if isinstance(wavs, (list, tuple)) and wavs else wavs
                    chunk_waves.append(_extract_audio_array(first_wav))
                audio_f32 = _stitch_audio_chunks(
                    chunk_waves, sample_rate=sr_out, pause_ms=sentence_pause_ms
                )
                if len(chunk_waves) > 1:
                    _cleanup_vram_if_tight()

        elif ACTIVE_BACKEND == "voxcpm":
            vox_kw: Dict[str, Any] = {
                "text": text,
                "inference_timesteps": max(4, min(16, refinement_steps)),
            }
            if tmp_path:
                vox_kw["reference_wav_path"] = str(tmp_path)
            if abs(speed - 1.0) > 1e-3:
                _meta_warn("VoxCPM does not support speed control; using native pace.")
            if instruct and str(instruct).strip():
                _meta_warn("VoxCPM ignores delivery style instruct prompts.")
            wav = _tts_model.generate(**vox_kw)
            audio_f32 = _extract_audio_array(wav)
            sr_out = int(
                getattr(
                    getattr(_tts_model, "tts_model", None),
                    "sample_rate",
                    getattr(_tts_model, "sample_rate", 44100),
                )
            )

        else:
            raise RuntimeError(f"No active neural backend loaded (ACTIVE_BACKEND={ACTIVE_BACKEND})")

    finally:
        if tmp_path and tmp_path != ref_audio_raw and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    transcript_hint = ""
    if ref_audio_raw and cleaned_transcript is None:
        transcript_hint = (
            " (reference audio has no usable transcript; auto-transcription failed "
            "or was rejected, so supply reference_transcript for this reference clip)"
        )
    audio_f32 = sanitize_audio(audio_f32)
    if audio_f32.size == 0:
        raise RuntimeError(
            f"Neural backend '{ACTIVE_BACKEND or 'unknown'}' produced no audio "
            f"for the requested text (language={language}){transcript_hint}"
        )
    if float(np.max(np.abs(audio_f32))) <= 1e-7:
        raise RuntimeError(
            f"Neural backend '{ACTIVE_BACKEND or 'unknown'}' produced silent audio "
            f"for the requested text (language={language}){transcript_hint}"
        )
    if abs(pitch_semitones) >= 1e-3:
        audio_f32 = apply_pitch_shift(audio_f32, sr_out, pitch_semitones)
    if apply_mastering:
        if mastering_profile in ("intimate", "close_mic", "close-mic"):
            audio_f32 = apply_close_mic_intimate_mastering(audio_f32, sample_rate=sr_out)
        else:
            audio_f32 = apply_broadcast_mastering(audio_f32, sample_rate=sr_out)
    else:
        audio_f32 = peak_limit_numpy(audio_f32, sample_rate=sr_out, ceiling_db=-0.5)

    wav_bytes = encode_wav(audio_f32, sample_rate=sr_out, bit_depth=precision)
    return wav_bytes, sr_out


# ---------------------------------------------------------------------------
# HTTP Server Handler
# ---------------------------------------------------------------------------


_SIDECAR_TOKEN_ENV = "VOXFORGE_SIDECAR_TOKEN"
_SIDECAR_TOKEN_HEADER = "X-VoxForge-Sidecar-Token"


def _configured_sidecar_token() -> str:
    return os.environ.get(_SIDECAR_TOKEN_ENV, "").strip()


def _header_value(headers: Any, name: str) -> str:
    if headers is None:
        return ""
    value = None
    try:
        value = headers.get(name)
    except Exception:
        value = None
    if value is None:
        target = name.lower()
        try:
            items = headers.items()
        except Exception:
            items = ()
        for key, candidate in items:
            if str(key).lower() == target:
                value = candidate
                break
    return str(value).strip() if value is not None else ""


def _hostname_is_loopback(host_header: str) -> bool:
    host = host_header.strip().lower()
    if not host:
        return True
    if host.startswith("["):
        end = host.find("]")
        if end <= 0:
            return False
        hostname = host[1:end]
        remainder = host[end + 1 :]
        if remainder and not (
            remainder.startswith(":") and remainder[1:].isdigit()
        ):
            return False
    elif host.count(":") == 1:
        hostname, port = host.split(":", 1)
        if port and not port.isdigit():
            return False
    else:
        hostname = host
    return (
        hostname in ("localhost", "127.0.0.1", "::1")
        or hostname.endswith(".localhost")
    )


def _origin_is_loopback(origin: str) -> bool:
    origin = origin.strip().lower()
    if not origin or origin == "null" or "://" not in origin:
        return False
    scheme, rest = origin.split("://", 1)
    if scheme not in ("http", "https"):
        return False
    authority = rest.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if "@" in authority:
        return False
    return _hostname_is_loopback(authority)


class SidecarHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        log.debug(fmt, *args)

    def _send_json(self, code: int, data: Any):
        payload = json.dumps(data).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    @staticmethod
    def _header_safe(value: Any, max_len: int = 1024) -> str:
        cleaned = re.sub(r"[\r\n]+", " ", str(value))
        return cleaned.encode("ascii", "ignore").decode("ascii")[:max_len]

    def _send_wav(self, wav_bytes: bytes, meta: Optional[Dict[str, Any]] = None):
        meta = meta if meta is not None else _LAST_SYNTH_META
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(wav_bytes)))
        backend = meta.get("backend") or ACTIVE_BACKEND or ""
        device = meta.get("device") or (_current_device() if ACTIVE_BACKEND else "")
        if backend:
            self.send_header("X-VoxForge-Backend", self._header_safe(backend, 64))
        if device:
            self.send_header("X-VoxForge-Device", self._header_safe(device, 64))
        warnings = meta.get("warnings") or []
        if warnings:
            joined = " | ".join(str(w) for w in warnings)
            self.send_header("X-VoxForge-Warnings", self._header_safe(joined))
        self.send_header(
            "X-VoxForge-Transcript-Source",
            self._header_safe(meta.get("reference_transcript_source", "none"), 32),
        )
        if "prompt_cache_hit" in meta:
            self.send_header(
                "X-VoxForge-Prompt-Cache",
                "hit" if meta.get("prompt_cache_hit") else "miss",
            )
        self.end_headers()
        self.wfile.write(wav_bytes)

    def _request_boundary_allowed(self) -> bool:
        headers = getattr(self, "headers", None)
        if headers is None:
            return True
        if not _hostname_is_loopback(_header_value(headers, "Host")):
            self._send_json(403, {"error": "Host is not permitted"})
            return False
        origin = _header_value(headers, "Origin")
        if origin and not _origin_is_loopback(origin):
            self._send_json(403, {"error": "Cross-origin requests are not permitted"})
            return False
        if _header_value(headers, "Sec-Fetch-Site").lower() == "cross-site":
            self._send_json(403, {"error": "Cross-site requests are not permitted"})
            return False
        return True

    def _token_authorized(self) -> bool:
        expected = _configured_sidecar_token()
        if not expected:
            return True
        headers = getattr(self, "headers", None)
        supplied = _header_value(headers, _SIDECAR_TOKEN_HEADER)
        return bool(supplied) and hmac.compare_digest(supplied, expected)

    def do_GET(self):
        if not self._request_boundary_allowed():
            return
        path = self.path.split("?")[0].rstrip("/")
        if path in ("", "/health", "/healthz"):
            payload = _health_payload()
            self._send_json(200 if ACTIVE_BACKEND else 503, payload)
        elif path == "/languages":
            langs = load_languages_catalog()
            self._send_json(200, {"count": len(langs), "languages": langs})
        else:
            self._send_json(404, {"error": "not found"})

    def do_POST(self):
        if not self._request_boundary_allowed():
            return
        if not self._token_authorized():
            self._send_json(401, {"error": "Sidecar authentication required"})
            return
        path = self.path.split("?")[0].rstrip("/")
        raw_length = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_length)
        except (TypeError, ValueError):
            self._send_json(400, {"error": "Invalid Content-Length header"})
            return
        if length < 0:
            self._send_json(400, {"error": "Invalid Content-Length header"})
            return
        if length > MAX_REQUEST_BYTES:
            self._send_json(
                413,
                {
                    "error": (
                        f"Request body of {length} bytes exceeds the "
                        f"{MAX_REQUEST_BYTES} byte limit"
                    )
                },
            )
            return
        raw = self.rfile.read(length) if length else b"{}"
        if path == "/shutdown":
            client_ip = (
                str(self.client_address[0]) if getattr(self, "client_address", None) else ""
            )
            authorized = (
                client_ip in ("127.0.0.1", "::1", "localhost")
                and self.headers.get("X-VoxForge-Shutdown") == "1"
            )
            if not authorized:
                self._send_json(403, {"error": "shutdown requires local VoxForge request"})
                return
            self._send_json(202, {"status": "shutting_down"})
            try:
                self.wfile.flush()
            except Exception:
                pass
            self.server.request_shutdown()
            return
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            self._send_json(400, {"error": f"Invalid JSON: {exc}"})
            return

        # Accept OpenAI-compatible /v1/audio/speech payloads (`input`, `voice`)
        # as well as the native VoxForge payload (`text`).
        if "text" not in body or not str(body.get("text", "")).strip():
            if isinstance(body.get("input"), str):
                body["text"] = body["input"]

        if path == "/transcribe":
            audio_raw = body.get("audio_base64") or body.get("reference_audio") or body.get("audio")
            if not audio_raw:
                self._send_json(400, {"error": "Missing 'audio_base64' field"})
                return
            prev_container_only = bool(
                getattr(_DECODE_TLS, "container_only", False)
            )
            prev_disallow_paths = bool(
                getattr(_DECODE_TLS, "disallow_paths", False)
            )
            _DECODE_TLS.container_only = True
            _DECODE_TLS.disallow_paths = True
            try:
                samples, sample_rate, tmp_path = decode_ref_audio(audio_raw)
            except ValueError:
                self._send_json(
                    400,
                    {
                        "error": (
                            "Failed to decode reference audio payload "
                            "(unsupported, corrupt, or empty audio)"
                        )
                    },
                )
                return
            finally:
                _DECODE_TLS.container_only = prev_container_only
                _DECODE_TLS.disallow_paths = prev_disallow_paths
            try:
                if not tmp_path or samples.size == 0:
                    self._send_json(
                        400,
                        {
                            "error": (
                                "Failed to decode reference audio payload "
                                "(unsupported, corrupt, or empty audio)"
                            )
                        },
                    )
                    return
                duration_s = float(samples.size) / float(max(sample_rate, 1))
                _clear_last_asr_detection()
                validated, reason, detected_language, language_probability = (
                    auto_transcribe_reference_detailed(
                        tmp_path,
                        body.get("language"),
                        duration_s,
                        allow_language_fallback=bool(
                            body.get("allow_language_fallback", False)
                        ),
                    )
                )
                self._send_json(
                    200,
                    {
                        "text": validated or "",
                        "valid": bool(validated),
                        "warning": reason,
                        "model": _get_last_asr_model(),
                        "duration_seconds": round(duration_s, 3),
                        "language": detected_language,
                        "language_probability": language_probability,
                        "segments": _get_last_asr_segments(),
                    },
                )
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass
            return

        if path == "/bake":
            try:
                result = bake_pocket_voice_pack(body)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            except Exception as exc:
                log.exception("Pocket voice-pack bake error")
                self._send_json(500, {"error": str(exc)})
                return
            self._send_json(200, result)
            return

        text = str(body.get("text", "")).strip()
        if not text:
            self._send_json(400, {"error": "Missing 'text' field"})
            return
        if not ACTIVE_BACKEND:
            self._send_json(
                503,
                {
                    "ready": False,
                    "backend": "none",
                    "error": _LOAD_ERROR or "No neural TTS backend loaded",
                },
            )
            return

        with _lock:
            prev_disallow_paths = bool(
                getattr(_DECODE_TLS, "disallow_paths", False)
            )
            _DECODE_TLS.disallow_paths = True
            try:
                try:
                    wav_bytes, _ = synthesize(body)
                except ValueError as exc:
                    warnings = list(_LAST_SYNTH_META.get("warnings", []))
                    self._send_json(
                        400,
                        {
                            "error": str(exc),
                            **({"warnings": warnings} if warnings else {}),
                        },
                    )
                    return
                except Exception as exc:
                    log.exception("Synthesis error")
                    warnings = list(_LAST_SYNTH_META.get("warnings", []))
                    try:
                        self._send_json(
                            500,
                            {
                                "error": str(exc),
                                **({"warnings": warnings} if warnings else {}),
                            },
                        )
                    except (
                        BrokenPipeError,
                        ConnectionAbortedError,
                        ConnectionResetError,
                    ) as send_exc:
                        log.info(
                            "Client disconnected before receiving synthesis error response: %s",
                            send_exc,
                        )
                    return
            finally:
                _DECODE_TLS.disallow_paths = prev_disallow_paths
            try:
                self._send_wav(wav_bytes, dict(_LAST_SYNTH_META))
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError) as exc:
                # The client timed out or cancelled after synthesis finished
                # (common on slow CPU runs). This is not a synthesis failure.
                log.info(
                    "Client disconnected before receiving synthesis audio (%d bytes): %s",
                    len(wav_bytes),
                    exc,
                )


class SidecarHTTPServer(http.server.ThreadingHTTPServer):
    """ThreadingHTTPServer that prevents Windows SO_REUSEADDR dual-bind conflicts."""

    # On Windows, SO_REUSEADDR lets a second live process bind the same port and
    # silently shadow/split requests. Keep POSIX TIME_WAIT reuse elsewhere.
    allow_reuse_address = os.name != "nt"
    daemon_threads = True

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._shutdown_requested = threading.Event()
        self._shutdown_started = threading.Lock()

    def request_shutdown(self) -> None:
        """Ask serve_forever() to stop. Safe from HTTP/signal/watchdog threads."""
        if not self._shutdown_started.acquire(blocking=False):
            return
        self._shutdown_requested.set()
        threading.Thread(
            target=self.shutdown, name="sidecar-shutdown", daemon=True
        ).start()

    def server_bind(self) -> None:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def _parent_process_alive(pid: int) -> bool:
    """Return True while the owning VoxForge process still exists."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return True
    if pid <= 0:
        return True
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            open_process = kernel32.OpenProcess
            open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            open_process.restype = wintypes.HANDLE
            wait_for_single_object = kernel32.WaitForSingleObject
            wait_for_single_object.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            wait_for_single_object.restype = wintypes.DWORD
            close_handle = kernel32.CloseHandle
            close_handle.argtypes = [wintypes.HANDLE]
            close_handle.restype = wintypes.BOOL

            handle = open_process(0x00100000 | 0x1000, False, pid)
            if not handle:
                # ERROR_ACCESS_DENIED means the process exists but is not ours;
                # treat it as alive instead of falsely triggering a shutdown.
                return getattr(ctypes, "get_last_error", lambda: 0)() == 5
            try:
                # WAIT_TIMEOUT (258) means the process is still running.
                return wait_for_single_object(handle, 0) == 0x00000102
            finally:
                close_handle(handle)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return True


def _start_parent_watchdog(parent_pid: int, server: "SidecarHTTPServer") -> None:
    if parent_pid <= 0:
        return

    def watch() -> None:
        while not server._shutdown_requested.wait(2.0):
            if not _parent_process_alive(parent_pid):
                log.warning(
                    "Parent process %d exited; shutting down orphaned sidecar", parent_pid
                )
                server.request_shutdown()
                return

    threading.Thread(
        target=watch, name="sidecar-parent-watchdog", daemon=True
    ).start()


def _install_shutdown_signals(server: "SidecarHTTPServer") -> None:
    def handle(signum, _frame):
        log.info("Received signal %s; shutting down sidecar...", signum)
        server.request_shutdown()

    for name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, handle)
        except Exception:
            pass


def main():
    parser = argparse.ArgumentParser(description="VoxForge Neural Sidecar")
    parser.add_argument(
        "--backend",
        choices=["omnivoice", "indicf5", "chatterbox", "cosyvoice", "cosyvoice3", "f5tts", "kokoro", "kitten", "canto", "pocket", "voxcpm", "qwen3_tts"],
        default=None,
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("VOXFORGE_SIDECAR_PORT", 9000)),
    )
    parser.add_argument(
        "--parent-pid",
        type=int,
        default=int(os.environ.get("VOXFORGE_PARENT_PID", "0") or "0"),
        help="Owning VoxForge process PID; sidecar exits if that process exits.",
    )
    args = parser.parse_args()

    loaded = load_backend(preferred=args.backend)
    if not loaded:
        log.error(
            "Sidecar has no neural TTS backend loaded (%s); serving /health as 503 "
            "so VoxForge can report the cause. Port: %d",
            _LOAD_ERROR or "unknown error",
            args.port,
        )
    if loaded and ACTIVE_BACKEND != "pocket" and _is_cloning_capable(ACTIVE_BACKEND):
        _prefetch_malayalam_asr_async()
    server = SidecarHTTPServer(("127.0.0.1", args.port), SidecarHandler)
    _install_shutdown_signals(server)
    _start_parent_watchdog(args.parent_pid, server)
    log.info(
        "VoxForge Neural Sidecar listening on http://127.0.0.1:%d (backend=%s, device=%s, ready=%s)",
        args.port,
        ACTIVE_BACKEND or "none",
        _current_device() if ACTIVE_BACKEND else detect_device(),
        loaded,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.request_shutdown()
    finally:
        log.info("Shutting down sidecar...")
        server.server_close()


if __name__ == "__main__":
    main()
