use super::*;
use crate::desktop::{
	gesture::{Edge, Point, Resource, Route as GestureRoute},
	keys::{PadKey, PhysicalKey},
	macos::{permission, session},
};

struct Quartz {
	window:  DesktopWindow,
	pid:     libc::pid_t,
	wid:     u32,
	started: u64,
	motion:  [u32; 5],
	source:  CFRetained<CGEventSource>,
}

#[allow(
	clippy::non_send_fields_in_send_ty,
	reason = "the CF event source is only moved across threads; use is serialized by Journal's \
	          mutex"
)]
// SAFETY: CGEventSource is an immutable reference-counted CF object (as
// in MacInput) whose retain/release is atomic; Journal's mutex serializes its
// use and the release monitor's, so it is only ever moved between threads,
// never used from two at once (Quartz is not Sync).
unsafe impl Send for Quartz {}

fn physical_motion() -> [u32; 5] {
	[
		CGEventType::MouseMoved,
		CGEventType::LeftMouseDragged,
		CGEventType::RightMouseDragged,
		CGEventType::OtherMouseDragged,
		CGEventType::ScrollWheel,
	]
	.map(|t| skylight::hid_counter(t.0))
}

impl MacInput {
	pub(in crate::desktop::macos) fn gesture_route(
		&self,
		window: &DesktopWindow,
	) -> CoreResult<Box<dyn GestureRoute>> {
		let (pid, wid) = window_identity(window)?;
		if process::remote_screen(pid).is_some()
			|| !matches!(ax::window_content(pid, window), ax::WindowContent::Own)
		{
			return Err(DesktopError::unsupported(
				"gesture requires a locally owned window input surface, not a remote viewer or view \
				 service",
			));
		}
		let started = process::started(pid)
			.ok_or_else(|| DesktopError::invalid_target("cannot pin gesture process identity"))?;
		let route = Quartz {
			window: window.clone(),
			pid,
			wid,
			started,
			motion: physical_motion(),
			source: self.source.clone(),
		};
		route.verify()?;
		Ok(Box::new(route))
	}
}
impl Quartz {
	fn owner(&self) -> CoreResult<()> {
		if process::started(self.pid) == Some(self.started)
			&& capture::window_owner_pid(self.wid) == Some(self.pid)
		{
			Ok(())
		} else {
			Err(DesktopError::invalid_target("original gesture window or owner is gone"))
		}
	}
}
impl GestureRoute for Quartz {
	fn verify(&self) -> CoreResult<()> {
		self.owner()?;
		let frame = capture::window_frame(self.wid)
			.ok_or_else(|| DesktopError::invalid_target("cannot verify gesture window frame"))?;
		let w = &self.window;
		if (
			frame.origin.x.round() as i32,
			frame.origin.y.round() as i32,
			frame.size.width.round() as u32,
			frame.size.height.round() as u32,
		) != (w.x, w.y, w.width, w.height)
		{
			return Err(DesktopError::invalid_coordinate_frame("gesture window moved or resized"));
		}
		let screen = session::screen_state(&crate::desktop::types::DisplaySelector::Active);
		if screen.locked || screen.display_asleep {
			return Err(DesktopError::window_unavailable("gesture screen locked or asleep"));
		}
		if !permission::post_events() || !ax::is_trusted() {
			return Err(permission::denied("Accessibility"));
		}
		if !permission::listen_events() || session::secure_input().0 {
			return Err(DesktopError::permission_denied(
				"window gesture requires visible physical input; secure input or monitoring denial",
			));
		}
		if skylight::input_held() || self.motion != physical_motion() {
			return Err(DesktopError::user_intervened(
				"physical input intervened; stopping window gesture",
			));
		}
		skylight::require_front_window(self.pid, self.wid)
	}

	fn key(&self, key: PhysicalKey) -> CoreResult<u32> {
		let code = match key {
			PhysicalKey::Side(KeyName::Ctrl, right) => {
				if right {
					62
				} else {
					59
				}
			},
			PhysicalKey::Side(KeyName::Shift, right) => {
				if right {
					60
				} else {
					56
				}
			},
			PhysicalKey::Side(KeyName::Alt, right) => {
				if right {
					61
				} else {
					58
				}
			},
			PhysicalKey::Side(KeyName::Meta, right) => {
				if right {
					54
				} else {
					55
				}
			},
			PhysicalKey::Side(..) => return Err(DesktopError::invalid_key("not a modifier")),
			PhysicalKey::Pad(key) => match key {
				PadKey::Digit(d) => *[82, 83, 84, 85, 86, 87, 88, 89, 91, 92]
					.get(usize::from(d))
					.ok_or_else(|| DesktopError::invalid_key("not a keypad digit"))?,
				PadKey::Enter => 76,
				PadKey::Add => 69,
				PadKey::Subtract => 78,
				PadKey::Multiply => 67,
				PadKey::Divide => 75,
				PadKey::Decimal => 65,
				PadKey::Equal => 81,
			},
			PhysicalKey::Standard(KeyName::Char(c)) => Keymap::current()?
				.and_then(|m| m.stroke(c))
				.filter(|s| !s.shift && !s.option && !is_keypad(s.code))
				.map(|s| s.code)
				.ok_or_else(|| {
					DesktopError::invalid_key(
						"character has no unmodified physical key on this keyboard layout",
					)
				})?,
			PhysicalKey::Standard(
				KeyName::F21
				| KeyName::F22
				| KeyName::F23
				| KeyName::F24
				| KeyName::PrintScreen
				| KeyName::NumLock,
			) => {
				return Err(DesktopError::invalid_key(
					"Quartz has no distinct physical key for this name",
				));
			},
			PhysicalKey::Standard(k) => key_code(k)?,
		};
		Ok(u32::from(code))
	}

	fn emit(
		&mut self,
		edge: Edge,
		(x, y): Point,
		held: &[Resource],
		cleanup: bool,
		submit: &mut dyn FnMut() -> CoreResult<()>,
	) -> CoreResult<()> {
		self.owner()?;
		let mut mods = BareModifiers::default();
		let mut flags = 0;
		for r in held {
			if let Resource::Key(code) = r {
				flags = mods.flags(*code as u16, true, flags);
			}
		}
		match edge {
			Edge::Down(Resource::Key(code)) | Edge::Up(Resource::Key(code)) => {
				if ax::focused_window_id(self.pid) != Some(self.wid) {
					return Err(DesktopError::invalid_target(
						"original window no longer owns application's keyboard route",
					));
				}
				let down = matches!(edge, Edge::Down(_));
				let code = code as u16;
				let flags = mods.flags(code, down, flags)
					| if is_keypad(code) {
						CGEventFlags::MaskNumericPad.bits()
					} else {
						0
					};
				post_code(
					&self.source,
					code,
					down,
					CGEventFlags::from_bits_retain(flags),
					&mut |event| {
						skylight::set_fields(event, &[
							(FIELD_TARGET_PID, i64::from(self.pid)),
							(FIELD_WINDOW_NUMBER, i64::from(self.wid)),
						])?;
						if !cleanup {
							self.verify()?;
						}
						submit()?;
						skylight::post_keyboard(self.pid, event)
					},
				)
			},
			_ => {
				if !cleanup {
					let hit = ax::point_owner(x, y).map(|(o, _)| (o.pid, o.window));
					if hit != Some((self.pid, Some(self.wid))) {
						return Err(DesktopError::invalid_target(
							"gesture point is not on its observed window",
						));
					}
				}
				if let Edge::Scroll(distance) = edge {
					self.verify()?;
					submit()?;
					return post_background_wheel(
						&self.source,
						self.pid,
						self.wid,
						&self.window,
						x,
						y,
						(0, -distance),
					);
				}
				let button = match edge {
					Edge::Down(Resource::Button(b)) | Edge::Up(Resource::Button(b)) => Some(b),
					_ => held.iter().rev().find_map(|r| {
						if let Resource::Button(b) = r {
							Some(*b)
						} else {
							None
						}
					}),
				};
				let (btn, down, up, drag, number) = button_types(button.unwrap_or_default());
				let kind = match edge {
					Edge::Down(_) => down,
					Edge::Up(_) => up,
					_ if button.is_some() => drag,
					_ => CGEventType::MouseMoved,
				};
				if let Edge::Down(Resource::Button(b)) = edge {
					let event =
						PointerEvent::Hold { x, y, button: b, keys: vec![], duration: Duration::ZERO };
					background_guard(&self.window, self.pid, &event)?;
					if b == MouseButton::Left && flags & CGEventFlags::MaskControl.bits() != 0 {
						return Err(DesktopError::background_unavailable(
							"control-click could open a context menu",
						));
					}
					let pressed = left_press(&event)
						.and_then(|(x, y)| ax::drag_control::pressed_at(self.pid, x, y));
					refuse_drag_source(&self.window, &event, |_, _| {
						pressed.as_ref().and_then(|p| p.role())
					})?;
				}
				let event = mouse_event(&self.source, kind, CGPoint::new(x, y), btn)?;
				CGEvent::set_flags(Some(&event), CGEventFlags::from_bits_retain(flags));
				route_window_pointer(
					self.pid,
					self.wid,
					&self.window,
					&event,
					x,
					y,
					i64::from(button.is_some()),
					number,
				)?;
				if !cleanup {
					self.verify()?;
				}
				submit()?;
				skylight::post_routed(self.pid, &event)
			},
		}
	}
}
