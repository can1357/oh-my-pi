use objc2_app_kit::NSRunningApplication;

use super::{CoreResult, DesktopError, DesktopWindow, Surface, Worker, unsupported};
use crate::desktop::ax::{self, AxHandle, WalkBounds};

pub(super) fn is_viewer(_: &mut Worker, window: &DesktopWindow) -> CoreResult<bool> {
	let pid = window
		.pid
		.and_then(|pid| i32::try_from(pid).ok())
		.filter(|pid| *pid > 0)
		.ok_or_else(unsupported)?;
	if super::suspicious_name(&window.app) || crate::desktop::macos::process_shows_remote_screen(pid)
	{
		return Ok(true);
	}
	let app =
		NSRunningApplication::runningApplicationWithProcessIdentifier(pid).ok_or_else(unsupported)?;
	let image = app
		.executableURL()
		.and_then(|url| url.lastPathComponent())
		.ok_or_else(unsupported)?;
	Ok(super::suspicious_name(&image.to_string()))
}

fn system_viewer(bundle: &str, path: &str, image: &str) -> Option<(&'static str, bool)> {
	let (expected, name, phone) = match bundle {
		"com.apple.ScreenContinuity" => {
			("/System/Applications/iPhone Mirroring.app", "iPhone Mirroring", true)
		},
		"com.apple.ScreenSharing" => {
			("/System/Library/CoreServices/Applications/Screen Sharing.app", "Screen Sharing", false)
		},
		_ => return None,
	};
	(path == expected
		&& image
			.strip_prefix(expected)?
			.strip_prefix("/Contents/MacOS/")
			.is_some_and(|bin| !bin.is_empty() && !bin.contains('/')))
	.then_some((name, phone))
}

pub(super) fn surface(
	worker: &mut Worker,
	window: &DesktopWindow,
	pid: u32,
) -> CoreResult<(&'static str, u64, Surface)> {
	let pid = i32::try_from(pid).map_err(|_| unsupported())?;
	let app =
		NSRunningApplication::runningApplicationWithProcessIdentifier(pid).ok_or_else(unsupported)?;
	let bundle = app.bundleIdentifier().ok_or_else(unsupported)?.to_string();
	let path = app
		.bundleURL()
		.and_then(|url| url.path())
		.ok_or_else(unsupported)?
		.to_string();
	let image = app
		.executableURL()
		.and_then(|url| url.path())
		.ok_or_else(unsupported)?
		.to_string();
	let (viewer, phone) = system_viewer(&bundle, &path, &image).ok_or_else(unsupported)?;
	let started = app
		.launchDate()
		.ok_or_else(unsupported)?
		.timeIntervalSince1970()
		.to_bits();
	let ax = worker
		.backend()?
		.ax()
		.ok_or_else(DesktopError::ax_unsupported)?;
	// Ordinary pointer dispatch deliberately tolerates AX failures here; a new
	// viewer lease must not interpret an unavailable connection screen as live.
	if phone && ax::connection_screen(ax, window)?.is_some() {
		return Err(unsupported());
	}
	// window_root pairs the real Quartz window of this pid with its AX root:
	// native id, or unique title AND bounds where only public AX is available.
	let root = ax.window_root(window)?;
	let (props, children) = ax.walk_node(&root, WalkBounds::Skip, 64)?;
	if props.native_role != "AXWindow"
		|| props.partial
		|| props.unread_children != 0
		|| !props.enabled
		|| crate::desktop::macos::viewer_subrole(&root).as_deref() != Some("AXStandardWindow")
	{
		return Err(unsupported());
	}
	let mut pending = children.into_iter().map(|h| (0, h)).collect::<Vec<_>>();
	let mut found: Option<AxHandle> = None;
	let mut total = 0;
	while let Some((depth, handle)) = pending.pop() {
		total += 1;
		if total > 64 || depth > 4 {
			return Err(unsupported());
		}
		let (p, nested) = ax.walk_node(&handle, WalkBounds::Read, 64)?;
		if p.partial || !p.label_complete || p.unread_children != 0 {
			return Err(unsupported());
		}
		// Never descend into the toolbar's local controls. It is not a content
		// surface. Other actionable controls/dialogs mean a login/settings/etc.
		match p.native_role.as_str() {
			"AXToolbar" | "AXScrollBar" => {},
			"AXButton"
				if matches!(
					crate::desktop::macos::viewer_subrole(&handle).as_deref(),
					Some("AXCloseButton" | "AXMinimizeButton" | "AXZoomButton" | "AXFullScreenButton")
				) => {},
			"AXStaticText"
				if depth == 0
					&& (p.value.as_deref() == Some(window.title.as_str())
						|| p.title.as_deref() == Some(window.title.as_str())) => {},
			"AXGroup" | "AXScrollArea" if !nested.is_empty() => {
				pending.extend(nested.into_iter().map(|h| (depth + 1, h)));
			},
			"AXImage" | "AXGroup" | "AXScrollArea" | "AXUnknown"
				if p.bounds.is_some_and(|b| {
					b.width >= f64::from(window.width) * 0.6
						&& b.height >= f64::from(window.height) * 0.6
				}) =>
			{
				if !nested.is_empty() || found.replace(handle).is_some() {
					return Err(unsupported());
				}
			},
			_ => return Err(unsupported()),
		}
	}
	// Mirroring exposes the running phone as a bare AX window on systems on
	// which the device surface has no AX child. The reviewed window is the
	// bound surface. Never accept this shape for Screen Sharing's chooser.
	let content = found
		.or_else(|| phone.then(|| root.clone()))
		.ok_or_else(unsupported)?;
	Ok((viewer, started, Surface::Apple(root, content)))
}

#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn viewer_bundle_name_outside_system_install_is_not_an_apple_client() {
		let actual = "/System/Applications/iPhone Mirroring.app";
		assert!(
			system_viewer(
				"com.apple.ScreenContinuity",
				actual,
				&format!("{actual}/Contents/MacOS/ScreenContinuity")
			)
			.is_some()
		);
		assert!(
			system_viewer(
				"com.apple.ScreenContinuity",
				"/tmp/iPhone Mirroring.app",
				"/tmp/iPhone Mirroring.app/Contents/MacOS/x"
			)
			.is_none()
		);
		assert!(system_viewer("com.apple.ScreenContinuity", actual, "/tmp/tool").is_none());
	}
}
