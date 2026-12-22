# Audiobooks & Long-Form Guide

Render long manuscripts and audiobooks reliably with chapter parsing, checkpointing, and resume support.

---

## 1. Parse a Manuscript

Split raw book/script text into chapters and segments via:

- **REST**: `POST /v1/jobs/parse-manuscript`
- **MCP**: `parse_manuscript`

---

## 2. Create Checkpoints

Save progress during long-form rendering so interrupted jobs never start from zero:

- **List checkpoints**: `GET /v1/jobs/checkpoints`
- **Create checkpoint**: `POST /v1/jobs/checkpoint`

---

## 3. Resume an Interrupted Job

Resume directly from the last completed checkpoint:

- **REST**: `POST /v1/jobs/{id}/resume`

---

## 4. Mastering for Audiobooks

- Set `loudness_lufs` (e.g. `-14.0` LUFS for podcast/web or `-18.0` to `-23.0` for broadcast/audiobook standards).
- Apply `mastering_profile: "intimate"` when using neural cloning for closer, warmer narration.
- Use `split_sentences: true` and tune `sentence_pause_ms` (default `180` ms) for natural pacing.
