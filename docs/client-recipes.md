# Client Recipes

Copy-paste starting points for the local daemon. Every example targets
`http://localhost:8080` and needs no API key — VoxForge is unauthenticated on
`localhost` unless you put a reverse proxy in front of it. If you do expose it,
read [Deployment notes](#deployment-notes) first.

Start the daemon once:

```bash
voxforge serve --port 8080
```

Then pick a voice from `GET /v1/voices` (`af_heart`, `en-US-AriaNeural`,
`en_US-lessac-medium`, a cloned profile id, …) and a `model` from
`GET /v1/models` (`kokoro`, `edge-tts`, `piper-tts`, `qwen3-tts`,
`openai-router` — display name for `qwen3-tts` is VoxForge Studio Engine). The `model` and `voice` fields must agree — sending
`model: piper-tts` with a Kokoro voice returns a 400.

---

## cURL

```bash
curl -sS http://localhost:8080/v1/audio/speech \
  -H "Content-Type: application/json" \
  -d '{
    "model": "piper-tts",
    "voice": "en_US-lessac-medium",
    "input": "The catalogue pinned every checksum before this line was rendered.",
    "response_format": "wav"
  }' \
  --output speech.wav
```

Write the request body to a file (`--data-binary @req.json`) on Windows shells;
inline JSON quoting breaks under `cmd.exe` and older PowerShell.

## Python — `requests`

```python
import pathlib

import requests

payload = {
    "model": "piper-tts",
    "voice": "en_US-lessac-medium",
    "input": "Rendered offline by the native Piper runtime.",
    "response_format": "wav",
}

response = requests.post(
    "http://localhost:8080/v1/audio/speech",
    json=payload,
    timeout=120,
)
response.raise_for_status()  # a 4xx/5xx body is a JSON Problem Details document
pathlib.Path("speech.wav").write_bytes(response.content)
```

Error bodies are RFC 7807 JSON, so `response.json()` on a failure gives you
`title`, `detail`, and `instance` — log them instead of discarding the body.

## Python — official `openai` SDK

VoxForge implements the OpenAI audio-shape endpoints, so the official client
works with `base_url` pointed at the daemon and any placeholder key.

```python
from pathlib import Path

from openai import OpenAI

client = OpenAI(base_url="http://localhost:8080/v1", api_key="voxforge-local")

with client.audio.speech.with_streaming_response.create(
    model="piper-tts",
    voice="en_US-lessac-medium",
    input="Streamed chunk by chunk through the OpenAI-compatible route.",
    response_format="wav",
) as response:
    response.stream_to_file(Path("speech-openai.wav"))
```

`client.audio.transcriptions.create(file=..., model="whisper-1")` maps onto
`POST /v1/audio/transcriptions` when the Whisper sidecar or a bundled ASR model
is installed.

Engines that need a separate process answer `424 runtime-not-installed` rather
than falling back silently — a Kokoro voice, for example, needs the Kokoro
inference server on `:8880`. Pick a voice whose engine is actually up, or check
`GET /health/ready` first.

## Node / TypeScript — `fetch`

```ts
import { writeFile } from "node:fs/promises";

const response = await fetch("http://localhost:8080/v1/audio/speech", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "piper-tts",
    voice: "en_US-lessac-medium",
    input: "Typed in TypeScript, rendered by Rust.",
    response_format: "wav",
  }),
});

if (!response.ok) {
  // Problem Details, not an empty stream — surface it.
  throw new Error(`speech failed: ${response.status} ${await response.text()}`);
}

await writeFile("speech.wav", Buffer.from(await response.arrayBuffer()));
```

## Streaming over HTTP

`POST /v1/audio/speech/stream` takes the same body but always answers
`content-type: audio/pcm` — it forwards raw 16-bit little-endian PCM slices as
the engine emits them, so the `response_format` field does not apply:

```bash
curl -sS -N http://localhost:8080/v1/audio/speech/stream \
  -H "Content-Type: application/json" \
  --data-binary @req.json \
  --output speech.pcm

# Wrap the raw PCM in a container before handing it to a player
ffmpeg -f s16le -ar 22050 -ac 1 -i speech.pcm speech.wav
```

Sample rate and channel count come from the voice (`sample_rate_hz` on
`GET /v1/voices`), not from the request. Read them before converting.

## WebSocket

`GET /v1/audio/speech/ws` accepts a JSON request frame and replies with binary
audio frames followed by a JSON completion frame. See
[API Reference § WebSocket](api.md#get-v1audiospeechws) for the frame contract.

## Auto-clean a reference clip (non-destructive)

`POST /v1/voices/clean` returns a cleaned copy (80 Hz high-pass, silence trim,
bounded peak normalization) and metrics; the original is untouched.

```python
import base64
import pathlib

import requests

raw = base64.b64encode(pathlib.Path("reference.wav").read_bytes()).decode()
res = requests.post(
    "http://localhost:8080/v1/voices/clean",
    json={"audio_base64": raw, "high_pass_hz": 80, "target_peak_dbfs": -1.0},
    timeout=120,
)
res.raise_for_status()
clean = res.json()  # original_preserved, changes, trimmed_seconds, gain_db, ...
assert clean["original_preserved"] is True
import json
print(json.dumps({k: clean[k] for k in ("changes", "trimmed_seconds", "gain_db")}, indent=2))
pathlib.Path("reference-clean.wav").write_bytes(base64.b64decode(clean["audio_base64"]))
```

In the Voice Lab clone dialog, Auto-Clean shows a preview with before/after
audio and metrics. **Apply** switches the reference to the cleaned clip; the
original bytes stay in memory so **Restore original** rewinds byte-for-byte.

## Batch render a script to ZIP + SRT

`POST /v1/audio/batch` turns lines (plain text, or JSON/CSV parsed by your
client) into `audio/NNN-<slug>.wav` files, `captions.srt`, and a
`manifest.json` with SHA-256 digests.

```python
import requests

res = requests.post(
    "http://localhost:8080/v1/audio/batch",
    json={
        "default_voice": "en-US-AriaNeural",
        "gap_ms": 150,
        "zip_name": "scene-batch",
        "lines": [
            {"id": "scene-01", "text": "The harbor fog lifted before dawn."},
            {"id": "scene-02", "voice": "en-US-GuyNeural", "text": "By noon, the bells were ringing."},
        ],
    },
    timeout=300,
)
res.raise_for_status()
print("zip sha256:", res.headers.get("x-voxforge-zip-sha256"))
print("lines:", res.headers.get("x-voxforge-batch-lines"))
open("scene-batch.zip", "wb").write(res.content)
```

In the Voice Lab, **Tools → Batch Render (ZIP + SRT)** accepts plain text,
CSV/TSV (columns like `id,voice,text`), or an uploaded script file, previews
the parsed lines, downloads the ZIP, and displays the SHA-256. Edge-TTS lines
require acknowledging the cloud-relay disclosure first. The Timeline
**Insert Line** field autocompletes paralinguistic tags such as `[laugh]`,
`[sigh]`, `[pause:350ms]`, and `[whisper]…[/whisper]` when you type `[`
(Tab or click inserts, Escape dismisses).

## MCP (for agents)

The same server exposes the 19-tool MCP surface. stdio for a local agent:

```json
{
  "mcpServers": {
    "voxforge": {
      "command": "voxforge",
      "args": ["mcp"]
    }
  }
}
```

HTTP for a remote agent (`POST http://localhost:8080/mcp`, JSON-RPC 2.0). The
tool list and arguments are in [MCP Server](mcp.md); a ready-made agent skill
lives in [`skills/voxforge/SKILL.md`](../skills/voxforge/SKILL.md).

## Recipes that usually bite

| Symptom | Cause | Fix |
| --- | --- | --- |
| `400` "voice not found" | `model` and `voice` belong to different engines | Pair `piper-tts` with `en_US-*`, `kokoro` with `af_*`/`am_*`, `edge-tts` with `xx-XX-*Neural` |
| `500` "Piper runtime is not installed" | weights installed but no native `piper` binary | `POST /v1/system/runtimes/install-native` with `{"target":"piper"}` |
| `424` "runtime not active" | the voice's engine runs separately (Kokoro ↔ `:8880`, Whisper ↔ `:9000`) | Start that runtime, or choose an engine that is up (`GET /health/ready`) |
| Empty audio file | shell mangled the JSON body | Send the body from a file, or use a client library |
| First call is slow, later calls are instant | in-process LRU audio cache | Expected; identical text + voice + params returns from cache |
| `422` on a long script | 50,000 character cap per request | Split into paragraphs or use `/v1/pipeline/execute` |

## Deployment notes

The daemon has no built-in auth. Bind it to `127.0.0.1` (the default) when it is
local, or put it behind a reverse proxy that terminates TLS and enforces auth
before forwarding to `/v1/*`. Do not expose port 8080 to the public internet
directly: synthesis is CPU/GPU-bound and an open endpoint is an easy way to
saturate a machine.
