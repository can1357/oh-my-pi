//! The macOS overlay: an embedded helper process with its own `AppKit` run loop
//! (the addon cannot pump the host's), driven by frames on its stdin.

use std::{
	io::{Read, Write},
	os::fd::AsRawFd,
	process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

use super::{CoreResult, Frame, Scope, Surface};
use crate::desktop::{DesktopError, native_helper::HelperDirectory};

const HELPER: &[u8] = include_bytes!(env!("OMP_AGENT_CURSOR_DARWIN_HELPER"));
const SHOW: f32 = 1.0;
const HIDE: f32 = 2.0;
const REFRESH: f32 = 3.0;

pub(super) const fn available(_: Option<&str>) -> bool {
	!HELPER.is_empty()
}

pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
	let directory = HelperDirectory::create("omp-agent-cursor")?;
	let path = directory.write("omp-agent-cursor", HELPER, 0o700)?;
	let mut cmd = Command::new(path);
	cmd.arg(std::process::id().to_string());
	let _probe = super::super::presenter::cursor_probe(&mut cmd);
	let mut child = cmd
		.stdin(Stdio::piped())
		.stdout(Stdio::piped())
		.stderr(Stdio::null())
		.spawn()
		.map_err(|e| DesktopError::internal(format!("cannot launch agent cursor: {e}")))?;
	let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
		let _ = child.kill();
		let _ = child.wait();
		return Err(DesktopError::internal("agent cursor pipes unavailable"));
	};
	let mut helper = Helper { child, input, output, flags: 0, window: 0, _directory: directory };
	helper.wait_readable(2000)?;
	let mut ready = [0u8; 5];
	helper
		.output
		.read_exact(&mut ready)
		.map_err(|e| DesktopError::window_unavailable(format!("agent cursor exited: {e}")))?;
	helper.flags = ready[0];
	helper.window = u32::from_le_bytes([ready[1], ready[2], ready[3], ready[4]]);
	Ok(Box::new(helper))
}

/// Ready flag: the user asked for reduced motion.
const REDUCED_MOTION: u8 = 2;
/// Ready flag: display captures go through `ScreenCaptureKit`, whose filters
/// leave out [`super::capture_exclusions`].
const FILTERED_CAPTURE: u8 = 4;

struct Helper {
	child:      Child,
	input:      ChildStdin,
	output:     ChildStdout,
	flags:      u8,
	window:     u32,
	_directory: HelperDirectory,
}

impl Helper {
	fn send(&mut self, record: [f32; 8], placement: [u32; 3]) -> CoreResult<()> {
		let mut bytes = [0u8; 44];
		let words = record.map(f32::to_bits).into_iter().chain(placement);
		for (chunk, value) in bytes.as_chunks_mut::<4>().0.iter_mut().zip(words) {
			*chunk = value.to_le_bytes();
		}
		self
			.input
			.write_all(&bytes)
			.map_err(|e| DesktopError::window_unavailable(format!("agent cursor closed: {e}")))
	}

	fn wait_readable(&self, timeout_ms: i32) -> CoreResult<()> {
		let mut poll =
			libc::pollfd { fd: self.output.as_raw_fd(), events: libc::POLLIN, revents: 0 };
		// SAFETY: One valid, initialized pollfd for an fd this struct owns.
		if unsafe { libc::poll(&raw mut poll, 1, timeout_ms) } <= 0 {
			return Err(DesktopError::timeout("agent cursor did not answer"));
		}
		Ok(())
	}

	/// One status byte, waiting at most `timeout_ms`.
	fn reply(&mut self, timeout_ms: i32) -> CoreResult<u8> {
		self.wait_readable(timeout_ms)?;
		let mut byte = [0];
		self
			.output
			.read_exact(&mut byte)
			.map_err(|e| DesktopError::window_unavailable(format!("agent cursor exited: {e}")))?;
		Ok(byte[0])
	}
}

impl Surface for Helper {
	fn show(&mut self, f: &Frame, scope: Scope, refresh: bool) -> CoreResult<()> {
		let placement = match scope {
			Scope::Display => [0; 3],
			Scope::Window { id, pid, .. } => {
				let id = u32::try_from(id).unwrap_or_default();
				[id, pid, super::super::presenter::cursor_anchor(id, pid)]
			},
			Scope::Hidden => [0, u32::MAX, 0],
		};
		let [r0, r1, r2] = f.ripples.map(|r| r.unwrap_or(-1.0));
		let op = if refresh { REFRESH } else { SHOW };
		self.send([op, f.x as f32, f.y as f32, f.opacity, f.press, r0, r1, r2], placement)
	}

	fn hide(&mut self) -> CoreResult<()> {
		self.send([HIDE, 0.0, 0.0, 0.0, 0.0, -1.0, -1.0, -1.0], [0; 3])?;
		self.reply(1000).map(drop)
	}

	fn reduced_motion(&self) -> bool {
		self.flags & REDUCED_MOTION != 0
	}

	fn capture_excluded(&self) -> bool {
		// NSWindowSharingNone no longer keeps ScreenCaptureKit (macOS 15+) out;
		// Pi's filters do, by window number. Quartz captures (macOS 12/13)
		// cannot, so the session conceals the panel there.
		self.flags & FILTERED_CAPTURE != 0 && self.window != 0
	}

	fn window(&self) -> Option<u32> {
		(self.window != 0).then_some(self.window)
	}
}

impl Drop for Helper {
	fn drop(&mut self) {
		let _ = self.child.kill();
		let _ = self.child.wait();
	}
}
