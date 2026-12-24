//! Audio device enumeration and the in-house OS audio backends.
//!
//! # Public API
//! [`list_inputs`] and [`list_outputs`] enumerate the host's microphones and
//! speakers as [`AudioDevice`]s. A device's [`AudioDevice::id`] is what
//! [`crate::audio::CaptureOptions::device`],
//! [`crate::audio::PlaybackOptions::device`], and
//! [`crate::live::LiveOptions::output_device`] accept; `None` there means the
//! system default. Ids are stable for a device across reconnects where the OS
//! allows:
//! - macOS: the `CoreAudio` device UID.
//! - iOS: the system input or output route, even when the port changes.
//! - Windows: the WASAPI endpoint id string.
//! - Linux: `pulse:<sink or source name>` when a `PulseAudio` (or
//!   `PipeWire`-pulse) server is reachable, otherwise `alsa:<PCM name>`.
//!
//! Opening an id the backend does not list fails with an error naming it.
//!
//! # Backends
//! One backend per platform, each implementing the same two devices against
//! the OS audio API directly: `CoreAudio` `AudioQueue` on macOS, `RemoteIO`
//! on iOS, shared-mode WASAPI on Windows, and the `PulseAudio`
//! simple API with an ALSA fallback (both loaded via `dlopen`) on Linux.
//! Every backend delegates format conversion, channel mixing, and resampling
//! to the OS so the engine keeps a single mono `f32` contract at the
//! requested logical sample rate.
//!
//! # Backend contract
//! - [`PlaybackDevice::start`] opens the speaker and invokes `fill` with a mono
//!   `f32` buffer roughly every [`DeviceConfig::period_ms`]. The callback runs
//!   on a backend-owned audio thread and must not block. Queue depth varies by
//!   backend and stream config; [`playback_drain_periods`] reports the bound
//!   used by the engine's drain accounting.
//! - [`CaptureDevice::start`] opens the microphone and invokes `sink` with
//!   non-empty mono `f32` chunks at the requested sample rate, also from a
//!   backend-owned thread.
//! - `stop` is idempotent, callable from any thread, and guarantees no callback
//!   is running or will run after it returns — except when invoked from within
//!   a device callback itself: the calling thread cannot await its own
//!   cessation, so backends defer teardown to another thread and the
//!   post-return guarantee applies only to external callers. The engine never
//!   stops from callbacks; the carve-out exists for contract soundness, not for
//!   use. Dropping a device stops it.
//!
//! # Host apps on iOS
//! `AVAudioSession` is shared by the whole app, and this crate sets it while a
//! device is open:
//! - Opening the first device sets the category to `playAndRecord`, the mode to
//!   `voiceChat`, the speaker as the default route with Bluetooth headsets
//!   allowed, and the preferred buffer duration. It then activates the session.
//! - Closing the last device, or failing to open the first, deactivates the
//!   session and restores those four settings as they were before.
//! - Whether the session was already active is not remembered. A host app with
//!   audio of its own has to activate the session again after a call.
//! - A host app should not change or deactivate the session while a device is
//!   open. Changes it makes to those settings are overwritten afterwards.
//! - After an interruption the devices restart when iOS reports its end or the
//!   app becomes active. If a phone call or Siri still has the audio when the
//!   app becomes active, they stay open and silent, no failure is reported, and
//!   the next such event tries again. If they cannot restart for another reason
//!   or once iOS reported the end, or if the media services were reset, they
//!   are closed and the call reports the failure.

#[cfg(target_os = "macos")]
mod coreaudio;
#[cfg(target_os = "macos")]
use coreaudio as imp;

#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
use ios as imp;
#[cfg(any(target_os = "ios", test))]
mod recovery;

#[cfg(target_os = "windows")]
mod wasapi;
#[cfg(target_os = "windows")]
use wasapi as imp;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as imp;

#[cfg(not(any(
	target_os = "macos",
	target_os = "ios",
	target_os = "windows",
	target_os = "linux"
)))]
mod unsupported;
#[cfg(not(any(
	target_os = "macos",
	target_os = "ios",
	target_os = "windows",
	target_os = "linux"
)))]
use unsupported as imp;

use crate::VoiceResult;

/// One host audio endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioDevice {
	/// Backend-stable identifier to open the device by.
	pub id:         String,
	/// Human-readable name.
	pub name:       String,
	/// Whether this is the system default for its direction.
	pub is_default: bool,
}

/// Which side of the audio path a device sits on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DeviceKind {
	Input,
	Output,
}

impl DeviceKind {
	const fn label(self) -> &'static str {
		match self {
			Self::Input => "input",
			Self::Output => "output",
		}
	}
}

/// Microphones the host can capture from, the system default marked.
///
/// # Errors
/// The OS audio service cannot be queried.
pub fn list_inputs() -> VoiceResult<Vec<AudioDevice>> {
	imp::list_devices(DeviceKind::Input)
}

/// Speakers the host can play to, the system default marked.
///
/// # Errors
/// The OS audio service cannot be queried.
pub fn list_outputs() -> VoiceResult<Vec<AudioDevice>> {
	imp::list_devices(DeviceKind::Output)
}

/// Fail unless `id` names a listed device of `kind`.
fn require_device(kind: DeviceKind, id: &str) -> VoiceResult<()> {
	let devices = imp::list_devices(kind)
		.map_err(|error| format!("Audio {} device \"{id}\" is unavailable: {error}", kind.label()))?;
	check_listed(kind, &devices, id)
}

fn check_listed(kind: DeviceKind, devices: &[AudioDevice], id: &str) -> VoiceResult<()> {
	if devices.iter().any(|device| device.id == id) {
		return Ok(());
	}
	let listed = devices
		.iter()
		.map(|device| format!("\"{}\" ({})", device.id, device.name))
		.collect::<Vec<_>>()
		.join(", ");
	Err(format!(
		"Audio {} device \"{id}\" was not found; available: {}",
		kind.label(),
		if listed.is_empty() { "none" } else { &listed },
	))
}

/// Render callback: fill the whole output buffer with mono `f32` samples.
pub(crate) type PlaybackFill = Box<dyn FnMut(&mut [f32]) + Send + 'static>;

/// Capture callback: consume a non-empty chunk of mono `f32` samples.
pub(crate) type CaptureSink = Box<dyn FnMut(&[f32]) + Send + 'static>;

/// Stream parameters shared by both device directions.
#[derive(Clone, Copy)]
pub(crate) struct DeviceConfig {
	/// Logical client-side sample rate in Hz; the OS converts to hardware.
	pub sample_rate: u32,
	/// Target callback period in milliseconds.
	pub period_ms:   u32,
}

impl DeviceConfig {
	/// Samples per callback period at the logical rate (never zero).
	pub fn period_samples(self) -> usize {
		((self.sample_rate as usize * self.period_ms as usize) / 1000).max(1)
	}
}

/// Running speaker playback stream driven by a fill callback.
pub(crate) struct PlaybackDevice {
	inner: imp::Device,
}

impl PlaybackDevice {
	/// Open and start the speaker `device` (`None`: system default); `fill`
	/// runs on the audio thread.
	pub(crate) fn start(
		config: DeviceConfig,
		device: Option<&str>,
		fill: PlaybackFill,
	) -> VoiceResult<Self> {
		if let Some(id) = device {
			require_device(DeviceKind::Output, id)?;
		}
		Ok(Self { inner: imp::Device::start_playback(config, device, fill)? })
	}

	/// Stop playback and release the device. Idempotent; no callback runs
	/// after this returns.
	pub fn stop(&mut self) -> VoiceResult<()> {
		self.inner.stop()
	}
}

/// Periods of audio a backend may hold queued OS-side for a playback stream
/// opened with this config, before a fill callback observing no new data
/// can be trusted as genuine drain rather than an in-flight refill. Fixed
/// at three for backends with a hardware/API-enforced queue depth
/// (`CoreAudio` `AudioQueue` buffer count, WASAPI padding cap) and as
/// headroom for `RemoteIO`'s hardware render cycle on iOS. `PulseAudio`
/// scales this with the widened remote/`PULSE_LATENCY_MSEC` backlog before
/// the stream even opens (see `linux::playback_drain_periods`).
#[cfg(target_os = "linux")]
pub(crate) fn playback_drain_periods(config: DeviceConfig) -> u32 {
	imp::playback_drain_periods(config)
}

#[cfg(not(target_os = "linux"))]
pub(crate) const fn playback_drain_periods(_config: DeviceConfig) -> u32 {
	3
}

/// Running microphone capture stream driven by a sink callback.
pub(crate) struct CaptureDevice {
	inner: imp::Device,
}

impl CaptureDevice {
	/// Open and start the microphone `device` (`None`: system default);
	/// `sink` runs on the audio thread.
	pub(crate) fn start(
		config: DeviceConfig,
		device: Option<&str>,
		sink: CaptureSink,
	) -> VoiceResult<Self> {
		if let Some(id) = device {
			require_device(DeviceKind::Input, id)?;
		}
		Ok(Self { inner: imp::Device::start_capture(config, device, sink)? })
	}

	/// Stop capture and release the device. Idempotent; no callback runs
	/// after this returns.
	pub fn stop(&mut self) -> VoiceResult<()> {
		self.inner.stop()
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn device(id: &str, name: &str) -> AudioDevice {
		AudioDevice { id: id.to_owned(), name: name.to_owned(), is_default: false }
	}

	#[test]
	fn listed_ids_match_exactly() {
		let devices = [device("BuiltInMic", "MacBook Microphone"), device("usb:1", "USB Mic")];
		assert_eq!(check_listed(DeviceKind::Input, &devices, "usb:1"), Ok(()));
		let error =
			check_listed(DeviceKind::Input, &devices, "usb").expect_err("a prefix is not a match");
		assert!(error.contains("input device \"usb\" was not found"), "{error}");
		assert!(error.contains("\"usb:1\" (USB Mic)"), "lists what is available: {error}");
		let error = check_listed(DeviceKind::Output, &[], "speaker").expect_err("nothing listed");
		assert!(
			error.contains("output device \"speaker\" was not found; available: none"),
			"{error}"
		);
	}
}
