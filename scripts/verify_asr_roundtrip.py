"""Opt-in ASR round-trip verification for synthesized/cloned narration audio.

Compares expected script text against an offline Whisper/faster-whisper
transcription, checking overall token recall and ordinal/numeral preservation
(e.g., Malayalam chillu vs vowel-carrier forms like ഒന്ന്/ഒന്നു).

Example:
  python scripts/verify_asr_roundtrip.py --wav out.wav --expected "..." --lang ml
"""

from __future__ import annotations

import argparse
import re
import sys
import unicodedata
from pathlib import Path
from typing import Dict, List


_CHILLU_VARIANTS = {
    "ഒന്ന്": "ഒന്നു",
    "രണ്ട്": "രണ്ടു",
    "മൂന്ന്": "മൂന്നു",
    "നാല്": "നാലു",
    "അഞ്ച്": "അഞ്ചു",
    "ആറ്": "ആറു",
    "ഏഴ്": "ഏഴു",
}

_PUNCT_RE = re.compile(r"[^\w\s\u0D00-\u0D7F\u0900-\u097F\u0980-\u09FF\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF]+")


def normalize_for_asr_match(text: str) -> List[str]:
    """Normalize text (NFC, punctuation strip, Indic chillu carrier unification) into tokens."""
    norm = unicodedata.normalize("NFC", text or "").lower()
    norm = _PUNCT_RE.sub(" ", norm)
    tokens: List[str] = []
    for raw in norm.split():
        tokens.append(_CHILLU_VARIANTS.get(raw, raw))
    return tokens


def score_transcript_roundtrip(expected_text: str, recognized_text: str) -> Dict[str, object]:
    """Return token recall ratio and missing tokens between expected and recognized transcripts."""
    expected_tokens = normalize_for_asr_match(expected_text)
    recognized_set = set(normalize_for_asr_match(recognized_text))
    if not expected_tokens:
        return {"recall": 1.0, "matched": 0, "total": 0, "missing_tokens": []}

    matched = [tok for tok in expected_tokens if tok in recognized_set]
    missing = [tok for tok in expected_tokens if tok not in recognized_set]
    return {
        "recall": round(len(matched) / len(expected_tokens), 4),
        "matched": len(matched),
        "total": len(expected_tokens),
        "missing_tokens": missing,
    }


def transcribe_audio_offline(wav_path: Path, language: str = "ml", model_name: str = "small") -> str:
    """Transcribe a rendered WAV using installed faster-whisper or openai-whisper runtime."""
    try:
        from faster_whisper import WhisperModel  # type: ignore

        model = WhisperModel(model_name, device="cpu", compute_type="int8")
        segments, _ = model.transcribe(str(wav_path), language=language, beam_size=5)
        return " ".join(seg.text.strip() for seg in segments).strip()
    except ImportError:
        import whisper  # type: ignore

        model = whisper.load_model(model_name, device="cpu")
        result = model.transcribe(str(wav_path), language=language)
        return str(result.get("text", "")).strip()


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify synthesized speech intelligibility via ASR round-trip")
    parser.add_argument("--wav", required=True, type=Path, help="Rendered audio WAV path")
    parser.add_argument("--expected", required=True, help="Expected spoken text (or path to UTF-8 text file)")
    parser.add_argument("--lang", default="ml", help="ISO-639-1 language code for ASR (default: ml)")
    parser.add_argument("--model", default="small", help="Whisper model id/path (e.g. kavyamanohar/whisper-small-malayalam)")
    parser.add_argument("--min-recall", type=float, default=0.75, help="Minimum token recall threshold (default: 0.75)")
    args = parser.parse_args(argv)

    if not args.wav.is_file():
        print(f"ERROR: audio file not found: {args.wav}", file=sys.stderr)
        return 2

    expected_text = (
        Path(args.expected).read_text(encoding="utf-8")
        if Path(args.expected).is_file()
        else args.expected
    )
    transcript = transcribe_audio_offline(args.wav, language=args.lang, model_name=args.model)
    report = score_transcript_roundtrip(expected_text, transcript)
    print(f"Transcript: {transcript}")
    print(
        f"Recall: {report['recall']} ({report['matched']}/{report['total']}), missing={report['missing_tokens']}"
    )
    return 0 if float(report["recall"]) >= args.min_recall else 1


if __name__ == "__main__":
    raise SystemExit(main())
