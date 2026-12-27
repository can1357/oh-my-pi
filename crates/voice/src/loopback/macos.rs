use std::{
	io::{ErrorKind, Read},
	os::{fd::OwnedFd, unix::net::UnixStream},
	path::Path,
	process::{Child, Command, Stdio},
	time::{Duration, Instant},
};

use super::{Capture, FRAME, HEADER, POLL, VoiceResult};

/// After stop or the deadline the helper pads the silence through that moment
/// and exits; this bounds how long its tail is awaited.
const DRAIN: Duration = Duration::from_secs(1);

struct Helper(Child);

impl Drop for Helper {
	fn drop(&mut self) {
		let _ = self.0.kill();
		let _ = self.0.wait();
	}
}

pub(super) fn capture(path: &Path, c: &mut Capture<'_>) -> VoiceResult<()> {
	let (mut reader, writer) = UnixStream::pair().map_err(|e| e.to_string())?;
	reader.set_nonblocking(true).map_err(|e| e.to_string())?;
	let fd = OwnedFd::from(writer);
	let mut helper = Helper(
		Command::new(path)
			.arg(
				c.by
					.saturating_duration_since(Instant::now())
					.as_millis()
					.max(1)
					.to_string(),
			)
			.arg(((c.limit - HEADER) / FRAME).to_string())
			.stdin(Stdio::piped())
			.stderr(Stdio::null())
			.stdout(Stdio::from(fd))
			.spawn()
			.map_err(|e| format!("cannot launch ScreenCaptureKit audio helper: {e}"))?,
	);
	// Closing stdin asks the helper to finish; its exit also closes it.
	let mut stdin = helper.0.stdin.take();
	let mut drain_by = None;
	let mut buffer = [0u8; 8192];
	loop {
		let live = c.active()?;
		if !live {
			if c.wav.len() >= c.limit {
				return Ok(());
			}
			let by = *drain_by.get_or_insert_with(|| {
				drop(stdin.take());
				Instant::now() + DRAIN
			});
			if Instant::now() >= by {
				return Ok(());
			}
		}
		match reader.read(&mut buffer) {
			Ok(0) => {
				let status = helper.0.wait().map_err(|e| e.to_string())?;
				if status.success() {
					return Ok(());
				}
				let reason = match status.code() {
					Some(77) => "Screen Recording permission is missing; system output was not captured",
					Some(69) => "ScreenCaptureKit audio requires macOS 13+ and a shareable display",
					Some(65) => "ScreenCaptureKit returned an unsupported audio format",
					_ => "ScreenCaptureKit audio stream failed or was interrupted",
				};
				return Err(reason.into());
			},
			Ok(n) => c.push(&buffer[..n]),
			Err(e) if e.kind() == ErrorKind::WouldBlock && live => c.pause(),
			Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(POLL),
			Err(e) if e.kind() == ErrorKind::Interrupted => {},
			Err(e) => return Err(format!("ScreenCaptureKit audio pipe failed: {e}")),
		}
	}
}
