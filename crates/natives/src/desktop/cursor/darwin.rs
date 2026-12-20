//! The macOS overlay: an embedded helper process with its own `AppKit` run loop
//! (the addon cannot pump the host's), driven by fixed-2× premultiplied BGRA
//! sprites rendered by Rust and 44-byte placement records on its stdin.

use std::{
	io::{self, Read, Write},
	os::{fd::OwnedFd, unix::net::UnixStream},
	path::Path,
	process::{Child, Command, Stdio},
	time::Duration,
};

use super::{Appearance, CoreResult, Frame, Marks, Scope, Surface, sprite};
use crate::desktop::{
	DesktopError,
	native_helper::{HelperDirectory, socket_pair},
};

const HELPER: &[u8] = include_bytes!(env!("OMP_AGENT_CURSOR_DARWIN_HELPER"));
const OP_SHOW: u32 = 1;
const OP_HIDE: u32 = 2;
const OP_REFRESH: u32 = 3;
/// Fixed raster scale: crisp at 2× Retina and halves cleanly on 1× displays
/// with nearest-neighbour sampling, even if a parked window crosses screens.
const SCALE: f64 = 2.0;

/// Ready flag: the user asked for reduced motion.
const REDUCED_MOTION: u8 = 2;
/// Ready flag: display captures go through `ScreenCaptureKit`, whose filters
/// leave out [`super::capture_exclusions`].
const FILTERED_CAPTURE: u8 = 4;

fn closed(e: io::Error) -> DesktopError {
	DesktopError::window_unavailable(format!("agent cursor closed: {e}"))
}

pub(super) const fn available(_: Option<&str>) -> bool {
	!HELPER.is_empty()
}

pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
	let directory = HelperDirectory::create("omp-agent-cursor")?;
	let path = directory.write("omp-agent-cursor", HELPER, 0o700)?;
	Ok(Box::new(launch(&path, directory)?))
}

fn launch(path: &Path, directory: HelperDirectory) -> CoreResult<Helper> {
	// A sprite can exceed the socket buffer. Allow for WindowServer stalls
	// without letting a wedged AppKit loop block teardown indefinitely.
	let timeout = Duration::from_secs(1);
	let (socket, peer) = socket_pair(timeout).map_err(closed)?;
	socket
		.set_read_timeout(Some(Duration::from_secs(2)))
		.map_err(closed)?;
	let mut cmd = Command::new(path);
	cmd.arg(std::process::id().to_string());
	let _probe = super::super::presenter::cursor_probe(&mut cmd);
	let child = cmd
		.stdin(Stdio::from(OwnedFd::from(peer.try_clone().map_err(closed)?)))
		.stdout(Stdio::from(OwnedFd::from(peer)))
		.stderr(Stdio::null())
		.spawn()
		.map_err(|e| DesktopError::internal(format!("cannot launch agent cursor: {e}")))?;
	drop(cmd);
	let mut helper = Helper {
		child,
		socket,
		flags: 0,
		window: 0,
		sprite: sprite::Sprite::default(),
		_directory: directory,
	};
	let mut ready = [0u8; 5];
	helper.socket.read_exact(&mut ready).map_err(closed)?;
	helper.flags = ready[0];
	helper.window = u32::from_le_bytes([ready[1], ready[2], ready[3], ready[4]]);
	helper
		.socket
		.set_read_timeout(Some(timeout))
		.map_err(closed)?;
	Ok(helper)
}

struct Helper {
	child:      Child,
	socket:     UnixStream,
	flags:      u8,
	window:     u32,
	sprite:     sprite::Sprite,
	_directory: HelperDirectory,
}

impl Helper {
	fn send(&mut self, words: [u32; 11]) -> CoreResult<()> {
		self
			.socket
			.write_all(words.map(u32::to_le_bytes).as_flattened())
			.map_err(closed)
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
		// Opacity goes only to NSPanel.alphaValue: fades never re-rasterize or
		// upload a bitmap, and pixels never suffer double opacity.
		let upload = self
			.sprite
			.render(&Frame { opacity: 1.0, ..*f }, marks, SCALE, appearance);
		let [left, top, right, bottom] = if upload {
			let e = marks.extent();
			[e.left as u32, e.top as u32, e.right as u32, e.bottom as u32]
		} else {
			[0; 4]
		};
		let [target, owner, anchor] = match scope {
			Scope::Display => [0; 3],
			Scope::Window { id, pid, .. } => {
				let id = u32::try_from(id).unwrap_or_default();
				[id, pid, super::super::presenter::cursor_anchor(id, pid)]
			},
			Scope::Hidden => [0, u32::MAX, 0],
		};
		let op = if refresh { OP_REFRESH } else { OP_SHOW };
		self.send([
			op,
			(f.x as f32).to_bits(),
			(f.y as f32).to_bits(),
			f.opacity.to_bits(),
			left,
			top,
			right,
			bottom,
			target,
			owner,
			anchor,
		])?;
		if upload {
			self.socket.write_all(&self.sprite.pixels).map_err(closed)?;
		}
		Ok(())
	}

	fn hide(&mut self) -> CoreResult<()> {
		self.send([OP_HIDE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])?;
		self.socket.read_exact(&mut [0]).map_err(closed)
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

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn mac_blits_the_sprite_and_clips_without_moving_the_tip() {
		let dir = HelperDirectory::create("cursor-test").unwrap();
		dir.write("helper.m", include_bytes!("helper.m"), 0o600)
			.unwrap();
		let source = dir
			.write("offscreen.m", include_bytes!("offscreen.m"), 0o600)
			.unwrap();
		let exe = source.with_extension("exe");
		let built = Command::new("/usr/bin/xcrun")
			.args([
				"clang",
				"-fobjc-arc",
				"-fblocks",
				"-framework",
				"AppKit",
				"-framework",
				"CoreGraphics",
			])
			.arg(source)
			.arg("-o")
			.arg(&exe)
			.status()
			.unwrap();
		assert!(built.success());
		let mut helper = launch(&exe, dir).unwrap();
		let frame = Frame {
			x:       100.0,
			y:       100.0,
			opacity: 1.0,
			press:   0.5,
			ripples: [Some(0.45), None, None],
		};
		let marks = Marks::default();
		let look = Appearance { dark: true, fill: Some([0x44cfff, 0x3e99ff, 0x3b6cff]) };
		let side = sprite::side(SCALE) as usize;
		let mut pixels = vec![0; side * side * 4];
		helper
			.show(&frame, &marks, look, Scope::Display, false)
			.unwrap();
		helper.socket.read_exact(&mut pixels).unwrap();
		assert_eq!(pixels, helper.sprite.pixels, "Retina BGRA and alpha");

		// Move without changing the art. The helper clips 14 points off the
		// left and 18 off the top of the cached image, then draws at 1x.
		let moved = Frame { x: 140.0, ..frame };
		helper
			.show(&moved, &marks, look, Scope::Display, true)
			.unwrap();
		let mut crop = vec![0; 30 * 26 * 4];
		helper.socket.read_exact(&mut crop).unwrap();
		for (y, row) in crop.as_chunks::<{ 30 * 4 }>().0.iter().enumerate() {
			for (x, pixel) in row.as_chunks::<4>().0.iter().enumerate() {
				let start = ((y + 18) * 2 * side + (x + 14) * 2) * 4;
				// A fractional ring can have four different samples. Nearest
				// must choose one of them, never blur adjoining cells together.
				assert!(
					[0, 4, side * 4, side * 4 + 4]
						.iter()
						.any(|offset| pixel == &pixels[start + offset..][..4]),
					"1x crop at {x},{y}"
				);
			}
		}
	}
}
