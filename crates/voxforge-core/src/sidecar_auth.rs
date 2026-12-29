//! Shared-secret authentication for the local Python neural sidecar.
//!
//! The API process generates one random token per process (or reuses an
//! operator-provided `VOXFORGE_SIDECAR_TOKEN`) and passes it to every managed
//! sidecar launch. Engine requests, health probes, and graceful shutdown
//! requests send the token in [`SIDECAR_TOKEN_HEADER`]. The sidecar enforces it
//! only when the environment variable is present, so manually launched
//! sidecars (and existing tooling) keep working.

use std::sync::OnceLock;

/// Environment variable used to hand the shared token to the sidecar process.
pub const SIDECAR_TOKEN_ENV: &str = "VOXFORGE_SIDECAR_TOKEN";
/// HTTP request header carrying the shared token.
pub const SIDECAR_TOKEN_HEADER: &str = "X-VoxForge-Sidecar-Token";

static PROCESS_TOKEN: OnceLock<String> = OnceLock::new();

/// Return the process-wide sidecar token, generating a random one on first use
/// when the environment does not configure one explicitly.
pub fn token() -> &'static str {
    PROCESS_TOKEN.get_or_init(|| {
        std::env::var(SIDECAR_TOKEN_ENV)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                )
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_is_non_empty_and_stable() {
        let first = token();
        assert!(first.len() >= 32);
        assert_eq!(first, token());
    }
}
