# Call Local Speech

Complete examples for calling VoxForge's three speech synthesis modes: standard REST, HTTP chunked streaming, and full-duplex WebSocket.

---

## 1. Standard REST (`POST /v1/audio/speech`)

Best for short clips, audiobooks, batch pipelines, and downloads.

```bash
curl http://localhost:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{
    "model": "edge-tts",
    "voice": "en-US-AriaNeural",
    "input": "Studio-grade narration with loudness normalization.",
    "response_format": "wav",
    "speed": 1.0,
    "pitch": 0.0,
    "loudness_lufs": -14.0
  }' \
  --output speech.wav
```

Supported `response_format` values: `wav`, `mp3`, `opus`, `aac`, `flac`, `pcm`.

---

## 2. HTTP Chunked Streaming (`POST /v1/audio/speech/stream`)

Streams raw 16-bit little-endian PCM slices as they are synthesized, reducing time-to-first-byte (TTFB).

```bash
curl -N http://localhost:8080/v1/audio/speech/stream \
  -H "Content-Type: application/json" \
  -d '{
    "model": "edge-tts",
    "voice": "en-US-AriaNeural",
    "input": "Streaming low-latency PCM audio chunks over HTTP."
  }' \
  --output stream.pcm
```

---

## 3. WebSocket Full-Duplex (`GET /v1/audio/speech/ws`)

Connect to `ws://localhost:8080/v1/audio/speech/ws`, send a JSON synthesis frame, receive binary PCM frames, and wait for the `{"event":"done","total_samples":...}` control message.

```js
const ws = new WebSocket("ws://localhost:8080/v1/audio/speech/ws");

ws.onopen = () => {
  ws.send(JSON.stringify({
    model: "edge-tts",
    voice: "en-US-AriaNeural",
    input: "Streaming low-latency audio via WebSocket.",
    speed: 1.0,
  }));
};

ws.onmessage = (event) => {
  if (typeof event.data === "string") {
    const msg = JSON.parse(event.data);
    if (msg.event === "done") {
      console.log("Finished, total samples:", msg.total_samples);
      ws.close();
    }
  } else {
    // Binary 16-bit PCM chunk
    console.log("Received chunk:", event.data.byteLength, "bytes");
  }
};
```

See [Audio API Reference](./api-reference/audio.md) for full parameter schemas and ASR transcription endpoints.
