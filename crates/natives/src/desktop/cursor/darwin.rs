//! The macOS overlay: an embedded helper process with its own `AppKit` run loop
//! (the addon cannot pump the host's), driven by frames on its stdin.

use std::{
	io::{Read, Write},
	os::fd::AsRawFd,
	process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

use super::{Appearance, CoreResult, Frame, Marks, Scope, Surface, drag::Mark};
use crate::desktop::{DesktopError, native_helper::HelperDirectory};

const HELPER: &[u8] = include_bytes!(env!("OMP_AGENT_CURSOR_DARWIN_HELPER"));
const SHOW: f32 = 1.0;
const HIDE: f32 = 2.0;
const REFRESH: f32 = 3.0;
const APPEARANCE: f32 = 4.0;
/// `[5, count, left, top, right, bottom, 0, 0]` with an empty placement, then
/// `count` marks of 8 bytes: `i16` x and y in points from the hotspot, `u32`
/// 0xAARRGGBB.
const MARKS: f32 = 5.0;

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
	let mut helper = Helper {
		child,
		input,
		output,
		flags: 0,
		window: 0,
		appearance: Appearance::default(),
		marks: Vec::new(),
		out: Vec::new(),
		_directory: directory,
	};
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
	appearance: Appearance,
	/// The marks the helper holds; their extent follows from them.
	marks:      Vec<Mark>,
	/// Records queued for one write.
	out:        Vec<u8>,
	_directory: HelperDirectory,
}

impl Helper {
	fn record(&mut self, record: [f32; 8], placement: [u32; 3]) {
		for word in record.map(f32::to_bits).into_iter().chain(placement) {
			self.out.extend_from_slice(&word.to_le_bytes());
		}
	}

	fn flush(&mut self) -> CoreResult<()> {
		let sent = self.input.write_all(&self.out);
		self.out.clear();
		sent.map_err(|e| DesktopError::window_unavailable(format!("agent cursor closed: {e}")))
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
	fn show(
		&mut self,
		f: &Frame,
		marks: &Marks,
		appearance: Appearance,
		scope: Scope,
		refresh: bool,
	) -> CoreResult<()> {
		if self.appearance != appearance {
			// Each 24-bit sRGB stop fits exactly in a float. Negative means Pass.
			let [left, mid, right] = appearance
				.fill
				.map_or([-1.0; 3], |rgb| rgb.map(|v| v as f32));
			let dark = if appearance.dark { 1.0 } else { 0.0 };
			self.record([APPEARANCE, dark, left, mid, right, 0.0, 0.0, 0.0], [0; 3]);
			self.appearance = appearance;
		}
		let dots = marks.dots();
		if self.marks != dots {
			let e = marks.extent();
			let count = dots.len() as f32;
			let bounds = [e.left, e.top, e.right, e.bottom].map(|v| v as f32);
			self.record([MARKS, count, bounds[0], bounds[1], bounds[2], bounds[3], 0.0, 0.0], [0; 3]);
			for m in dots {
				self.out.extend_from_slice(&m.x.to_le_bytes());
				self.out.extend_from_slice(&m.y.to_le_bytes());
				self.out.extend_from_slice(&m.argb.to_le_bytes());
			}
			self.marks.clear();
			self.marks.extend_from_slice(dots);
		}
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
		self.record([op, f.x as f32, f.y as f32, f.opacity, f.press, r0, r1, r2], placement);
		self.flush()
	}

	fn hide(&mut self) -> CoreResult<()> {
		self.record([HIDE, 0.0, 0.0, 0.0, 0.0, -1.0, -1.0, -1.0], [0; 3]);
		self.flush()?;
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
