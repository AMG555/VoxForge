use crate::state::AppState;
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderName, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use subtle::ConstantTimeEq;
use voxforge_core::error::ProblemDetails;

/// Thread-safe token-bucket rate limiter keyed by client address.
#[derive(Clone, Debug)]
pub struct RateLimiter {
    /// Requests per minute permitted per key. `0` disables limiting.
    rpm: u32,
    buckets: Arc<Mutex<HashMap<String, TokenBucket>>>,
}

#[derive(Clone, Copy, Debug)]
struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
}

impl RateLimiter {
    /// Create a rate limiter allowing `rpm` requests per minute per client key (`0` = disabled).
    pub fn new(rpm: u32) -> Self {
        Self {
            rpm,
            buckets: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Build a rate limiter from `VOXFORGE_RATE_LIMIT_RPM` (default: 600 RPM; `0` = disabled).
    pub fn from_env() -> Self {
        let rpm = std::env::var("VOXFORGE_RATE_LIMIT_RPM")
            .ok()
            .and_then(|v| v.trim().parse::<u32>().ok())
            .unwrap_or(600);
        Self::new(rpm)
    }

    pub fn limit(&self) -> u32 {
        self.rpm
    }

    /// Check and consume one request token for `client_key`.
    /// Returns `(allowed, remaining_tokens, retry_after_secs)`.
    pub fn check(&self, client_key: &str) -> (bool, u32, u64) {
        if self.rpm == 0 {
            return (true, u32::MAX, 0);
        }

        let capacity = self.rpm as f64;
        let refill_per_sec = capacity / 60.0;
        let now = Instant::now();

        let mut map = match self.buckets.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };

        // Bound map cardinality against distributed IP floods
        if map.len() > 4096 && !map.contains_key(client_key) {
            map.retain(|_, b| now.duration_since(b.last_refill).as_secs() < 120);
            if map.len() > 4096 {
                map.clear();
            }
        }

        let bucket = map.entry(client_key.to_string()).or_insert(TokenBucket {
            tokens: capacity,
            last_refill: now,
        });

        let elapsed = now.duration_since(bucket.last_refill).as_secs_f64();
        bucket.tokens = (bucket.tokens + elapsed * refill_per_sec).min(capacity);
        bucket.last_refill = now;

        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            (true, bucket.tokens.floor().max(0.0) as u32, 0)
        } else {
            let deficit = 1.0 - bucket.tokens;
            let retry_after = (deficit / refill_per_sec).ceil().max(1.0) as u64;
            (false, 0, retry_after)
        }
    }
}

/// Extract the client address from the forwarding headers, if present.
fn forwarded_client_key(req: &Request) -> Option<String> {
    if let Some(xff) = req
        .headers()
        .get("x-forwarded-for")
        .and_then(|h| h.to_str().ok())
    {
        if let Some(first) = xff
            .split(',')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(first.to_string());
        }
    }
    if let Some(real_ip) = req.headers().get("x-real-ip").and_then(|h| h.to_str().ok()) {
        let trimmed = real_ip.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Resolve the rate-limit bucket key for a request.
///
/// Forwarding headers (`X-Forwarded-For`, `X-Real-IP`) are attacker-controlled,
/// so by default the key comes from the TCP peer address, which a client cannot
/// forge. They are only preferred when the operator explicitly opts in via
/// `VOXFORGE_TRUST_PROXY=1` (i.e. the server sits behind a proxy that rewrites
/// them). Requests that reach the middleware without connect info (unit tests,
/// direct `Router::oneshot`) fall back to the forwarding headers so per-client
/// buckets still work, and finally to a shared `"local"` bucket.
fn extract_client_key(req: &Request, trust_proxy: bool) -> String {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip().to_string());

    // Behind a trusted proxy the forwarding headers carry the real client.
    if trust_proxy {
        if let Some(forwarded) = forwarded_client_key(req) {
            return forwarded;
        }
    }

    // The TCP peer address cannot be spoofed by the client.
    if let Some(ip) = peer {
        return ip;
    }

    // No peer info (unit tests, `Router::oneshot`, transports that strip it):
    // honour the forwarding headers as a best-effort per-client key.
    forwarded_client_key(req).unwrap_or_else(|| "local".to_string())
}

pub async fn rate_limit_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let limit = state.rate_limiter.limit();
    if limit == 0 {
        return next.run(req).await;
    }

    let path = req.uri().path();
    let is_rate_limited_route =
        path.starts_with("/v1/") || path == "/mcp" || path.starts_with("/mcp/");
    if !is_rate_limited_route {
        return next.run(req).await;
    }

    let client_key = extract_client_key(&req, state.trust_proxy);
    let (allowed, remaining, retry_after) = state.rate_limiter.check(&client_key);

    if !allowed {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/rate-limited".to_string(),
            title: "Too Many Requests".to_string(),
            status: StatusCode::TOO_MANY_REQUESTS.as_u16(),
            detail: format!(
                "Rate limit exceeded ({limit} requests/minute). Retry after {retry_after}s."
            ),
            instance: path.to_string(),
        };
        let mut resp = (StatusCode::TOO_MANY_REQUESTS, Json(err)).into_response();
        let headers = resp.headers_mut();
        if let Ok(v) = HeaderValue::from_str(&retry_after.to_string()) {
            headers.insert(header::RETRY_AFTER, v);
        }
        if let Ok(v) = HeaderValue::from_str(&limit.to_string()) {
            headers.insert(HeaderName::from_static("x-ratelimit-limit"), v);
        }
        headers.insert(
            HeaderName::from_static("x-ratelimit-remaining"),
            HeaderValue::from_static("0"),
        );
        return resp;
    }

    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&limit.to_string()) {
        headers.insert(HeaderName::from_static("x-ratelimit-limit"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&remaining.to_string()) {
        headers.insert(HeaderName::from_static("x-ratelimit-remaining"), v);
    }
    response
}

pub async fn request_id_and_metrics(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let req_id = req
        .headers()
        .get("x-request-id")
        .and_then(|h| h.to_str().ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let path = req.uri().path().to_string();
    state.metrics.inc_active_requests();

    let mut response = next.run(req).await;

    state.metrics.dec_active_requests();
    let status = response.status().as_u16();
    state.metrics.record_request(&path, status).await;

    if let Ok(val) = HeaderValue::from_str(&req_id) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("x-request-id"), val);
    }

    response
}

pub async fn security_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let is_docs = path == "/docs" || path.starts_with("/docs/");
    let mut response = next.run(req).await;
    let headers = response.headers_mut();

    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        if is_docs {
            HeaderValue::from_static("SAMEORIGIN")
        } else {
            HeaderValue::from_static("DENY")
        },
    );
    headers.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000; includeSubDomains"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        if is_docs {
            HeaderValue::from_static(
                "default-src 'self' https://cdn.jsdelivr.net; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://fonts.scalar.com data:; img-src 'self' data: https:; connect-src 'self' http: https:;"
            )
        } else {
            HeaderValue::from_static(
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; media-src 'self' blob: data:; connect-src 'self' blob: data: ws: wss: http: https:; img-src 'self' data: https:;"
            )
        },
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );

    response
}

pub async fn auth_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    let expected_key = match &state.api_key {
        Some(key) if !key.is_empty() => key,
        _ => return Ok(next.run(req).await),
    };

    let path = req.uri().path();
    // Allow static UI assets, health checks, metrics, and documentation without API key
    let requires_auth = path.starts_with("/v1/") || path == "/mcp" || path.starts_with("/mcp/");
    if !requires_auth {
        return Ok(next.run(req).await);
    }

    let auth_header = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok());

    let api_key_header = req
        .headers()
        .get("x-api-key")
        .or_else(|| req.headers().get("x-voxforge-api-key"))
        .and_then(|h| h.to_str().ok());

    // The API key is only accepted from the `Authorization` or `x-api-key`
    // headers. A `?api_key=`/`?token=` secret is rejected everywhere, because
    // request URIs are recorded by the trace layer, reverse proxies and the
    // browser history/referrer, so a query-string secret leaks everywhere it is
    // used. (The header-less `GET /mcp` SSE transport that needed one is gone;
    // `GET /mcp` now answers 405 and `POST /mcp` carries headers.)
    let token = auth_header
        .map(|auth| auth.strip_prefix("Bearer ").unwrap_or(auth))
        .or(api_key_header);

    let is_authorized = match token {
        Some(t) => {
            let token_bytes = t.as_bytes();
            let expected_bytes = expected_key.as_bytes();
            token_bytes.ct_eq(expected_bytes).into()
        }
        None => false,
    };

    if is_authorized {
        Ok(next.run(req).await)
    } else {
        let err = ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/unauthorized".to_string(),
            title: "Unauthorized".to_string(),
            status: StatusCode::UNAUTHORIZED.as_u16(),
            detail: "Invalid or missing Bearer API token or x-api-key".to_string(),
            instance: path.to_string(),
        };
        Err((StatusCode::UNAUTHORIZED, Json(err)))
    }
}

/// True when a browser `Origin` header value is permitted to call the API.
///
/// Loopback origins are matched on the *exact* host, not a string prefix: a
/// prefix test let `http://localhost.evil.com` (and `127.0.0.1.evil.com`) pass
/// as if they were the local workstation.
pub(crate) fn is_allowed_origin(origin_str: &str) -> bool {
    let lower = origin_str.trim().to_ascii_lowercase();
    // Exact host check for loopback and Tauri webview origins so spoofs like
    // `http://tauri.localhost.evil.com` or `http://localhost.evil.com` fail.
    if let Some(rest) = lower
        .strip_prefix("tauri://")
        .or_else(|| lower.strip_prefix("http://"))
        .or_else(|| lower.strip_prefix("https://"))
    {
        // Authority ends at the first path/query/fragment delimiter.
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        // Drop userinfo, then the port.
        let host_port = authority.rsplit('@').next().unwrap_or(authority);
        let host = if let Some(bracketed) = host_port.strip_prefix('[') {
            // IPv6 literal, e.g. `[::1]:8080`.
            match bracketed.split(']').next() {
                Some(inner) => inner,
                None => return false,
            }
        } else {
            host_port.split(':').next().unwrap_or("")
        };
        return matches!(host, "localhost" | "127.0.0.1" | "::1" | "tauri.localhost");
    }

    // Non-browser editor/desktop shell schemes without DNS authority.
    const EDITOR_SCHEME_PREFIXES: &[&str] = &["vscode-webview://", "app://"];
    EDITOR_SCHEME_PREFIXES.iter().any(|p| lower.starts_with(p))
}

/// True when `origin` is explicitly allowed by configuration or matches the
/// request's `Host` (same-origin deployment behind a reverse proxy).
pub(crate) fn origin_allowed_for_request(origin: &str, host_header: Option<&str>) -> bool {
    let origin = origin.trim();
    if origin.is_empty() || origin.eq_ignore_ascii_case("null") {
        return false;
    }
    if is_allowed_origin(origin) {
        return true;
    }
    if let Ok(allowed) = std::env::var("VOXFORGE_ALLOWED_ORIGINS") {
        if allowed
            .split(',')
            .any(|item| item.trim().eq_ignore_ascii_case(origin))
        {
            return true;
        }
    }
    if let Some(host) = host_header {
        if let Ok(uri) = origin.parse::<axum::http::Uri>() {
            if let Some(authority) = uri.authority() {
                return authority.as_str().eq_ignore_ascii_case(host.trim());
            }
        }
    }
    false
}

pub(crate) fn request_origin_allowed(headers: &axum::http::HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|h| h.to_str().ok()) else {
        return true;
    };
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
    origin_allowed_for_request(origin, host)
}

/// Reject cross-origin state-changing requests and cross-site fetches. This is
/// the CSRF boundary for the default no-API-key local server: a malicious
/// website must not be able to drive restart/update/model-install/sidecar
/// endpoints with a simple POST.
fn enforce_same_origin_mutation(req: &Request) -> Result<(), (StatusCode, Json<ProblemDetails>)> {
    let method = req.method();
    if matches!(
        *method,
        axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
    ) {
        return Ok(());
    }

    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok());
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|h| h.to_str().ok());

    if let Some(origin) = origin {
        if !origin_allowed_for_request(origin, host) {
            return Err(forbidden_origin(req.uri().path()));
        }
        // WebView2 / Chromium emit `Sec-Fetch-Site: cross-site` when the desktop
        // bundle origin (`http://tauri.localhost` / `tauri://localhost`) calls the
        // embedded `http://127.0.0.1:8080` API. Trust the validated forbidden
        // `Origin` header rather than rejecting legitimate desktop mutations.
        return Ok(());
    }

    if req
        .headers()
        .get("sec-fetch-site")
        .and_then(|h| h.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("cross-site"))
        .unwrap_or(false)
    {
        return Err(forbidden_origin(req.uri().path()));
    }

    Ok(())
}

fn forbidden_origin(path: &str) -> (StatusCode, Json<ProblemDetails>) {
    (
        StatusCode::FORBIDDEN,
        Json(ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/forbidden-origin".to_string(),
            title: "Cross-Origin Request Blocked".to_string(),
            status: StatusCode::FORBIDDEN.as_u16(),
            detail: "Cross-origin state-changing requests are not permitted.".to_string(),
            instance: path.to_string(),
        }),
    )
}

/// Protect local endpoints against DNS rebinding and malicious browser origins.
pub async fn host_validation(
    req: Request,
    next: Next,
) -> Result<Response, (StatusCode, Json<ProblemDetails>)> {
    if let Some(host) = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
    {
        let host_trimmed = host.trim();
        let hostname = if let Some(bracketed) = host_trimmed.strip_prefix('[') {
            bracketed
                .split(']')
                .next()
                .map(|inner| format!("[{inner}]"))
                .unwrap_or_default()
        } else {
            host_trimmed
                .split(':')
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        };

        let is_local = hostname == "localhost"
            || hostname == "127.0.0.1"
            || hostname == "[::1]"
            || hostname.ends_with(".localhost")
            || hostname.is_empty();

        let allowed_env = std::env::var("VOXFORGE_ALLOWED_HOSTS").unwrap_or_default();
        let is_allowed_by_env = !allowed_env.is_empty()
            && allowed_env
                .split(',')
                .any(|allowed| allowed.trim().eq_ignore_ascii_case(&hostname));

        if !is_local && !is_allowed_by_env {
            let err = ProblemDetails {
                problem_type: "https://www.voxforge.run.place/errors/forbidden-host".to_string(),
                title: "Invalid Host Header".to_string(),
                status: StatusCode::FORBIDDEN.as_u16(),
                detail: format!(
                    "Host '{}' is not permitted. Blocked to prevent DNS rebinding attacks.",
                    hostname
                ),
                instance: req.uri().path().to_string(),
            };
            return Err((StatusCode::FORBIDDEN, Json(err)));
        }
    }

    enforce_same_origin_mutation(&req)?;

    Ok(next.run(req).await)
}

/// Rewrite Axum's built-in extractor rejections (`Json`, `Path`, `Query`, body-limit)
/// into the API-wide RFC 9457 problem-details shape.
///
/// Rejections are emitted by the extractors before a handler runs, so they never pass
/// through the handlers' own error mapping and arrive as `text/plain`. Every other
/// response on this API is JSON problem-details, so a client that parses that contract
/// would choke on a malformed body. This converts only `text/plain` 400/413/415/422
/// responses (the shapes Axum's rejections use); handler-produced responses are JSON
/// and pass through untouched.
pub async fn problem_details_for_rejections(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let res = next.run(req).await;

    let status = res.status();
    let is_rejection_status = matches!(
        status,
        StatusCode::BAD_REQUEST
            | StatusCode::PAYLOAD_TOO_LARGE
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
            | StatusCode::UNPROCESSABLE_ENTITY
    );
    if !is_rejection_status {
        return res;
    }

    let is_plain_text = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.starts_with("text/plain"))
        .unwrap_or(false);
    if !is_plain_text {
        return res;
    }

    let (parts, body) = res.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024)
        .await
        .unwrap_or_default();
    let detail = String::from_utf8_lossy(&bytes).trim().to_string();

    let problem = ProblemDetails {
        problem_type: format!(
            "https://www.voxforge.run.place/errors/{}",
            match status {
                StatusCode::PAYLOAD_TOO_LARGE => "payload-too-large",
                StatusCode::UNSUPPORTED_MEDIA_TYPE => "unsupported-media-type",
                StatusCode::UNPROCESSABLE_ENTITY => "unprocessable-entity",
                _ => "invalid-request",
            }
        ),
        title: match status {
            StatusCode::PAYLOAD_TOO_LARGE => "Payload Too Large",
            StatusCode::UNSUPPORTED_MEDIA_TYPE => "Unsupported Media Type",
            StatusCode::UNPROCESSABLE_ENTITY => "Unprocessable Entity",
            _ => "Invalid Request",
        }
        .to_string(),
        status: status.as_u16(),
        detail: if detail.is_empty() {
            "The request could not be parsed or was rejected before processing.".to_string()
        } else {
            detail
        },
        instance: path,
    };

    let mut response = Json(problem).into_response();
    *response.status_mut() = status;
    // Preserve request-id / CORS headers emitted by outer layers.
    for (name, value) in parts.headers.iter() {
        if name == header::CONTENT_TYPE {
            continue;
        }
        response.headers_mut().append(name, value.clone());
    }
    response
}
