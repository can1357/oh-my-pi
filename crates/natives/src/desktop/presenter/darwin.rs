use std::{
	io::{Read, Write},
	process::{Child, ChildStdin, Command, Stdio},
	sync::mpsc,
	thread,
	time::Duration,
};

use super::{Anchor, CoreResult, DesktopError, Exclusion, Frame, Rect};
use crate::desktop::native_helper::HelperDirectory;

const HELPER: &[u8] = include_bytes!(env!("OMP_PRESENTER_DARWIN_HELPER"));
pub(super) const fn available(_: Option<&str>) -> bool {
	!HELPER.is_empty()
}
/// Device pixels of the observed region, so marks stay crisp on Retina.
pub(super) fn raster(a: &Anchor) -> (u32, u32) {
	let px = |v: u32| {
		(f64::from(v) * a.scale)
			.round()
			.clamp(0., f64::from(u32::MAX)) as u32
	};
	(px(a.bounds.width), px(a.bounds.height))
}
// The presenter keeps the exclusive lock even if the addon exits. The
// cursor inherits a separate, unlocked descriptor to query it without
// ever competing with a presenter.
fn inherit(cmd: &mut Command, file: &std::fs::File) {
	use std::os::{fd::AsRawFd, unix::process::CommandExt};
	let fd = file.as_raw_fd();
	// SAFETY: fcntl is async-signal-safe. Only the child's copy changes.
	unsafe {
		cmd.pre_exec(move || {
			if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
				Err(std::io::Error::last_os_error())
			} else {
				Ok(())
			}
		});
	}
}

pub(in crate::desktop) fn cursor_probe(cmd: &mut Command) -> Option<std::fs::File> {
	use std::os::fd::AsRawFd;
	let file = super::isolation::open().ok()?;
	inherit(cmd, &file);
	cmd.arg(file.as_raw_fd().to_string());
	Some(file)
}

// Zero while the annotation is opening: never insert the cursor below it.
struct Placement {
	target: u32,
	owner:  u32,
	panel:  u32,
}
static PLACEMENT: parking_lot::Mutex<Option<Placement>> = parking_lot::Mutex::new(None);

pub(in crate::desktop) fn cursor_anchor(id: u32, pid: u32) -> u32 {
	match &*PLACEMENT.lock() {
		Some(p) if p.target == id && p.owner == pid => p.panel,
		// Our presenter holds the exclusive lease, but on a different target.
		Some(_) => id,
		None => 0,
	}
}

pub(super) struct Native {
	child:      Child,
	/// One frame in flight to the helper; later damage stays pending.
	frames:     Option<mpsc::SyncSender<Frame>>,
	writer:     Option<thread::JoinHandle<()>>,
	window:     u32,
	_directory: HelperDirectory,
}
/// Stream damage patches to the helper until it exits or `frames` closes.
fn write_frames(mut input: ChildStdin, frames: &mpsc::Receiver<Frame>) {
	for frame in frames {
		for patch in &frame.patches {
			let r = patch.rect;
			let mut head = [0; 16];
			for (slot, v) in head
				.as_chunks_mut::<4>()
				.0
				.iter_mut()
				.zip([r.x, r.y, r.width, r.height])
			{
				slot.copy_from_slice(&v.to_le_bytes());
			}
			if input
				.write_all(&head)
				.and_then(|()| input.write_all(&patch.pixels))
				.is_err()
			{
				return;
			}
		}
	}
}
impl Native {
	pub(super) fn open(
		a: Anchor,
		(width, height): (u32, u32),
		_: Option<&str>,
		lease: &std::fs::File,
	) -> CoreResult<Self> {
		let directory = HelperDirectory::create("omp-presenter")?;
		let path = directory.write("omp-presenter-helper", HELPER, 0o700)?;
		let mut cmd = Command::new(path);
		inherit(&mut cmd, lease);
		let (window, pid, full) = a.window.unwrap_or((0, 0, a.bounds));
		cmd.args([std::process::id(), window, pid, a.display, width, height].map(|v| v.to_string()))
			.arg(a.scale.to_string());
		for Rect { x, y, width, height } in [full, a.display_bounds, a.bounds] {
			cmd.args([x.to_string(), y.to_string(), width.to_string(), height.to_string()]);
		}
		let child = cmd
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::null())
			.spawn()
			.map_err(|e| DesktopError::internal(format!("cannot launch annotation presenter: {e}")))?;
		let mut surface =
			Self { child, frames: None, writer: None, window: 0, _directory: directory };
		*PLACEMENT.lock() = Some(Placement { target: window, owner: pid, panel: 0 });
		let input = surface
			.child
			.stdin
			.take()
			.ok_or_else(|| DesktopError::internal("presenter input pipe unavailable"))?;
		let mut output = surface
			.child
			.stdout
			.take()
			.ok_or_else(|| DesktopError::internal("presenter output pipe unavailable"))?;
		let (ready, rx) = mpsc::sync_channel(1);
		thread::Builder::new()
			.name("annotation-placement".into())
			.spawn(move || {
				let mut ack = [0; 5];
				let shown = output.read_exact(&mut ack).is_ok() && ack[0] == 1;
				let _ = ready.send(shown.then(|| u32::from_le_bytes([ack[1], ack[2], ack[3], ack[4]])));
			})
			.map_err(|e| DesktopError::internal(format!("cannot await annotation: {e}")))?;
		surface.window = match rx.recv_timeout(Duration::from_secs(5)) {
			Ok(Some(window)) => window,
			Ok(None) => {
				return Err(DesktopError::window_unavailable(
					"presenter refused: target, owner, visibility, display or capture permission \
					 changed",
				));
			},
			Err(_) => {
				return Err(DesktopError::timeout("annotation presenter did not confirm placement"));
			},
		};
		if let Some(p) = PLACEMENT.lock().as_mut() {
			p.panel = surface.window;
		}
		let (frames, pending) = mpsc::sync_channel(1);
		surface.writer = Some(
			thread::Builder::new()
				.name("annotation-frames".into())
				.spawn(move || write_frames(input, &pending))
				.map_err(|e| DesktopError::internal(format!("cannot stream annotation: {e}")))?,
		);
		surface.frames = Some(frames);
		Ok(surface)
	}

	pub(super) fn active(&mut self) -> bool {
		self.child.try_wait().is_ok_and(|s| s.is_none())
	}

	pub(super) fn push(&self, frame: Frame) -> Result<(), Frame> {
		let Some(frames) = &self.frames else {
			return Err(frame);
		};
		frames.try_send(frame).map_err(|e| match e {
			mpsc::TrySendError::Full(f) | mpsc::TrySendError::Disconnected(f) => f,
		})
	}

	/// The panel is a window capture filters can leave out.
	pub(super) const fn exclusion(&self) -> Exclusion {
		Exclusion { by_system: false, window: Some(self.window) }
	}
}
impl Drop for Native {
	fn drop(&mut self) {
		self.frames = None;
		// Killing the helper breaks the pipe under a blocked write.
		let _ = self.child.kill();
		let _ = self.child.wait();
		*PLACEMENT.lock() = None;
		if let Some(writer) = self.writer.take() {
			let _ = writer.join();
		}
	}
}
