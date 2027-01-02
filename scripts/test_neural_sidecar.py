"""Unit tests for VoxForge neural sidecar DSP, cloning prep, caching, and routing."""

import base64
import contextlib
import hashlib
import io
import json
import os
import subprocess
import sys
import threading
import time
import types
import wave
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import neural_sidecar as sidecar  # noqa: E402


def _make_tone(freq_hz: float, duration_s: float = 1.0, sr: int = 24000, amp: float = 0.5) -> np.ndarray:
    t = np.arange(int(sr * duration_s), dtype=np.float32) / float(sr)
    return (np.sin(2.0 * np.pi * freq_hz * t) * amp).astype(np.float32)


def _wav_bytes_from_f32(samples: np.ndarray, sr: int = 24000, channels: int = 1) -> bytes:
    buf = io.BytesIO()
    clipped = np.clip(samples, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype(np.int16)
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def test_apply_highpass_80hz_attenuates_rumble_preserves_speech():
    sr = 24000
    rumble = _make_tone(20.0, 1.0, sr, amp=0.6)
    speech = _make_tone(400.0, 1.0, sr, amp=0.3)

    rumble_out = sidecar.apply_highpass_80hz(rumble, sample_rate=sr)
    speech_out = sidecar.apply_highpass_80hz(speech, sample_rate=sr)

    rumble_rms_in = float(np.sqrt(np.mean(rumble[sr // 4 :] ** 2)))
    rumble_rms_out = float(np.sqrt(np.mean(rumble_out[sr // 4 :] ** 2)))
    speech_rms_in = float(np.sqrt(np.mean(speech[sr // 4 :] ** 2)))
    speech_rms_out = float(np.sqrt(np.mean(speech_out[sr // 4 :] ** 2)))

    assert rumble_rms_out < rumble_rms_in * 0.25
    assert speech_rms_out > speech_rms_in * 0.90
    assert sidecar.apply_highpass_80hz(np.array([], dtype=np.float32), sr).size == 0


def test_sanitize_audio_replaces_nonfinite():
    arr = np.array([0.1, np.nan, np.inf, -np.inf, -0.2], dtype=np.float32)
    cleaned = sidecar.sanitize_audio(arr)
    assert np.all(np.isfinite(cleaned))
    assert np.allclose(cleaned, [0.1, 0.0, 0.0, 0.0, -0.2])


def test_downmix_to_mono_prevents_phase_cancellation():
    sig = _make_tone(220.0, 0.25, 24000, amp=0.5)
    inverted_stereo = np.stack([sig, -sig], axis=1)
    mono = sidecar.downmix_to_mono(inverted_stereo)
    mono_rms = float(np.sqrt(np.mean(mono ** 2)))
    sig_rms = float(np.sqrt(np.mean(sig ** 2)))
    # Naive averaging yields ~0 RMS; phase-safe downmix preserves signal energy
    assert mono_rms > sig_rms * 0.85


def test_remove_silence_safe_ladder_never_empties_quiet_clip():
    sr = 24000
    pad = np.zeros(sr // 2, dtype=np.float32)
    # Very quiet speech (~ -62 dBFS amplitude ~0.0008)
    quiet = _make_tone(300.0, 0.6, sr, amp=0.0012)
    audio = np.concatenate([pad, quiet, pad])
    trimmed = sidecar.remove_silence_safe(audio, sample_rate=sr)
    assert trimmed.size >= int(0.4 * sr)
    assert float(np.max(np.abs(trimmed))) > 0.0


def test_best_reference_window_drops_long_transcript_to_prevent_misalignment():
    sr = 24000
    # 24s clip (> 20s limit): quiet first 6s, strong speech in middle, quiet tail
    quiet = _make_tone(200.0, 6.0, sr, amp=0.02)
    strong = _make_tone(280.0, 12.0, sr, amp=0.35)
    tail = _make_tone(200.0, 6.0, sr, amp=0.02)
    long_clip = np.concatenate([quiet, strong, tail])

    windowed, adjusted_text = sidecar.prepare_reference_window(
        long_clip, sr, "This whole 24 second transcript must be dropped."
    )
    assert windowed.size <= int(15.2 * sr)
    assert windowed.size >= int(8.0 * sr)
    assert float(np.sqrt(np.mean(windowed ** 2))) > 0.15
    assert adjusted_text is None


def test_strip_script_markup_and_normalize_lang():
    cleaned = sidecar.strip_script_markup("Hello [pause 500ms] world [laugh] [[s iː|see]]!")
    assert "[pause" not in cleaned
    assert "[laugh]" not in cleaned
    assert "Hello" in cleaned and "world" in cleaned and "see!" in cleaned
    assert sidecar.strip_script_markup("  [sigh]  ") is None

    assert sidecar.normalize_language_code("arb") == "ar"
    assert sidecar.normalize_language_code("mal") == "ml"
    assert sidecar.normalize_language_code("ml-Latn") == "ml"
    assert sidecar.normalize_language_code("Portuguese (Brazil)") == "pt-BR"


def test_sliding_window_min_matches_bruteforce_at_block_boundaries():
    import numpy as np

    rng = np.random.default_rng(7)
    for n in list(range(1, 130)) + [360, 361, 362, 363, 364, 365, 2400, 72500]:
        values = rng.integers(0, 100, size=n).astype(np.float32)
        for width in (1, 2, 3, 5, 121, n, n + 7):
            got = sidecar._sliding_window_min(values, width)
            k = min(width, n)
            pad_left = k // 2
            pad_right = k - 1 - pad_left
            expected = np.array(
                [values[max(0, i - pad_left) : min(n, i + pad_right + 1)].min() for i in range(n)],
                dtype=np.float32,
            )
            assert np.array_equal(got, expected), (n, width)


def test_peak_limit_numpy_handles_length_one_mod_window():
    import numpy as np

    # 364 = 3 * 121 + 1 — the last output sits at offset 0 of the final van
    # Herk block. This used to raise IndexError during broadcast mastering.
    samples = np.full(364, 0.95, dtype=np.float32)
    limited = sidecar.peak_limit_numpy(samples, sample_rate=24000, ceiling_db=-1.0)
    assert limited.shape == samples.shape
    assert float(np.max(np.abs(limited))) <= 10.0 ** (-1.0 / 20.0) + 1e-5


def test_peak_limit_numpy_van_herk_enforces_ceiling_and_silence_floor():
    sr = 24000
    hot = _make_tone(350.0, 0.5, sr, amp=1.8)
    hot[120] = np.nan
    limited = sidecar.peak_limit_numpy(hot, sample_rate=sr, ceiling_db=-1.0)
    ceiling_lin = 10.0 ** (-1.0 / 20.0)
    assert np.all(np.isfinite(limited))
    assert float(np.max(np.abs(limited))) <= ceiling_lin + 1e-4

    # Silence below -50 dBFS must stay quiet (never amplified to static)
    silent = np.full(sr, 1e-5, dtype=np.float32)
    leveled = sidecar.level_speech_numpy(silent, sample_rate=sr)
    assert float(np.max(np.abs(leveled))) < 1e-3


def test_encode_wav_and_decode_ref_audio_roundtrip_all_bit_depths():
    sr = 24000
    tone = _make_tone(300.0, 0.5, sr, amp=0.4)
    for depth in (16, 24, 32):
        wav_bytes = sidecar.encode_wav(tone, sample_rate=sr, bit_depth=depth)
        assert wav_bytes[:4] == b"RIFF"
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        samples, out_sr, tmp_path = sidecar.decode_ref_audio(b64)
        try:
            assert out_sr == sr
            assert samples.size > sr // 4
            assert np.all(np.isfinite(samples))
            assert tmp_path and Path(tmp_path).exists()
        finally:
            if tmp_path and Path(tmp_path).exists():
                Path(tmp_path).unlink(missing_ok=True)


def test_prompt_cache_lru_and_languages_catalog():
    cache = sidecar.VoiceClonePromptCache(max_entries=2)
    cache.put("k1", {"emb": 1})
    cache.put("k2", {"emb": 2})
    assert cache.get("k1") == {"emb": 1}  # k1 now MRU
    cache.put("k3", {"emb": 3})  # evicts k2
    assert cache.get("k2") is None
    assert cache.get("k1") == {"emb": 1}
    assert cache.get("k3") == {"emb": 3}

    langs = sidecar.load_languages_catalog()
    assert len(langs) >= 600


def test_synthesize_omnivoice_mock_passes_seed_cleaned_ref_and_precision(monkeypatch):
    captured = {}

    class DummyTensor:
        def __init__(self, arr):
            self._arr = arr

        def detach(self):
            return self

        def cpu(self):
            return self

        def numpy(self):
            return self._arr

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            captured["prompt_kw"] = kwargs
            return {"cached_prompt": True}

        def generate(self, **kwargs):
            captured["gen_kw"] = kwargs
            return DummyTensor(_make_tone(320.0, 0.4, 24000, amp=0.35))

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    sidecar._PROMPT_CACHE.clear()

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 1.0, 24000, amp=0.04), sr=24000)
    req = {
        "text": "നമസ്കാരം സുഹൃത്തേ",
        "language": "ml-IN",
        "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        "reference_transcript": "  [pause]  ",
        "speed": 1.05,
        "num_step": 32,
        "precision": 24,
        "seed": 424242,
        "mastering": True,
    }
    wav_bytes, sr = sidecar.synthesize(req)
    assert sr == 24000
    assert wav_bytes[:4] == b"RIFF"
    # Unpack bits-per-sample from WAV fmt chunk (bytes 34..36)
    bits_per_sample = int.from_bytes(wav_bytes[34:36], "little")
    assert bits_per_sample == 24
    # Empty-after-markup-strip transcript must become None, not ""
    assert captured["gen_kw"].get("ref_text") is None
    assert captured["gen_kw"].get("language") == "ml-IN"
    assert "voice_clone_prompt" in captured["gen_kw"] or "ref_audio" in captured["gen_kw"]


def test_synthesize_preserves_auto_reference_language_for_auto_transcription(monkeypatch):
    captured = {}
    transcribe_calls = []

    class DummyModel:
        def generate(self, **kwargs):
            captured["gen_kw"] = kwargs
            return _make_tone(300.0, 0.3, 24000, amp=0.25)

    def fake_auto_transcribe(wav_path, language, duration_s):
        transcribe_calls.append((language, duration_s))
        return "പരിശോധന വാചകം", None

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", fake_auto_transcribe)
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
    monkeypatch.setattr(
        sidecar, "_TRANSCRIPT_CACHE", sidecar.VoiceCloneTranscriptCache(max_entries=4)
    )

    ref_wav = _wav_bytes_from_f32(_make_tone(220.0, 2.0, 24000, amp=0.15), sr=24000)
    sidecar.synthesize(
        {
            "text": "നമസ്കാരം",
            "language": "ml-IN",
            "reference_language": "AUTO",
            "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        }
    )
    assert transcribe_calls and transcribe_calls[0][0] == "AUTO"
    assert captured["gen_kw"]["language"] == "ml-IN"
    assert captured["gen_kw"].get("ref_text") == "പരിശോധന വാചകം"


def test_adaptive_default_steps_and_prompt_disk_persistence(tmp_path, monkeypatch):
    class PersistablePrompt:
        def __init__(self, label: str):
            self.label = label

        def save(self, path: str):
            Path(path).write_text(self.label, encoding="utf-8")

    p_cache = sidecar.VoiceClonePromptCache(max_entries=2, cache_dir=tmp_path)
    p_cache.put("sample-key", PersistablePrompt("saved-emb"))
    assert (tmp_path / "sample-key.pt").is_file()

    # Default refinement follows upstream OmniVoiceGenerationConfig (32 steps);
    # 16-step CPU output was unstable/garbled. Env can still override for tuning.
    captured = {}

    class DummyModel:
        def generate(self, **kwargs):
            captured["gen_kw"] = kwargs
            return _make_tone(250.0, 0.3, 24000, amp=0.25)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "detect_device", lambda: "cpu")

    monkeypatch.delenv("VOXFORGE_OMNIVOICE_STEPS", raising=False)
    sidecar.synthesize({"text": "Hello CPU speed mode", "language": "en-US"})
    assert captured["gen_kw"]["num_step"] == 32

    # Explicit env default override is honored
    monkeypatch.setenv("VOXFORGE_OMNIVOICE_STEPS", "40")
    sidecar.synthesize({"text": "Env default steps", "language": "en-US"})
    assert captured["gen_kw"]["num_step"] == 40
    monkeypatch.delenv("VOXFORGE_OMNIVOICE_STEPS", raising=False)

    # Explicit num_step continues to be honored verbatim
    sidecar.synthesize({"text": "Explicit steps", "language": "en-US", "num_step": 28})
    assert captured["gen_kw"]["num_step"] == 28


def test_health_returns_503_when_no_backend_loaded(monkeypatch):
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", "weights missing")

    recorded = {}

    class FakeHandler(sidecar.SidecarHandler):
        def __init__(self):
            self.path = "/health"

        def _send_json(self, code, data):
            recorded["code"] = code
            recorded["data"] = data

    FakeHandler().do_GET()
    assert recorded["code"] == 503
    assert recorded["data"]["backend"] == "none"
    assert recorded["data"]["error"] == "weights missing"


def test_pre_decode_prompt_cache_skips_wav_decode_and_splits_long_text(monkeypatch):
    decode_calls = []
    generate_texts = []
    real_decode = sidecar.decode_ref_audio

    def counted_decode(b64):
        decode_calls.append(1)
        return real_decode(b64)

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            return {"emb": "cached-speaker"}

        def generate(self, **kwargs):
            generate_texts.append(kwargs["text"])
            assert kwargs.get("voice_clone_prompt") == {"emb": "cached-speaker"}
            return _make_tone(300.0, 0.25, 24000, amp=0.3)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "decode_ref_audio", counted_decode)
    sidecar._PROMPT_CACHE.clear()

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 1.0, 24000, amp=0.2), sr=24000)
    b64_ref = base64.b64encode(ref_wav).decode("ascii")

    # First call decodes once and populates raw_v1 prompt cache
    sidecar.synthesize(
        {
            "text": "First short line.",
            "language": "en-US",
            "reference_audio": b64_ref,
            "reference_transcript": "First script.",
        }
    )
    assert len(decode_calls) == 1

    # Second call with same reference & long text hits cache BEFORE decoding WAV and splits sentences
    long_text = (
        "Sentence one is moderately long to verify that chunking stays clean across boundaries. "
        "Sentence two continues speaking with clear rhythm and natural studio inflection across time. "
        "Sentence three finishes the paragraph smoothly without overflowing four gigabyte GPU memory."
    )
    wav_bytes, sr = sidecar.synthesize(
        {
            "text": long_text,
            "language": "en-US",
            "reference_audio": b64_ref,
            "reference_transcript": "First script.",
        }
    )
    assert sr == 24000
    assert wav_bytes[:4] == b"RIFF"
    assert len(decode_calls) == 1  # No extra WAV decode on repeat call!
    assert len(generate_texts) >= 2
    assert all(len(t) <= 260 for t in generate_texts)


def test_decode_ref_audio_rejects_short_non_riff_corrupt_payload():
    # A short corrupt upload is too small to be legacy raw PCM16 and is not
    # a container, so strict decode and /transcribe must reject it.
    corrupt = base64.b64encode(b"this is not audio data, just corrupt text!").decode("ascii")
    with pytest.raises(ValueError):
        sidecar.decode_ref_audio(corrupt, strict=True)
    samples, sr, tmp_path = sidecar.decode_ref_audio(corrupt)
    assert samples.size == 0
    assert tmp_path is None


def test_transcribe_endpoint_rejects_corrupt_audio_payload():
    corrupt = base64.b64encode(b"this is not audio data, just corrupt text!").decode("ascii")
    payload = json.dumps({"audio_base64": corrupt, "language": None}).encode("utf-8")
    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 400
    assert "corrupt" in body["error"].lower() or "decode" in body["error"].lower()


def test_transcribe_endpoint_rejects_large_non_container_payload(monkeypatch):
    # Larger than the legacy raw-PCM threshold so only the container-only
    # /transcribe rule can reject it; previously this was interpreted as a
    # short 24 kHz raw PCM clip and transcribed as empty audio.
    corrupt = base64.b64encode(b"not audio container " * 300).decode("ascii")
    payload = json.dumps({"audio_base64": corrupt, "language": None}).encode("utf-8")
    calls = []
    monkeypatch.setattr(
        sidecar,
        "auto_transcribe_reference_detailed",
        lambda *_args: calls.append(_args) or (None, "unexpected", "en", 0.5),
    )
    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 400
    assert "decode reference audio payload" in body["error"].lower()
    assert calls == []


def test_decode_ref_audio_accepts_raw_pcm16_without_riff_header():
    tone = _make_tone(260.0, 0.4, 24000, amp=0.3)
    pcm16_bytes = (np.clip(tone, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    b64 = base64.b64encode(pcm16_bytes).decode("ascii")
    samples, sr, tmp_path = sidecar.decode_ref_audio(b64)
    try:
        assert sr == 24000
        assert samples.size == tone.size
        assert tmp_path and Path(tmp_path).exists()
    finally:
        if tmp_path and Path(tmp_path).exists():
            Path(tmp_path).unlink(missing_ok=True)


def test_indicf5_mock_per_sentence_pause_chillu_carrier_and_close_mic_intimate(monkeypatch):
    calls = []

    def fake_indicf5(chunk_txt, **kwargs):
        calls.append((chunk_txt, kwargs))
        return _make_tone(180.0, 0.35, 24000, amp=0.3)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "indicf5")
    monkeypatch.setattr(sidecar, "_tts_model", fake_indicf5)
    sidecar._PROMPT_CACHE.clear()

    # Malayalam dash pause + chillu carrier numerals + short trailing sentence must merge short tail cleanly
    req = {
        "text": "ഒന്ന് — നല്ല ശബ്ദം. രണ്ടു ചെറിയ കാര്യം. ശരി.",
        "language": "ml-IN",
        "mastering_profile": "intimate",
        "pause": 0.18,
    }
    wav_bytes, sr = sidecar.synthesize(req)
    assert sr == 24000
    assert wav_bytes[:4] == b"RIFF"
    # Two calls (third short 4-char sentence merges cleanly so numbers/tails never vanish)
    assert len(calls) == 2
    assert "ഒന്നു," in calls[0][0]
    assert "—" not in calls[0][0]
    # Real 180ms pause separates the two synthesized utterances (> ~0.68s total)
    samples, out_sr = sidecar._decode_wav_bytes(wav_bytes)
    assert out_sr == 24000
    assert samples.size >= int(24000 * 0.72)

    # Close-mic intimate FX attenuates extreme HF air (>5.8 kHz) while keeping speech ceiling safe
    sr_fx = 24000
    low = _make_tone(180.0, 0.5, sr_fx, amp=0.2)
    high = _make_tone(8000.0, 0.5, sr_fx, amp=0.2)
    mastered = sidecar.apply_close_mic_intimate_mastering(low + high, sample_rate=sr_fx)
    assert float(np.max(np.abs(mastered))) <= 0.96
    fft_in = np.abs(np.fft.rfft(low + high))
    fft_out = np.abs(np.fft.rfft(mastered))
    freqs = np.fft.rfftfreq(low.size, 1.0 / sr_fx)
    hf_in = float(np.mean(fft_in[(freqs > 7800) & (freqs < 8200)]))
    hf_out = float(np.mean(fft_out[(freqs > 7800) & (freqs < 8200)]))
    lf_in = float(np.mean(fft_in[(freqs > 140) & (freqs < 220)]))
    lf_out = float(np.mean(fft_out[(freqs > 140) & (freqs < 220)]))
    assert (hf_out / max(lf_out, 1e-6)) < (hf_in / max(lf_in, 1e-6))


def _fake_post_handler(headers, rfile=None):
    """Build a SidecarHandler whose sockets are faked, so do_POST can be unit-tested."""

    class FakePostHandler(sidecar.SidecarHandler):
        def __init__(self):
            self.path = "/"
            self.headers = headers
            self.rfile = rfile if rfile is not None else io.BytesIO(b"{}")

        def _send_json(self, code, data):
            self.recorded = (code, data)

    return FakePostHandler()


def test_do_post_rejects_malformed_and_oversized_content_length():
    # A non-numeric Content-Length is a bad request, not an unhandled exception.
    handler = _fake_post_handler({"Content-Length": "not-a-number"})
    handler.do_POST()
    assert handler.recorded[0] == 400
    assert "Content-Length" in handler.recorded[1]["error"]

    # A declared body larger than the cap is refused before any bytes are read.
    oversized = sidecar.MAX_REQUEST_BYTES + 1
    handler = _fake_post_handler({"Content-Length": str(oversized)})
    handler.do_POST()
    assert handler.recorded[0] == 413
    assert str(sidecar.MAX_REQUEST_BYTES) in handler.recorded[1]["error"]

    # A negative length is also a bad request.
    handler = _fake_post_handler({"Content-Length": "-5"})
    handler.do_POST()
    assert handler.recorded[0] == 400


def test_sidecar_token_guard_requires_shared_secret_on_posts(monkeypatch):
    monkeypatch.setenv("VOXFORGE_SIDECAR_TOKEN", "secret-sidecar-token")
    payload = json.dumps({"text": "hello"}).encode("utf-8")
    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/synthesize"
    handler.do_POST()
    assert handler.recorded[0] == 401

    handler = _fake_post_handler(
        {
            "Content-Length": str(len(payload)),
            "X-VoxForge-Sidecar-Token": "wrong-token",
        },
        io.BytesIO(payload),
    )
    handler.path = "/synthesize"
    handler.do_POST()
    assert handler.recorded[0] == 401

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    handler = _fake_post_handler(
        {
            "Content-Length": str(len(payload)),
            "X-VoxForge-Sidecar-Token": "secret-sidecar-token",
        },
        io.BytesIO(payload),
    )
    handler.path = "/synthesize"
    handler.do_POST()
    assert handler.recorded[0] == 503


def test_sidecar_http_boundary_blocks_cross_site_and_rebinding_headers(monkeypatch):
    monkeypatch.delenv("VOXFORGE_SIDECAR_TOKEN", raising=False)
    payload = json.dumps({"text": "hello"}).encode("utf-8")
    rejected_headers = (
        {"Content-Length": str(len(payload)), "Origin": "https://evil.example"},
        {
            "Content-Length": str(len(payload)),
            "Host": "attacker.example:9000",
        },
        {
            "Content-Length": str(len(payload)),
            "Sec-Fetch-Site": "cross-site",
        },
    )
    for headers in rejected_headers:
        handler = _fake_post_handler(headers, io.BytesIO(payload))
        handler.path = "/synthesize"
        handler.do_POST()
        assert handler.recorded[0] == 403

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    handler = _fake_post_handler(
        {
            "Content-Length": str(len(payload)),
            "Host": "127.0.0.1:9000",
            "Origin": "http://127.0.0.1:9000",
            "Sec-Fetch-Site": "same-origin",
        },
        io.BytesIO(payload),
    )
    handler.path = "/synthesize"
    handler.do_POST()
    assert handler.recorded[0] == 503


def test_http_endpoints_reject_local_path_payloads(tmp_path, monkeypatch):
    monkeypatch.delenv("VOXFORGE_SIDECAR_TOKEN", raising=False)
    ref_wav = tmp_path / "reference.wav"
    ref_wav.write_bytes(
        _wav_bytes_from_f32(_make_tone(220.0, 0.5, 24000, amp=0.2), sr=24000)
    )

    payload = json.dumps(
        {"audio_base64": str(ref_wav), "language": None}
    ).encode("utf-8")
    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    assert handler.recorded[0] == 400
    assert not getattr(sidecar._DECODE_TLS, "disallow_paths", False)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    synth_handler = _SynthPostHandler(
        "/synthesize",
        {"text": "Hello", "reference_audio": str(ref_wav)},
    )
    synth_handler.do_POST()
    assert synth_handler.recorded[0] == "json"
    assert synth_handler.recorded[1] == 400
    assert not getattr(sidecar._DECODE_TLS, "disallow_paths", False)


def test_validate_auto_transcript_rejects_hallucinations_and_wrong_script():
    ok, reason = sidecar.validate_auto_transcript(
        "Hello, this is a clean studio voice reference.", "en-US", 4.0
    )
    assert ok == "Hello, this is a clean studio voice reference."
    assert reason is None

    # Malayalam language but Latin-only guess must be rejected.
    bad, reason = sidecar.validate_auto_transcript("UHRI", "ml-IN", 3.7)
    assert bad is None and reason

    # Too few words for a long clip (Whisper partial hallucination).
    bad, reason = sidecar.validate_auto_transcript("Hello, I am Adho.", "en-US", 10.7)
    assert bad is None and reason

    bad, reason = sidecar.validate_auto_transcript(
        "Thank you for watching!", "en-US", 4.0
    )
    assert bad is None and reason

    bad, reason = sidecar.validate_auto_transcript(
        "hello hello hello hello hello hello hello", "en-US", 3.0
    )
    assert bad is None and reason

    # Glued syllable loops (no spaces between repeats) must also be rejected.
    bad, reason = sidecar.validate_auto_transcript(
        "வணக்கம் " + "விட்டு" * 12, "ta-IN", 2.1
    )
    assert bad is None and reason and "repeated" in reason
    assert sidecar.contains_degenerate_repetition("வணக்கம் " + "விட்டு" * 12)
    assert not sidecar.contains_degenerate_repetition(
        "வணக்கம். இது ஒரு மொழி சோதனை."
    )


def test_prompt_cache_schema_purges_stale_disk_entries(tmp_path):
    stale = tmp_path / "old-key.pt"
    stale.write_text("poisoned", encoding="utf-8")
    (tmp_path / ".cache_schema_version").write_text("v1", encoding="utf-8")

    cache = sidecar.VoiceClonePromptCache(max_entries=2, cache_dir=tmp_path)
    assert cache.get("another-key") is None
    assert not stale.exists()
    assert (tmp_path / ".cache_schema_version").read_text(encoding="utf-8").strip() == sidecar.PROMPT_CACHE_SCHEMA


def test_prompt_cache_key_separates_model_and_reference_language():
    base = sidecar.VoiceClonePromptCache.compute_key(
        "omnivoice", b"audio", "hello", preprocess_tag="v3", context="omnivoice:ckptA:cpu:en-US"
    )
    other_model = sidecar.VoiceClonePromptCache.compute_key(
        "omnivoice", b"audio", "hello", preprocess_tag="v3", context="omnivoice:ckptB:cpu:en-US"
    )
    other_language = sidecar.VoiceClonePromptCache.compute_key(
        "omnivoice", b"audio", "hello", preprocess_tag="v3", context="omnivoice:ckptA:cpu:ml-IN"
    )
    assert len({base, other_model, other_language}) == 3


def test_malayalam_asr_health_requires_faster_whisper_package(monkeypatch, tmp_path):
    model_dir = tmp_path / "ml-model"
    model_dir.mkdir()
    (model_dir / "model.bin").write_bytes(b"stub")
    (model_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("VOXFORGE_MALAYALAM_ASR_MODEL", str(model_dir))
    monkeypatch.setattr(sidecar, "_asr_ml_download_error", None)
    monkeypatch.setattr(
        sidecar, "_module_available", lambda name: name != "faster_whisper"
    )
    health = sidecar._malayalam_asr_health()
    assert health["malayalam_asr_model_cached"] is True
    assert health["faster_whisper_available"] is False
    assert health["malayalam_asr_ready"] is False
    assert "faster-whisper" in sidecar._malayalam_asr_unavailable_reason()

    monkeypatch.setattr(sidecar, "_module_available", lambda name: True)
    health = sidecar._malayalam_asr_health()
    assert health["faster_whisper_available"] is True
    assert health["malayalam_asr_ready"] is True


def test_audio_only_prompt_cache_not_reused_after_asr_becomes_available(monkeypatch):
    created = []
    generated = []

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            created.append(dict(kwargs))
            return {"ref": kwargs.get("ref_text")}

        def generate(self, **kwargs):
            generated.append(dict(kwargs))
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    asr_results = [
        (None, "transcription unavailable"),
        ("നമസ്കാരം സുഹൃത്തേ, ഇത് ഒരു പരീക്ഷണമാണ്.", None),
    ]
    asr_calls = []

    def fake_auto_transcribe(_wav_path, language, duration_s):
        asr_calls.append((language, duration_s))
        return asr_results[len(asr_calls) - 1]

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", fake_auto_transcribe)
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
    monkeypatch.setattr(
        sidecar, "_TRANSCRIPT_CACHE", sidecar.VoiceCloneTranscriptCache(max_entries=4)
    )

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 2.0, 24000, amp=0.2), sr=24000)
    req = {
        "text": "ഇന്ന് രാവിലെ മഴ പെയ്യുന്നുണ്ട്.",
        "language": "ml-IN",
        "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        "reference_language": "ml-IN",
    }
    sidecar.synthesize(dict(req))
    assert created[0]["ref_text"] == ""
    assert sidecar._get_last_meta()["reference_transcript_source"] == "none"
    assert generated[-1]["duration"] >= 1.2
    assert any("audio-only voice prompt" in w for w in sidecar._get_last_meta()["warnings"])

    # ASR becomes available: same audio must not reuse the cached audio-only prompt.
    sidecar.synthesize(dict(req))
    assert len(asr_calls) == 2
    assert len(created) == 2
    assert created[1]["ref_text"] == asr_results[1][0]
    assert sidecar._get_last_meta()["reference_transcript_source"] == "auto"
    assert "duration" not in generated[-1]
    assert generated[-1]["voice_clone_prompt"] == {"ref": asr_results[1][0]}

    # Third call reuses both the validated transcript and the aligned prompt.
    sidecar.synthesize(dict(req))
    assert len(asr_calls) == 2
    assert len(created) == 2
    assert sidecar._get_last_meta()["reference_transcript_source"] == "auto"
    assert sidecar._get_last_meta()["prompt_cache_hit"] is True


def test_audio_only_prompt_cache_hit_still_supplies_duration(monkeypatch):
    created = []
    generated = []

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            created.append(dict(kwargs))
            return {"ref": kwargs.get("ref_text")}

        def generate(self, **kwargs):
            generated.append(dict(kwargs))
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    def unavailable_auto_transcribe(_wav_path, _language, _duration_s):
        return (None, "transcription unavailable")

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", unavailable_auto_transcribe)
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
    monkeypatch.setattr(
        sidecar, "_TRANSCRIPT_CACHE", sidecar.VoiceCloneTranscriptCache(max_entries=4)
    )

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 2.0, 24000, amp=0.2), sr=24000)
    req = {
        "text": "നമസ്കാരം സുഹൃത്തേ, ഇത് ഒരു പരീക്ഷണമാണ്.",
        "language": "ml-IN",
        "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        "reference_language": "ml-IN",
        "split_sentences": False,
    }
    wav_bytes, sr = sidecar.synthesize(dict(req))
    assert sr == 24000 and wav_bytes[:4] == b"RIFF"
    assert len(created) == 1
    assert generated[-1]["duration"] >= 1.2

    # Repeat while ASR stays unavailable: prompt comes from cache (no temp WAV),
    # but the audio-only duration override must still be passed to OmniVoice.
    wav_bytes, sr = sidecar.synthesize(dict(req))
    assert sr == 24000 and wav_bytes[:4] == b"RIFF"
    assert len(created) == 1
    assert sidecar._get_last_meta()["prompt_cache_hit"] is True
    assert sidecar._get_last_meta()["reference_transcript_source"] == "none"
    assert generated[-1]["duration"] >= 1.2


def test_omnivoice_empty_or_silent_audio_raises_instead_of_encoding_wav(monkeypatch):
    import pytest

    class EmptyModel:
        def __init__(self, audio):
            self.audio = audio

        def generate(self, **kwargs):
            return self.audio

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 2.0, 24000, amp=0.2), sr=24000)
    req = {
        "text": "നമസ്കാരം",
        "language": "ml-IN",
        "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        "reference_language": "ml-IN",
    }
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", lambda *_a: (None, "unavailable"))

    for audio, expected in (
        (sidecar.np.zeros(0, dtype=sidecar.np.float32), "produced no audio"),
        (sidecar.np.zeros(2400, dtype=sidecar.np.float32), "produced silent audio"),
    ):
        monkeypatch.setattr(sidecar, "_tts_model", EmptyModel(audio))
        monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
        monkeypatch.setattr(
            sidecar, "_TRANSCRIPT_CACHE", sidecar.VoiceCloneTranscriptCache(max_entries=4)
        )
        with pytest.raises(RuntimeError, match=expected):
            sidecar.synthesize(dict(req))


def test_long_reference_dropped_transcript_never_aliases_raw_prompt_cache(monkeypatch):
    decode_calls = []
    real_decode = sidecar.decode_ref_audio

    def counted_decode(raw):
        decode_calls.append(1)
        return real_decode(raw)

    created = []

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            created.append(dict(kwargs))
            return {"ref": kwargs.get("ref_text")}

        def generate(self, **_kwargs):
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    asr_calls = []

    def fake_auto_transcribe(_wav_path, _language, _duration_s):
        asr_calls.append(1)
        return ("നമസ്കാരം സുഹൃത്തേ, ഇത് ഒരു പരീക്ഷണമാണ്.", None)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "decode_ref_audio", counted_decode)
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", fake_auto_transcribe)
    monkeypatch.setattr(
        sidecar,
        "prepare_reference_window",
        lambda samples, sr, _text: (samples[: int(sr * 2)], None),
    )
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
    monkeypatch.setattr(
        sidecar, "_TRANSCRIPT_CACHE", sidecar.VoiceCloneTranscriptCache(max_entries=4)
    )

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 3.0, 24000, amp=0.2), sr=24000)
    req = {
        "text": "ഇന്ന് രാവിലെ മഴ പെയ്യുന്നുണ്ട്.",
        "language": "ml-IN",
        "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        "reference_language": "ml-IN",
        "reference_transcript": "A full-length transcript that no longer matches the sliced window.",
    }
    sidecar.synthesize(dict(req))
    assert len(decode_calls) == 1
    assert len(asr_calls) == 1
    assert created[0]["ref_text"] == "നമസ്കാരം സുഹൃത്തേ, ഇത് ഒരു പരീക്ഷണമാണ്."
    assert sidecar._get_last_meta()["reference_transcript_source"] == "auto"
    assert any("dropped the full-length transcript" in w for w in sidecar._get_last_meta()["warnings"])

    # Second call must decode again (no raw cache alias), reuse the cached window
    # transcript, hit the clean prompt cache, and keep source metadata accurate.
    sidecar.synthesize(dict(req))
    assert len(decode_calls) == 2
    assert len(asr_calls) == 1
    assert len(created) == 1
    assert sidecar._get_last_meta()["reference_transcript_source"] == "auto"
    assert sidecar._get_last_meta()["prompt_cache_hit"] is True


def test_provided_transcript_raw_cache_hit_reports_provided_source(monkeypatch):
    decode_calls = []
    real_decode = sidecar.decode_ref_audio
    created = []

    def counted_decode(raw):
        decode_calls.append(1)
        return real_decode(raw)

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            created.append(dict(kwargs))
            return {"ref": kwargs.get("ref_text")}

        def generate(self, **_kwargs):
            return _make_tone(300.0, 0.3, 24000, amp=0.3)

    def fail_auto_transcribe(*_args, **_kwargs):
        raise AssertionError("auto-transcription must not run when transcript is supplied")

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "decode_ref_audio", counted_decode)
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", fail_auto_transcribe)
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
    monkeypatch.setattr(
        sidecar, "_TRANSCRIPT_CACHE", sidecar.VoiceCloneTranscriptCache(max_entries=4)
    )

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 2.0, 24000, amp=0.2), sr=24000)
    req = {
        "text": "ഇന്ന് രാവിലെ മഴ പെയ്യുന്നുണ്ട്.",
        "language": "ml-IN",
        "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        "reference_language": "ml-IN",
        "reference_transcript": "ഇത് ഒരു പരീക്ഷണ വാചകമാണ്.",
    }
    sidecar.synthesize(dict(req))
    sidecar.synthesize(dict(req))
    assert len(decode_calls) == 1
    assert len(created) == 1
    assert sidecar._get_last_meta()["reference_transcript_source"] == "provided"
    assert sidecar._get_last_meta()["prompt_cache_hit"] is True


def test_decode_compressed_with_ffmpeg_parses_wav_output(monkeypatch):
    import shutil
    import subprocess

    monkeypatch.setattr(
        shutil, "which", lambda name: "C:/fake/ffmpeg.exe" if name == "ffmpeg" else None
    )
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        out_path = Path(cmd[-1])
        out_path.write_bytes(_wav_bytes_from_f32(_make_tone(330.0, 0.5, 16000), sr=16000))
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(subprocess, "run", fake_run)
    raw = b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 96
    decoded = sidecar._decode_compressed_with_ffmpeg(raw)
    assert decoded is not None
    samples, sr = decoded
    assert sr == 16000
    assert samples.size == 8000
    assert captured["cmd"][0] == "C:/fake/ffmpeg.exe"
    assert "-i" in captured["cmd"]
    assert captured["cmd"][-1].endswith(".wav")


def test_decode_ref_audio_falls_back_to_ffmpeg_for_compressed_m4a(monkeypatch):
    import shutil
    import subprocess

    monkeypatch.setattr(
        shutil, "which", lambda name: "C:/fake/ffmpeg.exe" if name == "ffmpeg" else None
    )
    monkeypatch.setattr(
        sidecar,
        "_decode_compressed_with_ffmpeg",
        lambda raw: (_make_tone(440.0, 0.4, 24000), 24000),
    )
    # Prevent optional third-party decoders from succeeding in this test env.
    monkeypatch.setitem(sys.modules, "torchaudio", None)
    monkeypatch.setitem(sys.modules, "soundfile", None)
    raw = b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 96
    b64 = base64.b64encode(raw).decode("ascii")
    samples, sr, tmp_path = sidecar.decode_ref_audio(b64)
    try:
        assert sr == 24000
        assert samples.size == 9600
        assert tmp_path and Path(tmp_path).read_bytes().startswith(b"RIFF")
    finally:
        if tmp_path and Path(tmp_path).exists():
            Path(tmp_path).unlink()


def test_decode_ref_audio_accepts_hex_and_detects_mpeg_frame_sync():
    tone = _make_tone(260.0, 0.4, 24000, amp=0.3)
    pcm16_bytes = (np.clip(tone, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    samples, sr, tmp_path = sidecar.decode_ref_audio(pcm16_bytes.hex())
    try:
        assert sr == 24000
        assert samples.size == tone.size
        assert np.corrcoef(samples, tone)[0, 1] > 0.8
        # Hex and base64 payloads for identical bytes decode identically.
        b64_samples, b64_sr, b64_tmp = sidecar.decode_ref_audio(
            base64.b64encode(pcm16_bytes).decode("ascii")
        )
        assert b64_sr == sr and b64_samples.size == samples.size
        assert np.allclose(b64_samples, samples)
        assert tmp_path and Path(tmp_path).exists()
    finally:
        if tmp_path and Path(tmp_path).exists():
            Path(tmp_path).unlink()

    # Raw MPEG frame sync without ID3 must be classified as compressed, never raw PCM16.
    assert sidecar._looks_like_compressed_audio(b"\xff\xfb\x90\x64" + b"\x00" * 64)
    assert sidecar._looks_like_compressed_audio(b"\xff\xf3\x84\x64" + b"\x00" * 64)
    assert not sidecar._looks_like_compressed_audio(pcm16_bytes[:64])


def test_health_payload_reports_ready_cloning_capability_and_accurate_backends(monkeypatch):
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", "cpu")
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", None)
    monkeypatch.setattr(sidecar, "_DEVICE_FALLBACK_REASON", "cuda failed")
    monkeypatch.setattr(
        sidecar,
        "_module_available",
        lambda name: name in {"omnivoice", "transformers"},
    )
    payload = sidecar._health_payload()
    assert payload["ready"] is True
    assert payload["backend"] == "omnivoice"
    assert payload["cloning_capable"] is True
    assert payload["device"] == "cpu"
    assert payload["device_fallback"] is True
    assert payload["device_fallback_reason"] == "cuda failed"
    assert payload["device_name"].startswith("CPU fallback (")
    assert payload["available_backends"]["omnivoice"] is True
    # transformers alone does not provide the missing f5_tts dependency
    assert payload["available_backends"]["indicf5"] is False
    assert payload["available_backends"]["faster_whisper"] is False
    assert "malayalam_asr_ready" in payload
    assert payload["malayalam_asr_downloading"] is False
    assert payload["num_step_default"] == 32


def test_omnivoice_cuda_load_failure_falls_back_to_cpu(monkeypatch):
    import types

    fake_torch = types.SimpleNamespace(
        float32="f32",
        float16="f16",
        bfloat16="bf16",
        cuda=types.SimpleNamespace(
            is_available=lambda: True,
            get_device_capability=lambda _i: (7, 5),
            get_device_properties=lambda _i: types.SimpleNamespace(total_memory=4 * 1024**3),
            is_bf16_supported=lambda: False,
            empty_cache=lambda: None,
            manual_seed_all=lambda _s: None,
        ),
    )

    class FakeOmniVoice:
        @classmethod
        def from_pretrained(cls, checkpoint, **kwargs):
            if kwargs.get("device_map") != "cpu":
                raise RuntimeError("No module named 'triton'")
            return cls()

    fake_ov = types.SimpleNamespace(OmniVoice=FakeOmniVoice)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "omnivoice", fake_ov)
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", None)
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", None)
    monkeypatch.setattr(sidecar, "_DEVICE_FALLBACK_REASON", None)
    monkeypatch.setattr(sidecar, "_tts_model", None)
    monkeypatch.delenv("VOXFORGE_OMNIVOICE_DTYPE", raising=False)

    assert sidecar._load_omnivoice("cuda") is True
    assert sidecar.ACTIVE_BACKEND == "omnivoice"
    assert sidecar.ACTIVE_DEVICE == "cpu"
    assert sidecar._LOAD_ERROR is None
    assert "triton" in (sidecar._DEVICE_FALLBACK_REASON or "")


def test_omnivoice_failed_cpu_fallback_clears_stale_fallback_reason(monkeypatch):
    import types

    fake_torch = types.SimpleNamespace(
        float32="f32",
        float16="f16",
        bfloat16="bf16",
        cuda=types.SimpleNamespace(
            is_available=lambda: True,
            get_device_capability=lambda _i: (7, 5),
            get_device_properties=lambda _i: types.SimpleNamespace(total_memory=4 * 1024**3),
            is_bf16_supported=lambda: False,
            empty_cache=lambda: None,
        ),
    )

    class AlwaysFailingOmniVoice:
        @classmethod
        def from_pretrained(cls, checkpoint, **kwargs):
            raise RuntimeError(f"load failed on {kwargs.get('device_map')}")

    fake_ov = types.SimpleNamespace(OmniVoice=AlwaysFailingOmniVoice)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "omnivoice", fake_ov)
    monkeypatch.setattr(sidecar, "_pick_omnivoice_cuda_dtype", lambda _torch: "float16")
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", None)
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", None)
    monkeypatch.setattr(sidecar, "_DEVICE_FALLBACK_REASON", None)
    monkeypatch.setattr(sidecar, "_tts_model", None)
    monkeypatch.delenv("VOXFORGE_OMNIVOICE_DTYPE", raising=False)

    assert sidecar._load_omnivoice("cuda") is False
    assert sidecar._DEVICE_FALLBACK_REASON is None
    assert "CPU fallback failed" in (sidecar._LOAD_ERROR or "")
    assert "cuda" in (sidecar._LOAD_ERROR or "")


def test_sidecar_disables_transformers_hub_kernels_unless_overridden():
    script_dir = str(Path(__file__).resolve().parent)
    probe = (
        "import os, sys; "
        f"sys.path.insert(0, {script_dir!r}); "
        "import neural_sidecar; "
        "print(os.environ.get('USE_HUB_KERNELS'))"
    )
    base_env = dict(os.environ)
    base_env.pop("USE_HUB_KERNELS", None)
    out = subprocess.check_output(
        [sys.executable, "-c", probe], env=base_env, text=True, timeout=30
    ).strip()
    assert out == "NO"

    override_env = dict(base_env, USE_HUB_KERNELS="YES")
    out2 = subprocess.check_output(
        [sys.executable, "-c", probe], env=override_env, text=True, timeout=30
    ).strip()
    assert out2 == "YES"


def test_omnivoice_cuda_load_prefers_fast_dtype_and_offloads_tokenizer_on_small_vram(monkeypatch):
    import types

    tokenizer_moves = []

    class FakeTokenizer:
        def to(self, device):
            tokenizer_moves.append(device)
            return self

    class FakeModel:
        audio_tokenizer = FakeTokenizer()

    loaded_kwargs = {}

    class FakeOmniVoice:
        @classmethod
        def from_pretrained(cls, checkpoint, **kwargs):
            loaded_kwargs.update(kwargs)
            return FakeModel()

    fake_torch = types.SimpleNamespace(
        float32="f32",
        float16="f16",
        bfloat16="bf16",
        cuda=types.SimpleNamespace(
            is_available=lambda: True,
            get_device_capability=lambda _i: (7, 5),
            get_device_properties=lambda _i: types.SimpleNamespace(total_memory=4 * 1024**3),
            is_bf16_supported=lambda: True,
            empty_cache=lambda: None,
        ),
    )
    fake_ov = types.SimpleNamespace(OmniVoice=FakeOmniVoice)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "omnivoice", fake_ov)
    monkeypatch.setattr(sidecar, "_pick_omnivoice_cuda_dtype", lambda _torch: "bf16")
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", None)
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", None)
    monkeypatch.setattr(sidecar, "_DEVICE_FALLBACK_REASON", None)
    monkeypatch.setattr(sidecar, "_tts_model", None)
    monkeypatch.delenv("VOXFORGE_OMNIVOICE_DTYPE", raising=False)

    assert sidecar._load_omnivoice("cuda") is True
    assert sidecar.ACTIVE_DEVICE == "cuda"
    assert loaded_kwargs.get("device_map") == "cuda"
    assert loaded_kwargs.get("dtype") == "bf16"
    assert tokenizer_moves == ["cpu"]
    assert sidecar._DEVICE_FALLBACK_REASON is None


def test_pick_omnivoice_cuda_dtype_uses_throughput_probe_and_capability_fallback(monkeypatch):
    import types

    def make_torch(bf16_supported, capability=(7, 5), fail_probe=False):
        class Matrix:
            def __matmul__(self, other):
                return None

        if fail_probe:
            def randn(*args, **kwargs):
                raise RuntimeError("probe unavailable")
        else:
            def randn(*args, **kwargs):
                return Matrix()

        return types.SimpleNamespace(
            float16="f16",
            bfloat16="bf16",
            randn=randn,
            cuda=types.SimpleNamespace(
                get_device_capability=lambda _i: capability,
                is_bf16_supported=lambda: bf16_supported,
                synchronize=lambda: None,
            ),
        )

    # bf16 probe substantially faster than fp16 -> choose bf16.
    ticks = iter([0.0, 1.0, 0.0, 0.2])
    monkeypatch.setattr(sidecar.time, "perf_counter", lambda: next(ticks))
    assert sidecar._pick_omnivoice_cuda_dtype(make_torch(True)) == "bf16"

    # fp16 probe faster -> choose fp16.
    ticks = iter([0.0, 0.2, 0.0, 1.0])
    monkeypatch.setattr(sidecar.time, "perf_counter", lambda: next(ticks))
    assert sidecar._pick_omnivoice_cuda_dtype(make_torch(True)) == "f16"

    # No bf16 support -> fp16 without probing.
    assert sidecar._pick_omnivoice_cuda_dtype(make_torch(False)) == "f16"

    # Probe fails -> capability fallback.
    assert (
        sidecar._pick_omnivoice_cuda_dtype(make_torch(True, capability=(8, 0), fail_probe=True))
        == "bf16"
    )
    assert (
        sidecar._pick_omnivoice_cuda_dtype(make_torch(True, capability=(7, 5), fail_probe=True))
        == "f16"
    )


def test_demucs_device_respects_env_override(monkeypatch):
    monkeypatch.setenv("VOXFORGE_DEMUCS_DEVICE", "cpu")
    assert sidecar._demucs_device() == "cpu"
    monkeypatch.setenv("VOXFORGE_DEMUCS_DEVICE", "cuda")
    assert sidecar._demucs_device() == "cuda"


def test_demucs_missing_warns_and_returns_original(monkeypatch):
    original_find_spec = sidecar.importlib.util.find_spec
    monkeypatch.setattr(
        sidecar.importlib.util,
        "find_spec",
        lambda name, *a, **k: None if name == "demucs" else original_find_spec(name, *a, **k),
    )
    monkeypatch.setattr(sidecar, "_LAST_SYNTH_META", {})
    samples = _make_tone(220.0, 0.3, 24000, amp=0.3)
    out = sidecar.isolate_vocals_demucs(samples, 24000)
    assert out is samples
    warnings = sidecar._LAST_SYNTH_META.get("warnings", [])
    assert any("Demucs is not installed" in w for w in warnings)


def test_demucs_failure_emits_warning_instead_of_silent_fallback(monkeypatch):
    original_find_spec = sidecar.importlib.util.find_spec
    monkeypatch.setattr(
        sidecar.importlib.util,
        "find_spec",
        lambda name, *a, **k: object() if name == "demucs" else original_find_spec(name, *a, **k),
    )
    monkeypatch.setenv("VOXFORGE_DEMUCS_DEVICE", "cpu")
    monkeypatch.setattr(sidecar, "_LAST_SYNTH_META", {})

    def fake_run(*args, **kwargs):
        return types.SimpleNamespace(returncode=1, stderr="simulated demucs failure")

    monkeypatch.setattr(sidecar.subprocess, "run", fake_run)
    samples = _make_tone(240.0, 0.3, 24000, amp=0.3)
    out = sidecar.isolate_vocals_demucs(samples, 24000)
    assert np.array_equal(out, samples)
    warnings = sidecar._LAST_SYNTH_META.get("warnings", [])
    assert any("Vocal isolation failed" in w for w in warnings)


def test_synthesize_bad_reference_audio_raises_clear_error(monkeypatch):
    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            raise AssertionError("must not create prompt for bad audio")

        def generate(self, **kwargs):
            raise AssertionError("must not synthesize without decodable reference")

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", "cpu")
    bad_b64 = base64.b64encode(b"this-is-not-audio-data").decode("ascii")
    try:
        sidecar.synthesize(
            {
                "text": "Hello",
                "language": "en-US",
                "reference_audio": bad_b64,
            }
        )
    except ValueError as exc:
        assert "could not be decoded" in str(exc).lower()
    else:
        raise AssertionError("expected ValueError for undecodable reference audio")


def test_auto_transcribe_reference_retries_with_auto_detected_language(monkeypatch):
    calls = []

    def fake_transcribe(_path, language=None, release_after=False):
        calls.append((language, release_after))
        if language is not None:
            return "UHRI"
        return "Hello, this is a clean English studio reference."

    monkeypatch.setattr(sidecar, "transcribe_reference_audio", fake_transcribe)
    text, reason = sidecar.auto_transcribe_reference("ref.wav", "ml-IN", 4.0)
    assert reason is None
    assert text and "studio reference" in text
    assert calls == [("ml-IN", False), (None, True)]


def test_faster_whisper_language_detection_is_captured(monkeypatch):
    class FakeInfo:
        language = "ml"
        language_probability = 0.94

    class FakeModel:
        def transcribe(self, _path, **kwargs):
            assert "language" not in kwargs
            return [type("Seg", (), {"text": " നമസ്കാരം സുഖമാണോ "})()], FakeInfo()

    monkeypatch.setattr(sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", FakeModel()))
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio("ref.wav", language=None, release_after=True)
    assert text == "നമസ്കാരം സുഖമാണോ"
    assert sidecar._get_last_asr_detection() == ("ml", 0.94)


def test_faster_whisper_captures_timed_segments(monkeypatch):
    class FakeInfo:
        language = "en"
        language_probability = 0.97

    class FakeSegment:
        def __init__(self, start, end, text):
            self.start = start
            self.end = end
            self.text = text

    class FakeModel:
        def transcribe(self, _path, **kwargs):
            return [
                FakeSegment(0.0, 1.25, " Hello there. "),
                FakeSegment(1.25, 2.5, " General Kenobi. "),
            ], FakeInfo()

    monkeypatch.setattr(sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", FakeModel()))
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio("ref.wav", language=None, release_after=True)
    assert text == "Hello there. General Kenobi."
    assert sidecar._get_last_asr_segments() == [
        {"start": 0.0, "end": 1.25, "text": "Hello there."},
        {"start": 1.25, "end": 2.5, "text": "General Kenobi."},
    ]


def test_openai_whisper_captures_segments(monkeypatch):
    class FakeWhisperModel:
        def transcribe(self, _path, **kwargs):
            return {
                "text": "Hello there.",
                "language": "en",
                "segments": [
                    {"start": 0.0, "end": 0.8, "text": " Hello there. "},
                    {"start": 0.8, "end": 1.2, "text": "   "},
                ],
            }

    monkeypatch.setattr(sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", FakeWhisperModel()))
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    assert sidecar.transcribe_reference_audio("ref.wav", language=None, release_after=True) == "Hello there."
    assert sidecar._get_last_asr_segments() == [
        {"start": 0.0, "end": 0.8, "text": "Hello there."}
    ]


def test_transcribe_reference_audio_serializes_concurrent_requests(monkeypatch):
    active = 0
    max_active = 0
    guard = threading.Lock()

    class SlowModel:
        def transcribe(self, _path, **kwargs):
            nonlocal active, max_active
            with guard:
                active += 1
                max_active = max(max_active, active)
            time.sleep(0.05)
            with guard:
                active -= 1
            return [type("Seg", (), {"text": " Hello world "})()], None

    monkeypatch.setattr(sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", SlowModel()))
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    errors = []
    results = []

    def worker():
        try:
            results.append(sidecar.transcribe_reference_audio("ref.wav", language="en-US"))
        except Exception as exc:  # pragma: no cover - surfaced via assertion
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    assert results == ["Hello world"] * 3
    assert max_active == 1


def test_openai_whisper_language_probability_is_captured(monkeypatch):
    class FakeWhisperModel:
        def __init__(self):
            self.wrapped = False

        def detect_language(self, _mel):
            return None, {"en": 0.88, "ml": 0.07, "hi": 0.05}

        def transcribe(self, _path, **kwargs):
            assert "language" not in kwargs
            # transcribe() calls detect_language internally; emulate that.
            self.detect_language(None)
            return {"text": "Hello, this is a clean English studio reference.", "language": "en"}

    model = FakeWhisperModel()
    monkeypatch.setattr(sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", model))
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio("ref.wav", language=None, release_after=True)
    assert text and "studio reference" in text
    assert sidecar._get_last_asr_detection() == ("en", 0.88)
    # Wrapper must be removed after transcription to avoid nested capture.
    assert model.detect_language.__func__ is FakeWhisperModel.detect_language


def test_auto_transcribe_reference_detailed_keeps_language_when_transcript_rejected(monkeypatch):
    def fake_transcribe(_path, language=None, release_after=False):
        sidecar._set_last_asr_detection("ml", 0.97)
        return "UHRI"

    monkeypatch.setattr(sidecar, "transcribe_reference_audio", fake_transcribe)
    text, reason, language, probability = sidecar.auto_transcribe_reference_detailed(
        "ref.wav", None, 4.0
    )
    assert text is None
    assert reason and "too short" in reason
    assert language == "ml"
    assert probability == 0.97


def test_auto_transcribe_reference_detailed_reports_language_from_fallback_detection(monkeypatch):
    calls = []

    def fake_transcribe(_path, language=None, release_after=False):
        calls.append((language, release_after))
        if language is not None:
            return "UHRI"
        sidecar._set_last_asr_detection("en", 0.91)
        return "Hello, this is a clean English studio reference."

    monkeypatch.setattr(sidecar, "transcribe_reference_audio", fake_transcribe)
    text, reason, language, probability = sidecar.auto_transcribe_reference_detailed(
        "ref.wav", "ml-IN", 4.0
    )
    assert reason is None
    assert text and "studio reference" in text
    assert language == "en"
    assert probability == 0.91
    assert calls == [("ml-IN", False), (None, True)]


def test_openai_whisper_uses_fast_deterministic_decode_options(monkeypatch):
    captured = {}

    class FakeWhisperModel:
        device = "cpu"

        def transcribe(self, _path, **kwargs):
            captured.update(kwargs)
            return {
                "text": "Hello, this is a clean English studio reference.",
                "language": "en",
                "segments": [],
            }

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", FakeWhisperModel())
    )
    monkeypatch.setattr(sidecar, "_asr_model_size", "small")
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio("ref.wav", language="en-US", release_after=True)
    assert text and "studio reference" in text
    assert captured["temperature"] == 0.0
    assert captured["beam_size"] == 5
    assert captured["condition_on_previous_text"] is False
    assert captured["fp16"] is False
    assert captured["language"] == "en"
    assert sidecar._get_last_asr_model() == "small"


def test_transcribe_reference_audio_retries_whisper_repetition_loop(monkeypatch):
    calls = []

    class FakeWhisperModel:
        device = "cpu"

        def transcribe(self, _path, **kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                return {
                    "text": "வணக்கம் " + "விட்டு" * 12,
                    "language": "ta",
                    "segments": [],
                }
            return {
                "text": "வணக்கம். இது ஒரு மொழி சோதனை.",
                "language": "ta",
                "segments": [],
            }

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", FakeWhisperModel())
    )
    monkeypatch.setattr(sidecar, "_asr_model_size", "small")
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio(
        "ref.wav", language="ta-IN", release_after=True
    )
    assert text == "வணக்கம். இது ஒரு மொழி சோதனை."
    assert calls[0]["temperature"] == 0.0
    assert calls[0]["beam_size"] == 5
    assert calls[1]["temperature"] == 0.2
    assert calls[1]["beam_size"] is None


def test_transcribe_reference_audio_retries_truncated_small_model_output(monkeypatch):
    calls = []

    class FakeWhisperModel:
        device = "cpu"

        def transcribe(self, _path, **kwargs):
            calls.append(kwargs)
            texts = ["مرحبا", "محبا", "مرحبا هذا اختبار لغوي"]
            return {
                "text": texts[min(len(calls) - 1, len(texts) - 1)],
                "language": "ar",
                "segments": [],
            }

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", FakeWhisperModel())
    )
    monkeypatch.setattr(sidecar, "_asr_model_size", "small")
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    # 2.2s of mono 16 kHz audio: "مرحبا" alone is below the 2-unit floor.
    monkeypatch.setattr(
        sidecar,
        "_decode_wav_to_asr_audio",
        lambda _path: sidecar.np.zeros(int(16000 * 2.2), dtype=sidecar.np.float32),
    )
    text = sidecar.transcribe_reference_audio(
        "ref.wav", language="ar-SA", release_after=True
    )
    assert text == "مرحبا هذا اختبار لغوي"
    assert [c["temperature"] for c in calls] == [0.0, 0.2, 0.3]
    assert calls[1]["beam_size"] is None


def test_synthesize_defaults_omnivoice_seed_and_honors_explicit_seed(monkeypatch):
    seeds = []

    class DummyModel:
        def generate(self, **_kwargs):
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=2))
    monkeypatch.setattr(
        sidecar, "_set_deterministic_seed", lambda seed: seeds.append(seed)
    )

    sidecar.synthesize({"text": "Good morning.", "language": "en-US"})
    sidecar.synthesize({"text": "Good morning.", "language": "en-US", "seed": 424242})
    assert seeds == [sidecar.DEFAULT_OMNIVOICE_SEED, 424242]


def test_synthesize_retries_omnivoice_default_seed_on_empty_audio(monkeypatch):
    seeds = []
    calls = []

    class DummyModel:
        def generate(self, **_kwargs):
            calls.append(1)
            if len(calls) == 1:
                return sidecar.np.zeros(0, dtype=sidecar.np.float32)
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=2))
    monkeypatch.setattr(sidecar, "_set_deterministic_seed", lambda seed: seeds.append(seed))

    wav_bytes, sr = sidecar.synthesize({"text": "ሰላም።", "language": "am-ET"})
    assert sr == 24000
    assert wav_bytes[:4] == b"RIFF"
    assert seeds == [sidecar.DEFAULT_OMNIVOICE_SEED, sidecar.OMNIVOICE_FALLBACK_SEEDS[0]]
    assert any("seed 1" in w for w in sidecar._LAST_SYNTH_META.get("warnings", []))


def test_synthesize_does_not_retry_explicit_seed_on_empty_audio(monkeypatch):
    seeds = []

    class DummyModel:
        def generate(self, **_kwargs):
            return sidecar.np.zeros(0, dtype=sidecar.np.float32)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=2))
    monkeypatch.setattr(sidecar, "_set_deterministic_seed", lambda seed: seeds.append(seed))

    try:
        sidecar.synthesize({"text": "ሰላም።", "language": "am-ET", "seed": 999})
    except RuntimeError as exc:
        assert "produced no audio" in str(exc)
    else:
        raise AssertionError("expected RuntimeError for empty explicit-seed output")
    assert seeds == [999]


def test_auto_transcribe_reference_detailed_validates_auto_with_detected_language(monkeypatch):
    def fake_transcribe(_path, language=None, release_after=False):
        sidecar._set_last_asr_detection("ml", 0.96)
        return "Hello, this is a clean English studio reference."

    monkeypatch.setattr(sidecar, "transcribe_reference_audio", fake_transcribe)
    text, reason, language, probability = sidecar.auto_transcribe_reference_detailed(
        "ref.wav", None, 4.0
    )
    assert text is None
    assert "script mismatch" in (reason or "")
    assert language == "ml"
    assert probability == 0.96


def test_transcribe_endpoint_reports_asr_model_after_release(monkeypatch):
    payload = json.dumps({"audio_base64": "ZHVtbXk=", "language": None}).encode("utf-8")
    fake_wav = sidecar.Path(r"C:\nonexistent-voxforge-test.wav")
    monkeypatch.setattr(
        sidecar,
        "decode_ref_audio",
        lambda _raw: (sidecar.np.zeros(48000, dtype=sidecar.np.float32), 24000, str(fake_wav)),
    )

    def fake_detailed(_path, _lang, _dur, **_kwargs):
        sidecar._set_last_asr_model("small")
        return (None, "transcript was overly repetitive", "ml", 0.95)

    monkeypatch.setattr(sidecar, "auto_transcribe_reference_detailed", fake_detailed)
    monkeypatch.setattr(sidecar.os.path, "exists", lambda _p: False)

    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 200
    assert body["valid"] is False
    assert body["model"] == "small"
    assert body["warning"] == "transcript was overly repetitive"


def test_synthesize_rejects_bad_auto_transcript_and_forwards_preprocess_prompt(monkeypatch):
    captured = {}

    class DummyModel:
        def create_voice_clone_prompt(self, **kwargs):
            captured["prompt_kw"] = kwargs
            return {"cached_prompt": True}

        def generate(self, **kwargs):
            captured["gen_kw"] = kwargs
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", "cpu")
    monkeypatch.setattr(sidecar, "transcribe_reference_audio", lambda *a, **k: "UHRI")
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=2))

    ref_wav = _wav_bytes_from_f32(_make_tone(240.0, 2.0, 24000, amp=0.2), sr=24000)
    wav_bytes, sr = sidecar.synthesize(
        {
            "text": "നമസ്കാരം",
            "language": "ml-IN",
            "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
            "preprocess_prompt": False,
        }
    )
    assert sr == 24000 and wav_bytes[:4] == b"RIFF"
    # Empty string (not a missing key / None): OmniVoice treats ref_text=None as
    # "auto-transcribe with bundled whisper-large-v3-turbo", which downloads a
    # multi-GB model and stalls CPU inference after a rejected auto transcript.
    assert captured["prompt_kw"]["ref_text"] == ""
    assert captured["prompt_kw"]["preprocess_prompt"] is False
    meta = sidecar._get_last_meta()
    assert meta["reference_transcript_source"] == "none"
    assert any("rejected" in w for w in meta["warnings"])
    assert any("audio-only voice prompt" in w for w in meta["warnings"])

    class DirectModel:
        def generate(self, **kwargs):
            captured["gen_kw"] = kwargs
            return _make_tone(320.0, 0.4, 24000, amp=0.35)

    monkeypatch.setattr(sidecar, "_tts_model", DirectModel())
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=2))
    sidecar.synthesize(
        {
            "text": "നമസ്കാരം",
            "language": "ml-IN",
            "reference_audio": base64.b64encode(ref_wav).decode("ascii"),
        }
    )
    assert captured["gen_kw"]["ref_text"] == ""


def test_asr_roundtrip_token_scorer():
    from scripts import verify_asr_roundtrip as asr_rt

    expected = "ഒന്ന്. നല്ല ശബ്ദം, രണ്ടാമത്തെ ലക്ഷണം!"
    recognized = "ഒന്നു നല്ല ശബ്ദം രണ്ടാമത്തെ ലക്ഷണം"
    report = asr_rt.score_transcript_roundtrip(expected, recognized)
    assert report["recall"] == 1.0
    assert report["missing_tokens"] == []

    dropped = asr_rt.score_transcript_roundtrip(expected, "നല്ല ശബ്ദം ലക്ഷണം")
    assert dropped["recall"] < 0.75
    assert "രണ്ടാമത്തെ" in dropped["missing_tokens"]



def test_apply_pitch_shift_uses_librosa_and_warns_when_missing(monkeypatch):
    tone = _make_tone(300.0, 0.3, 24000, amp=0.25)

    # Missing dependency: preserve audio and record a warning instead of failing.
    monkeypatch.setattr(sidecar, "_ffmpeg_rubberband_pitch_shift", lambda *a, **k: None)
    monkeypatch.setattr(sidecar.importlib.util, "find_spec", lambda name: None)
    sidecar._LAST_SYNTH_META = {"warnings": []}
    unchanged = sidecar.apply_pitch_shift(tone, 24000, 2.0)
    assert np.allclose(unchanged, tone)
    assert any("Pitch shift was requested" in w for w in sidecar._LAST_SYNTH_META["warnings"])

    # Present dependency: forward semitones and sample rate to librosa.
    import types

    calls = {}
    fake_effects = types.SimpleNamespace(
        pitch_shift=lambda y, sr, n_steps: calls.update(sr=sr, steps=n_steps) or (y * 0.5)
    )
    fake_librosa = types.ModuleType("librosa")
    fake_librosa.effects = fake_effects
    monkeypatch.setitem(sys.modules, "librosa", fake_librosa)
    monkeypatch.setattr(sidecar.importlib.util, "find_spec", lambda name: object())
    shifted = sidecar.apply_pitch_shift(tone, 24000, -3.5)
    assert calls == {"sr": 24000, "steps": -3.5}
    assert np.allclose(shifted, tone * 0.5, atol=1e-6)

    # Zero shift is a no-op without consulting librosa.
    calls.clear()
    assert np.allclose(sidecar.apply_pitch_shift(tone, 24000, 0.0), tone)
    assert calls == {}


def test_apply_pitch_shift_prefers_ffmpeg_rubberband_and_detects_missing_ffmpeg(monkeypatch):
    tone = _make_tone(300.0, 0.3, 24000, amp=0.25)

    # No ffmpeg binary: helper returns None so apply_pitch_shift falls back cleanly.
    monkeypatch.setattr(sidecar.shutil, "which", lambda name: None)
    assert sidecar._ffmpeg_rubberband_pitch_shift(tone, 24000, 2.0) is None

    # With ffmpeg: invoke Rubber Band with formant preservation and duration locked.
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        captured["input"] = kwargs.get("input")
        return types.SimpleNamespace(
            returncode=0,
            stdout=sidecar.encode_wav(tone * 0.5, sample_rate=24000, bit_depth=16),
            stderr=b"",
        )

    monkeypatch.setattr(sidecar.shutil, "which", lambda name: "ffmpeg")
    monkeypatch.setattr(sidecar.subprocess, "run", fake_run)
    shifted = sidecar.apply_pitch_shift(tone, 24000, 2.0)
    assert "ffmpeg" == captured["cmd"][0]
    filter_arg = captured["cmd"][captured["cmd"].index("-af") + 1]
    expected_ratio = 2.0 ** (2.0 / 12.0)
    assert filter_arg == f"rubberband=pitch={expected_ratio:.8f}:formant=preserved"
    assert captured["input"][:4] == b"RIFF"
    assert shifted.shape == tone.shape
    assert np.allclose(shifted, tone * 0.5, atol=2e-3)

    # Non-zero exit from ffmpeg: helper returns None (caller falls back to librosa).
    def failed_run(cmd, **kwargs):
        return types.SimpleNamespace(returncode=1, stdout=b"", stderr=b"no rubberband")

    monkeypatch.setattr(sidecar.subprocess, "run", failed_run)
    assert sidecar._ffmpeg_rubberband_pitch_shift(tone, 24000, 2.0) is None


def test_synthesize_forwards_pitch_semitones_to_shifter(monkeypatch):
    seen = {}

    class DummyModel:
        def generate(self, **kwargs):
            return _make_tone(280.0, 0.3, 24000, amp=0.25)

    def fake_shift(samples, sr, semitones):
        seen["sr"] = sr
        seen["semitones"] = semitones
        return samples

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    monkeypatch.setattr(sidecar, "apply_pitch_shift", fake_shift)
    wav_bytes, sr = sidecar.synthesize(
        {"text": "Pitch check", "language": "en-US", "pitch": 4.5}
    )
    assert sr == 24000 and wav_bytes[:4] == b"RIFF"
    assert seen == {"sr": 24000, "semitones": 4.5}

def test_normalize_omnivoice_instruct_valid_freeform_and_unsupported(monkeypatch):
    sidecar._LAST_SYNTH_META = {"warnings": []}
    assert sidecar.normalize_omnivoice_instruct(None) is None
    assert sidecar.normalize_omnivoice_instruct("  ") is None
    assert sidecar.normalize_omnivoice_instruct("Female, British Accent") == "female, british accent"
    assert sidecar.normalize_omnivoice_instruct("low pitch, whisper") == "low pitch, whisper"
    assert sidecar.normalize_omnivoice_instruct("女，耳语") == "女, 耳语"

    # Free-form descriptive wording maps onto canonical OmniVoice controls.
    mapped = sidecar.normalize_omnivoice_instruct(
        "intimate close-mic narration with warm chest clarity"
    )
    assert mapped == "low pitch"
    assert sidecar._LAST_SYNTH_META["warnings"] == []

    # Word-boundary matching: "female" must not also trigger "male".
    sidecar._LAST_SYNTH_META = {"warnings": []}
    assert (
        sidecar.normalize_omnivoice_instruct("young female narrator, cheerful")
        == "young adult, female, high pitch"
    )
    assert sidecar._LAST_SYNTH_META["warnings"] == []

    # Mixed known/unknown keeps supported tokens and warns about the dropped wording.
    mixed = sidecar.normalize_omnivoice_instruct("whisper, theatrical sparkle")
    assert mixed == "whisper"
    assert any("theatrical sparkle" in w for w in sidecar._LAST_SYNTH_META["warnings"])

    # Completely unsupported instruction degrades to None with a warning instead of 400.
    sidecar._LAST_SYNTH_META = {"warnings": []}
    assert sidecar.normalize_omnivoice_instruct("expressive theatrical storytelling") is None
    assert any("not recognized by OmniVoice" in w for w in sidecar._LAST_SYNTH_META["warnings"])


def test_synthesize_omnivoice_passes_normalized_instruct(monkeypatch):
    captured = {}

    class DummyModel:
        def generate(self, **kwargs):
            captured.update(kwargs)
            return _make_tone(260.0, 0.3, 24000, amp=0.25)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    wav_bytes, sr = sidecar.synthesize(
        {
            "text": "Normalized instruct check",
            "language": "en-US",
            "instruct": "intimate close-mic narration with warm chest clarity",
        }
    )
    assert sr == 24000 and wav_bytes[:4] == b"RIFF"
    assert captured.get("instruct") == "low pitch"

def test_set_deterministic_seed_accepts_full_u64(monkeypatch):
    seeds = []
    fake_torch = type(
        "FakeTorch",
        (),
        {
            "manual_seed": staticmethod(lambda s: seeds.append(s)),
            "cuda": type("Cuda", (), {"is_available": staticmethod(lambda: False)})(),
        },
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    sidecar._set_deterministic_seed(2**64 - 1)
    assert seeds == [2**32 - 1]
    sidecar._set_deterministic_seed(None)
    assert seeds == [2**32 - 1]

def test_validate_auto_transcript_skips_script_check_when_language_auto():
    text = "ഇന്ന് രാവിലെ മഴ പെയ്യുന്നുണ്ട്."
    ok, reason = sidecar.validate_auto_transcript(text, None, 4.0)
    assert ok == text and reason is None
    ok, reason = sidecar.validate_auto_transcript(text, "AUTO", 4.0)
    assert ok == text and reason is None
    ok, reason = sidecar.validate_auto_transcript(text, "en-US", 4.0)
    assert ok is None and "script mismatch" in (reason or "")


def test_brahmic_transliteration_repairs_whisper_script_collapse():
    devanagari_telugu = "नमस्कारम इदिए उक भाशा परेख्षा"
    converted = sidecar.transliterate_brahmic_script(
        devanagari_telugu, "telugu"
    )
    assert converted
    assert all(not ("\u0900" <= ch <= "\u097f") for ch in converted)
    assert any("\u0c00" <= ch <= "\u0c7f" for ch in converted)
    ok, reason = sidecar.validate_auto_transcript(converted, "te-IN", 3.0)
    assert ok == converted and reason is None

    devanagari_bengali = "नमूसकर ये ती बाशपोरिखा"
    bengali = sidecar.transliterate_brahmic_script(
        devanagari_bengali, "bengali"
    )
    assert bengali and any("\u0980" <= ch <= "\u09ff" for ch in bengali)
    assert sidecar.transliterate_brahmic_script("hello world", "telugu") is None
    # Devanagari aspirates cannot be represented in Tamil's Unicode block.
    assert sidecar.transliterate_brahmic_script("खगघ", "tamil") is None


def test_auto_transcribe_repairs_script_collapse_before_auto_fallback(monkeypatch):
    calls = []

    def fake_transcribe(_path, language=None, release_after=False):
        calls.append((language, release_after))
        if language is not None:
            return "नमस्कारम इदिए उक भाशा परेख्षा"
        raise AssertionError("auto fallback should not run after script repair")

    monkeypatch.setattr(sidecar, "transcribe_reference_audio", fake_transcribe)
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text, reason, language, probability = sidecar.auto_transcribe_reference_detailed(
        "ref.wav", "te-IN", 3.0
    )
    assert reason is None
    assert text and any("\u0c00" <= ch <= "\u0c7f" for ch in text)
    assert language is None and probability is None
    assert calls == [("te-IN", False)]


def test_faster_whisper_releases_adapter_when_requested(monkeypatch):
    released = []

    class FakeModel:
        def transcribe(self, _path, **kwargs):
            return [type("Seg", (), {"text": " Hello world "})()], None

    monkeypatch.setattr(sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", FakeModel()))
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: released.append(True))
    text = sidecar.transcribe_reference_audio("ref.wav", language="en-US", release_after=True)
    assert text == "Hello world"
    assert released == [True]


def test_transcribe_endpoint_propagates_audio_language_without_transcript(monkeypatch):
    payload = json.dumps({"audio_base64": "ZHVtbXk="}).encode("utf-8")
    fake_wav = sidecar.Path(r"C:\nonexistent-voxforge-test.wav")
    monkeypatch.setattr(
        sidecar,
        "decode_ref_audio",
        lambda _raw: (sidecar.np.zeros(24000, dtype=sidecar.np.float32), 24000, str(fake_wav)),
    )
    monkeypatch.setattr(
        sidecar,
        "auto_transcribe_reference_detailed",
        lambda _path, _lang, _dur, **_kwargs: (None, "transcript too short", "ml", 0.91),
    )
    monkeypatch.setattr(sidecar.os.path, "exists", lambda _p: False)

    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 200
    assert body["text"] == ""
    assert body["valid"] is False
    assert body["language"] == "ml"
    assert body["language_probability"] == 0.91


def test_transcribe_endpoint_returns_text_and_confidence(monkeypatch):
    payload = json.dumps({"audio_base64": "ZHVtbXk=", "language": None}).encode("utf-8")
    fake_wav = sidecar.Path(r"C:\nonexistent-voxforge-test.wav")
    monkeypatch.setattr(
        sidecar,
        "decode_ref_audio",
        lambda _raw: (sidecar.np.zeros(24000, dtype=sidecar.np.float32), 24000, str(fake_wav)),
    )
    monkeypatch.setattr(
        sidecar,
        "auto_transcribe_reference_detailed",
        lambda _path, _lang, _dur, **_kwargs: (
            "Hello, this is a clean studio reference.",
            None,
            "en",
            0.98,
        ),
    )
    monkeypatch.setattr(sidecar.os.path, "exists", lambda _p: False)

    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 200
    assert body["valid"] is True
    assert body["text"].startswith("Hello")
    assert body["language"] == "en"
    assert body["language_probability"] == 0.98
    assert body["segments"] == []


def test_transcribe_endpoint_keeps_explicit_language_strict_by_default(monkeypatch):
    payload = json.dumps({"audio_base64": "ZHVtbXk=", "language": "te-IN"}).encode("utf-8")
    fake_wav = sidecar.Path(r"C:\nonexistent-voxforge-test.wav")
    monkeypatch.setattr(
        sidecar,
        "decode_ref_audio",
        lambda _raw: (sidecar.np.zeros(24000, dtype=sidecar.np.float32), 24000, str(fake_wav)),
    )
    calls = []

    def fake_detailed(_path, lang, _dur, *, allow_language_fallback=True):
        calls.append((lang, allow_language_fallback))
        return (None, "script mismatch for language 'te'", None, None)

    monkeypatch.setattr(sidecar, "auto_transcribe_reference_detailed", fake_detailed)
    monkeypatch.setattr(sidecar.os.path, "exists", lambda _p: False)

    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 200
    assert body["valid"] is False
    assert body["text"] == ""
    assert "script mismatch" in (body["warning"] or "")
    assert calls == [("te-IN", False)]


def test_transcribe_endpoint_can_opt_into_reference_language_fallback(monkeypatch):
    payload = json.dumps(
        {"audio_base64": "ZHVtbXk=", "language": "te-IN", "allow_language_fallback": True}
    ).encode("utf-8")
    fake_wav = sidecar.Path(r"C:\nonexistent-voxforge-test.wav")
    monkeypatch.setattr(
        sidecar,
        "decode_ref_audio",
        lambda _raw: (sidecar.np.zeros(24000, dtype=sidecar.np.float32), 24000, str(fake_wav)),
    )
    calls = []

    def fake_detailed(_path, lang, _dur, *, allow_language_fallback=True):
        calls.append((lang, allow_language_fallback))
        return ("Hello, this is a clean studio reference.", None, "en", 0.98)

    monkeypatch.setattr(sidecar, "auto_transcribe_reference_detailed", fake_detailed)
    monkeypatch.setattr(sidecar.os.path, "exists", lambda _p: False)

    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 200
    assert body["valid"] is True
    assert calls == [("te-IN", True)]


def test_auto_transcribe_reference_detailed_strict_hint_skips_auto_fallback(monkeypatch):
    calls = []

    def fake_transcribe(_path, language=None, release_after=False):
        calls.append((language, release_after))
        return "UHRI"

    monkeypatch.setattr(sidecar, "transcribe_reference_audio", fake_transcribe)
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text, reason, language, probability = sidecar.auto_transcribe_reference_detailed(
        "ref.wav", "te-IN", 4.0, allow_language_fallback=False
    )
    assert text is None
    assert reason and "too short" in reason
    assert language is None and probability is None
    assert calls == [("te-IN", True)]


def test_transcribe_endpoint_forwards_timed_segments(monkeypatch):
    payload = json.dumps({"audio_base64": "ZHVtbXk=", "language": None}).encode("utf-8")
    fake_wav = sidecar.Path(r"C:\nonexistent-voxforge-test.wav")
    monkeypatch.setattr(
        sidecar,
        "decode_ref_audio",
        lambda _raw: (sidecar.np.zeros(24000, dtype=sidecar.np.float32), 24000, str(fake_wav)),
    )

    def fake_detailed(_path, _lang, _dur, **_kwargs):
        sidecar._set_last_asr_segments(
            [
                {"start": 0.0, "end": 1.5, "text": "First line."},
                {"start": 1.5, "end": 3.0, "text": "Second line."},
            ]
        )
        return "First line. Second line.", None, "en", 0.96

    monkeypatch.setattr(sidecar, "auto_transcribe_reference_detailed", fake_detailed)
    monkeypatch.setattr(sidecar.os.path, "exists", lambda _p: False)

    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))},
        io.BytesIO(payload),
    )
    handler.path = "/transcribe"
    handler.do_POST()
    code, body = handler.recorded
    assert code == 200
    assert body["duration_seconds"] == 1.0
    assert body["segments"] == [
        {"start": 0.0, "end": 1.5, "text": "First line."},
        {"start": 1.5, "end": 3.0, "text": "Second line."},
    ]


def _write_tone_wav(path: Path, seconds: float = 2.0, sr: int = 16000) -> None:
    path.write_bytes(
        _wav_bytes_from_f32(_make_tone(220.0, seconds, sr, amp=0.3), sr=sr)
    )


def test_plan_asr_chunks_splits_on_pauses_and_caps_long_speech():
    sr = 16000
    silence = np.zeros(int(0.6 * sr), dtype=np.float32)

    def voiced(seconds: float) -> np.ndarray:
        return _make_tone(220.0, seconds, sr, amp=0.25)

    paused = np.concatenate([voiced(6.0), silence, voiced(5.0), silence, voiced(2.0)])
    chunks = sidecar._plan_asr_chunks(paused, sr)
    assert len(chunks) == 3
    assert chunks[0][0] < int(0.1 * sr)
    assert chunks[0][1] < int(6.6 * sr)
    assert chunks[1][0] > int(5.9 * sr)
    assert chunks[1][1] < int(12.1 * sr)
    assert chunks[2][0] > int(11.4 * sr)

    # A long unbroken utterance is hard-split below the Whisper decode budget.
    continuous = voiced(25.0)
    hard_chunks = sidecar._plan_asr_chunks(continuous, sr)
    assert len(hard_chunks) >= 3
    for start, end in hard_chunks:
        assert 0 <= start < end <= continuous.size
        assert (end - start) / sr <= sidecar.ASR_CHUNK_MAX_SECONDS + 0.45


def test_plan_asr_chunks_splits_two_refined_reference_utterances():
    sr = 16000
    silence = np.zeros(int(0.5 * sr), dtype=np.float32)
    voiced_a = _make_tone(220.0, 3.4, sr, amp=0.25)
    voiced_b = _make_tone(260.0, 3.4, sr, amp=0.25)
    merged = np.concatenate([voiced_a, silence, voiced_b])
    chunks = sidecar._plan_asr_chunks(merged, sr)
    assert len(chunks) == 2
    assert chunks[0][0] < int(0.1 * sr)
    assert chunks[0][1] < int(3.9 * sr)
    assert chunks[1][0] > int(3.4 * sr)
    assert chunks[1][1] > int(6.8 * sr)


def _write_two_island_wav(path: Path, sr: int = 16000) -> None:
    silence = np.zeros(int(0.5 * sr), dtype=np.float32)
    merged = np.concatenate(
        [
            _make_tone(220.0, 3.4, sr, amp=0.25),
            silence,
            _make_tone(260.0, 3.4, sr, amp=0.25),
        ]
    )
    path.write_bytes(_wav_bytes_from_f32(merged, sr=sr))


def test_faster_whisper_chunks_merged_reference_and_joins_sentences(
    monkeypatch, tmp_path
):
    ref = tmp_path / "merged_ref.wav"
    _write_two_island_wav(ref)
    calls = []

    class ChunkModel:
        def transcribe(self, audio, **kwargs):
            calls.append((audio, dict(kwargs)))
            text = (
                " The quick brown fox jumps over the lazy dog."
                if len(calls) == 1
                else " A second distinct studio sentence."
            )
            return [type("Seg", (), {"text": text})()], None

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", ChunkModel())
    )
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio(
        str(ref), language="en-US", release_after=True
    )
    assert text == (
        "The quick brown fox jumps over the lazy dog. "
        "A second distinct studio sentence."
    )
    assert len(calls) == 2
    assert all(isinstance(audio, np.ndarray) and audio.size > 0 for audio, _ in calls)
    assert all(len(audio) < int(4.2 * 16000) for audio, _ in calls)


def test_openai_whisper_chunks_merged_reference_and_joins_sentences(
    monkeypatch, tmp_path
):
    ref = tmp_path / "merged_ref.wav"
    _write_two_island_wav(ref)
    calls = []

    class ChunkModel:
        device = "cpu"

        def transcribe(self, audio, **kwargs):
            calls.append(len(audio))
            sentence = (
                "The quick brown fox jumps over the lazy dog."
                if len(calls) == 1
                else "A second distinct studio sentence."
            )
            return {
                "text": sentence,
                "language": "en",
                "segments": [{"start": 0.0, "end": 1.0, "text": sentence}],
            }

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", ChunkModel())
    )
    monkeypatch.setattr(sidecar, "_asr_model_size", "small")
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio(
        str(ref), language="en-US", release_after=True
    )
    assert text == (
        "The quick brown fox jumps over the lazy dog. "
        "A second distinct studio sentence."
    )
    assert len(calls) == 2
    assert all(0 < size < int(4.2 * 16000) for size in calls)


def test_auto_detected_malayalam_routes_to_finetuned_chunked_model(
    monkeypatch, tmp_path
):
    ref = tmp_path / "ml_ref.wav"
    _write_tone_wav(ref)
    calls = []

    class GeneralModel:
        def detect_language(self, *args, **kwargs):
            return ("ml", 0.96, {"ml": 0.96})

        def transcribe(self, *_args, **_kwargs):
            raise AssertionError("general Whisper should not transcribe Malayalam")

    class MalayalamModel:
        def transcribe(self, chunk, **kwargs):
            calls.append((len(chunk), dict(kwargs)))
            return [type("Seg", (), {"text": " ഇന്ന് മഴ പെയ്യുന്നു. "})()], None

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", GeneralModel())
    )
    monkeypatch.setattr(
        sidecar, "_load_malayalam_asr", lambda *_a, **_k: MalayalamModel()
    )
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    monkeypatch.setattr(sidecar, "_asr_ml_model_spec", None)

    text = sidecar.transcribe_reference_audio(str(ref), language=None, release_after=True)
    assert text == "ഇന്ന് മഴ പെയ്യുന്നു."
    assert sidecar._get_last_asr_detection() == ("ml", 0.96)
    assert sidecar._get_last_asr_model() == sidecar._malayalam_asr_model_label()
    assert len(calls) == 1
    kwargs = calls[0][1]
    assert kwargs["language"] == "ml"
    assert kwargs["without_timestamps"] is True
    assert kwargs["condition_on_previous_text"] is False
    assert kwargs["temperature"] == 0.0


def test_explicit_malayalam_hint_routes_to_finetuned_model(monkeypatch, tmp_path):
    ref = tmp_path / "ml_ref.wav"
    _write_tone_wav(ref)
    calls = []

    class GeneralModel:
        def detect_language(self, *args, **kwargs):
            calls.append("detect")
            return ("ml", 0.99, {"ml": 0.99})

        def transcribe(self, *_args, **_kwargs):
            raise AssertionError("general Whisper should not transcribe Malayalam")

    class MalayalamModel:
        def transcribe(self, chunk, **kwargs):
            calls.append("ml")
            return [type("Seg", (), {"text": " നമസ്കാരം. "})()], None

    monkeypatch.setattr(
        sidecar,
        "_load_whisper_asr",
        lambda *_a, **_k: (_ for _ in ()).throw(
            AssertionError("explicit Malayalam must not load general Whisper")
        ),
    )
    monkeypatch.setattr(
        sidecar, "_load_malayalam_asr", lambda *_a, **_k: MalayalamModel()
    )
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)

    text = sidecar.transcribe_reference_audio(str(ref), language="ml-IN", release_after=True)
    assert text == "നമസ്കാരം."
    assert calls == ["ml"]


def test_malayalam_model_unavailable_reports_clear_error(monkeypatch, tmp_path):
    ref = tmp_path / "ml_ref.wav"
    _write_tone_wav(ref)

    class GeneralModel:
        def detect_language(self, *args, **kwargs):
            return ("ml", 0.96, {"ml": 0.96})

        def transcribe(self, *_args, **_kwargs):
            raise AssertionError("general Whisper should not transcribe Malayalam")

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", GeneralModel())
    )
    monkeypatch.setattr(sidecar, "_load_malayalam_asr", lambda *_a, **_k: None)
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    monkeypatch.setattr(sidecar, "_asr_ml_download_error", "network unreachable")

    assert (
        sidecar.transcribe_reference_audio(str(ref), language="ml-IN", release_after=True)
        is None
    )
    error = sidecar._get_last_asr_error() or ""
    assert "network unreachable" in error


def test_ensure_whisper_tokenizer_files_copies_cached_tokenizer(monkeypatch, tmp_path):
    model_dir = tmp_path / "model"
    model_dir.mkdir()
    (model_dir / "model.bin").write_bytes(b"stub")
    cached_dir = tmp_path / "cached"
    cached_dir.mkdir()
    tokenizer = cached_dir / "tokenizer.json"
    tokenizer.write_text("{\"version\":\"1.0\"}", encoding="utf-8")
    (cached_dir / "preprocessor_config.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("VOXFORGE_WHISPER_TOKENIZER", str(tokenizer))
    monkeypatch.setattr(sidecar, "_find_cached_whisper_tokenizer", lambda: tokenizer)

    assert sidecar._ensure_whisper_tokenizer_files(model_dir, local_files_only=True) is True
    assert (model_dir / "tokenizer.json").is_file()
    assert (model_dir / "preprocessor_config.json").is_file()

# ---------------------------------------------------------------------------
# All-language catalog, normalization, script validation, and ASR routing
# ---------------------------------------------------------------------------


_SCRIPT_SAMPLES = {
    "latin": "Hello world",
    "malayalam": "നമസ്കാരം ലോകം",
    "devanagari": "नमस्ते दुनिया",
    "tamil": "வணக்கம் உலகம்",
    "telugu": "నమస్కారం ప్రపంచం",
    "kannada": "ನಮಸ್ಕಾರ ಪ್ರಪಂಚ",
    "bengali": "নমস্কার বিশ্ব",
    "gujarati": "નમસ્તે દુનિયા",
    "gurmukhi": "ਸਤ ਸ੍ਰੀ ਅਕਾਲ ਦੁਨੀਆ",
    "odia": "ନମସ୍କାର ବିଶ୍ୱ",
    "sinhala": "ආයුබෝවන් ලෝකය",
    "arabic": "مرحبا بالعالم",
    "cyrillic": "Привет мир",
    "cjk": "你好世界",
    "kana": "こんにちは世界",
    "hangul": "안녕하세요 세계",
    "greek": "Γεια σου κόσμε",
    "hebrew": "שלום עולם",
    "thai": "สวัสดีชาวโลก",
    "lao": "ສະບາຍດີຊາວໂລກ",
    "myanmar": "မင်္ဂလာပါကမ္ဘာလောက",
    "khmer": "សួស្តីពិភពលោក",
    "tibetan": "བཀྲ་ཤིས་བདེ་ལེགས",
    "georgian": "გამარჯობა მსოფლიო",
    "armenian": "Բարև աշխարհ",
    "ethiopic": "ሰላም ዓለም",
}


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[1]


def _rust_edge_table():
    import re

    source = (
        _repo_root() / "crates" / "voxforge-engine" / "src" / "studio_engine" / "lang.rs"
    ).read_text(encoding="utf-8")
    start = source.find("pub(crate) static EDGE_TTS_LANG_TABLE")
    end = source.find("];", start)
    assert start >= 0 and end > start
    return re.findall(
        r'\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,?\s*\)',
        source[start:end],
    )


def _ui_language_source():
    return (
        _repo_root() / "ui" / "src" / "services" / "languageDetector.ts"
    ).read_text(encoding="utf-8")


def test_language_catalog_and_script_tables_cover_all_edge_locales():
    import re

    rows = _rust_edge_table()
    locales = [row[0] for row in rows]
    assert len(rows) == 151
    assert len(set(locales)) == 151

    bases = {loc.split("-")[0] for loc in locales}
    assert bases <= set(sidecar._LANG_SCRIPT)
    for lang_scripts in sidecar._LANG_SCRIPT.values():
        assert lang_scripts
        assert set(lang_scripts) <= set(sidecar._SCRIPT_PATTERNS)
    assert "or" in sidecar._LANG_SCRIPT and sidecar._LANG_SCRIPT["or"] == ("odia",)
    assert "be" in sidecar._LANG_SCRIPT and "hy" in sidecar._LANG_SCRIPT

    ui_source = _ui_language_source()
    start = ui_source.find("export const SUPPORTED_LANGUAGES")
    end = ui_source.find("export const ALL_646_LANGUAGES")
    ui_codes = set(re.findall(r"code: '([^']+)'", ui_source[start:end]))
    assert ui_codes - {"AUTO", "hi-Latn", "ml-Latn", "ta-Latn"} == set(locales)

    region_start = ui_source.find("export const DETECTED_LANGUAGE_REGIONS")
    region_end = ui_source.find("const DISPLAY_LANGUAGE_ALIASES")
    ui_regions = dict(
        re.findall(r"([a-z]+):\s*'([^']+)'", ui_source[region_start:region_end])
    )
    assert bases <= set(ui_regions)
    assert set(ui_regions.values()) <= ui_codes

    catalog = sidecar.load_languages_catalog()
    catalog_ids = [entry["id"] for entry in catalog]
    assert len(catalog_ids) == 646
    assert len(set(catalog_ids)) == 646
    json_ids = [
        entry["id"]
        for entry in json.loads(
            (_repo_root() / "ui" / "src" / "constants" / "languages646.json").read_text(
                encoding="utf-8"
            )
        )
    ]
    assert json_ids == catalog_ids
    tsv_ids = [
        line.split("\t")[0]
        for line in (_repo_root() / "data" / "lang_id_name_map.tsv")
        .read_text(encoding="utf-8")
        .splitlines()
        if line.strip() and not line.startswith("language_id\t")
    ]
    assert tsv_ids == catalog_ids

    try:
        from omnivoice.utils.lang_map import LANG_IDS
    except Exception:
        LANG_IDS = None
    if LANG_IDS is not None:
        assert set(LANG_IDS) == set(catalog_ids)

        class FakeOmniVoiceModel:
            pass

        FakeOmniVoiceModel.__module__ = "omnivoice.fake"
        model = FakeOmniVoiceModel()
        valid_ids = set(LANG_IDS)
        for locale in locales:
            normalized = sidecar.normalize_language_code(locale)
            resolved = sidecar._resolve_omnivoice_language(normalized, model)
            assert resolved in valid_ids, (locale, normalized, resolved)
        for language_id in catalog_ids:
            normalized = sidecar.normalize_language_code(language_id)
            resolved = sidecar._resolve_omnivoice_language(normalized, model)
            assert resolved in valid_ids, (language_id, normalized, resolved)


def test_resolve_omnivoice_language_preserves_catalog_dialects_and_norwegian(monkeypatch):
    fake_omni = types.ModuleType("omnivoice")
    fake_utils = types.ModuleType("omnivoice.utils")
    fake_lang_map = types.ModuleType("omnivoice.utils.lang_map")
    catalog_ids = {entry["id"] for entry in sidecar.load_languages_catalog()}
    fake_lang_map.LANG_IDS = catalog_ids
    fake_lang_map.LANG_NAME_TO_ID = {}
    fake_utils.lang_map = fake_lang_map
    fake_omni.utils = fake_utils
    monkeypatch.setitem(sys.modules, "omnivoice", fake_omni)
    monkeypatch.setitem(sys.modules, "omnivoice.utils", fake_utils)
    monkeypatch.setitem(sys.modules, "omnivoice.utils.lang_map", fake_lang_map)

    class FakeOmniVoiceModel:
        pass

    FakeOmniVoiceModel.__module__ = "omnivoice.fake"
    model = FakeOmniVoiceModel()
    for code in (
        "acm", "aeb", "apc", "apd", "arb", "ary", "arz",
        "no", "nb", "nn", "npi",
    ):
        assert sidecar._resolve_omnivoice_language(code, model) == code
    # No catalog ID may collapse onto another via macro normalization.
    for code in sorted(catalog_ids):
        assert sidecar._resolve_omnivoice_language(code, model) == code, code
    # Aliases still resolve through normalization.
    assert sidecar._resolve_omnivoice_language("nor", model) == "nb"
    assert sidecar._resolve_omnivoice_language("ar", model) == "arb"
    assert sidecar._resolve_omnivoice_language("acm-IQ", model) == "acm"


def test_synthesize_omnivoice_preserves_raw_catalog_language(monkeypatch):
    captured = {}

    class DummyModel:
        __module__ = "omnivoice.fake"

        def generate(self, **kwargs):
            captured["gen_kw"] = kwargs
            return _make_tone(280.0, 0.4, 24000, amp=0.3)

    fake_omni = types.ModuleType("omnivoice")
    fake_utils = types.ModuleType("omnivoice.utils")
    fake_lang_map = types.ModuleType("omnivoice.utils.lang_map")
    fake_lang_map.LANG_IDS = {"acm", "arb", "en"}
    fake_lang_map.LANG_NAME_TO_ID = {}
    fake_utils.lang_map = fake_lang_map
    fake_omni.utils = fake_utils
    monkeypatch.setitem(sys.modules, "omnivoice", fake_omni)
    monkeypatch.setitem(sys.modules, "omnivoice.utils", fake_utils)
    monkeypatch.setitem(sys.modules, "omnivoice.utils.lang_map", fake_lang_map)

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", DummyModel())
    sidecar.synthesize({"text": "Hello there", "language": "acm"})
    assert captured["gen_kw"]["language"] == "acm"


def test_resolve_omnivoice_language_warns_for_unknown_target(monkeypatch):
    fake_omni = types.ModuleType("omnivoice")
    fake_utils = types.ModuleType("omnivoice.utils")
    fake_lang_map = types.ModuleType("omnivoice.utils.lang_map")
    fake_lang_map.LANG_IDS = {"en", "ml"}
    fake_lang_map.LANG_NAME_TO_ID = {"english": "en"}
    fake_utils.lang_map = fake_lang_map
    fake_omni.utils = fake_utils
    monkeypatch.setitem(sys.modules, "omnivoice", fake_omni)
    monkeypatch.setitem(sys.modules, "omnivoice.utils", fake_utils)
    monkeypatch.setitem(sys.modules, "omnivoice.utils.lang_map", fake_lang_map)

    class FakeOmniVoiceModel:
        pass

    FakeOmniVoiceModel.__module__ = "omnivoice.fake"
    model = FakeOmniVoiceModel()

    monkeypatch.setattr(sidecar, "_LAST_SYNTH_META", {"warnings": []})
    assert sidecar._resolve_omnivoice_language("ml-IN", model) == "ml"
    assert sidecar._LAST_SYNTH_META["warnings"] == []

    resolved = sidecar._resolve_omnivoice_language("xx-YY", model)
    assert resolved == "xx-YY"
    warnings = sidecar._LAST_SYNTH_META["warnings"]
    assert any("not in OmniVoice's catalog" in w for w in warnings)


def test_omnivoice_instruct_grammar_and_fallbacks_are_consistent(monkeypatch):
    monkeypatch.setattr(sidecar, "_LAST_SYNTH_META", {"warnings": []})
    valid_tokens = set(sidecar._OMNIVOICE_EN_INSTRUCT_VALID) | set(
        sidecar._OMNIVOICE_ZH_INSTRUCT_VALID
    )
    for token in sorted(sidecar._OMNIVOICE_EN_INSTRUCT_VALID):
        assert sidecar.normalize_omnivoice_instruct(token) == token, token
    for token in sorted(sidecar._OMNIVOICE_ZH_INSTRUCT_VALID):
        assert sidecar.normalize_omnivoice_instruct(token) == token, token
    for _needles, token in sidecar._OMNIVOICE_INSTRUCT_HINTS:
        assert token in valid_tokens, f"hint maps to invalid OmniVoice token: {token}"

    catalog_ids = {entry["id"] for entry in sidecar.load_languages_catalog()}
    for base, fallback in sidecar._OMNIVOICE_BASE_FALLBACKS.items():
        assert fallback in catalog_ids, (base, fallback)
    assert sidecar._LAST_SYNTH_META.get("warnings", []) == []


def test_language_catalog_and_edge_locale_mapping_are_total():
    rows = _rust_edge_table()
    locales = [row[0] for row in rows]
    catalog = sidecar.load_languages_catalog()
    codes = [entry["id"] for entry in catalog] + [
        entry["iso"] for entry in catalog if entry.get("iso")
    ] + locales
    for code in codes:
        normalized = sidecar.normalize_language_code(code)
        assert normalized and normalized != "AUTO", code
        mapped = sidecar._map_whisper_language_code(normalized)
        assert mapped is None or (
            2 <= len(mapped) <= 3 and mapped.isascii() and mapped.isalpha() and mapped.islower()
        ), (code, normalized, mapped)


def test_normalize_language_code_aliases_variants_and_locale_integrity():
    assert sidecar.normalize_language_code("jw") == "jv"
    assert sidecar.normalize_language_code("tl") == "fil"
    assert sidecar.normalize_language_code("no") == "nb"
    assert sidecar.normalize_language_code("nor") == "nb"
    assert sidecar.normalize_language_code("msa") == "ms"
    assert sidecar.normalize_language_code("sun") == "su"
    assert sidecar.normalize_language_code("yue-CN") == "yue-CN"
    assert sidecar.normalize_language_code("zh-HK") == "zh-HK"
    assert sidecar.normalize_language_code("zh-CN-liaoning") == "zh-CN-liaoning"
    assert sidecar.normalize_language_code("Chinese (Hong Kong)") == "zh-HK"
    assert sidecar.normalize_language_code("en-HK") == "en-HK"
    assert sidecar.normalize_language_code("en-Hant") == "en-hant"
    assert sidecar.normalize_language_code("arb") == "ar"
    assert sidecar.normalize_language_code("wuu") == "zh"


def test_validate_auto_transcript_script_matrix_for_every_language():
    char_based = set(sidecar._CHAR_BASED_SCRIPTS)
    for lang, scripts in sidecar._LANG_SCRIPT.items():
        primary = scripts[0]
        sample = _SCRIPT_SAMPLES[primary]
        if lang == "ja":
            sample = _SCRIPT_SAMPLES["kana"]
        ok, reason = sidecar.validate_auto_transcript(sample, lang, None)
        assert ok == sample, (lang, scripts, reason)
        if primary in char_based:
            ok_dur, reason_dur = sidecar.validate_auto_transcript(sample, lang, 3.0)
            assert ok_dur == sample, (lang, reason_dur)
        if "latin" not in scripts:
            wrong, wrong_reason = sidecar.validate_auto_transcript("Hello world", lang, None)
            assert wrong is None, lang
            assert "script" in (wrong_reason or ""), (lang, wrong_reason)
        else:
            ok_latin, latin_reason = sidecar.validate_auto_transcript("Hello world", lang, None)
            assert ok_latin == "Hello world", (lang, latin_reason)

    # Odia was previously absent from both pattern tables and accepted Latin.
    assert sidecar.validate_auto_transcript("ନମସ୍କାର ବିଶ୍ୱ", "or-IN", None)[0] == "ନମସ୍କାର ବିଶ୍ୱ"
    assert sidecar.validate_auto_transcript("Namaskara", "or-IN", None)[0] is None


def test_whisper_hint_mapping_covers_aliases_and_unsupported_bases():
    assert sidecar._map_whisper_language_code(None) is None
    assert sidecar._map_whisper_language_code("AUTO") is None
    assert sidecar._map_whisper_language_code("en-US") == "en"
    assert sidecar._map_whisper_language_code("ml-IN") == "ml"
    assert sidecar._map_whisper_language_code("fil-PH") == "tl"
    assert sidecar._map_whisper_language_code("jv-ID") == "jw"
    assert sidecar._map_whisper_language_code("nb-NO") == "no"
    assert sidecar._map_whisper_language_code("no") == "no"
    assert sidecar._map_whisper_language_code("zh-HK") == "yue"
    assert sidecar._map_whisper_language_code("or-IN") is None
    assert sidecar._map_whisper_language_code("qu-PE") is None
    assert sidecar._map_whisper_language_code("su-ID") is None
    assert sidecar._map_whisper_language_code("wuu-CN") is None
    assert sidecar._map_whisper_language_code("ig-NG") is None


def test_faster_whisper_receives_mapped_hints_and_auto_detects_unsupported(monkeypatch):
    for language, expected in [
        ("fil-PH", "tl"),
        ("jv-ID", "jw"),
        ("nb-NO", "no"),
        ("zh-HK", "yue"),
        ("en-US", "en"),
    ]:
        captured = {}

        class FakeModel:
            def transcribe(self, _path, **kwargs):
                captured.update(kwargs)
                return [type("Seg", (), {"text": " Hello world "})()], None

        monkeypatch.setattr(
            sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", FakeModel())
        )
        monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
        text = sidecar.transcribe_reference_audio(
            "ref.wav", language=language, release_after=True
        )
        assert text == "Hello world"
        assert captured.get("language") == expected, language

    calls = {}

    class DetectingModel:
        def detect_language(self, audio):
            calls["detect"] = True
            return ("en", 0.93, {"en": 0.93})

        def transcribe(self, _path, **kwargs):
            calls.update(kwargs)
            return [type("Seg", (), {"text": " Hello world "})()], None

    monkeypatch.setattr(
        sidecar, "_decode_wav_to_asr_audio", lambda _p: sidecar.np.zeros(1600, dtype=sidecar.np.float32)
    )
    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", DetectingModel())
    )
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio("ref.wav", language="or-IN", release_after=True)
    assert text == "Hello world"
    assert calls.get("detect") is True
    assert calls.get("language") == "en"
    assert sidecar._get_last_asr_detection() == ("en", 0.93)


def test_openai_whisper_maps_supported_hints_and_omits_unsupported(monkeypatch):
    captured = {}

    class FakeWhisperModel:
        device = "cpu"

        def transcribe(self, _path, **kwargs):
            captured.update(kwargs)
            return {"text": "Hello world.", "language": "en", "segments": []}

    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("whisper", FakeWhisperModel())
    )
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    assert sidecar.transcribe_reference_audio(
        "ref.wav", language="fil-PH", release_after=True
    ) == "Hello world."
    assert captured.get("language") == "tl"

    captured.clear()

    class FakeWhisperModelNoHint:
        device = "cpu"

        def transcribe(self, _path, **kwargs):
            captured.update(kwargs)
            return {"text": "Hello world.", "language": "en", "segments": []}

    monkeypatch.setattr(
        sidecar,
        "_load_whisper_asr",
        lambda *_a, **_k: ("whisper", FakeWhisperModelNoHint()),
    )
    assert sidecar.transcribe_reference_audio(
        "ref.wav", language="or-IN", release_after=True
    ) == "Hello world."
    assert "language" not in captured


def test_faster_whisper_transcribes_decoded_array_instead_of_path(monkeypatch):
    captured = {}

    class FakeModel:
        def transcribe(self, audio, **kwargs):
            captured["audio"] = audio
            return [type("Seg", (), {"text": " Hello world "})()], None

    monkeypatch.setattr(
        sidecar,
        "_decode_wav_to_asr_audio",
        lambda _p: sidecar.np.zeros(1600, dtype=sidecar.np.float32),
    )
    monkeypatch.setattr(
        sidecar, "_load_whisper_asr", lambda *_a, **_k: ("faster_whisper", FakeModel())
    )
    monkeypatch.setattr(sidecar, "_release_implicit_asr", lambda: None)
    text = sidecar.transcribe_reference_audio(
        "ref.wav", language="en-US", release_after=True
    )
    assert text == "Hello world"
    assert isinstance(captured.get("audio"), sidecar.np.ndarray)


def test_kokoro_lang_code_resolves_voice_prefix_and_language():
    assert sidecar.resolve_kokoro_lang_code("af_heart") == "a"
    assert sidecar.resolve_kokoro_lang_code("bf_emma") == "b"
    assert sidecar.resolve_kokoro_lang_code("af_heart", "en-GB") == "a"
    assert sidecar.resolve_kokoro_lang_code("", "en-GB") == "b"
    assert sidecar.resolve_kokoro_lang_code("emma", "fr-FR") == "f"
    assert sidecar.resolve_kokoro_lang_code("", "zh-CN") == "z"
    assert sidecar.resolve_kokoro_lang_code("", "ja-JP") == "j"
    assert sidecar.resolve_kokoro_lang_code("", "unknown") == "a"


class _SynthPostHandler(sidecar.SidecarHandler):
    def __init__(self, path, payload):
        self.path = path
        raw = json.dumps(payload).encode("utf-8")
        self.headers = {"Content-Length": str(len(raw))}
        self.rfile = io.BytesIO(raw)
        self.recorded = None

    def _send_json(self, code, data):
        self.recorded = ("json", code, data)

    def _send_wav(self, wav_bytes, meta=None):
        self.recorded = ("wav", 200, wav_bytes)


def test_kokoro_openai_audio_speech_maps_input_voice_and_language(monkeypatch):
    calls = []

    class FakeKokoro:
        def __call__(self, text, voice=None, speed=1.0, language=None):
            calls.append(
                {"text": text, "voice": voice, "speed": speed, "language": language}
            )
            tone = _make_tone(220.0, 0.25, 24000, amp=0.3)
            yield "g", "p", tone

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "kokoro")
    monkeypatch.setattr(sidecar, "_tts_model", FakeKokoro())
    handler = _SynthPostHandler(
        "/v1/audio/speech",
        {
            "model": "kokoro",
            "input": "Hello from OpenAI compatibility.",
            "voice": "bf_emma",
            "language": "en-GB",
            "response_format": "wav",
            "speed": 1.25,
            "mastering": False,
        },
    )
    handler.do_POST()
    kind, code, payload = handler.recorded
    assert kind == "wav" and code == 200
    assert payload[:4] == b"RIFF" and len(payload) > 44
    assert calls and calls[0]["text"] == "Hello from OpenAI compatibility."
    assert calls[0]["voice"] == "bf_emma"
    assert calls[0]["speed"] == pytest.approx(1.25)
    assert calls[0]["language"] == "en-GB"


def test_kokoro_missing_language_dependency_returns_clear_error(monkeypatch):
    class MissingDependencyKokoro:
        def __call__(self, text, voice=None, speed=1.0, language=None):
            raise ModuleNotFoundError("No module named 'pyopenjtalk'")
            yield  # pragma: no cover

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "kokoro")
    monkeypatch.setattr(sidecar, "_tts_model", MissingDependencyKokoro())
    handler = _SynthPostHandler(
        "/",
        {"text": "こんにちは", "voice": "jf_alpha", "language": "ja-JP"},
    )
    handler.do_POST()
    kind, code, payload = handler.recorded
    assert kind == "json"
    assert code == 400
    assert "not available" in payload["error"].lower()
    assert "pyopenjtalk" in payload["error"]


def test_kokoro_empty_audio_returns_error_instead_of_silent_tone(monkeypatch):
    class EmptyKokoro:
        def __call__(self, text, voice=None, speed=1.0, language=None):
            return iter(())

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "kokoro")
    monkeypatch.setattr(sidecar, "_tts_model", EmptyKokoro())
    handler = _SynthPostHandler("/v1/audio/speech", {"input": "Hello", "voice": "af_heart"})
    handler.do_POST()
    kind, code, payload = handler.recorded
    assert kind == "json"
    assert code == 500
    assert "produced no audio" in payload["error"].lower()


def test_do_post_handles_client_disconnect_during_synthesis_response(monkeypatch):
    # Synthesis succeeded but the caller timed out/closed the socket before
    # reading the WAV: must log and return cleanly instead of raising inside
    # the HTTP handler and triggering a second broken write.
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_LAST_SYNTH_META", {}, raising=False)
    monkeypatch.setattr(sidecar, "synthesize", lambda _body: (b"RIFFfakewav", 24000))

    handler = _SynthPostHandler("/", {"text": "Hello"})

    def abort(_wav_bytes, _meta=None):
        raise ConnectionAbortedError("[WinError 10053] An established connection was aborted")

    monkeypatch.setattr(handler, "_send_wav", abort)
    handler.do_POST()
    assert handler.recorded is None

    # If synth raises and the 500 response itself cannot be sent because the
    # client already left, swallow that send error too.
    def synth_error(_body):
        raise RuntimeError("boom")

    monkeypatch.setattr(sidecar, "synthesize", synth_error)
    error_handler = _SynthPostHandler("/", {"text": "Hello"})

    def abort_json(_code, _data):
        raise ConnectionAbortedError("client gone")

    monkeypatch.setattr(error_handler, "_send_json", abort_json)
    error_handler.do_POST()
    assert error_handler.recorded is None


def test_pocket_loader_tracks_model_cloning_capability(monkeypatch):
    fake_model = types.SimpleNamespace(
        has_voice_cloning=False,
        sample_rate=24000,
    )
    calls = {}

    class FakeTTSModel:
        @classmethod
        def load_model(cls, language=None, quantize=False):
            calls["language"] = language
            calls["quantize"] = quantize
            return fake_model

    fake_module = types.SimpleNamespace(TTSModel=FakeTTSModel)
    monkeypatch.setitem(sys.modules, "pocket_tts", fake_module)
    monkeypatch.setenv("POCKET_TTS_LANGUAGE", "english")
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", None)
    monkeypatch.setattr(sidecar, "_POCKET_CLONING", False)
    monkeypatch.setattr(sidecar, "_tts_model", None)

    assert sidecar._load_pocket("cuda") is True
    assert sidecar.ACTIVE_BACKEND == "pocket"
    assert sidecar.ACTIVE_DEVICE == "cpu"
    assert sidecar._POCKET_CLONING is False
    assert sidecar._is_cloning_capable("pocket") is False
    assert calls == {"language": "english", "quantize": False}

    monkeypatch.setattr(sidecar, "_POCKET_CLONING", True)
    assert sidecar._is_cloning_capable("pocket") is True


def test_pocket_synthesis_uses_preset_voice_on_cpu(monkeypatch):
    calls = {}

    class FakePocket:
        sample_rate = 24000
        has_voice_cloning = False

        def get_state_for_audio_prompt(self, voice, truncate=False):
            calls["voice"] = voice
            calls["truncate"] = truncate
            return {"state": True}

        def generate_audio(self, state, text):
            calls["text"] = text
            return sidecar.np.stack(
                [
                    _make_tone(220.0, 0.3, 24000, amp=0.3),
                    _make_tone(220.0, 0.3, 24000, amp=0.3),
                ]
            )

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "pocket")
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", "cpu")
    monkeypatch.setattr(sidecar, "_tts_model", FakePocket())
    handler = _SynthPostHandler(
        "/v1/audio/speech",
        {
            "model": "pocket",
            "input": "Hello from Pocket.",
            "voice": "alba",
            "mastering": False,
            "speed": 1.0,
        },
    )
    handler.do_POST()
    kind, code, payload = handler.recorded
    assert kind == "wav" and code == 200
    assert payload[:4] == b"RIFF" and len(payload) > 44
    assert calls["voice"] == "alba"
    assert calls["text"] == "Hello from Pocket."


def test_pocket_non_gated_weights_reject_reference_audio_clearly(monkeypatch):
    class FakeNonCloningPocket:
        sample_rate = 24000
        has_voice_cloning = False

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "pocket")
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", "cpu")
    monkeypatch.setattr(sidecar, "_tts_model", FakeNonCloningPocket())
    ref_b64 = base64.b64encode(_wav_bytes_from_f32(_make_tone(200.0, 1.2, 24000))).decode("ascii")
    handler = _SynthPostHandler(
        "/v1/audio/speech",
        {
            "model": "pocket",
            "input": "Clone this voice.",
            "reference_audio": ref_b64,
            "mastering": False,
        },
    )
    handler.do_POST()
    kind, code, payload = handler.recorded
    assert kind == "json"
    assert code == 400
    assert "gated" in payload["error"].lower()


def _pinned_bake_fixture(tmp_path, state_payload=b"fake-pocket-state-bytes"):
    config_path = tmp_path / "config.yaml"
    weights_path = tmp_path / "model.safetensors"
    tokenizer_path = tmp_path / "tokenizer.model"
    config_path.write_text(
        "\n".join(
            [
                "weights_path: model.safetensors",
                "weights_path_without_voice_cloning: model.safetensors",
                "default_temperature: 0.3",
                "lookup_table:",
                "  tokenizer_path: tokenizer.model",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    weights_path.write_bytes(b"fake-weights")
    tokenizer_path.write_bytes(b"fake-tokenizer")
    return config_path, weights_path, tokenizer_path, state_payload


def _install_fake_pocket_bake(monkeypatch, tmp_path, calls, state_payload):
    config_path, weights_path, tokenizer_path, _ = _pinned_bake_fixture(
        tmp_path, state_payload
    )
    pinned_hashes = {
        str(config_path.resolve()): sidecar.POCKET_MULTILINGUAL_CONFIG_SHA256,
        str(weights_path.resolve()): sidecar.POCKET_MULTILINGUAL_WEIGHTS_SHA256,
        str(tokenizer_path.resolve()): sidecar.POCKET_MULTILINGUAL_TOKENIZER_SHA256,
    }

    def fake_sha256_file(path, *_args, **_kwargs):
        resolved = str(Path(path).resolve())
        if resolved in pinned_hashes:
            return pinned_hashes[resolved]
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()

    class FakeModel:
        sample_rate = 24000

        def get_state_for_audio_prompt(self, audio_path, truncate=False):
            calls["state_audio_path"] = audio_path
            calls["truncate"] = truncate
            assert Path(audio_path).is_file()
            return {"module": {"state": 1}}

    class FakeTTSModel:
        @classmethod
        def load_model(cls, config=None, quantize=True, **_kwargs):
            calls["load_count"] = calls.get("load_count", 0) + 1
            calls["config_path"] = config
            calls["quantize"] = quantize
            return FakeModel()

    def fake_export_model_state(state, dest):
        calls["export_state"] = state
        Path(dest).write_bytes(state_payload)

    fake_module = types.SimpleNamespace(
        TTSModel=FakeTTSModel,
        export_model_state=fake_export_model_state,
    )
    monkeypatch.setattr(sidecar, "_sha256_file", fake_sha256_file)
    monkeypatch.setattr(sidecar, "_pocket_runtime_version", lambda: "4.0.1")
    monkeypatch.setattr(sidecar, "_POCKET_BAKE_MODEL", None)
    monkeypatch.setattr(sidecar, "_POCKET_BAKE_MODEL_KEY", None)
    monkeypatch.setattr(sidecar, "_POCKET_BAKE_CONFIG_DIR", None)
    monkeypatch.setitem(sys.modules, "pocket_tts", fake_module)
    return config_path, weights_path, tokenizer_path


def _bake_post_handler(body):
    payload = json.dumps(body).encode("utf-8")
    handler = _fake_post_handler(
        {"Content-Length": str(len(payload))}, io.BytesIO(payload)
    )
    handler.path = "/bake"
    return handler


def test_voxpack_reference_normalization_matches_contract(tmp_path):
    sr = 48000
    tone = _make_tone(440.0, 0.25, sr, amp=0.25)
    samples = np.concatenate(
        [np.zeros(int(sr * 0.1), dtype=np.float32), tone, np.zeros(int(sr * 0.1), dtype=np.float32)]
    )
    wav_bytes = _wav_bytes_from_f32(samples, sr=sr)
    b64 = base64.b64encode(wav_bytes).decode("ascii")
    normalized = sidecar.normalize_voxpack_reference_audio(b64)
    data_uri = sidecar.normalize_voxpack_reference_audio(f"data:audio/wav;base64,{b64}")
    assert normalized == data_uri

    with wave.open(io.BytesIO(normalized), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 24000
        pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16)
    assert 9000 <= pcm.size <= 9300
    peak = int(np.max(np.abs(pcm.astype(np.int32))))
    assert 29000 <= peak <= 30200

    # Legacy raw PCM16 hex (no container header) is wrapped and normalized.
    raw_pcm = (np.clip(tone[: int(0.2 * sr)], -1, 1) * 32767.0).astype("<i2").tobytes()
    assert len(raw_pcm) >= sidecar._VOXPACK_MIN_LEGACY_PCM_BYTES
    legacy = sidecar.normalize_voxpack_reference_audio(raw_pcm.hex())
    assert legacy[:4] == b"RIFF"

    with pytest.raises(ValueError):
        sidecar.normalize_voxpack_reference_audio("")
    with pytest.raises(ValueError):
        sidecar.normalize_voxpack_reference_audio(base64.b64encode(b"not audio").decode("ascii"))


def test_voxpack_normalization_removes_dc_offset():
    sr = 48000
    tone = _make_tone(220.0, 0.3, sr, amp=0.25) + 0.15
    wav_bytes = _wav_bytes_from_f32(tone, sr=sr)
    normalized = sidecar.normalize_voxpack_reference_audio(base64.b64encode(wav_bytes).decode("ascii"))
    with wave.open(io.BytesIO(normalized), "rb") as wf:
        pcm = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    assert abs(float(np.mean(pcm))) < 0.02


def test_bake_endpoint_encodes_state_and_rewrites_config(monkeypatch, tmp_path):
    state_payload = b"fake-pocket-state-bytes"
    calls = {}
    config_path, weights_path, tokenizer_path = _install_fake_pocket_bake(
        monkeypatch, tmp_path, calls, state_payload
    )
    monkeypatch.delenv("VOXFORGE_SIDECAR_TOKEN", raising=False)
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    ref_wav = _wav_bytes_from_f32(_make_tone(220.0, 0.4, 24000, amp=0.3))
    ref_b64 = base64.b64encode(ref_wav).decode("ascii")
    body = {
        "reference_audio": ref_b64,
        "config_path": str(config_path),
        "weights_path": str(weights_path),
        "tokenizer_path": str(tokenizer_path),
    }
    handler = _bake_post_handler(body)
    handler.do_POST()
    code, data = handler.recorded
    assert code == 200, data
    assert base64.b64decode(data["state_base64"]) == state_payload
    assert data["state_sha256"] == hashlib.sha256(state_payload).hexdigest()
    assert data["state_size_bytes"] == len(state_payload)
    expected_ref_sha = hashlib.sha256(
        sidecar.normalize_voxpack_reference_audio(ref_b64)
    ).hexdigest()
    assert data["reference_sha256"] == expected_ref_sha
    assert data["runtime_version"] == "4.0.1"
    assert data["model"]["id"] == "Thanushttk/pocket-tts-multilingual"
    assert calls["quantize"] is False
    assert calls["truncate"] is False
    assert Path(calls["state_audio_path"]).name == "ref.wav"
    assert calls["export_state"] == {"module": {"state": 1}}

    import yaml

    resolved = yaml.safe_load(Path(calls["config_path"]).read_text(encoding="utf-8"))
    assert resolved["weights_path"] == str(weights_path.resolve())
    assert resolved["weights_path_without_voice_cloning"] == str(weights_path.resolve())
    assert resolved["lookup_table"]["tokenizer_path"] == str(tokenizer_path.resolve())

    # Model stays cached across bakes with the same pinned asset paths.
    handler2 = _bake_post_handler(body)
    handler2.do_POST()
    assert handler2.recorded[0] == 200
    assert calls["load_count"] == 1
    config_dir = sidecar._POCKET_BAKE_CONFIG_DIR
    if config_dir:
        sidecar.shutil.rmtree(config_dir, ignore_errors=True)


def test_bake_endpoint_rejects_missing_reference_and_model_mismatch(monkeypatch, tmp_path):
    state_payload = b"fake-state"
    calls = {}
    config_path, weights_path, tokenizer_path = _install_fake_pocket_bake(
        monkeypatch, tmp_path, calls, state_payload
    )
    monkeypatch.delenv("VOXFORGE_SIDECAR_TOKEN", raising=False)

    handler = _bake_post_handler(
        {
            "config_path": str(config_path),
            "weights_path": str(weights_path),
            "tokenizer_path": str(tokenizer_path),
        }
    )
    handler.do_POST()
    assert handler.recorded[0] == 400
    assert "reference_audio" in handler.recorded[1]["error"]

    monkeypatch.setattr(sidecar, "_pocket_runtime_version", lambda: "4.0.0")
    ref_b64 = base64.b64encode(
        _wav_bytes_from_f32(_make_tone(220.0, 0.4, 24000, amp=0.3))
    ).decode("ascii")
    handler = _bake_post_handler(
        {
            "reference_audio": ref_b64,
            "config_path": str(config_path),
            "weights_path": str(weights_path),
            "tokenizer_path": str(tokenizer_path),
        }
    )
    handler.do_POST()
    assert handler.recorded[0] == 400
    assert "4.0.0" in handler.recorded[1]["error"]

    monkeypatch.setattr(sidecar, "_pocket_runtime_version", lambda: "4.0.1")
    original_sha = sidecar._sha256_file
    monkeypatch.setattr(
        sidecar,
        "_sha256_file",
        lambda path, *a, **kw: (
            "0" * 64
            if Path(path).resolve() == weights_path.resolve()
            else original_sha(path, *a, **kw)
        ),
    )
    handler = _bake_post_handler(
        {
            "reference_audio": ref_b64,
            "config_path": str(config_path),
            "weights_path": str(weights_path),
            "tokenizer_path": str(tokenizer_path),
        }
    )
    handler.do_POST()
    assert handler.recorded[0] == 400
    assert "model.safetensors" in handler.recorded[1]["error"]


def test_indicf5_availability_uses_lightweight_runtime_and_explicit_opt_in(monkeypatch):
    monkeypatch.delenv("VOXFORGE_ALLOW_INDICF5_REMOTE_CODE", raising=False)
    monkeypatch.setattr(
        sidecar,
        "_module_available",
        lambda name: name in sidecar._INDICF5_RUNTIME_MODULES,
    )
    available = sidecar._available_backends()
    assert available["indicf5"] is False
    assert available["f5tts"] is False

    monkeypatch.setenv("VOXFORGE_ALLOW_INDICF5_REMOTE_CODE", "1")
    available = sidecar._available_backends()
    assert available["indicf5"] is True
    # Legacy f5tts still requires the optional f5_tts package.
    assert available["f5tts"] is False


def test_indicf5_env_gate_sets_load_error_without_resolving_or_loading(monkeypatch):
    monkeypatch.delenv("VOXFORGE_ALLOW_INDICF5_REMOTE_CODE", raising=False)
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", None)
    monkeypatch.setattr(
        sidecar,
        "_resolve_indicf5_files",
        lambda _repo: (_ for _ in ()).throw(AssertionError("must not resolve files")),
    )
    monkeypatch.setattr(
        sidecar,
        "_get_indicf5_runtime_defs",
        lambda: (_ for _ in ()).throw(AssertionError("must not import torch runtime")),
    )
    assert sidecar._load_indicf5("cpu") is False
    assert "disabled by default" in (sidecar._LOAD_ERROR or "")
    assert "VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1" in (sidecar._LOAD_ERROR or "")


def test_indicf5_refuses_unpinned_nondefault_repo_before_any_hf_resolution(monkeypatch):
    monkeypatch.delenv("INDICF5_REVISION", raising=False)
    monkeypatch.setenv("VOXFORGE_ALLOW_INDICF5_REMOTE_CODE", "1")
    monkeypatch.setattr(sidecar, "_module_available", lambda _name: True)
    monkeypatch.setattr(
        sidecar,
        "_resolve_pinned_hf_file",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("no HF lookup")),
    )
    monkeypatch.setattr(
        sidecar,
        "_resolve_indicf5_vocos_files",
        lambda: (_ for _ in ()).throw(AssertionError("no Vocos lookup")),
    )
    monkeypatch.setattr(
        sidecar,
        "_get_indicf5_runtime_defs",
        lambda: (_ for _ in ()).throw(AssertionError("no runtime import")),
    )
    monkeypatch.setenv("INDICF5_MODEL", "unverified/Other-IndicF5")
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", None)
    monkeypatch.setattr(sidecar, "_tts_model", None)
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", None)

    with pytest.raises(RuntimeError, match="Refusing to load unpinned IndicF5 repo"):
        sidecar._resolve_indicf5_files("unverified/Other-IndicF5")

    assert sidecar._load_indicf5("cpu") is False
    assert "Refusing to load unpinned IndicF5 repo" in (sidecar._LOAD_ERROR or "")


def test_indicf5_local_model_validates_data_files_before_vocos_resolution(monkeypatch, tmp_path):
    monkeypatch.setattr(
        sidecar,
        "_resolve_indicf5_vocos_files",
        lambda: (_ for _ in ()).throw(AssertionError("must not resolve Vocos")),
    )
    with pytest.raises(FileNotFoundError, match="missing config.json"):
        sidecar._resolve_indicf5_files(str(tmp_path))


def test_indicf5_default_repo_pins_revision_and_verifies_digests(monkeypatch, tmp_path):
    config_path = tmp_path / "config.json"
    config_path.write_text(json.dumps({"vocab_path": "checkpoints/vocab.txt"}), encoding="utf-8")
    vocab_path = tmp_path / "vocab.txt"
    vocab_path.write_text(" ", encoding="utf-8")
    weights_path = tmp_path / "model.safetensors"
    weights_path.write_bytes(b"weights")
    monkeypatch.delenv("INDICF5_REVISION", raising=False)
    monkeypatch.setattr(sidecar, "_resolve_indicf5_vocos_files", lambda: ("vocos.yaml", "vocos.bin"))

    calls = []

    def fake_resolve(repo_id, filename, revision, expected_sha256=None):
        calls.append((repo_id, filename, revision, expected_sha256))
        return {
            "config.json": str(config_path),
            "checkpoints/vocab.txt": str(vocab_path),
            "model.safetensors": str(weights_path),
        }[filename]

    monkeypatch.setattr(sidecar, "_resolve_pinned_hf_file", fake_resolve)
    cfg, config, vocab, weights, vocos_config, vocos_weights = sidecar._resolve_indicf5_files(
        sidecar.DEFAULT_INDICF5_MODEL
    )
    assert cfg["vocab_path"] == "checkpoints/vocab.txt"
    assert (config, vocab, weights, vocos_config, vocos_weights) == (
        str(config_path),
        str(vocab_path),
        str(weights_path),
        "vocos.yaml",
        "vocos.bin",
    )
    assert calls == [
        (
            sidecar.DEFAULT_INDICF5_MODEL,
            "config.json",
            sidecar.PINNED_INDICF5_REVISION,
            sidecar.INDICF5_CONFIG_SHA256,
        ),
        (
            sidecar.DEFAULT_INDICF5_MODEL,
            "checkpoints/vocab.txt",
            sidecar.PINNED_INDICF5_REVISION,
            sidecar.INDICF5_VOCAB_SHA256,
        ),
        (
            sidecar.DEFAULT_INDICF5_MODEL,
            "model.safetensors",
            sidecar.PINNED_INDICF5_REVISION,
            sidecar.INDICF5_WEIGHTS_SHA256,
        ),
    ]


def test_indicf5_pinned_cache_requires_digest_and_download_uses_explicit_revision(
    monkeypatch, tmp_path
):
    cache_root = tmp_path / "hub"
    monkeypatch.setattr(sidecar, "_hf_cache_roots", lambda: [cache_root])
    payload = b"pinned-file-bytes"
    digest = hashlib.sha256(payload).hexdigest()
    repo_dir = cache_root / "models--org--repo"
    exact = repo_dir / "snapshots" / "rev123" / "weights.bin"
    exact.parent.mkdir(parents=True)
    exact.write_bytes(payload)
    assert sidecar._find_cached_pinned_hf_file("org/repo", "weights.bin", "rev123", digest) == str(exact)

    wrong = repo_dir / "snapshots" / "rev999" / "weights.bin"
    wrong.parent.mkdir(parents=True)
    wrong.write_bytes(b"tampered")
    with pytest.raises(RuntimeError, match="SHA-256 mismatch for cached org/repo/weights.bin"):
        sidecar._find_cached_pinned_hf_file("org/repo", "weights.bin", "rev999", digest)

    main = repo_dir / "snapshots" / "main" / "weights.bin"
    main.parent.mkdir(parents=True)
    main.write_bytes(payload)
    assert sidecar._find_cached_pinned_hf_file("org/repo", "weights.bin", "otherrev", digest) == str(main)

    other_cache = tmp_path / "other"
    monkeypatch.setattr(sidecar, "_hf_cache_roots", lambda: [other_cache])
    download_calls = []
    downloaded = tmp_path / "downloaded.bin"

    download_payload = {"bytes": payload}

    def fake_download(**kwargs):
        download_calls.append(kwargs)
        downloaded.write_bytes(download_payload["bytes"])
        return str(downloaded)

    monkeypatch.setitem(
        sys.modules,
        "huggingface_hub",
        types.SimpleNamespace(hf_hub_download=fake_download),
    )
    resolved = sidecar._resolve_pinned_hf_file("org/repo", "weights.bin", "rev123", digest)
    assert resolved == str(downloaded)
    assert download_calls == [
        {"repo_id": "org/repo", "filename": "weights.bin", "revision": "rev123"}
    ]

    download_payload["bytes"] = b"wrong"
    with pytest.raises(RuntimeError, match="SHA-256 mismatch for downloaded org/repo/weights.bin"):
        sidecar._resolve_pinned_hf_file("org/repo", "weights.bin", "rev123", digest)


def test_indicf5_text_tokenizer_matches_upstream_ascii_spacing_and_quotes():
    assert "".join(sidecar._f5_text_to_char_list("Hello,world")) == "Hello, world"
    assert "".join(sidecar._f5_text_to_char_list("Dr.Smith")) == "Dr. Smith"
    assert "".join(sidecar._f5_text_to_char_list("can't")) == "can't"
    assert "".join(sidecar._f5_text_to_char_list("a;b")) == "a,b"
    assert "".join(sidecar._f5_text_to_char_list("“ok”")) == '"ok"'
    malayalam = "ഇന്ന് രാവിലെ മഴ പെയ്യുന്നുണ്ട്."
    assert sidecar._f5_text_to_char_list(malayalam) == list(malayalam)


def test_indicf5_runtime_call_normalizes_float32_and_auto_transcribes(monkeypatch, tmp_path):
    ref_wav = tmp_path / "ref.wav"
    ref_wav.write_bytes(_wav_bytes_from_f32(_make_tone(220.0, 0.5, 24000, amp=0.2)))
    asr_calls = []
    infer_calls = []

    def fake_auto_transcribe(path, language, duration):
        asr_calls.append((path, language, duration))
        return ("നമസ്കാരം", None)

    def fake_infer(ref_audio, ref_text, gen_text, model_obj, vocoder, speed, device):
        infer_calls.append((ref_audio, ref_text, gen_text, speed, device))
        return np.array([0.0, 0.02, -0.02, 0.01], dtype=np.float32), 24000, None

    runtime = sidecar._IndicF5Runtime(
        cfg={"remove_sil": False, "speed": 1.0},
        ema_model="ema",
        vocoder="vocoder",
        device="cpu",
        defs={"infer_process": fake_infer},
    )
    monkeypatch.setattr(sidecar, "auto_transcribe_reference", fake_auto_transcribe)
    monkeypatch.setitem(
        sys.modules,
        "torch",
        types.SimpleNamespace(inference_mode=lambda: contextlib.nullcontext()),
    )
    out = runtime("ഹലോ ലോകം", ref_audio_path=str(ref_wav), ref_text=None, speed=0.9)
    assert out.dtype == np.float32
    assert out.flags["C_CONTIGUOUS"]
    assert np.all(np.isfinite(out))
    assert float(np.max(np.abs(out))) <= 0.999
    assert abs(float(np.sqrt(np.mean(out.astype(np.float64) ** 2))) - sidecar.REF_TARGET_RMS) < 1e-4
    assert len(asr_calls) == 1 and asr_calls[0][0] == str(ref_wav)
    assert infer_calls == [(str(ref_wav), "നമസ്കാരം. ", "ഹലോ ലോകം", 0.9, "cpu")]

    with pytest.raises(ValueError, match="requires reference_audio"):
        runtime("text", ref_audio_path=None)
    with pytest.raises(FileNotFoundError, match="reference audio file not found"):
        runtime("text", ref_audio_path=str(tmp_path / "missing.wav"))


def test_indicf5_load_wires_inline_runtime_without_remote_code_or_f5_package(monkeypatch):
    monkeypatch.setenv("VOXFORGE_ALLOW_INDICF5_REMOTE_CODE", "1")
    monkeypatch.delenv("INDICF5_MODEL", raising=False)
    monkeypatch.setattr(sidecar, "_module_available", lambda _name: True)
    monkeypatch.setattr(sidecar, "_LOAD_ERROR", "old")
    monkeypatch.setattr(sidecar, "_tts_model", None)
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "ACTIVE_DEVICE", None)
    cfg = {"vocab_path": "checkpoints/vocab.txt"}
    monkeypatch.setattr(
        sidecar,
        "_resolve_indicf5_files",
        lambda repo: (cfg, "config.json", "vocab.txt", "model.safetensors", "vocos.yaml", "vocos.bin"),
    )
    built = {}

    def fake_build(cfg_arg, vocab_path, weights_path, vocos_weights_path, device):
        built.update(
            cfg=cfg_arg,
            vocab=vocab_path,
            weights=weights_path,
            vocos_weights=vocos_weights_path,
            device=device,
        )
        return types.SimpleNamespace(device="cpu")

    monkeypatch.setattr(
        sidecar,
        "_get_indicf5_runtime_defs",
        lambda: {"build_runtime": fake_build},
    )
    assert sidecar._load_indicf5("cuda") is True
    assert sidecar.ACTIVE_BACKEND == "indicf5"
    assert sidecar.ACTIVE_DEVICE == "cpu"
    assert sidecar._LOAD_ERROR is None
    assert sidecar._tts_model is not None
    assert built == {
        "cfg": cfg,
        "vocab": "vocab.txt",
        "weights": "model.safetensors",
        "vocos_weights": "vocos.bin",
        "device": "cuda",
    }


def test_reference_window_limits_are_backend_specific(monkeypatch):
    sr = 24000
    clip = _make_tone(280.0, 18.0, sr, amp=0.3)
    assert sidecar._reference_window_limits("indicf5") == (15.0, 15.0)
    assert sidecar._reference_window_limits("f5tts") == (15.0, 15.0)
    assert sidecar._reference_window_limits("omnivoice") == (20.0, 15.0)

    windowed, text = sidecar.prepare_reference_window(clip, sr, "full transcript", backend="indicf5")
    assert text is None
    assert windowed.size < clip.size
    assert windowed.size <= int(16.5 * sr)

    unchanged, kept_text = sidecar.prepare_reference_window(
        clip, sr, "full transcript", backend="omnivoice"
    )
    assert kept_text == "full transcript"
    assert unchanged.size == clip.size

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "indicf5")
    global_windowed, global_text = sidecar.prepare_reference_window(clip, sr, "full transcript")
    assert global_text is None
    assert global_windowed.size <= int(16.5 * sr)


def test_sidecar_http_server_disables_windows_dual_bind():
    assert sidecar.SidecarHTTPServer.allow_reuse_address is (os.name != "nt")
    s1 = sidecar.SidecarHTTPServer(("127.0.0.1", 0), sidecar.SidecarHandler)
    port = s1.server_address[1]
    try:
        with pytest.raises(OSError):
            s2 = sidecar.SidecarHTTPServer(("127.0.0.1", port), sidecar.SidecarHandler)
            s2.server_close()
    finally:
        s1.server_close()

    # Rebinding after close succeeds cleanly.
    s3 = sidecar.SidecarHTTPServer(("127.0.0.1", port), sidecar.SidecarHandler)
    s3.server_close()


def test_repair_corrupt_hf_snapshot_removes_only_empty_and_broken_entries(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    repo_dir = tmp_path / "models--k2-fsa--OmniVoice"
    blobs = repo_dir / "blobs"
    snap = repo_dir / "snapshots" / "rev123"
    blobs.mkdir(parents=True)
    snap.mkdir(parents=True)

    empty_blob = blobs / "empty_sha"
    empty_blob.write_bytes(b"")
    valid_blob = blobs / "valid_sha"
    valid_blob.write_bytes(b"ok-weights")

    empty_file_in_snap = snap / "model.safetensors"
    empty_file_in_snap.write_bytes(b"")
    valid_file_in_snap = snap / "config.json"
    valid_file_in_snap.write_bytes(b"{}")

    removed = sidecar._repair_corrupt_hf_snapshot("k2-fsa/OmniVoice")
    assert removed == 2
    assert not empty_blob.exists()
    assert not empty_file_in_snap.exists()
    assert valid_blob.exists()
    assert valid_file_in_snap.exists()
    assert sidecar._is_incomplete_weight_error(
        "Error no file named model.safetensors, or pytorch_model.bin, found in directory X"
    )


def test_hidden_subprocess_kwargs_matches_platform(monkeypatch):
    monkeypatch.setattr(sidecar.os, "name", "nt")
    kw = sidecar._hidden_subprocess_kwargs()
    assert kw.get("creationflags", 0) & 0x08000000
    monkeypatch.setattr(sidecar.os, "name", "posix")
    assert sidecar._hidden_subprocess_kwargs() == {}


def _make_winerror_448(path_str: str) -> OSError:
    err = OSError(22, "The path cannot be traversed because it contains an untrusted mount point", path_str)
    err.winerror = 448  # type: ignore[attr-defined]
    return err


def test_materialize_hf_snapshot_without_symlinks_resolves_winerror_448(
    tmp_path, monkeypatch
):
    hub_dir = tmp_path / "hf" / "hub"
    monkeypatch.setenv("HF_HUB_CACHE", str(hub_dir))
    repo_dir = hub_dir / "models--k2-fsa--OmniVoice"
    shared_blob = hub_dir / "blobs" / "21" / "real_weights_blob"
    shared_blob.parent.mkdir(parents=True)
    shared_blob.write_bytes(b"real-safetensors-data")

    repo_blob = repo_dir / "blobs" / "sha_link"
    repo_blob.parent.mkdir(parents=True)
    snap_dir = repo_dir / "snapshots" / "rev_abc"
    snap_dir.mkdir(parents=True)
    snap_weight = snap_dir / "model.safetensors"

    # Simulate chained relative symlinks without needing Windows symlink privilege in CI.
    fake_links = {
        os.path.normcase(os.path.abspath(str(snap_weight))): os.path.join("..", "..", "blobs", "sha_link"),
        os.path.normcase(os.path.abspath(str(repo_blob))): os.path.join("..", "..", "blobs", "21", "real_weights_blob"),
    }
    real_stat = os.stat
    real_islink = os.path.islink
    real_readlink = os.readlink

    def fake_islink(p):
        return os.path.normcase(os.path.abspath(str(p))) in fake_links or real_islink(p)

    def fake_readlink(p):
        key = os.path.normcase(os.path.abspath(str(p)))
        if key in fake_links:
            return fake_links[key]
        return real_readlink(p)

    def fake_stat(p, *args, **kwargs):
        key = os.path.normcase(os.path.abspath(str(p)))
        if key in fake_links:
            raise _make_winerror_448(str(p))
        return real_stat(p, *args, **kwargs)

    # Ensure os.walk sees snap_weight as a file entry.
    snap_weight.write_bytes(b"stub")
    monkeypatch.setattr(sidecar.os.path, "islink", fake_islink)
    monkeypatch.setattr(sidecar.os, "readlink", fake_readlink)
    monkeypatch.setattr(sidecar.os, "stat", fake_stat)

    resolved = sidecar._materialize_hf_snapshot_without_symlinks("k2-fsa/OmniVoice", "rev_abc")
    assert resolved is not None
    out_file = Path(resolved) / "model.safetensors"
    assert out_file.read_bytes() == b"real-safetensors-data"
    assert "voxforge_resolved" in resolved

    # _repair_corrupt_hf_snapshot must NOT delete symlinks blocked by WinError 448.
    removed = sidecar._repair_corrupt_hf_snapshot("k2-fsa/OmniVoice")
    assert removed == 0
    assert real_stat(snap_weight).st_size == len(b"stub")


def test_load_omnivoice_uses_materialized_dir_and_drops_revision(monkeypatch, tmp_path):
    calls = []
    local_dir = tmp_path / "voxforge_resolved" / "models--k2-fsa--OmniVoice" / "rev_abc"
    local_dir.mkdir(parents=True)

    class _FakeOmniVoice:
        @staticmethod
        def from_pretrained(model_path, **kwargs):
            calls.append((model_path, dict(kwargs)))
            if model_path == "k2-fsa/OmniVoice":
                raise OSError(
                    "Error no file named model.safetensors, or pytorch_model.bin, found in directory X"
                )
            return object()

    fake_omnivoice = types.SimpleNamespace(OmniVoice=_FakeOmniVoice)
    monkeypatch.setitem(sys.modules, "omnivoice", fake_omnivoice)
    monkeypatch.setitem(
        sys.modules,
        "torch",
        types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: False)),
    )
    monkeypatch.setattr(sidecar, "_is_local_model_path", lambda p: p == str(local_dir))
    seq = iter([None, str(local_dir)])
    monkeypatch.setattr(
        sidecar, "_materialize_hf_snapshot_without_symlinks", lambda *_a, **_kw: next(seq)
    )
    monkeypatch.setattr(sidecar, "_repair_corrupt_hf_snapshot", lambda _r: 0)
    monkeypatch.setenv("OMNIVOICE_CHECKPOINT", "k2-fsa/OmniVoice")

    assert sidecar._load_omnivoice("cpu", _allow_cpu_fallback=False) is True
    assert calls[0][0] == "k2-fsa/OmniVoice"
    assert "revision" in calls[0][1]
    assert calls[1][0] == str(local_dir)
    assert "revision" not in calls[1][1]
    assert sidecar._ACTIVE_MODEL_TAG.startswith("omnivoice:k2-fsa/OmniVoice:")


def test_resolve_downloaded_hf_path_materializes_blocked_symlink(tmp_path, monkeypatch):
    hub_dir = tmp_path / "hf" / "hub"
    monkeypatch.setenv("HF_HUB_CACHE", str(hub_dir))
    real_blob = hub_dir / "blobs" / "aa" / "real_tok"
    real_blob.parent.mkdir(parents=True)
    real_blob.write_bytes(b'{"ok":true}')

    snap_tok = hub_dir / "models--Systran--faster-whisper-base" / "snapshots" / "rev1" / "tokenizer.json"
    snap_tok.parent.mkdir(parents=True)
    snap_tok.write_bytes(b"stub")

    real_stat = os.stat
    real_islink = os.path.islink
    real_readlink = os.readlink
    target_key = os.path.normcase(os.path.abspath(str(snap_tok)))

    monkeypatch.setattr(
        sidecar.os.path,
        "islink",
        lambda p: os.path.normcase(os.path.abspath(str(p))) == target_key or real_islink(p),
    )
    monkeypatch.setattr(
        sidecar.os,
        "readlink",
        lambda p: str(real_blob)
        if os.path.normcase(os.path.abspath(str(p))) == target_key
        else real_readlink(p),
    )

    def fake_stat(p, *args, **kwargs):
        if os.path.normcase(os.path.abspath(str(p))) == target_key:
            raise _make_winerror_448(str(p))
        return real_stat(p, *args, **kwargs)

    monkeypatch.setattr(sidecar.os, "stat", fake_stat)
    resolved = sidecar._resolve_downloaded_hf_path(
        str(snap_tok), "Systran/faster-whisper-base", "rev1", "tokenizer.json"
    )
    assert "voxforge_resolved" in resolved
    assert Path(resolved).read_bytes() == b'{"ok":true}'


def test_secondary_hf_loaders_retry_with_symlink_free_dir(tmp_path, monkeypatch):
    # 1. Kokoro KModel switches to local config + model when snapshot is symlink-free
    kokoro_dir = tmp_path / "kokoro_resolved"
    kokoro_dir.mkdir()
    (kokoro_dir / "config.json").write_text("{}", encoding="utf-8")
    (kokoro_dir / "kokoro-v1_0.pth").write_bytes(b"weights")
    kokoro_calls = []

    class _FakeKModel:
        def __init__(self, repo_id=None, config=None, model=None):
            kokoro_calls.append({"repo_id": repo_id, "config": config, "model": model})

        def to(self, _dev):
            return self

        def eval(self):
            return self

    monkeypatch.setitem(sys.modules, "kokoro", types.SimpleNamespace(KModel=_FakeKModel))
    monkeypatch.setattr(
        sidecar,
        "_materialize_hf_snapshot_without_symlinks",
        lambda repo, _rev=None: str(kokoro_dir) if repo == "hexgrad/Kokoro-82M" else None,
    )
    eng = sidecar._KokoroEngine("cpu")
    eng._ensure_model()
    assert kokoro_calls == [
        {
            "repo_id": None,
            "config": str(kokoro_dir / "config.json"),
            "model": str(kokoro_dir / "kokoro-v1_0.pth"),
        }
    ]

    # 2. Chatterbox falls back to from_local on WinError 448
    cb_dir = tmp_path / "cb_resolved"
    cb_dir.mkdir()
    cb_calls = []

    class _FakeCB:
        @staticmethod
        def from_pretrained(device="cpu"):
            cb_calls.append(("from_pretrained", device))
            raise _make_winerror_448("cb")

        @staticmethod
        def from_local(path, device="cpu"):
            cb_calls.append(("from_local", path, device))
            return object()

    monkeypatch.setitem(
        sys.modules, "chatterbox.tts_turbo", types.SimpleNamespace(ChatterboxTurboTTS=_FakeCB)
    )
    monkeypatch.setattr(
        sidecar,
        "_materialize_hf_snapshot_without_symlinks",
        lambda repo, _rev=None: str(cb_dir) if "chatterbox" in repo else None,
    )
    assert sidecar._load_chatterbox("cpu") is True
    assert cb_calls == [("from_pretrained", "cpu"), ("from_local", str(cb_dir), "cpu")]

    # 3. KittenTTS and VoxCPM load from symlink-free snapshot without revision
    kit_dir = tmp_path / "kit_resolved"
    kit_dir.mkdir()
    kit_calls = []

    class _FakeKitten:
        def __init__(self, model_id, revision=None):
            kit_calls.append((model_id, revision))

    monkeypatch.setitem(sys.modules, "kittenml", types.SimpleNamespace(KittenTTS=_FakeKitten))
    monkeypatch.setattr(
        sidecar,
        "_materialize_hf_snapshot_without_symlinks",
        lambda repo, _rev=None: str(kit_dir) if "kitten" in repo.lower() else None,
    )
    monkeypatch.setattr(sidecar, "_is_local_model_path", lambda p: p == str(kit_dir))
    assert sidecar._load_kitten("cpu") is True
    assert kit_calls == [(str(kit_dir), None)]

    vox_dir = tmp_path / "vox_resolved"
    vox_dir.mkdir()
    vox_calls = []

    class _FakeVoxCPM:
        @staticmethod
        def from_pretrained(repo, **kwargs):
            vox_calls.append((repo, kwargs))
            return types.SimpleNamespace(tts_model=types.SimpleNamespace(device="cpu"))

    monkeypatch.setitem(sys.modules, "voxcpm", types.SimpleNamespace(VoxCPM=_FakeVoxCPM))
    monkeypatch.setattr(
        sidecar,
        "_materialize_hf_snapshot_without_symlinks",
        lambda repo, _rev=None: str(vox_dir) if "VoxCPM" in repo else None,
    )
    assert sidecar._load_voxcpm("cpu") is True
    assert vox_calls[0][0] == str(vox_dir)

    # 4. faster-whisper retries with symlink-free snapshot dir on WinError 448
    fw_dir = tmp_path / "fw_resolved"
    fw_dir.mkdir()
    fw_calls = []

    class _FakeWhisper:
        def __init__(self, target, device="cpu", compute_type="int8", local_files_only=False):
            fw_calls.append((target, local_files_only))
            if target == "base":
                raise _make_winerror_448("fw")

    monkeypatch.setitem(
        sys.modules, "faster_whisper", types.SimpleNamespace(WhisperModel=_FakeWhisper)
    )
    seq = iter([None, str(fw_dir)])
    monkeypatch.setattr(
        sidecar, "_materialize_hf_snapshot_without_symlinks", lambda *_a, **_kw: next(seq)
    )
    monkeypatch.setattr(sidecar, "_asr_model", None)
    monkeypatch.setattr(sidecar, "_asr_model_size", None)
    res = sidecar._load_whisper_asr("base", local_files_only=False)
    assert res is not None and res[0] == "faster_whisper"
    assert fw_calls == [("base", False), (str(fw_dir), True)]


def test_parse_omnivoice_segments_maps_native_tags_whisper_and_pauses():
    segs, warns = sidecar.parse_omnivoice_segments(
        "Hello [laugh] there [whisper] quiet secret [/whisper] [pause:350ms] "
        "[chuckle] [gasp] [cough] [clear throat] [B EY1 S] [sigh] end."
    )
    assert segs == [
        ("speech", "Hello[laughter] there", False),
        ("speech", "quiet secret", True),
        ("pause", 350, False),
        ("speech", "[laughter][breath] [B EY1 S][sigh] end.", False),
    ]
    assert any("chuckle" in w for w in warns)
    assert any("gasp" in w for w in warns)
    assert any("cough" in w for w in warns)
    assert any("clear throat" in w for w in warns)

    # Unclosed whisper runs to end of input; decimal seconds pause supported
    segs2, warns2 = sidecar.parse_omnivoice_segments(
        "Start [pause:1.2s] [whisper] whispered tail [breath]"
    )
    assert segs2 == [
        ("speech", "Start", False),
        ("pause", 1200, False),
        ("speech", "whispered tail[breath]", True),
    ]
    assert warns2 == []

    # Malayalam inline tag preserved intact (no leading space before native tag)
    ml_segs, ml_warns = sidecar.parse_omnivoice_segments(
        "പ്രഭാതവെയിലിൽ [laugh] അവൻ പറഞ്ഞു [sigh]"
    )
    assert ml_segs == [
        ("speech", "പ്രഭാതവെയിലിൽ[laughter] അവൻ പറഞ്ഞു[sigh]", False),
    ]
    assert ml_warns == []

    # Fallback duration strips bracket text and adds light allowance for native tags
    d_plain = sidecar._estimate_omnivoice_fallback_duration("Hello world", "en-US", 1.0)
    d_tagged = sidecar._estimate_omnivoice_fallback_duration("Hello [laughter] world", "en-US", 1.0)
    assert d_tagged > d_plain
    d_only_tag = sidecar._estimate_omnivoice_fallback_duration("[sigh]", "en-US", 1.0)
    assert d_only_tag >= 1.2


def test_strip_paralinguistic_tags_for_tts_keeps_unknown_brackets():
    assert (
        sidecar.strip_paralinguistic_tags_for_tts("Hello [laugh] world [sigh]!")
        == "Hello world!"
    )
    assert (
        sidecar.strip_paralinguistic_tags_for_tts(
            "Wait [breath], listen [pause:200ms]."
        )
        == "Wait, listen."
    )
    assert (
        sidecar.strip_paralinguistic_tags_for_tts(
            "[whisper]secret[/whisper] [pause:250ms] now"
        )
        == "secret now"
    )
    # Unknown bracket tokens (pronunciation overrides etc.) are preserved.
    assert (
        sidecar.strip_paralinguistic_tags_for_tts("Say [route] [laugh] now")
        == "Say [route] now"
    )
    assert sidecar.strip_paralinguistic_tags_for_tts("[laugh] [sigh]") == ""
    assert sidecar.strip_paralinguistic_tags_for_tts("plain text") == "plain text"


def test_non_omnivoice_synthesize_rejects_tag_only_input(monkeypatch):
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "f5tts")
    with pytest.raises(ValueError, match="no speakable content"):
        sidecar.synthesize({"text": "[laugh] [sigh]", "mastering": False})


def test_omnivoice_synthesize_applies_whisper_instruct_and_pause_silence(monkeypatch):
    calls = []

    class _FakeOmni:
        sampling_rate = 24000

        def create_voice_clone_prompt(self, **_kw):
            return {"prompt": "fake"}

        def generate(self, text, **kwargs):
            calls.append((text, kwargs.get("instruct")))
            return [_make_tone(240.0, 0.25, 24000, amp=0.3)]

    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", "omnivoice")
    monkeypatch.setattr(sidecar, "_tts_model", _FakeOmni())
    monkeypatch.setattr(sidecar, "_PROMPT_CACHE", sidecar.VoiceClonePromptCache(max_entries=4))
    ref_b64 = base64.b64encode(_wav_bytes_from_f32(_make_tone(200.0, 0.5, 24000))).decode("ascii")
    wav_bytes, sr = sidecar.synthesize(
        {
            "text": "Hi [laugh] [whisper] secret [/whisper] [pause:250ms] bye",
            "reference_audio": ref_b64,
            "reference_transcript": "reference words",
            "language": "en-US",
            "instruct": "male",
            "mastering": False,
        }
    )
    assert sr == 24000
    assert wav_bytes[:4] == b"RIFF"
    assert calls == [
        ("Hi[laughter]", "male"),
        ("secret", "male, whisper"),
        ("bye", "male"),
    ]
    # Check total duration includes the 250ms silence pause + 3x 250ms tones
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        dur_s = wf.getnframes() / wf.getframerate()
    assert dur_s >= 0.95
    assert sidecar._LAST_SYNTH_META["warnings"] == []


def test_sidecar_health_exposes_fnv1a_script_hash_and_whisper_contour():
    assert len(sidecar._SCRIPT_HASH) == 16
    assert int(sidecar._SCRIPT_HASH, 16) >= 0
    assert sidecar._health_payload()["script_hash"] == sidecar._SCRIPT_HASH

    tone = _make_tone(180.0, 0.5, 24000, amp=0.5)
    whispered = sidecar._apply_gentle_whisper_contour(tone, 24000)
    rms_before = float(sidecar.np.sqrt(sidecar.np.mean(tone * tone)))
    rms_after = float(sidecar.np.sqrt(sidecar.np.mean(whispered * whispered)))
    assert whispered.shape == tone.shape
    assert rms_after < rms_before * 0.65


def test_qwen3_tts_backend_load_and_synthesize(monkeypatch, tmp_path):
    q_dir = tmp_path / "qwen3_resolved"
    q_dir.mkdir()
    load_calls = []
    gen_calls = []

    class _FakeQwen3Model:
        @staticmethod
        def from_pretrained(repo, **kwargs):
            load_calls.append((repo, kwargs))
            return _FakeQwen3Model()

        def generate_voice_clone(self, *, text, language, ref_audio, ref_text):
            gen_calls.append((text, language, bool(ref_audio), ref_text))
            return ([_make_tone(220.0, 0.35, 24000, amp=0.4)], 24000)

    fake_torch = types.SimpleNamespace(
        bfloat16="bf16",
        float16="fp16",
        float32="fp32",
        inference_mode=lambda: contextlib.nullcontext(),
        cuda=types.SimpleNamespace(is_available=lambda: False, is_bf16_supported=lambda: False),
    )
    monkeypatch.setitem(sys.modules, "qwen_tts", types.SimpleNamespace(Qwen3TTSModel=_FakeQwen3Model))
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setattr(
        sidecar,
        "_materialize_hf_snapshot_without_symlinks",
        lambda repo, _rev=None: str(q_dir) if "Qwen3-TTS" in repo else None,
    )
    monkeypatch.setattr(sidecar, "ACTIVE_BACKEND", None)
    monkeypatch.setattr(sidecar, "_tts_model", None)
    assert sidecar._load_qwen3_tts("cpu") is True
    assert sidecar.ACTIVE_BACKEND == "qwen3_tts"
    assert sidecar._is_cloning_capable("qwen3_tts") is True
    assert load_calls[0][0] == str(q_dir)

    # Create a real short WAV reference clip
    ref_wav_path = tmp_path / "ref.wav"
    ref_bytes = sidecar.encode_wav(_make_tone(180.0, 2.0, 24000, amp=0.4), sample_rate=24000, bit_depth=16)
    ref_wav_path.write_bytes(ref_bytes)

    wav_bytes, sr = sidecar.synthesize(
        {
            "text": "Hello from Qwen3-TTS.",
            "language": "ml-IN",
            "reference_audio": base64.b64encode(ref_bytes).decode("ascii"),
            "reference_transcript": "Sample speaker line.",
            "speed": 1.25,
            "instruct": "whisper",
            "mastering": False,
        }
    )
    assert sr == 24000
    assert wav_bytes[:4] == b"RIFF"
    assert gen_calls == [("Hello from Qwen3-TTS.", "Auto", True, "Sample speaker line.")]
    warnings = " | ".join(sidecar._LAST_SYNTH_META["warnings"])
    assert "speed control" in warnings
    assert "instruct prompts" in warnings
    assert "outside Qwen3-TTS Base's 10 core languages" in warnings

    assert sidecar._resolve_qwen3_tts_language("en-US") == "English"
    assert sidecar._resolve_qwen3_tts_language("zh-CN") == "Chinese"
    assert sidecar._resolve_qwen3_tts_language("ml-IN") is None



def test_bake_matches_direct_pocket_encode(monkeypatch, tmp_path):
    """The /bake state must match a normal Pocket encode of the normalized ref."""
    state_payload = b"direct-encode-state-bytes"
    calls = {}
    config_path, weights_path, tokenizer_path = _install_fake_pocket_bake(
        monkeypatch, tmp_path, calls, state_payload
    )
    monkeypatch.delenv("VOXFORGE_SIDECAR_TOKEN", raising=False)
    ref_wav = _wav_bytes_from_f32(_make_tone(330.0, 0.3, 48000, amp=0.2))
    ref_b64 = base64.b64encode(ref_wav).decode("ascii")
    handler = _bake_post_handler(
        {
            "reference_audio": ref_b64,
            "config_path": str(config_path),
            "weights_path": str(weights_path),
            "tokenizer_path": str(tokenizer_path),
        }
    )
    handler.do_POST()
    code, data = handler.recorded
    assert code == 200, data

    normalized_wav = base64.b64decode(data["normalized_reference_base64"])
    assert len(normalized_wav) == data["normalized_reference_bytes"]
    assert hashlib.sha256(normalized_wav).hexdigest() == data["reference_sha256"]

    # Receiver-equivalent direct encode path: load pinned model, write the
    # normalized reference as ref.wav, encode, export state.
    from pocket_tts import TTSModel, export_model_state

    model = TTSModel.load_model(config=calls["config_path"], quantize=False)
    direct_dir = tmp_path / "direct-encode"
    direct_dir.mkdir()
    direct_ref = direct_dir / "ref.wav"
    direct_ref.write_bytes(normalized_wav)
    direct_state = model.get_state_for_audio_prompt(str(direct_ref), truncate=False)
    direct_state_path = direct_dir / "state.safetensors"
    export_model_state(direct_state, str(direct_state_path))
    assert direct_state_path.read_bytes() == base64.b64decode(data["state_base64"])
    assert hashlib.sha256(direct_state_path.read_bytes()).hexdigest() == data["state_sha256"]

    config_dir = sidecar._POCKET_BAKE_CONFIG_DIR
    if config_dir:
        sidecar.shutil.rmtree(config_dir, ignore_errors=True)
