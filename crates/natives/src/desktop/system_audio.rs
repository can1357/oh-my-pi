//! System-output capture is never inferred from a window or display. The host
//! supplies `interactive_approval` only after a fresh, dedicated user decision
//! with the requested bounds. An OS grant, task lease, or microphone grant is
//! not that decision. This module has no save-to-file path.

use std::time::Instant;

use napi::{Error, Result, bindgen_prelude::Buffer};
use napi_derive::napi;

use super::{DesktopError, DesktopSession};
use crate::task;

#[cfg(target_os = "macos")]
pub(super) fn macos_unavailable() -> Option<&'static str> {
	if objc2_foundation::NSProcessInfo::processInfo()
		.operatingSystemVersion()
		.majorVersion
		< 13
	{
		Some("Unsupported: ScreenCaptureKit system audio requires macOS 13 or newer")
	} else if !objc2_core_graphics::CGPreflightScreenCaptureAccess() {
		Some(
			"Permission denied: Screen Recording access is not granted to the application running Pi",
		)
	} else {
		None
	}
}

#[napi]
impl DesktopSession {
	/// Conditional backend description; does not open a device or ask for OS
	/// grants.
	#[napi]
	pub fn system_audio_backend(&self) -> String {
		#[cfg(target_os = "macos")]
		if let Some(reason) = macos_unavailable() {
			return reason.into();
		}
		omp_voice::loopback::backend_status().to_owned()
	}

	/// Record the system render mix in memory. The buffer is a complete stereo
	/// PCM16 WAV at 48 kHz, capped by both duration and total container size.
	#[napi]
	pub fn system_audio_record(
		&self,
		scope: String,
		duration_ms: u32,
		max_bytes: u32,
		interactive_approval: bool,
	) -> Result<task::Promise<Buffer>> {
		let lifecycle = self.core.lifecycle.lock();
		if lifecycle.closed {
			return Err(DesktopError::closed().into());
		}
		let token = self.core.cancellation.token();
		let recording = self
			.core
			.system_audio
			.reserve(&scope, interactive_approval, duration_ms, max_bytes)
			.map_err(Error::from_reason)?;
		drop(lifecycle);
		Ok(task::blocking("desktop.systemAudioRecord", (), move |task| {
			token.check()?;
			#[cfg(target_os = "macos")]
			if let Some(reason) = macos_unavailable() {
				return Err(Error::from_reason(reason));
			}
			#[cfg(target_os = "macos")]
			let directory = super::native_helper::HelperDirectory::create("omp-system-audio")?;
			#[cfg(target_os = "macos")]
			let path =
				directory.write("capture", include_bytes!(env!("OMP_SYSTEM_AUDIO_HELPER")), 0o700)?;
			#[cfg(target_os = "macos")]
			let helper = Some(path.as_path());
			#[cfg(not(target_os = "macos"))]
			let helper = None;
			let cancelled = || {
				task.heartbeat().is_err()
					|| token.check().is_err()
					|| token.deadline().is_some_and(|at| Instant::now() >= at)
			};
			let wav = recording
				.record(helper, cancelled)
				.map_err(Error::from_reason)?;
			if cancelled() {
				return Err(Error::from_reason("system-output recording cancelled; audio discarded"));
			}
			Ok(Buffer::from(wav))
		}))
	}

	/// Stop early and return the PCM already captured through the pending
	/// recording promise. Session cancellation/closure discards it instead.
	#[napi]
	pub fn system_audio_stop(&self) -> bool {
		self.core.system_audio.stop()
	}
}
