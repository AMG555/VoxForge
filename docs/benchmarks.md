# Benchmarks

Numbers here are measured on the machine below, with the commands shown. They
are latency and throughput measurements, not a quality ranking. Audio quality
still needs a listening test; the DSP chain can make a fast engine sound worse
and a slow engine sound better.

## Environment

| Item | Value |
| --- | --- |
| OS | Windows 11, build `10.0.26300` |
| CPU | AMD Ryzen 5 4600H, 6 cores / 12 threads, AVX2 |
| GPU | NVIDIA GTX 1650, 4 GB (detected; not exercised by these runs) |
| RAM | 15.4 GB usable |
| VoxForge | `0.14.0`, debug build (`cargo build --bin voxforge`) |
| Model | `piper-en-lessac-medium` (63 MB, SHA-256 verified on install) |
| Text | `The quick brown fox jumps over the lazy dog. Speech synthesis benchmark test sentence.` |
| Network | Edge-TTS runs require outbound access; Piper runs do not |

## Results

| Engine | Voice | Runs | Synthesis latency (median / max) | Audio duration | RTF | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `piper-tts` (native C++) | `en_US-lessac-medium` | 5 unique texts | 2.153 s / 2.265 s | 6.51 s | 0.331 | Local CPU, no Python; each call spawns the Piper process and reloads the voice |
| `edge-tts` | `en-US-AriaNeural` | 5 unique texts | 1.396 s / 1.851 s | 7.80 s | 0.179 | Cloud relay; includes network round trip and DSP mastering |
| `piper-tts` (cache hit) | `en_US-lessac-medium` | 1 miss + 4 repeats | 0.0155 s / 0.0161 s | 3.78 s | 0.004 | Identical request served from the in-process LRU audio cache |

RTF = synthesis wall time ÷ produced audio duration. Lower is faster; below 1.0
means faster than real time.

The first Piper call in each sequence includes process start and model load. The
cache row is real user-facing behaviour (re-rendering the same line), but it is
not engine speed: the 15 ms number is a hash lookup plus response write. Do not
compare the cache row with Edge-TTS.

## How to reproduce

```powershell
# 1. Build and start a fresh daemon
cargo build --bin voxforge
.\target\debug\voxforge.exe serve --port 8099 --data-dir C:\Windows\Temp\vf-bench

# 2. Install a checksum-pinned voice (one time)
curl.exe -sS -X POST http://localhost:8099/v1/catalog/models/piper-en-lessac-medium/install

# 3. Time five synthetic requests (unique text each time, so the LRU cache cannot answer)
1..5 | ForEach-Object {
  $body = @{ model = 'piper-tts'; voice = 'en_US-lessac-medium'; input = "The quick brown fox jumps over the lazy dog. Speech synthesis benchmark test sentence, take $_."; response_format = 'wav' } | ConvertTo-Json -Compress
  Set-Content -Path req.json -Value $body -Encoding ascii -NoNewline
  curl.exe -sS -o "take$_.wav" -w "%{time_total}`n" -H "Content-Type: application/json" --data-binary "@req.json" http://localhost:8099/v1/audio/speech
}

# 4. Audio duration for RTF
ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 take1.wav
```

The in-app benchmark suite (`POST /v1/benchmark/run`, `GET /v1/benchmark/results`)
runs the canonical sentence set against every registered engine and stores
p50/p95/max latency plus throughput per engine. It requires the engines and
weights to be installed first; it does not download them.

## What is not measured

- **Quality (MOS).** No listener panel has scored these takes. Do not read the
  latency table as "piper sounds better than edge-tts".
- **Cold start.** The numbers above are warm-process requests. First synthesis
  after startup includes model load and is slower.
- **GPU paths.** Kokoro/CUDA and neural sidecar backends (OmniVoice, F5-TTS, etc.) are not in this table.
- **Concurrency.** Single-request latency, not throughput under load.
- **Memory.** Measure with `voxforge hardware` and the OS monitor for the
  engine you deploy.

## Reporting a regression

Include the commit, engine, voice, model digest, OS/CPU, and the five raw
latencies. A single run is not a benchmark; use at least five and report the
median plus the maximum.
