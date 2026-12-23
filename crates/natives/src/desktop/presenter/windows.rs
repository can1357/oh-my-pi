use std::{
	ffi::c_void,
	mem::size_of,
	ptr::{null, null_mut},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use windows_sys::{
	Win32::{
		Foundation::{HWND, POINT, RECT, SIZE},
		Graphics::{
			Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
			Gdi::*,
		},
		System::StationsAndDesktops::{
			CloseDesktop, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
		},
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

use super::{
	Anchor, CoreResult, DesktopError, Exclusion, Frame, Rect,
	ui_thread::{UiThread, bgra},
};

pub(super) fn available(_: Option<&str>) -> bool {
	default_input_desktop()
}
fn changed() -> DesktopError {
	DesktopError::window_unavailable("annotation target, display, owner or foreground changed")
}
fn fail(what: &str) -> DesktopError {
	DesktopError::window_unavailable(format!("cannot {what}: {}", std::io::Error::last_os_error()))
}
fn default_input_desktop() -> bool {
	// SAFETY: Read-only handle, closed on every successful open.
	// GetUserObjectInformationW writes at most the supplied byte length to the
	// writable stack buffer.
	unsafe {
		let desk = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
		if desk.is_null() {
			return false;
		}
		let mut name = [0u16; 64];
		let mut bytes = 0;
		let ok = GetUserObjectInformationW(
			desk,
			UOI_NAME,
			name.as_mut_ptr().cast(),
			size_of::<[u16; 64]>() as u32,
			&mut bytes,
		) != 0;
		CloseDesktop(desk);
		ok && name[..8] == [68, 101, 102, 97, 117, 108, 116, 0]
	}
}
fn rect(r: RECT) -> Option<Rect> {
	Some(Rect {
		x:      r.left,
		y:      r.top,
		width:  u32::try_from(i64::from(r.right) - i64::from(r.left)).ok()?,
		height: u32::try_from(i64::from(r.bottom) - i64::from(r.top)).ok()?,
	})
}
fn overlaps(r: RECT, b: Rect) -> bool {
	r.right > b.x
		&& r.bottom > b.y
		&& i64::from(r.left) < i64::from(b.x) + i64::from(b.width)
		&& i64::from(r.top) < i64::from(b.y) + i64::from(b.height)
}
fn current(a: Anchor, overlay: HWND) -> bool {
	if !default_input_desktop() {
		return false;
	}
	// SAFETY: Monitor/window IDs are opaque handles, validated by the APIs;
	// output structs/attributes have the precise sizes passed to Win32.
	unsafe {
		let monitor = MonitorFromPoint(POINT { x: a.bounds.x, y: a.bounds.y }, MONITOR_DEFAULTTONULL);
		let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
		let (mut dx, mut dy) = (0, 0);
		if monitor.is_null()
			|| monitor as usize as u32 != a.display
			|| GetMonitorInfoW(monitor, &mut info) == 0
			|| rect(info.rcMonitor) != Some(a.display_bounds)
			|| GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) < 0
			|| (f64::from(dx) / 96. - a.scale).abs() > 1e-5
		{
			return false;
		}
		if !overlay.is_null() {
			let mut r = RECT::default();
			if GetForegroundWindow() == overlay
				|| IsWindowVisible(overlay) == 0
				|| GetWindowRect(overlay, &mut r) == 0
				|| rect(r) != Some(a.bounds)
			{
				return false;
			}
		}
		let Some((id, owner, full)) = a.window else {
			return true;
		};
		let hwnd = std::ptr::with_exposed_provenance_mut::<c_void>(id as usize);
		let mut pid = 0;
		let mut r = RECT::default();
		if GetForegroundWindow() != hwnd
			|| IsWindowVisible(hwnd) == 0
			|| IsIconic(hwnd) != 0
			|| GetWindowThreadProcessId(hwnd, &mut pid) == 0
			|| pid != owner
			|| DwmGetWindowAttribute(
				hwnd,
				DWMWA_EXTENDED_FRAME_BOUNDS as u32,
				(&raw mut r).cast(),
				size_of::<RECT>() as u32,
			) < 0
			|| rect(r) != Some(full)
		{
			return false;
		}
		let mut seen = overlay.is_null();
		let mut above = GetTopWindow(null_mut());
		for _ in 0..4096 {
			if above == hwnd {
				return seen;
			}
			if above.is_null() {
				return false;
			}
			if above == overlay {
				seen = true;
			} else if IsWindowVisible(above) != 0 && IsIconic(above) == 0 {
				let mut cloak = 0u32;
				let hidden = DwmGetWindowAttribute(
					above,
					DWMWA_CLOAKED as u32,
					(&raw mut cloak).cast(),
					size_of::<u32>() as u32,
				) >= 0
					&& cloak != 0;
				if !hidden
					&& (GetWindowRect(above, &mut r) == 0 || overlaps(r, a.bounds))
					&& !crate::desktop::cursor::owns_window(above)
				{
					return false;
				}
			}
			above = GetWindow(above, GW_HWNDNEXT);
		}
		false
	}
}

/// The layered window's retained, premultiplied BGRA surface. Damage is
/// written into it and only the dirty rectangle is recomposed.
struct Surface {
	dc:     HDC,
	bitmap: HBITMAP,
	old:    HGDIOBJ,
	bits:   *mut u8,
	width:  u32,
	height: u32,
}
impl Surface {
	fn new(width: u32, height: u32) -> CoreResult<Self> {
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
		// SAFETY: A zero-initialized top-down 32bpp DIB of exactly the raster
		// size, selected into its own memory DC until Drop restores and frees.
		unsafe {
			let dc = CreateCompatibleDC(null_mut());
			if dc.is_null() {
				return Err(fail("create annotation DC"));
			}
			let mut data = null_mut();
			let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut data, null_mut(), 0);
			if bitmap.is_null() || data.is_null() {
				let error = fail("create annotation bitmap");
				if !bitmap.is_null() {
					DeleteObject(bitmap);
				}
				DeleteDC(dc);
				return Err(error);
			}
			let old = SelectObject(dc, bitmap);
			if old.is_null() || old as isize == -1 {
				let error = fail("select annotation bitmap");
				DeleteObject(bitmap);
				DeleteDC(dc);
				return Err(error);
			}
			Ok(Self { dc, bitmap, old, bits: data.cast(), width, height })
		}
	}

	/// Recompose `dirty` (raster pixels); `at` also places the window.
	fn present(&self, hwnd: HWND, at: Option<POINT>, dirty: RECT) -> CoreResult<()> {
		let blend = BLENDFUNCTION {
			BlendOp:             AC_SRC_OVER as u8,
			BlendFlags:          0,
			SourceConstantAlpha: 255,
			AlphaFormat:         AC_SRC_ALPHA as u8,
		};
		let size = SIZE { cx: self.width as i32, cy: self.height as i32 };
		let origin = POINT { x: 0, y: 0 };
		let info = UPDATELAYEREDWINDOWINFO {
			cbSize:   size_of::<UPDATELAYEREDWINDOWINFO>() as u32,
			hdcDst:   null_mut(),
			pptDst:   at.as_ref().map_or(null(), std::ptr::from_ref),
			psize:    &size,
			hdcSrc:   self.dc,
			pptSrc:   &origin,
			crKey:    0,
			pblend:   &blend,
			dwFlags:  ULW_ALPHA,
			prcDirty: &dirty,
		};
		// SAFETY: Every pointer in `info` outlives the call; the DC holds the
		// selected DIB.
		if unsafe { UpdateLayeredWindowIndirect(hwnd, &info) } == 0 {
			return Err(fail("upload annotation surface"));
		}
		Ok(())
	}

	/// Copy damage into the DIB; returns the dirty union, or `None` when a
	/// patch does not fit the raster.
	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "writes the DIB memory this surface owns, through its raw pointer"
	)]
	fn write(&mut self, frame: Frame) -> Option<RECT> {
		let mut dirty: Option<RECT> = None;
		for mut patch in frame.patches {
			let r = patch.rect;
			if u64::from(r.x) + u64::from(r.width) > u64::from(self.width)
				|| u64::from(r.y) + u64::from(r.height) > u64::from(self.height)
				|| patch.pixels.len() != r.width as usize * r.height as usize * 4
			{
				return None;
			}
			bgra(&mut patch.pixels);
			let row = r.width as usize * 4;
			for (i, line) in patch.pixels.chunks_exact(row).enumerate() {
				let at = ((r.y as usize + i) * self.width as usize + r.x as usize) * 4;
				// SAFETY: The row lies inside the DIB, checked against its size.
				unsafe {
					std::ptr::copy_nonoverlapping(line.as_ptr(), self.bits.add(at), row);
				}
			}
			let rect = RECT {
				left:   r.x as i32,
				top:    r.y as i32,
				right:  (r.x + r.width) as i32,
				bottom: (r.y + r.height) as i32,
			};
			dirty = Some(dirty.map_or(rect, |d| RECT {
				left:   d.left.min(rect.left),
				top:    d.top.min(rect.top),
				right:  d.right.max(rect.right),
				bottom: d.bottom.max(rect.bottom),
			}));
		}
		dirty
	}
}
impl Drop for Surface {
	fn drop(&mut self) {
		// SAFETY: Restore the DC's original bitmap before freeing both, once.
		unsafe {
			SelectObject(self.dc, self.old);
			DeleteObject(self.bitmap);
			DeleteDC(self.dc);
		}
	}
}

// Field order: the window is destroyed (in Drop) before its surface.
struct Shown {
	hwnd:    HWND,
	anchor:  Anchor,
	surface: Surface,
}
impl Drop for Shown {
	fn drop(&mut self) {
		// SAFETY: Created, pumped and destroyed on the same UI thread.
		unsafe {
			DestroyWindow(self.hwnd);
		}
	}
}

pub(super) const fn raster(a: &Anchor) -> (u32, u32) {
	(a.bounds.width, a.bounds.height)
}

pub(super) struct Native {
	ui:       UiThread,
	excluded: bool,
}
impl Native {
	pub(super) fn open(
		a: Anchor,
		(width, height): (u32, u32),
		_: Option<&str>,
		_: &std::fs::File,
	) -> CoreResult<Self> {
		let excluded = Arc::new(AtomicBool::new(false));
		let affinity = excluded.clone();
		UiThread::start(
			move || {
				// SAFETY: DPI awareness is confined to this dedicated thread. No
				// foreground activation, focus, keyboard hook or input attachment.
				unsafe {
					if SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_null()
					{
						return Err(fail("set presenter thread DPI awareness"));
					}
					let surface = Surface::new(width, height)?;
					if !current(a, null_mut()) {
						return Err(changed());
					}
					let hwnd = CreateWindowExW(
						WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
						w!("STATIC"),
						w!("Pi annotation"),
						WS_POPUP | WS_DISABLED,
						a.bounds.x,
						a.bounds.y,
						a.bounds.width as i32,
						a.bounds.height as i32,
						null_mut(),
						null_mut(),
						null_mut(),
						null(),
					);
					if hwnd.is_null() {
						return Err(fail("create annotation window"));
					}
					let shown = Shown { hwnd, anchor: a, surface };
					shown
						.surface
						.present(hwnd, Some(POINT { x: a.bounds.x, y: a.bounds.y }), RECT {
							left:   0,
							top:    0,
							right:  width as i32,
							bottom: height as i32,
						})?;
					// Display captures may run beside the overlay only if the
					// system hides it from every capture API.
					affinity.store(
						SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) != 0,
						Ordering::Release,
					);
					if !current(a, null_mut()) {
						return Err(changed());
					}
					let after = if let Some((id, ..)) = a.window {
						let prev =
							GetWindow(std::ptr::with_exposed_provenance_mut(id as usize), GW_HWNDPREV);
						if prev == hwnd {
							GetWindow(hwnd, GW_HWNDPREV)
						} else {
							prev
						}
					} else {
						HWND_TOPMOST
					};
					if SetWindowPos(
						hwnd,
						after,
						0,
						0,
						0,
						0,
						SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
					) == 0
						|| !current(a, hwnd)
					{
						return Err(changed());
					}
					Ok(shown)
				}
			},
			|s| {
				// SAFETY: Drain only this thread's own annotation window messages.
				unsafe {
					let mut m = MSG::default();
					while PeekMessageW(&mut m, s.hwnd, 0, 0, PM_REMOVE) != 0 {
						DispatchMessageW(&m);
					}
				}
				current(s.anchor, s.hwnd)
			},
			|s, frame| {
				s.surface
					.write(frame)
					.is_some_and(|dirty| s.surface.present(s.hwnd, None, dirty).is_ok())
			},
			None,
		)
		.map(|ui| Self { ui, excluded: excluded.load(Ordering::Acquire) })
	}

	pub(super) fn active(&self) -> bool {
		self.ui.active()
	}

	pub(super) fn push(&self, frame: Frame) -> Result<(), Frame> {
		self.ui.push(frame)
	}

	pub(super) const fn exclusion(&self) -> Exclusion {
		Exclusion { by_system: self.excluded, window: None }
	}
}
