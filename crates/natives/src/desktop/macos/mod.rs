mod ax;
mod capture;
mod clicks;
mod date;
mod input;
mod key_reroute;
mod keymap;
mod permission;
mod process;
#[allow(dead_code, reason = "shared with the input-release helper, which uses the rest")]
mod release;
mod release_guard;
mod roster;
mod route;
mod session;
mod skylight;
mod spaces;
mod window_order;

#[cfg(test)]
pub(super) use ax::application_handle;
pub(super) use ax::{ax_window_ids, has_open_window, is_standard_window, menus, viewer_subrole};
pub(super) use capture::{application_windows, has_onscreen_window, window_titles};
pub(super) use clicks::ClickJournal;
use image::RgbaImage;
#[cfg(test)]
pub(super) use input::entry_front_pinned;
pub(super) use input::pin_entry_front;
pub(super) use key_reroute::rerouted_to;
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
pub(super) use process::started as process_started;

pub(super) fn process_shows_remote_screen(pid: libc::pid_t) -> bool {
	process::remote_screen(pid).is_some()
}
pub(super) use roster::window_roster;
pub(super) use session::screen_state;
pub(super) use skylight::{FrontApp, front_app, front_pid, input_held};
pub(super) use spaces::window_on_another_space;

use self::{
	ax::MacAx,
	capture::MacCapture,
	input::{EntryFront, MacInput},
	release_guard::Presses,
};
use super::{
	ax::AxHandle,
	backend::{
		AxBackend, Backend, ClickOptions, DeliveryMode, DisplayAwakeHold, ElementDelivery,
		ElementInput, PointerEvent, locate_element_click,
	},
	control::{self, OperationToken},
	error::{CoreResult, DesktopError},
	frame::FrameGeometry,
	input_settle::InputSettle,
	keys::KeyName,
	types::{
		AxTextSelection, CaptureCaps, DesktopCapabilities, DesktopDisplay, DesktopWindow,
		DisplaySelector, ScreenState, Target,
	},
};

pub struct MacosBackend {
	capture: MacCapture,
	input:   MacInput,
	ax:      MacAx,
}

impl MacosBackend {
	pub(crate) fn new(display: DisplaySelector) -> CoreResult<Self> {
		Ok(Self {
			capture: MacCapture::new(display),
			input:   MacInput::new()?,
			ax:      MacAx::new(),
		})
	}

	fn require_input_permission() -> CoreResult<()> {
		ax::is_trusted().ok_or_else(|| permission::denied("Accessibility"))
	}
}

impl Backend for MacosBackend {
	fn gesture_route(
		&mut self,
		window: &DesktopWindow,
	) -> CoreResult<Box<dyn crate::desktop::gesture::Route>> {
		Self::require_input_permission()?;
		self.input.gesture_route(window)
	}

	fn capabilities(&mut self) -> DesktopCapabilities {
		let capture_permission = capture::capture_permission();
		let ax_trusted = ax::is_trusted();
		let display_count = if capture_permission {
			self
				.capture
				.layout()
				.map_or(0, |displays| u32::try_from(displays.len()).unwrap_or(u32::MAX))
		} else {
			0
		};
		let screen = session::screen_state(self.capture.selector());
		let (secure_input, secure_input_app) = session::secure_input();
		DesktopCapabilities {
			backend: "quartz".to_string(),
			display_server: Some("Quartz WindowServer".to_string()),
			capture: capture::capture_available() && capture_permission && display_count > 0,
			input: ax_trusted,
			ax: ax_trusted,
			background_window_input: ax_trusted && skylight::is_available(),
			takeover: skylight::takeover_available(),
			applications: super::applications::supported(),
			menus: ax_trusted,
			held_input: ax_trusted,
			spaces: spaces::supported(),
			// The Escape monitor sees no key at all while secure input holds.
			global_escape: permission::listen_events() && !secure_input,
			secure_input,
			secure_input_app,
			capture_permission: permission_label(capture_permission),
			input_permission: permission_label(permission::post_events()),
			ax_permission: permission_label(ax_trusted),
			display_count: Some(display_count),
			screen_locked: screen.locked,
			display_asleep: screen.display_asleep,
		}
	}

	fn displays(&mut self) -> CoreResult<Vec<DesktopDisplay>> {
		self.capture.displays()
	}

	fn captured_layout(&mut self) -> CoreResult<Vec<DesktopDisplay>> {
		self.capture.layout()
	}

	fn windows(&mut self) -> CoreResult<Vec<DesktopWindow>> {
		self.capture.windows()
	}

	fn canvas_window(&mut self, id: &str) -> CoreResult<DesktopWindow> {
		capture::canvas_window(id)
	}

	fn validate_canvas_presentation_window(&mut self, w: &DesktopWindow) -> CoreResult<()> {
		capture::validate_presented_window(w)
	}

	fn display_capture_excludes_overlay(&self) -> bool {
		capture::display_capture_excludes_overlay()
	}

	fn minimized_root(
		&mut self,
		id: &str,
		retained: Option<&AxHandle>,
	) -> CoreResult<Option<super::ax::WindowRoot>> {
		let Ok(wid) = id.parse::<u32>() else {
			return Ok(None);
		};
		let (pid, element) = if let Some(held) = retained {
			// A retained AX root that no longer attests this ID must not rebind to
			// a different window just because WindowServer reused its number.
			let Some(pid) = ax::retained_minimized_owner(held, wid) else {
				return Ok(None);
			};
			(pid, held.clone())
		} else if let Some(pid) =
			window_owner(id, skylight::window_owner_pid, || capture::window_owner_pid(wid))
			&& let Some(element) = ax::minimized_root(pid, wid)?
		{
			(pid, element)
		} else {
			return Ok(None);
		};
		Ok(Some(super::ax::WindowRoot {
			id: id.to_owned(),
			app: self.app_name(pid),
			state: super::ax::RootState::Minimized,
			element,
		}))
	}

	fn window_app(&mut self, id: &str) -> Option<libc::pid_t> {
		window_owner(id, skylight::window_owner_pid, || {
			self
				.capture
				.window(id)
				.ok()
				.and_then(|window| window.pid)
				.and_then(|pid| libc::pid_t::try_from(pid).ok())
				// The on-screen list omits a minimized window; its exact-ID owner is
				// the same one `minimized_root` reads, so the user-input watch
				// covers that read too.
				.or_else(|| id.parse().ok().and_then(capture::window_owner_pid))
		})
	}

	fn app_name(&mut self, pid: libc::pid_t) -> String {
		NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
			.and_then(|app| app.localizedName())
			.map_or_else(|| format!("process {pid}"), |name| name.to_string())
	}

	fn window_input(&mut self, id: &str, pid: libc::pid_t) -> libc::pid_t {
		match self
			.capture
			.window(id)
			.map(|window| ax::window_content(pid, &window))
		{
			Ok(ax::WindowContent::Remote { pid: owner, .. }) => owner,
			_ => pid,
		}
	}

	fn screen_state(&mut self, display: Option<&DisplaySelector>) -> ScreenState {
		session::screen_state(display.unwrap_or_else(|| self.capture.selector()))
	}

	fn hold_display_awake(&mut self) -> Option<DisplayAwakeHold> {
		session::hold_display_awake().map(|hold| Box::new(hold) as DisplayAwakeHold)
	}

	fn admit_takeover(&mut self) -> CoreResult<()> {
		control::intervention::admit_takeover()
	}

	fn takeover_admitted(&mut self) -> CoreResult<bool> {
		Ok(control::intervention::takeover_admitted())
	}

	fn capture(
		&mut self,
		target: &Target,
		_caps: &CaptureCaps,
		selector: Option<&DisplaySelector>,
	) -> CoreResult<(RgbaImage, FrameGeometry)> {
		self.capture.capture(target, selector)
	}

	fn window_capture_isolated(&self) -> bool {
		capture::window_capture_isolated()
	}

	fn validate_isolated_window(
		&mut self,
		window: &DesktopWindow,
		frame: &FrameGeometry,
	) -> CoreResult<()> {
		frame.validate_window(Some(window))?;
		capture::validate_isolated_window(window)
	}

	fn capture_scoped(
		&mut self,
		target: &Target,
		_caps: &CaptureCaps,
		_base: Option<&FrameGeometry>,
		owner: Option<&DesktopWindow>,
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<(RgbaImage, FrameGeometry, super::observation::Acquisition)> {
		if let Target::Window(id) = target {
			let verified = owner.filter(|w| &w.id == id).ok_or_else(|| {
				DesktopError::window_unavailable("missing verified macOS window owner")
			})?;
			return capture::sample_window(verified, check);
		}
		if let Some(DisplaySelector::Id(id)) = target.display_selector() {
			return self.capture.sample_display(&id, check);
		}
		Err(DesktopError::invalid_target(
			"scoped capture requires an exact macOS display or window ID",
		))
	}

	fn pointer(
		&mut self,
		target: &Target,
		event: PointerEvent,
		_frame: &FrameGeometry,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		release_guard::scope(pointer_presses(&event, target, mode), || {
			self
				.input
				.pointer(target, event, None, mode, EntryFront::now(), &self.capture)
		})
	}

	fn drag_selection(
		&mut self,
		target: &Target,
		event: &PointerEvent,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<Option<AxTextSelection>> {
		token.check()?;
		Self::require_input_permission()?;
		input::drag_selection(target, event, mode, &self.capture)
	}

	fn pointer_menu(
		&mut self,
		target: &Target,
		event: PointerEvent,
		path: &[String],
		_frame: &FrameGeometry,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		release_guard::scope(pointer_presses(&event, target, mode), || {
			self
				.input
				.pointer(target, event, Some(path), mode, EntryFront::now(), &self.capture)
		})
	}

	fn refuse_menu_press(&mut self, target: &Target, event: &PointerEvent) -> CoreResult<()> {
		input::refuse_menu_press(target, event, &self.capture)
	}

	fn type_text(
		&mut self,
		target: &Target,
		text: &str,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		release_guard::scope(presses(target, mode), || {
			self.input.type_text(target, text, mode, &self.capture)
		})
	}

	fn key_chord(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		release_guard::scope(presses(target, mode), || {
			self.input.key_chord(target, keys, mode, &self.capture)
		})
	}

	fn element_input(
		&mut self,
		element: &AxHandle,
		input: &ElementInput,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<ElementDelivery> {
		token.check()?;
		Self::require_input_permission()?;
		// The window lookup asks the element's application, which blocks while it
		// is busy; the user's front app is read before it
		// ([`EntryFront::before`]).
		let (entry_front, id) = EntryFront::before(skylight::front_pid, || {
			ax::require_element_read_as(ax::mac_handle(element)?)?;
			let windows = self.capture.windows()?;
			self.ax.window_id(element, &windows)
		})?;
		release_guard::scope(window_presses(mode), || {
			self.input.element_input(
				&id,
				ax::mac_handle(element)?,
				input,
				mode,
				entry_front,
				&self.capture,
			)
		})
	}

	fn element_click(
		&mut self,
		element: &AxHandle,
		click: &ClickOptions,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		// The element's bounds and window are read from its application, which
		// blocks while it is busy; the user's front app is read before them.
		let mac = ax::mac_handle(element)?;
		let (entry_front, (target, event, _aimed)) = EntryFront::before(skylight::front_pid, || {
			ax::require_element_read_as(mac)?;
			// A clipped element is scrolled into view once; the ref is then
			// checked again, and the point, owner, row and menu checks below are
			// all made at its new place.
			if ax::scroll_clipped_for_click(mac, click.mode, click.checks_menu_press())? {
				ax::require_element_read_as(mac)?;
			}
			let (target, event) = locate_element_click(self, element, click)?;
			// The click goes to the element's frame as read just now; no press
			// is posted once the app has sorted another row into that place.
			let aimed = input::aim_at_element(mac)?;
			Ok((target, event, aimed))
		})?;
		if click.checks_menu_press() {
			self.refuse_menu_press(&target, &event)?;
		}
		release_guard::scope(pointer_presses(&event, &target, click.mode), || {
			self
				.input
				.pointer(&target, event, click.menu, click.mode, entry_front, &self.capture)
		})
	}

	fn hold_keys(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		duration: std::time::Duration,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		release_guard::scope(presses(target, mode), || {
			self
				.input
				.hold_keys(target, keys, duration, mode, &self.capture)
		})
	}

	fn menu_items(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
	) -> CoreResult<Vec<super::menus::DesktopMenuItem>> {
		Self::require_input_permission()?;
		menus::items(window, path, None)
	}

	fn menu_tree(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
		limit: u32,
	) -> CoreResult<Vec<super::menus::DesktopMenuItem>> {
		Self::require_input_permission()?;
		menus::items(window, path, Some(limit as usize))
	}

	fn menu_select(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		// The window's activating click is the only input a menu command posts.
		release_guard::scope(Presses::Process, || menus::select(window, path))
	}

	fn bring_to_current_space(&mut self, id: &str, token: &OperationToken) -> CoreResult<()> {
		token.check()?;
		spaces::bring_to_current_space(id)
	}

	fn raise_window(&mut self, id: &str, token: &OperationToken) -> CoreResult<()> {
		token.check()?;
		Self::require_input_permission()?;
		let window = self.capture.window(id)?;
		self.ax.raise(&window)?;
		token.check()?;
		let pid = window.pid.ok_or_else(|| {
			DesktopError::input_failed(format!("window {id} has no owning process id"))
		})?;
		let pid = i32::try_from(pid).map_err(|_| {
			DesktopError::input_failed(format!("window {id} has an invalid process id"))
		})?;
		let app =
			NSRunningApplication::runningApplicationWithProcessIdentifier(pid).ok_or_else(|| {
				DesktopError::window_not_found(format!(
					"application for window '{id}' is no longer running"
				))
			})?;
		token.check()?;
		if !app.activateWithOptions(NSApplicationActivationOptions::empty()) {
			return Err(DesktopError::input_failed(format!(
				"activation request for window '{id}' was rejected"
			)));
		}
		Ok(())
	}

	fn ax(&mut self) -> Option<&mut dyn AxBackend> {
		Some(&mut self.ax)
	}

	fn settle_input(&mut self, settle: &InputSettle, token: &OperationToken) {
		ax::settle::settle_input(settle, token);
	}
}

/// The process owning the element `h` names.
pub(super) fn element_app(h: &AxHandle) -> CoreResult<libc::pid_t> {
	ax::handle_pid(h)
}

/// The process owning window `id`: its `WindowServer` owner (`server_owner`),
/// which answers for a window off the current Space too, else the owner the
/// window list names (`listed_owner`), so a missing owner lookup fails only
/// for a window that is gone.
fn window_owner(
	id: &str,
	server_owner: impl FnOnce(u32) -> Option<libc::pid_t>,
	listed_owner: impl FnOnce() -> Option<libc::pid_t>,
) -> Option<libc::pid_t> {
	id.parse().ok().and_then(server_owner).or_else(listed_owner)
}

/// How input to `target` in `mode` presses: on the HID route, which the
/// user's own keyboard and mouse share, or to the target's process.
const fn presses(target: &Target, mode: DeliveryMode) -> Presses {
	if matches!(target, Target::Desktop | Target::Display(_)) {
		Presses::Hid
	} else {
		window_presses(mode)
	}
}

/// How input to a window presses in `mode`.
const fn window_presses(mode: DeliveryMode) -> Presses {
	if matches!(mode, DeliveryMode::Background) {
		Presses::Process
	} else {
		Presses::Hid
	}
}

/// How `event` presses: as other input to `target` does if it presses a
/// button, and not at all if it only moves or scrolls.
const fn pointer_presses(event: &PointerEvent, target: &Target, mode: DeliveryMode) -> Presses {
	if matches!(
		event,
		PointerEvent::Click { .. } | PointerEvent::Drag { .. } | PointerEvent::Hold { .. }
	) {
		presses(target, mode)
	} else {
		Presses::Nothing
	}
}

fn permission_label(granted: bool) -> String {
	if granted {
		"granted".to_string()
	} else {
		"denied".to_string()
	}
}

#[cfg(test)]
mod tests {
	use super::window_owner;

	#[test]
	fn a_window_owner_the_server_cannot_name_comes_from_the_window_list() {
		let unasked = || -> Option<libc::pid_t> { panic!("the window list is not read") };
		assert_eq!(window_owner("42", |_| Some(7), unasked), Some(7));
		// `SLSGetWindowOwner` unavailable: the listed window still names its app.
		assert_eq!(window_owner("42", |_| None, || Some(8)), Some(8));
		// Only a window neither knows is gone.
		assert_eq!(window_owner("42", |_| None, || None), None);
		assert_eq!(window_owner("not-a-window", |_| Some(7), || None), None);
	}
}
