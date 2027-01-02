# Model Provenance, Checksums & Licences

> Note: `supertonic-3`, `indextts-2_5`, and `chatterbox-multilingual` are catalog/provenance entries only; no VoxForge sidecar runtime supports them yet. See [tts-engines.md](./tts-engines.md).

VoxForge ships a small curated catalogue of open-weight speech models
(`crates/voxforge-catalog/src/store.rs`). This page is the human-readable
counterpart of that table: where each weight file comes from, which licence the
upstream model card declares, and the exact SHA-256 digest VoxForge pins.

## How the checksums are enforced

- Every curated download is streamed into a sibling `.part` file, hashed from
  disk, and renamed into place **only** after the digest matches the pinned
  value. A mismatch deletes the file and fails the install.
- The digest for Hugging Face weights is the upstream LFS object id
  (`lfs.oid`), which is the SHA-256 of the file bytes. GitHub-hosted weights are
  pinned to an immutable commit and hashed locally.
- The curated host allow-list (`huggingface.co` / `cdn-lfs*.huggingface.co` /
  `github.com` / `raw.githubusercontent.com` / `objects.githubusercontent.com`)
  is checked before any transfer, so a tampered catalogue entry cannot redirect
  an install to an arbitrary origin.
- Set `VOXFORGE_REQUIRE_MODEL_CHECKSUMS=1` to fail closed on any entry without a
  pinned digest. All curated entries are pinned as of `v0.14.31`.
- A digest pins **bytes, not intent**. If an upstream repository re-uploads a
  file, the install fails loudly instead of accepting the new bytes; update the
  pin deliberately and re-run the catalogue tests.

## Licence gates and cloud engines

The catalogue carries a `license_risk` classification (`permissive`,
`restricted`, or `unknown`; missing metadata defaults to `unknown`):

- **Permissive** models install directly (`piper-*`, `kokoro-v0_19`,
  `whisper-*`, `silero-vad`, `pocket-tts`, `voxcpm2`, `qwen3-tts-0_6b-base`,
  `qwen3-tts-1_7b-base`, `sherpa-onnx-asr`, `chatterbox-*`, `canto-tts-nano`).
- **Restricted / unknown** models — `omnivoice-base` (CC-BY-NC weights),
  `supertonic-3` (OpenRAIL-M), `indextts-2_5` (no declared licence),
  `kitten-tts-2` (Stellon Labs Community License), `f5-tts-v1`
  (CC-BY-NC-4.0), and `indicf5-indic` (unverified community mirror) — are never
  downloaded or bundled silently. The legacy `qwen3-tts-base` placeholder entry
  was replaced with real opt-in isolated-environment entries
  `qwen3-tts-0_6b-base` and `qwen3-tts-1_7b-base` (Apache-2.0; `qwen-tts==0.1.1`
  pins `transformers==4.57.3`, conflicting with OmniVoice's `>=5.3.0`).

Restricted and unknown entries require an explicit acknowledgment everywhere:

- **API:** `POST /v1/catalog/models/{id}/install?acknowledge_license=true`;
  an unacknowledged install returns HTTP 409 ProblemDetails with code
  `license-acknowledgment-required`. `GET/POST /v1/catalog/max-setup*` accept
  the same query parameter; by default restricted models are excluded and
  listed in `skipped_restricted_ids`.
- **Runtime setup and sidecar API:** `POST /v1/system/setup/install` requires
  `acknowledge_license=true` for `full_cloning` (installs `omnivoice==0.2.1`);
  `POST /v1/system/runtimes/install` requires it for `indicf5` and `kitten`;
  `POST /v1/system/sidecar/start` requires it for `auto`, `omnivoice`,
  `indicf5`, `f5tts`, and `kitten`. Unacknowledged calls return the same HTTP
  409 `license-acknowledgment-required` ProblemDetails.
- **IndicF5 runtime and mirror pin:** the default `Aditya02/IndicF5` mirror is
  pinned to a reviewed commit SHA and is disabled unless
  `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1` is set explicitly; it is never selected
  by sidecar `auto` backend order. The sidecar runs its own inline F5-TTS 0.6.2
  and Vocos decoder code and reads only pinned data files (weights, vocab, and
  Vocos config/weights) after SHA-256 verification; it never executes repository
  Python code, `trust_remote_code`, or the mirror's bundled `f5_tts` overlay.
  The Vocos decoder is pinned to `charactr/vocos-mel-24khz` commit
  `0feb3fdd929bcd6649e0e7c5a688cf7dd012ef21`.
- **UI:** the Model Catalog marks restricted entries, shows a confirmation
  dialog before installation or inclusion in max setup, and only sends the
  acknowledgment after the user ticks the explicit consent checkbox. The setup
  wizard and sidecar start controls enforce the same explicit checkbox/dialog.
- **MCP:** `install_model` and cloning/synthesis sidecar calls accept
  `acknowledge_license: true`.
- **CLI:** `voxforge models install <id> --acknowledge-license`.

Sidecar model downloads default to pinned Hugging Face commit SHAs for
OmniVoice, Kokoro-82M, KittenTTS, faster-whisper-base, and opt-in IndicF5.
Override only deliberately via `OMNIVOICE_REVISION`, `KOKORO_REVISION`,
`KITTEN_REVISION`, `VOXFORGE_WHISPER_REVISION`, or `INDICF5_REVISION`.

VoxForge release archives do **not** bundle third-party model weights;
downloading a model is always an explicit user action. `Edge-TTS` is a
different case: it is a Microsoft cloud relay (not local weights), so the UI
shows a first-use disclosure that synthesis text leaves the device before any
Edge-TTS request is made. The acknowledgment is stored locally in the browser.

Optional Python sidecar packages are pinned to exact versions (`==`) in the
Rust runtime profiles and `scripts/start-sidecar.{bat,sh}`; startup fails closed
instead of silently installing unpinned packages. Backends with conflicting
transitive requirements (for example Chatterbox's `transformers==5.2.0` versus
OmniVoice's `transformers>=5.3.0`) should be installed in separate runtime
environments rather than combined.

## Catalogue

Approximate sizes are the values shown in the Studio catalogue. Licences below
are the labels the upstream model cards declare; they are not a legal review.

| Model ID | Upstream | Licence | Notes |
| --- | --- | --- | --- |
| `piper-en-lessac-medium` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Piper repo is MIT; individual voice datasets can carry their own terms. |
| `en_US-amy-medium` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Same as above. |
| `en_US-danny-low` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Compact edge checkpoint. |
| `en_GB-alan-medium` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Same as above. |
| `es_ES-carlfm-x_low` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Compact edge checkpoint. |
| `fr_FR-siwis-medium` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Same as above. |
| `de_DE-thorsten-medium` | `rhasspy/piper-voices` | MIT repository / per-voice terms | Same as above. |
| `kokoro-v0_19` | `onnx-community/Kokoro-82M-v1.0-ONNX` | Apache-2.0 | ONNX conversion of Kokoro-82M. |
| `whisper-base` | `onnx-community/whisper-base` | MIT (upstream Whisper) | ONNX encoder conversion. |
| `whisper-small` | `onnx-community/whisper-small` | MIT (upstream Whisper) | ONNX encoder conversion. |
| `silero-vad` | `snakers4/silero-vad` | MIT | Pinned to commit `446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4`. |
| `omnivoice-base` | `k2-fsa/OmniVoice` | CC-BY-NC (weights) / Apache-2.0 (code) | **Non-commercial weights.** |
| `indicf5-indic` | `Aditya02/IndicF5` | **Unknown** (unverified community mirror) | Upstream `AI4Bharat/IndicF5` is MIT and gated. Sidecar-owned inline F5/Vocos runtime loads pinned data files only (never mirror Python code); opt-in via `VOXFORGE_ALLOW_INDICF5_REMOTE_CODE=1`; default repo pinned to commit `2e5d2a01831de19cad0255fb4ce89e0fcd2c377e` and Vocos to `charactr/vocos-mel-24khz@0feb3fdd929bcd6649e0e7c5a688cf7dd012ef21`. |
| `pocket-tts` | `kyutai/pocket-tts-without-voice-cloning` | CC-BY-4.0 (weights) / MIT (code) | Non-gated English weights; preset voices only. Reference cloning needs gated `kyutai/pocket-tts` weights + Hugging Face auth. |
| `pocket-tts-multilingual` | `Thanushttk/pocket-tts-multilingual@80c7f2835138c62750d76a93d4333c5c5bb6a754` | CC-BY-4.0 (weights); package license varies | Pinned three-file release (`config.yaml`, `model.safetensors`, `tokenizer.model`) with `pocket-tts==4.0.1`; en-US, hi-IN, mr-IN, kn-IN, ta-IN, te-IN, ml-IN. Used for `.voxpack` baking; CPU-verified only, Pocket clone quality only (not OmniVoice parity), Malayalam weaker. |
| `voxcpm2` | `openbmb/VoxCPM2` | Apache-2.0 | Optional isolated Python 3.10–3.12 + CUDA 12+ backend; main `model.safetensors` pinned here, upstream runtime also fetches `audiovae.pth` and tokenizer files. |
| `qwen3-tts-0_6b-base` | `Qwen/Qwen3-TTS-12Hz-0.6B-Base` | Apache-2.0 | Optional isolated Python env (`qwen-tts==0.1.1`, `transformers==4.57.3`); fits ~4 GB VRAM across 10 core languages (no native Malayalam/Indic). |
| `qwen3-tts-1_7b-base` | `Qwen/Qwen3-TTS-12Hz-1.7B-Base` | Apache-2.0 | Optional isolated Python env (`qwen-tts==0.1.1`, `transformers==4.57.3`); higher-fidelity 6–8 GB+ VRAM cloning across 10 core languages (no native Malayalam/Indic). |
| `supertonic-3` | `Supertone/supertonic` | OpenRAIL-M (weights) / MIT (sample code) | OpenRAIL use restrictions apply. |
| `indextts-2_5` | `IndexTeam/IndexTTS-2` | Upstream terms (no licence declared) | No licence tag on the model card; treat as all-rights-reserved until clarified. |
| `sherpa-onnx-asr` | `csukuangfj/sherpa-onnx-whisper-tiny.en` | Apache-2.0 (sherpa-onnx) / MIT (upstream Whisper) | `tiny.en-encoder.int8.onnx`. |
| `chatterbox-turbo` | `ResembleAI/chatterbox-turbo` | MIT | |
| `chatterbox-multilingual` | `ResembleAI/chatterbox` | MIT | 23-language checkpoint. |
| `kitten-tts-2` | `KittenML/kitten-tts-2` | Stellon Labs Community License | Research / limited commercial terms; read the upstream licence. |
| `canto-tts-nano` | `typangaa/canto-tts-nano` | Apache-2.0 | Compact Cantonese ONNX weights. |
| `f5-tts-v1` | `SWivid/F5-TTS` | CC-BY-NC-4.0 | **Non-commercial weights.** |

## Pinned checksums (`v0.14.31`)

```text
piper-en-lessac-medium  5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f
en_US-amy-medium        cf9ccdec59f05adee47173f6fb4d89e8b0c5f30c178748d2572fe4efd1d2724c
en_US-danny-low         56a9ae9499e961514f060aac2866cb323a21e5989592fc4f208e56fdc323ab64
en_GB-alan-medium       149984ff0aedb53d9d5a0051f5ce5d0532bca5237d7a8f16ec624d4d98904dd1
es_ES-carlfm-x_low      d69677323a907cd4963f42b29c20a98b5d6bfa7f3e64df339915e4650c00d125
fr_FR-siwis-medium      b1d946fd68d0347155fa59bce0a018924abbef3c1561181db45ca463d83963ef
de_DE-thorsten-medium   fd270eb3d1ebf91d763f8a0f949b1b1bebdfefaea18c3aaf8577dd34536e064f
kokoro-v0_19            8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb
whisper-base            a9f3b752833b49e880dec91ee5b6d936112be7c3ea07c221024ba493439f46fe
whisper-small           b37cd6625dc36f9178ec7539a1876b9680ea26a910097e092be39dc766320c7b
silero-vad              f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31
omnivoice-base          730839316de585f4c8298ec0e1712efc10fb19c6fa4e36eb741cb8d51ebcf6aa
indicf5-indic           ba7f3671180fb7784e24bd1dafc96e729a38ce02e7f6d3877cdef32525a1865c
indicf5-config          9d2bc0d96078b6914e9d77d3b7236c473fa11220a12b7ac0e3fdd148d0533591
indicf5-vocab           d3a5ff6aac12ea4fb50628a66a97b20c1e83b9e5ca356e5afae17b511cda96df
vocos-mel-24khz-config  da9033922f969a47f0c160010226919e59f27761fd5066f3828d46de6650b0fc
vocos-mel-24khz-weights 97ec976ad1fd67a33ab2682d29c0ac7df85234fae875aefcc5fb215681a91b2a
pocket-tts              4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d
pocket-tts-multilingual-config     80788a8610630185fc4d83769bdfac52c4c5ec39d46134726ee1f3599a48973b
pocket-tts-multilingual-weights    0b30651a2efc229386076c85e241ded3059d9257652b86572a1a16e7550be09f
pocket-tts-multilingual-tokenizer  7cdecfa73a9476e4ef7c009ceacfa1d461bbcbc23b185113879855cde23be9cf
voxcpm2                 f7f964cfa9da23653baec6e6f7750719977ad944ed9f95fe52fe3a620506891d
supertonic-3            b861580c56a0cba2a2b82aa697ecb3c5a163c3240c60a0ddfac369d21d054092
indextts-2_5            baaaeb8b56328da81731dc540a85a7dee32eca9da28f174b05757cb651c602a4
sherpa-onnx-asr          0ce578b827c94a961aacb8fa14b02f096504b337e5c94be37c36238cbe3e8bc6
chatterbox-turbo        fcf1f8c1d651bb7e3acd69ee5be269b4ac10c02980b7708213d598bc9f7cdf87
chatterbox-multilingual 5b2194350053f9fc01544e614d923f1e5c8cd785ba596acc142d3d1d8614908c
kitten-tts-2            c67c1a700358695c780c64417328b74f4d6a71f7363df7cdbbcda6133d6096ae
canto-tts-nano          6cf65e309adf12f837af995a7f81f6b13ded287af21763df9f9421c1c96c5137
f5-tts-v1               670900fd14e6c458b95da6e9ed317cdb20dbaf7a1c02ac06a05475a9d32b6a38
```

The Studio catalogue shows a `Verified` badge and a `License` link for each of
these entries; both fields come from the same table, so a screenshot cannot drift
from what the downloader enforces.

## Verifying an installed file yourself

The installed file lives under the VoxForge data directory (`models/` by
default). Compare it against the digest above:

```powershell
# Windows
Get-FileHash models\kokoro-v0_19.onnx -Algorithm SHA256
```

```bash
# Linux / macOS
sha256sum models/kokoro-v0_19.onnx
```

Piper installs also pull the matching `<model>.onnx.json` config next to the
weights; it is validated as JSON before use, but it is not covered by the
weight-file pin.

## Adding a model

1. Confirm the upstream licence and whether commercial use is allowed.
2. Fetch the upstream file digest (Hugging Face `lfs.oid`, or hash a
   commit-pinned GitHub file).
3. Add the entry with `sha256`, `license`, `license_url`, and `license_risk`
   (`permissive` only when the upstream terms clearly allow it; otherwise
   `restricted` or `unknown`) populated.
4. Run `cargo test -p voxforge-catalog`. The catalogue test fails if any entry
   has an empty, malformed, or placeholder digest, a missing licence URL, a
   download URL outside the allow-list, or unclassified licence risk.
