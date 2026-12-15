use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};

use crate::state::AppState;

/// Streamable HTTP POST endpoint for Model Context Protocol (MCP) JSON-RPC 2.0 requests.
/// Allows Claude Desktop, Cursor, Antigravity, and Windsurf to connect over HTTP directly.
///
/// The [`McpServer`] is built once at startup and stored in [`AppState`] — reusing it here
/// avoids per-request engine re-registration and hardware re-probing (was ~6 Arc allocs +
/// multiple Mutex write-locks on every call).
pub async fn handle_mcp_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: String,
) -> Result<Response, StatusCode> {
    let client_id = headers
        .get("x-voxforge-client-id")
        .or_else(|| headers.get("x-client-id"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("generic-agent");

    tracing::debug!(client_id, "Handling incoming MCP request over HTTP");

    if let Some(res_str) = state.mcp_server.handle_message(&body).await {
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-voxforge-client-id", client_id)
            .body(Body::from(res_str))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    } else {
        // Notification (e.g. notifications/initialized): the streamable-HTTP
        // transport expects 202 Accepted with an empty body for a message that
        // contains only notifications/responses.
        Response::builder()
            .status(StatusCode::ACCEPTED)
            .header("x-voxforge-client-id", client_id)
            .body(Body::empty())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    }
}

/// `GET /mcp` — no server-initiated stream is offered.
///
/// The streamable-HTTP transport returns every JSON-RPC response inline on
/// `POST /mcp`, so there are no server-to-client messages to push. Per the MCP
/// streamable-HTTP spec, a server that offers no SSE stream MUST answer `GET`
/// with `405 Method Not Allowed` rather than open a stream that never carries a
/// message (the legacy HTTP+SSE handshake this replaced was effectively dead).
pub async fn handle_mcp_get() -> Response {
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
    // RFC 9110 §15.5.6: a 405 response MUST list the supported methods.
    res.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST"));
    res
}
