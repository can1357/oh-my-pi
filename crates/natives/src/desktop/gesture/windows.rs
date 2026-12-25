// Included in win32::input::background to share its UIPI, toolkit, layout
// and DPI rules. Nothing in this route activates a window or uses SendInput.
use windows_sys::Win32::{
	Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT},
	System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
	UI::WindowsAndMessaging::{GetForegroundWindow, WindowFromPoint},
};

use crate::desktop::{
	backend::wheel_notches,
	gesture::{Edge, Point, Resource, Route as GestureRoute},
	keys::{PadKey, PhysicalKey},
	types::DesktopWindow,
	win32::activity,
};

struct PostedGesture {
	id:      String,
	root:    HWND,
	pid:     u32,
	process: HANDLE,
	focus:   KeyEmitter,
	tick:    u32,
	buttons: [Option<HWND>; 3],
	bounds:  (i32, i32, i32, i32),
}
#[allow(
	clippy::non_send_fields_in_send_ty,
	reason = "raw Win32 handles are plain process-wide values; use is serialized by Journal's mutex"
)]
// SAFETY: HWND/HKL/HANDLE (including the ones in `focus: KeyEmitter`) are
// process-wide opaque Windows handle values, valid on any thread, with no
// borrowed storage or COM apartment affinity. Journal's mutex serializes
// access, and PostedGesture is not Sync.
unsafe impl Send for PostedGesture {}

impl Drop for PostedGesture {
	fn drop(&mut self) {
		// SAFETY: OpenProcess transferred ownership to this route.
		unsafe { CloseHandle(self.process) };
	}
}
pub(in crate::desktop::win32) fn gesture_route(
	w: &DesktopWindow,
) -> CoreResult<Box<dyn GestureRoute>> {
	let root = hwnd(&w.id)?;
	ensure_integrity(&w.id, root)?;
	let focus = KeyEmitter::focused(root)?;
	let tick = activity::last_input_tick()
		.ok_or_else(|| DesktopError::permission_denied("cannot monitor Win32 user input"))?;
	let bounds = window::frame_bounds(root)
		.map(|r| (r.left, r.top, r.right, r.bottom))
		.ok_or_else(|| DesktopError::invalid_target("cannot establish Win32 gesture frame"))?;
	let pid = w
		.pid
		.ok_or_else(|| DesktopError::invalid_target("gesture requires a verified window process"))?;
	// SAFETY: read-only synchronization handle, never used to control the
	// target.
	let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
	if process.is_null() {
		return Err(DesktopError::permission_denied("cannot retain identity of gesture process"));
	}
	let route = PostedGesture {
		id: w.id.clone(),
		root,
		pid,
		process,
		focus,
		tick,
		buttons: [None; 3],
		bounds,
	};
	route.verify()?;
	Ok(Box::new(route))
}
impl PostedGesture {
	fn original(&self, child: HWND) -> CoreResult<()> {
		// SAFETY: the route owns the process handle until drop; timeout zero only
		// polls.
		if unsafe { WaitForSingleObject(self.process, 0) } != WAIT_TIMEOUT
			|| window::process_id(self.root) != Some(self.pid)
			|| window::process_id(child) != Some(self.pid)
			|| window::root(child) != self.root
		{
			return Err(DesktopError::invalid_target("original Win32 gesture recipient is gone"));
		}
		Ok(())
	}
}
impl GestureRoute for PostedGesture {
	fn verify(&self) -> CoreResult<()> {
		self.original(self.focus.hwnd)?;
		if window::frame_bounds(self.root).map(|r| (r.left, r.top, r.right, r.bottom))
			!= Some(self.bounds)
		{
			return Err(DesktopError::invalid_coordinate_frame(
				"Win32 gesture window moved or resized",
			));
		}
		if crate::desktop::win32::session::screen_state(
			&crate::desktop::types::DisplaySelector::Active,
		)
		.locked
		{
			return Err(DesktopError::window_unavailable(
				"gesture window is on an unavailable desktop",
			));
		}
		// SAFETY: read-only foreground query.
		if unsafe { GetForegroundWindow() } != self.root
			|| window::focused_descendant(self.root) != Some(self.focus.hwnd)
		{
			return Err(DesktopError::invalid_target("exact Win32 gesture focus changed"));
		}
		if activity::last_input_tick() != Some(self.tick) || activity::input_held() {
			return Err(DesktopError::user_intervened("physical input during gesture"));
		}
		ensure_integrity(&self.id, self.root)
	}

	fn key(&self, key: PhysicalKey) -> CoreResult<u32> {
		// Posted modifier messages do not change GetKeyState in the recipient;
		// distinguish sides in parsing but never silently claim they are held.
		match key {
			PhysicalKey::Side(..) => Err(DesktopError::background_unavailable(
				"posted Windows input cannot hold physical modifiers",
			)),
			PhysicalKey::Standard(k) => {
				ensure_unmodified(self.focus.hwnd, self.focus.layout, [k])?;
				Ok(u32::from(virtual_key(k, self.focus.layout)?.0))
			},
			PhysicalKey::Pad(k) => Ok(match k {
				PadKey::Digit(d) => 0x60 + u32::from(d),
				PadKey::Enter => 0x1000d,
				PadKey::Add => 0x6b,
				PadKey::Subtract => 0x6d,
				PadKey::Multiply => 0x6a,
				PadKey::Divide => 0x6f,
				PadKey::Decimal => 0x6e,
				PadKey::Equal => {
					return Err(DesktopError::invalid_key("no portable Win32 VK for keypad equals"));
				},
			}),
		}
	}

	fn emit(
		&mut self,
		edge: Edge,
		(x, y): Point,
		held: &[Resource],
		cleanup: bool,
		submit: &mut dyn FnMut() -> CoreResult<()>,
	) -> CoreResult<()> {
		if let Edge::Down(Resource::Key(code)) | Edge::Up(Resource::Key(code)) = edge {
			self.original(self.focus.hwnd)?;
			if !cleanup {
				ensure_delivery(&self.id, self.root, EventKind::Keystroke)?;
				ensure_delivery(&self.id, self.focus.hwnd, EventKind::Keystroke)?;
				self.verify()?;
			}
			submit()?;
			let vk = code as u16;
			let down = matches!(edge, Edge::Down(_));
			// Keypad Enter and Divide have the E0 scan prefix, distinct from
			// main Return and Slash; the virtual key for both Enters is VK_RETURN.
			if code == 0x1000d || code == 0x6f {
				let scan = if code == 0x1000d { 0x1c } else { 0x35 };
				let bits = 1u32 | (scan << 16) | (1 << 24) | if down { 0 } else { 3 << 30 };
				post(
					self.focus.hwnd,
					if down { WM_KEYDOWN } else { WM_KEYUP },
					vk as usize,
					bits as i32 as isize,
				)
			} else {
				self.focus.transition(vk, down)
			}
		} else {
			let point = screen_point(x, y);
			let kind = match edge {
				Edge::Scroll(_) => EventKind::MouseScroll,
				Edge::Motion if self.buttons.iter().all(Option::is_none) => EventKind::MouseMove,
				_ => EventKind::MouseDrag,
			};
			if !cleanup {
				// SAFETY: POINT is in physical screen coordinates on this DPI-aware
				// thread.
				if window::root(unsafe { WindowFromPoint(point) }) != self.root {
					return Err(DesktopError::invalid_target(
						"gesture point is covered by another window",
					));
				}
				ensure_delivery(&self.id, self.root, kind)?;
				if matches!(edge, Edge::Down(Resource::Button(_)))
					&& hit_test(self.root, point).is_none_or(|h| non_client_drag_region(h).is_some())
				{
					return Err(DesktopError::background_unavailable(
						"non-client or unresolved drag start",
					));
				}
			}
			let index = |b| match b {
				MouseButton::Left => 0,
				MouseButton::Right => 1,
				MouseButton::Middle => 2,
			};
			let existing = match edge {
				Edge::Up(Resource::Button(b)) => self.buttons[index(b)],
				_ => self.buttons.iter().flatten().next().copied(),
			};
			let child = match existing {
				Some(child) => child,
				None if cleanup => {
					return Err(DesktopError::invalid_target("original button recipient is gone"));
				},
				None => child_under(self.root, point)?.0,
			};
			self.original(child)?;
			if !cleanup {
				ensure_delivery(&self.id, child, kind)?;
			}
			let state = held.iter().fold(0, |mask, r| {
				mask
					| match r {
						Resource::Button(b) => mouse_messages(*b).3,
						_ => 0,
					}
			});
			let (msg, wp, lp) = match edge {
				Edge::Scroll(d) => {
					let amount = super::background_wheel(wheel_notches(f64::from(d)))?;
					let p = window::logical_screen_point(child, point)
						.ok_or_else(|| DesktopError::invalid_target("cannot map wheel point"))?;
					(WM_MOUSEWHEEL, wheel_wparam(-amount), packed_point(p.x, p.y)?)
				},
				Edge::Motion => (WM_MOUSEMOVE, state, client_point(child, x, y)?),
				Edge::Down(Resource::Button(b)) | Edge::Up(Resource::Button(b)) => {
					let (down, up, _, flag) = mouse_messages(b);
					let press = matches!(edge, Edge::Down(_));
					(
						if press { down } else { up },
						if press { state | flag } else { state & !flag },
						client_point(child, x, y)?,
					)
				},
				_ => unreachable!("keyboard handled above"),
			};
			if !cleanup {
				self.verify()?;
			}
			submit()?;
			match edge {
				Edge::Down(Resource::Button(b)) => self.buttons[index(b)] = Some(child),
				Edge::Up(Resource::Button(b)) => self.buttons[index(b)] = None,
				_ => (),
			}
			post(child, msg, wp, lp)
		}
	}
}
