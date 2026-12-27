//! Strict sources are distinct from ordinary window screenshots. Quartz's
//! exact-window API composites only the named `CGWindow`. Modern SCK filters
//! are display-bound, including ONLY that window with child windows disabled.
//! Never substitute a crop of an unfiltered monitor.

use objc2_core_graphics::{CGDisplayIsAsleep, CGSessionCopyCurrentDictionary, kCGWindowAlpha};

use super::*;
use crate::desktop::observation::Acquisition;

type Sample = (RgbaImage, FrameGeometry, Acquisition);

fn unavailable(reason: &str) -> DesktopError {
	DesktopError::window_unavailable(reason)
}

fn console() -> CoreResult<()> {
	require_capture_permission()?;
	unlocked_console("capture")
}

pub(super) fn unlocked_console(operation: &str) -> CoreResult<()> {
	let raw =
		CGSessionCopyCurrentDictionary().ok_or_else(|| unavailable("no active GUI session"))?;
	// SAFETY: Quartz returns an immutable session dictionary with CFString keys.
	let d = unsafe { CFRetained::cast_unchecked::<WindowDictionary>(raw) };
	let flag = |name: &'static str| -> CoreResult<Option<bool>> {
		window_value(&d, &CFString::from_static_str(name))
			.map(|v| {
				v.downcast_ref::<CFBoolean>()
					.map(CFBoolean::value)
					.ok_or_else(|| unavailable("malformed login-session state"))
			})
			.transpose()
	};
	if flag("kCGSSessionOnConsoleKey")? != Some(true)
		|| flag("kCGSessionLoginDoneKey")? != Some(true)
		|| flag("CGSSessionScreenIsLocked")? == Some(true)
	{
		return Err(unavailable(&format!(
			"{operation} requires the unlocked, logged-in console session"
		)));
	}
	Ok(())
}

#[derive(Copy, Clone, Debug, PartialEq)]
struct Area {
	l: f64,
	t: f64,
	r: f64,
	b: f64,
}

impl Area {
	fn of(rect: CGRect) -> CoreResult<Self> {
		let l = rect.origin.x;
		let t = rect.origin.y;
		let r = l + rect.size.width;
		let b = t + rect.size.height;
		if ![l, t, r, b].iter().all(|v| v.is_finite()) || r < l || b < t {
			return Err(unavailable("invalid window stacking geometry"));
		}
		Ok(Self { l, t, r, b })
	}

	fn clip(self, other: Self) -> Option<Self> {
		let a = Self {
			l: self.l.max(other.l),
			t: self.t.max(other.t),
			r: self.r.min(other.r),
			b: self.b.min(other.b),
		};
		(a.r > a.l && a.b > a.t).then_some(a)
	}

	fn subtract(self, cover: Self, output: &mut Vec<Self>) {
		if let Some(c) = self.clip(cover) {
			for a in [
				Self { b: c.t, ..self },
				Self { t: c.b, ..self },
				Self { t: c.t, b: c.b, r: c.l, ..self },
				Self { t: c.t, b: c.b, l: c.r, ..self },
			] {
				if a.r > a.l && a.b > a.t {
					output.push(a);
				}
			}
		} else {
			output.push(self);
		}
	}
}

fn window_rect(dictionary: &WindowDictionary) -> CoreResult<CGRect> {
	// SAFETY: Public system key is process-lived; the CFDictionary lives through
	// this read.
	let bounds = window_value(dictionary, unsafe { kCGWindowBounds })
		.and_then(CFType::downcast_ref::<CFDictionary>)
		.ok_or_else(|| unavailable("missing window stacking bounds"))?;
	let mut rect = CGRect::default();
	// SAFETY: bounds is the retained CGWindow bounds dictionary; rect is an
	// exclusive valid output.
	if !unsafe { CGRectMakeWithDictionaryRepresentation(Some(bounds), &mut rect) } {
		return Err(unavailable("invalid window stacking bounds"));
	}
	Ok(rect)
}

/// `kCGDockWindowLevel`.
const DOCK_LAYER: i64 = 20;

/// The Dock draws its bar inside a transparent Dock-level window spanning a
/// whole display; counting that window's bounds as opaque would cover every
/// window on the display.
fn is_dock_backdrop(dictionary: &WindowDictionary, screens: &[Area]) -> bool {
	// SAFETY: Public CoreGraphics keys live for the process lifetime.
	let (layer, owner) = unsafe { (kCGWindowLayer, kCGWindowOwnerPID) };
	window_number(dictionary, layer) == Some(DOCK_LAYER)
		&& window_rect(dictionary)
			.and_then(Area::of)
			.is_ok_and(|area| screens.contains(&area))
		&& window_number(dictionary, owner)
			.and_then(|pid| libc::pid_t::try_from(pid).ok())
			.is_some_and(crate::desktop::macos::process::is_dock)
}

fn alpha(dictionary: &WindowDictionary) -> CoreResult<f64> {
	// SAFETY: Public system key; `value` writes one initialized f64.
	let n = window_value(dictionary, unsafe { kCGWindowAlpha })
		.and_then(CFType::downcast_ref::<CFNumber>)
		.ok_or_else(|| unavailable("missing window opacity"))?;
	let mut out = 0.;
	// SAFETY: `out` is writable storage for the requested 64-bit float.
	if unsafe { n.value(CFNumberType::Float64Type, (&raw mut out).cast()) }
		&& (0.0..=1.0).contains(&out)
	{
		Ok(out)
	} else {
		Err(unavailable("invalid window opacity"))
	}
}

/// Conservative visible-region check. Any positive-opacity covering
/// window counts as opaque over its bounds, even if some pixels are clear.
/// Unreadable stacking, fragmented coverage, or a sleeping display refuses
/// the source instead of asserting that its composited content is fresh.
fn check_window_source(expected: &DesktopWindow) -> CoreResult<(u32, CGRect)> {
	console()?;
	let id = expected
		.id
		.parse()
		.map_err(|_| DesktopError::invalid_target("invalid exact window ID"))?;
	let owner = expected
		.pid
		.filter(|&pid| pid != 0)
		.ok_or_else(|| unavailable("window owner is unknown"))?;
	let rect = window_frame(id).ok_or_else(|| unavailable("exact window disappeared"))?;
	if logical_bounds(rect)? != (expected.x, expected.y, expected.width, expected.height) {
		return Err(unavailable("exact window moved or resized"));
	}
	let area = Area::of(rect)?;
	let mut visible = Vec::new();
	let mut clear = Vec::new();
	let mut screens = Vec::new();
	let mut contained = false;
	for display in active_displays()? {
		let d = Area::of(CGDisplayBounds(display))?;
		screens.push(d);
		if let Some(part) = area.clip(d) {
			if CGDisplayIsAsleep(display) {
				return Err(unavailable("a target display is asleep"));
			}
			contained |= part == area;
			visible.push(part);
		}
	}
	if visible.is_empty() {
		return Err(unavailable("window is off screen"));
	}
	if !contained && !screen_capture_kit::strict_window_uses_quartz() {
		return Err(DesktopError::unsupported(
			"strict ScreenCaptureKit window must fit wholly on one display",
		));
	}
	let snapshot = CGWindowListCopyWindowInfo(
		CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements,
		0,
	)
	.ok_or_else(|| unavailable("cannot validate on-screen stacking"))?;
	// SAFETY: Documented immutable Quartz array of window dictionaries owned
	// by this snapshot.
	let snapshot = unsafe { CFRetained::cast_unchecked::<CFArray<WindowDictionary>>(snapshot) };
	let cursors = crate::desktop::cursor::capture_exclusions();
	// SAFETY: The snapshot stays alive and unmutated through the loop.
	for d in unsafe { snapshot.iter_unchecked() } {
		// SAFETY: Public CoreGraphics keys live for the process lifetime.
		let number = window_number(d, unsafe { kCGWindowNumber });
		if number == Some(i64::from(id)) {
			// SAFETY: Public CoreGraphics key, process-lived.
			if window_number(d, unsafe { kCGWindowOwnerPID }) != Some(i64::from(owner))
				|| !shared(d, || true)
				|| alpha(d)? == 0.
				|| Area::of(window_rect(d)?)? != area
			{
				return Err(unavailable(
					"exact window ownership, sharing, opacity or geometry changed",
				));
			}
			return Ok((id, rect));
		}
		// Our transparent drag panel can span a small target. Its bounds
		// aren't a cover and the exact-window sample never includes it.
		if cursors
			.iter()
			.any(|&cursor| number == Some(i64::from(cursor)))
		{
			continue;
		}
		// Missing opacity on a foreign window counts as opaque, not as
		// permission to look behind it.
		if alpha(d).ok() == Some(0.) || is_dock_backdrop(d, &screens) {
			continue;
		}
		let cover = Area::of(window_rect(d)?)?;
		clear.clear();
		for a in mem::take(&mut visible) {
			a.subtract(cover, &mut clear);
			if clear.len() > 512 {
				return Err(unavailable("cannot establish bounded target visibility"));
			}
		}
		if clear.is_empty() {
			return Err(unavailable("window is fully covered"));
		}
		mem::swap(&mut clear, &mut visible);
	}
	Err(unavailable("exact window is no longer on screen"))
}

/// An annotation panel is ordered directly above its window, so windows in
/// front of the target cover the annotation too. Unlike a capture source, a
/// presented window is checked for identity, placement and an awake display,
/// never for coverage, and needs no Screen Recording permission here.
pub(in crate::desktop::macos) fn validate_presented_window(
	expected: &DesktopWindow,
) -> CoreResult<()> {
	unlocked_console("annotation")?;
	let id = expected
		.id
		.parse()
		.map_err(|_| DesktopError::invalid_target("invalid exact window ID"))?;
	let rect = window_frame(id).ok_or_else(|| unavailable("exact window disappeared"))?;
	if logical_bounds(rect)? != (expected.x, expected.y, expected.width, expected.height) {
		return Err(unavailable("exact window moved or resized"));
	}
	let area = Area::of(rect)?;
	let mut shown = false;
	for display in active_displays()? {
		if area.clip(Area::of(CGDisplayBounds(display))?).is_some() {
			if CGDisplayIsAsleep(display) {
				return Err(unavailable("a target display is asleep"));
			}
			shown = true;
		}
	}
	if shown {
		Ok(())
	} else {
		Err(unavailable("window is off screen"))
	}
}

pub(in crate::desktop::macos) fn validate_isolated_window(
	expected: &DesktopWindow,
) -> CoreResult<()> {
	check_window_source(expected).map(|_| ())
}

pub(in crate::desktop::macos) fn sample_window(
	expected: &DesktopWindow,
	check: &dyn Fn() -> CoreResult<()>,
) -> CoreResult<Sample> {
	check()?;
	let (id, bounds) = check_window_source(expected)?;
	let sample = screen_capture_kit::sample(
		CaptureRequest { target: CaptureTarget::Window(id), bounds },
		expected.pid,
		check,
	)?;
	check()?;
	let (_, after) = check_window_source(expected)?;
	if Area::of(bounds)? != Area::of(after)? || Area::of(sample.bounds)? != Area::of(after)? {
		return Err(unavailable("exact window geometry drifted during capture"));
	}
	let geometry = FrameGeometry::for_window(expected, sample.image.width(), sample.image.height());
	check()?;
	Ok((sample.image, geometry, sample.acquired))
}

impl MacCapture {
	pub(in crate::desktop::macos) fn sample_display(
		&self,
		id: &str,
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<Sample> {
		let display_id = id
			.parse()
			.map_err(|_| DesktopError::invalid_target("invalid exact display ID"))?;
		let current = || {
			console()?;
			if CGDisplayIsAsleep(display_id) {
				return Err(unavailable("exact display is asleep"));
			}
			self
				.displays()?
				.into_iter()
				.find(|d| d.id == id)
				.ok_or_else(|| unavailable("exact display disconnected"))
		};
		check()?;
		let before = current()?;
		let bounds = capture_bounds(before.x, before.y, before.width, before.height);
		let sample = screen_capture_kit::sample(
			CaptureRequest { target: CaptureTarget::Display(display_id), bounds },
			None,
			check,
		)?;
		check()?;
		let mut display = current()?;
		if Area::of(sample.bounds)? != Area::of(bounds)?
			|| (display.x, display.y, display.width, display.height, display.scale)
				!= (before.x, before.y, before.width, before.height, before.scale)
		{
			return Err(unavailable("exact display changed during capture"));
		}
		display.pixel_width = sample.image.width();
		display.pixel_height = sample.image.height();
		display.scale = (f64::from(display.pixel_width) / f64::from(display.width))
			.max(f64::from(display.pixel_height) / f64::from(display.height));
		let geometry = FrameGeometry::for_displays(std::slice::from_ref(&display));
		check()?;
		Ok((sample.image, geometry, sample.acquired))
	}
}

#[cfg(test)]
mod tests {
	use super::Area;

	#[test]
	fn coverage_unions_foreground_windows_without_hiding_an_exposed_strip() {
		let target = Area { l: -5., t: 2., r: 12., b: 14. };
		let mut left = Vec::new();
		target.subtract(Area { l: -15., r: 6., ..target }, &mut left);
		let mut strip = Vec::new();
		for a in left {
			a.subtract(Area { l: 7., r: 32., ..target }, &mut strip);
		}
		assert_eq!(strip, [Area { l: 6., r: 7., ..target }]);
		let mut empty = Vec::new();
		strip[0].subtract(Area { l: 5., r: 7., ..target }, &mut empty);
		assert!(empty.is_empty());
	}
}
