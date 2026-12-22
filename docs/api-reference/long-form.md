# Long-Form Jobs API Reference

Checkpointing and resumable rendering for audiobooks and long manuscripts.

| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/jobs/checkpoints` | List saved job checkpoints. |
| `POST` | `/v1/jobs/checkpoint` | Create a new job checkpoint. |
| `POST` | `/v1/jobs/parse-manuscript` | Parse a manuscript into chapters/segments. |
| `POST` | `/v1/jobs/{id}/resume` | Resume a long-form job from checkpoint `{id}`. |
