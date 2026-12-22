# Voices & Cloning API Reference

## Voices & Personas
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/voices` | List available voices across engines. |
| `POST` | `/v1/voices/design` | Design a new synthetic voice persona. |
| `POST` | `/v1/voices/import` | Import a `.voxpersona` bundle. |
| `GET` | `/v1/voices/{id}/export` | Export a voice persona bundle. |
| `POST` | `/v1/voices/{id}/compose` | Synthesize speech in character using voice `{id}`. |

## Voice Cloning & Profiles
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/voices/profiles` | List persistent cloned voice profiles. |
| `POST` | `/v1/voices/clone` | Clone a voice from reference audio. |
| `POST` | `/v1/voices/fetch-url` | Fetch reference audio from a URL. |
| `POST` | `/v1/voices/assess` | Assess reference audio suitability for cloning. |
| `POST` | `/v1/voices/verify` | Verify speaker identity match. |
| `GET` | `/v1/voices/profiles/{id}` | Fetch a cloned profile by ID. |
| `DELETE` | `/v1/voices/profiles/{id}` | Delete a cloned profile by ID. |
| `POST` | `/v1/voices/profiles/{id}/refine` | Refine a profile with an additional sample. |
| `GET` | `/v1/voices/profiles/{id}/export` | Export a cloned profile as a `.voxpersona` bundle. |
| `POST` | `/v1/voices/profiles/compare` | Compare two voice profiles. |
| `POST` | `/v1/voices/profiles/blend` | Blend multiple voice profiles. |

## Voice Identities
| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/voice-identities` | List portable voice identities. |
| `POST` | `/v1/voice-identities` | Register a portable voice identity. |
| `GET` | `/v1/voice-identities/{id}` | Get a voice identity. |
| `DELETE` | `/v1/voice-identities/{id}` | Delete a voice identity. |
