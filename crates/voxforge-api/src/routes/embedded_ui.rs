use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
};

#[cfg(feature = "embedded-ui")]
#[derive(rust_embed::RustEmbed)]
#[folder = "ui_dist/"]
pub struct UiAssets;

/// Top-level path segments owned by the HTTP API. A request under one of these
/// prefixes must never fall back to the SPA shell: an unmatched API path has to
/// answer with a JSON 404 so a client can tell "endpoint does not exist" apart
/// from a page that happens to return HTTP 200 `text/html`.
const RESERVED_API_PREFIXES: [&str; 7] = [
    "v1",
    "mcp",
    "health",
    "metrics",
    "openapi.json",
    "docs",
    "favicon.ico",
];

fn is_reserved_api_path(path: &str) -> bool {
    let first = path.split('/').next().unwrap_or("");
    RESERVED_API_PREFIXES
        .iter()
        .any(|prefix| first.eq_ignore_ascii_case(prefix))
}

pub async fn static_handler(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    let path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    #[cfg(feature = "embedded-ui")]
    {
        match UiAssets::get(path) {
            Some(content) => {
                let mime = mime_guess::from_path(path).first_or_octet_stream();
                let cache_header = if path.starts_with("assets/") {
                    "public, max-age=31536000, immutable"
                } else if matches!(
                    path,
                    "favicon.ico"
                        | "favicon.svg"
                        | "logo.png"
                        | "logo.svg"
                        | "apple-touch-icon.png"
                        | "manifest.json"
                        | "robots.txt"
                        | "sitemap.xml"
                ) {
                    "public, max-age=86400"
                } else {
                    "no-cache, no-store, must-revalidate"
                };

                return (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, mime.as_ref()),
                        (header::CACHE_CONTROL, cache_header),
                    ],
                    content.data,
                )
                    .into_response();
            }
            None if is_reserved_api_path(path) => {}
            None => {
                // Single Page Application (SPA) fallback:
                // Route all unknown non-API paths back to index.html
                return match UiAssets::get("index.html") {
                    Some(content) => (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                            (header::CACHE_CONTROL, "no-cache, no-store, must-revalidate"),
                        ],
                        content.data,
                    )
                        .into_response(),
                    None => (
                        StatusCode::NOT_FOUND,
                        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                        "VoxForge UI bundle not found in binary distribution. Build UI with 'npm run build'.",
                    )
                        .into_response(),
                };
            }
        }
    }

    if is_reserved_api_path(path) {
        // Unknown API path: answer as JSON so a mistyped or removed
        // endpoint is a clear 404 rather than a 200 HTML page.
        let body = serde_json::json!({
            "type": "about:blank",
            "title": "Not Found",
            "status": 404,
            "detail": format!("No API route matches '/{path}'"),
        })
        .to_string();
        return (
            StatusCode::NOT_FOUND,
            [
                (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                (header::CACHE_CONTROL, "no-cache, no-store, must-revalidate"),
            ],
            body,
        )
            .into_response();
    }

    let body = serde_json::json!({
        "type": "about:blank",
        "title": "Not Found",
        "status": 404,
        "detail": "Embedded web UI is disabled in this desktop build; API documentation is available at /docs.",
    })
    .to_string();
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache, no-store, must-revalidate"),
        ],
        body,
    )
        .into_response()
}
