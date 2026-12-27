# Audio API Reference

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/audio/speech` | OpenAI-compatible TTS synthesis (`wav`, `mp3`, `opus`, `aac`, `flac`, `pcm`). |
| `POST` | `/v1/audio/speech/stream` | Real-time HTTP chunked raw 16-bit PCM streaming. |
| `GET` | `/v1/audio/speech/ws` | Full-duplex WebSocket PCM streaming synthesis. |
| `POST` | `/v1/audio/transcriptions` | ASR speech-to-text transcription (Whisper). |
| `GET` | `/v1/asr/engines` | List available ASR engines. |
| `POST` | `/v1/audio/check` | Check audio signal quality / diagnostics. |
| `POST` | `/v1/audio/batch` | Render a script of lines to a ZIP of 24 kHz WAVs, `captions.srt`, and `manifest.json`. |
| `POST` | `/v1/audio/speech-to-speech` | Neural voice conversion (speech-to-speech). |
| `POST` | `/v1/audio/voice-conversion` | Alias for `/v1/audio/speech-to-speech`. |
| `GET` | `/v1/telephony/twilio/stream` | Twilio Media Streams stub (returns `501` — media pipeline not wired yet). |

See [Call Local Speech](../call-local-speech.md) for copy-paste examples and [docs/api.md](../api.md) for full request/response schemas.

## Speech-to-Speech (Voice Changer)

`POST /v1/audio/speech-to-speech` (alias `/v1/audio/voice-conversion`) transcribes
source speech with ASR, then re-synthesizes the transcript in the target voice.
Content and language carry over; original pauses, breaths, and cadence are not
preserved. `preserve_tempo: true` estimates a playback speed from the source
duration (word/syllable units divided by source length) and clamps it; it does
not perform duration-preserving voice conversion.

- **Input audio** (`audio_base64`, ≤32 MB): WAV (16/24/32-bit PCM or 32-bit float),
  MP3, OGG/Vorbis, FLAC, M4A/AAC/ALAC, or legacy raw 16-bit little-endian PCM
  (16 kHz). WebM/Opus is rejected with `400 invalid-audio-input`; the Studio Voice
  Changer decodes microphone recordings (WebM/Opus) and uploaded files in the
  browser and sends normalized WAV.
- **ASR**: the local neural sidecar `/transcribe` is tried first when no explicit
  `asr_model` is given. Otherwise the ASR registry engine runs (`whisper-base` by
  default; it fails closed with `500 transcription-failure` when neither the
  sidecar nor a Whisper endpoint/weights are available). `asr_model` selects a
  specific registered engine (for example `mock-asr` for plumbing tests).
- **Output**: always RIFF WAV (`response_format` must be `wav`, otherwise `406`);
  headers include `x-voxforge-target-voice`, `x-voxforge-language`,
  `x-voxforge-source-duration-sec`, and `x-voxforge-backend`.
- **UI**: Voice Lab → Voice changer records/uploads source audio, normalizes it to
  WAV, converts into the selected voice (with the same Edge-TTS cloud disclosure
  gate when targeting an Edge voice), saves the result to Takes, and exposes
  playback/download in the transport deck.

## Batch Render (ZIP + SRT)

`POST /v1/audio/batch` synthesizes an ordered list of script lines using the
same speaker / cloned-profile path as `/v1/audio/dub` and returns a single
uncompressed (stored) ZIP archive.

### Request

| Field | Type | Default | Notes |
|---|---|---|---|
| `lines` | array | required | 1–200 lines. Each line has `text` plus optional `id`, `voice`, `speaker`, `speed`, `pitch`, `language`, `instruct`, `seed`. |
| `default_voice` | string | — | Used when a line omits `voice`/`speaker`. |
| `gap_ms` | integer | `150` | Gap between cues in the generated SRT, capped at `60000`. Individual WAVs stay tight. |
| `include_srt` | boolean | `true` | Include `captions.srt`. |
| `zip_name` | string | `voxforge-batch` | Sanitized archive stem; `.zip` enforced. |

Limits: 10,000 characters per line and 200,000 characters total (counted as
Unicode characters, so non-Latin scripts are not rejected by byte size). Total
rendered audio is capped at 20 minutes.

### Response

`200 OK`, `content-type: application/zip`, body is the archive:

- `audio/NNN-<slug>.wav` — one 24 kHz, 16-bit, mono WAV per line. `NNN` is the
  1-based line index; the slug is lowercase ASCII derived from the line `id`
  (or `line-NNN`), with `line` fallback for non-Latin ids.
- `captions.srt` — sequential SRT cues using `gap_ms` (omitted when
  `include_srt: false`).
- `manifest.json` — `generated_at`, `sample_rate`, `gap_ms`, `line_count`,
  `total_duration_seconds`, `srt_included`, and per-line `id`, `voice`,
  `filename`, `text_chars`, `speed`, `pitch`, `language`, `duration_seconds`,
  `start_seconds`, `end_seconds`, `bytes`, `sha256`.

Response headers:

- `content-disposition: attachment; filename="<sanitized>.zip"`
- `x-voxforge-zip-sha256` — SHA-256 of the ZIP body.
- `x-voxforge-batch-lines` — number of rendered lines.

Validation failures return `400` RFC 7807 JSON (`empty-script`,
`script-too-long`, `empty-line`, `line-too-long`, `batch-too-large`,
`missing-speaker`, `invalid-parameter` for bad language codes); an output over
the 20-minute audio cap returns `413` (`batch-too-long`). Engines that are not
installed still return `424 runtime-not-installed` — no silent fallback.

In the Voice Lab **Tools → Batch Render (ZIP + SRT)** dialog you can paste
plain text, CSV/TSV (columns such as `id,voice,text`), or upload a script file;
the dialog previews parsed lines, renders, downloads the ZIP, and shows the
SHA-256. Edge-TTS targets are gated behind the same cloud-relay disclosure as
single-line synthesis.

```bash
curl -sS http://localhost:8080/v1/audio/batch \
  -H "Content-Type: application/json" \
  -d '{
    "default_voice": "en-US-AriaNeural",
    "zip_name": "scene-batch",
    "lines": [
      {"id": "scene-01", "text": "The harbor fog lifted before dawn."},
      {"id": "scene-02", "voice": "en-US-GuyNeural", "text": "By noon, the bells were ringing."}
    ]
  }' \
  -o scene-batch.zip
```
