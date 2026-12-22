# Audio API Reference

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/audio/speech` | OpenAI-compatible TTS synthesis (`wav`, `mp3`, `opus`, `aac`, `flac`, `pcm`). |
| `POST` | `/v1/audio/speech/stream` | Real-time HTTP chunked raw 16-bit PCM streaming. |
| `GET` | `/v1/audio/speech/ws` | Full-duplex WebSocket PCM streaming synthesis. |
| `POST` | `/v1/audio/transcriptions` | ASR speech-to-text transcription (Whisper). |
| `GET` | `/v1/asr/engines` | List available ASR engines. |
| `POST` | `/v1/audio/check` | Check audio signal quality / diagnostics. |
| `POST` | `/v1/audio/speech-to-speech` | Neural voice conversion (speech-to-speech). |
| `POST` | `/v1/audio/voice-conversion` | Alias for `/v1/audio/speech-to-speech`. |
| `GET` | `/v1/telephony/twilio/stream` | Twilio Media Streams WebSocket gateway. |

See [Call Local Speech](../call-local-speech.md) for copy-paste examples and [docs/api.md](../api.md) for full request/response schemas.
