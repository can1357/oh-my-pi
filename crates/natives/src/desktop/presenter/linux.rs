//! Linux presenter dispatch between Wayland (`wlr-layer-shell`) and X11.

use super::{Abilities, Anchor, CoreResult, Exclusion, Frame};

#[path = "wayland.rs"]
mod wayland;
#[path = "x11.rs"]
mod x11;

fn use_wayland(server: Option<&str>) -> bool {
	match server {
		Some("wayland") => true,
		Some(_) => false,
		None => std::env::var_os("WAYLAND_DISPLAY").is_some(),
	}
}

pub(super) fn abilities(server: Option<&str>) -> Abilities {
	if use_wayland(server) {
		// Native Wayland clients do not report global compositor window
		// positions, so window-anchored overlays would misplace highlights;
		// expose display overlays only.
		Abilities { window: false, display: wayland::available(server) }
	} else {
		let avail = x11::available(server);
		Abilities { window: avail, display: avail }
	}
}

pub(super) fn raster(a: &Anchor) -> (u32, u32) {
	if use_wayland(None) {
		wayland::raster(a)
	} else {
		x11::raster(a)
	}
}

pub(super) enum Native {
	X11(x11::Native),
	Wayland(wayland::Native),
}

impl Native {
	pub(super) fn open(
		a: Anchor,
		raster: (u32, u32),
		server: Option<&str>,
		lease: &std::fs::File,
	) -> CoreResult<Self> {
		if use_wayland(server) {
			wayland::Native::open(a, raster, server, lease).map(Self::Wayland)
		} else {
			x11::Native::open(a, raster, server, lease).map(Self::X11)
		}
	}

	pub(super) fn active(&self) -> bool {
		match self {
			Self::X11(n) => n.active(),
			Self::Wayland(n) => n.active(),
		}
	}

	pub(super) fn push(&self, frame: Frame) -> Result<(), Frame> {
		match self {
			Self::X11(n) => n.push(frame),
			Self::Wayland(n) => n.push(frame),
		}
	}

	pub(super) const fn exclusion(&self) -> Exclusion {
		match self {
			Self::X11(n) => n.exclusion(),
			Self::Wayland(n) => n.exclusion(),
		}
	}
}
