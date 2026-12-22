# Voice Design Guide

Create new synthetic voice personas, register portable voice identities, and compose in-character dialogue.

---

## 1. Design a Synthetic Voice

Use `POST /v1/voices/design` to generate a new voice persona from descriptive attributes and prosody parameters.

## 2. Blend Existing Profiles

Combine two or more cloned profiles with weighted blending via `POST /v1/voices/profiles/blend` to create unique hybrid voices.

## 3. Compose In-Character

Use `POST /v1/voices/{id}/compose` to synthesize expressive, character-consistent speech tied to a specific voice profile.

## 4. Portable Voice Identities

Register and manage abstract voice identities across engines:

- `GET /v1/voice-identities`
- `POST /v1/voice-identities`
- `GET /v1/voice-identities/{id}`
- `DELETE /v1/voice-identities/{id}`

See [Voices API Reference](../api-reference/voices.md) for full request schemas.
