//! Cross-platform OS confinement entrypoints for `omp-v8-eval`, dispatching to
//! per-OS implementations under `sandbox/`:
//! - **macOS** (`unix` + `macos`): POSIX `rlimit`s + Seatbelt `sandbox_init`
//! - **Linux** (`unix` + `linux`): `NO_NEW_PRIVS` + Landlock ABI v6 pre-init,
//!   followed by `rlimit`s + multi-thread `seccompiler` allowlist post-init
//! - **Windows** (`windows` + `windows::acl`): zero-capability `AppContainer`
//!   self-broker + `JobObject` + worker token/mitigation checks.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn close_inherited_fds() {
	unix::close_inherited_fds();
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub const fn close_inherited_fds() {}

#[cfg(target_os = "linux")]
pub fn apply_pre_init_sandbox() -> Result<(), String> {
	linux::apply_pre_init_sandbox()
}

#[cfg(windows)]
pub fn apply_pre_init_sandbox() -> Result<(), String> {
	windows::verify_worker_confinement()
}

#[cfg(not(any(target_os = "linux", windows)))]
#[expect(
	clippy::unnecessary_wraps,
	reason = "matches Linux/Windows apply_pre_init_sandbox Result signature"
)]
pub const fn apply_pre_init_sandbox() -> Result<(), String> {
	Ok(())
}

#[cfg(target_os = "macos")]
pub fn apply_os_sandbox() -> Result<(), String> {
	macos::apply_os_sandbox()
}

#[cfg(target_os = "linux")]
pub fn apply_os_sandbox() -> Result<(), String> {
	linux::apply_os_sandbox()
}

#[cfg(windows)]
pub fn apply_os_sandbox() -> Result<(), String> {
	windows::apply_worker_mitigations()
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub fn apply_os_sandbox() -> Result<(), String> {
	Err("OS sandbox is not supported on this platform".to_string())
}

#[cfg(windows)]
pub fn run_windows_appcontainer_broker(max_heap_mb: u64) -> Result<u32, String> {
	windows::run_broker(max_heap_mb)
}
