# Authentication & Security

VoxForge follows a **loopback-first, opt-in auth** security model.

---

## Enabling API Key Authentication

Start the server with either the CLI flag or environment variable:

```bash
voxforge serve --api-key "your-strong-secret"
```

```bash
export VOXFORGE_API_KEY="your-strong-secret"
voxforge serve
```

---

## Accepted Headers

When an API key is configured, every route except public endpoints requires one of:

```http
Authorization: Bearer <api_key>
```

```http
x-api-key: <api_key>
```

- **Query-string secrets** (`?api_key=` / `?token=`) are **rejected**.
- Tokens are verified with **constant-time equality**.
- There is no per-request scope system: a valid key grants full API access.

---

## Public (Unauthenticated) Endpoints

Even when auth is enabled, these endpoints remain accessible for health probes and discovery:

- `GET /health`
- `GET /health/ready`
- `GET /metrics`
- `GET /docs`
- `GET /openapi.json`
- `GET /favicon.ico`

---

## Deployment Guidelines

- Never bind to `0.0.0.0` or expose port `8080` externally without setting `VOXFORGE_API_KEY`.
- Put VoxForge behind a TLS-terminating reverse proxy (Caddy, nginx, Cloudflare Tunnel) for remote access.
- For release integrity and self-update verification, see [CODE_SIGNING_AND_VERIFICATION.md](./CODE_SIGNING_AND_VERIFICATION.md).
