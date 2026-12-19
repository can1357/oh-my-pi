//! The Windows overlay: a layered, transparent, topmost tool window that
//! never activates, excluded from capture with `WDA_EXCLUDEFROMCAPTURE`.
//! Coordinates are per-monitor physical pixels, as the Win32 input backend
//! posts them.

use std::{
	mem::size_of,
	ptr::{null, null_mut},
};

use windows_sys::{
	Win32::{
		Foundation::{HWND, POINT, SIZE},
		Graphics::Gdi::*,
		UI::{
			HiDpi::{
				DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, MDT_EFFECTIVE_DPI,
				SetThreadDpiAwarenessContext,
			},
			WindowsAndMessaging::*,
		},
	},
	core::w,
};

use super::{Appearance, CoreResult, Frame, Marks, Scope, Surface, sprite};
use crate::desktop::DesktopError;

pub(super) const fn available(_: Option<&str>) -> bool {
	true
}

/// Whether `hwnd` is a live agent cursor overlay of this process.
pub(in crate::desktop) fn owns_window(hwnd: HWND) -> bool {
	let windows = super::WINDOWS.lock();
	if !windows.contains(&(hwnd.expose_provenance() as u32)) {
		return false;
	}
	let mut pid = 0;
	// SAFETY: `pid` is writable. Win32 validates the handle while the
	// registry lock prevents the cursor thread from unregistering it.
	unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
	pid == std::process::id()
}

fn fail(what: &str) -> DesktopError {
	DesktopError::window_unavailable(format!(
		"agent cursor cannot {what}: {}",
		std::io::Error::last_os_error()
	))
}

pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
	// SAFETY: DPI awareness is confined to the cursor's own thread, which
	// creates, pumps and destroys this window. No activation, focus or hook.
	unsafe {
		if SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_null() {
			return Err(fail("set its DPI awareness"));
		}
		let hwnd = CreateWindowExW(
			WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
			w!("STATIC"),
			w!("Pi agent cursor"),
			WS_POPUP | WS_DISABLED,
			0,
			0,
			1,
			1,
			null_mut(),
			null_mut(),
			null_mut(),
			null(),
		);
		if hwnd.is_null() {
			return Err(fail("create its window"));
		}
		let dc = CreateCompatibleDC(null_mut());
		if dc.is_null() {
			DestroyWindow(hwnd);
			return Err(fail("create its DC"));
		}
		let excluded = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) != 0;
		let mut animations = 1i32;
		let reduced =
			SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&raw mut animations).cast(), 0) != 0
				&& animations == 0;
		Ok(Box::new(Overlay {
			hwnd,
			dc,
			bitmap: null_mut(),
			old: null_mut(),
			bits: null_mut(),
			size: (0, 0),
			sprite: sprite::Sprite::default(),
			visible: false,
			excluded,
			reduced,
		}))
	}
}

struct Overlay {
	hwnd:     HWND,
	dc:       HDC,
	bitmap:   HBITMAP,
	old:      HGDIOBJ,
	bits:     *mut core::ffi::c_void,
	size:     (u32, u32),
	sprite:   sprite::Sprite,
	visible:  bool,
	excluded: bool,
	reduced:  bool,
}

impl Overlay {
	/// Pixels per point on the monitor at `(x, y)`.
	fn scale_at(x: i32, y: i32) -> f64 {
		// SAFETY: Monitor handles are opaque and validated by the API; the
		// DPI outputs are stack integers.
		unsafe {
			let monitor = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST);
			let (mut dx, mut dy) = (96, 96);
			if monitor.is_null() || GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) < 0
			{
				1.0
			} else {
				f64::from(dx) / 96.0
			}
		}
	}

	/// A top-down 32bpp DIB of `width` by `height` pixels selected into the DC.
	fn resize(&mut self, (width, height): (u32, u32)) -> CoreResult<()> {
		if self.size == (width, height) && !self.bitmap.is_null() {
			return Ok(());
		}
		let info = BITMAPINFO {
			bmiHeader: BITMAPINFOHEADER {
				biSize: size_of::<BITMAPINFOHEADER>() as u32,
				biWidth: width as i32,
				biHeight: -(height as i32),
				biPlanes: 1,
				biBitCount: 32,
				biCompression: BI_RGB,
				..Default::default()
			},
			..Default::default()
		};
		// SAFETY: The DC is ours; the previous bitmap is deselected before it
		// is deleted, and the new one stays selected until replaced or dropped.
		unsafe {
			let mut bits = null_mut();
			let bitmap = CreateDIBSection(self.dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
			if bitmap.is_null() || bits.is_null() {
				return Err(fail("create its bitmap"));
			}
			let old = SelectObject(self.dc, bitmap);
			if self.bitmap.is_null() {
				self.old = old;
			} else {
				DeleteObject(self.bitmap);
			}
			self.bitmap = bitmap;
			self.bits = bits;
		}
		self.size = (width, height);
		self.sprite.invalidate();
		Ok(())
	}
}

impl Surface for Overlay {
	fn input_scale(&self, frame: &Frame) -> f64 {
		Self::scale_at(frame.x.round() as i32, frame.y.round() as i32)
	}

	fn show(
		&mut self,
		frame: &Frame,
		marks: &Marks,
		appearance: Appearance,
		_: Scope,
		_: bool,
	) -> CoreResult<()> {
		let (x, y) = (frame.x.round() as i32, frame.y.round() as i32);
		let scale = marks.input_scale;
		let layout = sprite::Layout::new(marks.extent(), scale);
		self.resize((layout.width, layout.height))?;
		// Opacity goes to SourceConstantAlpha, not into the pixels.
		if self
			.sprite
			.render(&Frame { opacity: 1.0, ..*frame }, marks, scale, appearance)
		{
			// SAFETY: The DIB holds exactly width × height BGRA pixels, as
			// rendered for this layout.
			unsafe {
				std::ptr::copy_nonoverlapping(
					self.sprite.pixels.as_ptr(),
					self.bits.cast::<u8>(),
					self.sprite.pixels.len(),
				);
			}
		}
		let (left, top) = layout.hotspot(scale);
		let blend = BLENDFUNCTION {
			BlendOp:             AC_SRC_OVER as u8,
			BlendFlags:          0,
			SourceConstantAlpha: (frame.opacity.clamp(0.0, 1.0) * 255.0).round() as u8,
			AlphaFormat:         AC_SRC_ALPHA as u8,
		};
		// SAFETY: Window and DC are ours, on this thread; the bitmap is selected.
		unsafe {
			if UpdateLayeredWindow(
				self.hwnd,
				null_mut(),
				&POINT { x: x - left, y: y - top },
				&SIZE { cx: self.size.0 as i32, cy: self.size.1 as i32 },
				self.dc,
				&POINT { x: 0, y: 0 },
				0,
				&blend,
				ULW_ALPHA,
			) == 0
			{
				return Err(fail("draw"));
			}
			// Stay above windows raised since, without activating.
			SetWindowPos(
				self.hwnd,
				HWND_TOPMOST,
				0,
				0,
				0,
				0,
				SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
			);
		}
		self.visible = true;
		Ok(())
	}

	fn hide(&mut self) -> CoreResult<()> {
		// SAFETY: Our window, on its own thread.
		unsafe {
			ShowWindow(self.hwnd, SW_HIDE);
		}
		self.visible = false;
		Ok(())
	}

	fn reduced_motion(&self) -> bool {
		self.reduced
	}

	fn capture_excluded(&self) -> bool {
		self.excluded
	}

	fn window(&self) -> Option<u32> {
		// Only the low 32 bits of an HWND are significant, even on Win64.
		Some(self.hwnd.expose_provenance() as u32)
	}

	fn pump(&mut self) {
		// SAFETY: Drains only this thread's queue; the window never takes
		// input, so only paint and system messages arrive.
		unsafe {
			let mut msg = MSG::default();
			while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
				TranslateMessage(&msg);
				DispatchMessageW(&msg);
			}
		}
	}
}

impl Drop for Overlay {
	fn drop(&mut self) {
		// SAFETY: Destroyed on the thread that created them; the original
		// selection is restored before the bitmap is deleted.
		unsafe {
			if !self.bitmap.is_null() {
				SelectObject(self.dc, self.old);
				DeleteObject(self.bitmap);
			}
			DeleteDC(self.dc);
			DestroyWindow(self.hwnd);
		}
	}
}

#[cfg(test)]
mod tests {
	use std::sync::{Arc, mpsc};

	use super::{
		super::{AgentCursor, Command, capture_exclusions},
		*,
	};

	#[test]
	fn only_the_registered_cursor_is_exempt_from_cover_checks() {
		let (opened, id) = mpsc::sync_channel(1);
		let mut cursor = AgentCursor::with_opener(
			true,
			Arc::new(move || {
				let surface = open()?;
				opened.send(surface.window().unwrap()).unwrap();
				Ok(surface)
			}),
			Arc::default(),
		);
		// Wait for registration without showing anything on the desktop.
		let (reply, ready) = mpsc::sync_channel(1);
		cursor.send(true, Command::Conceal(reply));
		ready.recv().unwrap();
		let id = id.recv().unwrap();
		let hwnd = |id: u32| std::ptr::with_exposed_provenance_mut(id as usize);
		assert!(owns_window(hwnd(id)));
		// Same title, styles and process, but not a session cursor.
		let other = open().unwrap();
		assert!(!owns_window(hwnd(other.window().unwrap())));
		drop(cursor);
		assert!(!capture_exclusions().contains(&id));
	}
}
