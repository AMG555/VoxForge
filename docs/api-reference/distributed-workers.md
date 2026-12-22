# Distributed Workers API Reference

Register, monitor, and manage distributed synthesis worker nodes.

| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/workers` | List registered cluster workers. |
| `POST` | `/v1/workers/register` | Register a new worker node. |
| `GET` | `/v1/workers/{id}` | Inspect worker `{id}`. |
| `DELETE` | `/v1/workers/{id}` | Unregister worker `{id}`. |
| `POST` | `/v1/workers/{id}/heartbeat` | Submit worker heartbeat and capacity telemetry. |
