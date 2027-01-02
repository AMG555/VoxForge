# Voices & Cloning API Reference

## Voices & Personas
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/voices` | List available voices across engines. |
| `POST` | `/v1/voices/design` | Design a new synthetic voice persona. |
| `POST` | `/v1/voices/import` | Import a `.voxpersona` bundle. |
| `GET` | `/v1/voices/{id}/export` | Export a voice persona bundle. |
| `POST` | `/v1/voices/{id}/compose` | Synthesize speech in character using voice `{id}`. |

## Voice Cloning & Profiles
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/voices/profiles` | List persistent cloned voice profiles. |
| `POST` | `/v1/voices/clone` | Clone a voice from reference audio. |
| `POST` | `/v1/voices/fetch-url` | Fetch reference audio from a URL. |
| `POST` | `/v1/voices/assess` | Assess reference audio suitability for cloning. |
| `POST` | `/v1/voices/clean` | Preview a cleaned reference clip (rumble filter, silence trim, peak normalization). Non-destructive. |
| `POST` | `/v1/voices/verify` | Verify speaker identity match. |
| `GET` | `/v1/voices/profiles/{id}` | Fetch a cloned profile by ID. |
| `DELETE` | `/v1/voices/profiles/{id}` | Delete a cloned profile by ID. |
| `POST` | `/v1/voices/profiles/{id}/refine` | Refine a profile with an additional sample. |
| `GET` | `/v1/voices/profiles/{id}/export` | Export a cloned profile as a `.voxpersona` bundle. |
| `POST` | `/v1/voices/profiles/{id}/voxpack` | Bake and export a portable `.voxpack` (Pocket TTS Multilingual state + manifest). Requires the pinned model and neural sidecar; CPU-verified only. |
| `POST` | `/v1/voices/profiles/compare` | Compare two voice profiles. |
| `POST` | `/v1/voices/profiles/blend` | Blend multiple voice profiles. |

## Voice Identities
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/voice-identities` | List portable voice identities. |
| `POST` | `/v1/voice-identities` | Register a portable voice identity. |
| `GET` | `/v1/voice-identities/{id}` | Get a voice identity. |
| `DELETE` | `/v1/voice-identities/{id}` | Delete a voice identity. |

## Auto-Clean Reference Audio

`POST /v1/voices/clean` returns a cleaned copy of a reference clip for voice
cloning. It is **non-destructive**: it never writes a profile and never mutates
the submitted audio — the client decides whether to use the cleaned result.

### Request

| Field | Type | Default | Notes |
|---|---|---|---|
| `audio_base64` | string | required | Base64 (or `data:audio/...;base64,`) WAV/PCM clip, max 35 MB payload. |
| `high_pass_hz` | number | `80` | High-pass rumble cutoff, `0`–`200` Hz (`0` disables). |
| `trim_threshold_dbfs` | number | `-45` | Silence-trim threshold, `-70` to `-20` dBFS. |
| `padding_ms` | integer | `50` | Speech padding kept while trimming, capped at `500` ms. |
| `target_peak_dbfs` | number | `-1.0` | Peak normalization target, `-12.0` to `-0.1` dBFS. |

### Response

Returns `200` with:

- `audio_base64` — cleaned 16-bit mono WAV (source rate preserved).
- `sample_rate`, `original_metrics`, `cleaned_metrics` (`duration_seconds`,
  `peak_dbfs`, `rms_dbfs`, `snr_estimate_db`, `clipping_detected`, `is_silent`).
- `changes` — human-readable list of applied stages.
- `trimmed_seconds`, `gain_db` — silence removed and net normalization gain.
- `original_preserved` — always `true`.

Errors are RFC 7807 JSON: silent/muted clips return `400` (`silent-audio`),
invalid options return `400` (`invalid-parameter`), malformed audio returns
`400` (`invalid-audio`), payloads over the limit return `400`
(`payload-too-large`). Peak boost is capped at `+14 dB` so room tone is not
amplified into audible hiss.

In the Voice Lab clone dialog, Auto-Clean previews before/after metrics and
audio, applies the cleaned clip to the reference state, and keeps the original
bytes for one-click **Restore original** — the original file is never
overwritten.

```bash
curl -sS http://localhost:8080/v1/voices/clean \
  -H "Content-Type: application/json" \
  -d "{\"audio_base64\": \"$(base64 -w0 reference.wav)\"}" \
  > clean.json
```
