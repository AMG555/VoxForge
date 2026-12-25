//! Hardware-tier aware "max setup" planning.
//!
//! Normal users should not have to compare 23 catalogue rows to build a usable
//! stack — or burn gigabytes downloading duplicate TTS engines. The planner
//! picks a lean, non-redundant set that fits the detected hardware tier: one
//! best-fit primary TTS, one best-fit ASR, one tiny voice activity detector,
//! and (on Tier 2+) one small native Piper fallback when the primary TTS is not
//! already native Piper. Models already installed anywhere on the machine stay
//! in the plan as `installed`, so the one-click installer only downloads what
//! is missing.

use serde::{Deserialize, Serialize};
use voxforge_hardware::{HardwareProfile, HardwareTier};

use crate::models::{
    assess_system_fit, CatalogItem, ModelStatus, ModelType, QualityTier, SystemFitTier,
};

/// One model selected for the hardware-tier max setup.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaxSetupEntry {
    #[serde(flatten)]
    pub model: CatalogItem,
    /// `tts`, `asr`, `vad`, `baseline` (native Piper fallback), or `extra`.
    pub role: String,
    pub reason: String,
}

/// Complete max-setup recommendation for the active host.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaxSetupPlan {
    pub tier: HardwareTier,
    pub tier_label: String,
    pub title: String,
    pub summary: String,
    pub max_models: usize,
    pub total_bytes: u64,
    pub missing_bytes: u64,
    pub installed_count: usize,
    pub missing_count: usize,
    /// Restricted/unknown-licence models excluded unless the caller explicitly
    /// acknowledges their licence terms.
    #[serde(default)]
    pub skipped_restricted_ids: Vec<String>,
    pub items: Vec<MaxSetupEntry>,
}

/// Human-readable label for a hardware tier.
pub fn hardware_tier_label(tier: HardwareTier) -> &'static str {
    match tier {
        HardwareTier::Tier1Minimal => "Tier 1 Minimal",
        HardwareTier::Tier2Standard => "Tier 2 Standard",
        HardwareTier::Tier3Pro => "Tier 3 Pro",
        HardwareTier::Tier4Enterprise => "Tier 4 Enterprise",
    }
}

/// Maximum number of models a tier's lean recommended setup includes.
/// One best-fit engine per role (TTS, ASR, VAD, plus a tiny native Piper
/// fallback on Tier 2+) avoids burning gigabytes on redundant duplicate models.
pub fn max_models_for_tier(tier: HardwareTier) -> usize {
    match tier {
        HardwareTier::Tier1Minimal => 3,
        HardwareTier::Tier2Standard | HardwareTier::Tier3Pro | HardwareTier::Tier4Enterprise => 4,
    }
}

fn quality_label(tier: QualityTier) -> &'static str {
    match tier {
        QualityTier::CompactEdge => "compact",
        QualityTier::Standard => "standard",
        QualityTier::HighQuality => "high-quality",
        QualityTier::StudioFlagship => "studio-flagship",
    }
}

fn supports_english(item: &CatalogItem) -> bool {
    item.supported_languages
        .iter()
        .any(|lang| lang == "*" || lang.to_ascii_lowercase().starts_with("en"))
}

fn is_tier1_native_runtime(item: &CatalogItem) -> bool {
    matches!(
        item.runtime_requirement.as_str(),
        "native_piper_cli" | "onnx_runtime"
    )
}

fn is_eligible(item: &CatalogItem, hardware: &HardwareProfile) -> bool {
    // Optional backends that require a separate, non-default Python environment
    // (e.g. VoxCPM2) must stay explicit user installs, never auto-selected.
    if item.runtime_requirement == "isolated_python_sidecar" {
        return false;
    }
    let fit = item
        .system_fit
        .clone()
        .unwrap_or_else(|| assess_system_fit(item, hardware));
    if !matches!(fit.tier, SystemFitTier::Optimal | SystemFitTier::Good) {
        return false;
    }
    match hardware.assigned_tier {
        // The minimal tier targets old/low-RAM CPUs: only lean native runtimes
        // that work without a Python sidecar are part of its max setup.
        HardwareTier::Tier1Minimal => is_tier1_native_runtime(item),
        _ => true,
    }
}

struct Selection {
    item: CatalogItem,
    role: String,
    reason: String,
}

fn push_selection(
    selected: &mut Vec<Selection>,
    cap: usize,
    candidate: Option<CatalogItem>,
    role: &str,
    reason: impl FnOnce(&CatalogItem) -> String,
    hardware: &HardwareProfile,
) {
    if selected.len() >= cap {
        return;
    }
    let Some(item) = candidate else {
        return;
    };
    if selected.iter().any(|existing| existing.item.id == item.id) {
        return;
    }
    let reason = reason(&item);
    let _ = hardware;
    selected.push(Selection {
        item,
        role: role.to_string(),
        reason,
    });
}

fn select_max_setup_entries(
    eligible: &[CatalogItem],
    tier: HardwareTier,
    tier_label: &str,
    cap: usize,
    hardware: &HardwareProfile,
) -> Vec<Selection> {
    let mut selected: Vec<Selection> = Vec::new();

    // 1. Primary TTS: prefer a model that covers English (or all languages),
    //    then fall back to the highest-ranked compatible TTS.
    let primary_tts = eligible
        .iter()
        .find(|item| item.model_type == ModelType::Tts && supports_english(item))
        .or_else(|| {
            eligible
                .iter()
                .find(|item| item.model_type == ModelType::Tts)
        })
        .cloned();
    push_selection(
        &mut selected,
        cap,
        primary_tts,
        "tts",
        |item| {
            format!(
                "Best {} text-to-speech that fits {} ({}).",
                quality_label(item.quality_tier),
                tier_label,
                item.system_fit
                    .as_ref()
                    .map(|fit| fit.label.as_str())
                    .unwrap_or("compatible")
            )
        },
        hardware,
    );

    // 2. Best ASR: transcription and automatic reference-text generation.
    let best_asr = eligible
        .iter()
        .find(|item| item.model_type == ModelType::Asr)
        .cloned();
    push_selection(
        &mut selected,
        cap,
        best_asr,
        "asr",
        |item| {
            format!(
                "Highest-quality compatible speech recognition ({}, rank {}).",
                quality_label(item.quality_tier),
                item.quality_rank
            )
        },
        hardware,
    );

    // 3. Voice activity detection.
    let best_vad = eligible
        .iter()
        .find(|item| item.model_type == ModelType::Vad)
        .cloned();
    push_selection(
        &mut selected,
        cap,
        best_vad,
        "vad",
        |_| "Voice activity detection, silence gating, and clean segment boundaries.".to_string(),
        hardware,
    );

    // 4. Native Piper fallback for Tier 2+ so there is always an offline native
    //    CPU voice available even if the neural sidecar is stopped (no Python required).
    if tier != HardwareTier::Tier1Minimal {
        let baseline = eligible
            .iter()
            .find(|item| item.id == "piper-en-lessac-medium")
            .or_else(|| {
                eligible
                    .iter()
                    .find(|item| item.runtime_requirement == "native_piper_cli")
            })
            .cloned();
        push_selection(
            &mut selected,
            cap,
            baseline,
            "baseline",
            |_| {
                "Native Piper fallback: offline CPU voice requiring no Python for low-latency synthesis."
                    .to_string()
            },
            hardware,
        );
    }

    // 5. Lean by default: do NOT stuff duplicate multi-GB TTS or ASR engines
    //    into the one-click plan. Additional specialized engines remain
    //    available individually in the Model Catalog so users never burn disk
    //    space on unwanted downloads. When `include_restricted` is true, step 1
    //    already promotes the highest-ranked acknowledged TTS (e.g. OmniVoice)
    //    into the single primary `tts` slot instead of piling a second TTS on top.
    selected
}

/// Build the max-setup plan from catalogue items (with or without precomputed
/// `system_fit`) and the detected host hardware profile.
///
/// Unless `include_restricted` is true, models whose licence risk is not
/// permissive are left out of the plan. `skipped_restricted_ids` only reports
/// restricted/unknown models that acknowledging licenses would actually select
/// into this lean plan (never dead prompts that leave the plan unchanged).
pub fn build_max_setup_plan(
    mut items: Vec<CatalogItem>,
    hardware: &HardwareProfile,
    include_restricted: bool,
) -> MaxSetupPlan {
    for item in &mut items {
        if item.system_fit.is_none() {
            item.system_fit = Some(assess_system_fit(item, hardware));
        }
    }
    items.sort_by(|a, b| {
        b.quality_rank
            .cmp(&a.quality_rank)
            .then_with(|| {
                let sa = a.system_fit.as_ref().map_or(0, |fit| fit.score);
                let sb = b.system_fit.as_ref().map_or(0, |fit| fit.score);
                sb.cmp(&sa)
            })
            .then_with(|| a.id.cmp(&b.id))
    });

    let all_eligible: Vec<CatalogItem> = items
        .into_iter()
        .filter(|item| is_eligible(item, hardware))
        .collect();

    let tier = hardware.assigned_tier;
    let tier_label = hardware_tier_label(tier).to_string();
    let cap = max_models_for_tier(tier);

    let (selected, skipped_restricted_ids) = if include_restricted {
        (
            select_max_setup_entries(&all_eligible, tier, &tier_label, cap, hardware),
            Vec::new(),
        )
    } else {
        let permissive_eligible: Vec<CatalogItem> = all_eligible
            .iter()
            .filter(|item| !item.requires_license_acknowledgment())
            .cloned()
            .collect();
        let permissive_selected =
            select_max_setup_entries(&permissive_eligible, tier, &tier_label, cap, hardware);
        let full_selected =
            select_max_setup_entries(&all_eligible, tier, &tier_label, cap, hardware);
        let skipped: Vec<String> = full_selected
            .into_iter()
            .filter(|entry| entry.item.requires_license_acknowledgment())
            .filter(|entry| {
                !permissive_selected
                    .iter()
                    .any(|perm| perm.item.id == entry.item.id)
            })
            .map(|entry| entry.item.id)
            .collect();
        (permissive_selected, skipped)
    };

    let entries: Vec<MaxSetupEntry> = selected
        .into_iter()
        .map(|selection| MaxSetupEntry {
            model: selection.item,
            role: selection.role,
            reason: selection.reason,
        })
        .collect();

    let installed_count = entries
        .iter()
        .filter(|entry| entry.model.status == ModelStatus::Installed)
        .count();
    let missing_count = entries.len().saturating_sub(installed_count);
    let total_bytes: u64 = entries.iter().map(|entry| entry.model.size_bytes).sum();
    let missing_bytes: u64 = entries
        .iter()
        .filter(|entry| entry.model.status != ModelStatus::Installed)
        .map(|entry| entry.model.size_bytes)
        .sum();

    let summary = if entries.is_empty() {
        format!(
            "No catalogue models fit {} on the detected hardware.",
            tier_label
        )
    } else if missing_count == 0 {
        format!(
            "All {installed_count} recommended models for {tier_label} are already installed on this system."
        )
    } else {
        format!(
            "{installed_count} of {} recommended models for {tier_label} already installed · {missing_count} to download ({:.1} GB).",
            entries.len(),
            missing_bytes as f64 / (1024.0 * 1024.0 * 1024.0)
        )
    };

    let summary = if skipped_restricted_ids.is_empty() {
        summary
    } else {
        format!(
            "{summary} {} restricted model{} excluded pending license acknowledgment.",
            skipped_restricted_ids.len(),
            if skipped_restricted_ids.len() == 1 {
                ""
            } else {
                "s"
            }
        )
    };

    MaxSetupPlan {
        tier,
        tier_label: tier_label.clone(),
        title: format!("{tier_label} max setup"),
        summary,
        max_models: cap,
        total_bytes,
        missing_bytes,
        installed_count,
        missing_count,
        skipped_restricted_ids,
        items: entries,
    }
}

/// Ids from a plan that still need a download, in plan order.
pub fn missing_model_ids(plan: &MaxSetupPlan) -> Vec<String> {
    plan.items
        .iter()
        .filter(|entry| entry.model.status != ModelStatus::Installed)
        .map(|entry| entry.model.id.clone())
        .collect()
}

/// Ids from a plan that are already installed anywhere on the system.
pub fn installed_model_ids(plan: &MaxSetupPlan) -> Vec<String> {
    plan.items
        .iter()
        .filter(|entry| entry.model.status == ModelStatus::Installed)
        .map(|entry| entry.model.id.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ModelFormat;
    use voxforge_hardware::{GpuAccelerator, SimdSupport};

    fn hardware(tier: HardwareTier, memory_mb: u64, vram_mb: u64) -> HardwareProfile {
        HardwareProfile {
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            cpu_brand: "Test CPU".to_string(),
            cpu_physical_cores: 4,
            cpu_logical_threads: 8,
            total_memory_mb: memory_mb,
            available_memory_mb: memory_mb,
            simd: SimdSupport {
                avx: true,
                avx2: tier != HardwareTier::Tier1Minimal,
                avx512: false,
                neon: false,
            },
            gpus: if vram_mb > 0 {
                vec![GpuAccelerator {
                    name: "Test GPU".to_string(),
                    vram_mb,
                    has_cuda: true,
                    has_mps: false,
                    has_directml: false,
                }]
            } else {
                Vec::new()
            },
            assigned_tier: tier,
            recommended_engines: Vec::new(),
        }
    }

    fn item(
        id: &str,
        model_type: ModelType,
        runtime: &str,
        ram_mb: u64,
        vram_mb: u64,
        rank: u8,
        langs: &[&str],
    ) -> CatalogItem {
        let status = if id == "omnivoice-base" {
            ModelStatus::Installed
        } else {
            ModelStatus::Available
        };
        let license_risk = if id == "omnivoice-base" || id == "indextts-2_5" {
            crate::models::LicenseRisk::Restricted
        } else {
            crate::models::LicenseRisk::Permissive
        };
        CatalogItem {
            id: id.to_string(),
            name: id.to_string(),
            description: String::new(),
            model_type,
            format: ModelFormat::Onnx,
            size_bytes: 1024 * 1024 * 100,
            sha256: String::new(),
            download_url: String::new(),
            docs_url: String::new(),
            license: String::new(),
            license_url: String::new(),
            license_risk,
            pros: Vec::new(),
            cons: Vec::new(),
            best_for: Vec::new(),
            min_ram_mb: ram_mb,
            min_vram_mb: vram_mb,
            requires_gpu: false,
            runtime_requirement: runtime.to_string(),
            supported_languages: langs.iter().map(|s| s.to_string()).collect(),
            quality_tier: QualityTier::HighQuality,
            quality_rank: rank,
            status,
            installed_at: None,
            local_path: None,
            installed_source: None,
            system_fit: None,
        }
    }

    fn sample_catalog() -> Vec<CatalogItem> {
        vec![
            item(
                "piper-en-lessac-medium",
                ModelType::Tts,
                "native_piper_cli",
                512,
                0,
                74,
                &["en"],
            ),
            item(
                "kokoro-v0_19",
                ModelType::Tts,
                "python_kokoro",
                2048,
                0,
                86,
                &["en", "ja"],
            ),
            item(
                "omnivoice-base",
                ModelType::Tts,
                "python_sidecar",
                4096,
                4096,
                98,
                &["*"],
            ),
            item(
                "indicf5-indic",
                ModelType::Tts,
                "python_sidecar",
                2048,
                0,
                95,
                &["ml", "hi"],
            ),
            item(
                "indextts-2_5",
                ModelType::Tts,
                "python_sidecar",
                4096,
                6144,
                94,
                &["en"],
            ),
            item(
                "chatterbox-multilingual",
                ModelType::Tts,
                "python_sidecar",
                4096,
                4096,
                93,
                &["en", "ar"],
            ),
            item(
                "whisper-small",
                ModelType::Asr,
                "python_sidecar",
                2048,
                0,
                88,
                &["en"],
            ),
            item(
                "whisper-base",
                ModelType::Asr,
                "python_sidecar",
                1024,
                0,
                72,
                &["en"],
            ),
            item(
                "sherpa-onnx-asr",
                ModelType::Asr,
                "onnx_runtime",
                512,
                0,
                52,
                &["en"],
            ),
            item(
                "silero-vad",
                ModelType::Vad,
                "onnx_runtime",
                256,
                0,
                90,
                &["*"],
            ),
        ]
    }

    fn ids(plan: &MaxSetupPlan) -> Vec<&str> {
        plan.items
            .iter()
            .map(|entry| entry.model.id.as_str())
            .collect()
    }

    #[test]
    fn tier1_only_selects_lean_native_runtimes() {
        let hw = hardware(HardwareTier::Tier1Minimal, 2048, 0);
        let plan = build_max_setup_plan(sample_catalog(), &hw, false);
        assert_eq!(plan.max_models, 3);
        assert_eq!(
            ids(&plan),
            vec!["piper-en-lessac-medium", "sherpa-onnx-asr", "silero-vad"]
        );
        assert!(plan
            .items
            .iter()
            .all(|entry| is_tier1_native_runtime(&entry.model)));
    }

    #[test]
    fn tier2_prefers_english_tts_and_covers_all_roles() {
        let hw = hardware(HardwareTier::Tier2Standard, 8192, 0);
        let plan = build_max_setup_plan(sample_catalog(), &hw, false);
        assert_eq!(plan.max_models, 4);
        assert_eq!(
            ids(&plan),
            vec![
                "kokoro-v0_19",
                "whisper-small",
                "silero-vad",
                "piper-en-lessac-medium"
            ]
        );
        let roles: Vec<&str> = plan.items.iter().map(|e| e.role.as_str()).collect();
        assert_eq!(roles, vec!["tts", "asr", "vad", "baseline"]);
    }

    #[test]
    fn tier3_gpu_uses_flagship_without_redundant_extras() {
        let hw = hardware(HardwareTier::Tier3Pro, 16384, 4096);
        let plan = build_max_setup_plan(sample_catalog(), &hw, true);
        assert_eq!(plan.max_models, 4);
        assert_eq!(
            ids(&plan),
            vec![
                "omnivoice-base",
                "whisper-small",
                "silero-vad",
                "piper-en-lessac-medium"
            ]
        );
        assert_eq!(plan.items[0].model.id, "omnivoice-base");
        assert_eq!(plan.items[0].model.status, ModelStatus::Installed);
        assert_eq!(plan.installed_count, 1);
        assert_eq!(plan.missing_count, 3);
        assert!(plan.missing_bytes < plan.total_bytes);
        assert!(plan.skipped_restricted_ids.is_empty());
        assert!(!missing_model_ids(&plan).contains(&"omnivoice-base".to_string()));
        assert!(installed_model_ids(&plan).contains(&"omnivoice-base".to_string()));
    }

    #[test]
    fn default_plan_excludes_restricted_models_and_only_reports_actionable_ones() {
        let hw = hardware(HardwareTier::Tier3Pro, 16384, 4096);
        let plan = build_max_setup_plan(sample_catalog(), &hw, false);
        let selected = ids(&plan);
        assert!(!selected.contains(&"omnivoice-base"));
        assert!(!selected.contains(&"indextts-2_5"));
        assert_eq!(plan.skipped_restricted_ids, vec!["omnivoice-base"]);
        assert!(plan
            .items
            .iter()
            .all(|entry| !entry.model.requires_license_acknowledgment()));
    }

    #[test]
    fn cpu_only_tier3_reports_no_unselectable_restricted_models() {
        let hw = hardware(HardwareTier::Tier3Pro, 16384, 0);
        let default_plan = build_max_setup_plan(sample_catalog(), &hw, false);
        let acked_plan = build_max_setup_plan(sample_catalog(), &hw, true);
        assert_eq!(default_plan.items[0].model.id, "kokoro-v0_19");
        assert!(default_plan.skipped_restricted_ids.is_empty());
        assert_eq!(ids(&default_plan), ids(&acked_plan));
    }

    #[test]
    fn acknowledged_restricted_model_replaces_primary_tts_without_duplicating() {
        let hw = hardware(HardwareTier::Tier3Pro, 16384, 4096);
        let default_plan = build_max_setup_plan(sample_catalog(), &hw, false);
        assert!(default_plan
            .skipped_restricted_ids
            .contains(&"omnivoice-base".to_string()));
        assert!(default_plan
            .items
            .iter()
            .all(|entry| entry.model.license_risk == crate::models::LicenseRisk::Permissive));
        assert_eq!(default_plan.items[0].model.id, "chatterbox-multilingual");

        let acked_plan = build_max_setup_plan(sample_catalog(), &hw, true);
        assert!(acked_plan.skipped_restricted_ids.is_empty());
        assert_eq!(acked_plan.items[0].model.id, "omnivoice-base");
        assert_eq!(
            acked_plan
                .items
                .iter()
                .filter(|entry| entry.role == "tts")
                .count(),
            1
        );
    }

    #[test]
    fn tier4_stays_lean_with_one_model_per_role() {
        let hw = hardware(HardwareTier::Tier4Enterprise, 32768, 8192);
        let plan = build_max_setup_plan(sample_catalog(), &hw, true);
        assert_eq!(plan.max_models, 4);
        assert_eq!(plan.items.len(), 4);
        let roles: Vec<&str> = plan.items.iter().map(|e| e.role.as_str()).collect();
        assert_eq!(roles, vec!["tts", "asr", "vad", "baseline"]);
    }
}
