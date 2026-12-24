# Local API

VoxForge exposes a local **OpenAI-compatible audio API** on port `8080` by default (`http://localhost:8080`). No cloud account or API key is required for loopback usage.

---

## Base URL

| Surface | URL |
|---|---|
| REST API Base | `http://localhost:8080/v1` |
| OpenAPI 3.1 Spec | `http://localhost:8080/openapi.json` |
| Interactive Docs (Scalar) | `http://localhost:8080/docs` |
| MCP HTTP Endpoint | `http://localhost:8080/mcp` |
| WebSocket Speech Stream | `ws://localhost:8080/v1/audio/speech/ws` |
| Twilio Media Stream (stub) | `http://localhost:8080/v1/telephony/twilio/stream` (returns `501` — not wired yet) |
| Prometheus Metrics | `http://localhost:8080/metrics` |

---

## Drop-In OpenAI SDK

Point any OpenAI SDK client at `http://localhost:8080/v1`:

### Python
```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8080/v1",
    api_key="local",  # Replace with VOXFORGE_API_KEY if auth is enabled
)

response = client.audio.speech.create(
    model="edge-tts",
    voice="en-US-AriaNeural",
    input="Hello from VoxForge via the OpenAI Python SDK.",
)
response.stream_to_file("output.wav")
```

### TypeScript / Node.js
```ts
import OpenAI from "openai";
import fs from "node:fs";

const client = new OpenAI({
  baseURL: "http://localhost:8080/v1",
  apiKey: "local",
});

const audio = await client.audio.speech.create({
  model: "edge-tts",
  voice: "en-US-AriaNeural",
  input: "Hello from VoxForge via the OpenAI Node SDK.",
});

const buffer = Buffer.from(await audio.arrayBuffer());
fs.writeFileSync("output.wav", buffer);
```

---

## Security Default

Authentication is **disabled** when running without `--api-key` / `VOXFORGE_API_KEY` (intended for `127.0.0.1` loopback). Before binding to `0.0.0.0` or exposing over LAN/internet, always set an API key. See [Authentication & Security](./authentication.md).
