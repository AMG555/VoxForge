pub mod probe;
pub mod profile;

pub use probe::HardwareProbe;
pub use profile::{GpuAccelerator, HardwareProfile, HardwareTier, SimdSupport};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hardware_probe_execution() {
        let profile = HardwareProbe::probe();
        assert!(!profile.os.is_empty());
        assert!(!profile.arch.is_empty());
        assert!(profile.cpu_physical_cores >= 1);
        assert!(profile.cpu_logical_threads >= 1);
        assert!(profile.total_memory_mb > 0);
        assert!(!profile.recommended_engines.is_empty());
    }

    #[test]
    fn test_hardware_tier_ordering() {
        assert!(HardwareTier::Tier1Minimal < HardwareTier::Tier2Standard);
        assert!(HardwareTier::Tier2Standard < HardwareTier::Tier3Pro);
        assert!(HardwareTier::Tier3Pro < HardwareTier::Tier4Enterprise);
    }

    #[test]
    fn test_hardware_tier_display() {
        assert_eq!(HardwareTier::Tier1Minimal.to_string(), "TIER_1_MINIMAL");
        assert_eq!(HardwareTier::Tier2Standard.to_string(), "TIER_2_STANDARD");
        assert_eq!(HardwareTier::Tier3Pro.to_string(), "TIER_3_PRO");
        assert_eq!(
            HardwareTier::Tier4Enterprise.to_string(),
            "TIER_4_ENTERPRISE"
        );
    }

    #[test]
    fn test_profile_serialization_roundtrip() {
        let profile = HardwareProfile {
            os: "Linux".to_string(),
            arch: "x86_64".to_string(),
            cpu_brand: "AMD Ryzen".to_string(),
            cpu_physical_cores: 8,
            cpu_logical_threads: 16,
            total_memory_mb: 32768,
            available_memory_mb: 24000,
            simd: SimdSupport {
                avx: true,
                avx2: true,
                avx512: false,
                neon: false,
            },
            gpus: vec![GpuAccelerator {
                name: "NVIDIA RTX 4090".to_string(),
                vram_mb: 24576,
                has_cuda: true,
                has_mps: false,
                has_directml: false,
            }],
            assigned_tier: HardwareTier::Tier4Enterprise,
            recommended_engines: vec!["qwen3-tts".to_string()],
        };

        let json = serde_json::to_string(&profile).expect("Serialization failed");
        let decoded: HardwareProfile = serde_json::from_str(&json).expect("Deserialization failed");
        assert_eq!(decoded.os, "Linux");
        assert_eq!(decoded.assigned_tier, HardwareTier::Tier4Enterprise);
        assert_eq!(decoded.gpus.len(), 1);
        assert!(decoded.gpus[0].has_cuda);
    }

    #[test]
    fn test_parse_nvidia_smi_csv_gtx_1650_4gb() {
        let parsed = HardwareProbe::parse_nvidia_smi_csv("NVIDIA GeForce GTX 1650, 4096\n");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "NVIDIA GeForce GTX 1650");
        assert_eq!(parsed[0].vram_mb, 4096);
        assert!(parsed[0].has_cuda);
    }
}

#[cfg(test)]
mod precision_tests {
    use super::*;

    fn simd(avx2: bool, neon: bool) -> SimdSupport {
        SimdSupport {
            avx: avx2 || neon,
            avx2,
            avx512: false,
            neon,
        }
    }

    #[test]
    fn test_parse_nvidia_smi_multiple_and_malformed_lines() {
        let parsed = HardwareProbe::parse_nvidia_smi_csv(
            "NVIDIA GeForce RTX 4070, 12288\nnot a gpu line\nNVIDIA GeForce RTX 3060, 12288, extra\nNVIDIA A100, 40960\n",
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].vram_mb, 12288);
        assert_eq!(parsed[1].name, "NVIDIA A100");
        assert!(parsed.iter().all(|g| g.has_cuda && !g.has_directml));
    }

    #[test]
    fn test_no_fabricated_gpus_without_nvidia_smi() {
        let gpus = HardwareProbe::assemble_gpus("Windows", "x86_64", Vec::new(), 32768);
        assert!(gpus.is_empty());
        let gpus = HardwareProbe::assemble_gpus("Linux", "x86_64", Vec::new(), 16384);
        assert!(gpus.is_empty());
    }

    #[test]
    fn test_apple_silicon_reports_real_unified_memory() {
        let gpus = HardwareProbe::assemble_gpus("macOS", "aarch64", Vec::new(), 24576);
        assert_eq!(gpus.len(), 1);
        assert!(gpus[0].has_mps);
        assert!(!gpus[0].has_cuda);
        assert_eq!(gpus[0].vram_mb, 24576);
    }

    #[test]
    fn test_real_nvidia_gpu_wins_over_apple_fallback() {
        let gpu = GpuAccelerator {
            name: "NVIDIA RTX 4090".to_string(),
            vram_mb: 24576,
            has_cuda: true,
            has_mps: false,
            has_directml: false,
        };
        let gpus = HardwareProbe::assemble_gpus("macOS", "aarch64", vec![gpu], 32768);
        assert_eq!(gpus.len(), 1);
        assert!(gpus[0].has_cuda);
    }

    #[test]
    fn test_determine_tier_mapping_is_deterministic() {
        let gpu_16 = GpuAccelerator {
            name: "NVIDIA RTX 4080".to_string(),
            vram_mb: 16384,
            has_cuda: true,
            has_mps: false,
            has_directml: false,
        };
        let gpu_8 = GpuAccelerator {
            vram_mb: 8192,
            ..gpu_16.clone()
        };
        let gpu_4 = GpuAccelerator {
            vram_mb: 4096,
            ..gpu_16.clone()
        };

        assert_eq!(
            HardwareProbe::determine_tier(32768, 8, &simd(true, false), &[gpu_8]),
            HardwareTier::Tier4Enterprise
        );
        assert_eq!(
            HardwareProbe::determine_tier(16384, 4, &simd(false, false), &[gpu_4]),
            HardwareTier::Tier3Pro
        );
        assert_eq!(
            HardwareProbe::determine_tier(12288, 4, &simd(false, false), &[]),
            HardwareTier::Tier3Pro
        );
        assert_eq!(
            HardwareProbe::determine_tier(8192, 4, &simd(true, false), &[]),
            HardwareTier::Tier2Standard
        );
        assert_eq!(
            HardwareProbe::determine_tier(4096, 2, &simd(false, false), &[]),
            HardwareTier::Tier1Minimal
        );
        assert_eq!(
            HardwareProbe::determine_tier(2048, 4, &simd(false, true), &[]),
            HardwareTier::Tier1Minimal
        );
        assert_eq!(
            HardwareProbe::determine_tier(2048, 4, &simd(true, false), &[]),
            HardwareTier::Tier1Minimal
        );
        assert_eq!(
            HardwareProbe::determine_tier(4096, 4, &simd(false, true), &[]),
            HardwareTier::Tier2Standard
        );
        assert_eq!(
            HardwareProbe::determine_tier(6144, 4, &simd(false, false), &[]),
            HardwareTier::Tier2Standard
        );
        assert_eq!(
            HardwareProbe::determine_tier(16384, 4, &simd(false, false), &[gpu_16]),
            HardwareTier::Tier4Enterprise
        );
    }

    #[test]
    fn test_recommended_engine_ids_match_registered_engines() {
        let known = ["qwen3-tts", "kokoro", "piper-tts", "edge-tts", "pocket-tts"];
        for tier in [
            HardwareTier::Tier1Minimal,
            HardwareTier::Tier2Standard,
            HardwareTier::Tier3Pro,
            HardwareTier::Tier4Enterprise,
        ] {
            for engine in HardwareProbe::recommend_engines(tier) {
                assert!(known.contains(&engine.as_str()), "unknown engine {engine}");
            }
        }
    }
}
