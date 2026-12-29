//! Security controls and input hardening for VoxForge MCP server.
//!
//! Enforces:
//! - Strict path validation to prevent directory traversal and system file overwrites.
//! - Bounds checking on textual and audio base64/hex inputs to prevent memory exhaustion (DoS).
//! - Safe base64 / hex audio decoding with memory-efficient decoding.

use std::path::{Path, PathBuf};

/// Maximum allowed character length for text inputs to prevent memory exhaustion.
pub const MAX_TEXT_INPUT_CHARS: usize = 100_000;

/// Maximum allowed string length for base64 / hex audio payloads (~32 MB).
pub const MAX_AUDIO_PAYLOAD_CHARS: usize = 32 * 1024 * 1024;

/// Permitted file extensions for input audio/media files.
const ALLOWED_INPUT_EXTENSIONS: &[&str] = &[
    "wav", "wave", "mp3", "mp4", "mkv", "mov", "webm", "flac", "ogg", "m4a", "pcm", "json",
];

/// Permitted file extensions for generated output files.
const ALLOWED_OUTPUT_EXTENSIONS: &[&str] = &["wav", "pcm", "json", "srt", "vtt", "txt", "zip"];

/// Validate that text input does not exceed safe length.
pub fn validate_text_length(text: &str, field_name: &str) -> Result<(), String> {
    if text.len() > MAX_TEXT_INPUT_CHARS {
        return Err(format!(
            "Input field '{field_name}' exceeds maximum allowed length of {} characters (received {})",
            MAX_TEXT_INPUT_CHARS,
            text.len()
        ));
    }
    Ok(())
}

/// Validate that audio string payload does not exceed memory safety caps.
pub fn validate_audio_payload_length(payload: &str, field_name: &str) -> Result<(), String> {
    if payload.len() > MAX_AUDIO_PAYLOAD_CHARS {
        return Err(format!(
            "Audio payload '{field_name}' exceeds maximum allowed length of {} bytes (received {})",
            MAX_AUDIO_PAYLOAD_CHARS,
            payload.len()
        ));
    }
    Ok(())
}

/// Validate and sanitize an input file path to prevent directory traversal and sensitive file access.
pub fn validate_safe_input_path(raw_path: &str) -> Result<PathBuf, String> {
    validate_safe_path_internal(raw_path, ALLOWED_INPUT_EXTENSIONS, false)
}

/// Validate and sanitize an output file path to ensure safe directory target and permitted extension.
pub fn validate_safe_output_path(raw_path: &str) -> Result<PathBuf, String> {
    validate_safe_path_internal(raw_path, ALLOWED_OUTPUT_EXTENSIONS, true)
}

fn validate_safe_path_internal(
    raw_path: &str,
    allowed_exts: &[&str],
    is_output: bool,
) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty".to_string());
    }

    // Disallow null bytes
    if trimmed.contains('\0') {
        return Err("File path contains forbidden null byte".to_string());
    }

    let path = Path::new(trimmed);

    // Check for directory traversal sequences ("..")
    for component in path.components() {
        if let std::path::Component::ParentDir = component {
            return Err(
                "Parent directory traversal ('..') is strictly forbidden for security".to_string(),
            );
        }
    }

    // Extension validation
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .ok_or_else(|| {
            format!(
                "File path must have an allowed extension: [{}]",
                allowed_exts.join(", ")
            )
        })?;

    if !allowed_exts.contains(&ext.as_str()) {
        return Err(format!(
            "File extension '.{ext}' is not permitted. Allowed extensions: [{}]",
            allowed_exts.join(", ")
        ));
    }

    // Block sensitive system directories. Normalise separators to '/' on both
    // sides so the check works on POSIX paths too, and unwrap Windows
    // verbatim/device prefixes first (`\\?\C:\Windows\...` is the same file as
    // `C:\Windows\...` but did not match the raw prefix).
    let forbidden_prefixes = [
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/system volume information",
        "/etc",
        "/proc",
        "/sys",
        "/bin",
        "/sbin",
        "/usr/bin",
        "/dev",
        "/root",
    ];

    let path_str_lower = normalize_for_compare(trimmed);
    if let Some(blocked) = forbidden_prefixes
        .iter()
        .find(|prefix| path_str_lower.starts_with(*prefix))
    {
        return Err(format!(
            "Access to system directory '{blocked}' is blocked for security"
        ));
    }

    // Resolve symlinks/junctions via the nearest existing ancestor. Relative
    // paths are anchored to the current directory so a symlink created in the
    // working directory cannot bypass the system-directory checks. If no
    // ancestor can be canonicalized (e.g. an unreachable UNC share), fall back
    // to the already-normalized lexical path rather than rejecting valid input.
    let resolved_lower = match resolve_existing_ancestor(path) {
        Ok(resolved) => normalize_for_compare(&resolved.to_string_lossy()),
        Err(_) => path_str_lower.clone(),
    };
    if let Some(blocked) = forbidden_prefixes
        .iter()
        .find(|prefix| resolved_lower.starts_with(*prefix))
    {
        return Err(format!(
            "Resolved path points into a system directory ('{blocked}'), which is blocked"
        ));
    }

    // Ensure parent directory exists for output files
    if is_output {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
    }

    Ok(path.to_path_buf())
}

/// Normalize a path string for prefix comparison: lowercase, forward slashes,
/// and strip Windows verbatim/device prefixes.
fn normalize_for_compare(raw: &str) -> String {
    let mut s = raw.to_lowercase().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/unc/") {
        s = format!("//{rest}");
    } else if let Some(rest) = s.strip_prefix("//?/").or_else(|| s.strip_prefix("//./")) {
        s = rest.to_string();
    }
    s
}

/// Canonicalize `path`, falling back to the canonical form of its nearest
/// existing ancestor joined with the remaining (not-yet-created) components.
fn resolve_existing_ancestor(path: &Path) -> std::io::Result<PathBuf> {
    let mut probe = if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match std::fs::canonicalize(&probe) {
            Ok(base) => {
                let mut resolved = base;
                for part in tail.iter().rev() {
                    resolved.push(part);
                }
                return Ok(resolved);
            }
            Err(e) => match probe.file_name().map(|n| n.to_os_string()) {
                Some(name) => {
                    probe.pop();
                    tail.push(name);
                    if probe.as_os_str().is_empty() {
                        return Err(e);
                    }
                }
                None => return Err(e),
            },
        }
    }
}

/// Read an already-validated input file, enforcing `max_bytes` before and
/// during the read so a growing file cannot exhaust memory between a metadata
/// check and `read_to_end`.
pub fn read_validated_file_capped(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Read error: {e}"))?;
    if !meta.is_file() {
        return Err(format!("Path is not a regular file: {path:?}"));
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "File exceeds the {}MB limit ({} bytes)",
            max_bytes / (1024 * 1024),
            meta.len()
        ));
    }
    let file = std::fs::File::open(path).map_err(|e| format!("Read error: {e}"))?;
    let mut limited = std::io::Read::take(file, max_bytes.saturating_add(1));
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut limited, &mut bytes).map_err(|e| format!("Read error: {e}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!(
            "File exceeds the {}MB limit",
            max_bytes / (1024 * 1024)
        ));
    }
    Ok(bytes)
}

/// Validate an input path and read it with a hard byte cap. Runs blocking IO;
/// callers on async paths should invoke this inside a blocking task.
pub fn read_input_file_capped(raw_path: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    let safe = validate_safe_input_path(raw_path)?;
    read_validated_file_capped(&safe, max_bytes)
}

/// Safely decode audio from hex, base64 (with or without data URL), or raw bytes.
pub fn safe_decode_audio_bytes(payload: &str) -> Result<Vec<u8>, String> {
    validate_audio_payload_length(payload, "audio")?;

    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return Err("Audio payload cannot be empty".to_string());
    }

    // Check data URI prefix
    let clean = if let Some(idx) = trimmed.find(";base64,") {
        &trimmed[idx + 8..]
    } else if let Some(idx) = trimmed.find(',') {
        &trimmed[idx + 1..]
    } else {
        trimmed
    };

    let clean = clean.trim();

    // Check if hex encoded
    if clean.len() >= 8
        && clean.len() % 2 == 0
        && clean.chars().take(32).all(|c| c.is_ascii_hexdigit())
    {
        if let Ok(bytes) = hex::decode(clean) {
            return Ok(bytes);
        }
    }

    // Base64 decode
    decode_base64(clean).ok_or_else(|| "Failed to decode base64 or hex audio payload".to_string())
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut table = [0xFFu8; 256];
    for (i, &b) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[b as usize] = i as u8;
    }
    table[b'-' as usize] = 62;
    table[b'_' as usize] = 63;

    if input.is_empty() {
        return None;
    }

    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = table[b as usize];
        if val == 0xFF {
            continue;
        }
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }

    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_safe_path_traversal() {
        assert!(validate_safe_output_path("../malicious.wav").is_err());
        assert!(validate_safe_output_path("dir/../../secret.wav").is_err());
        assert!(validate_safe_output_path("safe_output.wav").is_ok());
        assert!(validate_safe_output_path("sub/folder/audio.pcm").is_ok());
    }

    #[test]
    fn test_validate_safe_path_verbatim_prefix_bypass() {
        // Verbatim/device prefixes name the same file but defeat a naive
        // string-prefix check; they must still be blocked.
        assert!(validate_safe_output_path(r"\\?\C:\Windows\System32\evil.wav").is_err());
        assert!(validate_safe_output_path(r"\\.\C:\Windows\evil.pcm").is_err());
        assert!(validate_safe_output_path(r"\\?\UNC\server\share\evil.wav").is_ok());
    }

    #[test]
    fn test_validate_safe_path_extensions() {
        assert!(validate_safe_output_path("audio.exe").is_err());
        assert!(validate_safe_output_path("audio.bat").is_err());
        assert!(validate_safe_output_path("audio.wav").is_ok());
        assert!(validate_safe_output_path("speech.srt").is_ok());
    }

    #[test]
    fn test_validate_text_length_limit() {
        assert!(validate_text_length("normal short text", "prompt").is_ok());
        let huge = "a".repeat(MAX_TEXT_INPUT_CHARS + 1);
        assert!(validate_text_length(&huge, "prompt").is_err());
    }

    #[test]
    fn test_read_input_file_capped_enforces_limit_and_path_rules() {
        let dir = std::env::temp_dir().join(format!(
            "voxforge-mcp-security-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("input.wav");
        std::fs::write(&path, b"1234567890").unwrap();

        let ok = read_input_file_capped(&path.to_string_lossy(), 10).unwrap();
        assert_eq!(ok, b"1234567890");
        assert!(read_input_file_capped(&path.to_string_lossy(), 9).is_err());

        // Path traversal is rejected before reading.
        assert!(read_input_file_capped("../secret.wav", 1024).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_read_validated_file_capped_rejects_directory() {
        let dir = std::env::temp_dir();
        assert!(read_validated_file_capped(&dir, 1024).is_err());
    }
}
