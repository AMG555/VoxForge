# VoxForge API Specification

**Version:** 0.14.31  
**OpenAPI Specification:** 3.1.0  
**Protocol:** HTTPS / WSS  
**Base URL:** `http://localhost:8080` (Default Local)

---

## 1. Authentication & Security

Token authentication is **opt-in**. When the server is started with an API key
(`--api-key` / `VOXFORGE_API_KEY`), every endpoint except `/health`, `/health/ready`,
`/metrics`, and the public documentation (`/docs`, `/openapi.json`) requires a token:

```http
Authorization: Bearer <api_key>
```

`x-api-key: <api_key>` is accepted as an alternative header. Query-string secrets
(`?api_key=` / `?token=`) are rejected. Tokens are compared with constant-time equality.

When no API key is configured (the default for a loopback-only server), authentication is
disabled and any client that can reach the port may call the API. Bind to a non-loopback
interface only together with an API key.

> There is no per-request permission scope system: a valid token grants access to the whole
> API surface.

---

## 2. Audio Speech Synthesis (OpenAI Drop-In)

### `POST /v1/audio/speech`

Synthesizes speech audio from text. Fully compliant with OpenAI Speech API specifications with extended VoxForge parameters.

#### Request Headers
```http
Content-Type: application/json
Authorization: Bearer <api_key>
```

#### Request Body
```json
{
  "model": "edge-tts",
  "input": "VoxForge is now operational with hardware-accelerated speech synthesis.",
  "voice": "en-US-AriaNeural",
  "response_format": "wav",
  "speed": 1.0,
  "pitch": 0.0,
  "loudness_lufs": -14.0
}
```

#### Parameters
| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `model` | `string` | Yes | - | Engine ID or model name (`edge-tts`, `kokoro-82m`, `piper`, `qwen3-tts`, or `auto`). |
| `input` | `string` | Yes | - | Raw text or SSML snippet (Max length: 50,000 characters). Text is pre-processed through the pronunciation normalizer. |
| `voice` | `string` | Yes | - | Voice identifier (e.g. `en-US-AriaNeural`, `en_US-heart`). |
| `response_format`| `string` | No | `wav` | Audio container: `wav`, `mp3`, `opus`, `aac`, `flac`, `pcm`. |
| `speed` | `number` | No | `1.0` | Speaking rate multiplier between `0.25` and `4.0`. |
| `pitch` | `number` | No | `0.0` | Pitch shift in semitones between `-50.0` and `+50.0` (engine-dependent; neural sidecar cloning clamps to `±24`). |
| `loudness_lufs` | `number` | No | `null`| Target EBU R128 integrated loudness (e.g., `-14.0` LUFS for podcasting). |
| `policy` | `object` | No | `null`| SLA routing policy. When set, `VoiceRouter` auto-selects the best engine. See §9. |

#### Response
- **Status:** `200 OK`
- **Content-Type:** `audio/wav` or `audio/pcm` (when `response_format: "pcm"`)
- **Headers:** `x-request-id`, `cache-control: no-cache`

---

### `POST /v1/audio/batch`

Renders an ordered script (1–200 lines) into a downloadable stored ZIP. Each
line uses the same engine/cloned-profile path as `/v1/audio/dub` and becomes a
24 kHz, 16-bit, mono WAV at `audio/NNN-<slug>.wav`. The archive also contains
`captions.srt` (unless `include_srt: false`) and `manifest.json` with per-line
SHA-256, duration, and timing.

#### Request Body
```json
{
  "default_voice": "en-US-AriaNeural",
  "gap_ms": 150,
  "include_srt": true,
  "zip_name": "scene-batch",
  "lines": [
    {"id": "scene-01", "text": "The harbor fog lifted before dawn."},
    {"id": "scene-02", "voice": "en-US-GuyNeural", "text": "By noon, the bells were ringing."}
  ]
}
```
Line fields: `text` (required), optional `id`, `voice`, `speaker`,
`speed`, `pitch`, `language` (BCP-47 or `AUTO`), `instruct`, `seed`. Limits:
10,000 characters per line, 200,000 total characters (Unicode code points),
and 20 minutes of rendered audio.

#### Response
- **Status:** `200 OK`
- **Content-Type:** `application/zip`
- **Headers:** `content-disposition: attachment; filename="<sanitized>.zip"`,
  `x-voxforge-zip-sha256`, `x-voxforge-batch-lines`
- **Validation errors:** `400` RFC 7807 (`empty-script`, `script-too-long`,
  `empty-line`, `line-too-long`, `batch-too-large`, `missing-speaker`,
  `invalid-parameter`); over-length rendered audio returns `413`
  (`batch-too-long`).

---

### `POST /v1/audio/speech/stream`

Streams audio chunks in real-time using HTTP Chunked Transfer Encoding. Cuts time-to-first-byte (TTFB) down to `< 50ms`.

#### Request Body
Same JSON payload as `POST /v1/audio/speech`.

#### Response
- **Status:** `200 OK`
- **Content-Type:** `audio/pcm`
- **Transfer-Encoding:** `chunked`
- **Body:** Continuous binary stream of raw 16-bit little-endian PCM sample slices as emitted by synthesis engine.

---

### `GET /v1/audio/speech/ws`

Full-duplex real-time WebSocket speech synthesis streaming endpoint.

#### Protocol Flow:
1. **Client connects**: `ws://localhost:8080/v1/audio/speech/ws`
2. **Client sends JSON request frame**:
```json
{
  "model": "edge-tts",
  "voice": "en-US-AriaNeural",
  "input": "Streaming low-latency audio via WebSocket connection.",
  "speed": 1.0
}
```
3. **Server streams binary audio frames**:
   - Multiple binary WebSocket messages containing 16-bit PCM audio chunks.
4. **Server sends completion message**:
```json
{
  "event": "done",
  "total_samples": 84960
}
```

---

## 3. Models & Voices Inventory

### `GET /v1/models`

Lists all available speech engines and models.

#### Response
```json
{
  "object": "list",
  "data": [
    {
      "id": "edge-tts",
      "object": "model",
      "created": 1700000000,
      "owned_by": "voxforge-cloud",
      "hardware_tier": "TIER_1_MINIMAL"
    },
    {
      "id": "kokoro-82m",
      "object": "model",
      "created": 1700000000,
      "owned_by": "voxforge-local",
      "hardware_tier": "TIER_3_PRO"
    },
    {
      "id": "piper",
      "object": "model",
      "created": 1700000000,
      "owned_by": "voxforge-local",
      "hardware_tier": "TIER_2_STANDARD"
    }
  ]
}
```

### `GET /v1/voices`

Returns a catalog of registered voices across all engines.

#### Query Parameters
- `language` (optional, e.g. `en-US`, `de-DE`)
- `gender` (optional, `male`, `female`, `neutral`)
- `engine` (optional, e.g. `kokoro-82m`)

#### Response
```json
{
  "voices": [
    {
      "id": "en-US-AriaNeural",
      "name": "Aria",
      "engine": "edge-tts",
      "language": "en-US",
      "gender": "female",
      "sample_rate_hz": 24000,
      "tags": ["conversational", "news", "clear"]
    },
    {
      "id": "en_US-heart",
      "name": "Heart",
      "engine": "kokoro-82m",
      "language": "en-US",
      "gender": "female",
      "sample_rate_hz": 24000,
      "tags": ["audiobook", "warm", "expressive"]
    }
  ]
}
```

---

## 4. Pipeline Execution API

### `POST /v1/pipeline/execute`

Executes an arbitrary DAG audio pipeline. If the pipeline UUID is not already in the server library, the validated definition is created there as a convenience side effect (a store failure is logged and does not fail the rendered response). Existing library entries are never overwritten by execution; use `POST /v1/pipelines` (or Canvas **Save**) to update a saved workflow.

#### Request Body
```json
{
  "pipeline": {
    "name": "Audiobook Chapter 1",
    "nodes": [
      {
        "id": "node-1",
        "name": "Script Input",
        "node_type": "text_input",
        "params": {
          "text": "The wind howled through the mountain pass. 'We must stop here,' said Sean."
        }
      },
      {
        "id": "node-2",
        "name": "Speaker Parser",
        "node_type": "speaker_parser",
        "params": {
          "rules": [
            { "speaker": "Sean", "regex": "'([^']*)' said Sean" }
          ]
        }
      },
      {
        "id": "node-3",
        "name": "Voice Assigner",
        "node_type": "voice_assigner",
        "params": {
          "default_voice": "en_US-heart",
          "speaker_map": {
            "Sean": "en-US-ChristopherNeural"
          }
        }
      },
      {
        "id": "node-4",
        "name": "Synthesizer",
        "node_type": "synthesizer",
        "params": {
          "format": "wav"
        }
      },
      {
        "id": "node-5",
        "name": "Audio Merge",
        "node_type": "audio_merge",
        "params": {
          "crossfade_ms": 100,
          "normalize_lufs": -14.0
        }
      }
    ],
    "edges": [
      { "id": "edge-1", "from_node": "node-1", "to_node": "node-2" },
      { "id": "edge-2", "from_node": "node-2", "to_node": "node-3" },
      { "id": "edge-3", "from_node": "node-3", "to_node": "node-4" },
      { "id": "edge-4", "from_node": "node-4", "to_node": "node-5" }
    ]
  },
  "input_text": "Optional dynamic text replacing the text_input script",
  "input_audio_base64": "Optional base64/hex WAV or raw 16-bit PCM for ASR/dubbing (32MB cap)",
  "background_audio_base64": "Optional base64/hex WAV or raw 16-bit PCM bed for AudioMux nodes",
  "background_audio_asset_id": "Optional temporary asset ID from POST /v1/pipeline/assets (mutually exclusive with background_audio_base64)"
}
```

#### Temporary Background Audio Assets

`POST /v1/pipeline/assets` accepts raw WAV or 16-bit PCM bytes (`Content-Type: application/octet-stream`, 20 MB cap) and returns `201 Created` with `{ "id": "<uuid>", "size_bytes": <n> }`. Pass that ID as `background_audio_asset_id` on `/v1/pipeline/execute` to avoid base64 inflation on large browser uploads. Assets are unguessable UUIDs stored under the active data directory, expire after one hour, and are pruned opportunistically on subsequent uploads. The existing `background_audio_base64` field remains supported; supplying both fields returns `400`.

#### Response
- **Status:** `200 OK`
- **Content-Type:** `audio/wav`
- **Body:** binary master WAV of the merged pipeline audio.
- **Header `x-voxforge-pipeline-telemetry`:** base64-encoded JSON `{ "total_ms": <u64>, "stages": [{ "node_id": "...", "latency_ms": <u64>, "output": { "text_chars", "segments", "speakers", "audio_segments", "audio_ms", "background_ms", "master_ms", "sample_rate" } }] }`.

#### Pipeline Library Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/v1/pipelines` | List saved pipelines, newest `updated_at` first: `{ "count", "pipelines": [...] }`. |
| `POST` | `/v1/pipelines` | Upsert a pipeline definition by UUID. Returns `201 Created` on insert, `200 OK` on update, and the normalized definition with server-owned timestamps. Validates non-empty name/nodes, unique node ids, length/tag/note limits, and DAG acyclicity (`400`/`422`). |
| `GET` | `/v1/pipelines/{id}` | Fetch one pipeline by UUID (`400` malformed, `404` missing). |
| `DELETE` | `/v1/pipelines/{id}` | Delete one pipeline (`204`, or `404` missing). |

Canvas metadata fields `category`, `tags`, and `sticky_notes` round-trip through the library.

---

## 5. WebSocket Real-Time Audio Streaming

### `GET /v1/audio/speech/ws`

Bi-directional WebSocket protocol for real-time conversational agents and chunked synthesis.

#### Connection Handshake
```
GET /v1/audio/speech/ws HTTP/1.1
Host: localhost:8080
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Version: 13
Authorization: Bearer <api_key>
```

#### Protocol Frames
Each client text frame is one speech request — the same JSON body accepted by
`POST /v1/audio/speech` (`model`, `input`, `voice`, optional `response_format`, `speed`,
`pitch`, `language`, `instruct`):

1. **Client sends a synthesis request (JSON)**:
```json
{
  "model": "edge-tts",
  "input": "Hello world, streaming audio in real-time.",
  "voice": "en-US-AriaNeural",
  "response_format": "pcm"
}
```
2. **Server streams audio chunks (Binary)**: raw little-endian PCM16 frames, delivered as
   they are synthesized.
3. **Server signals the end of the turn (JSON)**:
```json
{ "event": "done", "total_samples": 96000 }
```
4. **Errors** are reported as a JSON text frame — `{ "error": "..." }` — after which the
   socket stays open for the next request. A client may process many turns on one socket;
   pass `input` on every frame (there is no separate `config`/`flush` handshake).

---

## 6. Health & Telemetry

### `GET /health`
Returns quick liveness status:
```json
{
  "status": "healthy",
  "service": "voxforge",
  "version": "0.14.31",
  "neural_sidecar": { "running": false }
}
```

`neural_sidecar` is `{ "running": true, "url": "http://127.0.0.1:9000" }` when one of the
well-known sidecar ports answers a TCP probe within 200 ms.

### `GET /health/ready`
Inspects local engine readiness. Returns `503 Service Unavailable` when every registered
engine is unhealthy:
```json
{
  "status": "ready",
  "healthy_engines": 3,
  "total_engines": 3,
  "registered_engines": ["edge-tts", "kokoro-82m", "piper"],
  "engine_health": {
    "edge-tts": "healthy",
    "kokoro-82m": "healthy",
    "piper": "healthy"
  },
  "hardware_tier": "TIER_3_PRO",
  "arch": "x86_64",
  "os": "windows",
  "hardware_profile": {}
}
```

`status` is `ready` (all engines healthy), `degraded` (some unhealthy), or `unhealthy`
(none healthy). `engine_health` maps each engine id to `healthy`, `circuit_open`, or
`unreachable`.

### `GET /metrics`
Standard Prometheus text format (`text/plain; version=0.0.4; charset=utf-8`) output for Grafana, VictoriaMetrics, and Prometheus scrapers:

```prometheus
# HELP voxforge_active_requests Currently in-flight HTTP requests
# TYPE voxforge_active_requests gauge
voxforge_active_requests 0

# HELP voxforge_requests_total Total number of HTTP requests processed by endpoint and status
# TYPE voxforge_requests_total counter
voxforge_requests_total{endpoint="/v1/audio/speech",status="200"} 24

# HELP voxforge_synthesis_total Total number of completed speech syntheses
# TYPE voxforge_synthesis_total counter
voxforge_synthesis_total 18

# HELP voxforge_synthesis_duration_seconds_total Total duration in seconds spent synthesizing audio
# TYPE voxforge_synthesis_duration_seconds_total counter
voxforge_synthesis_duration_seconds_total 1.2940

# HELP voxforge_audio_samples_total Total 16-bit PCM audio samples generated
# TYPE voxforge_audio_samples_total counter
voxforge_audio_samples_total 169920

# HELP voxforge_cache_hits_total In-memory audio synthesis LRU cache hits
# TYPE voxforge_cache_hits_total counter
voxforge_cache_hits_total 6

# HELP voxforge_cache_misses_total In-memory audio synthesis LRU cache misses
# TYPE voxforge_cache_misses_total counter
voxforge_cache_misses_total 18
```

---

## 7. Headers & Error Format (RFC 7807)

### Distributed Tracing Header
- `x-request-id`: Clients may supply a correlation UUID or string; if omitted, the server generates a UUIDv4 and returns it in the response headers.

### Request Body & Payload Limits
- Maximum Request Body Size: `32 MB` (`DefaultBodyLimit::max(32 * 1024 * 1024)`).
- Maximum Text Input Length: `50,000` characters per request on the text-bearing routes (`/v1/audio/speech`, `/v1/pipeline/execute`, `/v1/audio/refine`, pronunciation). Requests exceeding 50k characters receive HTTP 422 Unprocessable Entity.

All non-2xx responses conform to RFC 7807 Problem Details:

```json
{
  "type": "https://www.voxforge.run.place/errors/input-too-large",
  "title": "Input Text Exceeds Limit",
  "status": 422,
  "detail": "The 'input' parameter cannot exceed 50,000 characters per request",
  "instance": "/v1/audio/speech"
}
```

---

## 8. Automated QA & Voice A/B Testing

### `POST /v1/qa/ab-test`

Executes multi-run statistical and acoustic quality benchmarks comparing two engine/voice/parameter variants side-by-side. Evaluates real-time factor (RTF), latency, dynamic range, RMS loudness, peak amplitude, and digital clipping samples.

#### Request Body
```json
{
  "scenario_name": "Studio vs Field Comparison",
  "text": "The atmospheric density on Kepler-452b enables acoustic wave amplification.",
  "variant_a_engine": "edge-tts",
  "variant_a_voice": "en-US-AriaNeural",
  "variant_a_speed": 1.0,
  "variant_b_engine": "mock-tts",
  "variant_b_voice": "mock-en-female",
  "variant_b_speed": 1.0,
  "iterations": 3
}
```

#### Parameters
| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `scenario_name` | `string` | No | `"A/B Voice Comparison"` | Human-readable scenario name |
| `text` | `string` | Yes | - | Prompt text synthesized across both variants |
| `variant_a_engine` | `string` | Yes | - | Engine ID for Variant A |
| `variant_a_voice` | `string` | Yes | - | Voice ID for Variant A |
| `variant_a_speed` | `number` | No | `1.0` | Playback speed multiplier for Variant A |
| `variant_b_engine` | `string` | Yes | - | Engine ID for Variant B |
| `variant_b_voice` | `string` | Yes | - | Voice ID for Variant B |
| `variant_b_speed` | `number` | No | `1.0` | Playback speed multiplier for Variant B |
| `iterations` | `number` | No | `3` | Number of benchmark runs averaged (clamped 1-10) |

#### Response (`200 OK`)
```json
{
  "scenario": "Studio vs Field Comparison",
  "variant_a": {
    "engine_id": "edge-tts",
    "voice_id": "en-US-AriaNeural",
    "speed": 1.0,
    "latency_ms": 142.5,
    "rtf": 0.08,
    "metrics": {
      "duration_seconds": 1.82,
      "sample_rate_hz": 24000,
      "channels": 1,
      "peak_amplitude": 0.76,
      "peak_dbfs": -2.38,
      "rms_dbfs": -16.42,
      "clipping_samples": 0
    },
    "audio_base64": "<base64_encoded_audio>"
  },
  "variant_b": {
    "engine_id": "mock-tts",
    "voice_id": "mock-en-female",
    "speed": 1.0,
    "latency_ms": 1.8,
    "rtf": 0.001,
    "metrics": {
      "duration_seconds": 1.80,
      "sample_rate_hz": 24000,
      "channels": 1,
      "peak_amplitude": 0.50,
      "peak_dbfs": -6.02,
      "rms_dbfs": -9.03,
      "clipping_samples": 0
    },
    "audio_base64": "<base64_encoded_audio>"
  },
  "latency_delta_ms": 140.7,
  "rtf_delta": 0.079,
  "loudness_delta_db": -7.39,
  "latency_winner": "Variant B",
  "loudness_winner": "Variant A",
  "recommended_variant": "Variant B"
}
```

---

## 9. SLA Policy-Based Routing (Phase 2A)

The `POST /v1/audio/speech` endpoint accepts an optional `policy` field.
When present, `VoiceRouter` selects the best-scoring registered engine automatically.

### Policy Object

```json
{
  "model": "auto",
  "input": "Quarterly earnings rose 18%.",
  "voice": "alloy",
  "policy": {
    "quality_min": 0.8,
    "latency_max_ms": 500,
    "cost_max_per_1k": 0.0,
    "language": "en-US",
    "style": "conversational",
    "fallback_chain": ["edge-tts", "mock-tts"]
  }
}
```

#### Policy Fields
| Field | Type | Description |
|---|---|---|
| `quality_min` | `number` | Minimum quality score (0.0–1.0). Engines below this are rejected. |
| `latency_max_ms` | `integer` | Maximum acceptable latency ceiling in milliseconds. |
| `cost_max_per_1k` | `number` | Cost ceiling in USD per 1,000 characters. Set `0.0` for free/local only. |
| `language` | `string` | BCP-47 language tag preference (e.g. `"en-US"`, `"hi-IN"`). |
| `style` | `string` | Voice style hint: `any`, `conversational`, `narration`, `news`, `assistant`. |
| `fallback_chain` | `string[]` | Ordered engine IDs to consider. Empty = auto-select from all registered. |

When no engine satisfies the policy, the endpoint returns `422 Unprocessable Entity`.

---

## 10. Pronunciation Dictionary (Phase 2C)

### `GET /v1/pronunciation/dictionary`

Returns all active pronunciation overrides.

**Response:**
```json
{
  "count": 2,
  "entries": [
    { "term": "SQL",  "replacement": "sequel", "note": "database query language" },
    { "term": "nginx", "replacement": "engine X" }
  ]
}
```

### `POST /v1/pronunciation/dictionary`

Add or update a pronunciation entry. Returns `201 Created` on insert, `200 OK` on update.

```json
{ "term": "VoxForge", "replacement": "Vox Forge", "note": "brand name" }
```

### `DELETE /v1/pronunciation/dictionary/{term}`

Remove a pronunciation entry. Returns `204 No Content`, or `404` if not found.

---

## 11. Engine Benchmarking (Phase 3A)

### `POST /v1/benchmark/run`

Triggers an asynchronous benchmark across all registered engines. Returns `202 Accepted` immediately. Results become available via `GET /v1/benchmark/results` when complete.

### `GET /v1/benchmark/results`

Returns stored benchmark scorecards, sorted by overall score descending.

```json
{
  "count": 1,
  "results": [
    {
      "engine_id": "edge-tts",
      "sentences_ok": 10,
      "sentences_failed": 0,
      "latency": { "p50_ms": 312, "p95_ms": 480, "max_ms": 620 },
      "throughput_sps": 2.4,
      "overall_score": 0.88,
      "run_at": "2026-09-11T08:00:00Z"
    }
  ]
}
```

---

## 12. Voice CI/CD Regression (Phase 3B)

### `GET /v1/voice-ci/profiles`

List all captured voice quality profiles.

### `POST /v1/voice-ci/profiles`

Capture a voice quality baseline by running the benchmark sentence suite against a specific engine/voice pair.

```json
{ "engine_id": "edge-tts", "voice_id": "en-US-AriaNeural" }
```

Returns `201 Created` with the stored `VoiceProfile` or `200 OK` on update.

### `POST /v1/voice-ci/compare`

Run the benchmark suite against a stored profile and report regressions.

```json
{
  "profile_id": "edge-tts:en-US-AriaNeural",
  "latency_threshold_pct": 20.0,
  "success_threshold": 1.0
}
```

**Response:**
```json
{
  "profile_id": "edge-tts:en-US-AriaNeural",
  "engine_id": "edge-tts",
  "voice_id": "en-US-AriaNeural",
  "passed": true,
  "current_latency_ms": 320,
  "baseline_latency_ms": 310,
  "latency_delta_pct": 3.2,
  "current_success_rate": 1.0,
  "baseline_success_rate": 1.0,
  "run_at": "2026-09-11T09:00:00Z"
}
```

`passed: false` is returned when latency increased beyond `latency_threshold_pct`
or `current_success_rate < success_threshold`.

---

## 13. Voice Identity Abstraction (Phase 2B)

Portable voice definitions decouple callers from vendor-specific voice identifiers. Voice identities map to preferred engines in priority order with automatic failover.

### `GET /v1/voice-identities`

Returns all registered portable voice identities.

```json
{
  "count": 2,
  "identities": [
    {
      "id": "default-female",
      "display_name": "Default Female Voice",
      "quality": "high",
      "style": "conversational",
      "accent": "en-US",
      "gender": "female",
      "engine_mappings": [
        { "engine_id": "edge-tts", "voice_id": "en-US-JennyNeural", "priority": 1 },
        { "engine_id": "mock-tts", "voice_id": "mock-en-female", "priority": 2 }
      ]
    }
  ]
}
```

### `POST /v1/voice-identities`

Register or update a portable voice identity. Returns `201 Created` on insert, `200 OK` on update.

### `GET /v1/voice-identities/{id}`

Fetch a single voice identity by ID.

### `DELETE /v1/voice-identities/{id}`

Remove a voice identity. Returns `204 No Content` on success, `404` if not found.

---

## 14. Distributed Workers (Phase 4)

Autonomous worker nodes can register with the coordinator pool to process distributed TTS synthesis jobs.

### `GET /v1/workers`

List all active cluster worker nodes.

```json
{
  "count": 1,
  "workers": [
    {
      "worker_id": "936da01f-9abd-4d9d-80c7-02af85c822a8",
      "hardware": { "arch": "x86_64", "assigned_tier": "TIER_4_ENTERPRISE" },
      "models": ["qwen3-tts", "kokoro"],
      "capacity": 8,
      "address": "http://10.0.0.12:8080",
      "status": "ready",
      "active_jobs": 0,
      "total_jobs_processed": 142
    }
  ]
}
```

### `POST /v1/workers/register`

Self-register a worker node. Returns `201 Created` or `200 OK`.

### `GET /v1/workers/{id}`

Fetch status, hardware profile, and current load for a single worker node.

### `DELETE /v1/workers/{id}`

Deregister a worker node from the cluster. Returns `204 No Content`.

### `POST /v1/workers/{id}/heartbeat`

Update worker liveness and timestamp. If worker was offline, restores status to `ready`.


---

## 15. Voice Cloning & Persistent Voice Profiles

VoxForge supports reference-conditioned voice cloning and persistent profile management. Reference analysis extracts a 512-D **handcrafted acoustic feature vector** (F0, formants, HNR, shimmer, cepstra — not a learned neural embedding). Neural cloning requires a ready, cloning-capable sidecar; without one, `POST /v1/voices/clone` fails closed unless the caller explicitly opts in with `"allow_tone_match": true` (non-neural Edge-TTS + DSP heuristics).

### `GET /v1/voices/profiles`

Returns all stored persistent voice profiles, including built-in defaults.

#### Response
```json
{
  "count": 2,
  "profiles": [
    {
      "id": "profile-narrator-alex",
      "name": "Alex Narrator",
      "engine_id": "qwen3-tts",
      "embedding": [0.012, -0.045, 0.088],
      "gender": "neutral",
      "language": "en-US",
      "description": "Crisp documentary narration voice",
      "created_at": "2026-09-13T07:00:00Z"
    }
  ]
}
```

### `POST /v1/voices/clone`

Clones a voice from a reference audio clip (3–10 seconds of 16kHz audio recommended). Requires a ready, cloning-capable neural sidecar, or explicit `"allow_tone_match": true` opt-in for non-neural Edge-TTS + DSP Tone Match; otherwise returns `503` with `https://www.voxforge.run.place/errors/cloning-failed`.

#### Request Body
```json
{
  "name": "David Reporter",
  "engine_id": "qwen3-tts",
  "reference_audio_base64": "<base64_encoded_audio>",
  "reference_transcript": "The quick brown fox jumps over the lazy dog.",
  "language": "en-US",
  "description": "Studio investigative reporter voice",
  "gender": "male"
}
```

- `reference_transcript` *(optional)*: Ground-truth text spoken in the reference audio clip. When omitted, the running neural sidecar auto-transcribes and validates the clip; supply it for best fidelity, especially on noisy/compressed references.
- `reference_audio_path` *(optional)*: Local audio file path (`.wav`, `.mp3`, `.ogg`, `.flac`, `.m4a`, max 25 MB). Path-only clones read the file once into the canonical reference payload so auto-transcription, dedupe, and sidecar conditioning behave the same as inline uploads.
- `language` *(optional)*: BCP-47/ISO code, or `AUTO` to detect the language directly from the reference audio clip. With `AUTO`, the Whisper sidecar's audio-language detection (confidence ≥ 0.5) wins over transcript text detection even when `reference_transcript` is supplied; if the sidecar is offline or the audio has no confident detection, VoxForge falls back to text detection on the transcript and otherwise leaves `AUTO`. Defaults to `en-US`.
- `additional_reference_audio_base64` *(optional)*: Extra clips whose acoustic embeddings are averaged with the primary reference for a more stable speaker identity.
- `reference_audio_url` *(optional)*: HTTP(S) URL of the reference audio (SSRF-validated).
- `gender` *(optional)*: `male`, `female`, or `neutral`.
- `allow_tone_match` *(optional, default `false`)*: Explicit opt-in to non-neural Tone Match (Edge-TTS cloud relay + DSP prosody/formant heuristics) when no cloning-capable sidecar is available. Never selected automatically; profile metadata records `cloning_mode=tone-match` and `cloning_backend=local-dsp`, and synthesized audio metadata reports `backend=local-dsp` with a non-neural warning.
- `metadata` *(optional)*: Free-form string map stored with the profile.

Cloning is deduplicated: retrying the same engine/name/audio (and same or omitted transcript) with the same resolved language returns the existing profile instead of creating a duplicate. Changing the resolved language creates a distinct profile; exact retries still dedupe.

The reference clip is stored and analyzed as-is: background music is **not** removed at clone time.
Use a clean reference clip, or enable `isolate_vocals: true` on cloned synthesis (neural sidecar
with Demucs installed). Cloning approximates reference timbre and prosody; it does not extract or
reproduce an exact emotion label.

The stored profile `metadata` records how resolution happened: `language_source`
(`explicit`, `audio-detection`, `transcript-detection`, or `unresolved`),
`reference_transcript_source` (`provided` or `auto`), and
`detected_language_probability` (when Whisper reported one).

#### Neural cloning options on `POST /v1/audio/speech`

When `voice` resolves to a cloned profile, these optional fields tune cloned synthesis:
`language` (explicit target locale; when omitted, non-Latin script or confidently detected Latin
text can override a mismatched profile language, while matching regional variants and
short/ambiguous text keep the profile language),
`num_step` (`4–64`, default `32`), `precision` (`16`, `24`, or `32` for WAV), `seed`
(deterministic default `0` for OmniVoice; pass an explicit value to vary takes; if the default
seed yields no usable audio for a language/text pair, the sidecar retries deterministic fallback
seeds and reports it in `x-voxforge-warnings`),
`instruct` (delivery instruction; OmniVoice maps it to canonical gender/age/pitch/whisper/accent
tokens and warns about dropped wording, other sidecar backends ignore it — it is not an exact
reference-emotion extractor),
`preprocess_prompt`, `split_sentences`,
`allow_tone_match` (explicit non-neural Tone Match opt-in; required to use Edge-TTS + DSP when no sidecar is ready),
`sentence_pause_ms` (`0–5000`), `isolate_vocals` (opt-in, default `false`; neural sidecar runs
Demucs vocal isolation on the reference clip, requires Demucs or warns and uses the original clip;
the non-neural Tone Match path warns and always uses the original clip), `mastering`, and `mastering_profile`
(`broadcast` or `intimate`).

#### Response (`201 Created`)
Returns the newly created `VoiceProfile`. `clone_capabilities` — the list of capabilities
supported for the extracted profile (e.g. `["streaming", "cross-lingual"]`) — is populated
on the response; it is not a request field.

### `GET /v1/voices/profiles/{id}`

Retrieves metadata and acoustic feature vector for a specific voice profile.

### `POST /v1/voices/profiles/{id}/refine`

Adds a reference sample to an existing profile. Increments `version`/`sample_count`, updates the
handcrafted acoustic feature centroid, and (for neural cloning) merges the new sample into the stored reference audio.
Restricted backends require explicit license acknowledgment before a sidecar can start.
When both the existing profile transcript and the optional request `transcript` are known, the
merged reference keeps the combined transcript; otherwise the stale transcript is cleared and the
next synthesis auto-transcribes the merged reference (split on long pauses). Cached synthesis audio
is cleared. The request `transcript` is also recorded in profile metadata as provenance.

Request body: `{ "audio_base64": "<base64_or_hex_wav_pcm_mp3_ogg_flac_m4a>", "transcript": "<optional transcript of the new sample>" }`.

### `DELETE /v1/voices/profiles/{id}`

Deletes a stored voice profile. Returns `204 No Content`.

### `POST /v1/voices/verify`

Forensic acoustic verification endpoint. Evaluates test audio against a target voice profile, analyzing 512-D handcrafted acoustic feature vector similarity (cosine), pitch alignment ($F_0$ in Hz), vocal tract formant resonances ($F_1, F_2$), and cadence energy dynamics.

#### Request Body
```json
{
  "test_audio_base64": "<base64_or_hex_encoded_audio>",
  "voice_profile_id": "profile-narrator-alex"
}
```

#### Response (`200 OK`)
```json
{
  "similarity_score": 0.942,
  "is_match": true,
  "confidence_rating": "high",
  "reference_f0_hz": 124.5,
  "test_f0_hz": 126.1,
  "pitch_match_percent": 98.7,
  "timbre_match_percent": 94.2,
  "formant_match_percent": 91.5,
  "cadence_match_percent": 93.0,
  "overall_biometric_score": 94.3,
  "recommendations": [
    "Pitch, timbre, and vocal tract formants closely align with reference profile."
  ]
}
```

### Using Cloned Profiles in Synthesis

Any persistent profile ID or name can be passed directly to `POST /v1/audio/speech`:

```json
{
  "voice": "profile-narrator-alex",
  "input": "This audio is synthesized using a cloned voice profile.",
  "response_format": "wav"
}
```


### `POST /v1/voices/clean`

Previews a cleaned reference clip for cloning without mutating the caller's
audio or any stored profile. Stages: 80 Hz high-pass rumble filter, silence
trim with padding, bounded peak normalization (max `+14 dB` boost), and 16-bit
mono WAV encoding.

#### Request Body
| Field | Type | Default | Notes |
|---|---|---|---|
| `audio_base64` | string | required | Base64 or data-URI WAV/PCM, max 35 MB payload. |
| `high_pass_hz` | number | `80` | `0`–`200` Hz; `0` disables. |
| `trim_threshold_dbfs` | number | `-45` | `-70` to `-20` dBFS. |
| `padding_ms` | integer | `50` | Capped at `500` ms. |
| `target_peak_dbfs` | number | `-1.0` | `-12.0` to `-0.1` dBFS. |

#### Response (`200 OK`)
```json
{
  "audio_base64": "<cleaned 16-bit mono WAV>",
  "sample_rate": 24000,
  "original_metrics": { "duration_seconds": 2.5, "peak_dbfs": -13.1, "rms_dbfs": -23.4, "snr_estimate_db": 28.0, "clipping_detected": false, "is_silent": false },
  "cleaned_metrics": { "duration_seconds": 1.24, "peak_dbfs": -1.0, "rms_dbfs": -11.3, "snr_estimate_db": 28.5, "clipping_detected": false, "is_silent": false },
  "changes": ["Applied 80 Hz high-pass rumble filter", "Trimmed 1.26s of leading/trailing silence", "Peak normalized to -1.0 dBFS (+12.1 dB)"],
  "trimmed_seconds": 1.26,
  "gain_db": 12.07,
  "original_preserved": true
}
```
Silent clips return `400` (`silent-audio`); bad options return `400`
(`invalid-parameter`); malformed audio returns `400` (`invalid-audio`). In the
Voice Lab clone dialog, apply swaps the active reference to the cleaned WAV and
**Restore original** recovers the byte-identical original clip.

---

## 16. Automated Speech Recognition (ASR) Layer

VoxForge provides an OpenAI-compatible speech-to-text transcription engine layer supporting both Whisper-compatible neural ASR engines and custom speech inference runtimes.

### `GET /v1/asr/engines`

Lists all registered ASR inference engines and their supported languages.

#### Response
```json
{
  "count": 2,
  "engines": [
    {
      "id": "whisper-base",
      "name": "Whisper Base Multilingual (base)",
      "description": "Neural Whisper multi-lingual speech-to-text inference engine",
      "supported_languages": ["en", "es", "fr", "de", "it", "ja", "zh", "pt"],
      "is_local": true,
      "sample_rate": 16000
    }
  ]
}
```

### `POST /v1/audio/transcriptions`

Transcribes speech audio into text or timed subtitles (SRT/VTT). Fully compatible with OpenAI Whisper API parameters.

#### Request Body
```json
{
  "audio_base64": "<base64_or_hex_encoded_pcm_or_wav>",
  "model": "whisper-base",
  "language": "en",
  "response_format": "verbose_json",
  "timestamp_granularities": ["word", "segment"]
}
```

#### Parameters
| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `audio_base64` | `string` | Conditional | - | Base64 or hex-encoded 16-bit PCM or WAV container. |
| `audio_path` | `string` | Conditional | - | Path to local WAV file on host disk. |
| `model` | `string` | No | `whisper-base` | Target ASR model ID or name. |
| `language` | `string` | No | auto-detect | ISO-639-1/BCP-47 language hint. Omit to let the neural sidecar detect the spoken language directly from the audio. |
| `prompt` | `string` | No | `null` | Contextual guidance prompt. |
| `response_format` | `string` | No | `json` | Format: `json`, `text`, `srt`, `vtt`, `verbose_json`. |
| `temperature` | `number` | No | `0.0` | Sampling temperature between 0.0 and 1.0. |
| `timestamp_granularities` | `array` | No | `["word"]` | List of granularities: `"word"`, `"segment"`. |

A malformed or invalid `language` value is rejected with `400 Bad Request` instead of being forwarded. When a neural Whisper sidecar is live it handles an omitted `model` or a Whisper-compatible id (`whisper-*`, `neural-sidecar`) for `json`, `text`, `srt`, `vtt`, and `verbose_json`, returning real segment timings. Explicit local models such as `mock-asr` stay on the registry, and unknown model ids return `404` rather than being silently answered by the sidecar. Invalid sidecar transcripts are rejected and expose no segments.

#### Response (`response_format: "json"`)

When the neural Whisper sidecar is live, `json` includes the detected audio language
as a regional BCP-47 tag plus its confidence. The `language`/`language_probability`
fields are returned even when transcript validation rejects the text, because audio
language identification is still valid evidence for voice cloning and UI display.

```json
{
  "text": "Welcome to VoxForge intelligent voice system.",
  "language": "en-US",
  "language_probability": 0.97
}
```

#### Response (`response_format: "verbose_json"`)
```json
{
  "text": "Welcome to VoxForge intelligent voice system.",
  "task": "transcribe",
  "language": "en",
  "duration_seconds": 2.45,
  "segments": [
    {
      "id": 0,
      "seek": 0,
      "start_ms": 0,
      "end_ms": 2450,
      "text": "Welcome to VoxForge intelligent voice system.",
      "tokens": [50364, 1000, 50424],
      "temperature": 0.0,
      "avg_logprob": -0.18,
      "compression_ratio": 1.12,
      "no_speech_prob": 0.002,
      "speaker": "SPEAKER_00",
      "words": [
        { "word": "Welcome", "start_ms": 0, "end_ms": 490, "probability": 0.96 },
        { "word": "to", "start_ms": 490, "end_ms": 980, "probability": 0.96 }
      ]
    }
  ],
  "words": [ ... ]
}
```

### `POST /v1/audio/refine`

Cleans dictated or transcribed text by stripping English verbal fillers, collapsing Whisper repetition loops, and normalizing punctuation/whitespace.

#### Request Body
```json
{
  "text": "Um, basically we really actually need this.",
  "language": "en-US",
  "strip_fillers": true,
  "fix_punctuation": true,
  "strip_hallucinations": true
}
```

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `text` | `string` | Yes | - | Text to refine (max 50,000 characters; `422` when exceeded). |
| `language` | `string` | No | omitted | BCP-47 language tag of the text. English filler rules (`um`, `uh`, `er`, `like`, …) apply only when the language is English or omitted, so lexical words in other languages are preserved. |
| `strip_fillers` | `boolean` | No | `true` | Alias: `remove_fillers`. |
| `fix_punctuation` | `boolean` | No | `true` | Alias: `punctuation_pass`. |
| `strip_hallucinations` | `boolean` | No | `true` | Alias: `fix_repetitions`. |

#### Response
```json
{
  "original_text": "Um, basically we really actually need this.",
  "refined_text": "We really need this.",
  "fillers_removed": 3,
  "hallucination_loops_removed": 0
}
```

The MCP `refine_text` tool applies the same language gate, and the Studio UI forwards the detected/target language so non-English dictation is not altered.

---

## 17. Model Catalog & Local Weights Manager

VoxForge provides local lifecycle management for open-weights TTS, ASR, and VAD models. It validates host hardware constraints (RAM, GPU accelerators) and verifies pinned SHA-256 cryptographically before a weight file is moved into place. Every curated entry pins an upstream digest; see `docs/model-provenance.md` for the full manifest and licence notes.

Installation state is reconciled against the whole machine, not just the catalogue download directory. Before listing or serving a model, the backend checks the managed models directory, the AppData/system models directory, HuggingFace hub cache snapshots (`models--<owner>--<repo>`, resolving symlinked blobs and rejecting incomplete snapshots that lack real weights), OpenAI Whisper caches (`base.pt`, `small.pt`), and runtime caches such as Silero VAD. Models already present anywhere report `status: "installed"` with `local_path` pointing at the detected file and `installed_source` identifying where it was found (`catalog`, `system_models_dir`, `huggingface_cache`, or `runtime_cache`), so they never show an Install action again. Externally managed installations are not deleted by catalogue uninstall (`409 Conflict`).

### `GET /v1/catalog/models`

Browse the model catalog with optional filters.

#### Query Parameters
- `type`: Filter by functional model domain: `tts`, `asr`, `vad`, `diarizer`.
- `installed_only`: Boolean (`true` / `false`). Returns only downloaded weights when true.

#### Response
```json
{
  "count": 6,
  "models": [
    {
      "id": "kokoro-v0_19",
      "name": "Kokoro 82M Multilingual",
      "description": "State-of-the-art 82M parameter lightweight text-to-speech model",
      "model_type": "tts",
      "format": "onnx",
      "size_bytes": 325058560,
      "sha256": "8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb",
      "download_url": "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model.onnx",
      "docs_url": "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX",
      "license": "Apache-2.0",
      "license_url": "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX",
      "license_risk": "permissive",
      "min_ram_mb": 2048,
      "requires_gpu": false,
      "supported_languages": ["en", "es", "fr", "ja", "zh"],
      "status": "installed",
      "installed_at": "2026-09-13T07:30:00Z",
      "local_path": "C:\\Users\\me\\.cache\\huggingface\\hub\\...\\model.pth",
      "installed_source": "huggingface_cache"
    }
  ]
}
```

### `GET /v1/catalog/models/{id}`

Retrieves details and local installation status for a specific model package.

### `POST /v1/catalog/models/{id}/install`

Downloads, verifies, and installs model weights. Validates that host memory and GPU accelerator meet minimum hardware constraints. If the model is already installed anywhere on the system, returns the existing installed entry instead of downloading it again.

#### Query Parameters
- `background`: Boolean (`true` / `false`). When true, detaches the download and returns `202 Accepted` with install progress.
- `acknowledge_license`: Boolean (`true` / `false`), alias `acknowledgeLicense`. Required before installing any model whose `license_risk` is `restricted` or `unknown`. Without it, the endpoint returns `409 Conflict` ProblemDetails with `type: "https://www.voxforge.run.place/errors/license-acknowledgment-required"` before any download or background job starts.

#### Response (`200 OK`)
Returns the updated `CatalogItem` with `status: "installed"`, `local_path`, and `license_risk`.

### `DELETE /v1/catalog/models/{id}`

Uninstalls catalogue-managed local model weights, freeing host storage. Returns `200 OK` with `status: "available"`. Externally detected installations (HuggingFace/runtime caches, other system model directories) return `409 Conflict` with a message naming the managing cache.

### `GET /v1/catalog/max-setup`

Computes a one-click lean setup plan tailored to the host hardware tier (`TIER_1_MINIMAL` to `TIER_4_ENTERPRISE`). The planner picks one best-fit engine per role — TTS, ASR, and VAD (Tier 1 restricts itself to runtimes that do not require Python; Tier 2+ adds a small native Piper fallback when the primary TTS is not already Piper) — with a cap of 3/4/4/4 models so users never burn disk space downloading duplicate engines. Models already installed anywhere on the system remain in the plan as `installed`.

Restricted/unknown-licence models are excluded by default and listed in `skipped_restricted_ids`. Pass `?acknowledge_license=true` (alias `acknowledgeLicense`) to promote an acknowledged restricted model into the primary TTS slot instead of stacking a second TTS engine on top.

#### Response (`200 OK`)
```json
{
  "tier": "TIER_3_PRO",
  "tier_label": "Tier 3 Pro",
  "title": "Tier 3 Pro max setup",
  "summary": "1 of 4 recommended models for Tier 3 Pro already installed · 3 to download (1.5 GB). 2 restricted models excluded pending license acknowledgment.",
  "max_models": 4,
  "total_bytes": 2440000000,
  "missing_bytes": 1600000000,
  "installed_count": 1,
  "missing_count": 3,
  "skipped_restricted_ids": ["omnivoice-base", "f5-tts-v1"],
  "items": [
    {
      "id": "kokoro-v0_19",
      "license_risk": "permissive",
      "role": "tts",
      "reason": "Best studio-flagship text-to-speech that fits Tier 3 Pro (GPU Accelerated).",
      "status": "installed",
      "installed_source": "huggingface_cache",
      "local_path": "C:\\Users\\me\\.cache\\huggingface\\hub\\...\\model.onnx"
    }
  ]
}
```

### `POST /v1/catalog/max-setup/install`

Installs every missing model in the tier plan sequentially, skipping already-installed models and models with an install already in flight. Accepts the same `background` and `acknowledge_license` query parameters as `GET /v1/catalog/max-setup`. With `?background=true` returns `202 Accepted` with `queued_model_ids`, `skipped_installed_ids`, `skipped_in_flight_ids`, `skipped_restricted_ids`, and current `progress`; poll `/v1/catalog/installs` or `/v1/catalog/installs/{id}`. Without it, blocks and returns `200 OK` with `status: "completed"` or `"partial"` plus `failed_model_ids`.

---

## 18. Model Context Protocol (MCP) Server

VoxForge embeds a compliant Model Context Protocol (MCP) server conforming to JSON-RPC 2.0 specifications. LLM agents (e.g. Claude Desktop, Cursor, AI assistants) can connect over standard I/O (`stdio`) to orchestrate speech generation, voice cloning, transcription, DAG pipeline execution, and model catalog inspection natively.

### Launching MCP Server via CLI

```bash
voxforge mcp
```

### Supported MCP Protocol Methods

| Method | Description |
|--------|-------------|
| `initialize` | Handshake and exchange protocol versions and capabilities |
| `ping` | Heartbeat probe |
| `tools/list` | Enumerate available tools with JSON-schema input definitions |
| `tools/call` | Execute a tool with parameters and receive JSON-RPC structured results |

### Available MCP Tools

VoxForge exposes **35 tools**:

1. **`synthesize_speech`**: Generate speech audio directly using any registered voice or cloned identity.
2. **`clone_voice`**: Reference-conditioned voice cloning from reference audio samples (requires ready cloning-capable neural sidecar, or explicit `allow_tone_match: true` for non-neural Tone Match).
3. **`refine_voice`**: Improve an existing voice profile with additional reference audio.
4. **`transcribe_audio`**: Audio speech recognition (ASR) to text or timestamped segments.
5. **`speech_to_speech`**: Transcribe a source recording (WAV/MP3/OGG/FLAC/M4A) and re-synthesize it in a target voice persona. Pauses and original timing are not preserved.
6. **`execute_pipeline`**: Execute a custom Canvas-compatible DAG passed as the `pipeline` argument (object or JSON string), or a pre-built template (`video_dubbing`, `audiobook`). Returns master WAV plus `total_ms`, `node_count`, and per-stage latency/output summaries.
7. **`manage_pronunciation`**: Add, list, or remove custom pronunciation entries.
8. **`refine_text`**: Clean up a script — strip filler words and repeated hallucination loops.
9. **`embed_watermark`**: Embed an invisible provenance watermark into WAV audio.
10. **`verify_watermark`**: Detect a previously embedded watermark signature.
11. **`list_voices`**: Query all available voices across local engines, routers, and cloned profiles.
12. **`list_models`**: Inspect curated model weights in the local catalog.
13. **`install_model`**: Download and install a catalog model into the local cache. Restricted or unknown-licence models require `acknowledge_license: true`.
14. **`benchmark_engine`**: Profile latency, RTF, and throughput of speech engines.
15. **`get_cluster_status`**: Query host hardware resources and distributed worker cluster status.
16. **`check_audio`**: Measure duration, sample rate, channels, and loudness of an audio file.
17. **`parse_manuscript`**: Split a manuscript into chapters and scenes.
18. **`export_voice_profile`**: Export a cloned profile as a self-contained, portable `.voxpersona` bundle with inlined reference audio.
19. **`import_voice_profile`**: Import a `.voxpersona` bundle (inline object or local file) as a persistent clone, so a voice cloned on one machine works on another.
20. **`assess_reference_audio`**: Analyze reference audio duration, levels, SNR, clipping, silence and clarity recommendations.
21. **`clean_reference_audio`**: High-pass filter, silence-trim and peak-normalize a reference recording to standardized 16-bit mono WAV.
22. **`verify_voice`**: Verify pitch, formant and embedding agreement between a test take and a reference profile/audio.
23. **`compare_voice_profiles`**: Compare two stored voice profiles and report acoustic similarity and same-speaker verdict.
24. **`blend_voice_profiles`**: Interpolate two voice profiles into a new normalized acoustic voice.
25. **`design_voice`**: Design a voice profile from a natural-language description with optional director controls.
26. **`compose_in_character`**: Compose a script line in a voice profile's persona.
27. **`dub_script`**: Mix a multi-speaker dubbing script into one timeline with per-line timing and mastering.
28. **`batch_render`**: Render up to 200 lines into WAV files packaged with a manifest and optional SRT in a ZIP archive.
29. **`manage_jobs`**: List, create, resume, complete and parse longform job checkpoints.
30. **`manage_workers`**: List, register, inspect, heartbeat and delete distributed cluster workers.
31. **`voice_ci`**: Capture and compare voice quality/latency regression baseline profiles.
32. **`run_ab_test`**: Run A/B voice or engine comparisons with optional audio output.
33. **`manage_voice_identities`**: List, get, register and delete portable voice identities.
34. **`list_asr_engines`**: List registered speech-recognition engines.
35. **`bake_voice_pack`**: Bake a portable `.voxpack` (Pocket TTS Multilingual state + manifest) from a stored profile for CPU reuse. Pocket clone quality only (not OmniVoice parity), weaker Malayalam, CPU-verified only; GPU baking/cross-host reuse unmeasured.

### Example MCP Configuration (`claude_desktop_config.json`)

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

---

## 19. Embedded Webstation Static Assets & SPA Fallback

When running `voxforge serve`, the API server automatically mounts the embedded React/TypeScript Webstation frontend. Requests matching API routes, health checks, metrics, or OpenAPI documentation are handled by Axum REST services, while all other requests stream static web assets or fall back to client-side application routing.

### `GET /`

Serves the Webstation root `index.html` document with appropriate `Content-Type: text/html; charset=utf-8` and security headers.

### `GET /assets/{path}`

Serves bundled Vite frontend assets (JavaScript bundles, CSS stylesheets, SVGs, WOFF2 fonts). Returns appropriate MIME types with client-side caching headers:
- `Content-Type`: Automatically detected (`application/javascript`, `text/css`, `image/svg+xml`, `font/woff2`).
- `Cache-Control: public, max-age=31536000, immutable` for hashed asset bundles.

### `GET /{path}` (SPA Fallback Routing)

Any path that does not match an API prefix (`/v1/`, `/health`, `/metrics`, `/docs`, `/openapi.json`, `/mcp`) and does not resolve to a static asset file automatically streams `index.html`. This powers HTML5 client-side navigation without server-side 404 errors across all Webstation studio tabs:
- `/studio` - Text-to-Speech playground and DAW multitrack inspector
- `/voices` - Voice browser and engine capability explorer
- `/cloning` - Reference-conditioned speaker cloning studio
- `/transcribe` - Automated speech recognition (ASR) tool
- `/pipeline` - Visual DAG pipeline editor
- `/catalog` - Model weights downloader and hardware validator
- `/benchmarks` - Latency and RTF engine benchmark suite
- `/settings` - Audio hardware and worker cluster configuration

---

## 20. DAG Pipeline Execution API

### `POST /v1/pipeline/execute`

Executes a Directed Acyclic Graph (DAG) audio processing pipeline. Supports multi-speaker dialogue parsing, discrete voice allocation, neural synthesis, studio DSP mastering (EQ, dynamic compression, brickwall limiting, silence trimming), and chronological audio merging with custom inter-speaker pause durations.

#### Request Headers
```http
Content-Type: application/json
Authorization: Bearer <api_key>
```

#### Request Schema (`PipelineExecuteRequest`)

| Field | Type | Required | Description |
|---|---|---|---|
| `pipeline` | `object` | Yes | Complete pipeline definition containing nodes and edges. |
| `pipeline.id` | `string` | No | Unique pipeline identifier (UUID or preset slug, e.g. `preset-podcast`). |
| `pipeline.name` | `string` | Yes | Human-readable pipeline title. |
| `pipeline.nodes` | `array` | Yes | List of pipeline nodes to execute in topological order. |
| `pipeline.edges` | `array` | Yes | Directed connections linking `from_node` to `to_node`. |
| `input_text` | `string` | No | Optional dynamic text override (up to 50,000 characters). |
| `input_audio_base64` | `string` | No | Optional base64/hex WAV or raw 16-bit PCM used as pipeline input audio for ASR/diarization workflows (32 MB payload cap). |
| `background_audio_base64` | `string` | No | Optional base64/hex WAV or raw 16-bit PCM background bed used by `audio_mux` nodes (32 MB payload cap). |
| `background_audio_asset_id` | `string` | No | Optional temporary asset ID returned by `POST /v1/pipeline/assets` (raw bytes, 20 MB cap, one-hour TTL). Mutually exclusive with `background_audio_base64`. |

The response includes the master WAV plus the base64 JSON `x-voxforge-pipeline-telemetry` header containing `total_ms` and per-stage `node_id`, `latency_ms`, and `output` summaries.

#### Supported Node Types & Parameters

| Node Type | Purpose | Parameters |
|---|---|---|
| `text_input` | Ingests narrative or dialogue script | `text`: Script content with speaker markers (e.g. `Host: Hello` or `[Dispatch] Falcon-1`) |
| `character_voice` | Single-character line with dedicated voice | `character_name`, `voice_id`, `text`, `speed`, `pitch` |
| `speaker_parser` | Splits script into chronological speaker segments | Supports `Speaker: Line`, `[Speaker] Line`, and `(Speaker) Line` formats |
| `voice_assigner` | Maps speaker identities to specific neural voices | `default_voice`: Fallback voice (e.g. `en-US-JennyNeural`)<br>`speaker_map`: Key-value object mapping speaker names to voice IDs |
| `synthesizer` | Synthesizes individual speech segments | `voice`: Optional override voice ID<br>`speed`: Rate multiplier (engine-dependent, typically `0.25`–`4.00`)<br>`pitch`: Pitch shift in semitones (engine-dependent, `-50.0` to `+50.0`) |
| `audio_filter` | Studio mastering DSP processing chain | `enable_eq`: Boolean or `eq` object (`low_gain_db`, `mid_gain_db`, `high_gain_db`)<br>`enable_compressor`: Boolean or `compressor` object (`threshold_dbfs`, `ratio`, `attack_ms`, `release_ms`, `makeup_gain_db`)<br>`enable_limiter`: Boolean or `limiter` object (`ceiling_dbfs`)<br>`normalize`: Peak normalization to 95% (-0.5 dBFS)<br>`silence_trim`: Silence trimmer object (`threshold_dbfs`, `padding_ms`) |
| `audio_merge` | Merges audio segments with crossfade / pause | `pause_ms`: Inter-speaker pause duration in milliseconds (e.g. 80ms, 150ms, 220ms, 450ms) |
| `output_sink` | Encodes final master studio broadcast track | Formats to 16-bit linear PCM WAV container |
| `asr_transcriber` | Transcribes input audio / segments | `model`, `language`, `word_timestamps` |
| `diarization` | Heuristic round-robin placeholder labels for unlabeled lines (not acoustic diarization) | `max_speakers` (or `num_speakers`), `speaker_prefix` |
| `document_chunker` | Line-based script splitter recognizing `Speaker:` prefixes | `default_speaker` |
| `audio_time_stretch` | Pitch-preserving WSOLA time stretch | `stretch_ratio` (or `speed_ratio`) |
| `audio_mux` | Mixes voice with background bed and optional ducking | `voice_volume`, `background_volume`, `ducking`, `background_audio_path` (server-local fallback; request `background_audio_asset_id` / `background_audio_base64` takes precedence) |
| `watermark` | Embeds invisible spread-spectrum provenance watermark | `payload` (u16, default `0x5658`), `strength` |
| `voice_conversion` | Local DSP pitch shift + harmonic warmth; **not** neural speaker conversion | `pitch_shift_semitones`, `timbre_warmth` |

Ports order execution only; nodes exchange data through a shared pipeline context rather than typed per-port payloads.

#### Multi-Voice Podcast Example Request
```json
{
  "pipeline": {
    "id": "preset-podcast",
    "name": "Studio Podcast Interview",
    "nodes": [
      {
        "id": "node-1",
        "name": "Podcast Script",
        "node_type": "text_input",
        "params": {
          "text": "Alex: Welcome to Tech Frontiers!\nDr. Vance: Great to be here. Excited to discuss neural audio."
        }
      },
      {
        "id": "node-2",
        "name": "Speaker Parser",
        "node_type": "speaker_parser",
        "params": {}
      },
      {
        "id": "node-3",
        "name": "Voice Assigner",
        "node_type": "voice_assigner",
        "params": {
          "default_voice": "en-US-JennyNeural",
          "speaker_map": {
            "Alex": "en-US-JennyNeural",
            "Dr. Vance": "en-US-GuyNeural"
          }
        }
      },
      {
        "id": "node-4",
        "name": "Neural Synthesizer",
        "node_type": "synthesizer",
        "params": { "speed": 1.0, "pitch": 0.0 }
      },
      {
        "id": "node-5",
        "name": "Studio DSP Mastering",
        "node_type": "audio_filter",
        "params": {
          "enable_eq": true,
          "eq_low_gain_db": 1.5,
          "eq_high_gain_db": 2.0,
          "enable_compressor": true,
          "compressor_threshold_db": -16.0,
          "enable_limiter": true,
          "limiter_ceiling_db": -0.8,
          "normalize": true
        }
      },
      {
        "id": "node-6",
        "name": "Audio Merge & Crossfade",
        "node_type": "audio_merge",
        "params": { "pause_ms": 220 }
      },
      {
        "id": "node-7",
        "name": "Master Output",
        "node_type": "output_sink",
        "params": {}
      }
    ],
    "edges": [
      { "id": "e1", "from_node": "node-1", "to_node": "node-2" },
      { "id": "e2", "from_node": "node-2", "to_node": "node-3" },
      { "id": "e3", "from_node": "node-3", "to_node": "node-4" },
      { "id": "e4", "from_node": "node-4", "to_node": "node-5" },
      { "id": "e5", "from_node": "node-5", "to_node": "node-6" },
      { "id": "e6", "from_node": "node-6", "to_node": "node-7" }
    ]
  }
}
```

#### Response (`200 OK`)
- **`Content-Type`**: `audio/wav`
- **Body**: Binary RIFF WAV audio stream containing master multi-speaker audio.

#### Error Responses
- **`400 Bad Request`**: Malformed graph, input text exceeds 50,000 characters, or invalid parameter values.
- **`422 Unprocessable Entity`**: Graph cycle detected, edge references nonexistent node, node exceeds limit (500 nodes / 2000 edges), or voice resolution error. Returns RFC 7807 `ProblemDetails`.

---

## Endpoint Summary

| Method | Path | Description |
|--------|------|-------------|
| GET  | `/` | Serves embedded Webstation studio SPA `index.html` |
| GET  | `/assets/*` | Serves static Vite frontend assets (JS, CSS, fonts) |
| GET  | `/*` | SPA client-side fallback router (serves `index.html` for frontend routes) |
| POST | `/v1/audio/speech` | Synthesize speech (supports `policy`, `voice_id`, `worker:`, or cloned profile) |
| POST | `/v1/audio/speech/stream` | Streaming speech synthesis (chunked) |
| GET  | `/v1/audio/speech/ws` | WebSocket real-time streaming |
| POST | `/v1/audio/transcriptions` | Transcribe speech audio into text or subtitles (OpenAI-compatible) |
| POST | `/v1/audio/refine` | Strip English fillers and Whisper loops from a transcript |
| GET  | `/v1/asr/engines` | List registered ASR inference engines |
| GET  | `/v1/catalog/models` | Browse model weights catalog (supports `?type=` and `?installed_only=`) |
| GET  | `/v1/catalog/models/{id}` | Get model package details and install status |
| POST | `/v1/catalog/models/{id}/install` | Download and install model weights with hardware validation |
| DELETE | `/v1/catalog/models/{id}` | Uninstall model weights from local disk |
| GET  | `/v1/voices` | List all voices from all engines |
| GET  | `/v1/voices/profiles` | List all stored voice profiles |
| POST | `/v1/voices/clone` | Clone a voice from reference audio |
| POST | `/v1/voices/design` | Synthesize 512-D handcrafted acoustic feature profile from text prompt & Director AI |
| GET  | `/v1/voices/{id}/export` | Export voice profile as a portable `.voxpersona` bundle |
| POST | `/v1/voices/import` | Import portable `.voxpersona` bundle into persistent voice store |
| POST | `/v1/voices/assess` | Quality grade reference audio for SNR, RMS, peak dBFS, and clipping |
| POST | `/v1/voices/verify` | Verify speaker acoustic identity & compute cosine similarity against profile |
| GET  | `/v1/voices/profiles/{id}` | Get voice profile by ID |
| DELETE | `/v1/voices/profiles/{id}` | Delete voice profile |
| GET  | `/v1/voices/profiles/{id}/export` | Export cloned profile as a `.voxpersona` bundle |
| POST | `/v1/voices/profiles/{id}/voxpack` | Bake/export a portable `.voxpack` (Pocket TTS Multilingual state + manifest; CPU-verified, Pocket quality only, weaker Malayalam) |
| GET  | `/v1/models` | List all registered engines |
| GET  | `/v1/pipelines` | List saved pipelines from the server library |
| POST | `/v1/pipelines` | Create or update a saved pipeline definition |
| GET  | `/v1/pipelines/{id}` | Fetch a saved pipeline by UUID |
| DELETE | `/v1/pipelines/{id}` | Delete a saved pipeline |
| POST | `/v1/pipeline/assets` | Upload a temporary raw WAV/PCM background audio asset (20 MB cap) |
| POST | `/v1/pipeline/execute` | Execute a DAG synthesis pipeline |
| POST | `/v1/qa/ab-test` | A/B compare two synthesis variants |
| GET  | `/v1/pronunciation/dictionary` | List pronunciation overrides |
| POST | `/v1/pronunciation/dictionary` | Add/update a pronunciation entry |
| DELETE | `/v1/pronunciation/dictionary/{term}` | Remove a pronunciation entry |
| POST | `/v1/pronunciation/apply` | Apply pronunciation dictionary rules to text |
| POST | `/v1/audio/watermark` | Embed invisible spread-spectrum provenance watermark |
| POST | `/v1/audio/verify-watermark` | Verify audio provenance watermark & tamper state |
| GET  | `/v1/jobs/checkpoints` | List longform/audiobook job checkpoint manifests |
| POST | `/v1/jobs/checkpoint` | Register a longform render job checkpoint |
| POST | `/v1/jobs/{id}/resume` | Resume an interrupted render job from checkpoint |
| GET  | `/v1/telephony/twilio/stream` | Twilio Media Streams gateway (returns `501` — media pipeline not wired) |
| GET  | `/v1/voice-identities` | List portable voice identities |
| POST | `/v1/voice-identities` | Register/update a portable voice identity |
| GET  | `/v1/voice-identities/{id}` | Get voice identity by ID |
| DELETE | `/v1/voice-identities/{id}` | Delete voice identity |
| POST | `/v1/benchmark/run` | Trigger async engine benchmark |
| GET  | `/v1/benchmark/results` | Get benchmark scorecards |
| GET  | `/v1/voice-ci/profiles` | List voice quality profiles |
| POST | `/v1/voice-ci/profiles` | Capture voice quality baseline |
| POST | `/v1/voice-ci/compare` | Run regression against baseline |
| GET  | `/v1/workers` | List all cluster worker nodes |
| POST | `/v1/workers/register` | Register an autonomous worker node |
| GET  | `/v1/workers/{id}` | Get worker node details and load |
| DELETE | `/v1/workers/{id}` | Deregister a cluster worker |
| POST | `/v1/workers/{id}/heartbeat` | Report worker heartbeat |
| GET  | `/health` | Liveness check |
| GET  | `/health/ready` | Readiness check (deep probing) |
| GET  | `/metrics` | Prometheus-style metrics |
| GET  | `/docs` | Scalar API documentation UI |
| GET  | `/openapi.json` | OpenAPI 3.1 spec |
| POST | `/mcp` | Model Context Protocol (MCP) JSON-RPC 2.0 tool execution |
| GET  | `/mcp` | Returns `405 Method Not Allowed` (no server-initiated SSE stream) |

---

### Model Context Protocol (MCP)

For integrating agentic IDEs (Cursor, Claude Desktop, Antigravity, Windsurf, Roo Code) with VoxForge, see the dedicated [Model Context Protocol (MCP) Integration Guide](mcp.md).

