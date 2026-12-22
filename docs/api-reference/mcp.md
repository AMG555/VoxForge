# MCP over HTTP API Reference

VoxForge exposes a single shared `Arc<McpServer>` singleton over both stdio (`voxforge mcp`) and Streamable HTTP (`/mcp`).

| Method | Path | Description |
|---|---|---|
| `POST` | `/mcp` | Send a JSON-RPC 2.0 MCP request (`initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`). |
| `GET` | `/mcp` | Returns `405 Method Not Allowed` (server does not expose an SSE stream on GET). |

For the full list of **19 tools**, **4 resources**, and **2 prompts**, see [docs/mcp.md](../mcp.md).
