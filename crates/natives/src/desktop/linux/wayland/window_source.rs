//! Window lists read from the compositor.
//!
//! No Wayland protocol tells a client where other clients' windows are, and
//! AT-SPI lists only applications with accessibility on, mostly without their
//! position. A compositor with an interface of its own can list every window;
//! each such interface is one [`WindowSource`], and nothing outside its module
//! depends on which compositor runs.

mod kwin;

use crate::desktop::{error::CoreResult, linux::ax::MAX_WINDOWS, types::DesktopWindow};

const MIN_WINDOW_EDGE: u32 = 16;

/// A window as its compositor lists it.
#[derive(Clone, Debug)]
pub(super) struct ListedWindow {
	/// In global logical coordinates; `focused` on the active window.
	pub(super) window: DesktopWindow,
	/// Whether it hides what is behind it. A panel does not: its window is
	/// larger than what it draws and reaches over the windows beside it.
	pub(super) covers: bool,
}

/// A compositor's own list of its windows.
pub(super) trait WindowSource: Send {
	/// The windows on screen, front to back.
	fn windows(&self) -> CoreResult<Vec<ListedWindow>>;
}

/// The windows of `source` worth listing, front to back.
pub(super) fn listed(source: &dyn WindowSource) -> CoreResult<Vec<ListedWindow>> {
	let mut windows = source.windows()?;
	windows.retain(|ListedWindow { window, .. }| {
		window.width >= MIN_WINDOW_EDGE && window.height >= MIN_WINDOW_EDGE
	});
	windows.truncate(MAX_WINDOWS);
	Ok(windows)
}

/// The window source of the compositor whose process is named `compositor`, or
/// `None` when omp knows no interface of it that lists windows.
pub(super) fn for_compositor(compositor: Option<&str>) -> Option<Box<dyn WindowSource>> {
	// Nix starts a compositor as `.<name>-wrapped`.
	let name = compositor?.trim_start_matches('.');
	// The socket's owner is `kwin_wayland` or its `kwin_wayland_wrapper`, which
	// `comm` cuts short.
	name
		.starts_with("kwin_wayland")
		.then(|| Box::new(kwin::KWin) as Box<dyn WindowSource>)
}

/// The frontmost window hiding a part of `windows[index]`, in a list ordered
/// front to back.
pub(super) fn covering(windows: &[ListedWindow], index: usize) -> Option<&DesktopWindow> {
	let target = &windows.get(index)?.window;
	let end = |start: i32, length: u32| i64::from(start) + i64::from(length);
	windows[..index]
		.iter()
		.filter(|above| above.covers)
		.map(|above| &above.window)
		.find(|above| {
			i64::from(above.x) < end(target.x, target.width)
				&& i64::from(target.x) < end(above.x, above.width)
				&& i64::from(above.y) < end(target.y, target.height)
				&& i64::from(target.y) < end(above.y, above.height)
		})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn only_kwin_has_a_window_source() {
		for (compositor, known) in [
			(Some("kwin_wayland"), true),
			(Some("kwin_wayland_wr"), true),
			(Some(".kwin_wayland_w"), true),
			(Some("gnome-shell"), false),
			(Some("Hyprland"), false),
			(None, false),
		] {
			assert_eq!(for_compositor(compositor).is_some(), known, "{compositor:?}");
		}
	}
}
