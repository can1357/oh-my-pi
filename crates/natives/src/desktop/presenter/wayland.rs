//! Wayland `wlr-layer-shell` annotation presenter.

use super::super::{
	Anchor, CoreResult, Exclusion, Frame,
	ui_thread::{UiThread, bgra},
};
use crate::desktop::linux::wayland::layer::{self, LayerWindow};

pub(super) fn available(server: Option<&str>) -> bool {
	server.is_none_or(|s| s == "wayland") && layer::available()
}

pub(super) const fn raster(a: &Anchor) -> (u32, u32) {
	(a.bounds.width, a.bounds.height)
}

struct Shown {
	window: LayerWindow,
	_lease: std::fs::File,
}

impl Shown {
	fn apply(&mut self, mut frame: Frame) -> CoreResult<()> {
		for patch in &mut frame.patches {
			bgra(&mut patch.pixels);
		}
		let slices: Vec<(u32, u32, u32, u32, &[u8])> = frame
			.patches
			.iter()
			.map(|p| (p.rect.x, p.rect.y, p.rect.width, p.rect.height, p.pixels.as_slice()))
			.collect();
		self.window.present_patches(&slices)
	}
}

pub(in crate::desktop::presenter) struct Native(UiThread);

impl Native {
	pub(super) fn open(
		a: Anchor,
		raster: (u32, u32),
		_: Option<&str>,
		lease: &std::fs::File,
	) -> CoreResult<Self> {
		let lease = lease.try_clone().map_err(|e| {
			crate::desktop::DesktopError::internal(format!("presenter lease clone failed: {e}"))
		})?;
		UiThread::start(
			move || {
				let window =
					LayerWindow::open(a.bounds.x, a.bounds.y, raster.0, raster.1, "omp-overlay")?;
				Ok(Shown { window, _lease: lease })
			},
			|s| s.window.pump() && !s.window.is_closed(),
			|s, frame| s.apply(frame).is_ok(),
			None,
		)
		.map(Self)
	}

	pub(super) fn active(&self) -> bool {
		self.0.active()
	}

	pub(super) fn push(&self, frame: Frame) -> Result<(), Frame> {
		self.0.push(frame)
	}

	/// `wlr-layer-shell` offers no capture exclusion: display captures cannot
	/// overlap.
	#[allow(clippy::unused_self, reason = "the same surface interface as the other platforms")]
	pub(super) const fn exclusion(&self) -> Exclusion {
		Exclusion { by_system: false, window: None }
	}
}
