use crate::profile::{GpuAccelerator, HardwareProfile, HardwareTier, SimdSupport};
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};

pub struct HardwareProbe;

impl HardwareProbe {
    pub fn probe() -> HardwareProfile {
        let sys = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(CpuRefreshKind::everything())
                .with_memory(MemoryRefreshKind::everything()),
        );

        let os = System::name().unwrap_or_else(|_| std::env::consts::OS.to_string());
        let arch = std::env::consts::ARCH.to_string();

        let (
            cpu_brand,
            cpu_physical_cores,
            cpu_logical_threads,
            total_memory_mb,
            available_memory_mb,
        ) = match sys {
            Ok(sys) => {
                let cpus = sys.cpus();
                let brand = cpus
                    .first()
                    .map(|c| c.brand().to_string())
                    .unwrap_or_else(|| "Unknown CPU".to_string());
                let phys = System::physical_core_count()
                    .ok()
                    .unwrap_or_else(|| cpus.len().max(1));
                let threads = cpus.len().max(1);
                let total_mb = sys.total_memory() / (1024 * 1024);
                let avail_mb = sys.available_memory() / (1024 * 1024);
                (brand, phys, threads, total_mb, avail_mb)
            }
            Err(e) => {
                let threads = std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(1);
                eprintln!("sysinfo hardware probe failed ({e}); using fallback host defaults");
                ("Unknown CPU".to_string(), threads, threads, 4096, 2048)
            }
        };

        let simd = Self::detect_simd();
        let gpus = Self::detect_gpus(&os);
        let assigned_tier = Self::determine_tier(total_memory_mb, cpu_physical_cores, &simd, &gpus);
        let recommended_engines = Self::recommend_engines(assigned_tier);

        HardwareProfile {
            os,
            arch,
            cpu_brand,
            cpu_physical_cores,
            cpu_logical_threads,
            total_memory_mb,
            available_memory_mb,
            simd,
            gpus,
            assigned_tier,
            recommended_engines,
        }
    }

    fn detect_simd() -> SimdSupport {
        #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
        {
            SimdSupport {
                avx: is_x86_feature_detected!("avx"),
                avx2: is_x86_feature_detected!("avx2"),
                avx512: is_x86_feature_detected!("avx512f"),
                neon: false,
            }
        }
        #[cfg(target_arch = "aarch64")]
        {
            SimdSupport {
                avx: false,
                avx2: false,
                avx512: false,
                neon: true,
            }
        }
        #[cfg(not(any(target_arch = "x86", target_arch = "x86_64", target_arch = "aarch64")))]
        {
            SimdSupport {
                avx: false,
                avx2: false,
                avx512: false,
                neon: false,
            }
        }
    }

    fn detect_gpus(_os: &str) -> Vec<GpuAccelerator> {
        let mut gpus = Self::query_nvidia_smi();

        if gpus.is_empty() {
            if let Ok(path) = std::env::var("CUDA_PATH") {
                gpus.push(GpuAccelerator {
                    name: format!("NVIDIA CUDA Runtime ({})", path),
                    vram_mb: 4096,
                    has_cuda: true,
                    has_mps: false,
                    has_directml: cfg!(target_os = "windows"),
                });
            }
        }

        #[cfg(target_os = "macos")]
        if gpus.is_empty() && std::env::consts::ARCH == "aarch64" {
            gpus.push(GpuAccelerator {
                name: "Apple Silicon Neural Engine / Metal".to_string(),
                vram_mb: 16384,
                has_cuda: false,
                has_mps: true,
                has_directml: false,
            });
        }

        #[cfg(target_os = "windows")]
        if gpus.is_empty() {
            // DirectML fallback capability on Windows when no NVIDIA driver/nvidia-smi is present
            gpus.push(GpuAccelerator {
                name: "DirectML GPU Hardware Adapter".to_string(),
                vram_mb: 2048,
                has_cuda: false,
                has_mps: false,
                has_directml: true,
            });
        }

        gpus
    }

    /// Query `nvidia-smi` for exact GPU model name(s) and VRAM capacity in MiB.
    pub fn query_nvidia_smi() -> Vec<GpuAccelerator> {
        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
        let mut candidates: Vec<&str> = vec!["nvidia-smi"];
        #[cfg(target_os = "windows")]
        {
            candidates.push(r"C:\Windows\System32\nvidia-smi.exe");
            candidates.push(r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe");
        }

        for exe in candidates {
            let mut cmd = std::process::Command::new(exe);
            cmd.args([
                "--query-gpu=name,memory.total",
                "--format=csv,noheader,nounits",
            ]);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            if let Ok(output) = cmd.output() {
                if output.status.success() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    let parsed = Self::parse_nvidia_smi_csv(&stdout);
                    if !parsed.is_empty() {
                        return parsed;
                    }
                }
            }
        }

        Vec::new()
    }

    pub fn parse_nvidia_smi_csv(stdout: &str) -> Vec<GpuAccelerator> {
        let mut gpus = Vec::new();
        for line in stdout.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some((raw_name, raw_vram)) = trimmed.rsplit_once(',') {
                let name = raw_name.trim();
                let vram_mb = raw_vram.trim().parse::<u64>().unwrap_or(0);
                if !name.is_empty() && vram_mb > 0 {
                    gpus.push(GpuAccelerator {
                        name: name.to_string(),
                        vram_mb,
                        has_cuda: true,
                        has_mps: false,
                        has_directml: cfg!(target_os = "windows"),
                    });
                }
            }
        }
        gpus
    }

    fn determine_tier(
        total_ram_mb: u64,
        _cores: usize,
        simd: &SimdSupport,
        gpus: &[GpuAccelerator],
    ) -> HardwareTier {
        let has_cuda_or_mps = gpus.iter().any(|g| g.has_cuda || g.has_mps);
        let max_vram = gpus.iter().map(|g| g.vram_mb).max().unwrap_or(0);

        if has_cuda_or_mps && max_vram >= 8192 && total_ram_mb >= 16384 {
            HardwareTier::Tier4Enterprise
        } else if (has_cuda_or_mps && max_vram >= 4096) || total_ram_mb >= 12288 {
            HardwareTier::Tier3Pro
        } else if simd.avx2 || simd.neon || total_ram_mb >= 6144 {
            HardwareTier::Tier2Standard
        } else {
            HardwareTier::Tier1Minimal
        }
    }

    fn recommend_engines(tier: HardwareTier) -> Vec<String> {
        match tier {
            HardwareTier::Tier4Enterprise => vec![
                "qwen3-tts".to_string(),
                "kokoro-82m-cuda".to_string(),
                "piper-onnx".to_string(),
                "edge-tts".to_string(),
            ],
            HardwareTier::Tier3Pro => vec![
                "kokoro-82m-gpu".to_string(),
                "kittentts".to_string(),
                "piper-onnx".to_string(),
                "edge-tts".to_string(),
            ],
            HardwareTier::Tier2Standard => vec![
                "piper-onnx".to_string(),
                "kokoro-82m-cpu".to_string(),
                "edge-tts".to_string(),
            ],
            HardwareTier::Tier1Minimal => vec!["edge-tts".to_string(), "piper-low-cpu".to_string()],
        }
    }
}
