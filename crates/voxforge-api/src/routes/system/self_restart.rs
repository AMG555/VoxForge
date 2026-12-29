//! Detached cross-platform self-restart scripts, PID wait flags, and graceful exit hook.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use chrono::Utc;

use super::*;

static GRACEFUL_EXIT_HANDLER: OnceLock<std::sync::Arc<dyn Fn() + Send + Sync>> = OnceLock::new();

pub(super) fn normalize_restart_exe_path(exe: &Path) -> String {
    let raw = exe.to_string_lossy();
    #[cfg(any(windows, test))]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

#[cfg(any(target_os = "windows", test))]
fn escape_ps_single_quoted(input: &str) -> String {
    input.replace('\'', "''")
}

#[cfg(any(target_os = "windows", test))]
fn encode_base64_std(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn encode_powershell_encoded_command(script: &str) -> String {
    let mut utf16le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    encode_base64_std(&utf16le)
}

#[cfg(any(target_os = "windows", test))]
fn format_ps_start_process_arg(arg: &str) -> String {
    let needs_win32_quotes = arg.is_empty() || arg.chars().any(|c| c.is_whitespace() || c == '"');
    if !needs_win32_quotes {
        return format!("'{}'", escape_ps_single_quoted(arg));
    }

    let mut win32_quoted = String::with_capacity(arg.len() + 4);
    win32_quoted.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                win32_quoted.push('\\');
            }
            win32_quoted.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                win32_quoted.push('\\');
            }
            win32_quoted.push(ch);
            backslashes = 0;
        }
    }
    for _ in 0..(backslashes * 2) {
        win32_quoted.push('\\');
    }
    win32_quoted.push('"');
    format!("'{}'", escape_ps_single_quoted(&win32_quoted))
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn build_windows_restart_ps_script(
    pid: u32,
    exe_path: &str,
    work_dir: Option<&str>,
    args: &[String],
) -> String {
    let mut lines = vec![
        format!("Wait-Process -Id {pid} -Timeout 15 -ErrorAction SilentlyContinue"),
        "Start-Sleep -Milliseconds 700".to_string(),
    ];

    let mut start_cmd = format!(
        "Start-Process -FilePath '{}'",
        escape_ps_single_quoted(exe_path)
    );
    if let Some(wd) = work_dir.filter(|w| !w.trim().is_empty()) {
        start_cmd.push_str(&format!(
            " -WorkingDirectory '{}'",
            escape_ps_single_quoted(wd)
        ));
    }
    if !args.is_empty() {
        let quoted_args: Vec<String> = args
            .iter()
            .map(|a| format_ps_start_process_arg(a))
            .collect();
        start_cmd.push_str(&format!(" -ArgumentList @({})", quoted_args.join(", ")));
    }
    lines.push(start_cmd);
    lines.join("; ")
}

#[cfg(any(windows, test))]
pub(super) fn build_windows_cmd_restart_raw_args(exe_path: &str, args: &[String]) -> String {
    let escaped_exe = exe_path.replace('"', "");
    let escaped_args = args
        .iter()
        .map(|a| format!("\"{}\"", a.replace('"', "")))
        .collect::<Vec<_>>()
        .join(" ");
    if escaped_args.is_empty() {
        format!(r#"/D /S /C "ping -n 3 127.0.0.1 > nul & "{escaped_exe}"""#)
    } else {
        format!(r#"/D /S /C "ping -n 3 127.0.0.1 > nul & "{escaped_exe}" {escaped_args}""#)
    }
}

const WAIT_EXIT_PID_FLAG: &str = "--wait-exit-pid";
const RESTART_PARENT_WAIT_MAX: Duration = Duration::from_secs(20);
const RESTART_SETTLE_DELAY: Duration = Duration::from_millis(650);

/// Register a UI/runtime shutdown hook (e.g. Tauri `AppHandle::exit(0)`) so self-restart tears
/// down windows, tray icons, and single-instance listeners cleanly before kernel process exit.
pub fn register_graceful_exit_handler(handler: std::sync::Arc<dyn Fn() + Send + Sync>) {
    let _ = GRACEFUL_EXIT_HANDLER.set(handler);
}

fn resolve_restart_log_path() -> PathBuf {
    let base = std::env::var_os("VOXFORGE_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(crate::server::resolve_default_data_dir);
    base.join("logs").join("restart.log")
}

fn append_restart_log(message: &str) {
    let log_path = resolve_restart_log_path();
    if let Some(parent) = log_path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > 256 * 1024 {
            let rotated = log_path.with_file_name("restart.log.1");
            let _ = std::fs::remove_file(&rotated);
            let _ = std::fs::rename(&log_path, &rotated);
        }
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        use std::io::Write;
        let _ = writeln!(
            file,
            "[{}] [pid={}] {}",
            Utc::now().to_rfc3339(),
            std::process::id(),
            message
        );
    }
}

/// Extract `--wait-exit-pid <pid>` (or `--wait-exit-pid=<pid>`) and return remaining arguments.
pub fn parse_wait_exit_pid_from_os_args<I>(args: I) -> (Option<u32>, Vec<std::ffi::OsString>)
where
    I: IntoIterator<Item = std::ffi::OsString>,
{
    let mut iter = args.into_iter();
    let mut wait_pid = None;
    let mut filtered = Vec::new();
    while let Some(arg) = iter.next() {
        if arg == WAIT_EXIT_PID_FLAG {
            if let Some(next_arg) = iter.next() {
                if let Some(pid) = next_arg.to_str().and_then(|s| s.trim().parse::<u32>().ok()) {
                    wait_pid = Some(pid);
                }
            }
            continue;
        }
        if let Some(raw) = arg.to_str() {
            if let Some(val) = raw.strip_prefix("--wait-exit-pid=") {
                if let Ok(pid) = val.trim().parse::<u32>() {
                    wait_pid = Some(pid);
                }
                continue;
            }
        }
        filtered.push(arg);
    }
    (wait_pid, filtered)
}

fn filter_restart_forward_args(args: &[String]) -> Vec<String> {
    let (_, filtered) = parse_wait_exit_pid_from_os_args(args.iter().map(std::ffi::OsString::from));
    filtered
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect()
}

#[cfg(windows)]
pub(super) fn wait_for_pid_exit(pid: u32, max_wait: Duration) {
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handles: i32, process_id: u32) -> isize;
        fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
        fn CloseHandle(handle: isize) -> i32;
    }

    let timeout_ms = max_wait.as_millis().min(u32::MAX as u128) as u32;
    // SAFETY: OpenProcess, WaitForSingleObject, and CloseHandle operate on a plain PID value and
    // verify non-zero process handles before waiting or closing.
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid);
        if handle != 0 {
            let wait_res = WaitForSingleObject(handle, timeout_ms);
            let _ = CloseHandle(handle);
            if wait_res == WAIT_TIMEOUT {
                append_restart_log(&format!(
                    "Timed out after {}ms waiting for parent pid={pid} to exit",
                    timeout_ms
                ));
            }
        }
    }
}

#[cfg(not(windows))]
pub(super) fn wait_for_pid_exit(pid: u32, max_wait: Duration) {
    #[cfg(unix)]
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let deadline = std::time::Instant::now() + max_wait;
    #[cfg(unix)]
    if let Ok(raw_pid) = i32::try_from(pid) {
        while std::time::Instant::now() < deadline {
            // SAFETY: signal 0 queries process existence without delivering any signal.
            let res = unsafe { kill(raw_pid, 0) };
            if res != 0 && std::io::Error::last_os_error().raw_os_error() != Some(1) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Wait cleanly for a previous VoxForge instance passed via `--wait-exit-pid <pid>` to exit,
/// then return filtered process arguments with `--wait-exit-pid` removed.
pub fn wait_for_parent_process_exit_if_requested() -> Vec<std::ffi::OsString> {
    let (wait_pid, filtered) = parse_wait_exit_pid_from_os_args(std::env::args_os());
    if let Some(pid) = wait_pid {
        if pid != 0 && pid != std::process::id() {
            append_restart_log(&format!("Waiting for previous instance pid={pid} to exit"));
            wait_for_pid_exit(pid, RESTART_PARENT_WAIT_MAX);
            std::thread::sleep(RESTART_SETTLE_DELAY);
            append_restart_log(&format!(
                "Previous instance pid={pid} exited; continuing startup"
            ));
        }
    }
    filtered
}

/// Detect whether `--version` output belongs to a build (>= 0.9.6) that supports `--wait-exit-pid`.
pub fn parse_version_supports_wait_exit_pid(version_output: &str) -> bool {
    for token in version_output.split_whitespace() {
        if let Some((maj, min, patch, _)) = parse_semver(token) {
            return (maj, min, patch) >= (0, 9, 6);
        }
    }
    false
}

fn exe_supports_wait_exit_pid(exe_path: &str) -> bool {
    let mut cmd = std::process::Command::new(exe_path);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output() {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            parse_version_supports_wait_exit_pid(&stdout)
        }
        _ => false,
    }
}

#[cfg(windows)]
fn spawn_detached_windows_command<F>(
    build_cmd: F,
    extra_flags: u32,
) -> std::io::Result<(std::process::Child, &'static str)>
where
    F: Fn() -> std::process::Command,
{
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

    // Try escaping any Job Object with KILL_ON_JOB_CLOSE (e.g. Inno Setup, Explorer PCA),
    // falling back when parent sits inside a non-breakaway Job Object (ERROR_ACCESS_DENIED).
    let attempts: [(u32, &'static str); 2] = [
        (
            CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB | extra_flags,
            "breakaway+new_group",
        ),
        (CREATE_NEW_PROCESS_GROUP | extra_flags, "new_group_fallback"),
    ];

    let mut last_err = None;
    for (flags, label) in attempts {
        let mut cmd = build_cmd();
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(flags);
        match cmd.spawn() {
            Ok(child) => return Ok((child, label)),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("Windows restart spawn failed")))
}

fn trigger_graceful_exit() {
    if let Some(handler) = GRACEFUL_EXIT_HANDLER.get() {
        append_restart_log("Invoking registered graceful UI exit handler");
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(1500));
            append_restart_log("Graceful UI exit safety timeout reached; exiting process");
            std::process::exit(0);
        });
        handler();
    } else {
        append_restart_log("Exiting process cleanly via std::process::exit(0)");
        std::process::exit(0);
    }
}

pub(super) async fn schedule_self_restart(preferred_exe: Option<PathBuf>) -> Result<(), String> {
    let current_exe = std::env::current_exe().map_err(|e| format!("Cannot locate exe: {e}"))?;
    let exe = match preferred_exe {
        Some(p) if p.exists() => p,
        _ => current_exe,
    };
    let normalized_exe = normalize_restart_exe_path(&exe);
    let work_dir = Path::new(&normalized_exe)
        .parent()
        .map(normalize_restart_exe_path);
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let args = filter_restart_forward_args(&raw_args);
    let current_pid = std::process::id();
    let is_desktop = is_desktop_executable(Path::new(&normalized_exe));

    append_restart_log(&format!(
        "Scheduling self-restart target={} desktop={} args={:?}",
        normalized_exe, is_desktop, args
    ));

    let supports_direct_wait = exe_supports_wait_exit_pid(&normalized_exe);

    #[cfg(windows)]
    let (child_pid, strategy): (u32, String) = {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;

        if supports_direct_wait {
            let direct_extra = if is_desktop { 0 } else { DETACHED_PROCESS };
            let exe_ref = &normalized_exe;
            let wd_ref = work_dir.as_deref();
            let args_ref = &args;
            let pid_str = current_pid.to_string();
            match spawn_detached_windows_command(
                || {
                    let mut c = std::process::Command::new(exe_ref);
                    c.arg(WAIT_EXIT_PID_FLAG).arg(&pid_str).args(args_ref);
                    if let Some(wd) = wd_ref.filter(|w| !w.trim().is_empty()) {
                        c.current_dir(wd);
                    }
                    c
                },
                direct_extra,
            ) {
                Ok((child, label)) => (child.id(), format!("direct:{label}")),
                Err(direct_err) => {
                    append_restart_log(&format!(
                        "Direct spawn failed ({direct_err}); falling back to PowerShell launcher"
                    ));
                    spawn_windows_helper_fallback(
                        current_pid,
                        &normalized_exe,
                        work_dir.as_deref(),
                        &args,
                        CREATE_NO_WINDOW,
                    )?
                }
            }
        } else {
            append_restart_log("Target executable < v0.9.6; using PowerShell restart helper");
            spawn_windows_helper_fallback(
                current_pid,
                &normalized_exe,
                work_dir.as_deref(),
                &args,
                CREATE_NO_WINDOW,
            )?
        }
    };

    #[cfg(not(windows))]
    let (child_pid, strategy): (u32, String) = {
        let mut cmd = std::process::Command::new(&normalized_exe);
        if supports_direct_wait {
            cmd.arg(WAIT_EXIT_PID_FLAG).arg(current_pid.to_string());
        }
        cmd.args(&args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(ref wd) = work_dir {
            if !wd.trim().is_empty() {
                cmd.current_dir(wd);
            }
        }
        let child = cmd.spawn().map_err(|err| {
            let msg = format!("Failed spawning restarted process '{normalized_exe}': {err}");
            append_restart_log(&msg);
            tracing::error!(error = %err, exe = %normalized_exe, "Failed spawning restarted process");
            msg
        })?;
        (
            child.id(),
            if supports_direct_wait {
                "unix:direct_wait_pid".to_string()
            } else {
                "unix:direct_legacy".to_string()
            },
        )
    };

    append_restart_log(&format!(
        "Spawned replacement pid={child_pid} via strategy={strategy}; exiting current process"
    ));

    tokio::spawn(async move {
        // Give Axum time to flush HTTP 200 OK back to localhost UI before closing server/window.
        tokio::time::sleep(Duration::from_millis(250)).await;
        trigger_graceful_exit();
    });
    Ok(())
}

#[cfg(windows)]
fn spawn_windows_helper_fallback(
    current_pid: u32,
    normalized_exe: &str,
    work_dir: Option<&str>,
    args: &[String],
    create_no_window: u32,
) -> Result<(u32, String), String> {
    use std::os::windows::process::CommandExt;

    let script = build_windows_restart_ps_script(current_pid, normalized_exe, work_dir, args);
    let encoded = encode_powershell_encoded_command(&script);
    let ps_args = [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        encoded.as_str(),
    ];
    let ps_sysroot = std::env::var("SystemRoot")
        .map(|r| {
            PathBuf::from(r)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .ok();

    let ps_res = spawn_detached_windows_command(
        || {
            let mut c = std::process::Command::new("powershell.exe");
            c.args(ps_args);
            c
        },
        create_no_window,
    )
    .or_else(|e| {
        if let Some(ref abs_ps) = ps_sysroot {
            if abs_ps.exists() {
                return spawn_detached_windows_command(
                    || {
                        let mut c = std::process::Command::new(abs_ps);
                        c.args(ps_args);
                        c
                    },
                    create_no_window,
                );
            }
        }
        Err(e)
    });

    match ps_res {
        Ok((child, label)) => Ok((child.id(), format!("powershell:{label}"))),
        Err(ps_err) => {
            tracing::warn!(
                error = %ps_err,
                "PowerShell restart helper unavailable; falling back to cmd raw_arg launcher"
            );
            let raw_cmd = build_windows_cmd_restart_raw_args(normalized_exe, args);
            match spawn_detached_windows_command(
                || {
                    let mut c = std::process::Command::new("cmd.exe");
                    c.raw_arg(&raw_cmd);
                    c
                },
                create_no_window,
            ) {
                Ok((child, label)) => Ok((child.id(), format!("cmd:{label}"))),
                Err(cmd_err) => {
                    let msg = format!(
                        "All Windows restart helpers failed for '{normalized_exe}' (powershell={ps_err}; cmd={cmd_err})"
                    );
                    append_restart_log(&msg);
                    tracing::error!(error = %cmd_err, exe = %normalized_exe, "Failed spawning restart helper");
                    Err(msg)
                }
            }
        }
    }
}
