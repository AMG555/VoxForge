// Verbatim tests extracted from former `routes/system.rs`.
use super::runtime_probe::*;
use super::self_restart::*;
use super::sidecar_lifecycle::*;
use super::updates::*;
use super::*;
use axum::{http::StatusCode, routing::get, Json, Router};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

#[test]
fn test_semver_parsing_and_comparison() {
    assert_eq!(parse_semver("v0.6.0"), Some((0, 6, 0, false)));
    assert_eq!(parse_semver("0.5.0"), Some((0, 5, 0, false)));
    assert_eq!(parse_semver("1.2.3-rc.1"), Some((1, 2, 3, true)));
    assert_eq!(parse_semver(""), None);

    assert!(is_newer_version("0.5.0", "0.6.0"));
    assert!(is_newer_version("0.5.0", "v0.5.1"));
    assert!(is_newer_version("0.6.0-rc.1", "0.6.0"));
    assert!(!is_newer_version("0.6.0", "0.6.0"));
    assert!(!is_newer_version("0.6.0", "0.5.0"));
    assert!(!is_newer_version("0.6.0", "0.6.0-rc.1"));

    // Pre-release to pre-release precedence (semver §11): a later rc is
    // newer; numeric identifiers rank below alphanumeric ones.
    assert!(is_newer_version("1.0.0-rc.1", "1.0.0-rc.2"));
    assert!(!is_newer_version("1.0.0-rc.2", "1.0.0-rc.1"));
    assert!(is_newer_version("1.0.0-rc.9", "1.0.0-rc.10"));
    assert!(is_newer_version("1.0.0-alpha", "1.0.0-beta"));
    assert!(is_newer_version("1.0.0-alpha", "1.0.0-alpha.1"));
}

#[test]
fn test_update_progress_percent_and_defaults() {
    assert_eq!(compute_update_percent(0, None), None);
    assert_eq!(compute_update_percent(10, Some(0)), None);
    assert_eq!(compute_update_percent(50, Some(100)), Some(50.0));
    assert_eq!(compute_update_percent(200, Some(100)), Some(100.0));

    let idle = UpdateProgress::default();
    assert!(!idle.active);
    assert_eq!(idle.phase, "idle");
    assert_eq!(idle.bytes_downloaded, 0);
    assert_eq!(idle.percent, None);
}

#[tokio::test]
async fn test_update_progress_handler_returns_live_state() {
    begin_update_progress("downloading", "Downloading test.bin…").await;
    set_update_progress(|p| {
        p.asset_name = "test.bin".to_string();
        p.bytes_downloaded = 25;
        p.total_bytes = Some(100);
        p.percent = compute_update_percent(25, Some(100));
    })
    .await;

    let Json(snapshot) = get_update_progress().await;
    assert!(snapshot.active);
    assert_eq!(snapshot.phase, "downloading");
    assert_eq!(snapshot.bytes_downloaded, 25);
    assert_eq!(snapshot.total_bytes, Some(100));
    assert_eq!(snapshot.percent, Some(25.0));
    assert_eq!(snapshot.message, "Downloading test.bin…");
    assert!(!snapshot.updated_at.is_empty());

    set_update_progress(|p| {
        *p = UpdateProgress::default();
    })
    .await;
}

#[test]
fn test_parse_checksums_txt_extracts_exact_asset_hash() {
    let content = "\
f82d8e7479d0c4d0a55eb522abc4eed38bdc926a6f56c1f46c37ae59e3f79f0f  voxforge-windows-x86_64.exe\n\
0AA4BD3F6243ECDF8F87520B1D06DCC049F1DBFAA1BA457C5AFD20345B5A778F *./VoxForge_Setup_x64.exe\n";

    assert_eq!(
        parse_checksums_txt(content, "voxforge-windows-x86_64.exe").as_deref(),
        Some("f82d8e7479d0c4d0a55eb522abc4eed38bdc926a6f56c1f46c37ae59e3f79f0f")
    );
    assert_eq!(
        parse_checksums_txt(content, "VoxForge_Setup_x64.exe").as_deref(),
        Some("0aa4bd3f6243ecdf8f87520b1d06dcc049f1dbfaa1ba457c5afd20345b5a778f")
    );
    assert_eq!(parse_checksums_txt(content, "missing.exe"), None);
}

#[test]
fn test_trusted_download_url_allowlist() {
    assert!(is_trusted_release_download_url(
        "https://github.com/AMG555/VoxForge/releases/download/v0.6.0/voxforge.exe",
        DEFAULT_RELEASE_API_URL
    ));
    assert!(is_trusted_release_download_url(
        "https://objects.githubusercontent.com/github-production-release-asset/12345",
        DEFAULT_RELEASE_API_URL
    ));
    assert!(!is_trusted_release_download_url(
        "https://evil.example.com/voxforge.exe",
        DEFAULT_RELEASE_API_URL
    ));
    assert!(!is_trusted_release_download_url(
        "http://github.com/AMG555/VoxForge/releases/download/v0.6.0/voxforge.exe",
        DEFAULT_RELEASE_API_URL
    ));
}

#[tokio::test]
async fn test_check_for_updates_from_mock_github_release() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");
    let (primary, _) =
        resolve_platform_asset_candidates(std::env::consts::OS, std::env::consts::ARCH);
    let expected_hash = "a".repeat(64);
    let sums_body = format!("{expected_hash}  {primary}\n");

    let asset_url = format!("{base}/download/{primary}");
    let sums_url = format!("{base}/download/checksums.txt");
    let release_json = serde_json::json!({
        "tag_name": "v99.0.0",
        "name": "VoxForge v99.0.0",
        "body": "Enterprise self-update test release",
        "published_at": "2026-11-25T00:00:00Z",
        "html_url": format!("{base}/releases/tag/v99.0.0"),
        "assets": [
            {
                "name": primary,
                "size": 1234567,
                "browser_download_url": asset_url
            },
            {
                "name": "checksums.txt",
                "size": sums_body.len(),
                "browser_download_url": sums_url
            }
        ]
    });

    let router = Router::new()
        .route(
            "/releases/latest",
            get(move || {
                let payload = release_json.clone();
                async move { Json(payload) }
            }),
        )
        .route(
            "/download/checksums.txt",
            get(move || {
                let text = sums_body.clone();
                async move { text }
            }),
        );

    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let res = check_for_updates_from_url(&format!("{base}/releases/latest")).await;
    srv.abort();

    assert_eq!(res.check_status, "ok");
    assert_eq!(res.latest_version.as_deref(), Some("99.0.0"));
    assert!(res.update_available);
    assert_eq!(res.asset_name, primary);
    assert_eq!(res.checksum_sha256.as_deref(), Some(expected_hash.as_str()));
}

#[test]
fn test_release_tag_and_download_base_parsing() {
    assert_eq!(
        extract_release_tag_from_url("https://github.com/AMG555/VoxForge/releases/tag/v0.14.26")
            .as_deref(),
        Some("v0.14.26")
    );
    assert_eq!(
        extract_release_tag_from_url("https://github.com/AMG555/VoxForge/releases/latest"),
        None
    );
    assert_eq!(
        extract_release_tag_from_url("https://github.com/AMG555/VoxForge/releases/tag/not-semver"),
        None
    );
    assert_eq!(
        release_download_base_from_tag_url(
            "https://github.com/AMG555/VoxForge/releases/tag/v0.14.26",
            "v0.14.26"
        )
        .as_deref(),
        Some("https://github.com/AMG555/VoxForge/releases/download/v0.14.26")
    );
}

#[tokio::test]
async fn test_rate_limited_update_check_falls_back_to_web_redirect() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");
    let (primary, _) =
        resolve_platform_asset_candidates(std::env::consts::OS, std::env::consts::ARCH);
    let expected_hash = "b".repeat(64);
    let sums_body = format!("{expected_hash}  {primary}\n");
    let tag_location = format!("{base}/AMG555/VoxForge/releases/tag/v99.1.0");
    let asset_bytes = vec![0u8; 4096];

    let router = Router::new()
        .route(
            "/api/releases/latest",
            get(|| async { StatusCode::FORBIDDEN }),
        )
        .route(
            "/AMG555/VoxForge/releases/latest",
            get(move || {
                let loc = tag_location.clone();
                async move { (StatusCode::FOUND, [(axum::http::header::LOCATION, loc)]) }
            }),
        )
        .route(
            "/AMG555/VoxForge/releases/download/v99.1.0/checksums.txt",
            get(move || {
                let text = sums_body.clone();
                async move { text }
            }),
        )
        .route(
            &format!("/AMG555/VoxForge/releases/download/v99.1.0/{primary}"),
            axum::routing::head(|| async {
                (
                    StatusCode::OK,
                    [(axum::http::header::CONTENT_LENGTH, "4096")],
                )
            })
            .get(move || {
                let body = asset_bytes.clone();
                async move { body }
            }),
        );

    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let res = check_for_updates_from_url_with_fallback(
        &format!("{base}/api/releases/latest"),
        Some(&format!("{base}/AMG555/VoxForge/releases/latest")),
    )
    .await;
    srv.abort();

    assert_eq!(res.check_status, "ok");
    assert!(res.error.is_none());
    assert_eq!(res.latest_tag.as_deref(), Some("v99.1.0"));
    assert_eq!(res.latest_version.as_deref(), Some("99.1.0"));
    assert!(res.update_available);
    assert_eq!(res.asset_name, primary);
    assert_eq!(
        res.asset_url.as_deref(),
        Some(format!("{base}/AMG555/VoxForge/releases/download/v99.1.0/{primary}").as_str())
    );
    assert_eq!(res.asset_size_bytes, Some(4096));
    assert_eq!(res.checksum_sha256.as_deref(), Some(expected_hash.as_str()));
}

#[tokio::test]
async fn test_rate_limited_fallback_rejects_untrusted_redirect_and_preserves_status() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");

    let router = Router::new()
        .route(
            "/api/releases/latest",
            get(|| async { StatusCode::TOO_MANY_REQUESTS }),
        )
        .route(
            "/AMG555/VoxForge/releases/latest",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [(
                        axum::http::header::LOCATION,
                        "https://evil.example.com/AMG555/VoxForge/releases/tag/v99.9.9",
                    )],
                )
            }),
        );

    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let res = check_for_updates_from_url_with_fallback(
        &format!("{base}/api/releases/latest"),
        Some(&format!("{base}/AMG555/VoxForge/releases/latest")),
    )
    .await;
    srv.abort();

    assert_eq!(res.check_status, "rate_limited");
    assert!(res.latest_version.is_none());
    assert!(res.asset_url.is_none());
    assert!(res.error.is_some());
}

#[test]
fn test_runtime_allowlists() {
    assert_eq!(
        resolve_runtime_install_packages("kokoro").unwrap(),
        vec!["kokoro==0.9.4", "soundfile==0.14.0", "misaki[en]==0.9.4"]
    );
    assert_eq!(
        resolve_runtime_install_packages("piper").unwrap(),
        vec!["piper-tts==1.9.2", "pathvalidate==3.3.1"]
    );
    assert_eq!(
        resolve_runtime_install_packages("whisper").unwrap(),
        vec!["openai-whisper==20250625", "faster-whisper==1.2.1"]
    );
    assert_eq!(
        resolve_runtime_install_packages("chatterbox").unwrap(),
        vec!["chatterbox-tts==0.1.7"]
    );
    assert_eq!(
        resolve_runtime_install_packages("kitten").unwrap(),
        vec!["kittenml==0.9.9"]
    );
    assert_eq!(
        resolve_runtime_install_packages("canto").unwrap(),
        vec!["canto-tts==0.1.4"]
    );
    assert_eq!(
        resolve_runtime_install_packages("indicf5").unwrap(),
        vec![
            "torch==2.6.0",
            "torchaudio==2.6.0",
            "soundfile==0.14.0",
            "scipy==1.15.3",
            "pydub==0.25.1",
            "safetensors==0.8.0",
            "huggingface-hub==2.7.0"
        ]
    );
    assert_eq!(
        resolve_runtime_install_packages("demucs").unwrap(),
        vec!["demucs==4.1.0"]
    );
    assert_eq!(
        resolve_runtime_install_packages("pocket").unwrap(),
        vec!["pocket-tts==4.0.1", "soundfile==0.14.0", "scipy==1.15.3"]
    );
    for target in [
        "kokoro",
        "piper",
        "whisper",
        "chatterbox",
        "kitten",
        "canto",
        "indicf5",
        "demucs",
        "pocket",
    ] {
        assert!(
            resolve_runtime_install_packages(target)
                .unwrap()
                .iter()
                .all(|spec| spec.contains("==")),
            "runtime package list for '{target}' must be pinned with == versions"
        );
    }
    assert!(resolve_runtime_install_packages("arbitrary; rm -rf /").is_err());

    assert_eq!(
        resolve_sidecar_launch_args(Some("kokoro"), None).unwrap(),
        ("kokoro".to_string(), 8880)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("omnivoice"), Some(9000)).unwrap(),
        ("omnivoice".to_string(), 9000)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("indicf5"), Some(9000)).unwrap(),
        ("indicf5".to_string(), 9000)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("chatterbox"), Some(9000)).unwrap(),
        ("chatterbox".to_string(), 9000)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("kitten"), Some(9000)).unwrap(),
        ("kitten".to_string(), 9000)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("canto"), Some(9000)).unwrap(),
        ("canto".to_string(), 9000)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("pocket"), Some(9000)).unwrap(),
        ("pocket".to_string(), 9000)
    );
    assert_eq!(
        resolve_sidecar_launch_args(Some("voxcpm"), Some(9000)).unwrap(),
        ("voxcpm".to_string(), 9000)
    );
    assert!(resolve_sidecar_launch_args(Some("bash"), Some(9000)).is_err());
    assert!(resolve_sidecar_launch_args(Some("auto"), Some(22)).is_err());

    assert!(resolve_native_piper_archive_url("windows", "x86_64")
        .unwrap()
        .ends_with("piper_windows_amd64.zip"));
    assert!(resolve_native_piper_archive_url("macos", "aarch64")
        .unwrap()
        .ends_with("piper_macos_aarch64.tar.gz"));
    assert!(resolve_native_piper_archive_url("linux", "x86_64")
        .unwrap()
        .ends_with("piper_linux_x86_64.tar.gz"));
}

#[test]
fn test_kokoro_python_version_compat_and_error_formatting() {
    assert_eq!(parse_python_minor_version("3.11.9\n"), Some((3, 11)));
    assert_eq!(parse_python_minor_version("Python 3.13.2"), Some((3, 13)));
    assert!(check_package_python_compat("kokoro", (3, 11)).is_ok());
    assert!(check_package_python_compat("kokoro", (3, 12)).is_ok());
    let err = check_package_python_compat("kokoro", (3, 13)).unwrap_err();
    assert!(err.contains("3.10–3.12"));
    assert!(err.contains("Offline Studio Voices"));
    let msg = format_runtime_install_error(
        "kokoro",
        "exit code: 1",
        "ERROR: Ignored versions Requires-Python >=3.10,<3.13",
    );
    assert!(msg.contains("Offline Studio Voices"));
    assert!(!msg.contains("ERROR:"));
}

#[tokio::test]
async fn test_probe_http_health_reports_ready_backend_and_unhealthy_state() {
    let ready_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ready_addr = ready_listener.local_addr().unwrap();
    let ready_router = Router::new().route(
            "/health",
            get(|| async {
                Json(serde_json::json!({
                    "status": "ok",
                    "ready": true,
                    "backend": "omnivoice",
                    "device": "cpu",
                    "device_name": "Test CPU",
                    "torch_version": "2.6.0+cpu",
                    "cuda_available": false,
                    "python_executable": "C:\\Python313\\python.exe",
                    "device_fallback": true,
                    "device_fallback_reason": "OmniVoice on cuda failed (No module named 'triton'); using CPU fallback",
                    "cloning_capable": true,
                    "available_backends": {"omnivoice": true, "kokoro": false}
                }))
            }),
        );
    let ready_srv = tokio::spawn(async move {
        let _ = axum::serve(ready_listener, ready_router).await;
    });

    let ready =
        probe_http_health_timeout(&format!("http://{ready_addr}"), Duration::from_millis(800))
            .await;
    ready_srv.abort();
    assert!(ready.running);
    assert!(ready.ready);
    assert_eq!(ready.backend.as_deref(), Some("omnivoice"));
    assert_eq!(ready.device.as_deref(), Some("cpu"));
    assert_eq!(ready.device_name.as_deref(), Some("Test CPU"));
    assert_eq!(ready.torch_version.as_deref(), Some("2.6.0+cpu"));
    assert_eq!(ready.cuda_available, Some(false));
    assert_eq!(
        ready.python_executable.as_deref(),
        Some("C:\\Python313\\python.exe")
    );
    assert!(ready.device_fallback);
    assert_eq!(
        ready.device_fallback_reason.as_deref(),
        Some("OmniVoice on cuda failed (No module named 'triton'); using CPU fallback")
    );
    assert!(ready.cloning_capable);
    assert_eq!(ready.available_backends, vec!["omnivoice".to_string()]);
    assert!(ready.error.is_none());

    let failed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let failed_addr = failed_listener.local_addr().unwrap();
    let failed_router = Router::new().route(
        "/health",
        get(|| async {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({
                    "status": "unavailable",
                    "ready": false,
                    "backend": "none",
                    "cloning_capable": false,
                    "error": "CUDA load failed and CPU fallback failed"
                })),
            )
        }),
    );
    let failed_srv = tokio::spawn(async move {
        let _ = axum::serve(failed_listener, failed_router).await;
    });

    let failed =
        probe_http_health_timeout(&format!("http://{failed_addr}"), Duration::from_millis(800))
            .await;
    failed_srv.abort();
    assert!(failed.running);
    assert!(!failed.ready);
    assert!(!failed.cloning_capable);
    assert_eq!(failed.backend, None);
    assert_eq!(failed.torch_version, None);
    assert_eq!(failed.cuda_available, None);
    assert_eq!(
        failed.error.as_deref(),
        Some("CUDA load failed and CPU fallback failed")
    );

    // CUDA-enabled sidecar probe carries torch/cuda details for the UI.
    let cuda_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cuda_addr = cuda_listener.local_addr().unwrap();
    let cuda_router = Router::new().route(
        "/health",
        get(|| async {
            Json(serde_json::json!({
                "status": "ok",
                "ready": true,
                "backend": "omnivoice",
                "device": "cuda:0",
                "device_name": "NVIDIA GeForce GTX 1650",
                "torch_version": "2.6.0+cu124",
                "cuda_available": true,
                "cloning_capable": true
            }))
        }),
    );
    let cuda_srv = tokio::spawn(async move {
        let _ = axum::serve(cuda_listener, cuda_router).await;
    });
    let cuda =
        probe_http_health_timeout(&format!("http://{cuda_addr}"), Duration::from_millis(800)).await;
    cuda_srv.abort();
    assert_eq!(cuda.device.as_deref(), Some("cuda:0"));
    assert_eq!(cuda.torch_version.as_deref(), Some("2.6.0+cu124"));
    assert_eq!(cuda.cuda_available, Some(true));
    assert!(!cuda.device_fallback);
    assert!(cuda.device_fallback_reason.is_none());
}

#[test]
fn test_embedded_sidecar_script_materializes() {
    let dir = std::env::temp_dir().join(format!("voxforge_sidecar_test_{}", uuid::Uuid::new_v4()));
    let path = materialize_embedded_sidecar_to(&dir).unwrap();
    assert!(path.is_file());
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(content.contains("--backend"));
    assert!(content.contains("--port"));
    assert_eq!(content, EMBEDDED_NEURAL_SIDECAR_PY);
    // Re-running is idempotent
    let path2 = materialize_embedded_sidecar_to(&dir).unwrap();
    assert_eq!(path, path2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_windows_restart_path_and_script_avoid_cmd_quote_corruption() {
    assert_eq!(
        normalize_restart_exe_path(Path::new(
            r"\\?\C:\Program Files\VoxForge\voxforge-desktop.exe"
        )),
        r"C:\Program Files\VoxForge\voxforge-desktop.exe"
    );
    assert_eq!(
        normalize_restart_exe_path(Path::new(r"\\?\UNC\server\share\voxforge.exe")),
        r"\\server\share\voxforge.exe"
    );

    let script = build_windows_restart_ps_script(
        4242,
        r"C:\Users\O'Brien\AppData\Local\VoxForge\voxforge-desktop.exe",
        Some(r"C:\Users\O'Brien\AppData\Local\VoxForge"),
        &["--port".to_string(), "8080".to_string()],
    );
    assert!(script.contains("Wait-Process -Id 4242"));
    assert!(script.contains("Start-Process -FilePath 'C:\\Users\\O''Brien\\AppData\\Local\\VoxForge\\voxforge-desktop.exe'"));
    assert!(script.contains("-WorkingDirectory 'C:\\Users\\O''Brien\\AppData\\Local\\VoxForge'"));
    assert!(script.contains("-ArgumentList @('--port', '8080')"));
    assert!(!script.contains(r#"\""#));

    let spaced_script = build_windows_restart_ps_script(
        4242,
        r"C:\Users\AMAL GEORGE\VoxForge\voxforge.exe",
        Some(r"C:\Users\AMAL GEORGE\VoxForge"),
        &[
            "--data-dir".to_string(),
            r"C:\Users\O'Brien\My Data\".to_string(),
        ],
    );
    assert!(
        spaced_script.contains(r#"-ArgumentList @('--data-dir', '"C:\Users\O''Brien\My Data\\"')"#)
    );

    let encoded = encode_powershell_encoded_command(&script);
    assert!(!encoded.is_empty());
    assert_eq!(encoded.len() % 4, 0);

    let cmd_raw = build_windows_cmd_restart_raw_args(
        r"C:\Program Files\VoxForge\voxforge-desktop.exe",
        &["--port".to_string(), "8080".to_string()],
    );
    assert!(!cmd_raw.contains("start "));
    assert!(cmd_raw.contains(r#""C:\Program Files\VoxForge\voxforge-desktop.exe""#));
}

#[test]
fn test_parse_wait_exit_pid_and_version_detection() {
    let raw = vec![
        std::ffi::OsString::from("voxforge-desktop.exe"),
        std::ffi::OsString::from("--wait-exit-pid"),
        std::ffi::OsString::from("4242"),
        std::ffi::OsString::from("--port"),
        std::ffi::OsString::from("8080"),
        std::ffi::OsString::from("--wait-exit-pid=9999"),
    ];
    let (pid, filtered) = parse_wait_exit_pid_from_os_args(raw);
    assert_eq!(pid, Some(9999));
    let strings: Vec<String> = filtered
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    assert_eq!(strings, vec!["voxforge-desktop.exe", "--port", "8080"]);

    assert!(!parse_version_supports_wait_exit_pid("voxforge 0.9.5"));
    assert!(!parse_version_supports_wait_exit_pid(
        "voxforge-desktop 0.9.5"
    ));
    assert!(parse_version_supports_wait_exit_pid("voxforge 0.9.6"));
    assert!(parse_version_supports_wait_exit_pid(
        "voxforge-desktop 0.9.6"
    ));
    assert!(parse_version_supports_wait_exit_pid("voxforge 0.10.0"));
    assert!(parse_version_supports_wait_exit_pid("voxforge 1.0.0"));
    assert!(!parse_version_supports_wait_exit_pid("invalid"));
}

#[test]
fn test_wait_for_pid_exit_observes_child_termination() {
    let exe = std::env::current_exe().expect("resolve current_exe");
    let mut child = std::process::Command::new(exe)
        .arg("--help")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn short-lived process");
    let child_pid = child.id();
    wait_for_pid_exit(child_pid, Duration::from_secs(5));
    let status = child.wait().expect("reap short-lived process");
    assert!(status.success());
}

#[test]
fn test_matches_managed_sidecar_cmd_guards_unrelated_pids() {
    assert!(matches_managed_sidecar_cmd(&[
        "python".to_string(),
        r"C:\Users\u\AppData\Roaming\VoxForge\scripts\neural_sidecar.py".to_string(),
        "--port".to_string(),
        "9000".to_string(),
    ]));
    assert!(matches_managed_sidecar_cmd(&[
        "python3".to_string(),
        "/opt/voxforge/NEURAL_SIDECAR.PY".to_string(),
    ]));
    assert!(!matches_managed_sidecar_cmd(&[
        "python".to_string(),
        "-m".to_string(),
        "uvicorn".to_string(),
        "app.main:app".to_string(),
    ]));
    assert!(matches_managed_sidecar_cmd_for_port(
        &[
            "python.exe".to_string(),
            r"C:\VoxForge\scripts\neural_sidecar.py".to_string(),
            "--port".to_string(),
            "9000".to_string(),
        ],
        9000
    ));
    assert!(matches_managed_sidecar_cmd_for_port(
        &[
            "python3".to_string(),
            "/opt/voxforge/neural_sidecar.py".to_string(),
            "--port=9000".to_string(),
        ],
        9000
    ));
    assert!(!matches_managed_sidecar_cmd_for_port(
        &[
            "python.exe".to_string(),
            r"C:\VoxForge\scripts\neural_sidecar.py".to_string(),
            "--port".to_string(),
            "8880".to_string(),
        ],
        9000
    ));
    assert_eq!(embedded_sidecar_hash().len(), 16);

    let expected = embedded_sidecar_hash();
    let fresh = RuntimeEndpointStatus {
        running: true,
        ready: true,
        script_hash: Some(expected.clone()),
        ..Default::default()
    };
    assert!(!sidecar_probe_is_stale(&fresh, 19999));

    let mismatched = RuntimeEndpointStatus {
        running: true,
        ready: true,
        script_hash: Some("0000000000000000".to_string()),
        ..Default::default()
    };
    assert!(sidecar_probe_is_stale(&mismatched, 19999));

    let missing_hash = RuntimeEndpointStatus {
        running: true,
        ready: true,
        script_hash: None,
        ..Default::default()
    };
    assert!(sidecar_probe_is_stale(&missing_hash, 19999));
}

#[test]
fn test_sidecar_job_identity_rejects_reused_dead_and_malformed_pids() {
    let tmp = std::env::temp_dir().join(format!(
        "voxforge_job_state_{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    let mut sys = sysinfo::System::new().expect("create sysinfo system");
    let current_pid = std::process::id();
    let target = sysinfo::Pid::from_u32(current_pid);
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), false);
    let started_at = sys
        .process(target)
        .expect("current test process visible")
        .start_time();
    assert!(started_at > 0);

    // Live PID with a matching process start time is accepted.
    std::fs::write(
        &tmp,
        json!({
            "pid": current_pid,
            "started_at": started_at,
            "log_path": "sidecar.log"
        })
        .to_string(),
    )
    .unwrap();
    let (pid, log_path) = launch_job_process_at(&tmp).expect("matching live process accepted");
    assert_eq!(pid, current_pid);
    assert_eq!(log_path.as_deref(), Some("sidecar.log"));

    // Same PID with a wildly different start time means PID reuse.
    std::fs::write(
        &tmp,
        json!({
            "pid": current_pid,
            "started_at": started_at.saturating_add(3600)
        })
        .to_string(),
    )
    .unwrap();
    assert!(launch_job_process_at(&tmp).is_none());
    assert!(!tmp.exists(), "stale reused-PID marker must be removed");

    // Nonexistent process removes the marker.
    std::fs::write(
        &tmp,
        json!({
            "pid": 4_000_000_000u32,
            "started_at": started_at
        })
        .to_string(),
    )
    .unwrap();
    assert!(launch_job_process_at(&tmp).is_none());
    assert!(!tmp.exists(), "dead PID marker must be removed");

    // Older marker without started_at remains supported for a live PID.
    std::fs::write(&tmp, json!({ "pid": current_pid }).to_string()).unwrap();
    assert!(launch_job_process_at(&tmp).is_some());

    // Malformed atomic-write leftover is stale and cleaned up.
    std::fs::write(&tmp, "{not-json").unwrap();
    assert!(launch_job_process_at(&tmp).is_none());
    assert!(!tmp.exists(), "malformed job marker must be removed");

    let _ = std::fs::remove_file(&tmp);
}

#[test]
fn test_process_identity_helpers_and_job_state_ownership() {
    assert!(!process_status_is_live(sysinfo::ProcessStatus::Zombie));
    assert!(!process_status_is_live(sysinfo::ProcessStatus::Dead));
    assert!(process_status_is_live(sysinfo::ProcessStatus::Run));
    assert!(process_status_is_live(sysinfo::ProcessStatus::Sleep));

    assert!(process_start_time_matches(Some(1_000), 1_004));
    assert!(!process_start_time_matches(Some(1_000), 1_006));
    assert!(process_start_time_matches(None, 1_234));
    assert!(process_start_time_matches(Some(1_000), 0));

    let tmp = std::env::temp_dir().join(format!(
        "voxforge_job_owner_{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(
        &tmp,
        json!({ "pid": 4242u32, "started_at": 100u64 }).to_string(),
    )
    .unwrap();
    remove_job_state_if_owned(&tmp, 4243, Some(100));
    assert!(tmp.exists(), "must not remove another PID's marker");
    remove_job_state_if_owned(&tmp, 4242, Some(101));
    assert!(tmp.exists(), "must not remove a newer launch marker");
    remove_job_state_if_owned(&tmp, 4242, Some(100));
    assert!(!tmp.exists(), "owning launch removes its marker");
}

#[test]
fn test_write_job_state_atomic_replaces_existing_file() {
    let tmp = std::env::temp_dir().join(format!(
        "voxforge_job_atomic_{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    write_job_state_atomic(&tmp, &json!({ "pid": 1, "started_at": 10 })).unwrap();
    write_job_state_atomic(&tmp, &json!({ "pid": 2, "started_at": 20 })).unwrap();
    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&tmp).unwrap()).unwrap();
    assert_eq!(parsed["pid"], 2);
    assert_eq!(parsed["started_at"], 20);
    let _ = std::fs::remove_file(&tmp);
}

#[test]
fn test_record_omnivoice_license_acknowledgment_persists_for_full_cloning() {
    let tmp = std::env::temp_dir().join(format!(
        "voxforge_license_ack_{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&tmp).unwrap();
    let mut cfg = crate::routes::setup::DesktopConfig {
        setup_completed: true,
        runtime_profile: "full_cloning".to_string(),
        runtime_dir: tmp.join("runtime").to_string_lossy().to_string(),
        custom_python: None,
        remote_server_url: None,
        telemetry_opt_in: false,
        omnivoice_license_acknowledged: false,
    };
    crate::routes::setup::save_desktop_config_to(&tmp, &cfg).unwrap();

    assert!(record_omnivoice_license_acknowledgment_in(&tmp).unwrap());
    let reloaded = crate::routes::setup::load_desktop_config_from(&tmp);
    assert!(reloaded.omnivoice_license_acknowledged);
    assert_eq!(reloaded.runtime_profile, "full_cloning");
    assert_eq!(reloaded.runtime_dir, cfg.runtime_dir);
    // A second call is idempotent and does not rewrite unnecessarily.
    assert!(!record_omnivoice_license_acknowledgment_in(&tmp).unwrap());

    // Non-full_cloning configs keep their flag untouched.
    cfg.runtime_profile = "rust_core".to_string();
    cfg.omnivoice_license_acknowledged = false;
    crate::routes::setup::save_desktop_config_to(&tmp, &cfg).unwrap();
    assert!(!record_omnivoice_license_acknowledgment_in(&tmp).unwrap());
    let reloaded = crate::routes::setup::load_desktop_config_from(&tmp);
    assert!(!reloaded.omnivoice_license_acknowledged);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_managed_python_unusable_problem_is_actionable_424() {
    let (status, Json(body)) = managed_python_unusable_problem(
        Some("Managed venv repair failed"),
        "/v1/system/runtimes/install",
    );
    assert_eq!(status, StatusCode::FAILED_DEPENDENCY);
    assert_eq!(body.status, 424);
    assert_eq!(
        body.problem_type,
        "https://www.voxforge.run.place/errors/managed-python-unusable"
    );
    assert_eq!(body.detail, "Managed venv repair failed");
    assert_eq!(body.instance, "/v1/system/runtimes/install");

    let (_, Json(default_body)) = managed_python_unusable_problem(None, "/v1/system/sidecar/start");
    assert!(default_body.detail.contains("Re-run Runtime Setup"));
}
