//! macOS Seatbelt (`sandbox_init`) deny-default process confinement.

use std::{
	ffi::{CStr, c_char},
	ptr,
};

// SAFETY: Cannot avoid `unsafe`: macOS `libSystem` Seatbelt symbols have no
// safe `std` or workspace crate bindings.
unsafe extern "C" {
	fn sandbox_init(profile: *const c_char, flags: u64, errorbuf: *mut *mut c_char) -> libc::c_int;
	fn sandbox_free_error(errorbuf: *mut c_char);
}

struct SeatbeltError(*mut c_char);

impl Drop for SeatbeltError {
	fn drop(&mut self) {
		if !self.0.is_null() {
			// SAFETY: Cannot avoid `unsafe`: `self.0` was allocated by
			// `sandbox_init` and must be released via `sandbox_free_error`.
			unsafe { sandbox_free_error(self.0) };
		}
	}
}

const PROFILE: &CStr = c"(version 1)
(deny default)
(allow process-info* (target self))
(allow sysctl-read)
(allow mach-priv-host-port)";

pub fn apply_os_sandbox() -> Result<(), String> {
	super::unix::apply_rlimits();

	let mut raw_err: *mut c_char = ptr::null_mut();
	// SAFETY: Cannot avoid `unsafe`: FFI call to `sandbox_init`. Sound because
	// `PROFILE` is a static NUL-terminated `CStr` and `raw_err` is stack-valid.
	let rc = unsafe { sandbox_init(PROFILE.as_ptr(), 0, &raw mut raw_err) };
	let err_guard = SeatbeltError(raw_err);
	if rc != 0 {
		let detail = if err_guard.0.is_null() {
			format!("sandbox_init failed ({rc})")
		} else {
			// SAFETY: Cannot avoid `unsafe`: `sandbox_init` populates `errorbuf`
			// with a NUL-terminated C string valid until `sandbox_free_error`.
			let msg = unsafe { CStr::from_ptr(err_guard.0) }.to_string_lossy();
			format!("sandbox_init failed ({rc}): {msg}")
		};
		return Err(detail);
	}
	Ok(())
}
