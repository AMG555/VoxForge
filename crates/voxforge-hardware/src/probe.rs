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
        let gpus = Self::detect_gpus(&os, &arch, total_memory_mb);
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

    fn detect_gpus(os: &str, arch: &str, total_memory_mb: u64) -> Vec<GpuAccelerator> {
        let nvidia = Self::query_nvidia_smi();
        Self::assemble_gpus(os, arch, nvidia, total_memory_mb)
    }

    /// Combine real accelerator probes with platform facts. Never fabricate an
    /// accelerator from environment variables or assume a GPU exists on a host
    /// where nothing was detected.
    pub(crate) fn assemble_gpus(
        os: &str,
        arch: &str,
        nvidia_smi: Vec<GpuAccelerator>,
        total_memory_mb: u64,
    ) -> Vec<GpuAccelerator> {
        if !nvidia_smi.is_empty() {
            return nvidia_smi;
        }

        let is_macos = os.eq_ignore_ascii_case("macos") || os.eq_ignore_ascii_case("darwin");
        if is_macos && arch.eq_ignore_ascii_case("aarch64") && total_memory_mb > 0 {
            // Apple Silicon uses unified memory: the GPU can address system RAM,
            // so report the real installed memory rather than a fixed 16 GB.
            return vec![GpuAccelerator {
                name: "Apple Silicon GPU (Metal / unified memory)".to_string(),
                vram_mb: total_memory_mb,
                has_cuda: false,
                has_mps: true,
                has_directml: false,
            }];
        }

        Vec::new()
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
            // Retry once on transient failure/empty output (e.g. hybrid laptop GPU waking from D3cold),
            // without delaying non-NVIDIA hosts where the binary does not exist.
            for attempt in 0..2 {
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
                match cmd.output() {
                    Ok(output) => {
                        if output.status.success() {
                            let stdout = String::from_utf8_lossy(&output.stdout);
                            let parsed = Self::parse_nvidia_smi_csv(&stdout);
                            if !parsed.is_empty() {
                                return parsed;
                            }
                        }
                        if attempt == 0 {
                            std::thread::sleep(std::time::Duration::from_millis(150));
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    Err(_) if attempt == 0 => {
                        std::thread::sleep(std::time::Duration::from_millis(150));
                    }
                    Err(_) => break,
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
                let Ok(vram_mb) = raw_vram.trim().parse::<u64>() else {
                    continue;
                };
                if !name.is_empty() && vram_mb > 0 {
                    gpus.push(GpuAccelerator {
                        name: name.to_string(),
                        vram_mb,
                        has_cuda: true,
                        has_mps: false,
                        has_directml: false,
                    });
                }
            }
        }
        gpus
    }

    pub(crate) fn determine_tier(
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
        } else if total_ram_mb >= 4096 && (simd.avx2 || simd.neon || total_ram_mb >= 6144) {
            HardwareTier::Tier2Standard
        } else {
            HardwareTier::Tier1Minimal
        }
    }

    pub(crate) fn recommend_engines(tier: HardwareTier) -> Vec<String> {
        match tier {
            HardwareTier::Tier4Enterprise => vec![
                "qwen3-tts".to_string(),
                "kokoro".to_string(),
                "piper-tts".to_string(),
                "edge-tts".to_string(),
            ],
            HardwareTier::Tier3Pro => vec![
                "kokoro".to_string(),
                "piper-tts".to_string(),
                "pocket-tts".to_string(),
                "edge-tts".to_string(),
            ],
            HardwareTier::Tier2Standard => vec![
                "piper-tts".to_string(),
                "pocket-tts".to_string(),
                "kokoro".to_string(),
                "edge-tts".to_string(),
            ],
            HardwareTier::Tier1Minimal => vec!["piper-tts".to_string(), "edge-tts".to_string()],
        }
    }
}
