use std::{collections::HashSet, ffi::c_void};

use image::{Rgba, RgbaImage};
use windows_sys::{
	Win32::{
		Foundation::{HWND, RECT},
		Graphics::Gdi::{
			BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection,
			DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, HDC, ReleaseDC, SelectObject,
		},
		UI::WindowsAndMessaging::{IsWindow, PW_RENDERFULLCONTENT},
	},
	core::BOOL,
};
use xcap::{Monitor, Window};

use super::{
	super::{
		error::{CoreResult, DesktopError},
		frame::{FrameGeometry, compose},
		types::{DesktopDisplay, DesktopWindow, DisplaySelector, Target},
	},
	geometry::PhysicalLayout,
	window,
};

#[link(name = "user32")]
unsafe extern "system" {
	/// `windows-sys` declares it under the Xps feature; it is a user32 export.
	fn PrintWindow(hwnd: HWND, hdc: HDC, flags: u32) -> BOOL;
}

/// Classes of the transient surfaces `USER32` and common controls open for a
/// window: a menu, a combo box's drop-down list, a tooltip.
const TRANSIENT_CLASSES: [&str; 3] = ["#32768", "ComboLBox", "tooltips_class32"];

/// Most related surfaces composited into one window screenshot.
const MAX_RELATED: usize = 64;

/// A shown top-level window in front of a capture target
/// ([`window::shown_in_front`]).
pub(super) struct Surface {
	pub id:    u32,
	pub pid:   Option<u32>,
	pub class: String,
	/// `WS_POPUP` style.
	pub popup: bool,
	/// It has an owner window (`GW_OWNER`).
	pub owned: bool,
	/// Window rectangle in physical screen pixels, where `PrintWindow` draws.
	pub frame: RECT,
}

/// Indices into `in_front` (front to back) of the surfaces to composite over
/// window `target` of process `owner` whose screenshot covers `frame`, back to
/// front: the owner's own menus, drop-down lists, tooltips and owned popups
/// that overlap it. They are separate top-level windows, so the window's own
/// image never shows the menu the model just opened (Sky's window state
/// carries the window's related transient UI too). Other processes' windows,
/// this process's windows (the annotation presenter, the agent cursor) and
/// `overlays` never qualify.
fn related_surfaces(
	target: u32,
	owner: u32,
	frame: RECT,
	own_pid: u32,
	overlays: &[u32],
	in_front: &[Surface],
) -> Vec<usize> {
	let overlaps = |other: &RECT| {
		frame.left < other.right
			&& other.left < frame.right
			&& frame.top < other.bottom
			&& other.top < frame.bottom
	};
	let mut chosen: Vec<usize> = in_front
		.iter()
		.enumerate()
		.filter(|(_, s)| {
			s.id != target
				&& owner != own_pid
				&& s.pid == Some(owner)
				&& !overlays.contains(&s.id)
				&& (TRANSIENT_CLASSES.contains(&s.class.as_str()) || (s.popup && s.owned))
				&& overlaps(&s.frame)
		})
		.map(|(index, _)| index)
		.take(MAX_RELATED)
		.collect();
	chosen.reverse();
	chosen
}

/// `hwnd`'s own drawing of its window rectangle, `None` when it cannot be
/// read. Opaque: `PrintWindow` leaves GDI-drawn alpha undefined.
fn print_surface(hwnd: HWND, frame: RECT) -> Option<RgbaImage> {
	let width = u32::try_from(frame.right - frame.left)
		.ok()
		.filter(|w| (1..=8192).contains(w))?;
	let height = u32::try_from(frame.bottom - frame.top)
		.ok()
		.filter(|h| (1..=8192).contains(h))?;
	let info = BITMAPINFO {
		bmiHeader: BITMAPINFOHEADER {
			biSize: size_of::<BITMAPINFOHEADER>() as u32,
			biWidth: width as i32,
			// Negative: rows top-down.
			biHeight: -(height as i32),
			biPlanes: 1,
			biBitCount: 32,
			biCompression: BI_RGB,
			..Default::default()
		},
		..Default::default()
	};
	let mut bits: *mut c_void = std::ptr::null_mut();
	// SAFETY: every handle created here is released below before returning;
	// `info` and `bits` are valid for the calls that read and write them, and
	// the DIB section holds width × height 32-bit pixels while it is alive.
	unsafe {
		let screen = GetDC(std::ptr::null_mut());
		if screen.is_null() {
			return None;
		}
		let memory = CreateCompatibleDC(screen);
		let bitmap = if memory.is_null() {
			std::ptr::null_mut()
		} else {
			CreateDIBSection(
				memory,
				&raw const info,
				DIB_RGB_COLORS,
				&raw mut bits,
				std::ptr::null_mut(),
				0,
			)
		};
		let mut image = None;
		if !bitmap.is_null() && !bits.is_null() {
			let previous = SelectObject(memory, bitmap);
			if PrintWindow(hwnd, memory, PW_RENDERFULLCONTENT) != 0 && GdiFlush() != 0 {
				let bgra =
					std::slice::from_raw_parts(bits.cast::<u8>(), width as usize * height as usize * 4);
				let rgba = bgra
					.as_chunks::<4>()
					.0
					.iter()
					.flat_map(|&[b, g, r, _]| [r, g, b, u8::MAX])
					.collect();
				image = RgbaImage::from_raw(width, height, rgba);
			}
			SelectObject(memory, previous);
		}
		if !bitmap.is_null() {
			DeleteObject(bitmap);
		}
		if !memory.is_null() {
			DeleteDC(memory);
		}
		ReleaseDC(std::ptr::null_mut(), screen);
		image
	}
}

/// Draws `hwnd`'s related transient surfaces ([`related_surfaces`]) over
/// `image`, its screenshot covering `frame`, in z-order and clipped to it. A
/// surface that closes or cannot be read is left out.
fn composite_related(hwnd: HWND, pid: u32, frame: RECT, image: &mut RgbaImage) {
	let in_front = window::shown_in_front(hwnd);
	let overlays = crate::desktop::presenter::overlay_windows();
	let target = hwnd.expose_provenance() as u32;
	for index in related_surfaces(target, pid, frame, std::process::id(), &overlays, &in_front) {
		let surface = &in_front[index];
		if let Some(pixels) = print_surface(hwnd_from_id(surface.id), surface.frame) {
			image::imageops::replace(
				image,
				&pixels,
				i64::from(surface.frame.left - frame.left),
				i64::from(surface.frame.top - frame.top),
			);
		}
	}
}

const MAX_LISTED_WINDOWS: usize = 48;
const MIN_WINDOW_EDGE: u32 = 16;

struct MonitorSnapshot {
	id:      u32,
	monitor: Monitor,
	display: DesktopDisplay,
}

fn metadata_error(what: &str, error: impl std::fmt::Display) -> DesktopError {
	DesktopError::capture_failed(format!("Win32 {what} query failed: {error}"))
}

fn monitor_name(monitor: &Monitor) -> String {
	monitor
		.friendly_name()
		.or_else(|_| monitor.name())
		.unwrap_or_else(|_| "Unknown display".to_string())
}

fn monitor_snapshots() -> CoreResult<Vec<MonitorSnapshot>> {
	let monitors = Monitor::all().map_err(|error| metadata_error("display enumeration", error))?;
	let mut snapshots = Vec::with_capacity(monitors.len());
	for monitor in monitors {
		let native_id = monitor
			.id()
			.map_err(|error| metadata_error("display id", error))?;
		let id = native_id.to_string();
		let physical_x = monitor
			.x()
			.map_err(|error| metadata_error("display x", error))?;
		let physical_y = monitor
			.y()
			.map_err(|error| metadata_error("display y", error))?;
		let physical_width = monitor
			.width()
			.map_err(|error| metadata_error("display width", error))?;
		let physical_height = monitor
			.height()
			.map_err(|error| metadata_error("display height", error))?;
		let scale = f64::from(
			monitor
				.scale_factor()
				.map_err(|error| metadata_error("display scale", error))?,
		);
		if !scale.is_finite() || scale <= 0.0 {
			return Err(DesktopError::capture_failed(format!(
				"display '{id}' has invalid scale {scale}"
			)));
		}
		let is_primary = monitor
			.is_primary()
			.map_err(|error| metadata_error("primary display", error))?;
		snapshots.push(MonitorSnapshot {
			id: native_id,
			display: DesktopDisplay {
				id,
				name: monitor_name(&monitor),
				x: physical_x,
				y: physical_y,
				width: physical_width,
				height: physical_height,
				scale,
				pixel_x: 0,
				pixel_y: 0,
				pixel_width: 0,
				pixel_height: 0,
				is_primary,
			},
			monitor,
		});
	}
	if snapshots.is_empty() {
		return Err(DesktopError::capture_failed("Win32 reported no active displays"));
	}
	snapshots.sort_by(|a, b| {
		(a.display.y, a.display.x, &a.display.id).cmp(&(b.display.y, b.display.x, &b.display.id))
	});
	Ok(snapshots)
}

fn lay_out(displays: &mut [DesktopDisplay]) -> CoreResult<(u32, u32)> {
	let layout = PhysicalLayout::new(displays.iter())?;
	for display in displays {
		layout.place(display);
	}
	Ok((layout.width, layout.height))
}

pub(super) fn displays() -> CoreResult<Vec<DesktopDisplay>> {
	let mut displays = monitor_snapshots()?
		.into_iter()
		.map(|item| item.display)
		.collect::<Vec<_>>();
	let _ = lay_out(&mut displays)?;
	Ok(displays)
}

const fn hwnd_from_id(id: u32) -> *mut c_void {
	std::ptr::with_exposed_provenance_mut(id as usize)
}

/// Whether window `id` is drawn by an app that can pause while covered and
/// appears fully covered, so its frame and tree may be stale; false for an
/// id that names no live window.
pub(super) fn window_covered(id: &str) -> bool {
	id.parse::<u32>().is_ok_and(|id| {
		let hwnd = hwnd_from_id(id);
		// SAFETY: IsWindow validates the opaque value; null names no window.
		let live = unsafe { IsWindow(hwnd) } != 0;
		live && window::paused_while_covered(hwnd) && window::fully_covered(hwnd)
	})
}

pub(super) fn windows() -> CoreResult<Vec<DesktopWindow>> {
	window_snapshots(false)
}

fn window_snapshots(focused_only: bool) -> CoreResult<Vec<DesktopWindow>> {
	let native = Window::all().map_err(|error| metadata_error("window enumeration", error))?;
	let mut result = Vec::new();
	let mut seen = HashSet::new();
	for window in native {
		if result.len() == MAX_LISTED_WINDOWS {
			break;
		}
		if focused_only && !window.is_focused().unwrap_or(false) {
			continue;
		}
		let Ok(id) = window.id() else { continue };
		if !seen.insert(id) || window.is_minimized().unwrap_or(true) {
			continue;
		}
		let (Ok(physical_x), Ok(physical_y), Ok(physical_width), Ok(physical_height)) =
			(window.x(), window.y(), window.width(), window.height())
		else {
			continue;
		};
		if physical_width < MIN_WINDOW_EDGE || physical_height < MIN_WINDOW_EDGE {
			continue;
		}
		let title = window.title().unwrap_or_default();
		let app = window.app_name().unwrap_or_default();
		if title.is_empty() && app.is_empty() {
			continue;
		}
		result.push(DesktopWindow {
			id: id.to_string(),
			title,
			app,
			pid: window::process_id(hwnd_from_id(id)),
			x: physical_x,
			y: physical_y,
			width: physical_width,
			height: physical_height,
			focused: focused_only || window.is_focused().unwrap_or(false),
		});
		if focused_only {
			break;
		}
	}
	Ok(result)
}

fn capture_desktop(selector: &DisplaySelector) -> CoreResult<(RgbaImage, FrameGeometry)> {
	let (monitors, displays): (Vec<_>, Vec<_>) = monitor_snapshots()?
		.into_iter()
		.map(|snapshot| ((snapshot.id, snapshot.monitor), snapshot.display))
		.unzip();
	let focused = if matches!(selector, DisplaySelector::Active) {
		window_snapshots(true)?.into_iter().next()
	} else {
		None
	};
	let mut displays = selector.select(displays, focused.as_ref())?;
	let (width, height) = lay_out(&mut displays)?;
	let composite = compose(
		width,
		height,
		Rgba([0; 4]),
		displays.iter().map(|display| {
			let id = display.id.parse::<u32>().map_err(|_| {
				DesktopError::capture_failed("selected display has an invalid Win32 monitor id")
			})?;
			let monitor = monitors
				.iter()
				.find(|(native_id, _)| *native_id == id)
				.map(|(_, monitor)| monitor)
				.ok_or_else(|| {
					DesktopError::capture_failed("selected display is no longer available")
				})?;
			let image = monitor.capture_image().map_err(|error| {
				DesktopError::capture_failed(format!(
					"capture of display '{}' failed: {error}",
					display.id
				))
			})?;
			if image.width() == 0 || image.height() == 0 {
				return Err(DesktopError::capture_failed(format!(
					"capture of display '{}' returned an empty image",
					display.id
				)));
			}
			if image.width() != display.pixel_width || image.height() != display.pixel_height {
				return Err(DesktopError::capture_failed(format!(
					"display '{}' geometry changed during capture; capture again before coordinate \
					 input",
					display.id,
				)));
			}
			Ok((image, display.pixel_x, display.pixel_y))
		}),
	)?;
	let geometry = FrameGeometry::for_displays(&displays);
	Ok((composite, geometry))
}

fn capture_window(id: &str) -> CoreResult<(RgbaImage, FrameGeometry)> {
	let numeric_id = id
		.parse::<u32>()
		.map_err(|_| DesktopError::invalid_target(format!("invalid Win32 window id '{id}'")))?;
	let native = Window::all().map_err(|error| metadata_error("window enumeration", error))?;
	let mut target = None;
	for window in native {
		if window.id().ok() == Some(numeric_id) {
			target = Some(window);
			break;
		}
	}
	let window = target.ok_or_else(|| {
		DesktopError::window_not_found(format!(
			"target window '{id}' was not found; refresh windows()"
		))
	})?;
	let mut image = window.capture_image().map_err(|error| {
		DesktopError::capture_failed(format!("capture of window '{id}' failed: {error}"))
	})?;
	if image.width() == 0 || image.height() == 0 {
		return Err(DesktopError::capture_failed(format!(
			"capture of window '{id}' returned an empty image"
		)));
	}
	let descriptor = windows()?
		.into_iter()
		.find(|item| item.id == id)
		.ok_or_else(|| DesktopError::window_not_found(format!("target window '{id}' disappeared")))?;
	// xcap's image spans DWM's frame bounds, one pixel per physical pixel.
	let hwnd = hwnd_from_id(numeric_id);
	if let (Some(pid), Some(frame)) = (descriptor.pid, window::frame_bounds(hwnd))
		&& u32::try_from(frame.right - frame.left).ok() == Some(image.width())
		&& u32::try_from(frame.bottom - frame.top).ok() == Some(image.height())
	{
		composite_related(hwnd, pid, frame, &mut image);
	}
	let geometry = FrameGeometry::for_window(&descriptor, image.width(), image.height());
	Ok((image, geometry))
}

pub(super) fn capture(
	selector: &DisplaySelector,
	target: &Target,
) -> CoreResult<(RgbaImage, FrameGeometry)> {
	match target {
		Target::Desktop | Target::Display(_) => capture_desktop(selector),
		Target::Window(id) => capture_window(id),
	}
}

#[cfg(test)]
mod tests {
	use windows_sys::Win32::Foundation::RECT;

	use super::{Surface, related_surfaces};

	#[test]
	fn window_screenshot_keeps_only_its_owners_transient_surfaces_over_it() {
		let rect = |left, top, right, bottom| RECT { left, top, right, bottom };
		let window = rect(100, 100, 900, 700);
		let surface = |id, pid, class: &str, popup, owned, frame| Surface {
			id,
			pid: Some(pid),
			class: class.to_owned(),
			popup,
			owned,
			frame,
		};
		let menu = rect(300, 200, 500, 440);
		// Front to back, as EnumWindows lists them.
		let in_front = [
			surface(20, 42, "tooltips_class32", true, true, rect(850, 650, 970, 670)), /* across the corner */
			surface(21, 43, "#32768", true, false, menu), // another app's menu
			surface(22, 42, "#32768", true, false, menu), // its context menu
			surface(23, 42, "MyAppDocument", false, false, menu), // its other top-level window
			surface(24, 42, "ComboLBox", true, false, rect(900, 100, 1000, 300)), /* touches the
			                                               * edge only */
			surface(25, 42, "Chrome_WidgetWin_1", true, true, menu), // owned popup (Electron menu)
			surface(26, 42, "Chrome_WidgetWin_1", true, false, menu), // unowned popup
			surface(27, 42, "#32768", true, false, menu),            // listed as an overlay
			surface(7, 42, "#32768", true, false, window),           // the window itself
		];
		let chosen = related_surfaces(7, 42, window, 1, &[27], &in_front);
		// Back to front: drawn in that order, the front-most lands on top.
		assert_eq!(chosen.iter().map(|&i| in_front[i].id).collect::<Vec<_>>(), [25, 22, 20]);
		// A screenshot of one of this process's own windows takes nothing more.
		assert!(related_surfaces(7, 42, window, 42, &[], &in_front).is_empty());
	}
}
