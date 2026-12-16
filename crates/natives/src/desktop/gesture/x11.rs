use super::*;
use crate::desktop::{
	gesture::{Edge, Point, Resource, Route},
	keys::{PadKey, PhysicalKey},
	types::DesktopWindow,
};

struct Directed {
	input:    X11Input,
	window:   Window,
	focus:    Window,
	pid:      u32,
	baseline: u64,
	pointer:  (i16, i16),
	geometry: (i32, i32, u32, u32),
	buttons:  [Option<Window>; 3],
}

impl X11Input {
	pub(in crate::desktop::linux::x11) fn gesture_route(
		&self,
		w: &DesktopWindow,
	) -> CoreResult<Box<dyn Route>> {
		if std::env::var_os("WAYLAND_DISPLAY").is_some()
			|| std::env::var("XDG_SESSION_TYPE").is_ok_and(|s| s.eq_ignore_ascii_case("wayland"))
		{
			return Err(DesktopError::unsupported(
				"Xwayland cannot observe compositor-wide physical intervention",
			));
		}
		let window = parse_window(&w.id)?;
		if self.drops_synthetic_input(window) {
			return Err(DesktopError::background_unavailable(
				"this toolkit filters window-addressed XSendEvent; no global fallback",
			));
		}
		let focus = self
			.wm()
			.input_focus()
			.map(|(id, _)| id)
			.ok_or_else(|| DesktopError::invalid_target("cannot establish X11 keyboard focus"))?;
		let pid = w
			.pid
			.ok_or_else(|| DesktopError::invalid_target("cannot pin X11 window owner"))?;
		let mut input = Self::new(Arc::clone(&self.conn), self.root, self.display.clone())?;
		let activity = input.watch_user()?;
		activity.sync()?;
		let baseline = activity.presses();
		let pointer = input
			.core_pointer()
			.ok_or_else(|| DesktopError::invalid_target("cannot monitor X11 physical pointer"))?;
		let route = Directed {
			input,
			window,
			focus,
			pid,
			baseline,
			pointer,
			geometry: (w.x, w.y, w.width, w.height),
			buttons: [None; 3],
		};
		route.verify()?;
		Ok(Box::new(route))
	}
}
impl Directed {
	fn original(&self, child: Window) -> CoreResult<()> {
		let wm = self.input.wm();
		if wm.owning_pid(self.window) != Some(self.pid)
			|| !wm.is_within(child, self.window)
			|| wm.owning_pid(child) != Some(self.pid)
		{
			return Err(DesktopError::invalid_target("original X11 gesture recipient is gone"));
		}
		Ok(())
	}

	fn child_at(&self, x: i16, y: i16) -> CoreResult<Window> {
		let mut child = self.window;
		for _ in 0..64 {
			let next = self
				.input
				.conn
				.translate_coordinates(self.input.root, child, x, y)
				.map_err(input_failed)?
				.reply()
				.map_err(input_failed)?
				.child;
			if next == 0 {
				self.original(child)?;
				return Ok(child);
			}
			child = next;
		}
		Err(DesktopError::invalid_target("X11 gesture point ancestry is too deep"))
	}
}
impl Route for Directed {
	fn verify(&self) -> CoreResult<()> {
		self.original(self.focus)?;
		let geom = self
			.input
			.conn
			.get_geometry(self.window)
			.map_err(input_failed)?;
		let origin = self
			.input
			.conn
			.translate_coordinates(self.window, self.input.root, 0, 0)
			.map_err(input_failed)?;
		let geom = geom.reply().map_err(input_failed)?;
		let origin = origin.reply().map_err(input_failed)?;
		if (
			i32::from(origin.dst_x),
			i32::from(origin.dst_y),
			u32::from(geom.width),
			u32::from(geom.height),
		) != self.geometry
		{
			return Err(DesktopError::invalid_coordinate_frame("X11 gesture window moved or resized"));
		}
		let wm = self.input.wm();
		if wm.input_focus().map(|(id, _)| id) != Some(self.focus)
			|| wm.active_window().is_some_and(|id| id != self.window)
			|| wm.grab_popup_of(self.pid).is_some()
		{
			return Err(DesktopError::invalid_target(
				"exact X11 window focus changed or popup took input",
			));
		}
		if self.input.core_pointer() != Some(self.pointer) {
			return Err(DesktopError::user_intervened("physical pointer moved during gesture"));
		}
		self
			.input
			.activity
			.as_ref()
			.expect("monitored route")
			.check_admission(self.baseline)
	}

	fn key(&self, key: PhysicalKey) -> CoreResult<u32> {
		let sym = match key {
			PhysicalKey::Standard(k) => keymap::keysym_for_key(k),
			PhysicalKey::Side(KeyName::Shift, r) => 0xffe1 + u32::from(r),
			PhysicalKey::Side(KeyName::Ctrl, r) => 0xffe3 + u32::from(r),
			PhysicalKey::Side(KeyName::Alt, r) => 0xffe9 + u32::from(r),
			PhysicalKey::Side(KeyName::Meta, r) => 0xffeb + u32::from(r),
			PhysicalKey::Side(..) => return Err(DesktopError::invalid_key("not a modifier")),
			PhysicalKey::Pad(k) => match k {
				PadKey::Digit(d) => 0xffb0 + u32::from(d),
				PadKey::Enter => 0xff8d,
				PadKey::Add => 0xffab,
				PadKey::Subtract => 0xffad,
				PadKey::Multiply => 0xffaa,
				PadKey::Divide => 0xffaf,
				PadKey::Decimal => 0xffae,
				PadKey::Equal => 0xffbd,
			},
		};
		self
			.input
			.keymap
			.lookup(sym)
			.filter(|(_, shift)| !shift || matches!(key, PhysicalKey::Pad(_)))
			.map(|(code, _)| u32::from(code))
			.ok_or_else(|| DesktopError::invalid_key("physical key not found on X11 layout"))
	}

	fn emit(
		&mut self,
		edge: Edge,
		(x, y): Point,
		held: &[Resource],
		cleanup: bool,
		submit: &mut dyn FnMut() -> CoreResult<()>,
	) -> CoreResult<()> {
		let mut state = KeyButMask::default();
		for r in held {
			state |= match *r {
				Resource::Key(c) => KeyButMask::from(self.input.keymap.modifier_mask(c as u8)),
				Resource::Button(b) => button_mask(button_detail(b)).unwrap_or_default(),
			};
		}
		if let Edge::Down(Resource::Key(c)) | Edge::Up(Resource::Key(c)) = edge {
			self.original(self.focus)?;
			if !cleanup {
				self.verify()?;
			}
			submit()?;
			return self
				.input
				.send_key(self.focus, c as u8, matches!(edge, Edge::Down(_)), state);
		}
		let (rx, ry) = validate_xtest_point(x, y)?;
		let existing = match edge {
			Edge::Up(Resource::Button(b)) => self.buttons[usize::from(button_detail(b) - 1)],
			_ => self.buttons.iter().flatten().next().copied(),
		};
		if !cleanup {
			self
				.input
				.wm()
				.check_pointer_target(self.window, rx, ry, false)?;
		}
		let child = match existing {
			Some(child) => child,
			None if cleanup => return Err(DesktopError::invalid_target("held X11 recipient is gone")),
			None => self.child_at(rx, ry)?,
		};
		self.original(child)?;
		let (_, _, cx, cy) = self.input.coordinates(child, x, y)?;
		if !cleanup {
			self.verify()?;
		}
		submit()?;
		match edge {
			Edge::Motion => self.input.send_motion(child, rx, ry, cx, cy, state),
			Edge::Down(Resource::Button(b)) | Edge::Up(Resource::Button(b)) => {
				let detail = button_detail(b);
				let down = matches!(edge, Edge::Down(_));
				self.buttons[usize::from(detail - 1)] = down.then_some(child);
				self
					.input
					.send_button(child, detail, down, rx, ry, cx, cy, state)
			},
			Edge::Scroll(d) => {
				// X11 wheels have discrete detents, not pixel distances. Send a
				// bounded page estimate and recheck before every additional wheel
				// press.
				let count = d.unsigned_abs().div_ceil(100).clamp(1, 64);
				let detail = if d > 0 { 5 } else { 4 };
				for _ in 0..count {
					self.verify()?;
					self.original(child)?;
					control::check()?;
					let press = self
						.input
						.send_button(child, detail, true, rx, ry, cx, cy, state);
					let release = control::cleanup(|| {
						self
							.input
							.send_button(child, detail, false, rx, ry, cx, cy, state)
					});
					press.and(release)?;
				}
				Ok(())
			},
			_ => unreachable!("keyboard already handled"),
		}
	}
}
