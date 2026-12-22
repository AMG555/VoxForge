# System, Runtimes & Setup API Reference

## Health, Docs & Metrics
| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Basic liveness check (public). |
| `GET` | `/health/ready` | Readiness check (public). |
| `GET` | `/metrics` | Prometheus metrics endpoint (public). |
| `GET` | `/docs` | Interactive Scalar API docs (public). |
| `GET` | `/openapi.json` | OpenAPI 3.1 JSON specification (public). |

## Updates & Lifecycle
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/system/update` | Check for available updates. |
| `GET` | `/v1/system/update/progress` | Poll update download/apply progress. |
| `POST` | `/v1/system/update/apply` | Apply a SHA-256 verified self-update. |
| `POST` | `/v1/system/restart` | Controlled server restart. |

## Host Runtimes & Sidecar
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/system/runtimes` | Host runtime diagnostics. |
| `POST` | `/v1/system/sidecar/start` | Launch the optional neural sidecar. |
| `POST` | `/v1/system/runtimes/install` | Install allowlisted Python runtime packages. |
| `POST` | `/v1/system/runtimes/install-native` | Install allowlisted native runtime packages. |

## First-Run Setup Wizard
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/system/setup-status` | First-run setup wizard status. |
| `POST` | `/v1/system/setup/config` | Save setup configuration. |
| `POST` | `/v1/system/setup/probe-python` | Probe a Python interpreter path. |
| `POST` | `/v1/system/setup/test-remote` | Test connectivity to a remote sidecar URL. |
| `POST` | `/v1/system/setup/install` | Start managed `uv`/Python provisioning. |
| `GET` | `/v1/system/setup/progress` | Poll setup installation progress. |
| `POST` | `/v1/system/setup/cancel` | Cancel an in-progress setup install. |
