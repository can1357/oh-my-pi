//! Linux agent cursor dispatch between Wayland (`wlr-layer-shell`) and X11.

use super::{CoreResult, Surface};

#[path = "wayland.rs"]
mod wayland;
#[path = "x11.rs"]
mod x11;
pub(super) use x11::WindowId;
#[cfg(test)]
pub(super) use x11::tests;
pub(in crate::desktop) use x11::{ServerId, owns_window};

fn use_wayland(backend: Option<&str>) -> bool {
	match backend {
		Some("wayland") => true,
		Some(_) => false,
		None => std::env::var_os("WAYLAND_DISPLAY").is_some(),
	}
}

pub(super) fn available(backend: Option<&str>) -> bool {
	if use_wayland(backend) {
		wayland::available(backend)
	} else {
		x11::available(backend)
	}
}

pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
	if use_wayland(None) {
		wayland::open()
	} else {
		x11::open()
	}
}
