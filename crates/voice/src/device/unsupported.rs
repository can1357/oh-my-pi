//! Stub backend for platforms without a native audio implementation.

use super::{AudioDevice, CaptureSink, DeviceConfig, DeviceKind, PlaybackFill};
use crate::VoiceResult;

const UNSUPPORTED: &str = "Native audio is not supported on this platform";

pub fn list_devices(_kind: DeviceKind) -> VoiceResult<Vec<AudioDevice>> {
	Ok(Vec::new())
}

pub struct Device;

impl Device {
	pub fn start_playback(
		_config: DeviceConfig,
		_device: Option<&str>,
		_fill: PlaybackFill,
	) -> VoiceResult<Self> {
		Err(UNSUPPORTED.to_owned())
	}

	pub fn start_capture(
		_config: DeviceConfig,
		_device: Option<&str>,
		_sink: CaptureSink,
	) -> VoiceResult<Self> {
		Err(UNSUPPORTED.to_owned())
	}

	pub fn stop(&mut self) -> VoiceResult<()> {
		Ok(())
	}
}
