//! License-acknowledgment gates for optional Python runtime packages and sidecar
//! backends whose upstream weights are restricted or unverified.
//!
//! The model catalog has its own gate in `catalog.rs`; this module covers the
//! runtime-profile, runtime-package, and sidecar-start paths that bypass the
//! catalog and download weights directly from upstream.

use axum::http::StatusCode;
use axum::Json;
use voxforge_core::error::ProblemDetails;

const ACK_INSTRUCTION: &str =
    "Re-request with acknowledge_license=true to confirm you will comply with the upstream license.";

#[derive(Debug, Clone, Copy)]
pub struct RestrictedRuntimeLicense {
    pub risk_label: &'static str,
    pub license_label: &'static str,
    pub license_url: &'static str,
}

const OMNIVOICE_LICENSE: RestrictedRuntimeLicense = RestrictedRuntimeLicense {
    risk_label: "restricted",
    license_label: "CC-BY-NC (weights) / Apache-2.0 (code); non-commercial",
    license_url: "https://huggingface.co/k2-fsa/OmniVoice",
};

const INDICF5_LICENSE: RestrictedRuntimeLicense = RestrictedRuntimeLicense {
    risk_label: "unverified",
    license_label:
        "unverified community mirror (Aditya02/IndicF5); upstream AI4Bharat/IndicF5 is MIT and gated",
    license_url: "https://huggingface.co/Aditya02/IndicF5",
};

const F5TTS_LICENSE: RestrictedRuntimeLicense = RestrictedRuntimeLicense {
    risk_label: "restricted",
    license_label: "CC-BY-NC-4.0 (F5-TTS weights); non-commercial",
    license_url: "https://github.com/SWivid/F5-TTS",
};

const KITTEN_LICENSE: RestrictedRuntimeLicense = RestrictedRuntimeLicense {
    risk_label: "restricted",
    license_label: "Stellon Labs Community License (KittenTTS 2 weights)",
    license_url: "https://huggingface.co/KittenML/kitten-tts-2",
};

const AUTO_SIDECAR_LICENSE: RestrictedRuntimeLicense = RestrictedRuntimeLicense {
    risk_label: "restricted",
    license_label:
        "auto selection may load OmniVoice (CC-BY-NC weights), F5-TTS (CC-BY-NC-4.0), KittenTTS 2 (Stellon Labs Community License), or IndicF5 (unverified mirror)",
    license_url: "https://huggingface.co/k2-fsa/OmniVoice",
};

/// Runtime profiles that install restricted-license packages.
pub fn runtime_profile_license(profile: &str) -> Option<RestrictedRuntimeLicense> {
    match profile.trim().to_ascii_lowercase().as_str() {
        "full_cloning" => Some(OMNIVOICE_LICENSE),
        _ => None,
    }
}

/// Runtime package install targets that download restricted or unverified
/// licence artifacts.
pub fn runtime_install_target_license(target: &str) -> Option<RestrictedRuntimeLicense> {
    match target.trim().to_ascii_lowercase().as_str() {
        "indicf5" => Some(INDICF5_LICENSE),
        "kitten" => Some(KITTEN_LICENSE),
        _ => None,
    }
}

/// Sidecar backends whose startup may download restricted-license weights.
pub fn sidecar_backend_license(backend: &str) -> Option<RestrictedRuntimeLicense> {
    match backend.trim().to_ascii_lowercase().as_str() {
        "auto" => Some(AUTO_SIDECAR_LICENSE),
        "omnivoice" => Some(OMNIVOICE_LICENSE),
        "indicf5" => Some(INDICF5_LICENSE),
        "f5tts" => Some(F5TTS_LICENSE),
        "kitten" => Some(KITTEN_LICENSE),
        _ => None,
    }
}

/// Whether the installed runtime profile acknowledges OmniVoice weights.
/// Used to allow background auto-start only when `full_cloning` was installed
/// through the acknowledgment gate.
pub fn profile_acknowledges_omnivoice(profile: &str) -> bool {
    runtime_profile_license(profile).is_some()
}

pub fn license_acknowledgment_problem(
    subject: &str,
    notice: &RestrictedRuntimeLicense,
    instance: &str,
    instruction: &str,
) -> (StatusCode, Json<ProblemDetails>) {
    (
        StatusCode::CONFLICT,
        Json(ProblemDetails {
            problem_type: "https://www.voxforge.run.place/errors/license-acknowledgment-required"
                .to_string(),
            title: "License Acknowledgment Required".to_string(),
            status: 409,
            detail: format!(
                "'{subject}' has {} license terms ({}). {instruction} See {} for upstream terms.",
                notice.risk_label, notice.license_label, notice.license_url
            ),
            instance: instance.to_string(),
        }),
    )
}

pub fn runtime_license_acknowledgment_problem(
    subject: &str,
    notice: &RestrictedRuntimeLicense,
    instance: &str,
) -> (StatusCode, Json<ProblemDetails>) {
    license_acknowledgment_problem(subject, notice, instance, ACK_INSTRUCTION)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_targets_are_classified() {
        assert!(runtime_profile_license("full_cloning").is_some());
        assert!(runtime_profile_license("core_neural").is_none());
        assert!(runtime_profile_license("rust_core").is_none());
        assert!(runtime_install_target_license("indicf5").is_some());
        assert!(runtime_install_target_license("kitten").is_some());
        assert!(runtime_install_target_license("kokoro").is_none());
        assert!(runtime_install_target_license("pocket").is_none());
        assert!(sidecar_backend_license("auto").is_some());
        assert!(sidecar_backend_license("omnivoice").is_some());
        assert!(sidecar_backend_license("indicf5").is_some());
        assert!(sidecar_backend_license("f5tts").is_some());
        assert!(sidecar_backend_license("kitten").is_some());
        assert!(sidecar_backend_license("kokoro").is_none());
        assert!(sidecar_backend_license("pocket").is_none());
        assert!(profile_acknowledges_omnivoice("full_cloning"));
        assert!(!profile_acknowledges_omnivoice("core_neural"));
    }

    #[test]
    fn problem_uses_catalog_ack_error_contract() {
        let notice = runtime_profile_license("full_cloning").expect("full_cloning is gated");
        let (status, Json(problem)) = runtime_license_acknowledgment_problem(
            "Runtime profile 'full_cloning'",
            &notice,
            "/v1/system/setup/install",
        );
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            problem.problem_type,
            "https://www.voxforge.run.place/errors/license-acknowledgment-required"
        );
        assert_eq!(problem.status, 409);
        assert!(problem.detail.contains("acknowledge_license=true"));
        assert!(problem.detail.contains("CC-BY-NC"));
    }
}
