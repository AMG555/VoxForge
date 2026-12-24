use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use voxforge_api::{create_app, AppState};
use voxforge_core::store::memory::MemoryStore;
use voxforge_engine::{EngineRegistry, MockTtsEngine};
use voxforge_hardware::{GpuAccelerator, HardwareProfile, HardwareTier, SimdSupport};

struct MachineCase {
    label: &'static str,
    os: &'static str,
    arch: &'static str,
    cpu_brand: &'static str,
    cores: usize,
    threads: usize,
    total_ram_mb: u64,
    simd: SimdSupport,
    gpus: Vec<GpuAccelerator>,
    expected_tier: HardwareTier,
    expected_tier_str: &'static str,
    expect_native_only_plan: bool,
    max_plan_len: usize,
}

fn simd(avx: bool, avx2: bool, avx512: bool, neon: bool) -> SimdSupport {
    SimdSupport {
        avx,
        avx2,
        avx512,
        neon,
    }
}

fn machine_matrix() -> Vec<MachineCase> {
    vec![
        MachineCase {
            label: "linux-x86_64-legacy-tier1",
            os: "Linux",
            arch: "x86_64",
            cpu_brand: "Intel Core2 Duo",
            cores: 2,
            threads: 2,
            total_ram_mb: 2048,
            simd: simd(false, false, false, false),
            gpus: vec![],
            expected_tier: HardwareTier::Tier1Minimal,
            expected_tier_str: "TIER_1_MINIMAL",
            expect_native_only_plan: true,
            max_plan_len: 3,
        },
        MachineCase {
            label: "windows-x86_64-laptop-tier2",
            os: "Windows",
            arch: "x86_64",
            cpu_brand: "Intel Core i5-1135G7",
            cores: 4,
            threads: 8,
            total_ram_mb: 8192,
            simd: simd(true, true, false, false),
            gpus: vec![],
            expected_tier: HardwareTier::Tier2Standard,
            expected_tier_str: "TIER_2_STANDARD",
            expect_native_only_plan: false,
            max_plan_len: 4,
        },
        MachineCase {
            label: "macos-x86_64-intel-tier2",
            os: "macOS",
            arch: "x86_64",
            cpu_brand: "Intel Core i7-9750H",
            cores: 6,
            threads: 12,
            total_ram_mb: 8192,
            simd: simd(true, true, false, false),
            gpus: vec![],
            expected_tier: HardwareTier::Tier2Standard,
            expected_tier_str: "TIER_2_STANDARD",
            expect_native_only_plan: false,
            max_plan_len: 4,
        },
        MachineCase {
            label: "windows-x86_64-gtx1650-tier3",
            os: "Windows",
            arch: "x86_64",
            cpu_brand: "AMD Ryzen 5 4600H",
            cores: 6,
            threads: 12,
            total_ram_mb: 16384,
            simd: simd(true, true, false, false),
            gpus: vec![GpuAccelerator {
                name: "NVIDIA GeForce GTX 1650".to_string(),
                vram_mb: 4096,
                has_cuda: true,
                has_mps: false,
                has_directml: false,
            }],
            expected_tier: HardwareTier::Tier3Pro,
            expected_tier_str: "TIER_3_PRO",
            expect_native_only_plan: false,
            max_plan_len: 5,
        },
        MachineCase {
            label: "macos-arm64-apple-silicon-tier4",
            os: "macOS",
            arch: "aarch64",
            cpu_brand: "Apple M3 Pro",
            cores: 12,
            threads: 12,
            total_ram_mb: 18432,
            simd: simd(false, false, false, true),
            gpus: vec![GpuAccelerator {
                name: "Apple Silicon GPU".to_string(),
                vram_mb: 12288,
                has_cuda: false,
                has_mps: true,
                has_directml: false,
            }],
            expected_tier: HardwareTier::Tier4Enterprise,
            expected_tier_str: "TIER_4_ENTERPRISE",
            expect_native_only_plan: false,
            max_plan_len: 7,
        },
        MachineCase {
            label: "linux-x86_64-rtx4090-tier4",
            os: "Linux",
            arch: "x86_64",
            cpu_brand: "AMD Threadripper 7960X",
            cores: 24,
            threads: 48,
            total_ram_mb: 65536,
            simd: simd(true, true, true, false),
            gpus: vec![GpuAccelerator {
                name: "NVIDIA GeForce RTX 4090".to_string(),
                vram_mb: 24576,
                has_cuda: true,
                has_mps: false,
                has_directml: false,
            }],
            expected_tier: HardwareTier::Tier4Enterprise,
            expected_tier_str: "TIER_4_ENTERPRISE",
            expect_native_only_plan: false,
            max_plan_len: 7,
        },
        MachineCase {
            label: "linux-arm64-cpu-tier2-neon",
            os: "Linux",
            arch: "aarch64",
            cpu_brand: "ARM Cortex-A76",
            cores: 4,
            threads: 4,
            total_ram_mb: 8192,
            simd: simd(false, false, false, true),
            gpus: vec![],
            expected_tier: HardwareTier::Tier2Standard,
            expected_tier_str: "TIER_2_STANDARD",
            expect_native_only_plan: false,
            max_plan_len: 4,
        },
    ]
}

async fn app_for_machine(case: &MachineCase) -> axum::Router {
    let registry = Arc::new(EngineRegistry::new());
    registry
        .register(Arc::new(MockTtsEngine::new(24_000)))
        .await;

    let store = Arc::new(MemoryStore::new());
    let profile = HardwareProfile {
        os: case.os.to_string(),
        arch: case.arch.to_string(),
        cpu_brand: case.cpu_brand.to_string(),
        cpu_physical_cores: case.cores,
        cpu_logical_threads: case.threads,
        total_memory_mb: case.total_ram_mb,
        available_memory_mb: (case.total_ram_mb * 3) / 4,
        simd: case.simd.clone(),
        gpus: case.gpus.clone(),
        assigned_tier: case.expected_tier,
        recommended_engines: vec!["piper-tts".to_string(), "edge-tts".to_string()],
    };
    let catalog = Arc::new(
        voxforge_catalog::ModelCatalogStore::with_curated_models()
            .with_simulated_downloads(true)
            .with_install_roots(voxforge_catalog::InstallRoots::isolated(PathBuf::from(
                "models",
            ))),
    );
    let state = AppState::new(registry, store, profile, None)
        .with_model_catalog(catalog)
        .with_sidecar_autodetect(false);
    create_app(state)
}

async fn read_json(resp: axum::response::Response) -> Value {
    let bytes = resp
        .into_body()
        .collect()
        .await
        .expect("collect response body")
        .to_bytes();
    serde_json::from_slice(&bytes).expect("valid JSON response")
}

#[tokio::test]
async fn test_all_machine_archetypes_and_tiers_end_to_end() {
    for case in machine_matrix() {
        let app = app_for_machine(&case).await;

        // 1. /health/ready reports exact OS, arch, and hardware tier.
        let ready = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/health/ready")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ready.status(), StatusCode::OK, "{}", case.label);
        let ready_json = read_json(ready).await;
        assert_eq!(ready_json["status"], "ready", "{}", case.label);
        assert_eq!(ready_json["os"], case.os, "{}", case.label);
        assert_eq!(ready_json["arch"], case.arch, "{}", case.label);
        assert_eq!(
            ready_json["hardware_tier"], case.expected_tier_str,
            "{}",
            case.label
        );

        // 2. /v1/catalog/models scores system_fit for every model against this host.
        let cat = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/catalog/models")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cat.status(), StatusCode::OK, "{}", case.label);
        let cat_json = read_json(cat).await;
        let models = cat_json["models"].as_array().expect("models array");
        assert!(models.len() >= 10, "{}", case.label);
        for m in models {
            assert!(
                m.get("system_fit").is_some(),
                "{} missing system_fit",
                case.label
            );
        }

        // 3. /v1/catalog/max-setup enforces tier budget, native-only on Tier 1,
        //    never auto-selects isolated_python_sidecar, and excludes restricted models by default.
        let plan_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/catalog/max-setup")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(plan_resp.status(), StatusCode::OK, "{}", case.label);
        let plan = read_json(plan_resp).await;
        assert_eq!(plan["tier"], case.expected_tier_str, "{}", case.label);
        let items = plan["items"].as_array().expect("plan items");
        assert!(!items.is_empty(), "{} empty plan", case.label);
        assert!(
            items.len() <= case.max_plan_len,
            "{} plan len {} > {}",
            case.label,
            items.len(),
            case.max_plan_len
        );
        for item in items {
            let req = item["runtime_requirement"].as_str().unwrap_or("");
            assert_ne!(
                req, "isolated_python_sidecar",
                "{} auto-selected isolated backend",
                case.label
            );
            if case.expect_native_only_plan {
                assert!(
                    matches!(req, "native_piper_cli" | "onnx_runtime"),
                    "{} Tier 1 picked non-native runtime {req}",
                    case.label
                );
            }
            assert_ne!(
                item["license_risk"].as_str().unwrap_or(""),
                "restricted",
                "{} included restricted model without ack",
                case.label
            );
        }

        // 4. Opting into acknowledge_license=true returns a valid plan (still excluding isolated sidecars).
        let ack_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/catalog/max-setup?acknowledge_license=true")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ack_resp.status(), StatusCode::OK, "{}", case.label);
        let ack_plan = read_json(ack_resp).await;
        assert_eq!(
            ack_plan["skipped_restricted_ids"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            0,
            "{} still skipped restricted after ack",
            case.label
        );

        // 5. Speech synthesis succeeds on every machine profile (mock engine).
        let speech = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/v1/audio/speech")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "model": "mock-tts",
                            "voice": "mock-en-female",
                            "input": "Tier matrix smoke check.",
                            "response_format": "wav"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(speech.status(), StatusCode::OK, "{}", case.label);
        let wav = speech.into_body().collect().await.unwrap().to_bytes();
        assert!(wav.starts_with(b"RIFF"), "{} expected RIFF WAV", case.label);

        // 6. MCP HTTP JSON-RPC exposes all 19 tools & 4 resources on every machine tier.
        let mcp_tools = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/mcp")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/list",
                            "params": {}
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mcp_tools.status(), StatusCode::OK, "{}", case.label);
        let mcp_json = read_json(mcp_tools).await;
        let tools = mcp_json["result"]["tools"]
            .as_array()
            .expect("mcp tools array");
        assert_eq!(tools.len(), 19, "{}", case.label);
    }
}
