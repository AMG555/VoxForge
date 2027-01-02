//! Route inventory for the OpenAPI document.
//!
//! The hand-written part of the spec (`routes::docs::curated_spec`) only covers
//! the operations worth describing in detail. Everything else used to be absent
//! from `/openapi.json`, so `/docs` silently under-reported the API surface.
//!
//! `ROUTE_OPERATIONS` is the complete list of operations served by
//! `build_api_router()`, and `complete_spec` fills in a summary for every one
//! that the curated document does not describe. The unit tests at the bottom
//! parse `mod.rs` and fail if the table and the router ever disagree in either
//! direction, so the document cannot drift again without a red test.

use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub(crate) struct RouteOperation {
    pub path: &'static str,
    /// Lower-case HTTP verb, as used by OpenAPI path items.
    pub method: &'static str,
    pub tag: &'static str,
    pub summary: &'static str,
}

pub(crate) const TAG_DESCRIPTIONS: &[(&str, &str)] = &[
    ("Health", "System health and readiness diagnostics"),
    (
        "Diagnostics",
        "API documentation, metrics, and static assets",
    ),
    ("Models", "Installed and supported neural TTS engines"),
    ("Voices", "Available voice profiles and acoustic properties"),
    (
        "Voice Cloning",
        "Reference-conditioned cloning, persisted profiles, and speaker verification",
    ),
    (
        "Voice Identity",
        "Portable voice identities shared across engines",
    ),
    (
        "Speech",
        "Synthesis, transcription, refinement, and dubbing",
    ),
    (
        "Pronunciation",
        "Pronunciation overrides applied before synthesis",
    ),
    ("Media", "Video and audio muxing and export"),
    ("Pipeline", "Modular DSP and audio graph processing"),
    (
        "Quality Assurance",
        "A/B voice testing and objective audio quality metrics",
    ),
    ("Jobs", "Longform checkpoints and manuscript parsing"),
    ("Telephony", "Twilio media stream gateway"),
    ("Benchmarks", "Engine benchmarking runs and stored results"),
    ("Voice CI", "Regression baselines for voice quality"),
    ("Workers", "Distributed cluster workers"),
    ("System", "Updates, runtime setup, and host diagnostics"),
    (
        "Model Context Protocol",
        "Streamable HTTP transport for AI agent tooling",
    ),
];

const GET: &str = "get";
const POST: &str = "post";
const DELETE: &str = "delete";

pub(crate) const ROUTE_OPERATIONS: &[RouteOperation] = &[
    // Diagnostics
    op("/favicon.ico", GET, "Diagnostics", "Site favicon"),
    op(
        "/docs",
        GET,
        "Diagnostics",
        "Interactive API reference (Scalar)",
    ),
    op(
        "/openapi.json",
        GET,
        "Diagnostics",
        "This OpenAPI 3.1 document",
    ),
    op("/metrics", GET, "Diagnostics", "Prometheus metrics"),
    // Health
    op("/health", GET, "Health", "Liveness probe"),
    op("/health/ready", GET, "Health", "Readiness probe"),
    // Models
    op("/v1/models", GET, "Models", "List TTS models"),
    op("/v1/catalog/models", GET, "Models", "List catalog models"),
    op(
        "/v1/catalog/models/{id}",
        GET,
        "Models",
        "Get a catalog model",
    ),
    op(
        "/v1/catalog/models/{id}",
        DELETE,
        "Models",
        "Uninstall a catalog model",
    ),
    op(
        "/v1/catalog/models/{id}/install",
        POST,
        "Models",
        "Install a catalog model",
    ),
    op(
        "/v1/catalog/max-setup",
        GET,
        "Models",
        "Get tier-aware one-click max setup plan",
    ),
    op(
        "/v1/catalog/max-setup/install",
        POST,
        "Models",
        "Install every missing model in the max setup plan",
    ),
    op(
        "/v1/catalog/installs",
        GET,
        "Models",
        "List live model installs",
    ),
    op(
        "/v1/catalog/installs/{id}",
        GET,
        "Models",
        "Get live install progress",
    ),
    // Voices
    op("/v1/voices", GET, "Voices", "List voice profiles"),
    op(
        "/v1/voices/design",
        POST,
        "Voices",
        "Design a synthetic voice from a text description",
    ),
    op(
        "/v1/voices/import",
        POST,
        "Voices",
        "Import a portable voice persona bundle",
    ),
    op(
        "/v1/voices/{id}/export",
        GET,
        "Voices",
        "Export a voice persona as a portable bundle",
    ),
    op(
        "/v1/voices/{id}/compose",
        POST,
        "Voices",
        "Compose speech in a saved character",
    ),
    // Voice cloning
    op(
        "/v1/voices/clone",
        POST,
        "Voice Cloning",
        "Clone a voice from reference audio",
    ),
    op(
        "/v1/voices/fetch-url",
        POST,
        "Voice Cloning",
        "Fetch reference audio from a URL",
    ),
    op(
        "/v1/voices/assess",
        POST,
        "Voice Cloning",
        "Assess reference audio before cloning",
    ),
    op(
        "/v1/voices/clean",
        POST,
        "Voice Cloning",
        "Preview a non-destructive cleaned reference clip",
    ),
    op(
        "/v1/voices/verify",
        POST,
        "Voice Cloning",
        "Verify speaker identity against a reference",
    ),
    op(
        "/v1/voices/profiles",
        GET,
        "Voice Cloning",
        "List persisted cloning profiles",
    ),
    op(
        "/v1/voices/profiles/{id}",
        GET,
        "Voice Cloning",
        "Get a cloning profile",
    ),
    op(
        "/v1/voices/profiles/{id}",
        DELETE,
        "Voice Cloning",
        "Delete a cloning profile",
    ),
    op(
        "/v1/voices/profiles/{id}/refine",
        POST,
        "Voice Cloning",
        "Refine a cloning profile from new audio",
    ),
    op(
        "/v1/voices/profiles/{id}/export",
        GET,
        "Voice Cloning",
        "Export a cloning profile bundle",
    ),
    op(
        "/v1/voices/profiles/{id}/voxpack",
        POST,
        "Voice Cloning",
        "Bake and export a portable .voxpack voice pack",
    ),
    op(
        "/v1/voices/profiles/compare",
        POST,
        "Voice Cloning",
        "Compare two cloning profiles",
    ),
    op(
        "/v1/voices/profiles/blend",
        POST,
        "Voice Cloning",
        "Blend cloning profiles into one",
    ),
    op(
        "/v1/audio/check",
        POST,
        "Speech",
        "Inspect an audio signal for clipping, DC offset, and silence",
    ),
    // Voice identities
    op(
        "/v1/voice-identities",
        GET,
        "Voice Identity",
        "List voice identities",
    ),
    op(
        "/v1/voice-identities",
        POST,
        "Voice Identity",
        "Register a voice identity",
    ),
    op(
        "/v1/voice-identities/{id}",
        GET,
        "Voice Identity",
        "Get a voice identity",
    ),
    op(
        "/v1/voice-identities/{id}",
        DELETE,
        "Voice Identity",
        "Delete a voice identity",
    ),
    // Speech
    op("/v1/audio/speech", POST, "Speech", "Synthesize speech"),
    op(
        "/v1/audio/speech/stream",
        POST,
        "Speech",
        "Synthesize speech as a chunked stream",
    ),
    op(
        "/v1/audio/speech/ws",
        GET,
        "Speech",
        "Synthesize over a WebSocket stream",
    ),
    op(
        "/v1/audio/transcriptions",
        POST,
        "Speech",
        "Transcribe audio to text",
    ),
    op("/v1/asr/engines", GET, "Speech", "List ASR engines"),
    op(
        "/v1/audio/refine",
        POST,
        "Speech",
        "Strip filler words and Whisper loops from a transcript",
    ),
    op(
        "/v1/audio/dub",
        POST,
        "Speech",
        "Dub a multi-speaker script",
    ),
    op(
        "/v1/audio/dub/stream",
        POST,
        "Speech",
        "Dub a multi-speaker script with NDJSON per-line progress",
    ),
    op(
        "/v1/audio/batch",
        POST,
        "Speech",
        "Render a line batch into a named WAV ZIP with SRT and manifest",
    ),
    op(
        "/v1/audio/speech-to-speech",
        POST,
        "Speech",
        "Convert speech into a target voice",
    ),
    op(
        "/v1/audio/voice-conversion",
        POST,
        "Speech",
        "Convert speech into a target voice (alias)",
    ),
    op(
        "/v1/audio/watermark",
        POST,
        "Speech",
        "Embed an inaudible provenance watermark",
    ),
    op(
        "/v1/audio/verify-watermark",
        POST,
        "Speech",
        "Verify an embedded provenance watermark",
    ),
    // Media
    op(
        "/v1/video/mux",
        POST,
        "Media",
        "Mux a video with a voiceover audio track into an MP4",
    ),
    // Pronunciation
    op(
        "/v1/pronunciation/dictionary",
        GET,
        "Pronunciation",
        "List pronunciation overrides",
    ),
    op(
        "/v1/pronunciation/dictionary",
        POST,
        "Pronunciation",
        "Create or replace a pronunciation override",
    ),
    op(
        "/v1/pronunciation/dictionary/{term}",
        DELETE,
        "Pronunciation",
        "Delete a pronunciation override",
    ),
    op(
        "/v1/pronunciation/dictionary/import",
        POST,
        "Pronunciation",
        "Import a lexicon (PLS or JSON)",
    ),
    op(
        "/v1/pronunciation/dictionary/export",
        GET,
        "Pronunciation",
        "Export the lexicon",
    ),
    op(
        "/v1/pronunciation/apply",
        POST,
        "Pronunciation",
        "Apply overrides to a transcript",
    ),
    // Pipeline and QA
    op(
        "/v1/pipeline/assets",
        POST,
        "Pipeline",
        "Upload a temporary background audio asset",
    ),
    op(
        "/v1/pipeline/execute",
        POST,
        "Pipeline",
        "Execute an audio graph pipeline",
    ),
    op(
        "/v1/pipelines",
        GET,
        "Pipeline",
        "List saved pipeline definitions",
    ),
    op(
        "/v1/pipelines",
        POST,
        "Pipeline",
        "Create or update a saved pipeline definition",
    ),
    op(
        "/v1/pipelines/{id}",
        GET,
        "Pipeline",
        "Get a saved pipeline definition",
    ),
    op(
        "/v1/pipelines/{id}",
        DELETE,
        "Pipeline",
        "Delete a saved pipeline definition",
    ),
    op(
        "/v1/qa/ab-test",
        POST,
        "Quality Assurance",
        "Run an A/B voice model evaluation",
    ),
    // Jobs
    op(
        "/v1/jobs/checkpoints",
        GET,
        "Jobs",
        "List longform synthesis checkpoints",
    ),
    op(
        "/v1/jobs/checkpoint",
        POST,
        "Jobs",
        "Create a synthesis checkpoint",
    ),
    op(
        "/v1/jobs/parse-manuscript",
        POST,
        "Jobs",
        "Parse a manuscript into speaker segments",
    ),
    op(
        "/v1/jobs/{id}/resume",
        POST,
        "Jobs",
        "Resume a checkpointed job",
    ),
    op(
        "/v1/jobs/{id}/complete",
        POST,
        "Jobs",
        "Mark a chapter complete in a checkpointed job",
    ),
    // Telephony
    op(
        "/v1/telephony/twilio/stream",
        GET,
        "Telephony",
        "Twilio media stream WebSocket gateway",
    ),
    // Benchmarks
    op(
        "/v1/benchmark/results",
        GET,
        "Benchmarks",
        "List stored benchmark results",
    ),
    op(
        "/v1/benchmark/run",
        POST,
        "Benchmarks",
        "Run an engine benchmark",
    ),
    // Voice CI
    op(
        "/v1/voice-ci/profiles",
        GET,
        "Voice CI",
        "List voice CI profiles",
    ),
    op(
        "/v1/voice-ci/profiles",
        POST,
        "Voice CI",
        "Create a voice CI profile",
    ),
    op(
        "/v1/voice-ci/compare",
        POST,
        "Voice CI",
        "Compare a synthesis against its CI baseline",
    ),
    // Workers
    op("/v1/workers", GET, "Workers", "List cluster workers"),
    op(
        "/v1/workers/register",
        POST,
        "Workers",
        "Register a cluster worker",
    ),
    op("/v1/workers/{id}", GET, "Workers", "Get a cluster worker"),
    op(
        "/v1/workers/{id}",
        DELETE,
        "Workers",
        "Remove a cluster worker",
    ),
    op(
        "/v1/workers/{id}/heartbeat",
        POST,
        "Workers",
        "Worker heartbeat",
    ),
    // MCP
    op(
        "/mcp",
        POST,
        "Model Context Protocol",
        "Execute MCP JSON-RPC 2.0 requests",
    ),
    op(
        "/mcp",
        GET,
        "Model Context Protocol",
        "Streamable HTTP endpoint (returns 405; use POST /mcp)",
    ),
    // System
    op(
        "/v1/system/update",
        GET,
        "System",
        "Check for software updates",
    ),
    op(
        "/v1/system/update/apply",
        POST,
        "System",
        "Download and apply a signed update",
    ),
    op(
        "/v1/system/update/progress",
        GET,
        "System",
        "Inspect live self-update progress",
    ),
    op(
        "/v1/system/restart",
        POST,
        "System",
        "Restart the server process",
    ),
    op(
        "/v1/system/runtimes",
        GET,
        "System",
        "Inspect local runtimes and sidecar status",
    ),
    op(
        "/v1/system/sidecar/start",
        POST,
        "System",
        "Start the neural sidecar",
    ),
    op(
        "/v1/system/sidecar/prewarm",
        POST,
        "System",
        "Prewarm the neural sidecar in the background",
    ),
    op(
        "/v1/system/runtimes/install",
        POST,
        "System",
        "Install an allowlisted Python runtime package",
    ),
    op(
        "/v1/system/runtimes/install-native",
        POST,
        "System",
        "Install a native runtime (Piper)",
    ),
    op(
        "/v1/system/setup-status",
        GET,
        "System",
        "First-run setup status",
    ),
    op(
        "/v1/system/setup/config",
        POST,
        "System",
        "Save setup configuration",
    ),
    op(
        "/v1/system/setup/probe-python",
        POST,
        "System",
        "Probe a Python interpreter",
    ),
    op(
        "/v1/system/setup/test-remote",
        POST,
        "System",
        "Test a remote sidecar endpoint",
    ),
    op(
        "/v1/system/setup/install",
        POST,
        "System",
        "Start managed environment provisioning",
    ),
    op(
        "/v1/system/setup/progress",
        GET,
        "System",
        "Provisioning progress",
    ),
    op(
        "/v1/system/setup/cancel",
        POST,
        "System",
        "Cancel provisioning",
    ),
];

const fn op(
    path: &'static str,
    method: &'static str,
    tag: &'static str,
    summary: &'static str,
) -> RouteOperation {
    RouteOperation {
        path,
        method,
        tag,
        summary,
    }
}

fn operation_id(method: &str, path: &str) -> String {
    let mut id = String::with_capacity(method.len() + path.len() + 1);
    id.push_str(method);
    for ch in path.chars() {
        if ch.is_ascii_alphanumeric() {
            id.push(ch);
        } else {
            id.push('_');
        }
    }
    id
}

/// Adds every served operation the curated document does not describe, plus the
/// tag list and the truthful `security` shape (auth is only enforced when the
/// deployment configures an API key).
pub(crate) fn complete_spec(mut spec: Value) -> Value {
    {
        let paths = spec
            .get_mut("paths")
            .and_then(Value::as_object_mut)
            .expect("OpenAPI document must contain a paths object");

        for route in ROUTE_OPERATIONS {
            let item = paths
                .entry(route.path.to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            let item = item
                .as_object_mut()
                .expect("OpenAPI path item must be an object");
            item.entry(route.method.to_string()).or_insert_with(|| {
                json!({
                    "tags": [route.tag],
                    "summary": route.summary,
                    "operationId": operation_id(route.method, route.path),
                    "responses": {
                        "200": { "description": "Successful response" }
                    }
                })
            });
        }

        // `/v1/*` and `/mcp` are gated only when an API key is configured, so
        // each operation accepts a Bearer token, an x-api-key, or anonymous
        // access on an unsecured local install.
        for (path, item) in paths.iter_mut() {
            if !(path.starts_with("/v1/") || path == "/mcp") {
                continue;
            }
            let Some(item) = item.as_object_mut() else {
                continue;
            };
            for operation in item.values_mut() {
                if let Some(operation) = operation.as_object_mut() {
                    operation.insert(
                        "security".to_string(),
                        json!([{ "BearerAuth": [] }, { "ApiKeyAuth": [] }, {}]),
                    );
                }
            }
        }
    }

    let mut tags = spec
        .get("tags")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let described: HashSet<String> = tags
        .iter()
        .filter_map(|tag| tag.get("name").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    for (name, description) in TAG_DESCRIPTIONS {
        if !described.contains(*name) {
            tags.push(json!({ "name": name, "description": description }));
        }
    }
    spec["tags"] = Value::Array(tags);

    spec
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    const METHODS: [&str; 5] = ["get", "post", "put", "patch", "delete"];

    fn is_identifier_byte(byte: u8) -> bool {
        byte.is_ascii_alphanumeric() || byte == b'_'
    }

    /// Enumerates `(path, method)` pairs from the `.route(...)` chain in `mod.rs`.
    fn router_operations(source: &str) -> BTreeSet<(String, String)> {
        let mut found = BTreeSet::new();
        let mut rest = source;
        while let Some(call_start) = rest.find(".route(") {
            rest = &rest[call_start + ".route(".len()..];
            let open_quote = rest.find('"').expect("route path must be a string literal");
            let after_quote = &rest[open_quote + 1..];
            let close_quote = after_quote
                .find('"')
                .expect("route path must be a closed string literal");
            let path = &after_quote[..close_quote];

            let segment_end = rest.find(".route(").unwrap_or(rest.len());
            let segment = &rest[..segment_end];
            let mut methods_found = 0usize;
            for method in METHODS {
                let needle = format!("{method}(");
                let mut cursor = 0usize;
                while let Some(offset) = segment[cursor..].find(&needle) {
                    let absolute = cursor + offset;
                    if absolute == 0 || !is_identifier_byte(segment.as_bytes()[absolute - 1]) {
                        found.insert((path.to_string(), method.to_string()));
                        methods_found += 1;
                    }
                    cursor = absolute + needle.len();
                }
            }
            assert!(
                methods_found > 0,
                "could not find an HTTP method for route {path}"
            );
            rest = &rest[segment_end..];
        }
        assert!(!found.is_empty(), "no routes parsed from mod.rs");
        found
    }

    fn documented_operations() -> BTreeSet<(String, String)> {
        ROUTE_OPERATIONS
            .iter()
            .map(|route| (route.path.to_string(), route.method.to_string()))
            .collect()
    }

    #[test]
    fn route_table_has_no_duplicate_entries() {
        assert_eq!(
            documented_operations().len(),
            ROUTE_OPERATIONS.len(),
            "ROUTE_OPERATIONS contains a duplicated path/method pair"
        );
    }

    #[test]
    fn route_table_matches_the_router() {
        let router = router_operations(include_str!("mod.rs"));
        let documented = documented_operations();

        let missing: Vec<_> = router.difference(&documented).collect();
        let stale: Vec<_> = documented.difference(&router).collect();

        assert!(
            missing.is_empty(),
            "served by build_api_router() but absent from ROUTE_OPERATIONS: {missing:?}"
        );
        assert!(
            stale.is_empty(),
            "listed in ROUTE_OPERATIONS but not served: {stale:?}"
        );
    }

    #[test]
    fn generated_spec_documents_every_route() {
        let spec = complete_spec(crate::routes::docs::curated_spec());
        let paths = spec["paths"].as_object().expect("paths object");

        let mut documented = BTreeSet::new();
        for (path, item) in paths {
            for method in item.as_object().expect("path item").keys() {
                if METHODS.contains(&method.as_str()) {
                    documented.insert((path.clone(), method.clone()));
                }
            }
        }

        let router = router_operations(include_str!("mod.rs"));
        assert_eq!(
            documented, router,
            "the generated document and the router disagree"
        );

        for (path, method) in &documented {
            let operation = &paths[path][method];
            assert!(
                operation.get("summary").and_then(Value::as_str).is_some(),
                "{method} {path} is undocumented"
            );
            assert!(
                operation
                    .get("responses")
                    .and_then(Value::as_object)
                    .is_some_and(|responses| !responses.is_empty()),
                "{method} {path} declares no responses"
            );
        }
    }

    #[test]
    fn every_operation_is_tagged_with_a_described_tag() {
        let spec = complete_spec(crate::routes::docs::curated_spec());
        let described: HashSet<&str> = spec["tags"]
            .as_array()
            .expect("tags")
            .iter()
            .filter_map(|tag| tag.get("name").and_then(Value::as_str))
            .collect();

        for (path, item) in spec["paths"].as_object().expect("paths") {
            for (method, operation) in item.as_object().expect("path item") {
                if !METHODS.contains(&method.as_str()) {
                    continue;
                }
                let tags = operation["tags"].as_array().unwrap_or_else(|| {
                    panic!("{method} {path} has no tags");
                });
                for tag in tags {
                    let name = tag.as_str().expect("tag name");
                    assert!(described.contains(name), "undescribed tag {name}");
                }
            }
        }
    }
}
