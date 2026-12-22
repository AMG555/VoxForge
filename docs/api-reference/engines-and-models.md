# Engines, Models & Benchmarks API Reference

## Models & Catalog
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/models` | List active TTS/cloning models. |
| `GET` | `/v1/catalog/models` | List catalog models and install states. |
| `GET` | `/v1/catalog/models/{id}` | Inspect a catalog model. |
| `DELETE` | `/v1/catalog/models/{id}` | Uninstall model weights. |
| `POST` | `/v1/catalog/models/{id}/install` | Install model weights (`?acknowledge_license=true` required for restricted/unknown licences). |
| `GET` | `/v1/catalog/max-setup` | Get recommended max-setup plan (`?acknowledge_license=true` to include restricted models). |
| `POST` | `/v1/catalog/max-setup/install` | Install the max-setup plan (same acknowledgment flag). |
| `GET` | `/v1/catalog/installs` | List catalog install jobs. |
| `GET` | `/v1/catalog/installs/{id}` | Poll an install job status. |

## Benchmarks & Voice CI
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/benchmark/results` | List engine benchmark results. |
| `POST` | `/v1/benchmark/run` | Trigger a new benchmark run. |
| `GET` | `/v1/voice-ci/profiles` | List Voice CI regression profiles. |
| `POST` | `/v1/voice-ci/profiles` | Create a Voice CI regression profile. |
| `POST` | `/v1/voice-ci/compare` | Run Voice CI regression comparison. |
