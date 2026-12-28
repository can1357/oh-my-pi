use std::{
	cell::Cell,
	collections::HashSet,
	ptr,
	time::{Duration, Instant},
};

use objc2_app_kit::{NSPasteboard, NSPasteboardNameDrag};
use objc2_application_services::AXUIElement;
use objc2_core_foundation::{CFRetained, CGPoint};
use objc2_core_graphics::{
	CGAssociateMouseAndMouseCursorPosition, CGError, CGEvent, CGEventField, CGEventFlags,
	CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGEventType, CGMouseButton,
	CGScrollEventUnit, CGWarpMouseCursorPosition,
};
use xutf::graphemes_str;

use super::{
	super::{
		ax::{AxBounds, require_phone_screen as require_mirror_screen},
		backend::{
			DeliveryMode, ElementDelivery, ElementInput, KeyboardFocus, Modifiers, MouseButton,
			PointerEvent,
		},
		control, cursor,
		error::{CoreResult, DesktopError, ErrorCode},
		keys::KeyName,
		types::{AxTextSelection, DesktopWindow, Target},
	},
	ax,
	capture::{self, MacCapture},
	keymap::{Keymap, Keystroke, RETURN, TAB, is_keypad},
	process::{self, RemoteScreen},
	release::{self, Route},
	release_guard, route, skylight,
};

#[path = "../gesture/macos.rs"]
mod gesture_route;

pub(super) struct MacInput {
	source:          CFRetained<CGEventSource>,
	/// iPhone Mirroring windows (pid, window id) a takeover pointer call
	/// activated since their last primer ([`primed`]).
	awaiting_primer: HashSet<(libc::pid_t, u32)>,
}
#[allow(
	clippy::non_send_fields_in_send_ty,
	reason = "CGEventSource is an immutable CF object; `&mut self` receivers serialize all posting"
)]
// SAFETY: Core Graphics event sources are immutable CF objects after setup,
// and all access through `MacInput` requires `&mut self`, so events are posted
// serially after ownership moves between threads.
unsafe impl Send for MacInput {}

impl MacInput {
	pub(super) fn new() -> CoreResult<Self> {
		Ok(Self { source: source()?, awaiting_primer: HashSet::new() })
	}

	/// Delivers `event`; with `menu`, a click that opens a menu chooses that
	/// item path in it. `entry_front` was read before anything asked the
	/// target's application ([`EntryFront`]).
	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "`&mut self` exclusivity backs the `Send` safety argument for the CF event source"
	)]
	pub(super) fn pointer(
		&mut self,
		target: &Target,
		event: PointerEvent,
		menu: Option<&[String]>,
		mode: DeliveryMode,
		entry_front: EntryFront,
		capture: &MacCapture,
	) -> CoreResult<()> {
		if menu.is_some() && !matches!(event, PointerEvent::Click { .. }) {
			return Err(DesktopError::invalid_target(
				"menu chooses an item of the menu a click opens; it applies to clicks only",
			));
		}
		match target {
			Target::Desktop | Target::Display(_) if menu.is_some() => {
				Err(DesktopError::invalid_target(
					"menu needs a window target, whose application owns the menu the click opens",
				))
			},
			Target::Desktop | Target::Display(_) => global_pointer(&self.source, event),
			Target::Window(id) => {
				let window = capture.window(id)?;
				let (pid, wid) = window_identity(&window)?;
				let remote = process::remote_screen(pid);
				require_phone_screen(&window, remote)?;
				match mode {
					DeliveryMode::Background => {
						let (window, wid) = attached_window(capture, window, pid, wid, &event)?;
						let in_overlay =
							takes_overlay_focus(wid, ax::key_focus(pid), skylight::window_parent);
						background_guard(&window, pid, &event)?;
						let owner = || -> CoreResult<(libc::pid_t, u32)> {
							let owner = input_owner(
								pid,
								wid,
								ax::window_content(pid, &window),
								ax::focused_window_id,
							)?;
							control::intervention::input_goes_to(owner.0);
							Ok(owner)
						};
						skylight::with_background_watch(pid, |visit| {
							if process::remote_screen(pid) == Some(RemoteScreen::HidReports) {
								if menu.is_some() {
									return Err(DesktopError::invalid_target(format!(
										"window {wid} of {} shows a paired device's screen, whose menus are \
										 no accessibility menus; click without menu, then capture",
										window.app,
									)));
								}
								report_pointer(
									&self.source,
									pid,
									wid,
									&window,
									event,
									entry_front,
									owner,
									in_overlay,
									&mut self.awaiting_primer,
									visit,
								)
							} else {
								background_pointer(
									&self.source,
									pid,
									wid,
									&window,
									event,
									menu,
									entry_front,
									owner,
									in_overlay,
									visit,
								)
							}
						})
					},
					DeliveryMode::Foreground | DeliveryMode::ForegroundReturnFocus => {
						let awaiting_primer = &mut self.awaiting_primer;
						foreground_pointer(
							&self.source,
							&window,
							pid,
							wid,
							event,
							returns_focus(mode),
							menu,
							|| {
								if remote == Some(RemoteScreen::HidReports) {
									awaiting_primer.insert((pid, wid));
								}
							},
						)
					},
				}
			},
		}
	}

	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "`&mut self` exclusivity backs the `Send` safety argument for the CF event source"
	)]
	pub(super) fn type_text(
		&mut self,
		target: &Target,
		text: &str,
		mode: DeliveryMode,
		capture: &MacCapture,
	) -> CoreResult<()> {
		match target {
			Target::Desktop | Target::Display(_) => {
				type_keys(&self.source, &unicode_keys(text), KEY_GAP, || Ok(()), post_global)
			},
			Target::Window(id) => {
				// Read before anything about the target ([`EntryFront::before`]).
				let entry_front = EntryFront::now();
				let window = key_window(capture.window(id)?, None, capture)?;
				self.window_type(&window, text, mode, None, entry_front)?;
				Ok(())
			},
		}
	}

	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "`&mut self` exclusivity backs the `Send` safety argument for the CF event source"
	)]
	pub(super) fn key_chord(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		mode: DeliveryMode,
		capture: &MacCapture,
	) -> CoreResult<()> {
		match target {
			Target::Desktop | Target::Display(_) => global_chord(&self.source, keys),
			Target::Window(id) => {
				// Read before anything about the target ([`EntryFront::before`]).
				let entry_front = EntryFront::now();
				let window = key_window(capture.window(id)?, None, capture)?;
				self.window_chord(&window, keys, mode, None, entry_front)?;
				Ok(())
			},
		}
	}

	/// Types or presses `input` into `element`, an element of window `id`;
	/// `entry_front` was read before anything asked the element's application
	/// ([`EntryFront`]).
	#[allow(
		clippy::needless_pass_by_ref_mut,
		reason = "`&mut self` exclusivity backs the `Send` safety argument for the CF event source"
	)]
	pub(super) fn element_input(
		&mut self,
		id: &str,
		element: &AXUIElement,
		input: &ElementInput,
		mode: DeliveryMode,
		entry_front: EntryFront,
		capture: &MacCapture,
	) -> CoreResult<ElementDelivery> {
		let window = key_window(capture.window(id)?, Some(element), capture)?;
		match input {
			ElementInput::Text(text) => {
				self.window_type(&window, text, mode, Some(element), entry_front)
			},
			ElementInput::Chord(keys) => {
				self.window_chord(&window, keys, mode, Some(element), entry_front)
			},
		}
	}

	/// Types `text` into `window`; with an `element`, into that element: AX
	/// insertion when it takes it ([`inserts_first`]), else keys once it holds
	/// keyboard focus ([`element_keys`]). A remote screen (Screen Sharing,
	/// iPhone Mirroring) shows another device, so it takes no insertion: its
	/// text goes out as keys of the user's keyboard layout ([`keys_for`]).
	fn window_type(
		&self,
		window: &DesktopWindow,
		text: &str,
		mode: DeliveryMode,
		element: Option<&AXUIElement>,
		entry_front: EntryFront,
	) -> CoreResult<ElementDelivery> {
		let (pid, wid) = window_identity(window)?;
		let remote = process::remote_screen(pid);
		require_phone_screen(window, remote)?;
		// A takeover write goes to the window brought to the front for it.
		let behind_user = || match mode {
			DeliveryMode::Background => entry_front.require_behind(skylight::front_pid, pid, || wid),
			DeliveryMode::Foreground | DeliveryMode::ForegroundReturnFocus => Ok(()),
		};
		let inserted = inserts_first(mode, element.is_some(), text, || {
			if remote.is_some() || process::is_terminal(pid) {
				return Ok(false);
			}
			match element {
				Some(element) => ax::insert_into_element(element, text, behind_user),
				None => ax::insert_native_text(pid, wid, text, behind_user),
			}
		})?;
		if inserted {
			return Ok(ElementDelivery::Delivered);
		}
		// The whole text is mapped before anything is posted, so a character a
		// remote screen cannot receive refuses cleanly.
		let keys = keys_for(window, text, remote, || cached_layout_strokes(KeyLayer::Typing))?;
		let gap = key_gap(remote);
		// A remote screen's pixels hold no popup to read, so its keys are not
		// watched.
		let types_ahead = remote.is_none() && ax::type_ahead::text_types_ahead(text);
		ax::type_ahead::marking(|pending| match mode {
			DeliveryMode::Background => {
				if remote == Some(RemoteScreen::KeyEvents) {
					require_unmodified(window, &keys)?;
				}
				let mut physical = remote_modifier_check(remote, window);
				with_background_keyboard(&self.source, pid, wid, window, entry_front, |to, guard| {
					element_keys(pid, element, || {
						*pending = watch_type_ahead(types_ahead, element, to);
						let posted = Cell::new(false);
						let guard = || {
							guard()?;
							physical.as_mut().map_or(Ok(()), |check| check())
						};
						let sent = type_keys(&self.source, &keys, gap, guard, |event| {
							note_key_down(&posted, event, |event| skylight::post_keyboard(to, event))
						});
						ax::type_ahead::keys_sent(pending, posted.get(), sent)
					})
				})
			},
			DeliveryMode::Foreground | DeliveryMode::ForegroundReturnFocus => {
				skylight::with_foreground(
					pid,
					wid,
					returns_focus(mode),
					skylight::ForegroundInput::Keys,
					|activated| {
						control::wait(first_key_settle(activated))?;
						element_keys(pid, element, || {
							*pending = watch_type_ahead(types_ahead, element, pid);
							let posted = Cell::new(false);
							let sent = if remote.is_some() {
								// A remote screen may read modifiers from the keyboard
								// state, which only bare key
								// transitions at the HID tap move. They
								// post globally, so every press first checks that the
								// target still has focus.
								post_bare_keys(&bare_transitions(&keys), gap, || {
									skylight::require_front_window(pid, wid)
								})
							} else {
								// Stop rather than typing into a newly user-selected
								// app or window.
								type_keys(
									&self.source,
									&keys,
									gap,
									|| skylight::require_front_window(pid, wid),
									|event| note_key_down(&posted, event, post_global),
								)
							};
							ax::type_ahead::keys_sent(pending, posted.get(), sent)
						})
					},
				)
			},
		})
	}

	/// Presses `keys` in `window`; with an `element`, once that element holds
	/// keyboard focus ([`element_keys`]). The keys are the user's keyboard
	/// layout's ([`chord_keys`]).
	fn window_chord(
		&self,
		window: &DesktopWindow,
		keys: &[KeyName],
		mode: DeliveryMode,
		element: Option<&AXUIElement>,
		entry_front: EntryFront,
	) -> CoreResult<ElementDelivery> {
		let (pid, wid) = window_identity(window)?;
		let remote = process::remote_screen(pid);
		require_phone_screen(window, remote)?;
		let gap = key_gap(remote);
		let types_ahead = remote.is_none() && ax::type_ahead::chord_types_ahead(keys);
		ax::type_ahead::marking(|pending| match mode {
			DeliveryMode::Background => {
				let chord = chord_keys(window, keys, remote, layout_strokes)?;
				if remote == Some(RemoteScreen::KeyEvents)
					&& chord.iter().any(|key| key.name.is_modifier())
				{
					return Err(keyboard_modifiers_refusal(window, "press this shortcut"));
				}
				let mut physical = remote_modifier_check(remote, window);
				let (delivery, finished) = with_background_keyboard(
					&self.source,
					pid,
					wid,
					window,
					entry_front,
					|to, guard| {
						let delivery = element_keys(pid, element, || {
							*pending = watch_type_ahead(types_ahead, element, to);
							let posted = Cell::new(false);
							let press = || {
								press_chord(&self.source, &chord, gap, |event| {
									let guard = || {
										guard()?;
										physical.as_mut().map_or(Ok(()), |check| check())
									};
									post_guarded(event, guard, |event| {
										note_key_down(&posted, event, |event| {
											skylight::post_keyboard(to, event)
										})
									})
								})
							};
							let sent = guard_key_menu(window, keys, (pid, to), press);
							ax::type_ahead::keys_sent(pending, posted.get(), sent)
						})?;
						Ok((delivery, Instant::now()))
					},
				)?;
				if matches!(delivery, ElementDelivery::Delivered) {
					confirm_shortcut_answered(window, keys, || {
						// The focus guard may already have waited long enough.
						// The shortcut is out, so a cancel cannot report it unsent.
						if let Some(left) = SHORTCUT_REPLY_DELAY.checked_sub(finished.elapsed()) {
							control::settle(left);
						}
						Ok(ax::stopped_answering(pid, SHORTCUT_REPLY_TIMEOUT_SECONDS))
					})?;
				}
				Ok(delivery)
			},
			DeliveryMode::Foreground | DeliveryMode::ForegroundReturnFocus => {
				skylight::with_foreground(
					pid,
					wid,
					returns_focus(mode),
					skylight::ForegroundInput::Keys,
					|activated| {
						control::wait(first_key_settle(activated))?;
						element_keys(pid, element, || {
							let chord = chord_keys(window, keys, remote, layout_strokes)?;
							*pending = watch_type_ahead(types_ahead, element, pid);
							let posted = Cell::new(false);
							let sent = if remote.is_some() {
								// As for typed text: a remote screen may read modifiers
								// from the keyboard state, which only
								// bare transitions move.
								press_bare_chord(&chord, gap, || skylight::require_front_window(pid, wid))
							} else {
								press_chord(&self.source, &chord, gap, |event| {
									note_key_down(&posted, event, |event| post_takeover_key(pid, wid, event))
								})
							};
							ax::type_ahead::keys_sent(pending, posted.get(), sent)
						})
					},
				)
			},
		})
	}
}

impl MacInput {
	pub(super) fn hold_keys(
		&self,
		target: &Target,
		keys: &[KeyName],
		duration: Duration,
		mode: DeliveryMode,
		capture: &MacCapture,
	) -> CoreResult<()> {
		match target {
			Target::Desktop | Target::Display(_) => hold_presses(
				&self.source,
				&local_chord(keys, layout_strokes)?,
				KEY_GAP,
				post_global,
				|| control::wait(duration),
			),
			Target::Window(id) => {
				// Read before anything about the target ([`EntryFront::before`]).
				let entry_front = EntryFront::now();
				let window = key_window(capture.window(id)?, None, capture)?;
				let (pid, wid) = window_identity(&window)?;
				let remote = process::remote_screen(pid);
				require_phone_screen(&window, remote)?;
				let gap = key_gap(remote);
				match mode {
					DeliveryMode::Background => {
						let held = chord_keys(&window, keys, remote, layout_strokes)?;
						if remote == Some(RemoteScreen::KeyEvents)
							&& held.iter().any(|key| key.name.is_modifier())
						{
							return Err(keyboard_modifiers_refusal(&window, "hold these keys"));
						}
						let mut physical = remote_modifier_check(remote, &window);
						with_background_keyboard(
							&self.source,
							pid,
							wid,
							&window,
							entry_front,
							|to, guard| {
								refuse_key_menu_hold(
									&window,
									keys,
									|| skylight::front_pid() != Some(pid),
									|| ax::open_menu::focused_role(to),
								)?;
								hold_presses(
									&self.source,
									&held,
									gap,
									|event| {
										let guard = || {
											guard()?;
											physical.as_mut().map_or(Ok(()), |check| check())
										};
										post_guarded(event, guard, |event| skylight::post_keyboard(to, event))
									},
									|| control::wait(duration),
								)
							},
						)
					},
					DeliveryMode::Foreground | DeliveryMode::ForegroundReturnFocus => {
						skylight::with_foreground(
							pid,
							wid,
							returns_focus(mode),
							skylight::ForegroundInput::Keys,
							|activated| {
								control::wait(first_key_settle(activated))?;
								let held = chord_keys(&window, keys, remote, layout_strokes)?;
								let body = || control::wait(duration);
								if remote.is_some() {
									hold_bare_keys(
										&held,
										gap,
										|| skylight::require_front_window(pid, wid),
										body,
									)
								} else {
									hold_presses(
										&self.source,
										&held,
										gap,
										|event| post_takeover_key(pid, wid, event),
										body,
									)
								}
							},
						)
					},
				}
			},
		}
	}
}

fn require_phone_screen(window: &DesktopWindow, remote: Option<RemoteScreen>) -> CoreResult<()> {
	if remote == Some(RemoteScreen::HidReports) {
		require_mirror_screen(&mut ax::MacAx::new(), window)?;
	}
	Ok(())
}

/// Remote text retains its existing short-lived layout cache.
fn cached_layout_strokes(
	layer: KeyLayer,
) -> CoreResult<Option<impl Fn(char) -> Option<Keystroke>>> {
	Ok(Keymap::current()?.map(|keymap| layout_lookup(layer, keymap)))
}

/// Every character chord reads the active input source anew. The user can
/// switch it between desktop/background calls; activation or element focus
/// can switch it too, so takeover calls this after focusing the target.
fn layout_strokes(layer: KeyLayer) -> CoreResult<Option<impl Fn(char) -> Option<Keystroke>>> {
	Ok(Keymap::for_chord()?.map(|keymap| layout_lookup(layer, keymap)))
}

fn layout_lookup(
	layer: KeyLayer,
	keymap: std::sync::Arc<Keymap>,
) -> impl Fn(char) -> Option<Keystroke> {
	move |character| match layer {
		KeyLayer::Typing => keymap.stroke(character),
		KeyLayer::Command => {
			keymap
				.command_key(character)
				.map(|code| Keystroke { code, shift: false, option: false })
		},
	}
}

/// [`physical_modifier_check`] for `window` when `remote` forwards the
/// physical keyboard's modifiers with each key (Screen Sharing).
fn remote_modifier_check(
	remote: Option<RemoteScreen>,
	window: &DesktopWindow,
) -> Option<impl FnMut() -> CoreResult<()> + '_> {
	(remote == Some(RemoteScreen::KeyEvents))
		.then(|| physical_modifier_check(window, physical_flags))
}

/// Whether a takeover hands focus back even after user input (see
/// [`DeliveryMode::ForegroundReturnFocus`]).
const fn returns_focus(mode: DeliveryMode) -> bool {
	matches!(mode, DeliveryMode::ForegroundReturnFocus)
}

/// A background left drag with no keys held, from the first point of its path
/// to the last, made as a text selection when both points lie on the text of
/// one native text element of the target window ([`ax::select_dragged`]); a
/// drag across text needs no mouse event, so it cannot begin a drag-and-drop
/// session that the user's real pointer would carry. `None` for any other
/// gesture, which is then posted as input.
pub(super) fn drag_selection(
	target: &Target,
	event: &PointerEvent,
	mode: DeliveryMode,
	capture: &MacCapture,
) -> CoreResult<Option<AxTextSelection>> {
	let Some((id, (start, end))) = selecting_drag(target, event, mode) else {
		return Ok(None);
	};
	// Read before anything about the target ([`EntryFront::before`]): the
	// window, sheet and text probes below can block while the user picks it.
	let entry_front = EntryFront::now();
	let window = capture.window(id)?;
	let (pid, wid) = window_identity(&window)?;
	let (text_wid, remote) = text_window(
		window,
		wid,
		|window, wid| attached_window(capture, window, pid, wid, event),
		|window| ax::window_content(pid, window),
		control::intervention::input_goes_to,
	)?;
	selection_behind(entry_front, skylight::front_pid, pid, wid, |started_in_background| {
		ax::select_dragged(pid, text_wid, remote, started_in_background, start, end)
	})
}

/// The selection `select` makes in an app of `pid`, told whether `pid` was
/// behind a known front app as the drag began (`entry_front`), so a target
/// the user brings forward while the probes block is left to them. With no
/// selection made the drag is posted as input next, whose own front check
/// begins after these probes; so a target that came forward meanwhile
/// (`front`, read once `select` is done) refuses here instead.
fn selection_behind<T>(
	entry_front: EntryFront,
	front: impl FnOnce() -> Option<libc::pid_t>,
	pid: libc::pid_t,
	wid: u32,
	select: impl FnOnce(bool) -> CoreResult<Option<T>>,
) -> CoreResult<Option<T>> {
	let selection = select(entry_front.known_behind(pid))?;
	if selection.is_none() {
		entry_front.require_behind(front, pid, || wid)?;
	}
	Ok(selection)
}

/// The window id the text elements under a drag on window `wid` map to, and
/// whether another process draws them. The press may land in a sheet or
/// popover attached to `wid` (`attached`, as pointer input resolves it),
/// whose fields map to that window; and `_AXUIElementGetWindow` maps the
/// elements of a remote view, such as a system Open or Save panel, to the
/// drawing process's own window (`content`, as [`input_owner`] routes their
/// input). The user's clicks and keys in such a view reach the drawing
/// process, which is passed to `route` so they count as input into the app,
/// as for pointer input, and the selection's press checks see them.
fn text_window<W>(
	window: W,
	wid: u32,
	attached: impl FnOnce(W, u32) -> CoreResult<(W, u32)>,
	content: impl FnOnce(&W) -> ax::WindowContent,
	route: impl FnOnce(libc::pid_t),
) -> CoreResult<(u32, bool)> {
	let (window, wid) = attached(window, wid)?;
	Ok(match content(&window) {
		ax::WindowContent::Own => (wid, false),
		ax::WindowContent::Remote { pid, window } => {
			route(pid);
			(window, true)
		},
	})
}

/// The global points a drag presses at and releases at.
type DragEnds = ((f64, f64), (f64, f64));

/// The window and end points of `event` when it is a drag that may be a text
/// selection: delivered to a window in the background, with the left button,
/// no modifier or held key, and at least two points. A takeover drag stays
/// input, so `takeover:true` still drags what a press there picks up.
fn selecting_drag<'a>(
	target: &'a Target,
	event: &PointerEvent,
	mode: DeliveryMode,
) -> Option<(&'a str, DragEnds)> {
	let (Target::Window(id), DeliveryMode::Background) = (target, mode) else {
		return None;
	};
	let PointerEvent::Drag { path, button: MouseButton::Left, modifiers, keys } = event else {
		return None;
	};
	if path.len() < 2 || *modifiers != Modifiers::default() || !keys.is_empty() {
		return None;
	}
	Some((id, (*path.first()?, *path.last()?)))
}
fn window_identity(window: &DesktopWindow) -> CoreResult<(libc::pid_t, u32)> {
	let pid = window.pid.ok_or_else(|| {
		DesktopError::input_failed(format!("window {} has no owning process id", window.id))
	})?;
	let pid = i32::try_from(pid).map_err(|_| {
		DesktopError::input_failed(format!("window {} has an invalid process id", window.id))
	})?;
	let wid = window.id.parse::<u32>().map_err(|_| {
		DesktopError::invalid_target(format!("invalid macOS window id '{}'", window.id))
	})?;
	Ok((pid, wid))
}

/// The window keys and typing for `window` go to: the sheet attached to it,
/// at any depth, that holds its application's keyboard focus, else `window`
/// itself ([`sheet_key_target`]). macOS sends the sheet every key its
/// application gets, in the background and in takeover alike, `window`
/// cannot become key while it is up, and `window`'s own accessibility tree
/// holds the sheet, so keys for a document window go into its Open sheet or
/// Go to Folder sheet, as a user's would. Keys addressed to `element` follow
/// only when it is drawn where the focused element is: a sheet's controls
/// report the window it is attached to as theirs, so `window` is that window.
fn key_window(
	window: DesktopWindow,
	element: Option<&AXUIElement>,
	capture: &MacCapture,
) -> CoreResult<DesktopWindow> {
	let (pid, wid) = window_identity(&window)?;
	let focus = ax::key_focus(pid);
	let destination = focus.destination(pid, wid, skylight::window_parent);
	let target = sheet_key_target(
		wid,
		destination,
		|| ax::focused_sheet_id(pid),
		element.map(|element| move || ax::innermost_window_id(element).map(|(id, _)| id)),
		focus.element_window,
		skylight::window_parent,
	);
	let Some(sheet) = target else {
		return Ok(window);
	};
	capture
		.window(&sheet.to_string())
		.map_err(|_| key_refusal(wid, destination, None, skylight::window_parent))
}

/// The sheet keys for window `wid` go to instead of `wid`: the window keys
/// for `wid` would reach, as `destination` shows, when it is attached to
/// `wid` at any depth ([`focused_attachment`]) and is the sheet `sheet`
/// reads as the application's focused window. Popovers and child windows
/// that are not sheets keep `wid`. Keys addressed to a control go there only
/// when `drawn`, the window the control is drawn in, holds the focused
/// element (`element_window`), as a control of that sheet does; a control of
/// `wid`, or of a sheet under the focused one, keeps `wid`, whose keys are
/// refused while the sheet is up.
fn sheet_key_target<D: FnOnce() -> Option<u32>>(
	wid: u32,
	destination: ax::KeyDestination,
	sheet: impl FnOnce() -> Option<u32>,
	drawn: Option<D>,
	element_window: Option<u32>,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> Option<u32> {
	let attached = focused_attachment(wid, destination, parent_of)?;
	if sheet() != Some(attached) {
		return None;
	}
	match drawn {
		None => Some(attached),
		Some(drawn) => (element_window.is_some() && drawn() == element_window).then_some(attached),
	}
}

/// The window attached to `wid`, directly or through other attached windows
/// ([`attached_under`]), that keys for `wid` would reach, as `destination`
/// shows; `None` when they would reach `wid` or a window not attached to it.
fn focused_attachment(
	wid: u32,
	destination: ax::KeyDestination,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> Option<u32> {
	match destination {
		ax::KeyDestination::Other(Some(other))
			if attached_under(other, parent_of, |parent| parent == wid) =>
		{
			Some(other)
		},
		_ => None,
	}
}

/// Screen Sharing sends the remote computer the modifiers the physical
/// keyboard holds, which background input cannot set without shifting the
/// user's own typing.
fn keyboard_modifiers_refusal(window: &DesktopWindow, action: &str) -> DesktopError {
	DesktopError::background_unavailable(format!(
		"window {} ({}) takes Shift, Option, Control and Command from the physical keyboard, so \
		 background input cannot hold them to {action}; nothing was sent",
		window.id, window.app,
	))
}

/// The physical keyboard's modifier flags, Caps Lock included.
fn physical_flags() -> u64 {
	// SAFETY: A read-only query of the HID system state (CGEventSource.h).
	unsafe { source_flags_state(CGEventSourceStateID::HIDSystemState.0) }
}

/// Whether keyboard `flags` hold Shift, Control, Option or Command down or
/// Caps Lock on; Screen Sharing gives each key it forwards these.
const fn holds_modifier(flags: u64) -> bool {
	let mask = CGEventFlags::MaskAlphaShift.bits()
		| CGEventFlags::MaskShift.bits()
		| CGEventFlags::MaskControl.bits()
		| CGEventFlags::MaskAlternate.bits()
		| CGEventFlags::MaskCommand.bits();
	flags & mask != 0
}

/// The check before each background press into `window`, a Screen Sharing
/// window: Screen Sharing gives the key the modifiers the physical keyboard
/// holds as it forwards it, so a press stops while `flags` holds one or has
/// Caps Lock on. A user's Command would otherwise turn `q` into Cmd-Q on the
/// remote computer, and Caps Lock types capitals. Before any press it is
/// `BackgroundUnavailable`; once keys went out it is `InputFailed`, which
/// the host never reruns in takeover, since that would type them again.
fn physical_modifier_check<'a>(
	window: &'a DesktopWindow,
	flags: impl Fn() -> u64 + 'a,
) -> impl FnMut() -> CoreResult<()> + 'a {
	let mut sent = 0;
	move || {
		if holds_modifier(flags()) {
			let why = format!(
				"window {} ({}) gives the keys it forwards the physical keyboard's Shift, Control, \
				 Option, Command and Caps Lock, and one is held or Caps Lock is on",
				window.id, window.app,
			);
			let retry = "retry once no modifier key is held and Caps Lock is off";
			return Err(if sent == 0 {
				DesktopError::background_unavailable(format!("{why}; nothing was sent; {retry}"))
			} else {
				DesktopError::input_failed(format!(
					"{why}; {sent} key press(es) sent before this may already have landed, and no \
					 further input was sent; inspect the remote screen first, then {retry}"
				))
			});
		}
		sent += 1;
		Ok(())
	}
}

/// Why process-scoped background keystrokes could reach a window other than
/// the target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum KeyboardConflict {
	/// The target is not among the process's accessibility windows, is not
	/// its focused window, and is not attached to one of its windows, so no
	/// claim about its key status can be proven.
	Unmapped,
	/// Other windows of the process could be the key window.
	Siblings(usize),
}

/// Background keyboard delivery to window `wid`: inside the self-activation
/// guard, makes `wid` its application's key window, without the activating
/// press when it already is ([`KeyPurpose::Keyboard`]), then runs
/// `deliver` with the process to post the keys to and a check to run before
/// every press. `entry_front` was read as the input began, before this reads
/// the target's windows and focus ([`EntryFront`]).
///
/// macOS posts key events to a *process*, which hands them to whichever window
/// it treats as key; unlike pointer events they carry no window id. Keys are
/// sent only once the application reports keyboard focus in `wid`, or, when
/// it reports no focused window, `wid` is the only window that could be key.
/// A sheet or panel the application reports as focused is a window of its
/// own even while attached to `wid`, so it never stands in for `wid`: the
/// callers send keys for `wid` to it instead ([`key_window`]).
/// Candidates come from the process's accessibility windows, not
/// `WindowServer`'s list, which also holds the per-window compositor surfaces
/// of Chromium, Electron, and `WebKit` apps. `AXWindows` omits sheets and
/// panels such as Finder's Go to Folder; such a target counts as a window of
/// the process while it is the focused window or attached to a listed one.
/// Keys for a system Open or Save panel go to the process that draws its
/// content ([`key_process`]). Before every press the focus that proved this
/// must still hold ([`keys_still_reach`], [`owner_still_focused`]).
fn with_background_keyboard<T>(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	entry_front: EntryFront,
	deliver: impl FnOnce(libc::pid_t, &dyn Fn() -> CoreResult<()>) -> CoreResult<T>,
) -> CoreResult<T> {
	let route = keyboard_route(pid, wid)?;
	skylight::with_background_watch(pid, |visit| {
		keyboard_in_watch(
			source,
			pid,
			wid,
			window,
			entry_front,
			route,
			KeyPurpose::Keyboard,
			visit,
			deliver,
		)
	})
}

/// What [`with_background_keyboard`] establishes before its watch: whether
/// other windows could take the keys, and whether focus sits in an overlay of
/// the target.
#[derive(Clone, Copy)]
struct KeyboardRoute {
	conflict:   Option<KeyboardConflict>,
	in_overlay: bool,
}

/// Refuses background keys for window `wid` that cannot be shown to reach it.
fn keyboard_route(pid: libc::pid_t, wid: u32) -> CoreResult<KeyboardRoute> {
	let conflict = keyboard_conflict_now(pid, wid);
	if conflict == Some(KeyboardConflict::Unmapped) {
		return Err(unmapped_keyboard_refusal(wid));
	}
	let focus = ax::key_focus(pid);
	// The target cannot become key while a window attached to it has focus,
	// one that took it since [`key_window`] read where keys go, so waiting
	// for that would only delay the same refusal.
	let destination = focus.destination(pid, wid, skylight::window_parent);
	if focused_attachment(wid, destination, skylight::window_parent).is_some() {
		return Err(key_refusal(wid, destination, conflict, skylight::window_parent));
	}
	Ok(KeyboardRoute { conflict, in_overlay: focus.in_overlay_of(wid, skylight::window_parent) })
}

/// The body of [`with_background_keyboard`], inside a background watch that
/// reports the user's visits through `visit`. `purpose` decides whether the
/// activating press goes out ([`make_key_in_background`]).
#[allow(clippy::too_many_arguments, reason = "the watch's parts, passed explicitly")]
fn keyboard_in_watch<T>(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	entry_front: EntryFront,
	route: KeyboardRoute,
	purpose: KeyPurpose,
	visit: skylight::TargetVisit<'_>,
	deliver: impl FnOnce(libc::pid_t, &dyn Fn() -> CoreResult<()>) -> CoreResult<T>,
) -> CoreResult<T> {
	let KeyboardRoute { conflict, in_overlay } = route;
	let prepared =
		make_key_in_background(source, pid, wid, window, entry_front, in_overlay, purpose, visit)?;
	let (to, focus) = await_key_destination(pid, wid, conflict)?;
	let owner =
		key_process(to, wid, &focus, || ax::window_content(pid, window), ax::focused_window_id)?;
	control::intervention::input_goes_to(owner.0);
	activate_owner(pid, owner, |(owner, window)| {
		activate_in_background(source, owner, window, skylight::sender_connection()?)
	})?;
	deliver(
		owner.0,
		&intervention_guard(|| {
			recheck_background(
				prepared,
				pid,
				wid,
				skylight::front_pid,
				|| visit.happened(),
				|| {
					keys_still_reach(
						pid,
						wid,
						|| keyboard_conflict_now(pid, wid),
						focus,
						|| ax::key_focus(pid),
						skylight::window_parent,
					)?;
					owner_still_focused(pid, wid, owner, ax::focused_window_id)
				},
			)
		}),
	)
}

/// [`keyboard_conflict`] for window `wid` of `pid` as its accessibility
/// windows are now.
fn keyboard_conflict_now(pid: libc::pid_t, wid: u32) -> Option<KeyboardConflict> {
	ax::window_records(pid).map_or(Some(KeyboardConflict::Unmapped), |records| {
		keyboard_conflict(wid, &records, || {
			ax::focused_window_id(pid) == Some(wid)
				|| attached_under(wid, skylight::window_parent, |parent| {
					records.iter().any(|record| record.id == Some(parent))
				})
		})
	})
}

/// Whether text was delivered by AX insertion (`insert`) before any key: text
/// addressed to an element always tries it, so a native field takes it at its
/// own selection with no keys and no focus change; text for a window only in
/// the background, where takeover sends keys to whatever the window has
/// focused. Empty text is done without it: writing `""` to `AXSelectedText`
/// deletes the field's selection.
fn inserts_first(
	mode: DeliveryMode,
	addressed: bool,
	text: &str,
	insert: impl FnOnce() -> CoreResult<bool>,
) -> CoreResult<bool> {
	if text.is_empty() {
		return Ok(true);
	}
	if addressed || mode == DeliveryMode::Background {
		insert()
	} else {
		Ok(false)
	}
}

/// Before background keys go to `owner`, a process other than `pid` that
/// draws the target ([`key_process`]), such as `openAndSavePanelService`
/// for a system Save panel: `activate` tells it it is active, as
/// [`make_key_in_background`] told `pid`. A process that does not believe it
/// is active still takes typing into its focused field, but not the keys
/// that press a window's default or cancel button, so Return in a Save sheet
/// did nothing while the call reported success.
fn activate_owner(
	pid: libc::pid_t,
	owner: (libc::pid_t, u32),
	activate: impl FnOnce((libc::pid_t, u32)) -> CoreResult<()>,
) -> CoreResult<()> {
	if owner.0 == pid {
		return Ok(());
	}
	activate(owner)
}

fn unmapped_keyboard_refusal(wid: u32) -> DesktopError {
	DesktopError::background_unavailable(format!(
		"window {wid} is not among its application's accessibility windows, is not its focused \
		 window, and is not attached to one of its windows, so background keystrokes cannot be \
		 proven to reach it; nothing was sent",
	))
}

/// Runs `send` at once without an `element`. With one, focuses it and runs
/// `send` only once `pid` reports it as its focused element within
/// [`ELEMENT_FOCUS_TIMEOUT`], read every [`ELEMENT_FOCUS_POLL`]
/// ([`keys_after_focus`]); nothing is focused once the user has pressed a key
/// or clicked in the app since the call was admitted
/// ([`control::intervention::check_press`]).
fn element_keys(
	pid: libc::pid_t,
	element: Option<&AXUIElement>,
	send: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<ElementDelivery> {
	let Some(element) = element else {
		send()?;
		return Ok(ElementDelivery::Delivered);
	};
	control::check()?;
	control::intervention::check_press()?;
	let deadline = Instant::now() + ELEMENT_FOCUS_TIMEOUT;
	keys_after_focus(
		|| ax::set_focused(element),
		|| {
			deadline
				.checked_duration_since(Instant::now())
				.filter(|left| !left.is_zero())
		},
		|left| ax::holds_keyboard_focus(pid, element, left),
		|left| control::wait(ELEMENT_FOCUS_POLL.min(left)),
		|| ax::keyboard_focus(pid),
		send,
	)
}

/// Keys addressed to an element: `focus` gives it keyboard focus, and `send`
/// runs once `holds_focus` reports that it has it, read again after each
/// `wait` while `remaining` time is left; when it never does, nothing is sent
/// and `unfocused` reads where focus is instead.
///
/// A focus setter the element refuses does not end the call on its own: the
/// read decides, so the refusal names where focus is; only a destroyed
/// element stops at once. Each read is bounded by the time left, and a read
/// that returns after the deadline counts as unconfirmed. Focus is confirmed
/// once, before the first key: a field that moves focus to the next one as
/// each character lands, as split code inputs do, keeps receiving the rest,
/// while every background press is still checked against the window that
/// proved the keys reach it ([`keys_still_reach`]).
fn keys_after_focus(
	focus: impl FnOnce() -> CoreResult<()>,
	mut remaining: impl FnMut() -> Option<Duration>,
	mut holds_focus: impl FnMut(Duration) -> bool,
	mut wait: impl FnMut(Duration) -> CoreResult<()>,
	unfocused: impl FnOnce() -> KeyboardFocus,
	send: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<ElementDelivery> {
	if let Err(error) = focus()
		&& error.code == ErrorCode::StaleRef
	{
		return Err(error);
	}
	loop {
		let Some(left) = remaining() else {
			return Ok(ElementDelivery::Unfocused(unfocused()));
		};
		let held = holds_focus(left);
		let Some(left) = remaining() else {
			return Ok(ElementDelivery::Unfocused(unfocused()));
		};
		if held {
			send()?;
			return Ok(ElementDelivery::Delivered);
		}
		wait(left)?;
	}
}
/// Before a background press: keys posted to the process now still reach
/// `wid` as `proven`, the focus that admitted delivery, showed. The focus read
/// now must pass the same [`key_route`]; once the user or the application
/// makes another window key, including one opened since, the press would land
/// there. When the application reports no focused window, `wid` being its
/// only possible key window is the proof, so the windows are read again
/// (`conflict`): one it opened or unminimized since could be taking the keys.
/// When the focused element decided, because the application did not
/// report `wid` as its focused window (Finder's rename field, Reminders'
/// popover), the element must still be in the window it was in: once that
/// overlay closes or another takes focus, the press would land in the window
/// under it or in the new overlay.
fn keys_still_reach(
	pid: libc::pid_t,
	wid: u32,
	conflict: impl FnOnce() -> Option<KeyboardConflict>,
	proven: ax::KeyFocus,
	focus: impl FnOnce() -> ax::KeyFocus,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> CoreResult<()> {
	let now = focus();
	let element_decided =
		proven.window != ax::FocusedWindow::Id(wid) && proven.element_window.is_some();
	let destination = now.destination(pid, wid, parent_of);
	// Only a destination the application does not report depends on the
	// window set.
	let conflict = if destination == ax::KeyDestination::Unreported {
		conflict()
	} else {
		None
	};
	let routed = matches!(key_route(pid, destination, conflict), KeyRoute::Deliver(_));
	if routed && (!element_decided || now.element_window == proven.element_window) {
		return Ok(());
	}
	Err(DesktopError::input_failed(format!(
		"keyboard focus left window {wid}, or the overlay it was in, during background input; keys \
		 sent before that may already have landed, and nothing more was sent; inspect the window \
		 before retrying",
	)))
}

/// `guard` behind the check that the user has not used the target's app since
/// the call began ([`control::intervention::check_press`]). The background
/// keyboard route hands this out as its per-press guard, so every way of
/// sending background keys that runs the guard before a key or modifier press
/// stops there, before pressing anything more.
fn intervention_guard(guard: impl Fn() -> CoreResult<()>) -> impl Fn() -> CoreResult<()> {
	move || {
		control::intervention::check_press()?;
		guard()
	}
}

/// Posts `event`, running `guard` before a key or modifier press; releases
/// always go out so nothing stays held.
fn post_guarded(
	event: &CGEvent,
	guard: impl FnOnce() -> CoreResult<()>,
	post: impl FnOnce(&CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	if is_key_press(event) {
		guard()?;
	}
	post(event)
}

/// Posts `event` with `post`, noting in `posted` once a key-down went out: only
/// a key-down types ahead in a popup, never a release or a modifier change,
/// such as the cleanup releases that follow a refused press.
fn note_key_down(
	posted: &Cell<bool>,
	event: &CGEvent,
	post: impl FnOnce(&CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	post(event)?;
	if matches!(CGEvent::r#type(Some(event)), CGEventType::KeyDown) {
		posted.set(true);
	}
	Ok(())
}

/// Whether `event` presses a key: a key-down, or a modifier change that sets
/// the flag of the modifier key it names.
fn is_key_press(event: &CGEvent) -> bool {
	match CGEvent::r#type(Some(event)) {
		CGEventType::KeyDown => true,
		CGEventType::FlagsChanged => {
			let flag =
				match CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode) {
					56 | 60 => CGEventFlags::MaskShift,
					58 | 61 => CGEventFlags::MaskAlternate,
					59 | 62 => CGEventFlags::MaskControl,
					54 | 55 => CGEventFlags::MaskCommand,
					_ => return false,
				};
			CGEvent::flags(Some(event)).contains(flag)
		},
		_ => false,
	}
}

/// `outside_list` tells whether a target missing from `records` still is a
/// window of the process, such as a focused or attached sheet.
fn keyboard_conflict(
	wid: u32,
	records: &[ax::AxWindowRecord],
	outside_list: impl FnOnce() -> bool,
) -> Option<KeyboardConflict> {
	if !records.iter().any(|record| record.id == Some(wid)) && !outside_list() {
		return Some(KeyboardConflict::Unmapped);
	}
	// A minimized window cannot be key; an unreadable state could be. An entry
	// with no window id, such as Finder's desktop, could be key too.
	let siblings = records
		.iter()
		.filter(|record| record.id != Some(wid) && record.minimized != Some(true))
		.count();
	(siblings > 0).then_some(KeyboardConflict::Siblings(siblings))
}

/// What background keyboard delivery does with where keys would go now.
#[derive(Debug, PartialEq, Eq)]
enum KeyRoute {
	/// Post the keys to this process.
	Deliver(libc::pid_t),
	/// Not yet proven; read again until the deadline.
	Wait,
}

/// Keys go out once they would reach `wid`. When the application reports no
/// focused window at all, the target being its only possible key window is
/// the remaining proof; another reported focused window never is.
const fn key_route(
	pid: libc::pid_t,
	destination: ax::KeyDestination,
	conflict: Option<KeyboardConflict>,
) -> KeyRoute {
	match (destination, conflict) {
		(ax::KeyDestination::Target(to), _) => KeyRoute::Deliver(to),
		(ax::KeyDestination::Unreported, None) => KeyRoute::Deliver(pid),
		_ => KeyRoute::Wait,
	}
}

/// Waits until keystrokes posted now would reach `wid`, which the
/// application handles [`make_key_in_background`]'s events to establish, and
/// returns the process to post them to with the focus that proved it.
fn await_key_destination(
	pid: libc::pid_t,
	wid: u32,
	conflict: Option<KeyboardConflict>,
) -> CoreResult<(libc::pid_t, ax::KeyFocus)> {
	let deadline = Instant::now() + KEY_WINDOW_TIMEOUT;
	loop {
		let focus = ax::key_focus(pid);
		let destination = focus.destination(pid, wid, skylight::window_parent);
		if let KeyRoute::Deliver(to) = key_route(pid, destination, conflict) {
			return Ok((to, focus));
		}
		if Instant::now() >= deadline {
			return Err(key_refusal(wid, destination, conflict, skylight::window_parent));
		}
		control::wait(KEY_WINDOW_POLL)?;
	}
}

/// The process to post background keys for window `wid` of `pid` to, and the
/// window of it they go into, once `focus` shows they would reach `wid`:
/// [`input_owner`] of the window's `content`. A focused element that maps to
/// `wid` itself shows the window's own process holds the focus, so the content
/// is read only when it does not.
fn key_process(
	pid: libc::pid_t,
	wid: u32,
	focus: &ax::KeyFocus,
	content: impl FnOnce() -> ax::WindowContent,
	focused_window_of: impl FnOnce(libc::pid_t) -> Option<u32>,
) -> CoreResult<(libc::pid_t, u32)> {
	if focus.window != ax::FocusedWindow::Id(wid) || focus.element_maps_to(wid) {
		return Ok((pid, wid));
	}
	input_owner(pid, wid, content(), focused_window_of)
}

/// Before a background press for window `wid` of `pid` that goes to another
/// process drawing it (`owner`, from [`key_process`]): that process must
/// still report focus in its window, as `focused_window_of` reads it now. It
/// routes the keys to its own key window, so once another of its windows
/// becomes key the press would land there.
fn owner_still_focused(
	pid: libc::pid_t,
	wid: u32,
	(owner, window): (libc::pid_t, u32),
	focused_window_of: impl FnOnce(libc::pid_t) -> Option<u32>,
) -> CoreResult<()> {
	// Keys the window's own process takes reach it through the focus checks.
	if owner == pid {
		return Ok(());
	}
	if focused_window_of(owner) == Some(window) {
		return Ok(());
	}
	Err(DesktopError::input_failed(format!(
		"process {owner}, which draws window {wid}, stopped reporting focus in its window {window} \
		 during background input; keys sent before that may already have landed, and nothing more \
		 was sent; inspect the window before retrying",
	)))
}

/// The process and window that take background input for window `wid` of
/// `pid`, given who draws it (`content`).
///
/// A system Open or Save panel, and the Go to Folder sheet it opens, is a
/// window of the application that asked for it, but `openAndSavePanelService`
/// draws its content in a window of its own, at the same frame and off
/// `WindowServer`'s window list, and handles its input: keys and clicks posted
/// to the application are dropped without an error. Input for such a window
/// goes to the drawing process and its window once that process reports focus
/// there (`focused_window_of`), and refuses while it does not.
fn input_owner(
	pid: libc::pid_t,
	wid: u32,
	content: ax::WindowContent,
	focused_window_of: impl FnOnce(libc::pid_t) -> Option<u32>,
) -> CoreResult<(libc::pid_t, u32)> {
	match content {
		ax::WindowContent::Own => Ok((pid, wid)),
		ax::WindowContent::Remote { pid: owner, window }
			if focused_window_of(owner) == Some(window) =>
		{
			Ok((owner, window))
		},
		ax::WindowContent::Remote { pid: owner, window } => {
			Err(DesktopError::background_unavailable(format!(
				"window {wid} shows content drawn by process {owner}, such as a system Open or Save \
				 panel, and that process does not report focus in its window {window}, so background \
				 input would be dropped; nothing was sent",
			)))
		},
	}
}

/// Most windows deep a chain of sheets attached to sheets is followed.
const MAX_ATTACHED_DEPTH: usize = 4;

/// Whether `window` is attached, directly or through other attached windows,
/// to a window `is_ancestor` accepts, as `parent_of` reports `WindowServer`'s
/// parents.
pub(super) fn attached_under(
	window: u32,
	parent_of: impl Fn(u32) -> Option<u32>,
	is_ancestor: impl Fn(u32) -> bool,
) -> bool {
	let mut current = window;
	for _ in 0..MAX_ATTACHED_DEPTH {
		match parent_of(current) {
			Some(parent) if is_ancestor(parent) => return true,
			Some(parent) => current = parent,
			None => return false,
		}
	}
	false
}

/// The window attached to `wid` (a sheet or popover, at any depth) that is
/// topmost at the global `point`, from the application's `windows` in front
/// to back order; `None` when `wid` itself, or anything not attached to it,
/// is topmost there.
fn attached_at(
	wid: u32,
	(x, y): (f64, f64),
	windows: &[DesktopWindow],
	parent_of: impl Fn(u32) -> Option<u32>,
) -> Option<&DesktopWindow> {
	let topmost = windows.iter().find(|window| {
		let (left, upper) = (f64::from(window.x), f64::from(window.y));
		(left..left + f64::from(window.width)).contains(&x)
			&& (upper..upper + f64::from(window.height)).contains(&y)
	})?;
	let id = topmost.id.parse::<u32>().ok()?;
	(id != wid && attached_under(id, parent_of, |parent| parent == wid)).then_some(topmost)
}

/// Where `event` presses, hovers or scrolls; a drag's first point.
fn pressed_point(event: &PointerEvent) -> Option<(f64, f64)> {
	match event {
		PointerEvent::Click { x, y, .. }
		| PointerEvent::Hold { x, y, .. }
		| PointerEvent::Move { x, y }
		| PointerEvent::Scroll { x, y, .. } => Some((*x, *y)),
		PointerEvent::Drag { path, .. } => path.first().copied(),
	}
}

/// Whether `wid` is a sheet or popover on the application's focused window,
/// or is that window itself while attached to another, as `focus` shows.
/// Making such a window key with a press outside its frame would close a
/// popover, or land in the window a sheet is attached to. While the
/// application reports no focused window, as Finder does while its rename
/// field, an overlay window of its own, has focus, the focused element's
/// window stands for it.
pub(super) fn takes_overlay_focus(
	wid: u32,
	focus: ax::KeyFocus,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> bool {
	let focused = match focus.window {
		ax::FocusedWindow::Id(id) => Some(id),
		ax::FocusedWindow::Unreported => focus.element_window,
		ax::FocusedWindow::Unmapped | ax::FocusedWindow::Unreadable => None,
	};
	parent_of(wid).is_some()
		&& (focused == Some(wid) || attached_under(wid, parent_of, |parent| Some(parent) == focused))
}

/// The error for keys that never would have reached `wid`; nothing was sent.
///
/// A window with a sheet or panel attached cannot become key while that
/// window holds focus, in the background or in takeover, so that case names
/// the attached window instead of asking for a takeover that would fail.
fn key_refusal(
	wid: u32,
	destination: ax::KeyDestination,
	conflict: Option<KeyboardConflict>,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> DesktopError {
	match destination {
		ax::KeyDestination::Other(Some(other))
			if attached_under(other, parent_of, |parent| parent == wid) =>
		{
			DesktopError::invalid_target(format!(
				"window {wid} has window {other} (a sheet, panel or popover) attached and focused, \
				 which takes every keystroke sent to its application, so window {wid} cannot receive \
				 keys in the background or in takeover; nothing was sent; send them to window \
				 {other}, or close it first",
			))
		},
		ax::KeyDestination::Other(other) => {
			let focused = other.map_or_else(
				|| "a window it does not identify, or did not answer about,".to_owned(),
				|id| format!("window {id}"),
			);
			DesktopError::background_unavailable(format!(
				"window {wid} did not become its application's key window, and {focused} still is, so \
				 background keystrokes would reach that window; nothing was sent",
			))
		},
		ax::KeyDestination::Target(_) | ax::KeyDestination::Unreported => {
			let siblings = match conflict {
				Some(KeyboardConflict::Siblings(siblings)) => siblings,
				_ => 0,
			};
			DesktopError::background_unavailable(format!(
				"window {wid} shares its application with {siblings} other window(s) and did not \
				 become its key window, so background keystrokes could reach another window; nothing \
				 was sent",
			))
		},
	}
}

/// After a background shortcut with a modifier, fails when `stopped_answering`
/// reports that the application no longer answers accessibility requests.
///
/// A shortcut can start work that never returns, as `TextEdit`'s first
/// background ⌘S on a document did before [`activate_then_await`] waited for
/// its activation. Posting succeeded, but only the application's reply shows
/// the command ran.
fn confirm_shortcut_answered(
	window: &DesktopWindow,
	keys: &[KeyName],
	stopped_answering: impl FnOnce() -> CoreResult<bool>,
) -> CoreResult<()> {
	if !keys.iter().copied().any(KeyName::is_modifier) || !stopped_answering()? {
		return Ok(());
	}
	Err(DesktopError::input_failed(format!(
		"the shortcut was posted to window {} ({}), but the application stopped answering \
		 accessibility requests right after, so whether the shortcut took effect is unknown; it may \
		 be busy or hung. Inspect it before retrying or reporting success",
		window.id, window.app,
	)))
}

const fn pointer_kind(event: &PointerEvent) -> &'static str {
	match event {
		PointerEvent::Click { .. } => "click",
		PointerEvent::Move { .. } => "pointer move",
		PointerEvent::Drag { .. } => "drag",
		PointerEvent::Hold { .. } => "mouse hold",
		PointerEvent::Scroll { .. } => "scroll",
	}
}

/// Refuses background pointer input the target is known to drop or misplace,
/// or that holds a key with no key code, before anything is posted.
fn background_guard(
	window: &DesktopWindow,
	pid: libc::pid_t,
	event: &PointerEvent,
) -> CoreResult<()> {
	refuse_pointer(
		window,
		event,
		|| process::remote_screen(pid) == Some(RemoteScreen::KeyEvents),
		|| process::reads_hardware_pointer(pid),
	)
}

/// [`background_guard`]'s verdict. The target is probed by
/// `takes_physical_modifiers` (Screen Sharing) only for an event that holds
/// keys, and its Tk by `reads_hardware_pointer` only for an event that presses
/// a button.
fn refuse_pointer(
	window: &DesktopWindow,
	event: &PointerEvent,
	takes_physical_modifiers: impl FnOnce() -> bool,
	reads_hardware_pointer: impl FnOnce() -> bool,
) -> CoreResult<()> {
	let refuse = |reason: &str| {
		Err(DesktopError::background_unavailable(format!(
			"window {} ({}) {reason}; nothing was sent",
			window.id, window.app,
		)))
	};
	// Preparing a held press can make the target's window key, so a key that
	// cannot be pressed refuses first.
	if let PointerEvent::Drag { keys, .. } | PointerEvent::Hold { keys, .. } = event {
		for &key in keys {
			key_code(key)?;
		}
	}
	let kind = pointer_kind(event);
	let app = window.app.to_ascii_lowercase();
	let canvas_or_game = ["blender", "unity", "godot", "unreal"]
		.iter()
		.any(|name| app.contains(name));
	if canvas_or_game {
		return refuse(
			format!("drops background {kind} events in its canvas/game input stack").as_str(),
		);
	}
	if holds_keys(event) && takes_physical_modifiers() {
		return Err(keyboard_modifiers_refusal(window, "hold keys around pointer input"));
	}
	// An open context menu takes the keyboard from the user's app, and a hold
	// or a drag keeps it open until the button is released, however long the
	// hold or stroke runs.
	if matches!(event, PointerEvent::Hold { .. } | PointerEvent::Drag { .. })
		&& may_open_context_menu(event)
	{
		return refuse(
			"could open a context menu on this secondary-button hold or drag, which would take the \
			 keyboard from the user's app until the button is released",
		);
	}
	// Each later click of a multi-click waits its gap before the menu the first
	// one opened can be closed.
	if let PointerEvent::Click { count, .. } = event
		&& *count > 1
		&& may_open_context_menu(event)
	{
		return refuse(
			format!(
				"could open a context menu on the first of these {count} secondary-button clicks, \
				 which would take the keyboard from the user's app while the later clicks are sent"
			)
			.as_str(),
		);
	}
	if presses_button(event) && reads_hardware_pointer() {
		return refuse(
			"uses the Tk toolkit, which places clicks at the hardware pointer rather than the event \
			 location, so a background click would land wherever the user's pointer is",
		);
	}
	Ok(())
}

/// Whether `event` presses a mouse button, which a toolkit that reads the
/// hardware pointer places at the user's pointer instead of the event.
const fn presses_button(event: &PointerEvent) -> bool {
	matches!(
		event,
		PointerEvent::Click { .. } | PointerEvent::Drag { .. } | PointerEvent::Hold { .. }
	)
}

/// Whether `event` carries modifier flags or holds keys around its presses.
fn holds_keys(event: &PointerEvent) -> bool {
	match event {
		PointerEvent::Click { modifiers, .. } => *modifiers != Modifiers::default(),
		PointerEvent::Drag { modifiers, keys, .. } => {
			*modifiers != Modifiers::default() || !keys.is_empty()
		},
		PointerEvent::Hold { keys, .. } => !keys.is_empty(),
		PointerEvent::Move { .. } | PointerEvent::Scroll { .. } => false,
	}
}

const LOCAL_EVENT_FILTER: u32 = 0x01 | 0x02 | 0x04;
const SUPPRESSION_INTERVAL: u32 = 0;
const REMOTE_MOUSE_DRAG: u32 = 1;

/// Background pointer event fields, in `SkyLight`'s raw field numbering.
const FIELD_MOUSE_EVENT_NUMBER: u32 = 0;
const FIELD_CLICK_STATE: u32 = 1;
/// Mouse pressure; a press `AppKit` builds carries it at full.
const FIELD_PRESSURE: u32 = 2;
const FIELD_BUTTON_NUMBER: u32 = 3;
const FIELD_SUBTYPE: u32 = 7;
const FIELD_TARGET_PID: u32 = route::TARGET_PID_FIELD;
const FIELD_WINDOW_NUMBER: u32 = 51;
/// The sender's `WindowServer` connection, as on an `AppKit`-built event.
const FIELD_WINDOW_CONTEXT: u32 = 52;
/// Subtype of an `AppKit`-defined event.
const FIELD_APPKIT_SUBTYPE: u32 = 83;
const FIELD_WINDOW_UNDER_POINTER: u32 = 91;
const FIELD_WINDOW_UNDER_POINTER_THAT_CAN_HANDLE: u32 = 92;
/// `NSEventSubtypeTouch`.
const SUBTYPE_TOUCH: i64 = 3;
/// `NSEventTypeAppKitDefined`, an `AppKit` event type without a named Quartz
/// constant.
const APPKIT_DEFINED_EVENT: u32 = 13;
/// `NSEventSubtypeApplicationActivated`.
const APPLICATION_ACTIVATED: i64 = 1;
/// Flags `AppKit` stamps on a window's application-activated event; they are
/// not held modifiers.
const ACTIVATION_FLAGS: u64 = 0xc0000;
/// How long an application may take to report the key window that
/// [`make_key_in_background`] asked for.
const KEY_WINDOW_TIMEOUT: Duration = Duration::from_millis(250);
const KEY_WINDOW_POLL: Duration = Duration::from_millis(10);
/// How long an element given `AXFocused` may take to report itself as its
/// application's focused element before keys addressed to it are refused.
const ELEMENT_FOCUS_TIMEOUT: Duration = Duration::from_millis(250);
const ELEMENT_FOCUS_POLL: Duration = Duration::from_millis(10);
/// How long an application may take to report the activation
/// [`activate_then_await`] posted.
const ACTIVE_STATE_TIMEOUT: Duration = Duration::from_millis(500);

/// Posts the activation through `activate` and, when the application reported
/// itself inactive before (`was_active`), waits until `reports_active` shows
/// it active, polling through `wait`.
///
/// `AppKit` closes a pending undo group after each event it handles, so the
/// activation can be what makes `NSDocument` record an edit made through
/// accessibility. On a document's first edit, `NSDocument` then holds its save
/// lock until its main run loop next turns, and events queued behind the
/// activation are handled before the loop turns: `TextEdit` and Script Editor
/// blocked forever on a ⌘S posted that way. The application answers
/// accessibility only from a turn of that loop, so once it reports itself
/// active, the work the activation started has finished. An application that
/// already reports itself active, or reports nothing, gives no such signal. A
/// report that does not come within `timeout` is not an error; delivery then
/// goes ahead as it would without the wait.
fn activate_then_await(
	was_active: Option<bool>,
	timeout: Duration,
	activate: impl FnOnce() -> CoreResult<()>,
	mut reports_active: impl FnMut() -> Option<bool>,
	mut wait: impl FnMut() -> CoreResult<()>,
) -> CoreResult<()> {
	activate()?;
	if was_active != Some(false) {
		return Ok(());
	}
	let deadline = Instant::now() + timeout;
	while reports_active() != Some(true) && Instant::now() < deadline {
		wait()?;
	}
	Ok(())
}

/// Where a background input's target window stands relative to the user's
/// keyboard focus.
#[derive(Debug, PartialEq, Eq)]
enum FrontTarget {
	/// Another application is frontmost.
	Background,
	/// The frontmost application's keys already went to the target when the
	/// input began ([`ax::KeyFocus::destination`]).
	Key,
	/// The target's application came to the front after the input began, so
	/// the user may just have selected another of its windows.
	CameForward,
	/// The target is another window of the frontmost application, whose key
	/// window takes the user's typing.
	UserSibling,
	/// The front process could not be read, so the target may be a non-key
	/// window of the frontmost application.
	Unknown,
}

/// The front process as background input began, read before anything about
/// its target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct EntryFront(Option<libc::pid_t>);

thread_local! {
	/// The front process a request read before its first call to the target's
	/// application, which every [`EntryFront`] of the request takes as its own
	/// ([`pin_entry_front`]).
	static PINNED_FRONT: Cell<Option<EntryFront>> = const { Cell::new(None) };
}

/// Holds the front process [`pin_entry_front`] read until it drops.
pub(crate) struct PinnedFront(());

impl Drop for PinnedFront {
	fn drop(&mut self) {
		PINNED_FRONT.set(None);
	}
}

/// Reads the user's front process now, for a request that asks the target's
/// application something before its input begins: following a rebuilt row
/// probes the ref's element, which blocks while the app is busy, and the
/// user may pick the target meanwhile. Each [`EntryFront`] of the request
/// is this read until the returned guard drops.
pub(crate) fn pin_entry_front() -> PinnedFront {
	pin_front_with(skylight::front_pid)
}

fn pin_front_with(front: impl FnOnce() -> Option<libc::pid_t>) -> PinnedFront {
	PINNED_FRONT.set(Some(EntryFront(front())));
	PinnedFront(())
}

/// Whether a request's front process is pinned ([`pin_entry_front`]).
#[cfg(test)]
pub(crate) fn entry_front_pinned() -> bool {
	PINNED_FRONT.get().is_some()
}

thread_local! {
	/// The table row an element click aims at, with its process, held until
	/// the click is posted ([`aim_at_element`]).
	static AIMED: std::cell::RefCell<Option<(CFRetained<AXUIElement>, libc::pid_t)>> =
		const { std::cell::RefCell::new(None) };
}

/// Holds the row [`aim_at_element`] took until it drops.
pub(super) struct Aimed(());

impl Drop for Aimed {
	fn drop(&mut self) {
		AIMED.with_borrow_mut(Option::take);
	}
}

/// Makes each press of the click this request posts check, right before it
/// is posted, that its point still hits the table row `element` sits in
/// ([`aimed_row_check`]): readying a background click asks the app for its
/// windows and focus, and a double click spans two presses, long enough for
/// an app that sorts its rows as it refreshes, as Activity Monitor does, to
/// move another row into the point. Read with the element's frame; an
/// element outside a row aims at none.
pub(super) fn aim_at_element(element: &AXUIElement) -> CoreResult<Aimed> {
	let row = ax::aimed_row(element)?;
	AIMED.with_borrow_mut(|aimed| *aimed = row);
	Ok(Aimed(()))
}

/// [`aim_at_element`]'s check for each press of `event`: `StaleRef` before
/// the first press, with nothing sent, and `InputFailed` before a later one,
/// once earlier presses went out, when another row is under the point.
fn aimed_row_check(event: &PointerEvent) -> impl Fn(bool) -> CoreResult<()> + use<> {
	let point = match *event {
		PointerEvent::Click { x, y, .. } => Some((x, y)),
		_ => None,
	};
	row_press_check(move || {
		point.is_none_or(|(x, y)| {
			AIMED.with_borrow(|aimed| {
				aimed
					.as_ref()
					.is_none_or(|(row, pid)| ax::row_at(row, *pid, x, y))
			})
		})
	})
}

fn row_press_check(lands: impl Fn() -> bool) -> impl Fn(bool) -> CoreResult<()> {
	let pressed = Cell::new(false);
	move |target_press| {
		let lands = lands();
		let later = pressed.get();
		if lands {
			pressed.set(later || target_press);
			return Ok(());
		}
		Err(if later {
			DesktopError::input_failed(
				"another row moved under the click's point after its first press went out; the rest \
				 of the click was not sent",
			)
		} else {
			DesktopError::stale_ref(
				"another row is now where the clicked element's row was read; nothing was sent",
			)
		})
	}
}

impl EntryFront {
	pub(super) fn now() -> Self {
		PINNED_FRONT
			.get()
			.unwrap_or_else(|| Self(skylight::front_pid()))
	}

	/// Whether `pid` was behind another application as the input began.
	pub(super) fn behind(self, pid: libc::pid_t) -> bool {
		self.0 != Some(pid)
	}

	/// Whether `pid` was behind a known front process as the input began:
	/// an unknown front app counts as the target's, as for the focus an AX
	/// write may borrow.
	pub(super) fn known_behind(self, pid: libc::pid_t) -> bool {
		self.0.is_some_and(|front| front != pid)
	}

	/// Reads the front process with `front`, then runs `probe`, the target's
	/// reads and checks that come before its focus guard. An accessibility
	/// probe blocks while the application is busy, and the user may pick the
	/// target meanwhile; read after it, the front process would show the
	/// target as the user's own front app, and the input would go into the
	/// window they just picked instead of refusing ([`front_target`]).
	pub(super) fn before<T>(
		front: impl FnOnce() -> Option<libc::pid_t>,
		probe: impl FnOnce() -> CoreResult<T>,
	) -> CoreResult<(Self, T)> {
		let entry = PINNED_FRONT.get().unwrap_or_else(|| Self(front()));
		probe().map(|value| (entry, value))
	}

	/// Whether `pid`, which was not the front process as the input began, is
	/// now (`front`): the user may have just picked one of its windows.
	fn came_forward(self, front: Option<libc::pid_t>, pid: libc::pid_t) -> bool {
		front == Some(pid) && self.0 != Some(pid)
	}

	/// Resolves `window` before sampling `front`: a window's AX lookup can
	/// block while the user brings the target forward.
	pub(super) fn require_behind(
		self,
		front: impl FnOnce() -> Option<libc::pid_t>,
		pid: libc::pid_t,
		window: impl FnOnce() -> u32,
	) -> CoreResult<()> {
		let wid = window();
		if self.came_forward(front(), pid) {
			return Err(came_forward_refusal(wid));
		}
		Ok(())
	}
}

/// The user has come to the target: it is never rerun in takeover, which
/// would take over the app they are using.
fn came_forward_refusal(wid: u32) -> DesktopError {
	DesktopError::user_intervened(format!(
		"window {wid}'s application came to the front while background input was prepared, so \
		 nothing was sent",
	))
}

/// The refusal for a target whose front state ([`front_target`]) forbids
/// making its window key behind the user's app; only an unknown front app
/// may be retried in takeover.
fn front_refusal(front: FrontTarget, wid: u32) -> DesktopError {
	match front {
		FrontTarget::UserSibling => DesktopError::user_intervened(format!(
			"window {wid} belongs to the frontmost application but is not its key window; making it \
			 key would move the user's typing there, so nothing was sent",
		)),
		FrontTarget::Unknown => DesktopError::background_unavailable(format!(
			"window {wid}: the frontmost application could not be identified, so making the window \
			 key could move the user's typing there; nothing was sent",
		)),
		FrontTarget::CameForward | FrontTarget::Background | FrontTarget::Key => {
			came_forward_refusal(wid)
		},
	}
}

fn front_target(
	entry_front: EntryFront,
	front: Option<libc::pid_t>,
	pid: libc::pid_t,
	takes_keys: impl FnOnce() -> bool,
) -> FrontTarget {
	match front {
		None => FrontTarget::Unknown,
		Some(front) if front != pid => FrontTarget::Background,
		Some(_) if entry_front.came_forward(front, pid) => FrontTarget::CameForward,
		Some(_) if takes_keys() => FrontTarget::Key,
		Some(_) => FrontTarget::UserSibling,
	}
}

/// Whether keys posted to `pid` now reach window `wid`, as `focus` shows
/// ([`ax::KeyFocus::destination`]): the window it reports focused or, while it
/// reports none, as Finder does during an inline rename, the window holding
/// the focused element or the overlay holding it.
fn keys_reach(
	focus: ax::KeyFocus,
	pid: libc::pid_t,
	wid: u32,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> bool {
	focus.destination(pid, wid, parent_of) == ax::KeyDestination::Target(pid)
}

/// Makes `wid` the key window of its background application, as that
/// application sees it, without activating it.
///
/// A background application drops pid-routed keystrokes and key equivalents,
/// and Chromium ignores its clicks, until it believes it is active. The
/// application-activated event `AppKit` builds for a real activation gives it
/// that belief, and [`activate_then_await`] waits until an inactive
/// application reports it; a press and release outside the window's
/// frame then make exactly `wid` key among its windows without reaching any
/// of its controls.
/// `WindowServer`'s front process and key-focus application, which route the
/// user's keystrokes and key equivalents, stay with the user's app. In the
/// frontmost application itself, nothing is posted: the target already takes
/// its keys, or making it key would move the user's typing, so the input
/// refuses.
/// `entry_front` is the front process read as the input began
/// ([`EntryFront`]); a target that has come forward since then refuses,
/// because the user may have just picked the window that would receive the
/// input.
///
/// `focus_in_overlay` says the caller has seen the application's keyboard
/// focus in an overlay window attached to `wid`, or in `wid` as one, such as
/// Finder's inline rename field or a popover: the target then counts as the
/// frontmost application's key window, and in a background application the
/// activation goes out without the press, which would make `wid` key and so
/// end that overlay's editing. `purpose` identifies the input that needs the
/// window key; keyboard input alone skips the press when it is already key.
///
/// Returns whether the activation step ran. The user can bring the target app
/// forward at any moment, which would turn the step into a key-window switch
/// in the app they type into, so before the press the front process is read
/// again and `visit`, the guard's record of the user coming to the target, is
/// checked ([`still_behind_user`]); callers check again through
/// [`recheck_background`] before each later step.
pub(super) fn make_key_in_background(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	entry_front: EntryFront,
	focus_in_overlay: bool,
	purpose: KeyPurpose,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<bool> {
	let takes_keys =
		|| focus_in_overlay || keys_reach(ax::key_focus(pid), pid, wid, skylight::window_parent);
	match front_target(entry_front, skylight::front_pid(), pid, takes_keys) {
		FrontTarget::Background => {},
		FrontTarget::Key => return Ok(false),
		refused => return Err(front_refusal(refused, wid)),
	}
	let context = skylight::sender_connection()?;
	activate_in_background(source, pid, wid, context)?;
	still_behind_user(pid, wid, visit)?;
	let is_key =
		|| key_without_press(wid, ax::focused_window_id(pid), || ax::window_content(pid, window));
	let press = |event_type: CGEventType, number: i64| -> CoreResult<()> {
		let event = activating_press(source, wid, window, context, event_type, number)?;
		skylight::post_activation(pid, &event)
	};
	activating_presses(purpose, focus_in_overlay, is_key, press)?;
	Ok(true)
}

/// The input for which [`make_key_in_background`] prepares the window, which
/// decides whether it posts the activating press: a press, even one outside
/// every control, lets the application order that window in front, over the
/// user's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KeyPurpose {
	/// Keys, typed text and held keys: pressed only while the target is not
	/// already its application's key window ([`key_without_press`]). Keys go
	/// to the process, which hands them to that window once it believes it is
	/// active, so the activation event alone delivers them.
	Keyboard,
	/// Pointer input, which goes to the window under the press: always
	/// pressed.
	Pointer,
	/// Menus, which need the window key whatever the application thought
	/// before: always pressed.
	Menu,
}

/// Whether keys for window `wid` can go out without the activating press:
/// its application reports it as the focused window (`focused`), and it
/// draws its own content. A window another process draws (`content`), a
/// system Open or Save panel or its sheet, keeps the press, since that
/// process reports focus only once the panel is key ([`key_process`]).
fn key_without_press(
	wid: u32,
	focused: Option<u32>,
	content: impl FnOnce() -> ax::WindowContent,
) -> bool {
	focused == Some(wid) && matches!(content(), ax::WindowContent::Own)
}

/// Posts the activating press before the caller prepares its input, never
/// into an overlay holding the focus (`focus_in_overlay`), whose editing it
/// would end, and for [`KeyPurpose::Keyboard`] only when `is_key` finds the
/// target is not its application's key window. `is_key` reads the focused
/// window after the activation event and the check that the user did not
/// come to the target, inside the same guard the keys are posted under; the
/// keys go out only once [`await_key_destination`] and then, before every
/// press, [`keys_still_reach`] find the target still key, so a key window
/// that changes after this read stops the keys rather than sending them to
/// another window.
fn activating_presses(
	purpose: KeyPurpose,
	focus_in_overlay: bool,
	is_key: impl FnOnce() -> bool,
	press: impl Fn(CGEventType, i64) -> CoreResult<()>,
) -> CoreResult<()> {
	if focus_in_overlay || (purpose == KeyPurpose::Keyboard && is_key()) {
		return Ok(());
	}
	press(CGEventType::LeftMouseDown, 1)?;
	let release = control::cleanup(|| press(CGEventType::LeftMouseUp, 2));
	skylight::after_cleanup(Ok(()), release)
}

/// Tells background process `pid` it is active with window `wid` key, as
/// `AppKit` does for a real activation, through the connection `context`,
/// and gives it until [`ACTIVE_STATE_TIMEOUT`] to report it
/// ([`activate_then_await`]). `WindowServer`'s front process stays the user's.
fn activate_in_background(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	context: i64,
) -> CoreResult<()> {
	let activate = || -> CoreResult<()> {
		let activated = CGEvent::new(Some(source))
			.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz activation event"))?;
		CGEvent::set_type(Some(&activated), CGEventType(APPKIT_DEFINED_EVENT));
		CGEvent::set_flags(Some(&activated), CGEventFlags::from_bits_retain(ACTIVATION_FLAGS));
		skylight::set_fields(&activated, &[
			(FIELD_WINDOW_NUMBER, i64::from(wid)),
			(FIELD_WINDOW_CONTEXT, context),
			(FIELD_APPKIT_SUBTYPE, APPLICATION_ACTIVATED),
		])?;
		skylight::post_activation(pid, &activated)
	};
	activate_then_await(
		ax::reports_active(pid),
		ACTIVE_STATE_TIMEOUT,
		activate,
		|| ax::reports_active(pid),
		|| control::wait(KEY_WINDOW_POLL),
	)
}

/// Refuses once the target's application is frontmost (or the front process
/// is unknown), or the user came to it (`visit`), after
/// [`make_key_in_background`] judged it a background app.
fn still_behind_user(
	pid: libc::pid_t,
	wid: u32,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<()> {
	recheck_background(true, pid, wid, skylight::front_pid, || visit.happened(), || Ok(()))
}

/// The check before each later press or command of background input for
/// window `wid` of `pid`: `target_holds` must pass, and then, when
/// [`make_key_in_background`] found the application behind the user's
/// (`prepared`), the user must not have come to it since: `visited` reads the
/// focus guard's record of that, which stays set once the user has left the
/// target again, and `front` reads the front process now, which the guard
/// polls only every few milliseconds. The guard itself only stands down when
/// the user brings the target forward, so this is what keeps the input from
/// following them into the window they picked. Both are read last, as close
/// to the input as they can be.
pub(super) fn recheck_background(
	prepared: bool,
	pid: libc::pid_t,
	wid: u32,
	front: impl FnOnce() -> Option<libc::pid_t>,
	visited: impl FnOnce() -> bool,
	target_holds: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	target_holds()?;
	if !prepared {
		return Ok(());
	}
	let front = front();
	if visited() || front == Some(pid) {
		return Err(DesktopError::user_intervened(format!(
			"window {wid}'s application came to the front during background input; no further input \
			 was sent; inspect the window",
		)));
	}
	if !left_background(front, pid) {
		return Ok(());
	}
	Err(DesktopError::background_unavailable(format!(
		"the front application could not be identified during background input, so window {wid}'s \
		 application may be in front; nothing was sent",
	)))
}

const fn left_background(front: Option<libc::pid_t>, pid: libc::pid_t) -> bool {
	match front {
		Some(front) => front == pid,
		None => true,
	}
}

/// Window-local point of the presses sent outside a window's frame: the one
/// that makes it key and [`background_left_click`]'s first. A resizable
/// window takes a press just outside its frame as the start of a resize, and
/// on macOS 27 it takes the point from this stamp: the window followed the
/// next press's location, or replayed the press to the view the input reached.
const OUTSIDE_WINDOW: CGPoint = CGPoint::new(-10_000.0, -10_000.0);

/// The press (`event_type` down) or release that makes window `wid` key: one
/// point beyond its top-left corner on the screen, stamped clear of its
/// resize edge.
fn activating_press(
	source: &CGEventSource,
	wid: u32,
	window: &DesktopWindow,
	context: i64,
	event_type: CGEventType,
	number: i64,
) -> CoreResult<CFRetained<CGEvent>> {
	let location = CGPoint::new(f64::from(window.x) - 1.0, f64::from(window.y) - 1.0);
	let event = mouse_event(source, event_type, location, CGMouseButton::Left)?;
	skylight::set_fields(&event, &[
		(FIELD_MOUSE_EVENT_NUMBER, number),
		(FIELD_CLICK_STATE, 1),
		(FIELD_PRESSURE, 255),
		(FIELD_BUTTON_NUMBER, 0),
		(FIELD_SUBTYPE, SUBTYPE_TOUCH),
		(FIELD_WINDOW_NUMBER, i64::from(wid)),
		(FIELD_WINDOW_CONTEXT, context),
		(FIELD_WINDOW_UNDER_POINTER, i64::from(wid)),
		(FIELD_WINDOW_UNDER_POINTER_THAT_CAN_HANDLE, i64::from(wid)),
	])?;
	skylight::set_window_location(&event, OUTSIDE_WINDOW)?;
	Ok(event)
}

/// Waits until `pid` reports `wid` as its focused window; the application
/// handles [`make_key_in_background`]'s events asynchronously.
pub(super) fn await_key_window(pid: libc::pid_t, wid: u32) -> CoreResult<bool> {
	let deadline = Instant::now() + KEY_WINDOW_TIMEOUT;
	loop {
		if ax::focused_window_id(pid) == Some(wid) {
			return Ok(true);
		}
		if Instant::now() >= deadline {
			return Ok(false);
		}
		control::wait(KEY_WINDOW_POLL)?;
	}
}

/// Lets `WindowServer` apply a pointer warp before HID input at the new
/// location, and lets the target consume a click before focus or the pointer
/// moves on.
pub(super) const POINTER_SETTLE: Duration = Duration::from_millis(40);
/// Press-to-release gap: an `NSButton` press enters a tracking loop that can
/// miss a release arriving before its first poll.
const PRESS_GAP: Duration = Duration::from_millis(28);
const MULTI_CLICK_GAP: Duration = Duration::from_millis(80);
const KEY_GAP: Duration = Duration::from_millis(8);
/// Wait after a background shortcut before asking its application for a
/// reply. A save that blocks `TextEdit` already does so at this point.
const SHORTCUT_REPLY_DELAY: Duration = Duration::from_millis(100);
/// How long that application has to reply before it counts as not answering.
const SHORTCUT_REPLY_TIMEOUT_SECONDS: f32 = 1.5;
/// Pacing between the dragged events of a background drag, one 60 Hz frame.
const DRAG_STEP_GAP: Duration = Duration::from_millis(16);
/// Wait at the end point before a background drag's release, so the target
/// handles the last move as a move rather than coalescing it into the release.
const DRAG_RELEASE_GAP: Duration = Duration::from_millis(50);
/// Key pacing for a device that samples HID report state, which loses a key
/// transition shorter than its report interval; a search field that reacts
/// to every key needs more than one interval.
const REPORT_KEY_GAP: Duration = Duration::from_millis(60);
/// Shift's hold and the pause after its release in [`prime_reports`]: the
/// value measured restoring background taps after a takeover activated
/// iPhone Mirroring. [`REPORT_KEY_GAP`]'s shorter value was measured for
/// ordinary keys on such a device, not for this.
const PRIMER_KEY_GAP: Duration = Duration::from_millis(120);
/// Press length, and pointer settle, of a tap on such a device.
const TAP_HOLD: Duration = Duration::from_millis(60);
/// How long raising an occluded target may take to become visible to
/// hit-testing.
const UNCOVER_TIMEOUT: Duration = Duration::from_millis(300);
/// Largest pixel delta per axis in one wheel event of an ordinary scroll.
const MAX_WHEEL_STEP: u32 = 30;
/// Upper bound on the wheel events of one scroll, which keeps the wheel train
/// under about 0.6 s; beyond 1200 px the events grow instead.
const MAX_WHEEL_EVENTS: u32 = 40;
/// Upper bound on the wheel events of one iPhone Mirroring scroll, whose
/// device moves each event only so far: up to 6000 px goes out in steps of at
/// most 30 px per axis, about 3.3 s of paced waits under the input lease. A
/// longer scroll keeps 200 events, some of them over 30 px per axis, which
/// the phone was not measured with.
const MAX_REPORT_WHEEL_EVENTS: u32 = 200;
/// Pacing between the wheel events of one scroll, roughly one 60 Hz frame
/// like a physical wheel's detents.
const WHEEL_STEP_GAP: Duration = Duration::from_millis(16);
/// Distances from the scroll point of the `MouseMoved` primer's moves, in
/// order. They lie on the side of the point facing the target window's
/// centre, and the farthest is hit-tested before a takeover scroll.
const PRIMER_OFFSETS: [f64; 3] = [2.0, 1.0, 0.0];
/// Spacing of the primer's moves.
const PRIMER_GAP: Duration = Duration::from_millis(20);
/// Wait after the primer for the surface under the pointer to take the new
/// position before the first wheel.
const PRIMER_SETTLE: Duration = Duration::from_millis(50);

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	#[link_name = "CGEventSourceSetLocalEventsSuppressionInterval"]
	fn set_local_events_suppression_interval(source: *mut CGEventSource, seconds: f64);
	#[link_name = "CGEventSourceSetLocalEventsFilterDuringSuppressionState"]
	fn set_local_events_filter_during_suppression_state(
		source: *mut CGEventSource,
		filter: u32,
		state: u32,
	);
	#[link_name = "CGEventCreateKeyboardEvent"]
	fn create_keyboard_event(source: *mut CGEventSource, keycode: u16, down: bool) -> *mut CGEvent;
	#[link_name = "CGEventSetTimestamp"]
	fn set_event_timestamp(event: *mut CGEvent, timestamp: u64);
	#[link_name = "CGEventSourceFlagsState"]
	fn source_flags_state(state: i32) -> u64;
	#[cfg(test)]
	#[link_name = "CGEventSourceGetLocalEventsSuppressionInterval"]
	fn get_local_events_suppression_interval(source: *mut CGEventSource) -> f64;
	#[cfg(test)]
	#[link_name = "CGEventSourceGetLocalEventsFilterDuringSuppressionState"]
	fn get_local_events_filter_during_suppression_state(
		source: *mut CGEventSource,
		state: u32,
	) -> u32;
	#[cfg(test)]
	#[link_name = "CGEventKeyboardGetUnicodeString"]
	fn keyboard_get_unicode_string(
		event: *mut CGEvent,
		capacity: usize,
		length: *mut usize,
		units: *mut u16,
	);
	#[cfg(test)]
	#[link_name = "CGEventGetTimestamp"]
	fn get_event_timestamp(event: *mut CGEvent) -> u64;
}

pub(super) fn source() -> CoreResult<CFRetained<CGEventSource>> {
	event_source(CGEventSourceStateID::HIDSystemState)
}

fn event_source(state: CGEventSourceStateID) -> CoreResult<CFRetained<CGEventSource>> {
	let source = CGEventSource::new(state)
		.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz input event source"))?;
	// SAFETY: `source` is a live CGEventSource and both setters accept these
	// documented masks/states.
	unsafe {
		set_local_events_suppression_interval(
			std::ptr::from_ref::<CGEventSource>(&source).cast_mut(),
			0.0,
		);
		set_local_events_filter_during_suppression_state(
			std::ptr::from_ref::<CGEventSource>(&source).cast_mut(),
			LOCAL_EVENT_FILTER,
			SUPPRESSION_INTERVAL,
		);
		set_local_events_filter_during_suppression_state(
			std::ptr::from_ref::<CGEventSource>(&source).cast_mut(),
			LOCAL_EVENT_FILTER,
			REMOTE_MOUSE_DRAG,
		);
	}
	Ok(source)
}

fn modifier_flags(modifiers: Modifiers) -> CGEventFlags {
	let mut flags = CGEventFlags::empty();
	if modifiers.ctrl {
		flags |= CGEventFlags::MaskControl;
	}
	if modifiers.alt {
		flags |= CGEventFlags::MaskAlternate;
	}
	if modifiers.shift {
		flags |= CGEventFlags::MaskShift;
	}
	if modifiers.meta {
		flags |= CGEventFlags::MaskCommand;
	}
	flags
}

const fn button_types(
	button: MouseButton,
) -> (CGMouseButton, CGEventType, CGEventType, CGEventType, i64) {
	match button {
		MouseButton::Left => (
			CGMouseButton::Left,
			CGEventType::LeftMouseDown,
			CGEventType::LeftMouseUp,
			CGEventType::LeftMouseDragged,
			0,
		),
		MouseButton::Right => (
			CGMouseButton::Right,
			CGEventType::RightMouseDown,
			CGEventType::RightMouseUp,
			CGEventType::RightMouseDragged,
			1,
		),
		MouseButton::Middle => (
			CGMouseButton::Center,
			CGEventType::OtherMouseDown,
			CGEventType::OtherMouseUp,
			CGEventType::OtherMouseDragged,
			2,
		),
	}
}

/// Background pointer input for window `wid` of `pid`. The events go to the
/// process and window that take the window's input, which `owner` reads
/// ([`input_owner`], through [`pointer_owner`]) and which also shows any menu
/// they open; making the window key still goes to its own application.
/// `in_overlay` says `wid` is a sheet or popover on the application's focused
/// window ([`takes_overlay_focus`]), so a left click sends only the
/// activation, without the press outside its frame that would close a popover
/// or reach the window the sheet is attached to. Each press of a left click
/// that made the window key first passes [`recheck_background`], with `visit`
/// from the focus guard.
fn background_pointer(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	event: PointerEvent,
	menu: Option<&[String]>,
	entry_front: EntryFront,
	owner: impl FnOnce() -> CoreResult<(libc::pid_t, u32)>,
	in_overlay: bool,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<()> {
	let prepare = || {
		make_key_in_background(
			source,
			pid,
			wid,
			window,
			entry_front,
			in_overlay,
			KeyPurpose::Pointer,
			visit,
		)
	};
	let (prepared, (to, to_wid)) = pointer_owner(&event, prepare, owner)?;
	let menu_pid = to;
	let background = skylight::front_pid() != Some(pid);
	let timeout = menu_watch(window, &event, background, menu.is_some(), || {
		presses_menu_control(&event, pid, menu_pid)
	})?;
	let pressed = match &event {
		PointerEvent::Drag { .. } | PointerEvent::Hold { .. } => {
			left_press(&event).and_then(|(x, y)| ax::drag_control::pressed_at(to, x, y))
		},
		_ => None,
	};
	refuse_drag_source(window, &event, |_, _| pressed.as_ref().and_then(|pressed| pressed.role()))?;
	let before = match timeout {
		Some(_) => Some(capture::menu_windows(menu_pid).ok_or_else(|| {
			DesktopError::background_unavailable(format!(
				"cannot list the open menus of window {} ({}), so a menu this {} opens could not be \
				 closed; nothing was sent",
				window.id,
				window.app,
				pointer_kind(&event),
			))
		})?),
		None => None,
	};
	ax::open_menu::guard(
		ax::open_menu::Press::Pointer { kind: pointer_kind(&event), window },
		before.as_deref(),
		menu,
		|| {
			background_gesture(
				source,
				pid,
				wid,
				window,
				event,
				entry_front,
				(to, to_wid),
				pressed,
				prepared,
				in_overlay,
				visit,
				&skylight_post,
			)
		},
		|before, path| {
			// The user may have brought the target forward while its menu
			// appeared.
			let holds = || {
				recheck_background(
					entry_front.behind(pid),
					pid,
					wid,
					skylight::front_pid,
					|| visit.happened(),
					|| Ok(()),
				)
			};
			ax::open_menu::settle(menu_pid, pid, before, path, timeout.unwrap_or_default(), holds)
		},
	)
}

/// How long background `event` waits for a menu it may open, or `None` when
/// it opens none: in an application behind the user's (`background`), a
/// secondary press may open a context menu, and a left press on a menu button
/// or popup button (`on_menu_control`) opens its menu; any click with a `menu`
/// path to choose waits for its menu wherever it opens. A frontmost
/// application's menu stays open for the next call, as the user's would. A
/// mouse hold, drag or multi-click on such a control refuses before its gesture
/// is posted: the menu opens on the first press and keeps the keyboard from the
/// user's app until the hold, the stroke or the later clicks end, and only then
/// could it be closed.
fn menu_watch(
	window: &DesktopWindow,
	event: &PointerEvent,
	background: bool,
	menu: bool,
	on_menu_control: impl FnOnce() -> bool,
) -> CoreResult<Option<Duration>> {
	if may_open_context_menu(event) {
		return Ok((background || menu).then_some(ax::open_menu::CONTEXT_MENU_TIMEOUT));
	}
	let on_control = on_menu_control();
	let gesture = match event {
		PointerEvent::Click { count, .. } if *count > 1 => {
			Some((format!("these {count} clicks"), "end", "were"))
		},
		PointerEvent::Hold { .. } => Some(("this mouse hold".to_string(), "ends", "was")),
		PointerEvent::Drag { .. } => Some(("this drag".to_string(), "ends", "was")),
		_ => None,
	};
	if on_control && let Some((gesture, ends, was)) = gesture {
		return Err(DesktopError::background_unavailable(format!(
			"window {} ({}) has a menu button or popup button where {gesture} presses, and its menu \
			 would open on the first press and keep the keyboard from the user's app until {gesture} \
			 {ends}, so {gesture} {was} not sent; to choose an item in the background, click the \
			 control once with the item's path as the menu option, e.g. menu: [\"<item>\"]",
			window.id, window.app,
		)));
	}
	Ok((menu || on_control).then_some(ax::open_menu::CONTROL_MENU_TIMEOUT))
}

/// Runs `press`, background keys for `window` of `pid` that go to process
/// `to` ([`key_process`]), with the element holding keyboard focus as the
/// guard for a menu they open ([`key_menu_guarded`]).
fn guard_key_menu(
	window: &DesktopWindow,
	keys: &[KeyName],
	(pid, to): (libc::pid_t, libc::pid_t),
	press: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	key_menu_guarded(
		window,
		keys,
		|| skylight::front_pid() != Some(pid),
		|| ax::open_menu::focused_role(to),
		|| capture::menu_windows(to),
		press,
		|before| {
			ax::open_menu::settle(to, pid, before, None, ax::open_menu::KEY_MENU_TIMEOUT, || Ok(()))
		},
	)
}

/// Background keys never leave a menu open, as a background click on a menu
/// button or popup button does not: Space or an up or down arrow on such a
/// control (`role`, read only for those keys) opens its menu, which takes the
/// user's keyboard while it is open. When another application is frontmost
/// (`background`), the target's menu windows are listed (`menus`) before
/// `press` and a menu it opened is closed again (`settle`); the call then
/// fails as a partial delivery that lists the items and names the press or
/// click that chooses one, since keys carry no item path. A frontmost
/// application's menu stays open for the next call, as the user's would, and
/// every other key is posted as before, with nothing read.
fn key_menu_guarded(
	window: &DesktopWindow,
	keys: &[KeyName],
	background: impl FnOnce() -> bool,
	role: impl FnOnce() -> Option<String>,
	menus: impl FnOnce() -> Option<Vec<u32>>,
	press: impl FnOnce() -> CoreResult<()>,
	settle: impl FnOnce(&[u32]) -> CoreResult<ax::open_menu::Settled>,
) -> CoreResult<()> {
	// A missing focus or unreadable role is not proof that no menu can open.
	let mut unknown_role = false;
	let may_open = ax::open_menu::keys_may_open(keys, || {
		if !background() {
			return None;
		}
		let role = role();
		unknown_role = role.is_none();
		role
	});
	if !may_open && !unknown_role {
		return press();
	}
	let before = menus().ok_or_else(|| {
		DesktopError::background_unavailable(format!(
			"cannot list the open menus of window {} ({}), so a menu this key press opens could not \
			 be closed; nothing was sent",
			window.id, window.app,
		))
	})?;
	let chord = chord_label(keys);
	ax::open_menu::guard(
		ax::open_menu::Press::Keys { chord: &chord, window },
		Some(&before),
		None,
		press,
		|before, _| settle(before),
	)
}

/// The popup button about to take keys that type ahead (`types_ahead`):
/// `element`, or the element of `pid` holding keyboard focus
/// ([`ax::type_ahead::watch`]). Other keys read nothing. Once the keys went
/// out the popup is marked, so the session's next read of it waits for the
/// option the letters choose; the call itself returns as for any key.
fn watch_type_ahead(
	types_ahead: bool,
	element: Option<&AXUIElement>,
	pid: libc::pid_t,
) -> Option<ax::type_ahead::Pending> {
	types_ahead
		.then(|| ax::type_ahead::watch(element, pid))
		.flatten()
}

/// `keys` as a chord's name in errors, such as "alt+down".
fn chord_label(keys: &[KeyName]) -> String {
	keys
		.iter()
		.map(|key| match key {
			KeyName::Char(' ') => "space".to_string(),
			KeyName::Char(character) => character.to_string(),
			key => format!("{key:?}").to_lowercase(),
		})
		.collect::<Vec<_>>()
		.join("+")
}

/// Keys held in the background on a focused menu button or popup button
/// would open its menu on the first press and keep the keyboard from the
/// user's app until the hold ends, as a mouse hold on one would
/// ([`menu_watch`]): such a hold (`keys` that can open the menu of the
/// focused control's `role`, read only when another application is frontmost,
/// `background`) is refused before anything is sent.
fn refuse_key_menu_hold(
	window: &DesktopWindow,
	keys: &[KeyName],
	background: impl FnOnce() -> bool,
	role: impl FnOnce() -> Option<String>,
) -> CoreResult<()> {
	if !ax::open_menu::keys_may_open(keys, || if background() { role() } else { None }) {
		return Ok(());
	}
	Err(DesktopError::background_unavailable(format!(
		"window {} ({}) has keyboard focus on a menu button or popup button, and holding {} would \
		 open its menu on the first press and keep the keyboard from the user's app until the hold \
		 ends, so nothing was sent; to choose an item in the background, click the control once \
		 with the item's path as the menu option, e.g. menu: [\"<item>\"]",
		window.id,
		window.app,
		chord_label(keys),
	)))
}

/// Roles of controls that track a left-button drag themselves and never begin
/// a drag-and-drop session.
const DRAG_TRACKING_ROLES: [&str; 5] =
	["AXSlider", "AXScrollBar", "AXSplitter", "AXValueIndicator", "AXIncrementor"];

/// Refuses a background left-button drag or mouse hold on `window` before
/// anything is posted, unless the element at its start point (`role_at`)
/// tracks the drag itself ([`DRAG_TRACKING_ROLES`]). A press elsewhere can
/// pick up an item (a file, a row, an image, selected text) and begin a
/// drag-and-drop session, which macOS completes from the user's real pointer
/// as well as from the routed events: on macOS 26.5 a Finder file followed a
/// user's moving pointer into their own Finder window and onto the Desktop,
/// and going back to the start once the session began did not keep it out
/// (1 in 2 on an 11-point path). Which elements begin such a session is up to
/// each application, so only the known trackers are let through; a drag across
/// native text has already been made as a selection ([`drag_selection`]).
fn refuse_drag_source<'a>(
	window: &DesktopWindow,
	event: &PointerEvent,
	role_at: impl FnOnce(f64, f64) -> Option<&'a str>,
) -> CoreResult<()> {
	let (x, y) = match event {
		PointerEvent::Hold { x, y, button: MouseButton::Left, .. } => (*x, *y),
		PointerEvent::Drag { path, button: MouseButton::Left, .. }
			if let Some(&start) = path.first() =>
		{
			start
		},
		_ => return Ok(()),
	};
	let role = role_at(x, y);
	if role.is_some_and(|role| DRAG_TRACKING_ROLES.contains(&role)) {
		return Ok(());
	}
	let element = role.map_or_else(
		|| "an element accessibility does not identify".to_string(),
		|role| format!("an {role}"),
	);
	Err(DesktopError::background_unavailable(format!(
		"the {} on window {} ({}) starts on {element}, where a press can pick up an item for drag \
		 and drop, which macOS completes from the user's real pointer and could drop into the \
		 user's own window; background drags and holds run only on sliders, scroll bars, splitters \
		 and steppers, and a drag across the text of one native text view selects it; nothing was \
		 sent",
		pointer_kind(event),
		window.id,
		window.app,
	)))
}

/// Whether `event` presses the left button on a menu button or popup button
/// drawn by `owner` (the window's application, or the process drawing its
/// content) while another application than `pid` is frontmost; the control
/// opens its menu on the press. Other gestures pay no accessibility hit-test.
fn presses_menu_control(event: &PointerEvent, pid: libc::pid_t, owner: libc::pid_t) -> bool {
	let Some((x, y)) = left_press(event) else {
		return false;
	};
	skylight::front_pid() != Some(pid) && ax::open_menu::opens_menu_at(owner, x, y)
}

/// Where `event` presses the left button: a click's point, or the point a
/// mouse hold or drag starts at.
fn left_press(event: &PointerEvent) -> Option<(f64, f64)> {
	match event {
		PointerEvent::Click { x, y, button: MouseButton::Left, .. }
		| PointerEvent::Hold { x, y, button: MouseButton::Left, .. } => Some((*x, *y)),
		PointerEvent::Drag { path, button: MouseButton::Left, .. } => path.first().copied(),
		_ => None,
	}
}

/// The window and window number that background `event` on `window` (number
/// `wid` of `pid`) reaches. A sheet or popover is a window of its own, but its
/// elements report the window it is attached to as theirs, so input for a
/// point inside it goes to the attached window on top there.
fn attached_window(
	capture: &MacCapture,
	window: DesktopWindow,
	pid: libc::pid_t,
	wid: u32,
	event: &PointerEvent,
) -> CoreResult<(DesktopWindow, u32)> {
	let Some(point) = pressed_point(event) else {
		return Ok((window, wid));
	};
	let windows = capture.windows_of(pid)?;
	match attached_at(wid, point, &windows, skylight::window_parent) {
		Some(overlay) => Ok((overlay.clone(), window_identity(overlay)?.1)),
		None => Ok((window, wid)),
	}
}

/// Refuses background `event` on window `target` when it presses the left
/// button on a menu button or popup button ([`presses_menu_control`]): a click
/// lands there, a mouse hold or a drag starts there, and the control would
/// open its menu, which takes the user's keyboard while it is open. A window
/// whose input goes nowhere is left for the input itself to refuse.
pub(super) fn refuse_menu_press(
	target: &Target,
	event: &PointerEvent,
	capture: &MacCapture,
) -> CoreResult<()> {
	let Target::Window(id) = target else {
		return Ok(());
	};
	if left_press(event).is_none() {
		return Ok(());
	}
	let window = capture.window(id)?;
	let (pid, wid) = window_identity(&window)?;
	let (window, wid) = attached_window(capture, window, pid, wid, event)?;
	menu_press_verdict(skylight::front_pid, pid, wid, || {
		let (owner, _) =
			input_owner(pid, wid, ax::window_content(pid, &window), ax::focused_window_id).ok()?;
		if !presses_menu_control(event, pid, owner) {
			return None;
		}
		let verb = if matches!(event, PointerEvent::Click { .. }) {
			"lands"
		} else {
			"starts"
		};
		Some(DesktopError::background_unavailable(format!(
			"the {} on window {} ({}), which {verb} on a menu button or popup button, would open its \
			 menu; nothing was sent",
			pointer_kind(event),
			window.id,
			window.app,
		)))
	})
}

/// [`refuse_menu_press`]'s verdict: `probe`'s refusal, if any. Its
/// accessibility probes block while the application is busy, and the user may
/// pick the target meanwhile, which the input that follows would not see once
/// the target is in front; so the front process is read before them
/// ([`EntryFront::before`]) and again after.
fn menu_press_verdict(
	front: impl Fn() -> Option<libc::pid_t>,
	pid: libc::pid_t,
	wid: u32,
	probe: impl FnOnce() -> Option<DesktopError>,
) -> CoreResult<()> {
	let (entry, refusal) = EntryFront::before(&front, || Ok(probe()))?;
	if let Some(refusal) = refusal {
		return Err(refusal);
	}
	entry.require_behind(front, pid, || wid)
}

/// Posts background pointer `event` for window `wid` of `pid` to `to_wid` of
/// `to`, the process and window that take its input. Held presses ready
/// `wid` in its own application first ([`prepare_press`]), without the press
/// outside its frame when it is a sheet or popover holding the focus
/// (`in_overlay`); their events go out through `post`, which is
/// [`skylight_post`] outside tests, and each key they hold first passes the
/// checks typing makes before every key ([`guarded_keys`]).
fn background_gesture(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	event: PointerEvent,
	entry_front: EntryFront,
	(to, to_wid): (libc::pid_t, u32),
	pressed: Option<ax::drag_control::Pressed>,
	prepared: bool,
	in_overlay: bool,
	visit: skylight::TargetVisit<'_>,
	post: Post<'_>,
) -> CoreResult<()> {
	// Every pointer kind goes through the same check right before it posts.
	let rechecks = pointer_rechecks(
		(prepared, rechecks_report_sent(&event)),
		entry_front,
		(pid, wid, &window.app),
		skylight::front_pid,
		|| visit.happened(),
	);
	// A click aimed at a table row checks the row is still under its point.
	let rows = aimed_row_check(&event);
	let before_post = || {
		rechecks()?;
		rows(true)
	};
	match event {
		PointerEvent::Click { x, y, button: MouseButton::Left, count, modifiers } => {
			background_left_click(
				source,
				to,
				to_wid,
				window,
				(x, y, count),
				modifier_flags(modifiers),
				|target_press| {
					rechecks()?;
					rows(target_press)
				},
				skylight::post_routed,
			)
		},
		PointerEvent::Click { x, y, button, count, modifiers } => {
			rechecks()?;
			background_button_click(
				source,
				to,
				to_wid,
				window,
				(x, y, button, count),
				modifier_flags(modifiers),
				before_post,
			)
		},
		PointerEvent::Move { x, y } => {
			before_post()?;
			post_hover(source, to, to_wid, window, x, y)
		},
		PointerEvent::Scroll { x, y, dx, dy } => {
			before_post()?;
			background_scroll(source, to, to_wid, window, x, y, dx, dy)
		},
		PointerEvent::Drag { path, button, modifiers, mut keys } => {
			control::add_modifiers(&mut keys, modifiers);
			let path = path
				.iter()
				.map(|&(x, y)| point(x, y))
				.collect::<CoreResult<Vec<_>>>()?;
			if path.len() < 2 {
				return Err(DesktopError::input_failed("drag path must contain at least two points"));
			}
			// The control a left drag starts on, read before anything posts.
			let tracked = pressed.and_then(|pressed| pressed.control());
			let (start, end) = (path[0], path[path.len() - 1]);
			let proof =
				prepare_press(source, pid, wid, window, button, &keys, entry_front, in_overlay, visit)?;
			before_post()?;
			let key_guard = || held_key_check(pid, wid, proof, &before_post);
			let post = guarded_keys(post, &key_guard);
			background_drag(source, to, to_wid, window, &path, button, &keys, &post)?;
			let Some((control, before)) = tracked else {
				note_unread_drag();
				return Ok(());
			};
			// The value under `at` on a native control's straight-line scale; a
			// vertical scroll bar runs from the top.
			let scale = |at: CGPoint| {
				control.frame.zip(control.range).map(|(frame, range)| {
					let value = slider_value_at(frame, range, control.vertical, at);
					if control.vertical && control.role == "AXScrollBar" {
						range.0 + range.1 - value
					} else {
						value
					}
				})
			};
			let drag = TrackedDrag {
				role: &control.role,
				before,
				range: control.range,
				tolerance: control
					.frame
					.zip(control.range)
					.map_or(0.0, |(frame, range)| value_tolerance(frame, range, control.vertical)),
				pressed: scale(start),
				target: scale(end),
				moved: control.movement(end.x - start.x, end.y - start.y) >= 1.0,
			};
			let steppable = control.steps.zip(control.range);
			match drag_check(&drag, !keys.is_empty(), steppable.is_some()) {
				DragCheck::Unread => {
					note_unread_drag();
					Ok(())
				},
				DragCheck::Confirm => {
					// A web slider, read here when the drag held keys, publishes
					// what the drag did only once a hit test reaches it
					// ([`ax::drag_control::Control::publish`]): hit-test it on its
					// track under the path's end before reading.
					if control.steps.is_some() {
						control.track_point(to, end.x, end.y);
					}
					tracked_drag_outcome(window, &drag, || control.value(), control::settle)
				},
				DragCheck::StepOn => {
					let Some((frame, range)) = steppable else {
						return Ok(());
					};
					let target = slider_value_at(frame, range, control.vertical, end);
					let pressed = slider_value_at(frame, range, control.vertical, start);
					let tolerance = value_tolerance(frame, range, control.vertical);
					// A slider with no thumb position: the point on its track under
					// the path's end. Hit-testing it makes Chromium publish what the
					// drag did to the value
					// ([`ax::drag_control::Control::publish`]).
					let track = control
						.distance_to(end.x, end.y)
						.is_none()
						.then(|| control.track_point(to, end.x, end.y))
						.flatten();
					let after = after_web_drag(
						before,
						pressed,
						range,
						tolerance,
						|| control.distance_to(end.x, end.y),
						|| control.value(),
						control::settle,
					);
					if after == AfterWebDrag::Done {
						return Ok(());
					}
					let thumb = control.distance_to(end.x, end.y);
					// The drag went out: a refusal from here on says so.
					let recheck = || {
						control::check()?;
						pointer_recheck(
							(prepared, true),
							entry_front,
							(pid, wid, &window.app),
							skylight::front_pid,
							|| visit.happened(),
						)
						.map_err(sent_refusal)
					};
					let step = |up| {
						control::intervention::check_press()?;
						control.step(up)
					};
					if let Some(distance) = thumb {
						return step_slider_geometry(
							window,
							target,
							distance,
							recheck,
							step,
							|| control.value(),
							|| control.distance_to(end.x, end.y),
							control::settle,
						);
					}
					// Without a thumb position, a press on the track where the path
					// ends sets the value the page's own scale has there. The
					// slider must still be what is under that point when it goes.
					let press = track.map(|(x, y)| {
						let recheck = &recheck;
						let control = &control;
						move || {
							// Before the hover that primes the press, too.
							recheck()?;
							background_left_click(
								source,
								to,
								to_wid,
								window,
								(x, y, 1),
								CGEventFlags::empty(),
								slider_press_check(window, &control.role, recheck, || {
									control.track_point(to, end.x, end.y) == Some((x, y))
								}),
								skylight::post_routed,
							)?;
							ax::drag_control::Control::publish(to, x, y);
							Ok(())
						}
					});
					if let Some(note) = finish_thumbless_drag(
						window,
						&control.role,
						(before, target, tolerance),
						range,
						after,
						press,
						|| control.value(),
						control::settle,
					)? {
						control::report_drag_note(note);
					}
					Ok(())
				},
			}
		},
		PointerEvent::Hold { x, y, button, keys, duration } => {
			let at = point(x, y)?;
			let proof =
				prepare_press(source, pid, wid, window, button, &keys, entry_front, in_overlay, visit)?;
			before_post()?;
			let key_guard = || held_key_check(pid, wid, proof, &before_post);
			let post = guarded_keys(post, &key_guard);
			background_hold(source, to, to_wid, window, at, button, &keys, duration, &post)
		},
	}
}

/// The check right before background pointer input for window `wid` of `pid`
/// (application `app`) posts. The user's own key or click in the target's app
/// since the call was admitted refuses it
/// ([`control::intervention::check_press`]). The probes that chose where it
/// goes can block, and the user may bring the target forward meanwhile, or
/// come to it and leave again (`visited`): the input then refuses, whether or
/// not it first made the window key (`prepared`), as it does when the front
/// process cannot be read. A target that was already the user's own front app
/// as the input began (`entry_front`) still takes it. `sent` says whether this
/// input already posted events, which the refusal then reports.
fn pointer_recheck(
	(prepared, sent): (bool, bool),
	entry_front: EntryFront,
	(pid, wid, app): (libc::pid_t, u32, &str),
	front: impl FnOnce() -> Option<libc::pid_t>,
	visited: impl FnOnce() -> bool,
) -> CoreResult<()> {
	control::intervention::check_press()?;
	let now = front();
	let sent = if sent {
		"input sent before this may already have landed, and no further input was sent"
	} else {
		"nothing was sent"
	};
	if now.is_none() {
		return Err(DesktopError::background_unavailable(format!(
			"window {wid} of {app}: the front application could not be identified during background \
			 input, so the input could reach a window the user just picked; {sent}",
		)));
	}
	if entry_front.came_forward(now, pid) || visited() || (prepared && now == Some(pid)) {
		// The user is at the target: never rerun in takeover, which would
		// take over the app they are using.
		return Err(DesktopError::user_intervened(format!(
			"window {wid} of {app}: it came to the front during background input, so the input could \
			 reach a window the user just picked; {sent}; inspect the window",
		)));
	}
	Ok(())
}

/// How the checks `event` makes report earlier input, as `(first, later)`. A
/// left click has posted its hover primer by its first check, so every check
/// says input may already have landed. A right or middle click checks before
/// its hover and again before each press, so every check after the first says
/// that. Any other gesture posts no pointer event between its checks (a drag
/// or hold checks again before each held key, ahead of its press), so each
/// says nothing was sent.
const fn rechecks_report_sent(event: &PointerEvent) -> (bool, bool) {
	match event {
		PointerEvent::Click { button: MouseButton::Left, .. } => (true, true),
		PointerEvent::Click { .. } => (false, true),
		_ => (false, false),
	}
}

/// A refusal from [`pointer_recheck`] once input went out:
/// `BackgroundUnavailable` promises nothing was sent, so a takeover could rerun
/// the call, and becomes `InputFailed`.
fn sent_refusal(error: DesktopError) -> DesktopError {
	match error.code {
		ErrorCode::BackgroundUnavailable => DesktopError::input_failed(error.message),
		_ => error,
	}
}

/// [`pointer_recheck`] for a gesture that may check more than once: the first
/// check reports `sent_first` and every later one `sent_later`
/// ([`rechecks_report_sent`]).
fn pointer_rechecks<'a>(
	(prepared, (sent_first, sent_later)): (bool, (bool, bool)),
	entry_front: EntryFront,
	(pid, wid, app): (libc::pid_t, u32, &'a str),
	front: impl Fn() -> Option<libc::pid_t> + 'a,
	visited: impl Fn() -> bool + 'a,
) -> impl Fn() -> CoreResult<()> + 'a {
	let checked = std::cell::Cell::new(false);
	move || {
		let sent = if checked.replace(true) {
			sent_later
		} else {
			sent_first
		};
		pointer_recheck((prepared, sent), entry_front, (pid, wid, app), &front, &visited)
	}
}

/// How a held gesture's events are posted: a window-routed pointer event, or
/// a key held around it, each to the process given.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Posted {
	Pointer,
	Key,
}

type Post<'a> = &'a dyn Fn(Posted, libc::pid_t, &CGEvent) -> CoreResult<()>;

/// `post` with `guard` run before each key press it posts ([`post_guarded`]);
/// pointer events and key releases go out as they are. A guard that refuses
/// once an earlier held key went out reports partial input (`InputFailed`),
/// never `BackgroundUnavailable`, which says nothing was sent.
fn guarded_keys<'a>(
	post: Post<'a>,
	guard: &'a dyn Fn() -> CoreResult<()>,
) -> impl Fn(Posted, libc::pid_t, &CGEvent) -> CoreResult<()> + 'a {
	let pressed = std::cell::Cell::new(false);
	move |posted, to, event| match posted {
		Posted::Pointer => post(posted, to, event),
		Posted::Key => {
			let checked = || {
				guard().map_err(|error| match error.code {
					ErrorCode::BackgroundUnavailable if pressed.get() => {
						DesktopError::input_failed(format!(
							"{}; keys held before this may already have landed and were released, and \
							 nothing more was sent; inspect the window before retrying",
							error.message
						))
					},
					_ => error,
				})
			};
			post_guarded(event, checked, |event| post(posted, to, event))?;
			pressed.update(|v| v || is_key_press(event));
			Ok(())
		},
	}
}

/// The check before each key a background drag or hold presses: the target
/// still passes `recheck`, and when the gesture holds keys, the focus that
/// proved they reach window `wid` of `pid` (`proof`, from [`prepare_press`])
/// still holds ([`keys_still_reach`]).
fn held_key_check(
	pid: libc::pid_t,
	wid: u32,
	proof: Option<ax::KeyFocus>,
	recheck: &dyn Fn() -> CoreResult<()>,
) -> CoreResult<()> {
	recheck()?;
	let Some(proven) = proof else {
		return Ok(());
	};
	keys_still_reach(
		pid,
		wid,
		|| keyboard_conflict_now(pid, wid),
		proven,
		|| ax::key_focus(pid),
		skylight::window_parent,
	)
}

/// [`Post`] through `SkyLight`: `post_dual` for pointer events,
/// `post_keyboard` for keys.
fn skylight_post(posted: Posted, pid: libc::pid_t, event: &CGEvent) -> CoreResult<()> {
	match posted {
		Posted::Pointer => skylight::post_dual(pid, event),
		Posted::Key => skylight::post_keyboard(pid, event),
	}
}

/// Where background pointer `event` goes: `owner`'s answer, with whether
/// `prepare` made its window key behind the user's app. A left click first
/// makes its window key through `prepare`, and a system Open or Save panel's
/// drawing process reports focus in its window only once the panel is key, so
/// the owner is read after that; other events never make the window key.
fn pointer_owner(
	event: &PointerEvent,
	prepare: impl FnOnce() -> CoreResult<bool>,
	owner: impl FnOnce() -> CoreResult<(libc::pid_t, u32)>,
) -> CoreResult<(bool, (libc::pid_t, u32))> {
	let prepared =
		matches!(event, PointerEvent::Click { button: MouseButton::Left, .. }) && prepare()?;
	Ok((prepared, owner()?))
}

/// Whether `event` is a secondary press, which opens a context menu in most
/// views: a right press, or a left press with Control held.
fn may_open_context_menu(event: &PointerEvent) -> bool {
	let (button, control) = match event {
		PointerEvent::Click { button, modifiers, .. } => (*button, modifiers.ctrl),
		PointerEvent::Drag { button, modifiers, keys, .. } => {
			(*button, modifiers.ctrl || keys.contains(&KeyName::Ctrl))
		},
		PointerEvent::Hold { button, keys, .. } => (*button, keys.contains(&KeyName::Ctrl)),
		PointerEvent::Move { .. } | PointerEvent::Scroll { .. } => return false,
	};
	matches!(button, MouseButton::Right) || (matches!(button, MouseButton::Left) && control)
}

/// Posts Escape to `pid`, which closes the menu it has open.
pub(super) fn post_escape(pid: libc::pid_t) -> CoreResult<()> {
	let source = source()?;
	let mut post = |event: &CGEvent| skylight::post_keyboard(pid, event);
	let flags = CGEventFlags::empty();
	post_key(&source, KeyName::Escape, true, flags, &mut post)?;
	post_key(&source, KeyName::Escape, false, flags, &mut post)
}

/// Readies a background window for a held press and the keys held around it;
/// with keys, returns the focus that proved they reach `wid`.
///
/// A view that refuses first mouse, as Chromium and Electron pages do, drops a
/// left press into a window its application does not yet consider key, which
/// a click survives but a press that stays down does not. A sheet or popover
/// holding the focus (`in_overlay`) gets only the activation, as a left click
/// into it does: the press that makes a window key would close a popover or
/// reach the window a sheet is attached to. Held keys go to the process,
/// which hands them to its key window, so they need the same proof that `wid`
/// is that window as background typing does ([`await_key_destination`]),
/// which refuses keys a focused sheet attached to `wid` would take.
fn prepare_press(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	button: MouseButton,
	keys: &[KeyName],
	entry_front: EntryFront,
	in_overlay: bool,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<Option<ax::KeyFocus>> {
	ready_press(
		wid,
		button,
		!keys.is_empty(),
		in_overlay,
		|| keyboard_conflict_now(pid, wid),
		|in_overlay| {
			make_key_in_background(
				source,
				pid,
				wid,
				window,
				entry_front,
				in_overlay,
				KeyPurpose::Pointer,
				visit,
			)
		},
		|| await_key_window(pid, wid).map(drop),
		|conflict| await_key_destination(pid, wid, conflict).map(|(_, focus)| focus),
		|| still_behind_user(pid, wid, visit),
	)
}

/// [`prepare_press`] with its probes and steps as closures. `make_key` gets
/// `in_overlay`. Without keys, a left press waits for the window to become
/// key (`await_key`), which a sheet or popover holding the focus never does;
/// with keys, `prove_keys` must show they reach the window, given the
/// `conflict` read before. When `make_key` ran the activation step,
/// `still_behind` re-checks afterwards that the user has not brought the
/// target forward.
fn ready_press<P>(
	wid: u32,
	button: MouseButton,
	holds_keys: bool,
	in_overlay: bool,
	conflict: impl FnOnce() -> Option<KeyboardConflict>,
	make_key: impl FnOnce(bool) -> CoreResult<bool>,
	await_key: impl FnOnce() -> CoreResult<()>,
	prove_keys: impl FnOnce(Option<KeyboardConflict>) -> CoreResult<P>,
	still_behind: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<Option<P>> {
	let conflict = if holds_keys { conflict() } else { None };
	if conflict == Some(KeyboardConflict::Unmapped) {
		return Err(unmapped_keyboard_refusal(wid));
	}
	if !holds_keys && !matches!(button, MouseButton::Left) {
		return Ok(None);
	}
	let prepared = make_key(in_overlay)?;
	let proof = if holds_keys {
		Some(prove_keys(conflict)?)
	} else {
		if !in_overlay {
			await_key()?;
		}
		None
	};
	if prepared {
		still_behind()?;
	}
	Ok(proof)
}

/// One event of a background drag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stroke {
	Down,
	Dragged,
	Up,
}

/// Posts a drag along `path` (at least two points): the press at its start,
/// one dragged event per later point, and the release; returns whether the
/// drag picked up an item. The release is posted whatever happens before it,
/// at the last point attempted, since a failed post may still have been
/// delivered. Before each later point, `picked_up` says whether the source
/// has begun a drag-and-drop session; the stroke then goes no further, but
/// back to its start, and is released there ([`drag_session_outcome`]).
fn stroke_path(
	path: &[CGPoint],
	mut picked_up: impl FnMut() -> bool,
	mut post: impl FnMut(Stroke, CGPoint) -> CoreResult<()>,
) -> CoreResult<bool> {
	let mut last = path[0];
	let mut session = false;
	let mut held = cursor::Pressed::default();
	let result = (|| {
		post(Stroke::Down, last)?;
		held = cursor::begin_drag((last.x, last.y));
		for &at in &path[1..] {
			control::wait(DRAG_STEP_GAP)?;
			if picked_up() {
				session = true;
				return Ok(());
			}
			last = at;
			post(Stroke::Dragged, at)?;
			held.dragged((at.x, at.y));
		}
		// Every point is out and the release always goes.
		control::settle(DRAG_RELEASE_GAP);
		Ok(())
	})();
	let release = control::cleanup(|| {
		if session && (last.x, last.y) != (path[0].x, path[0].y) {
			last = path[0];
			post(Stroke::Dragged, last)?;
			held.dragged((last.x, last.y));
		}
		post(Stroke::Up, last)
	});
	skylight::after_cleanup(result, release).map(|()| session)
}

/// A background drag along `path` (global points, at least two) for window
/// `wid` of `pid`: a hover at the start, then [`stroke_path`], all routed to
/// `wid` so the user's pointer stays where it is. `keys` are held around the
/// gesture as key transitions to `pid`, and their modifiers ride on every
/// pointer event; everything goes out through `post`. A drag that starts a
/// drag-and-drop session throws with its outcome unconfirmed, as
/// [`drag_session_outcome`] describes.
fn background_drag(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	path: &[CGPoint],
	button: MouseButton,
	keys: &[KeyName],
	post: Post<'_>,
) -> CoreResult<()> {
	let (cg_button, down, up, dragged, number) = button_types(button);
	let flags = held_flags(keys);
	let sessions = drag_pasteboard_count();
	let mut picked_up = false;
	let pointer = |event: &CGEvent, at: CGPoint, click_state, button_number| {
		route_window_pointer(pid, wid, window, event, at.x, at.y, click_state, button_number)?;
		post(Posted::Pointer, pid, event)
	};
	with_held_keys(
		source,
		keys,
		KEY_GAP,
		|event| post(Posted::Key, pid, event),
		|| {
			let start = path[0];
			pointer(
				&*mouse_event(source, CGEventType::MouseMoved, start, CGMouseButton::Left)?,
				start,
				0,
				0,
			)?;
			control::wait(Duration::from_millis(12))?;
			stroke_path(
				path,
				|| drag_pasteboard_count() != sessions,
				|stroke, at| {
					let event_type = match stroke {
						Stroke::Down => down,
						Stroke::Dragged => dragged,
						Stroke::Up => up,
					};
					let event = mouse_event(source, event_type, at, cg_button)?;
					CGEvent::set_flags(Some(&event), flags);
					pointer(&event, at, 1, number)
				},
			)
			.map(|session| picked_up = session)
		},
	)?;
	if picked_up {
		return Err(picked_up_refusal(window));
	}
	// An accessibility round trip, which the target answers from its run loop
	// once it has handled the events posted before it.
	drag_session_outcome(window, sessions, drag_pasteboard_count, || {
		ax::reports_active(pid);
	})
}

/// [`background_drag`]'s error for a drag whose source began a drag-and-drop
/// session during the stroke: macOS completes such a session from the user's
/// real pointer as well as from the routed events, and on macOS 26.5 a Finder
/// file followed a user's moving pointer into their own Finder window or onto
/// the Desktop (3/3 each). The stroke stops as soon as the session begins and
/// is released where it started, over the item's own place, so the item
/// drops back on its source rather than wherever the user's pointer is.
fn picked_up_refusal(window: &DesktopWindow) -> DesktopError {
	DesktopError::input_failed(format!(
		"the drag reached window {} ({}) and picked up an item for drag and drop, which macOS \
		 completes from the user's real pointer, so it was taken back to where it started and \
		 released there instead of being carried along the path. Read the target before retrying: \
		 the press and the start of the drag were delivered. Move the item with the app's menu \
		 command or ax actions",
		window.id, window.app,
	))
}

/// Change count of the drag pasteboard, which a drag source clears and
/// writes as it begins a drag-and-drop session.
pub(super) fn drag_pasteboard_count() -> isize {
	// SAFETY: `NSPasteboardNameDrag` is an immutable AppKit string constant.
	NSPasteboard::pasteboardWithName(unsafe { NSPasteboardNameDrag }).changeCount()
}

/// [`background_drag`]'s verdict after its release, from the drag
/// pasteboard's change count as `count` reads it and as it was `before` the
/// press.
///
/// A drag that picks up an item (a file, a font, a table row, selected text)
/// makes its application begin a drag-and-drop session, which macOS completes
/// from the user's real pointer and button as well as from the routed events,
/// so where the item lands is not up to the drag. On macOS 26, Font Book
/// dropped a font on the collection at the path's end in some drags and
/// nowhere in others, depending on where the user's pointer and windows were,
/// and `TextEdit` moved dragged text to the end of its document. Such a drag's
/// outcome is unknown rather than failed: it throws `InputFailed` saying the
/// drop could not be confirmed, so the caller reads the target before
/// retrying, and it is not rerun in takeover, which would repeat a drop that
/// did land. Escape posted to the source did not cancel the drop. A session
/// noticed during the stroke ends it early ([`picked_up_refusal`]); this
/// covers one the source begins only as it handles the last events. A drag
/// inside a
/// view (a slider, a text selection, a web page's mouse-driven drag) leaves
/// the count alone.
///
/// The source writes the pasteboard while it handles the routed events; when
/// the count has not moved yet, `caught_up` waits until the target has handled
/// them, and the count is read once more.
fn drag_session_outcome(
	window: &DesktopWindow,
	before: isize,
	mut count: impl FnMut() -> isize,
	caught_up: impl FnOnce(),
) -> CoreResult<()> {
	if count() == before {
		caught_up();
		if count() == before {
			return Ok(());
		}
	}
	Err(DesktopError::input_failed(format!(
		"the drag reached window {} ({}), but its outcome could not be confirmed: it started a \
		 drag-and-drop session, which macOS completes from the user's real pointer and button, so \
		 the item may already have been dropped at the path's end, elsewhere, or not at all. Read \
		 the target before retrying, and prefer the app's menu command or ax actions",
		window.id, window.app,
	)))
}

/// A background drag that started on a control publishing its position
/// ([`ax::drag_control::Control`]), as [`drag_check`] and
/// [`tracked_drag_outcome`] judge it.
struct TrackedDrag<'a> {
	role:      &'a str,
	/// The control's value before the press.
	before:    f64,
	/// Its `AXMinValue` and `AXMaxValue`, when it publishes both.
	range:     Option<(f64, f64)>,
	/// `SLIDER_POSITION_TOLERANCE` pixels along its track, in its values
	/// ([`value_tolerance`]); 0 without `target`.
	tolerance: f64,
	/// The value under the press on a native control's straight-line scale.
	pressed:   Option<f64>,
	/// The value under the release on a native control's straight-line scale.
	target:    Option<f64>,
	/// The path ends at least a pixel along its track from where it started.
	moved:     bool,
}

/// What a left drag that started on a control publishing its position does
/// after the release.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DragCheck {
	/// The control need not have moved: done without reading its value
	/// ([`note_unread_drag`]).
	Unread,
	/// Its value is read back ([`tracked_drag_outcome`]).
	Confirm,
	/// A slider a web page draws, which takes `AXIncrement` and `AXDecrement`
	/// (`steppable`), with no key held: read back, and when the page left it
	/// short, stepped on along its thumb ([`step_slider_geometry`]) or, with no
	/// thumb, pressed at the release ([`after_web_drag`],
	/// [`finish_thumbless_drag`]).
	StepOn,
}

/// Tells the caller that a background drag was sent and nothing read back
/// what it changed.
fn note_unread_drag() {
	control::report_drag_note(
		"the drag was sent, but nothing read back what it changed; read the target before retrying"
			.to_owned(),
	);
}

fn drag_check(drag: &TrackedDrag<'_>, keys_held: bool, steppable: bool) -> DragCheck {
	// A native control pushed against the end it sat at need not change.
	let at_limit = drag
		.range
		.zip(drag.target)
		.is_some_and(|((min, max), target)| {
			(drag.before >= max && target >= max) || (drag.before <= min && target <= min)
		});
	// Nor need a native slider whose release lies within a few pixels of its
	// value and of its press: it ends near `before` whether the press set it
	// (a track press) or dragged its knob from where it was grabbed. A scroll
	// bar's track press pages instead, so it gets no such allowance.
	let within = |value: f64| (drag.before - value).abs() <= drag.tolerance;
	let sub_step = drag.role == "AXSlider"
		&& drag
			.target
			.zip(drag.pressed)
			.is_some_and(|(target, pressed)| {
				within(target) && (target - pressed).abs() <= drag.tolerance
			});
	// A track press can move a web slider even at its limit, and it may run
	// the other way: its thumb is checked after release.
	if !drag.moved || (!steppable && (at_limit || sub_step)) {
		DragCheck::Unread
	} else if steppable && !keys_held {
		DragCheck::StepOn
	} else {
		DragCheck::Confirm
	}
}

/// `SLIDER_POSITION_TOLERANCE` pixels along a slider spanning `frame` with
/// values `range`, in its values; 0 for a frame with no length.
fn value_tolerance(frame: AxBounds, (min, max): (f64, f64), vertical: bool) -> f64 {
	let length = if vertical { frame.height } else { frame.width };
	let tolerance = (max - min) * SLIDER_POSITION_TOLERANCE / length;
	if tolerance.is_finite() {
		tolerance
	} else {
		0.0
	}
}

/// How long a control's value may take to follow a drag, in reads
/// `TRACKED_POLL` apart: a web page's control reaches accessibility only after
/// its renderer handled the change.
const TRACKED_POLLS: u32 = 15;
const TRACKED_POLL: Duration = Duration::from_millis(40);
/// The most steps [`step_slider_geometry`] takes: a 0-1000 range input with
/// its default step of 1 needs 1000.
const MAX_SLIDER_STEPS: u32 = 1000;

/// [`background_drag`]'s verdict for a drag that started on a control which
/// tracks it and publishes its position, from that position as `value` reads
/// it after the release (`wait` paces the reads; the drag is out, so a cancel
/// does not cut them short). The drag is done once the value differs from
/// `drag.before`, or once the control is no longer readable. Otherwise the
/// events were delivered and nothing moved: the call throws `InputFailed` with
/// its outcome unconfirmed, as [`drag_session_outcome`] does, instead of
/// returning as if the control had moved.
fn tracked_drag_outcome(
	window: &DesktopWindow,
	drag: &TrackedDrag<'_>,
	mut value: impl FnMut() -> Option<f64>,
	mut wait: impl FnMut(Duration),
) -> CoreResult<()> {
	if !matches!(followed(drag.before, &mut value, &mut wait), Followed::Unchanged) {
		return Ok(());
	}
	Err(DesktopError::input_failed(format!(
		"the drag reached window {} ({}), but its outcome could not be confirmed: the {} it started \
		 on still reads {} after the release, so no change was observed. Read the target before \
		 retrying; a control that ignores a background drag takes one in takeover (takeover: true)",
		window.id, window.app, drag.role, drag.before,
	)))
}

/// What [`followed`] read of a control's value.
enum Followed {
	/// Every read still gave the value it started from.
	Unchanged,
	/// The control is no longer readable.
	Gone,
	/// It reads this new value.
	Moved(f64),
}

/// Reads `value` until it differs from `before`, `TRACKED_POLL` apart.
fn followed(
	before: f64,
	value: &mut impl FnMut() -> Option<f64>,
	wait: &mut impl FnMut(Duration),
) -> Followed {
	for read in 0..TRACKED_POLLS {
		if read > 0 {
			wait(TRACKED_POLL);
		}
		match value() {
			Some(after) if after == before => {},
			Some(after) => return Followed::Moved(after),
			None => return Followed::Gone,
		}
	}
	Followed::Unchanged
}

/// The value a slider spanning `frame` with values `range` takes under
/// point `at`, clamped to its ends; a vertical slider has its maximum at the
/// top.
fn slider_value_at(frame: AxBounds, (min, max): (f64, f64), vertical: bool, at: CGPoint) -> f64 {
	let fraction = if vertical {
		(frame.y + frame.height - at.y) / frame.height
	} else {
		(at.x - frame.x) / frame.width
	};
	let fraction = if fraction.is_finite() {
		fraction.clamp(0.0, 1.0)
	} else {
		0.0
	};
	fraction.mul_add(max - min, min)
}

/// Where a slider a web page draws stands after a background drag, as
/// [`after_web_drag`] reads it.
#[derive(Clone, Copy, Debug, PartialEq)]
enum AfterWebDrag {
	/// The thumb reached the release, or the value is no longer readable.
	Done,
	/// The pointer moved it and it held still at this value. Without a thumb
	/// position, a move that stopped part-way cannot be told from a scale that
	/// is not a straight line, so it is left there and its value reported.
	Left(f64),
	/// The page took none of the drag's moves: it reads `before`, or about the
	/// value under the press on a slider that runs either way. With a thumb it
	/// is stepped on; without one it is pressed at the release.
	Short(f64),
	/// No thumb position establishes the direction, and the press did not
	/// establish it either: stepping could move a reversed slider to the
	/// mirrored value.
	Unsure,
}

/// The error for a slider with no thumb position that reads `at` after the
/// release (and, when `pressed_end`, after a press at the path's end): still
/// the value it had before the drag (`changed` false), which no input shows
/// it took, or neither value the release can mean.
fn slider_direction_refusal(
	window: &DesktopWindow,
	role: &str,
	at: f64,
	pressed_end: bool,
	changed: bool,
) -> DesktopError {
	let after = if pressed_end {
		"the release and a press on its track at the path's end"
	} else {
		"the release"
	};
	let reading = if changed {
		"which is not the value under the path's end on either scale"
	} else {
		"the value it had before the drag, so no change was observed"
	};
	DesktopError::input_failed(format!(
		"the drag reached window {} ({}), but its outcome could not be confirmed: the {role} reads \
		 {} through accessibility after {after}, {reading}. It was not stepped on: it exposes no \
		 thumb position, so which way it runs could not be established. Read the target before \
		 retrying; focus the slider and press arrow keys, or use its AXIncrement/AXDecrement \
		 accessibility actions; takeover (takeover: true) drags it with the pointer",
		window.id,
		window.app,
		shown(at),
	))
}

/// After a background drag on a slider a web page draws, whether to finish
/// it. A web page may take the press of a background drag and none of its
/// moves (on macOS 26.5, an Electron range input stayed where it was in 20 of
/// 20 such drags, each of which returned as done): the slider then still reads
/// `before`, or reads about `pressed`, the value under the press (within
/// `press_tolerance`), or its mirror on a slider that runs the other way.
/// `distance` is the thumb's distance from the release, when the slider
/// exposes its thumb. A value that changed is judged once it reads the same
/// twice ([`held`]).
fn after_web_drag(
	before: f64,
	pressed: f64,
	(min, max): (f64, f64),
	press_tolerance: f64,
	mut distance: impl FnMut() -> Option<f64>,
	mut value: impl FnMut() -> Option<f64>,
	mut wait: impl FnMut(Duration),
) -> AfterWebDrag {
	let at = match held(before, &mut value, &mut wait) {
		Followed::Gone => return AfterWebDrag::Done,
		Followed::Unchanged => {
			return match distance() {
				Some(distance) if distance.abs() <= SLIDER_POSITION_TOLERANCE => AfterWebDrag::Done,
				Some(_) => AfterWebDrag::Short(before),
				None => AfterWebDrag::Unsure,
			};
		},
		Followed::Moved(at) => at,
	};
	match distance() {
		Some(distance) if distance.abs() <= SLIDER_POSITION_TOLERANCE => AfterWebDrag::Done,
		Some(_) => AfterWebDrag::Short(at),
		None => {
			let near = |value: f64| (at - value).abs() <= press_tolerance;
			if near(pressed) == near(min + max - pressed) {
				AfterWebDrag::Left(at)
			} else {
				AfterWebDrag::Short(at)
			}
		},
	}
}

/// [`followed`], then read on, `TRACKED_POLL` apart, until the new value reads
/// the same twice in a row, so a page still applying input is not caught
/// midway.
fn held(
	before: f64,
	value: &mut impl FnMut() -> Option<f64>,
	wait: &mut impl FnMut(Duration),
) -> Followed {
	let mut at = match followed(before, value, wait) {
		Followed::Moved(at) => at,
		other => return other,
	};
	for _ in 1..TRACKED_POLLS {
		wait(TRACKED_POLL);
		match value() {
			None => return Followed::Gone,
			Some(next) if next == at => break,
			Some(next) => at = next,
		}
	}
	Followed::Moved(at)
}

/// [`background_left_click`]'s check before each press of the press that
/// finishes a drag on a web slider of `role`: before the press at the point
/// (`target_press`), that the slider is still what `under` finds there, so a
/// control the page put over it in the meantime is not pressed; then
/// `recheck`, after that probe, which can block while the user comes to the
/// app.
fn slider_press_check<'a>(
	window: &'a DesktopWindow,
	role: &'a str,
	recheck: impl Fn() -> CoreResult<()> + 'a,
	under: impl Fn() -> bool + 'a,
) -> impl Fn(bool) -> CoreResult<()> + 'a {
	move |target_press| {
		if target_press && !under() {
			return Err(DesktopError::input_failed(format!(
				"the drag reached window {} ({}) and went out, but the {role} it started on is no \
				 longer under the path's end, so the press that would finish it there was not sent. \
				 Read the target before retrying",
				window.id, window.app,
			)));
		}
		recheck()
	}
}

/// How a drag on a web slider with no thumb position ends, from what
/// [`after_web_drag`] found (`after`, never `Done`). Such a slider is never
/// stepped: without a thumb, nothing it reads shows which way it runs (a
/// value read before a programmatic change was published can look like one
/// under the press), and a step the wrong way leaves it at the mirrored value.
///
/// A slider the pointer left within `tolerance` of the straight-line `target`
/// is left there. Otherwise `press`, when the slider is under the path's end,
/// presses its track there and has its value published: the press sets the
/// value the page's own scale has there, whichever way the slider runs, and a
/// value that then moves and holds ([`held`]) is reported as read. A slider
/// still unchanged is left where it reads when the pointer moved it (`Left`),
/// when the drag changed it or the press was sent and it reads `target`, or
/// when the drag changed its value to the mirror of `target` (a slider that
/// runs the other way). At `target` after the press it is where a
/// left-to-right slider belongs (a slider at its maximum dragged past its
/// end); one that runs the other way would have taken the press to the
/// mirror. Without the press, nothing hit-tested the slider, so Chromium may
/// still publish the value it had before the drag. Still at the mirror is no
/// evidence either way. Otherwise the call throws `InputFailed`. Returns the
/// note the drag's result carries.
fn finish_thumbless_drag(
	window: &DesktopWindow,
	role: &str,
	(before, target, tolerance): (f64, f64, f64),
	range: (f64, f64),
	after: AfterWebDrag,
	press: Option<impl FnOnce() -> CoreResult<()>>,
	mut value: impl FnMut() -> Option<f64>,
	mut wait: impl FnMut(Duration),
) -> CoreResult<Option<String>> {
	let at = match after {
		AfterWebDrag::Done => return Ok(None),
		AfterWebDrag::Left(at) if (at - target).abs() <= tolerance => {
			return Ok(Some(left_note(role, at, target, tolerance)));
		},
		AfterWebDrag::Left(at) | AfterWebDrag::Short(at) => at,
		AfterWebDrag::Unsure => before,
	};
	let pressed_end = press.is_some();
	if let Some(press) = press {
		press()?;
		match held(at, &mut value, &mut wait) {
			Followed::Moved(now) => {
				return Ok(Some(format!(
					"the {role} reads {} after a press on its track at the path's end",
					shown(now),
				)));
			},
			Followed::Gone => return Ok(None),
			Followed::Unchanged => {},
		}
	}
	let changed = !matches!(after, AfterWebDrag::Unsure) && at != before;
	let at_release = |release: f64| (at - release).abs() <= tolerance;
	if matches!(after, AfterWebDrag::Left(_))
		|| ((changed || pressed_end) && at_release(target))
		|| (changed && at_release(range.0 + range.1 - target))
	{
		return Ok(Some(left_note(role, at, target, tolerance)));
	}
	Err(slider_direction_refusal(window, role, at, pressed_end, changed))
}

/// What a drag that left a web slider with no thumb position at `at` says:
/// the value, and when it is more than `tolerance` from `target`, the
/// straight-line value under the path's end, that it was not checked.
fn left_note(role: &str, at: f64, target: f64, tolerance: f64) -> String {
	if (at - target).abs() <= tolerance {
		format!("the {role} reads {}", shown(at))
	} else {
		format!(
			"the {role} reads {}; the path's end would be {} on a straight-line scale, and this \
			 {role} exposes no thumb position, so that was not checked",
			shown(at),
			shown(target),
		)
	}
}

/// `value` with at most two decimals, no trailing zeros.
fn shown(value: f64) -> String {
	let text = format!("{value:.2}");
	text.trim_end_matches('0').trim_end_matches('.').to_owned()
}

const SLIDER_POSITION_TOLERANCE: f64 = 4.0;

/// A thumb's position, unlike its value, measures even a non-linear slider's
/// progress toward the release. Read every step: its distance need not be
/// linear.
fn step_slider_geometry(
	window: &DesktopWindow,
	target: f64,
	mut distance: f64,
	mut check: impl FnMut() -> CoreResult<()>,
	mut step: impl FnMut(bool) -> CoreResult<()>,
	mut value: impl FnMut() -> Option<f64>,
	mut position: impl FnMut() -> Option<f64>,
	mut wait: impl FnMut(Duration),
) -> CoreResult<()> {
	let failure = |now: Option<f64>| {
		DesktopError::input_failed(format!(
			"the drag on window {} ({}) stopped: the slider now reads {}, with path-end estimate \
			 {target}, but its thumb did not reach the release. Read the target before retrying; \
			 takeover (takeover: true) drags it with the pointer",
			window.id,
			window.app,
			now.map_or_else(|| "nothing".to_owned(), |now| now.to_string()),
		))
	};
	for _ in 0..MAX_SLIDER_STEPS {
		if distance.abs() <= SLIDER_POSITION_TOLERANCE {
			return Ok(());
		}
		let before = value().ok_or_else(|| failure(None))?;
		check().map_err(sent_refusal)?;
		let up = distance > 0.0;
		step(up).map_err(|_| failure(value()))?;
		let after = held(before, &mut value, &mut wait);
		let Some(next) = position() else {
			return Err(failure(value()));
		};
		if next.abs() <= SLIDER_POSITION_TOLERANCE {
			return Ok(());
		}
		// A sub-pixel step may change AXValue without changing AXPosition.
		if next == distance && !matches!(after, Followed::Moved(_)) {
			return Err(failure(value()));
		}
		let crossed = (next > 0.0) != up;
		if next.abs() > distance.abs() {
			let before = value().ok_or_else(|| failure(None))?;
			check().map_err(sent_refusal)?;
			step(!up).map_err(|_| failure(value()))?;
			held(before, &mut value, &mut wait);
			let Some(corrected) = position() else {
				return Err(failure(value()));
			};
			if (corrected - distance).abs() > SLIDER_POSITION_TOLERANCE || !crossed {
				return Err(failure(value()));
			}
		}
		if crossed {
			return Ok(());
		}
		distance = next;
	}
	Err(failure(value()))
}

/// A background press held for `duration` at `at` for window `wid` of `pid`,
/// routed to `wid`; the release is posted even when the hold is cancelled.
/// `keys` are held around it, and everything posted, as in
/// [`background_drag`].
fn background_hold(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	at: CGPoint,
	button: MouseButton,
	keys: &[KeyName],
	duration: Duration,
	post: Post<'_>,
) -> CoreResult<()> {
	let (cg_button, down, up, _, number) = button_types(button);
	let flags = held_flags(keys);
	let pointer = |event: &CGEvent, click_state, button_number| {
		route_window_pointer(pid, wid, window, event, at.x, at.y, click_state, button_number)?;
		post(Posted::Pointer, pid, event)
	};
	with_held_keys(
		source,
		keys,
		KEY_GAP,
		|event| post(Posted::Key, pid, event),
		|| {
			pointer(&*mouse_event(source, CGEventType::MouseMoved, at, CGMouseButton::Left)?, 0, 0)?;
			control::wait(Duration::from_millis(12))?;
			control::bounded_hold(duration, |pressed| {
				let event = mouse_event(source, if pressed { down } else { up }, at, cg_button)?;
				CGEvent::set_flags(Some(&event), flags);
				pointer(&event, 1, number)
			})
		},
	)
}

/// Background left click on the Chromium-compatible route: a hover primer at
/// the target, a press/release off-screen that satisfies Chromium's
/// user-activation gate without hitting any element, then the real presses,
/// each posted through `post` once `before_press` passes; a release always
/// follows a posted press. Every event carries the current time
/// ([`stamp_now`]).
///
/// Quartz event locations are global; the separate window-location field is
/// relative to the window's top-left, including its title bar. Chromium uses
/// that field for hit-testing even on the `SkyLight`-only route.
fn background_left_click(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	(x, y, count): (f64, f64, u32),
	flags: CGEventFlags,
	before_press: impl Fn(bool) -> CoreResult<()>,
	post_event: impl Fn(libc::pid_t, &CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	let target = CGPoint::new(x, y);
	let local = window_local(window, x, y);
	let offscreen = CGPoint::new(-1.0, -1.0);
	let post = |event_type: CGEventType,
	            location: CGPoint,
	            window_location: CGPoint,
	            phase: i64,
	            click_state: i64,
	            flags: CGEventFlags|
	 -> CoreResult<()> {
		let event = mouse_event(source, event_type, location, CGMouseButton::Left)?;
		CGEvent::set_flags(Some(&event), flags);
		skylight::set_fields(&event, &[
			(FIELD_MOUSE_EVENT_NUMBER, phase),
			(FIELD_CLICK_STATE, click_state),
			(FIELD_BUTTON_NUMBER, 0),
			(FIELD_SUBTYPE, SUBTYPE_TOUCH),
			(FIELD_TARGET_PID, i64::from(pid)),
			(FIELD_WINDOW_NUMBER, i64::from(wid)),
			(FIELD_WINDOW_UNDER_POINTER, i64::from(wid)),
			(FIELD_WINDOW_UNDER_POINTER_THAT_CAN_HANDLE, i64::from(wid)),
		])?;
		skylight::set_window_location(&event, window_location)?;
		stamp_now(&event);
		post_event(pid, &event)
	};
	let unmodified = CGEventFlags::empty();
	post(CGEventType::MouseMoved, target, local, 2, 0, flags)?;
	control::wait(Duration::from_millis(15))?;
	before_press(false)?;
	post(CGEventType::LeftMouseDown, offscreen, OUTSIDE_WINDOW, 1, 1, unmodified)?;
	let result = control::wait(Duration::from_millis(1));
	let release = control::cleanup(|| {
		post(CGEventType::LeftMouseUp, offscreen, OUTSIDE_WINDOW, 2, 1, unmodified)
	});
	skylight::after_cleanup(result, release)?;
	control::wait(Duration::from_millis(100))?;
	let count = count.max(1);
	for click_state in 1..=count {
		before_press(true)?;
		post(CGEventType::LeftMouseDown, target, local, 3, i64::from(click_state), flags)?;
		let result = control::sent_gap_wait(Duration::from_millis(1), click_state == count);
		let release = control::cleanup(|| {
			post(CGEventType::LeftMouseUp, target, local, 3, i64::from(click_state), flags)
		});
		skylight::after_cleanup(result, release)?;
		if click_state < count {
			control::wait(MULTI_CLICK_GAP)?;
		}
	}
	Ok(())
}

/// Background right or middle click: a hover primer, then presses stamped with
/// their button number (a right press stamped as button 0 is handled as a left
/// press) and the window-routing fields that reach a non-key window. Each
/// press first passes `before_press`.
fn background_button_click(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	(x, y, button, count): (f64, f64, MouseButton, u32),
	flags: CGEventFlags,
	before_press: impl Fn() -> CoreResult<()>,
) -> CoreResult<()> {
	let (cg_button, down, up, _, number) = button_types(button);
	post_hover(source, pid, wid, window, x, y)?;
	control::wait(Duration::from_millis(12))?;
	button_presses(count, before_press, |pressed, click_state| {
		let event =
			mouse_event(source, if pressed { down } else { up }, CGPoint::new(x, y), cg_button)?;
		CGEvent::set_flags(Some(&event), flags);
		post_window_pointer(pid, wid, window, &event, x, y, click_state, number)
	})
}

/// `count` presses for [`background_button_click`]: each press, posted
/// through `post` (`true` for the press) with its click state once
/// `before_press` passes, is always released.
fn button_presses(
	count: u32,
	before_press: impl Fn() -> CoreResult<()>,
	post: impl Fn(bool, i64) -> CoreResult<()>,
) -> CoreResult<()> {
	let count = i64::from(count.max(1));
	for click_state in 1..=count {
		before_press()?;
		let result = post(true, click_state)
			.and_then(|()| control::sent_gap_wait(PRESS_GAP, click_state == count));
		let release = control::cleanup(|| post(false, click_state));
		skylight::after_cleanup(result, release)?;
		if click_state < count {
			control::wait(MULTI_CLICK_GAP)?;
		}
	}
	Ok(())
}

/// Moves the target window's notion of the pointer to `(x, y)`, so hover
/// state and the next press hit-test at the right view.
fn post_hover(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	x: f64,
	y: f64,
) -> CoreResult<()> {
	let event =
		mouse_event(source, CGEventType::MouseMoved, CGPoint::new(x, y), CGMouseButton::Left)?;
	post_window_pointer(pid, wid, window, &event, x, y, 0, 0)
}

/// Stamps the window-routing fields on a background pointer event and posts it
/// with `skylight::post_dual`.
fn post_window_pointer(
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	event: &CGEvent,
	x: f64,
	y: f64,
	click_state: i64,
	button_number: i64,
) -> CoreResult<()> {
	route_window_pointer(pid, wid, window, event, x, y, click_state, button_number)?;
	skylight::post_dual(pid, event)
}

/// The window-routing fields and timestamp of a background pointer event. The
/// window location is window-local, as the public route expects.
fn route_window_pointer(
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	event: &CGEvent,
	x: f64,
	y: f64,
	click_state: i64,
	button_number: i64,
) -> CoreResult<()> {
	skylight::set_fields(event, &[
		(FIELD_CLICK_STATE, click_state),
		(FIELD_BUTTON_NUMBER, button_number),
		(FIELD_SUBTYPE, SUBTYPE_TOUCH),
		(FIELD_TARGET_PID, i64::from(pid)),
		(FIELD_WINDOW_NUMBER, i64::from(wid)),
		(FIELD_WINDOW_UNDER_POINTER, i64::from(wid)),
		(FIELD_WINDOW_UNDER_POINTER_THAT_CAN_HANDLE, i64::from(wid)),
	])?;
	skylight::set_window_location(event, window_local(window, x, y))?;
	stamp_now(event);
	Ok(())
}

/// Stamps `event` with the current time. A Quartz-created event carries
/// timestamp 0, and a background target that times a gesture from its events'
/// timestamps, as a web page's `event.timeStamp` does, would see a held press
/// released the instant it went down. The timestamp is integer field 58, so
/// nothing else may be written there: a click Chromium dates before its page
/// loaded kills the renderer when the click starts a same-document
/// navigation (`history.pushState`).
fn stamp_now(event: &CGEvent) {
	// SAFETY: `event` is a live CGEvent. Quartz event timestamps count
	// nanoseconds of system uptime.
	unsafe {
		set_event_timestamp(std::ptr::from_ref::<CGEvent>(event).cast_mut(), control::uptime_ns());
	}
}

fn background_scroll(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	x: f64,
	y: f64,
	dx: f64,
	dy: f64,
) -> CoreResult<()> {
	let (wheel_x, wheel_y) = quartz_scroll_deltas(dx, dy)?;
	// A stale hover location makes a nested scroller miss the wheel even though
	// the event reaches the process.
	post_hover(source, pid, wid, window, x, y)?;
	control::wait(Duration::from_millis(12))?;
	post_background_wheel(source, pid, wid, window, x, y, (wheel_x, wheel_y))
}

fn post_background_wheel(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	x: f64,
	y: f64,
	(wheel_x, wheel_y): (i32, i32),
) -> CoreResult<()> {
	let event = CGEvent::new_scroll_wheel_event2(
		Some(source),
		CGScrollEventUnit::Pixel,
		2,
		wheel_y,
		wheel_x,
		0,
	)
	.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz scroll event"))?;
	CGEvent::set_flags(Some(&event), CGEventFlags::empty());
	CGEvent::set_location(Some(&event), CGPoint::new(x, y));
	skylight::set_fields(&event, &[
		(FIELD_TARGET_PID, i64::from(pid)),
		(FIELD_WINDOW_NUMBER, i64::from(wid)),
		(FIELD_WINDOW_UNDER_POINTER, i64::from(wid)),
		(FIELD_WINDOW_UNDER_POINTER_THAT_CAN_HANDLE, i64::from(wid)),
	])?;
	skylight::set_window_location(&event, window_local(window, x, y))?;
	// Not stamped: the wheel event keeps Quartz's timestamp 0.
	skylight::post_dual(pid, &event)
}

/// Background pointer input for a device that samples HID report state
/// (iPhone Mirroring). A tap needs no activation, only a press that outlasts
/// a report, addressed to the window. The device moves its own pointer only
/// for a button event and scrolls whatever is under that pointer, so a scroll
/// first aims it with a lone release, which taps nothing. A tap after a
/// takeover pointer call activated the window is primed first ([`primed`]);
/// scrolls leave that primer pending for the next tap.
/// Like every background pointer event, each pointer post first passes
/// [`pointer_recheck`].
fn report_pointer(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	event: PointerEvent,
	entry_front: EntryFront,
	owner: impl FnOnce() -> CoreResult<(libc::pid_t, u32)>,
	in_overlay: bool,
	awaiting_primer: &mut HashSet<(libc::pid_t, u32)>,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<()> {
	let post = |event_type: CGEventType, x: f64, y: f64, click_state: i64| -> CoreResult<()> {
		let event = mouse_event(source, event_type, CGPoint::new(x, y), CGMouseButton::Left)?;
		skylight::set_fields(&event, &[
			(FIELD_CLICK_STATE, click_state),
			(FIELD_WINDOW_NUMBER, i64::from(wid)),
		])?;
		skylight::set_window_location(&event, window_local(window, x, y))?;
		skylight::post_routed(pid, &event)
	};
	// Each check after the first follows something already posted.
	let checks = std::cell::Cell::new(0_u32);
	let before_post = || {
		let sent = checks.replace(checks.get() + 1) > 0;
		pointer_recheck(
			(false, sent),
			entry_front,
			(pid, wid, &window.app),
			skylight::front_pid,
			|| visit.happened(),
		)
	};
	// A failed primer is sent past unprimed; the tap's first check then reports
	// nothing sent, which `reporting_partial` corrects if a key went out.
	let prime =
		|| prime_reports(source, pid, wid, window, entry_front, visit).inspect_err(|_| checks.set(0));
	match event {
		PointerEvent::Click { x, y, button: MouseButton::Left, count, .. } => {
			primed(awaiting_primer, (pid, wid), &event, before_post, prime, || {
				report_taps(count, before_post, |event_type, click_state| {
					post(event_type, x, y, click_state)
				})
			})
		},
		PointerEvent::Scroll { x, y, dx, dy } => {
			primed(awaiting_primer, (pid, wid), &event, before_post, prime, || {
				report_scroll(
					dx,
					dy,
					before_post,
					|| {
						post(CGEventType::LeftMouseUp, x, y, 1)?;
						post_hover(source, pid, wid, window, x, y)?;
						control::wait(Duration::from_millis(12))
					},
					|wheel_x, wheel_y| {
						post_background_wheel(source, pid, wid, window, x, y, (wheel_x, wheel_y))
					},
					control::wait,
				)
			})
		},
		event => background_pointer(
			source,
			pid,
			wid,
			window,
			event,
			None,
			entry_front,
			owner,
			in_overlay,
			visit,
		),
	}
}

/// Runs `send`, first priming window `wid` of `pid` once `before_post` passes
/// when a takeover pointer call activated it since its last primer
/// (`awaiting`). The mark clears once `prime` has run; a primer the key route
/// refused or that failed still sends, unprimed, as `main` did. A primer the
/// user stopped (`UserIntervened`) or cancelled keeps the mark and stops the
/// call before any pointer event; a cancel noticed after a primer ran stops
/// it with the mark already cleared.
/// Scrolls bypass the primer and keep the mark: after a takeover, the primer
/// stopped scrolls moving the phone, while unprimed scrolls moved it.
fn primed<T>(
	awaiting: &mut HashSet<(libc::pid_t, u32)>,
	(pid, wid): (libc::pid_t, u32),
	event: &PointerEvent,
	before_post: impl Fn() -> CoreResult<()>,
	prime: impl FnOnce() -> CoreResult<()>,
	send: impl FnOnce() -> CoreResult<T>,
) -> CoreResult<T> {
	if matches!(event, PointerEvent::Click { button: MouseButton::Left, .. })
		&& awaiting.contains(&(pid, wid))
	{
		before_post()?;
		if let Err(error) = prime()
			&& matches!(error.code, ErrorCode::UserIntervened | ErrorCode::Cancelled)
		{
			return Err(DesktopError::new(
				error.code,
				format!(
					"iPhone Mirroring pointer input could not prime window {wid} with Shift: {}",
					error.message
				),
			));
		}
		awaiting.remove(&(pid, wid));
		control::check()?;
	}
	send()
}

/// Presses Shift in window `wid` through the background key route, inside
/// the pointer call's own watch (`visit`). After a takeover tap activated the
/// window, iPhone Mirroring dropped every background tap until this route
/// reached it; Shift posted to the process alone did not bring taps back.
/// Shift alone types nothing. The route runs with the pointer purpose, so the
/// activating press goes out even when the window is already key: every
/// measured primer included that press, and no run separated which of the
/// route's steps brings taps back.
fn prime_reports(
	source: &CGEventSource,
	pid: libc::pid_t,
	wid: u32,
	window: &DesktopWindow,
	entry_front: EntryFront,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<()> {
	let route = keyboard_route(pid, wid)?;
	let purpose = KeyPurpose::Pointer;
	keyboard_in_watch(source, pid, wid, window, entry_front, route, purpose, visit, |to, guard| {
		press_chord(
			source,
			&[KeyPress { name: KeyName::Shift, code: key_code(KeyName::Shift)? }],
			PRIMER_KEY_GAP,
			|event| post_guarded(event, guard, |event| skylight::post_keyboard(to, event)),
		)
	})
}

/// `count` taps for [`report_pointer`]: each press, posted through `post`
/// with its click state once `before_press` passes, is held for a report and
/// always released.
fn report_taps(
	count: u32,
	before_press: impl Fn() -> CoreResult<()>,
	post: impl Fn(CGEventType, i64) -> CoreResult<()>,
) -> CoreResult<()> {
	let count = i64::from(count.max(1));
	for click_state in 1..=count {
		before_press()?;
		let result = post(CGEventType::LeftMouseDown, click_state)
			.and_then(|()| control::sent_gap_wait(TAP_HOLD, click_state == count));
		let release = control::cleanup(|| post(CGEventType::LeftMouseUp, click_state));
		skylight::after_cleanup(result, release)?;
		if click_state < count {
			control::wait(MULTI_CLICK_GAP)?;
		}
	}
	Ok(())
}

/// A [`report_pointer`] scroll: aim once, then post the distance as wheel
/// events of at most `MAX_WHEEL_STEP` pixels (the device moves one event
/// only so far) for up to `MAX_REPORT_WHEEL_EVENTS` of them, 6000 px, larger
/// events beyond that, checking the target before every post.
fn report_scroll(
	dx: f64,
	dy: f64,
	before_post: impl Fn() -> CoreResult<()>,
	aim: impl FnOnce() -> CoreResult<()>,
	mut scroll: impl FnMut(i32, i32) -> CoreResult<()>,
	mut wait: impl FnMut(Duration) -> CoreResult<()>,
) -> CoreResult<()> {
	let (wheel_x, wheel_y) = quartz_scroll_deltas(dx, dy)?;
	let mut steps = wheel_steps_iter(wheel_x, wheel_y, MAX_REPORT_WHEEL_EVENTS).peekable();
	if steps.peek().is_none() {
		return Ok(());
	}
	before_post()?;
	aim()?;
	wait(TAP_HOLD)?;
	for (index, (wheel_x, wheel_y)) in steps.enumerate() {
		if index > 0 {
			wait(WHEEL_STEP_GAP)?;
		}
		before_post()?;
		scroll(wheel_x, wheel_y)?;
	}
	Ok(())
}

/// A pointer event whose flags carry no modifiers: a `HIDSystemState` source
/// would otherwise inherit whatever the user is physically holding.
fn mouse_event(
	source: &CGEventSource,
	event_type: CGEventType,
	location: CGPoint,
	button: CGMouseButton,
) -> CoreResult<CFRetained<CGEvent>> {
	let event = CGEvent::new_mouse_event(Some(source), event_type, location, button)
		.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz pointer event"))?;
	CGEvent::set_flags(Some(&event), CGEventFlags::empty());
	Ok(event)
}

fn window_local(window: &DesktopWindow, x: f64, y: f64) -> CGPoint {
	CGPoint::new(x - f64::from(window.x), y - f64::from(window.y))
}

fn post_takeover_key(pid: libc::pid_t, wid: u32, event: &CGEvent) -> CoreResult<()> {
	// Stop rather than typing into a newly user-selected app/window. Key
	// releases must still pass through so held keys do not leak.
	post_guarded(event, || skylight::require_front_window(pid, wid), post_global)
}

/// One key typed into the target, carrying the text it types as its Unicode
/// payload.
#[derive(Debug, PartialEq, Eq)]
enum TypedKey<'a> {
	/// A key of the current keyboard layout, with the modifiers it needs.
	Layout(Keystroke, &'a str),
	/// Text sent on virtual key 0: applications that read the Unicode payload
	/// type it, applications that read the key code see `a`.
	Unicode(&'a str),
}

/// UTF-16 units a Quartz keyboard event carries at most.
const MAX_EVENT_UNITS: usize = 20;

/// The keys that type `text` into `window`. A remote screen forwards key
/// codes and drops the Unicode payload, so it gets the keys of the layout
/// `layout` looks up; a local application reads the payload on virtual key 0.
fn keys_for<'t, S: Fn(char) -> Option<Keystroke>>(
	window: &DesktopWindow,
	text: &'t str,
	remote: Option<RemoteScreen>,
	layout: impl FnOnce() -> CoreResult<Option<S>>,
) -> CoreResult<Vec<TypedKey<'t>>> {
	match remote {
		Some(_) => typed_keys(window, text, remote_layout(window, layout)?),
		None => Ok(unicode_keys(text)),
	}
}

/// The lookup `layout` gives for keys into `window`, a remote screen. A
/// layout without Unicode key layout data has none, which refuses rather than
/// report every character as one no key types.
fn remote_layout<S>(
	window: &DesktopWindow,
	layout: impl FnOnce() -> CoreResult<Option<S>>,
) -> CoreResult<S> {
	layout()?.ok_or_else(|| {
		DesktopError::input_failed(format!(
			"window {} ({}) shows a remote screen, which receives key codes, and the current \
			 keyboard layout publishes no Unicode key layout data to find them in; nothing was sent; \
			 switch to another keyboard layout",
			window.id, window.app,
		))
	})
}

/// `text` as Unicode payloads on virtual key 0, grapheme by grapheme. Line
/// breaks and tabs go out as their own keys: an application that reads the key
/// code (web content in a background window) would type key 0's `a` for them.
fn unicode_keys(text: &str) -> Vec<TypedKey<'_>> {
	let mut keys = Vec::new();
	for grapheme in graphemes_str(text) {
		let code = match grapheme {
			"\r" | "\n" | "\r\n" => Some(RETURN),
			"\t" => Some(TAB),
			_ => None,
		};
		match code {
			Some(code) => {
				keys.push(TypedKey::Layout(Keystroke { code, shift: false, option: false }, grapheme));
			},
			None => keys.extend(unicode_runs(grapheme).map(TypedKey::Unicode)),
		}
	}
	keys
}

/// The layout keys that type `text` into `window`, from `stroke`'s lookup.
/// Text no key types fails before anything is posted.
fn typed_keys<'t>(
	window: &DesktopWindow,
	text: &'t str,
	stroke: impl Fn(char) -> Option<Keystroke>,
) -> CoreResult<Vec<TypedKey<'t>>> {
	let mut keys = Vec::with_capacity(text.len());
	let mut untypable = Vec::new();
	for grapheme in graphemes_str(text) {
		let mut characters = grapheme.chars();
		let character = match (characters.next(), characters.next(), characters.next()) {
			(Some(character), None, _) => Some(character),
			// CR LF is one grapheme and one Return.
			(Some('\r'), Some('\n'), None) => Some('\r'),
			_ => None,
		};
		if let Some(stroke) = character.and_then(&stroke) {
			keys.push(TypedKey::Layout(stroke, grapheme));
		} else if !untypable.contains(&grapheme) {
			untypable.push(grapheme);
		}
	}
	if untypable.is_empty() {
		return Ok(keys);
	}
	Err(DesktopError::invalid_key(format!(
		"window {} ({}) shows a remote screen, which receives key codes and ignores typed text, and \
		 no key on the current keyboard layout types {}; nothing was typed",
		window.id,
		window.app,
		untypable.join(" "),
	)))
}

/// Splits `text` into runs a Quartz keyboard event can carry, never splitting
/// a character.
fn unicode_runs(text: &str) -> impl Iterator<Item = &str> {
	let mut rest = text;
	std::iter::from_fn(move || {
		if rest.is_empty() {
			return None;
		}
		let mut units = 0;
		let end = rest
			.char_indices()
			.find(|(_, character)| {
				units += character.len_utf16();
				units > MAX_EVENT_UNITS
			})
			.map_or(rest.len(), |(index, _)| index);
		let (run, tail) = rest.split_at(end);
		rest = tail;
		Some(run)
	})
}

/// Pause after each key transition. A device that samples HID report state
/// loses a press or release that lasts less than its report interval.
const fn key_gap(remote: Option<RemoteScreen>) -> Duration {
	match remote {
		Some(RemoteScreen::HidReports) => REPORT_KEY_GAP,
		Some(RemoteScreen::KeyEvents) | None => KEY_GAP,
	}
}

/// Types `keys` with `gap` after every transition, pressing Shift and Option
/// as modifier keys only while a key needs them: a client that forwards input
/// to another machine sends modifier keys, not event flags. `guard` runs
/// before every press, modifier presses included; when it fails nothing more
/// is pressed. Modifiers still held when posting fails or the operation is
/// cancelled are released.
fn type_keys(
	source: &CGEventSource,
	keys: &[TypedKey<'_>],
	gap: Duration,
	mut guard: impl FnMut() -> CoreResult<()>,
	mut post: impl FnMut(&CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	const MODIFIERS: [KeyName; 2] = [KeyName::Shift, KeyName::Alt];
	let mut held = Modifiers::default();
	let result = (|| {
		for (index, key) in keys.iter().enumerate() {
			control::check()?;
			let (code, wanted, text) = match *key {
				TypedKey::Layout(stroke, text) => {
					let wanted =
						Modifiers { shift: stroke.shift, alt: stroke.option, ..Modifiers::default() };
					(stroke.code, wanted, text)
				},
				TypedKey::Unicode(text) => (0, Modifiers::default(), text),
			};
			for modifier in MODIFIERS {
				let down = modifier_held(wanted, modifier);
				if modifier_held(held, modifier) != down {
					// An attempted press counts as held: it may have reached the
					// target. A release counts only once posted, so the final
					// cleanup retries a release that failed.
					let mut next = held;
					update_modifier(&mut next, modifier, down);
					if down {
						guard()?;
						held = next;
					}
					post_key(source, modifier, down, modifier_flags(next), &mut post)?;
					held = next;
					control::wait(gap)?;
				}
			}
			let mut units = [0u16; MAX_EVENT_UNITS];
			let mut length = 0;
			for character in text.chars() {
				length += character.encode_utf16(&mut units[length..]).len();
			}
			let press = CGEvent::new_keyboard_event(Some(source), code, true).ok_or_else(|| {
				DesktopError::input_failed("failed to create a Quartz keyboard event")
			})?;
			let release = CGEvent::new_keyboard_event(Some(source), code, false).ok_or_else(|| {
				DesktopError::input_failed("failed to create a Quartz keyboard event")
			})?;
			for event in [&press, &release] {
				// SAFETY: `units` contains `length` initialized UTF-16 code units.
				unsafe {
					CGEvent::keyboard_set_unicode_string(Some(event), length as u64, units.as_ptr());
				}
				CGEvent::set_flags(Some(event), modifier_flags(held));
			}
			guard()?;
			// Once the last key is pressed the text is out: a cancel then must
			// not report it unsent.
			let last = index + 1 == keys.len();
			let result = post(&press).and_then(|()| control::sent_gap_wait(gap, last));
			let cleanup = control::cleanup(|| post(&release));
			skylight::after_cleanup(result, cleanup)?;
			control::sent_gap_wait(gap, last)?;
		}
		Ok(())
	})();
	let release = control::cleanup(|| {
		let mut result = Ok(());
		for modifier in MODIFIERS.into_iter().rev() {
			if modifier_held(held, modifier) {
				update_modifier(&mut held, modifier, false);
				let release = post_key(source, modifier, false, modifier_flags(held), &mut post);
				result = skylight::after_cleanup(result, release);
			}
		}
		result
	});
	skylight::after_cleanup(result, release)
}

/// Refuses background `keys` into Screen Sharing when any of them needs Shift
/// or Option. The refusal says nothing about the text, neither which characters
/// nor how many: it may be a password.
fn require_unmodified(window: &DesktopWindow, keys: &[TypedKey<'_>]) -> CoreResult<()> {
	if keys
		.iter()
		.any(|key| matches!(key, TypedKey::Layout(stroke, _) if stroke.shift || stroke.option))
	{
		return Err(keyboard_modifiers_refusal(window, "type text that needs Shift or Option"));
	}
	Ok(())
}

/// Key transitions `(keycode, down)` that press `keys` like a hardware
/// keyboard, holding Shift and Option only while a key needs them.
/// `typed_keys` gives a remote screen only layout keys.
fn bare_transitions(keys: &[TypedKey<'_>]) -> Vec<(u16, bool)> {
	const SHIFT: u16 = 56;
	const OPTION: u16 = 58;
	let mut transitions = Vec::with_capacity(keys.len() * 2 + 2);
	let (mut shift, mut option) = (false, false);
	for key in keys {
		let TypedKey::Layout(stroke, _) = *key else {
			continue;
		};
		for (held, wanted, code) in
			[(&mut shift, stroke.shift, SHIFT), (&mut option, stroke.option, OPTION)]
		{
			if *held != wanted {
				*held = wanted;
				transitions.push((code, wanted));
			}
		}
		transitions.push((stroke.code, true));
		transitions.push((stroke.code, false));
	}
	if option {
		transitions.push((OPTION, false));
	}
	if shift {
		transitions.push((SHIFT, false));
	}
	transitions
}

/// Posts bare key transitions at the HID tap ([`post_bare`]).
fn post_bare_keys(
	transitions: &[(u16, bool)],
	gap: Duration,
	guard: impl FnMut() -> CoreResult<()>,
) -> CoreResult<()> {
	let mut held = BareModifiers::default();
	post_transitions(transitions, gap, guard, |code, down| post_bare(code, down, &mut held))
}

/// Posts one bare key transition at the HID tap: a null source and no
/// Unicode override, so the target reads the key as a hardware keyboard's.
/// Only a press can be cancelled; a release always goes out.
///
/// `CoreGraphics` gives a null-source event the HID system state's flags
/// plus the key's own marks (Fn, Help, keypad), and posting it at the HID
/// tap makes its flags the state, so one Delete, arrow or function key left
/// Fn held for every later key. Each event therefore carries only the
/// modifier keys its own run holds ([`BareModifiers`]).
fn post_bare(code: u16, down: bool, held: &mut BareModifiers) -> CoreResult<()> {
	if down {
		control::check()?;
	}
	// SAFETY: A null source is documented as valid for keyboard events.
	let raw = unsafe { create_keyboard_event(ptr::null_mut(), code, down) };
	if raw.is_null() {
		return Err(DesktopError::input_failed("failed to create a Quartz keyboard event"));
	}
	// SAFETY: `raw` is a non-null create-rule event whose ownership moves
	// here.
	let event =
		unsafe { CFRetained::from_raw(std::ptr::NonNull::new(raw).expect("non-null event")) };
	let flags = held.flags(code, down, CGEvent::flags(Some(&event)).bits());
	CGEvent::set_flags(Some(&event), CGEventFlags::from_bits_retain(flags));
	post_global(&event)
}

/// The modifier keys a run of bare transitions holds, as the device bits a
/// hardware keyboard reports for each (left and right apart).
#[derive(Clone, Copy, Debug, Default)]
struct BareModifiers(u64);

impl BareModifiers {
	/// Modifier state bits a posted event's flags carry: Shift, Control,
	/// Option, Command, the Fn, Help and keypad marks, and the per-side
	/// device bits. Caps Lock and the rest of `derived` pass through.
	const STATE: u64 = CGEventFlags::MaskShift.bits()
		| CGEventFlags::MaskControl.bits()
		| CGEventFlags::MaskAlternate.bits()
		| CGEventFlags::MaskCommand.bits()
		| CGEventFlags::MaskSecondaryFn.bits()
		| CGEventFlags::MaskHelp.bits()
		| CGEventFlags::MaskNumericPad.bits()
		| release::DEVICE_FLAGS;

	/// Flags for transition `(code, down)`, whose event `CoreGraphics`
	/// created with `derived`: its modifier bits replaced by those of the
	/// keys held once the transition is posted.
	fn flags(&mut self, code: u16, down: bool, derived: u64) -> u64 {
		let side = release::MODIFIERS
			.iter()
			.flat_map(|(_, sides)| sides)
			.find(|&&(side, _)| side == code);
		if let Some(&(_, device)) = side {
			if down {
				self.0 |= device;
			} else {
				self.0 &= !device;
			}
		}
		let held = release::MODIFIERS
			.iter()
			.filter(|(_, sides)| sides.iter().any(|&(_, device)| self.0 & device != 0))
			.fold(self.0, |held, (flag, _)| held | flag);
		(derived & !Self::STATE) | held
	}
}

/// Presses the chord `keys` as bare transitions ([`post_bare`]), running
/// `guard` before every press.
fn press_bare_chord(
	keys: &[KeyPress],
	gap: Duration,
	guard: impl FnMut() -> CoreResult<()>,
) -> CoreResult<()> {
	if keys.is_empty() {
		return Err(empty_chord());
	}
	let mut held = BareModifiers::default();
	hold_transitions(keys, gap, guard, || Ok(()), |code, down| post_bare(code, down, &mut held))
}

/// Holds `keys` as bare transitions ([`post_bare`]) while `body` runs,
/// running `guard` before every press.
fn hold_bare_keys(
	keys: &[KeyPress],
	gap: Duration,
	guard: impl FnMut() -> CoreResult<()>,
	body: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	let mut held = BareModifiers::default();
	hold_transitions(keys, gap, guard, body, |code, down| post_bare(code, down, &mut held))
}

/// Presses `keys` in order through `post`, each once `guard` passes, runs
/// `body` while they are held, then releases them in reverse, with `gap`
/// after every transition. A key counts as held from its attempted press
/// until its release posts; keys still held when posting, `body` or the
/// operation fails are released.
fn hold_transitions(
	keys: &[KeyPress],
	gap: Duration,
	mut guard: impl FnMut() -> CoreResult<()>,
	body: impl FnOnce() -> CoreResult<()>,
	mut post: impl FnMut(u16, bool) -> CoreResult<()>,
) -> CoreResult<()> {
	let mut held = 0;
	let result = (|| {
		for key in keys {
			control::check()?;
			guard()?;
			held += 1;
			post(key.code, true)?;
			control::sent_gap_wait(gap, held == keys.len())?;
		}
		body()?;
		while let Some(key) = keys[..held].last() {
			post(key.code, false)?;
			held -= 1;
			control::sent_gap_wait(gap, true)?;
		}
		Ok(())
	})();
	let cleanup = control::cleanup(|| {
		let mut result = Ok(());
		for key in keys[..held].iter().rev() {
			result = skylight::after_cleanup(result, post(key.code, false));
		}
		result
	});
	skylight::after_cleanup(result, cleanup)
}

/// Posts `transitions` with `gap` after each, running `guard` before every
/// press. A key counts as held from its attempted press until its release
/// posts; keys still held when posting fails or is cancelled are released.
/// After the last press nothing can be cancelled.
fn post_transitions(
	transitions: &[(u16, bool)],
	gap: Duration,
	mut guard: impl FnMut() -> CoreResult<()>,
	mut post: impl FnMut(u16, bool) -> CoreResult<()>,
) -> CoreResult<()> {
	let last_press = transitions.iter().rposition(|&(_, down)| down);
	let mut held = [false; 128];
	let mut result = Ok(());
	for (index, &(code, down)) in transitions.iter().enumerate() {
		let sent = last_press.is_none_or(|last| index >= last);
		result = (if sent && !down {
			Ok(())
		} else {
			control::check()
		})
		.and_then(|()| {
			if down {
				guard()?;
				held[usize::from(code)] = true;
			}
			post(code, down)?;
			held[usize::from(code)] = down;
			control::sent_gap_wait(gap, sent)
		});
		if result.is_err() {
			break;
		}
	}
	let cleanup = control::cleanup(|| {
		let mut result = Ok(());
		for (code, down) in held.into_iter().enumerate().rev() {
			if down {
				result = skylight::after_cleanup(result, post(code as u16, false));
			}
		}
		result
	});
	skylight::after_cleanup(result, cleanup)
}

/// Wait before the first foreground keystroke: a surface that was just
/// activated drops keys until it re-arms its input handling (remote-desktop
/// clients re-grab the keyboard over hundreds of milliseconds), and even an
/// already-front one eats a key sent the instant focus settles.
const fn first_key_settle(activated: bool) -> Duration {
	if activated {
		Duration::from_millis(200)
	} else {
		Duration::from_millis(20)
	}
}

fn global_chord(source: &CGEventSource, keys: &[KeyName]) -> CoreResult<()> {
	press_chord(source, &local_chord(keys, layout_strokes)?, KEY_GAP, post_global)
}

fn press_chord(
	source: &CGEventSource,
	keys: &[KeyPress],
	gap: Duration,
	post: impl FnMut(&CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	if keys.is_empty() {
		return Err(empty_chord());
	}
	hold_presses(source, keys, gap, post, || Ok(()))
}

fn with_held_keys(
	source: &CGEventSource,
	keys: &[KeyName],
	gap: Duration,
	post: impl FnMut(&CGEvent) -> CoreResult<()>,
	body: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	hold_presses(source, &ansi_keys(keys)?, gap, post, body)
}

/// A key and the virtual key code that presses it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct KeyPress {
	name: KeyName,
	code: u16,
}

/// `keys` at the ANSI key positions that macOS virtual key codes name.
fn ansi_keys(keys: &[KeyName]) -> CoreResult<Vec<KeyPress>> {
	keys
		.iter()
		.map(|&name| Ok(KeyPress { name, code: key_code(name)? }))
		.collect()
}

fn empty_chord() -> DesktopError {
	DesktopError::invalid_key("key chord must not be empty")
}

/// The keyboard layout layer a chord's characters are looked up in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum KeyLayer {
	/// The keys that type each character, with the Shift or Option it needs.
	Typing,
	/// The keys an app reads a Command shortcut's character from.
	Command,
}

/// The presses for the chord `keys` into `window`, each character on the key
/// of the current layout that `layout` looks up. An app reads a local key
/// code through that layout, and a Command shortcut through its Command layer
/// (AZERTY's has `a` where ANSI has `q`); a character the layout lacks, or
/// every character when the layout publishes no key data, stays at its ANSI
/// key. A remote screen hands key codes to the remote computer, which reads
/// them through its own layout, so a character no key types there is refused.
fn chord_keys<S: Fn(char) -> Option<Keystroke>>(
	window: &DesktopWindow,
	keys: &[KeyName],
	remote: Option<RemoteScreen>,
	layout: impl FnOnce(KeyLayer) -> CoreResult<Option<S>>,
) -> CoreResult<Vec<KeyPress>> {
	if remote.is_some() {
		let stroke = remote_layout(window, || layout(KeyLayer::Typing))?;
		return layout_chord(keys, stroke, |character| {
			Err(DesktopError::invalid_key(format!(
				"window {} ({}) shows a remote screen, which receives key codes, and no key on the \
				 current keyboard layout types '{character}'; nothing was sent",
				window.id, window.app,
			)))
		});
	}
	local_chord(keys, layout)
}

/// `keys` for a local app, which reads each key code through the current
/// layout and a Command shortcut through its Command layer ([`chord_keys`]).
/// A chord with no character reads no layout. A Ctrl or Option chord without
/// Command takes a character's layout key only when that key needs no
/// modifier the chord does not name: an app matches those shortcuts by key
/// and modifiers, so AZERTY's `ctrl+1` stays Ctrl on the `1` key, unshifted,
/// as the user presses it. A failed layout read stops the call before any
/// key is posted: an ANSI fallback could turn select-all into quit.
fn local_chord<S: Fn(char) -> Option<Keystroke>>(
	keys: &[KeyName],
	layout: impl FnOnce(KeyLayer) -> CoreResult<Option<S>>,
) -> CoreResult<Vec<KeyPress>> {
	if !keys.iter().any(|key| matches!(key, KeyName::Char(_))) {
		return ansi_keys(keys);
	}
	let command = keys.contains(&KeyName::Meta);
	let layer = if command {
		KeyLayer::Command
	} else {
		KeyLayer::Typing
	};
	let Some(stroke) = layout(layer)? else {
		return ansi_keys(keys);
	};
	let shortcut = !command
		&& keys
			.iter()
			.any(|key| matches!(key, KeyName::Ctrl | KeyName::Alt));
	let unadded = |key: &Keystroke| {
		!shortcut
			|| (!is_keypad(key.code)
				&& (!key.shift || keys.contains(&KeyName::Shift))
				&& (!key.option || keys.contains(&KeyName::Alt)))
	};
	layout_chord(
		keys,
		|character| stroke(character).filter(unadded),
		|character| Ok(Keystroke { code: char_key_code(character)?, shift: false, option: false }),
	)
}

/// `keys` with each character on `stroke`'s key for it, or `missing`'s when
/// it has none, preceded by the Shift or Option that key needs unless the
/// chord already names it. Letters are matched case-insensitively, as on the
/// ANSI path.
fn layout_chord(
	keys: &[KeyName],
	stroke: impl Fn(char) -> Option<Keystroke>,
	missing: impl Fn(char) -> CoreResult<Keystroke>,
) -> CoreResult<Vec<KeyPress>> {
	let mut chord = Vec::with_capacity(keys.len() + 2);
	for &name in keys {
		let KeyName::Char(character) = name else {
			chord.push(KeyPress { name, code: key_code(name)? });
			continue;
		};
		let key = match stroke(character.to_ascii_lowercase()) {
			Some(key) => key,
			None => missing(character)?,
		};
		for (needed, modifier) in [(key.shift, KeyName::Shift), (key.option, KeyName::Alt)] {
			// Once per chord: a second Shift would be released, in reverse,
			// while the first character's key is still down.
			if needed && !keys.contains(&modifier) && !chord.iter().any(|press| press.name == modifier)
			{
				chord.push(KeyPress { name: modifier, code: key_code(modifier)? });
			}
		}
		chord.push(KeyPress { name, code: key.code });
	}
	Ok(chord)
}

fn hold_presses(
	source: &CGEventSource,
	keys: &[KeyPress],
	gap: Duration,
	mut post: impl FnMut(&CGEvent) -> CoreResult<()>,
	body: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	let mut active = Modifiers::default();
	let mut pressed = 0;
	let mut result = Ok(());
	// The attempted key counts as pressed before it posts: a failed post may
	// still have reached the target, and its release clears its modifier flag
	// before the held keys' releases carry `active` (unlike `hold_keys`).
	for &key in keys {
		if let Err(error) = control::check() {
			result = Err(error);
			break;
		}
		update_modifier(&mut active, key.name, true);
		pressed += 1;
		if let Err(error) = control::check()
			.and_then(|()| post_code(source, key.code, true, modifier_flags(active), &mut post))
			.and_then(|()| control::sent_gap_wait(gap, pressed == keys.len()))
		{
			result = Err(error);
			break;
		}
	}
	if result.is_ok() {
		result = body();
	}
	let cleanup = control::cleanup(|| {
		let mut cleanup = Ok(());
		for &key in keys[..pressed].iter().rev() {
			update_modifier(&mut active, key.name, false);
			// A device that samples HID report state drops transitions closer
			// than its report interval, so every release, the last included,
			// is followed by `gap` before the next transition can go out.
			let release = post_code(source, key.code, false, modifier_flags(active), &mut post)
				.and_then(|()| control::wait(gap));
			cleanup = skylight::after_cleanup(cleanup, release);
		}
		cleanup
	});
	skylight::after_cleanup(result, cleanup)
}

fn post_key(
	source: &CGEventSource,
	key: KeyName,
	down: bool,
	flags: CGEventFlags,
	post: &mut impl FnMut(&CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	post_code(source, key_code(key)?, down, flags, post)
}

fn post_code(
	source: &CGEventSource,
	code: u16,
	down: bool,
	flags: CGEventFlags,
	post: &mut impl FnMut(&CGEvent) -> CoreResult<()>,
) -> CoreResult<()> {
	let event = CGEvent::new_keyboard_event(Some(source), code, down)
		.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz keyboard event"))?;
	CGEvent::set_flags(Some(&event), flags);
	post(&event)
}

const fn update_modifier(modifiers: &mut Modifiers, key: KeyName, down: bool) {
	match key {
		KeyName::Ctrl => modifiers.ctrl = down,
		KeyName::Alt => modifiers.alt = down,
		KeyName::Shift => modifiers.shift = down,
		KeyName::Meta => modifiers.meta = down,
		_ => {},
	}
}

fn key_code(key: KeyName) -> CoreResult<u16> {
	let code = match key {
		KeyName::Ctrl => 59,
		KeyName::Alt => 58,
		KeyName::Shift => 56,
		KeyName::Meta => 55,
		KeyName::Enter => 36,
		KeyName::Escape => 53,
		KeyName::Tab => 48,
		KeyName::Space => 49,
		KeyName::Backspace => 51,
		KeyName::Delete => 117,
		KeyName::Insert => 114,
		KeyName::Home => 115,
		KeyName::End => 119,
		KeyName::PageUp => 116,
		KeyName::PageDown => 121,
		KeyName::Up => 126,
		KeyName::Down => 125,
		KeyName::Left => 123,
		KeyName::Right => 124,
		KeyName::CapsLock => 57,
		KeyName::NumLock => 71,
		KeyName::PrintScreen => 105,
		KeyName::F1 => 122,
		KeyName::F2 => 120,
		KeyName::F3 => 99,
		KeyName::F4 => 118,
		KeyName::F5 => 96,
		KeyName::F6 => 97,
		KeyName::F7 => 98,
		KeyName::F8 => 100,
		KeyName::F9 => 101,
		KeyName::F10 => 109,
		KeyName::F11 => 103,
		KeyName::F12 => 111,
		KeyName::F13 => 105,
		KeyName::F14 => 107,
		KeyName::F15 => 113,
		KeyName::F16 => 106,
		KeyName::F17 => 64,
		KeyName::F18 => 79,
		KeyName::F19 => 80,
		KeyName::F20 => 90,
		KeyName::F21 => 110,
		KeyName::F22 => 111,
		KeyName::F23 => 112,
		KeyName::F24 => 113,
		KeyName::Char(character) => char_key_code(character)?,
	};
	Ok(code)
}

fn char_key_code(character: char) -> CoreResult<u16> {
	let normalized = character.to_ascii_lowercase();
	let code = match normalized {
		'a' => 0,
		's' => 1,
		'd' => 2,
		'f' => 3,
		'h' => 4,
		'g' => 5,
		'z' => 6,
		'x' => 7,
		'c' => 8,
		'v' => 9,
		'b' => 11,
		'q' => 12,
		'w' => 13,
		'e' => 14,
		'r' => 15,
		'y' => 16,
		't' => 17,
		'1' => 18,
		'2' => 19,
		'3' => 20,
		'4' => 21,
		'6' => 22,
		'5' => 23,
		'=' => 24,
		'9' => 25,
		'7' => 26,
		'-' => 27,
		'8' => 28,
		'0' => 29,
		']' => 30,
		'o' => 31,
		'u' => 32,
		'[' => 33,
		'i' => 34,
		'p' => 35,
		'l' => 37,
		'j' => 38,
		'\'' => 39,
		'k' => 40,
		';' => 41,
		'\\' => 42,
		',' => 43,
		'/' => 44,
		'n' => 45,
		'm' => 46,
		'.' => 47,
		'`' => 50,
		_ => {
			return Err(DesktopError::invalid_key(format!(
				"key '{character}' has no macOS virtual keycode"
			)));
		},
	};
	Ok(code)
}

/// Delivers real HID pointer input to `window` while it is the frontmost key
/// window, then restores focus, any known covering window, and the user's
/// pointer. Raising a single covering window is not an exact z-order snapshot.
/// With `return_focus`, user input during the action does not cancel the
/// restoration.
/// With `menu`, the item path is chosen in the menu the click opens before
/// focus goes back, which would close the menu. `activated` runs once focus
/// moved to the target ([`skylight::with_foreground`]).
fn foreground_pointer(
	source: &CGEventSource,
	window: &DesktopWindow,
	pid: libc::pid_t,
	wid: u32,
	event: PointerEvent,
	return_focus: bool,
	menu: Option<&[String]>,
	activated: impl FnOnce(),
) -> CoreResult<()> {
	let kind = pointer_kind(&event);
	let timeout = if may_open_context_menu(&event) {
		ax::open_menu::CONTEXT_MENU_TIMEOUT
	} else {
		ax::open_menu::CONTROL_MENU_TIMEOUT
	};
	let input = skylight::ForegroundInput::Pointer;
	preserving_cursor(source, || {
		skylight::with_foreground(pid, wid, return_focus, input, |moved| {
			if moved {
				activated();
			}
			let choices = control::user_choices();
			let mut occluder = None;
			let result = uncover(window, pid, wid, &event, &mut occluder)
				.and_then(|()| skylight::require_front_window(pid, wid))
				.and_then(|()| match (event, menu) {
					(PointerEvent::Scroll { x, y, dx, dy }, _) => {
						let side = primer_side(window, x);
						global_scroll(source, x, y, dx, dy, side, || {
							skylight::require_front_window(pid, wid)
						})
					},
					(event, None) => global_pointer(source, event),
					(event, Some(path)) => {
						let before = capture::menu_windows(pid).ok_or_else(|| {
							DesktopError::input_failed(format!(
								"cannot list the open menus of window {} ({}), so no menu item could be \
								 chosen; nothing was sent",
								window.id, window.app,
							))
						})?;
						ax::open_menu::guard(
							ax::open_menu::Press::Pointer { kind, window },
							Some(&before),
							Some(path),
							|| global_pointer(source, event),
							|before, path| {
								ax::open_menu::settle(pid, pid, before, path, timeout, || Ok(()))
							},
						)
					},
				});
			// Capture before raising, so even a failed raise/re-hit-test retains
			// the restoration token. Never reorder over a user-selected app.
			let cleanup = if (return_focus || control::user_choices() == choices)
				&& skylight::is_front_window(pid, wid)
			{
				control::cleanup(|| {
					occluder.map_or(Ok(()), |occluder: Occluder| {
						ax::raise_window_id(occluder.pid, occluder.window)
					})
				})
			} else {
				Ok(())
			};
			skylight::after_cleanup(result, cleanup)
		})
	})
}

/// A window that covered part of a takeover target until the target was
/// raised over it.
struct Occluder {
	pid:    libc::pid_t,
	window: u32,
}

/// Makes sure every point `event` hits lands on the target window.
///
/// HID input goes to whatever surface is frontmost at the point, and making
/// the target key does not raise it, so a covered target would hand the input
/// to the window above it. The target is raised when anything covers one of
/// the points and the input refuses if it stays covered. Missing hit-test
/// ownership is not evidence that input can safely hit the target.
fn uncover(
	window: &DesktopWindow,
	pid: libc::pid_t,
	wid: u32,
	event: &PointerEvent,
	occluder: &mut Option<Occluder>,
) -> CoreResult<()> {
	let points = event_points(window, event);
	let covering = || -> CoreResult<Option<ax::PointOwner>> {
		let mut first = None;
		for (x, y) in points.into_iter().flatten() {
			control::check()?;
			let (owner, element) = ax::point_owner(x, y).ok_or_else(|| {
				DesktopError::input_failed(format!(
					"cannot determine which window owns takeover point ({x}, {y}); no input was sent"
				))
			})?;
			if owner.window.is_none() {
				return Err(DesktopError::input_failed(unowned_point(
					owner.pid,
					ax::listed_window_id(owner.pid, &element),
					pid,
					wid,
					skylight::window_parent,
				)));
			}
			if covers(&owner, pid, wid) && first.is_none() {
				first = Some(owner);
			}
		}
		Ok(first)
	};
	let Some(first) = covering()? else {
		return Ok(());
	};
	*occluder = first
		.window
		.map(|window| Occluder { pid: first.pid, window });
	// Some windows do not support AXRaise (iPhone Mirroring answers
	// kAXErrorActionUnsupported) yet come forward on their own shortly after
	// activation, so a failed raise is not final: the re-hit-test decides.
	control::check()?;
	let raise_error = ax::MacAx::new().raise(window).err();
	let deadline = Instant::now() + UNCOVER_TIMEOUT;
	loop {
		match covering()? {
			None => return Ok(()),
			Some(owner) if Instant::now() >= deadline => {
				let raise = raise_error.map_or_default(|error| match error.code {
					// The hit-test has settled what the app's reply left open.
					ErrorCode::AxUnconfirmed => " (raising it did not uncover it)".to_owned(),
					_ => format!(" ({error})"),
				});
				return Err(DesktopError::input_failed(format!(
					"window {wid} stays covered by process {} at the takeover input point{raise}, so \
					 the input would land on the covering window; no input was sent",
					owner.pid,
				)));
			},
			Some(_) => control::wait(Duration::from_millis(20))?,
		}
	}
}

/// The refusal for a takeover point whose surface, of process `owner`, AX
/// places in no window. When the window that lists it (`listed`) is attached
/// to the target, as a suggestion list is to the window it drops from, the
/// refusal names the route that reaches it.
fn unowned_point(
	owner: libc::pid_t,
	listed: Option<u32>,
	pid: libc::pid_t,
	wid: u32,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> String {
	match listed
		.filter(|&listed| owner == pid && attached_under(listed, parent_of, |parent| parent == wid))
	{
		Some(listed) => format!(
			"takeover point is on window {listed}, which is attached to window {wid}; no input was \
			 sent: a click without takeover reaches it in the background"
		),
		None => "takeover point has no identifiable native window; no input was sent".to_owned(),
	}
}

/// Whether the surface at a point belongs to something other than the target
/// window. A same-process panel or unknown window id is not exact ownership.
fn covers(owner: &ax::PointOwner, pid: libc::pid_t, wid: u32) -> bool {
	owner.pid != pid || owner.window != Some(wid)
}

/// The global points a pointer event hits first and last. A scroll's primer
/// starts beside the scroll point.
fn event_points(window: &DesktopWindow, event: &PointerEvent) -> [Option<(f64, f64)>; 2] {
	match event {
		PointerEvent::Click { x, y, .. }
		| PointerEvent::Hold { x, y, .. }
		| PointerEvent::Move { x, y } => [Some((*x, *y)), None],
		PointerEvent::Scroll { x, y, .. } => {
			[Some((primer_side(window, *x).mul_add(PRIMER_OFFSETS[0], *x), *y)), Some((*x, *y))]
		},
		PointerEvent::Drag { path, .. } => [path.first().copied(), path.last().copied()],
	}
}

/// The horizontal direction from a scroll point toward the centre of
/// `window`, where the primer starts: `1.0` right, `-1.0` left.
fn primer_side(window: &DesktopWindow, x: f64) -> f64 {
	if x < f64::from(window.x) + f64::from(window.width) / 2.0 {
		1.0
	} else {
		-1.0
	}
}

/// Runs HID-tap pointer input for a window target, then warps the user's
/// cursor back to where it was.
///
/// Foreground delivery must post at the HID tap (canvas/game toolkits drop
/// pid-routed events), which moves the real cursor; without the warp back it
/// stays wherever the agent last clicked. `action` must include its own settle
/// delay (see [`skylight::with_foreground`]) so the target consumes the events
/// before the warp: warps generate no events, so the target keeps its hover and
/// click state. Desktop-root input is left alone because it is meant to drive
/// the user's pointer.
fn preserving_cursor(
	source: &CGEventSource,
	action: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	let prior =
		CGEvent::location(Some(&*CGEvent::new(Some(source)).ok_or_else(|| {
			DesktopError::input_failed("failed to read the Quartz cursor location")
		})?));
	let result = action();
	// Attempt both operations even if one fails, and distinguish restoration
	// failure from non-delivery so callers do not blindly repeat the action.
	let warp = CGWarpMouseCursorPosition(prior);
	let associate = CGAssociateMouseAndMouseCursorPosition(true);
	let cleanup = [warp, associate]
		.into_iter()
		.find(|error| *error != CGError::Success)
		.map_or(Ok(()), |error| {
			Err(DesktopError::input_failed(format!(
				"restoring the user's cursor failed ({:?})",
				error.0,
			)))
		});
	skylight::after_cleanup(result, cleanup)
}

/// Moves the real pointer to `point` before HID input there, since `AppKit`
/// hit-tests some clicks and pointer captures against the actual cursor
/// rather than the event location.
fn warp_pointer(point: CGPoint) -> CoreResult<()> {
	control::check()?;
	let _ = CGWarpMouseCursorPosition(point);
	// Re-couples the mouse-delta stream so the next event hit-tests at the
	// warped point instead of freezing local input.
	let _ = CGAssociateMouseAndMouseCursorPosition(true);
	control::wait(POINTER_SETTLE)
}

/// Holds `modifiers` as physical key transitions on the HID queue around
/// `gesture`, releasing them in reverse order even when it fails. Flag bits
/// on the pointer events alone do not establish modifier state for every
/// `AppKit` view.
fn with_global_modifiers<T>(
	source: &CGEventSource,
	modifiers: Modifiers,
	gesture: impl FnOnce(CGEventFlags) -> CoreResult<T>,
) -> CoreResult<T> {
	const ORDER: [KeyName; 4] = [KeyName::Ctrl, KeyName::Alt, KeyName::Shift, KeyName::Meta];
	let mut held = Modifiers::default();
	let result = (|| {
		for key in ORDER {
			if !modifier_held(modifiers, key) {
				continue;
			}
			control::check()?;
			update_modifier(&mut held, key, true);
			post_key(source, key, true, modifier_flags(held), &mut post_global)?;
			control::wait(KEY_GAP)?;
		}
		gesture(modifier_flags(held))
	})();
	let release = control::cleanup(|| {
		let mut result = Ok(());
		for key in ORDER.into_iter().rev() {
			if modifier_held(held, key) {
				update_modifier(&mut held, key, false);
				result = skylight::after_cleanup(
					result,
					post_key(source, key, false, modifier_flags(held), &mut post_global),
				);
			}
		}
		result
	});
	skylight::after_cleanup(result, release)
}

const fn modifier_held(modifiers: Modifiers, key: KeyName) -> bool {
	match key {
		KeyName::Ctrl => modifiers.ctrl,
		KeyName::Alt => modifiers.alt,
		KeyName::Shift => modifiers.shift,
		KeyName::Meta => modifiers.meta,
		_ => false,
	}
}

fn global_pointer(source: &CGEventSource, event: PointerEvent) -> CoreResult<()> {
	match event {
		PointerEvent::Click { x, y, button, count, modifiers } => {
			let point = point(x, y)?;
			let (cg_button, down, up, _, number) = button_types(button);
			warp_pointer(point)?;
			let result = with_global_modifiers(source, modifiers, |flags| {
				global_click(
					count,
					aimed_row_check(&PointerEvent::Click { x, y, button, count, modifiers }),
					|| arrive(source, point, flags),
					|pressed, click_state| {
						post_global_mouse(
							source,
							if pressed { down } else { up },
							cg_button,
							point,
							click_state,
							number,
							flags,
						)
					},
				)
			});
			result.inspect(|()| control::settle(POINTER_SETTLE))
		},
		PointerEvent::Move { x, y } => post_global_mouse(
			source,
			CGEventType::MouseMoved,
			CGMouseButton::Left,
			point(x, y)?,
			0,
			0,
			CGEventFlags::empty(),
		),
		PointerEvent::Drag { path, button, modifiers, mut keys } => {
			control::add_modifiers(&mut keys, modifiers);
			global_drag(&path, button, &keys, source)
		},
		PointerEvent::Hold { x, y, button, keys, duration } => {
			let point = point(x, y)?;
			let (cg_button, down, up, _, number) = button_types(button);
			for &key in &keys {
				key_code(key)?;
			}
			warp_pointer(point)?;
			let flags = held_flags(&keys);
			with_held_keys(source, &keys, KEY_GAP, post_global, || {
				arrive(source, point, flags)?;
				control::bounded_hold(duration, |pressed| {
					post_global_mouse(
						source,
						if pressed { down } else { up },
						cg_button,
						point,
						1,
						number,
						flags,
					)
				})
			})
		},
		// The desktop root has no window to stay inside; approach from the left.
		PointerEvent::Scroll { x, y, dx, dy } => global_scroll(source, x, y, dx, dy, -1.0, || Ok(())),
	}
}

/// Tells the target the pointer is at `point`, with `flags` held, and lets it
/// handle that before a press there. A warp generates no mouse move, and an
/// app that places a press where it last saw the pointer move, such as
/// Blender, would press somewhere else; a modified press also extends the
/// existing selection only after a move with the modifiers down.
fn arrive(source: &CGEventSource, point: CGPoint, flags: CGEventFlags) -> CoreResult<()> {
	post_global_mouse(source, CGEventType::MouseMoved, CGMouseButton::Left, point, 0, 0, flags)?;
	control::wait(Duration::from_millis(12))
}

/// Takeover click: the pointer's arrival ([`arrive`]), then `count` presses.
/// Rechecks the aimed row immediately before every press, retaining the
/// release of each press that already went out.
fn global_click(
	count: u32,
	before_press: impl Fn(bool) -> CoreResult<()>,
	arrive: impl FnOnce() -> CoreResult<()>,
	post: impl Fn(bool, i64) -> CoreResult<()>,
) -> CoreResult<()> {
	arrive()?;
	button_presses(count, || before_press(true), post)
}

/// HID wheel scroll at `(x, y)` with the real pointer primed there from the
/// `approach` side (`1.0` right, `-1.0` left).
///
/// The delta goes out as `wheel_steps` paced `WHEEL_STEP_GAP` apart, and
/// `before_wheel` runs before each wheel event so a takeover can stop once the
/// target loses focus instead of scrolling whatever window is under the
/// pointer by then.
fn global_scroll(
	source: &CGEventSource,
	x: f64,
	y: f64,
	dx: f64,
	dy: f64,
	approach: f64,
	mut before_wheel: impl FnMut() -> CoreResult<()>,
) -> CoreResult<()> {
	let point = point(x, y)?;
	let steps = scroll_plan(dx, dy)?;
	if steps.is_empty() {
		return Ok(());
	}
	// Wheel events go to the window under the real pointer.
	warp_pointer(point)?;
	prime_pointer(source, point, approach)?;
	for (index, &(wheel_x, wheel_y)) in steps.iter().enumerate() {
		if index > 0 {
			control::wait(WHEEL_STEP_GAP)?;
		}
		before_wheel()?;
		let event = CGEvent::new_scroll_wheel_event2(
			Some(source),
			CGScrollEventUnit::Pixel,
			2,
			wheel_y,
			wheel_x,
			0,
		)
		.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz scroll event"))?;
		CGEvent::set_location(Some(&event), point);
		post_global(&event)?;
	}
	Ok(())
}

/// Posts real `MouseMoved` events `PRIMER_OFFSETS` away from `point` on
/// `side`, ending at `point`.
///
/// A warp moves the cursor without generating any pointer event, and
/// pixel-forwarding surfaces such as iPhone Mirroring only route wheel input
/// to the view under a pointer position they have been sent since their last
/// activation. Without this, a just-activated surface drops the wheel.
fn prime_pointer(source: &CGEventSource, point: CGPoint, side: f64) -> CoreResult<()> {
	for (index, offset) in PRIMER_OFFSETS.into_iter().enumerate() {
		if index > 0 {
			control::wait(PRIMER_GAP)?;
		}
		post_global_mouse(
			source,
			CGEventType::MouseMoved,
			CGMouseButton::Left,
			CGPoint::new(side.mul_add(offset, point.x), point.y),
			0,
			0,
			CGEventFlags::empty(),
		)?;
	}
	control::wait(PRIMER_SETTLE)?;
	Ok(())
}

/// API deltas reveal content down/right; Quartz wheel axes point up/left.
fn quartz_scroll_deltas(dx: f64, dy: f64) -> CoreResult<(i32, i32)> {
	Ok((
		finite_i32(dx, "horizontal scroll delta")?.saturating_neg(),
		finite_i32(dy, "vertical scroll delta")?.saturating_neg(),
	))
}

/// The wheel events of a paced scroll by `(dx, dy)` ([`wheel_steps`]).
fn scroll_plan(dx: f64, dy: f64) -> CoreResult<Vec<(i32, i32)>> {
	let (wheel_x, wheel_y) = quartz_scroll_deltas(dx, dy)?;
	Ok(wheel_steps(wheel_x, wheel_y))
}

/// Splits a pixel scroll into at most `MAX_WHEEL_EVENTS` wheel events whose
/// deltas sum exactly to `(dx, dy)`, each at most `MAX_WHEEL_STEP` pixels per
/// axis unless the distance needs more than `MAX_WHEEL_EVENTS` such events.
///
/// Surfaces that forward wheels to another device cap the distance of one
/// event (iPhone Mirroring moves about 99 points however large it is); in the
/// `AppKit` scroll views measured, per-event pixel deltas add up.
fn wheel_steps(dx: i32, dy: i32) -> Vec<(i32, i32)> {
	wheel_steps_within(dx, dy, MAX_WHEEL_EVENTS)
}

/// [`wheel_steps`] with at most `max_events` events.
fn wheel_steps_within(dx: i32, dy: i32, max_events: u32) -> Vec<(i32, i32)> {
	wheel_steps_iter(dx, dy, max_events).collect()
}

/// Lazily splits a pixel scroll into at most `max_events` wheel events.
fn wheel_steps_iter(dx: i32, dy: i32, max_events: u32) -> impl Iterator<Item = (i32, i32)> {
	let count = dx
		.unsigned_abs()
		.max(dy.unsigned_abs())
		.div_ceil(MAX_WHEEL_STEP)
		.min(max_events);
	// `index <= count` keeps each share between 0 and `total`, so it fits i32.
	let share =
		move |total: i32, index: u32| (i64::from(total) * i64::from(index) / i64::from(count)) as i32;
	(0..count).map(move |index| {
		(share(dx, index + 1) - share(dx, index), share(dy, index + 1) - share(dy, index))
	})
}

fn held_flags(keys: &[KeyName]) -> CGEventFlags {
	modifier_flags(control::key_modifiers(keys))
}

/// HID drag along `path` with the real pointer following it.
///
/// Events come from a `CombinedSessionState` source, so `WindowServer` carries
/// the pressed button from the press through every drag event instead of
/// reading each one against the idle hardware state, and they carry the
/// click state and pressure a hardware drag has.
fn global_drag(
	path: &[(f64, f64)],
	button: MouseButton,
	keys: &[KeyName],
	hid_source: &CGEventSource,
) -> CoreResult<()> {
	if path.len() < 2 {
		return Err(DesktopError::input_failed("drag path must contain at least two points"));
	}
	let points = path
		.iter()
		.map(|&(x, y)| point(x, y))
		.collect::<CoreResult<Vec<_>>>()?;
	let start = points[0];
	let source = event_source(CGEventSourceStateID::CombinedSessionState)?;
	let (cg_button, down, up, dragged, number) = button_types(button);
	let post = |event_type: CGEventType,
	            location: CGPoint,
	            pressed: bool,
	            flags: CGEventFlags|
	 -> CoreResult<()> {
		let event = CGEvent::new_mouse_event(Some(&source), event_type, location, cg_button)
			.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz pointer event"))?;
		CGEvent::set_integer_value_field(
			Some(&event),
			CGEventField::MouseEventClickState,
			i64::from(pressed),
		);
		CGEvent::set_double_value_field(
			Some(&event),
			CGEventField::MouseEventPressure,
			f64::from(u8::from(pressed)),
		);
		if number != 0 {
			CGEvent::set_integer_value_field(
				Some(&event),
				CGEventField::MouseEventButtonNumber,
				number,
			);
		}
		CGEvent::set_flags(Some(&event), flags);
		post_global(&event)
	};
	for &key in keys {
		key_code(key)?;
	}
	warp_pointer(start)?;
	let flags = held_flags(keys);
	let result = with_held_keys(hid_source, keys, KEY_GAP, post_global, || {
		post(CGEventType::MouseMoved, start, false, flags)?;
		control::wait(Duration::from_millis(30))?;
		post(down, start, true, flags)?;
		let held = cursor::begin_drag((start.x, start.y));
		let mut last = start;
		let result = (|| {
			for &location in &points[1..] {
				control::wait(Duration::from_millis(16))?;
				post(dragged, location, true, flags)?;
				held.dragged((location.x, location.y));
				last = location;
			}
			// Every point is out and the release always goes.
			control::settle(Duration::from_millis(50));
			Ok(())
		})();
		let release = control::cleanup(|| post(up, last, false, flags));
		skylight::after_cleanup(result, release)
	});
	// Lets the target release its pointer capture before focus is restored.
	result.inspect(|()| control::settle(Duration::from_millis(100)))
}

fn post_global_mouse(
	source: &CGEventSource,
	event_type: CGEventType,
	button: CGMouseButton,
	location: CGPoint,
	click_state: i64,
	button_number: i64,
	flags: CGEventFlags,
) -> CoreResult<()> {
	let event = CGEvent::new_mouse_event(Some(source), event_type, location, button)
		.ok_or_else(|| DesktopError::input_failed("failed to create a Quartz pointer event"))?;
	CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventClickState, click_state);
	if button_number != 0 {
		CGEvent::set_integer_value_field(
			Some(&event),
			CGEventField::MouseEventButtonNumber,
			button_number,
		);
	}
	CGEvent::set_flags(Some(&event), flags);
	post_global(&event)
}

fn post_global(event: &CGEvent) -> CoreResult<()> {
	post_hid(event, |event| {
		skylight::note_hid_post(CGEvent::r#type(Some(event)));
		CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
	})
}

/// Tags and posts `event` at the HID tap through `post`. A key, modifier or
/// pointer press first checks that the user has not used the target's app
/// since the call began ([`control::intervention::check_press`]); releases
/// always go out.
fn post_hid(event: &CGEvent, post: impl FnOnce(&CGEvent)) -> CoreResult<()> {
	control::check()?;
	if is_key_press(event) || control::is_pointer_press(CGEvent::r#type(Some(event)).0) {
		control::intervention::check_press()?;
	}
	CGEvent::set_integer_value_field(
		Some(event),
		CGEventField::EventSourceUserData,
		control::SYNTHETIC_EVENT_TAG,
	);
	release_guard::post(Route::Hid, event, || {
		post(event);
		Ok(())
	})
}

fn point(x: f64, y: f64) -> CoreResult<CGPoint> {
	Ok(CGPoint::new(
		f64::from(finite_i32(x, "x coordinate")?),
		f64::from(finite_i32(y, "y coordinate")?),
	))
}

fn finite_i32(value: f64, name: &str) -> CoreResult<i32> {
	if !value.is_finite() || value < f64::from(i32::MIN) || value > f64::from(i32::MAX) {
		return Err(DesktopError::input_failed(format!(
			"{name} {value} is outside the macOS input range"
		)));
	}
	Ok(value.round() as i32)
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::desktop::error::ErrorCode;

	fn shift_transition(event: &CGEvent) -> (i64, u32, bool) {
		(
			CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode),
			CGEvent::r#type(Some(event)).0,
			CGEvent::flags(Some(event)).contains(CGEventFlags::MaskShift),
		)
	}

	const SHIFT_SPACE_TRANSITIONS: [(i64, u32, bool); 4] = [
		(56, CGEventType::FlagsChanged.0, true),
		(49, CGEventType::KeyDown.0, true),
		(49, CGEventType::KeyUp.0, true),
		(56, CGEventType::FlagsChanged.0, false),
	];

	#[test]
	fn cancelled_bounded_hold_releases_space_and_modifiers() {
		let source = source().expect("event source");
		let cancellation = control::CancellationSource::default();
		let token = cancellation.token();
		let mut events = Vec::new();
		let result = control::with_token_for_test(&token, || {
			with_held_keys(
				&source,
				&[KeyName::Shift, KeyName::Space],
				KEY_GAP,
				|event| {
					events.push(shift_transition(event));
					Ok(())
				},
				|| {
					cancellation.cancel();
					control::wait(Duration::from_secs(100))
				},
			)
		});
		assert!(result.is_err());
		assert_eq!(events, SHIFT_SPACE_TRANSITIONS);
		assert!(token.check().is_err());
	}

	#[test]
	fn partial_held_key_delivery_still_releases_every_attempted_key() {
		let source = source().expect("event source");
		let mut events = Vec::new();
		let result = with_held_keys(
			&source,
			&[KeyName::Shift, KeyName::Space],
			KEY_GAP,
			|event| {
				let code =
					CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode);
				events.push(shift_transition(event));
				if code == 49 && matches!(CGEvent::r#type(Some(event)), CGEventType::KeyDown) {
					Err(DesktopError::input_failed("delivery may be partial"))
				} else {
					Ok(())
				}
			},
			|| panic!("failed press must not run the hold"),
		);
		assert!(result.is_err());
		assert_eq!(events, SHIFT_SPACE_TRANSITIONS);
	}

	#[test]
	fn cancelling_text_releases_current_grapheme_and_stops() {
		let source = source().expect("event source");
		let cancellation = control::CancellationSource::default();
		let token = cancellation.token();
		let mut events = Vec::new();
		let result = control::with_token_for_test(&token, || {
			let keys = unicode_keys("e\u{301}later");
			type_keys(
				&source,
				&keys,
				KEY_GAP,
				|| Ok(()),
				|event| {
					events.push(CGEvent::r#type(Some(event)));
					if matches!(CGEvent::r#type(Some(event)), CGEventType::KeyDown) {
						cancellation.cancel();
					}
					Ok(())
				},
			)
		});
		assert!(result.is_err());
		assert!(matches!(events.as_slice(), [CGEventType::KeyDown, CGEventType::KeyUp]));
		assert!(cancellation.token().check().is_ok());
		assert!(token.check().is_err());
	}

	/// The US layout's keys for the characters these tests type; `€` needs
	/// Shift-Option, `é` and `😀` have no key.
	fn us_stroke(character: char) -> Option<Keystroke> {
		let key = |code, shift, option| Some(Keystroke { code, shift, option });
		match character {
			'a' => key(0, false, false),
			'b' => key(11, false, false),
			'B' => key(11, true, false),
			'C' => key(8, true, false),
			'!' => key(18, true, false),
			' ' => key(49, false, false),
			'\r' | '\n' => key(36, false, false),
			'\t' => key(48, false, false),
			'€' => key(19, true, true),
			'å' => key(0, false, true),
			_ => None,
		}
	}

	fn screen_sharing() -> DesktopWindow {
		DesktopWindow { app: "Screen Sharing".to_string(), ..frame(42, 0, 0, 800, 600) }
	}

	/// The keys typing `text` into a Screen Sharing window on the US layout.
	fn us_keys(text: &str) -> CoreResult<Vec<TypedKey<'_>>> {
		typed_keys(&screen_sharing(), text, us_stroke)
	}

	/// (event type, key code, Shift flag, Option flag, Unicode payload).
	fn typed_event(event: &CGEvent) -> (u32, i64, bool, bool, String) {
		let mut units = [0u16; MAX_EVENT_UNITS];
		let mut length = 0;
		// SAFETY: `event` is live and `units` holds the capacity passed.
		unsafe {
			keyboard_get_unicode_string(
				std::ptr::from_ref::<CGEvent>(event).cast_mut(),
				units.len(),
				&raw mut length,
				units.as_mut_ptr(),
			);
		}
		let flags = CGEvent::flags(Some(event));
		(
			CGEvent::r#type(Some(event)).0,
			CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode),
			flags.contains(CGEventFlags::MaskShift),
			flags.contains(CGEventFlags::MaskAlternate),
			String::from_utf16_lossy(&units[..length]),
		)
	}

	#[test]
	fn unicode_text_sends_line_breaks_and_tabs_as_their_keys() {
		let keys = unicode_keys("a\nb\r\n\tc");
		let codes: Vec<_> = keys
			.iter()
			.map(|key| match key {
				TypedKey::Layout(stroke, text) => (Some(stroke.code), *text),
				TypedKey::Unicode(text) => (None, *text),
			})
			.collect();
		assert_eq!(codes, [
			(None, "a"),
			(Some(36), "\n"),
			(None, "b"),
			(Some(36), "\r\n"),
			(Some(48), "\t"),
			(None, "c"),
		]);
	}

	#[test]
	fn typed_text_posts_layout_keys_and_holds_shift_only_across_shifted_keys() {
		let source = source().expect("event source");
		let keys = us_keys("aBC b\r\n").unwrap();
		let mut events = Vec::new();
		type_keys(
			&source,
			&keys,
			Duration::ZERO,
			|| Ok(()),
			|event| {
				events.push(typed_event(event));
				Ok(())
			},
		)
		.unwrap();
		let (down, up, flags) =
			(CGEventType::KeyDown.0, CGEventType::KeyUp.0, CGEventType::FlagsChanged.0);
		let key = |kind, code, shift, text: &str| (kind, code, shift, false, text.to_string());
		assert_eq!(events, [
			key(down, 0, false, "a"),
			key(up, 0, false, "a"),
			key(flags, 56, true, ""),
			key(down, 11, true, "B"),
			key(up, 11, true, "B"),
			key(down, 8, true, "C"),
			key(up, 8, true, "C"),
			key(flags, 56, false, ""),
			key(down, 49, false, " "),
			key(up, 49, false, " "),
			key(down, 11, false, "b"),
			key(up, 11, false, "b"),
			key(down, 36, false, "\r\n"),
			key(up, 36, false, "\r\n"),
		]);
	}

	#[test]
	fn failed_shifted_key_still_releases_shift() {
		let source = source().expect("event source");
		let keys = us_keys("Ba").unwrap();
		let mut events = Vec::new();
		let result = type_keys(
			&source,
			&keys,
			Duration::ZERO,
			|| Ok(()),
			|event| {
				let typed = typed_event(event);
				let failed = typed.0 == CGEventType::KeyDown.0 && typed.1 == 11;
				events.push(typed);
				if failed {
					Err(DesktopError::input_failed("focus changed"))
				} else {
					Ok(())
				}
			},
		);
		assert!(result.is_err());
		let kinds: Vec<_> = events
			.iter()
			.map(|event| (event.0, event.1, event.2))
			.collect();
		assert_eq!(kinds, [
			(CGEventType::FlagsChanged.0, 56, true),
			(CGEventType::KeyDown.0, 11, true),
			(CGEventType::KeyUp.0, 11, true),
			(CGEventType::FlagsChanged.0, 56, false),
		]);
	}

	#[test]
	fn failed_modifier_release_is_retried_by_cleanup() {
		let source = source().expect("event source");
		let keys = us_keys("Ba").unwrap();
		let mut events = Vec::new();
		let mut releases = 0;
		let result = type_keys(
			&source,
			&keys,
			Duration::ZERO,
			|| Ok(()),
			|event| {
				let typed = typed_event(event);
				let shift_up = typed.0 == CGEventType::FlagsChanged.0 && typed.1 == 56 && !typed.2;
				events.push((typed.0, typed.1, typed.2));
				if shift_up {
					releases += 1;
					if releases == 1 {
						return Err(DesktopError::input_failed("cancelled"));
					}
				}
				Ok(())
			},
		);
		assert!(result.is_err());
		// The failed Shift release is attempted again, and a is never pressed.
		assert_eq!(events, [
			(CGEventType::FlagsChanged.0, 56, true),
			(CGEventType::KeyDown.0, 11, true),
			(CGEventType::KeyUp.0, 11, true),
			(CGEventType::FlagsChanged.0, 56, false),
			(CGEventType::FlagsChanged.0, 56, false),
		]);
	}

	/// (event type, key code, Shift flag) of the events takeover typing posts
	/// when focus moves right after the event `lose_after` matches.
	fn takeover_typing(
		text: &str,
		lose_after: (CGEventType, i64),
	) -> (CoreResult<()>, Vec<(u32, i64, bool)>) {
		let source = source().expect("event source");
		let keys = us_keys(text).unwrap();
		let lost = std::cell::Cell::new(false);
		let mut posted = Vec::new();
		let result = type_keys(
			&source,
			&keys,
			Duration::ZERO,
			|| {
				if lost.get() {
					Err(DesktopError::input_failed("focus moved"))
				} else {
					Ok(())
				}
			},
			|event| {
				let typed = typed_event(event);
				lost.update(|v| v || (typed.0, typed.1) == (lose_after.0.0, lose_after.1));
				posted.push((typed.0, typed.1, typed.2));
				Ok(())
			},
		);
		(result, posted)
	}

	#[test]
	fn takeover_typing_checks_focus_before_pressing_a_modifier() {
		let (down, up, flags) =
			(CGEventType::KeyDown.0, CGEventType::KeyUp.0, CGEventType::FlagsChanged.0);
		// Focus moves after a: neither Shift nor B is pressed.
		let (result, posted) = takeover_typing("aB", (CGEventType::KeyUp, 0));
		assert!(result.is_err());
		assert_eq!(posted, [(down, 0, false), (up, 0, false)]);
		// Focus moves after Shift goes down: B is refused, Shift still released.
		let (result, posted) = takeover_typing("Ba", (CGEventType::FlagsChanged, 56));
		assert!(result.is_err());
		assert_eq!(posted, [(flags, 56, true), (flags, 56, false)]);
	}

	#[test]
	fn screen_sharing_keys_stop_while_the_user_holds_a_modifier_or_caps_lock_is_on() {
		use crate::desktop::error::ErrorCode;
		let window = screen_sharing();
		let source = source().expect("event source");
		let keys = us_keys("ab").unwrap();
		// Caps Lock on: every letter would arrive capitalised, so nothing is
		// pressed.
		let mut check = physical_modifier_check(&window, || CGEventFlags::MaskAlphaShift.bits());
		let mut posted = 0;
		let error = type_keys(&source, &keys, Duration::ZERO, &mut check, |_| {
			posted += 1;
			Ok(())
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable);
		assert!(error.message.contains("window 42 (Screen Sharing)"), "{}", error.message);
		assert_eq!(posted, 0);
		// The user presses Command after a is typed: b would reach the remote
		// computer as Cmd-B, so it is not pressed. a already went out, so the
		// stop is not one takeover may retry: that would type a again.
		let flags = std::cell::Cell::new(0);
		let mut check = physical_modifier_check(&window, || flags.get());
		let mut typed = Vec::new();
		let error = type_keys(&source, &keys, Duration::ZERO, &mut check, |event| {
			let event = typed_event(event);
			if event.0 == CGEventType::KeyUp.0 {
				flags.set(CGEventFlags::MaskCommand.bits());
			}
			typed.push((event.0, event.1));
			Ok(())
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(
			error
				.message
				.contains("1 key press(es) sent before this may already have landed"),
			"{}",
			error.message
		);
		assert_eq!(typed, [(CGEventType::KeyDown.0, 0), (CGEventType::KeyUp.0, 0)]);
		// Flags that change no key, such as the keypad's, do not stop it.
		let mut check = physical_modifier_check(&window, || CGEventFlags::MaskNumericPad.bits());
		type_keys(&source, &keys, Duration::ZERO, &mut check, |_| Ok(())).unwrap();
	}

	/// The bare transitions takeover posts for `keys` into a remote screen,
	/// with focus lost after `lose_after`, and how many were posted when the
	/// hold's body ran.
	fn remote_hold(
		keys: &[KeyPress],
		lose_after: Option<(u16, bool)>,
	) -> (CoreResult<()>, Vec<(u16, bool)>, Option<usize>) {
		let lost = std::cell::Cell::new(false);
		let posted = std::cell::RefCell::new(Vec::new());
		let mut body_at = None;
		let result = hold_transitions(
			keys,
			Duration::ZERO,
			|| {
				if lost.get() {
					Err(DesktopError::input_failed("focus moved"))
				} else {
					Ok(())
				}
			},
			|| {
				body_at = Some(posted.borrow().len());
				Ok(())
			},
			|code, down| {
				posted.borrow_mut().push((code, down));
				lost.update(|v| v || lose_after == Some((code, down)));
				Ok(())
			},
		);
		(result, posted.into_inner(), body_at)
	}

	#[test]
	fn remote_takeover_chords_press_their_modifiers_as_keys() {
		let window = screen_sharing();
		let chord = |keys: &[KeyName]| {
			chord_keys(&window, keys, Some(RemoteScreen::KeyEvents), |_| Ok(Some(us_stroke))).unwrap()
		};
		// Screen Sharing reads modifiers from the keyboard state, which only
		// key transitions move: Command is down while a is pressed.
		let (result, posted, body_at) =
			remote_hold(&chord(&[KeyName::Meta, KeyName::Char('a')]), None);
		result.unwrap();
		assert_eq!(posted, [(55, true), (0, true), (0, false), (55, false)]);
		assert_eq!(body_at, Some(2), "a hold's body runs with every key down");
		// The Shift that ! needs is pressed as a key too.
		let (result, posted, _) = remote_hold(&chord(&[KeyName::Char('!')]), None);
		result.unwrap();
		assert_eq!(posted, [(56, true), (18, true), (18, false), (56, false)]);
		// Focus moves once Command is down: a is not pressed, Command is
		// released, and nothing is held through the body.
		let (result, posted, body_at) =
			remote_hold(&chord(&[KeyName::Meta, KeyName::Char('a')]), Some((55, true)));
		assert!(result.is_err());
		assert_eq!(posted, [(55, true), (55, false)]);
		assert_eq!(body_at, None);
	}

	#[test]
	fn a_click_whose_last_press_is_out_is_not_reported_cancelled() {
		use crate::desktop::error::ErrorCode;
		let (down, up) = (CGEventType::LeftMouseDown.0, CGEventType::LeftMouseUp.0);
		// A double tap cancelled as its `cancel_at`th press goes out.
		let run = |cancel_at: i64| {
			let source = control::CancellationSource::default();
			let token = source.token();
			let posted = std::cell::RefCell::new(Vec::new());
			let result = control::with_token_for_test(&token, || {
				report_taps(
					2,
					|| Ok(()),
					|event, click_state| {
						posted.borrow_mut().push((event.0, click_state));
						if event.0 == down && click_state == cancel_at {
							source.cancel();
						}
						Ok(())
					},
				)
			});
			(result.map_err(|error| error.code), posted.into_inner())
		};
		// Cancelled at the last press: the click went out whole and stands.
		assert_eq!(run(2), (Ok(()), vec![(down, 1), (up, 1), (down, 2), (up, 2)]));
		// Cancelled at an earlier press: released, and the rest is not sent.
		assert_eq!(run(1), (Err(ErrorCode::Cancelled), vec![(down, 1), (up, 1)]));
	}

	#[test]
	fn input_whose_last_key_is_out_is_not_reported_cancelled() {
		let source = source().expect("event source");
		let gap = Duration::from_millis(20);
		let cancelled = |post: &mut dyn FnMut(&control::CancellationSource) -> CoreResult<()>| {
			let cancellation = control::CancellationSource::default();
			let token = cancellation.token();
			control::with_token_for_test(&token, || post(&cancellation))
		};
		let (down, up) = (CGEventType::KeyDown.0, CGEventType::KeyUp.0);
		// Typed text: the user cancels as the last key goes down.
		let mut typed = Vec::new();
		cancelled(&mut |cancellation| {
			type_keys(
				&source,
				&us_keys("ab").unwrap(),
				gap,
				|| Ok(()),
				|event| {
					let event = typed_event(event);
					if (event.0, event.1) == (down, 11) {
						cancellation.cancel();
					}
					typed.push((event.0, event.1));
					Ok(())
				},
			)
		})
		.unwrap();
		assert_eq!(typed, [(down, 0), (up, 0), (down, 11), (up, 11)]);
		// A shortcut fires on its last key-down: cmd+a.
		let chord = [KeyPress { name: KeyName::Meta, code: 55 }, KeyPress {
			name: KeyName::Char('a'),
			code: 0,
		}];
		let mut posted = Vec::new();
		cancelled(&mut |cancellation| {
			press_chord(&source, &chord, gap, |event| {
				let event = typed_event(event);
				if (event.0, event.1) == (down, 0) {
					cancellation.cancel();
				}
				posted.push(event.1);
				Ok(())
			})
		})
		.unwrap();
		assert_eq!(posted, [55, 0, 0, 55]);
		// Remote takeover: bare transitions, as a chord and as typed text.
		let mut bare = Vec::new();
		cancelled(&mut |cancellation| {
			hold_transitions(
				&chord,
				gap,
				|| Ok(()),
				|| Ok(()),
				|code, pressed| {
					if (code, pressed) == (0, true) {
						cancellation.cancel();
					}
					bare.push((code, pressed));
					Ok(())
				},
			)
		})
		.unwrap();
		assert_eq!(bare, [(55, true), (0, true), (0, false), (55, false)]);
		let mut bare = Vec::new();
		cancelled(&mut |cancellation| {
			let transitions = bare_transitions(&us_keys("aB").unwrap());
			post_transitions(
				&transitions,
				gap,
				|| Ok(()),
				|code, pressed| {
					if (code, pressed) == (11, true) {
						cancellation.cancel();
					}
					bare.push((code, pressed));
					Ok(())
				},
			)
		})
		.unwrap();
		assert_eq!(bare, [(0, true), (0, false), (56, true), (11, true), (11, false), (56, false)]);
		// A cancel before the last press still stops the rest.
		let mut bare = Vec::new();
		let result = cancelled(&mut |cancellation| {
			let transitions = bare_transitions(&us_keys("aB").unwrap());
			post_transitions(
				&transitions,
				gap,
				|| Ok(()),
				|code, pressed| {
					if (code, pressed) == (0, false) {
						cancellation.cancel();
					}
					bare.push((code, pressed));
					Ok(())
				},
			)
		});
		assert!(result.is_err());
		assert_eq!(bare, [(0, true), (0, false)]);
	}

	/// The transitions `post_transitions` posts for "aB" on a remote screen,
	/// with focus lost after `lose_after` and the first post of `fail` failing.
	fn remote_takeover(
		lose_after: Option<(u16, bool)>,
		fail: Option<(u16, bool)>,
	) -> (CoreResult<()>, Vec<(u16, bool)>) {
		let keys = us_keys("aB").unwrap();
		let lost = std::cell::Cell::new(false);
		let mut failed = false;
		let mut posted = Vec::new();
		let result = post_transitions(
			&bare_transitions(&keys),
			Duration::ZERO,
			|| {
				if lost.get() {
					Err(DesktopError::input_failed("focus moved"))
				} else {
					Ok(())
				}
			},
			|code, down| {
				posted.push((code, down));
				if !failed && fail == Some((code, down)) {
					failed = true;
					return Err(DesktopError::input_failed("post failed"));
				}
				lost.update(|v| v || lose_after == Some((code, down)));
				Ok(())
			},
		);
		(result, posted)
	}

	#[test]
	fn remote_takeover_stops_pressing_when_focus_moves_and_releases_held_keys() {
		let (result, posted) = remote_takeover(None, None);
		assert!(result.is_ok());
		assert_eq!(posted, [(0, true), (0, false), (56, true), (11, true), (11, false), (56, false)]);
		let (result, posted) = remote_takeover(Some((0, false)), None);
		assert!(result.is_err());
		assert_eq!(posted, [(0, true), (0, false)]);
		let (result, posted) = remote_takeover(Some((56, true)), None);
		assert!(result.is_err());
		assert_eq!(posted, [(0, true), (0, false), (56, true), (56, false)]);
		// A release that fails is attempted again, with Shift's.
		let (result, posted) = remote_takeover(None, Some((11, false)));
		assert!(result.is_err());
		assert_eq!(posted, [
			(0, true),
			(0, false),
			(56, true),
			(11, true),
			(11, false),
			(56, false),
			(11, false)
		]);
	}

	#[test]
	fn bare_keys_carry_only_the_modifiers_they_hold() {
		const FN: u64 = CGEventFlags::MaskSecondaryFn.bits();
		const HELP: u64 = CGEventFlags::MaskHelp.bits();
		const SHIFT: u64 = CGEventFlags::MaskShift.bits() | 0x2;
		const CAPS: u64 = CGEventFlags::MaskAlphaShift.bits();
		// An unlisted bit `CoreGraphics` sets on posted events passes through.
		const MARK: u64 = 0x2000_0000;
		// As `CoreGraphics` does at the HID tap: a null-source event gets the
		// HID state's flags, updated by a Shift transition, plus Fn for Delete
		// and Fn and Help for Insert; posting it makes its flags the state.
		let state = std::cell::Cell::new(0);
		let posted = std::cell::RefCell::new(Vec::new());
		let post = |held: &mut BareModifiers, code: u16, down: bool| {
			let derived = match (code, down) {
				(56, true) => state.get() | SHIFT,
				(56, false) => state.get() & !SHIFT,
				(117, _) => state.get() | FN,
				(114, _) => state.get() | FN | HELP,
				_ => state.get(),
			};
			state.set(held.flags(code, down, derived | MARK));
			posted.borrow_mut().push((code, down, state.get()));
			Ok(())
		};
		// A takeover Delete, then Insert, then "Ba", each its own call.
		for (name, code) in [(KeyName::Delete, 117), (KeyName::Insert, 114)] {
			let mut held = BareModifiers::default();
			let chord = [KeyPress { name, code }];
			let post = |code, down| post(&mut held, code, down);
			hold_transitions(&chord, Duration::ZERO, || Ok(()), || Ok(()), post).unwrap();
		}
		let mut held = BareModifiers::default();
		let transitions = bare_transitions(&us_keys("Ba").unwrap());
		let post_typed = |code, down| {
			// Other input posted after Shift replaced the HID state.
			if (code, down) == (11, true) {
				state.set(0);
			}
			post(&mut held, code, down)
		};
		post_transitions(&transitions, Duration::ZERO, || Ok(()), post_typed).unwrap();
		assert_eq!(posted.into_inner(), [
			(117, true, MARK),
			(117, false, MARK),
			(114, true, MARK),
			(114, false, MARK),
			(56, true, MARK | SHIFT),
			(11, true, MARK | SHIFT),
			(11, false, MARK | SHIFT),
			(56, false, MARK),
			(0, true, MARK),
			(0, false, MARK),
		]);
		assert_eq!(state.get(), MARK);
		// Right-side keys keep their own device bit, releasing one side leaves
		// the other's modifier held, and Caps Lock passes through.
		let mut held = BareModifiers::default();
		held.flags(56, true, 0);
		let shift = CGEventFlags::MaskShift.bits();
		assert_eq!(held.flags(60, true, 0), shift | 0x6);
		assert_eq!(held.flags(56, false, 0), shift | 0x4);
		assert_eq!(held.flags(60, false, CAPS | shift | 0x4), CAPS);
	}

	/// What a test's keyboard-layout read returns.
	type LayoutRead = CoreResult<Option<fn(char) -> Option<Keystroke>>>;

	#[test]
	fn local_text_uses_unicode_except_return_and_tab_without_reading_a_layout() {
		let no_layout = || -> LayoutRead { panic!("local text reads no keyboard layout") };
		let window = screen_sharing();
		let local = keys_for(&window, "aB\n\t", None, no_layout).unwrap();
		let source = source().expect("event source");
		let mut events = Vec::new();
		type_keys(
			&source,
			&local,
			Duration::ZERO,
			|| Ok(()),
			|event| {
				let typed = typed_event(event);
				events.push((typed.0, typed.1, CGEvent::flags(Some(event)), typed.4));
				Ok(())
			},
		)
		.unwrap();
		// No Shift for B; Return and Tab have key codes but keep their payloads.
		let (down, up) = (CGEventType::KeyDown.0, CGEventType::KeyUp.0);
		let key = |kind, code, text: &str| (kind, code, CGEventFlags::empty(), text.to_string());
		assert_eq!(events, [
			key(down, 0, "a"),
			key(up, 0, "a"),
			key(down, 0, "B"),
			key(up, 0, "B"),
			key(down, 36, "\n"),
			key(up, 36, "\n"),
			key(down, 48, "\t"),
			key(up, 48, "\t"),
		]);
		let stroke = |code, shift| Keystroke { code, shift, option: false };
		let remote =
			keys_for(&window, "aB\n\t", Some(RemoteScreen::KeyEvents), || Ok(Some(us_stroke)));
		assert_eq!(remote.unwrap(), [
			TypedKey::Layout(stroke(0, false), "a"),
			TypedKey::Layout(stroke(11, true), "B"),
			TypedKey::Layout(stroke(36, false), "\n"),
			TypedKey::Layout(stroke(48, false), "\t"),
		]);
	}

	#[test]
	fn a_layout_without_unicode_key_data_refuses_remote_keys_naming_the_window_and_why() {
		let window = screen_sharing();
		let none = || -> LayoutRead { Ok(None) };
		for error in [
			keys_for(&window, "a", Some(RemoteScreen::KeyEvents), none).unwrap_err(),
			chord_keys(&window, &[KeyName::Char('a')], Some(RemoteScreen::HidReports), |_| none())
				.unwrap_err(),
		] {
			assert_eq!(error.code, ErrorCode::InputFailed);
			assert!(error.message.contains("window 42 (Screen Sharing)"), "{}", error.message);
			assert!(error.message.contains("no Unicode key layout data"), "{}", error.message);
		}
		// Local text reads no layout, so it types without one.
		assert!(keys_for(&window, "a", None, none).is_ok());
	}

	#[test]
	fn remote_chords_press_the_layouts_key_for_each_character() {
		// AZERTY: q sits on the ANSI a key, a on the ANSI q key, and 1 needs
		// Shift on the ANSI 1 key.
		let azerty = |character| {
			let key = |code, shift| Some(Keystroke { code, shift, option: false });
			match character {
				'q' => key(0, false),
				'a' => key(12, false),
				'1' => key(18, true),
				_ => None,
			}
		};
		let press = |name, code| KeyPress { name, code };
		let remote = Some(RemoteScreen::KeyEvents);
		let window = screen_sharing();
		let layout = |_| Ok(Some(azerty));
		assert_eq!(chord_keys(&window, &[KeyName::Char('Q')], remote, layout).unwrap(), [press(
			KeyName::Char('Q'),
			0
		)]);
		// The Shift a character needs joins the chord, so Screen Sharing's
		// background modifier check refuses it before anything is sent.
		let shifted = [press(KeyName::Shift, 56), press(KeyName::Char('1'), 18)];
		assert_eq!(chord_keys(&window, &[KeyName::Char('1')], remote, layout).unwrap(), shifted);
		assert_eq!(
			chord_keys(&window, &[KeyName::Shift, KeyName::Char('1')], remote, layout).unwrap(),
			shifted
		);
		let error = chord_keys(&window, &[KeyName::Char('z')], remote, layout).unwrap_err();
		assert_eq!(error.code, ErrorCode::InvalidKey);
		assert!(error.message.contains("window 42 (Screen Sharing)"), "{}", error.message);
	}

	#[test]
	fn local_chords_press_the_layouts_key_and_command_shortcuts_its_command_layer() {
		// French AZERTY: a sits on the ANSI q key and z on the ANSI w key, in
		// its Command layer too, so ANSI codes made Command-A quit and
		// Command-Z close the window. 1 needs Shift on the ANSI 1 key, whose
		// Command layer gives &.
		let layers = std::cell::RefCell::new(Vec::new());
		let azerty = |layer| {
			layers.borrow_mut().push(layer);
			Ok(Some(move |character| {
				let key = |code, shift| Some(Keystroke { code, shift, option: false });
				match (layer, character) {
					(_, 'a') => key(12, false),
					(_, 'z') => key(13, false),
					(KeyLayer::Typing, '1') => key(18, true),
					_ => None,
				}
			}))
		};
		let press = |name, code| KeyPress { name, code };
		let meta = press(KeyName::Meta, 55);
		let window = background_window("TextEdit");
		let chord = |keys: &[KeyName]| chord_keys(&window, keys, None, azerty).unwrap();
		assert_eq!(chord(&[KeyName::Meta, KeyName::Char('a')]), [
			meta,
			press(KeyName::Char('a'), 12)
		]);
		assert_eq!(chord(&[KeyName::Meta, KeyName::Char('Z')]), [
			meta,
			press(KeyName::Char('Z'), 13)
		]);
		// A character the Command layer lacks stays on its ANSI key, with no
		// Shift added to the shortcut.
		assert_eq!(chord(&[KeyName::Meta, KeyName::Char('1')]), [
			meta,
			press(KeyName::Char('1'), 18)
		]);
		assert_eq!(chord(&[KeyName::Char('1')]), [
			press(KeyName::Shift, 56),
			press(KeyName::Char('1'), 18)
		]);
		assert_eq!(*layers.borrow(), [
			KeyLayer::Command,
			KeyLayer::Command,
			KeyLayer::Command,
			KeyLayer::Typing
		]);
		// A layout without key data leaves every key at its ANSI position.
		let none = |_| -> LayoutRead { Ok(None) };
		assert_eq!(chord_keys(&window, &[KeyName::Meta, KeyName::Char('a')], None, none).unwrap(), [
			meta,
			press(KeyName::Char('a'), 0)
		]);
		// A Ctrl or Option shortcut gains no modifier: AZERTY's ctrl+1 is
		// Ctrl on the 1 key, unshifted, while ctrl+a takes the layout's a.
		let ctrl = press(KeyName::Ctrl, 59);
		assert_eq!(chord(&[KeyName::Ctrl, KeyName::Char('1')]), [
			ctrl,
			press(KeyName::Char('1'), 18)
		]);
		assert_eq!(chord(&[KeyName::Ctrl, KeyName::Char('a')]), [
			ctrl,
			press(KeyName::Char('a'), 12)
		]);
		// The typing map can prefer an unmodified keypad digit over the
		// shifted number row. Ctrl+1 still means the number-row shortcut.
		let keypad = |_| Some(Keystroke { code: 83, shift: false, option: false });
		let layout = |_| Ok(Some(keypad));
		assert_eq!(
			chord_keys(&window, &[KeyName::Ctrl, KeyName::Char('1')], None, layout).unwrap(),
			[ctrl, press(KeyName::Char('1'), 18)]
		);
		// A chord without a character reads no layout.
		let unread = |_| -> LayoutRead { panic!("a chord without a character reads no layout") };
		let tab = [KeyName::Meta, KeyName::Tab];
		assert_eq!(chord_keys(&window, &tab, None, unread).unwrap(), ansi_keys(&tab).unwrap());
		// A failed or timed-out read must not turn Command-A into ANSI Cmd-Q.
		// Propagate it before constructing any chord, just like cancellation.
		let keys = [KeyName::Meta, KeyName::Char('a')];
		for expected in [
			DesktopError::input_failed("helper exited 1"),
			DesktopError::timeout("the keyboard layout helper did not finish"),
			DesktopError::cancelled("cancelled"),
		] {
			let code = expected.code;
			let failed = |_| -> LayoutRead { Err(expected) };
			let error = chord_keys(&window, &keys, None, failed).unwrap_err();
			assert_eq!(error.code, code);
		}
	}

	#[test]
	fn a_remote_chord_presses_a_modifier_two_characters_need_only_once() {
		// US: ! is Shift-1 and € Shift-Option-2. A second Shift would be
		// released, in reverse, while 1 is still down.
		let press = |name, code| KeyPress { name, code };
		let keys = [KeyName::Char('!'), KeyName::Char('€')];
		let layout = |_| Ok(Some(us_stroke));
		assert_eq!(
			chord_keys(&screen_sharing(), &keys, Some(RemoteScreen::HidReports), layout).unwrap(),
			[
				press(KeyName::Shift, 56),
				press(KeyName::Char('!'), 18),
				press(KeyName::Alt, 58),
				press(KeyName::Char('€'), 19),
			]
		);
	}

	#[test]
	fn remote_text_takes_option_keys_and_refuses_text_no_key_types() {
		assert_eq!(us_keys("€").unwrap(), [TypedKey::Layout(
			Keystroke { code: 19, shift: true, option: true },
			"€"
		),]);
		// A remote screen ignores the Unicode payload, so text no key types
		// refuses before anything is posted, naming each character once.
		let error = us_keys("a😀bé😀").unwrap_err();
		assert_eq!(error.code, ErrorCode::InvalidKey);
		assert!(error.message.contains("types 😀 é;"), "{}", error.message);
		assert!(error.message.contains("window 42 (Screen Sharing)"), "{}", error.message);
	}

	#[test]
	fn typed_text_reaches_the_target_whole_with_return_and_tab_keys() {
		// Return and Tab use their keys; the remaining text stays on key 0,
		// including a ZWJ emoji and a grapheme longer than 20 UTF-16 units.
		let text = format!("a\tb\n\r\r\n\u{1b}👨‍👩‍👧‍👦e{}é", "\u{301}".repeat(24));
		let no_layout = || -> LayoutRead { panic!("local text reads no keyboard layout") };
		let keys = keys_for(&screen_sharing(), &text, None, no_layout).unwrap();
		let source = source().expect("event source");
		let mut events = Vec::new();
		type_keys(
			&source,
			&keys,
			Duration::ZERO,
			|| Ok(()),
			|event| {
				events.push(typed_event(event));
				Ok(())
			},
		)
		.unwrap();
		let (down, up) = (CGEventType::KeyDown.0, CGEventType::KeyUp.0);
		let mut typed = String::new();
		for pair in events.chunks(2) {
			let [
				(press_kind, press_code, false, false, press),
				(release_kind, release_code, false, false, release),
			] = pair
			else {
				panic!("expected an unmodified press and release, got {pair:?}");
			};
			assert_eq!((*press_kind, *release_kind), (down, up), "{pair:?}");
			assert_eq!(press, release);
			let code = match press.as_str() {
				"\r" | "\n" | "\r\n" => 36,
				"\t" => 48,
				_ => 0,
			};
			assert_eq!((*press_code, *release_code), (code, code), "{pair:?}");
			assert!(press.encode_utf16().count() <= MAX_EVENT_UNITS, "{press:?}");
			typed.push_str(press);
		}
		assert_eq!(typed, text);
	}

	#[test]
	fn remote_text_with_a_keyless_character_types_nothing() {
		for character in ["é", "😀", "e\u{301}", "\u{1b}", "\u{7f}"] {
			let text = format!("ab{character}Ba");
			let error = us_keys(&text).unwrap_err();
			assert_eq!(error.code, ErrorCode::InvalidKey, "{text:?}");
			assert!(error.message.contains(&format!("types {character};")), "{}", error.message);
			assert!(error.message.contains("nothing was typed"), "{}", error.message);
		}
		// Tab, newline and shifted characters have keys: Shift goes down
		// around the shifted key only.
		let keys = typed_keys(&screen_sharing(), "a\tB\n", us_stroke).unwrap();
		assert_eq!(bare_transitions(&keys), [
			(0, true),
			(0, false),
			(48, true),
			(48, false),
			(56, true),
			(11, true),
			(11, false),
			(56, false),
			(36, true),
			(36, false),
		]);
	}

	#[test]
	fn a_chord_with_a_keyless_character_presses_nothing() {
		let source = source().expect("event source");
		let mut events = Vec::new();
		let result = with_held_keys(
			&source,
			&[KeyName::Meta, KeyName::Char('é')],
			KEY_GAP,
			|event| {
				events.push(shift_transition(event));
				Ok(())
			},
			|| panic!("a refused chord must not run the hold"),
		);
		let error = result.unwrap_err();
		assert_eq!(error.code, ErrorCode::InvalidKey);
		assert!(error.message.contains("'é'"), "{}", error.message);
		assert!(events.is_empty(), "{events:?}");
	}

	#[test]
	fn unicode_runs_fit_one_keyboard_event_without_splitting_characters() {
		let lengths = |text: &str| -> Vec<usize> {
			unicode_runs(text)
				.map(|run| run.encode_utf16().count())
				.collect()
		};
		assert_eq!(lengths(&format!("e{}", "\u{301}".repeat(24))), [20, 5]);
		assert_eq!(lengths(&format!("a{}", "😀".repeat(10))), [19, 2]);
		assert_eq!(lengths(""), Vec::<usize>::new());
	}

	#[test]
	fn remote_takeover_presses_modifier_keys_and_background_refuses_without_quoting() {
		let keys = us_keys("BC€a").unwrap();
		// Shift is held across B and C, Option joins it for €, and both are
		// released before the plain a.
		assert_eq!(bare_transitions(&keys), [
			(56, true),
			(11, true),
			(11, false),
			(8, true),
			(8, false),
			(58, true),
			(19, true),
			(19, false),
			(56, false),
			(58, false),
			(0, true),
			(0, false),
		]);
		assert!(require_unmodified(&screen_sharing(), &us_keys("ab").unwrap()).is_ok());
		// Option alone also needs a modifier the remote reads from the keyboard.
		assert!(require_unmodified(&screen_sharing(), &us_keys("aå").unwrap()).is_err());
		// The text may be a password: the refusal reads the same whatever it is,
		// so it gives away neither the characters nor how many need a modifier.
		let refused = require_unmodified(&screen_sharing(), &us_keys("ab!€a!").unwrap()).unwrap_err();
		assert_eq!(refused.code, ErrorCode::BackgroundUnavailable);
		let single = require_unmodified(&screen_sharing(), &us_keys("C").unwrap()).unwrap_err();
		assert_eq!(refused.message, single.message);
	}
	#[test]
	fn cancelling_chord_releases_modifier_without_pressing_next_key() {
		let source = source().expect("event source");
		let cancellation = control::CancellationSource::default();
		let token = cancellation.token();
		let mut events = Vec::new();
		let result = control::with_token_for_test(&token, || {
			press_chord(
				&source,
				&ansi_keys(&[KeyName::Ctrl, KeyName::Char('a')]).unwrap(),
				KEY_GAP,
				|event| {
					events.push((
						CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode),
						CGEvent::flags(Some(event)).contains(CGEventFlags::MaskControl),
					));
					if events.len() == 1 {
						cancellation.cancel();
					}
					Ok(())
				},
			)
		});
		assert!(result.is_err());
		assert_eq!(events, [(59, true), (59, false)]);
	}

	/// Where an application sends keys: its focused window and the window of
	/// its focused element.
	fn focus_in(window: ax::FocusedWindow, element: Option<u32>) -> ax::KeyFocus {
		ax::KeyFocus { window, element_window: element, element_mapped: element.is_some() }
	}

	#[test]
	fn background_keys_stop_once_another_window_becomes_key() {
		let source = source().expect("event source");
		let window = |id| focus_in(ax::FocusedWindow::Id(id), Some(id));
		let focused = std::cell::Cell::new(window(7));
		let siblings = Some(KeyboardConflict::Siblings(1));
		let guard = || keys_still_reach(1, 7, || siblings, window(7), || focused.get(), |_| None);
		let mut posted = Vec::new();
		let result = type_keys(&source, &unicode_keys("ab"), Duration::ZERO, guard, |event| {
			let typed = typed_event(event);
			// The user picks a sibling window right after a is typed.
			if typed.0 == CGEventType::KeyUp.0 {
				focused.set(window(9));
			}
			posted.push((typed.0, typed.4));
			Ok(())
		});
		let error = result.unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(error.message.contains("may already have landed"), "{}", error.message);
		assert_eq!(posted, [
			(CGEventType::KeyDown.0, "a".to_string()),
			(CGEventType::KeyUp.0, "a".to_string()),
		]);
		// Space is never pressed once a sibling is key; the releases still go
		// out, so nothing stays held.
		focused.set(window(7));
		let mut held = Vec::new();
		let result = with_held_keys(
			&source,
			&[KeyName::Shift, KeyName::Space],
			KEY_GAP,
			|event| {
				post_guarded(event, guard, |event| {
					focused.set(window(9));
					held.push(shift_transition(event));
					Ok(())
				})
			},
			|| panic!("a refused press must not run the hold"),
		);
		assert_eq!(result.unwrap_err().code, ErrorCode::InputFailed);
		assert_eq!(held, [
			SHIFT_SPACE_TRANSITIONS[0],
			SHIFT_SPACE_TRANSITIONS[2],
			SHIFT_SPACE_TRANSITIONS[3]
		]);
	}

	#[test]
	fn keys_stop_at_the_users_first_key_or_click_in_the_target_app() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		let listener = control::intervention::Listener::simulated();
		listener.touch(7, Some(1), || "TextEdit".to_string());
		let token = control::CancellationSource::default().token();
		let mut events = Vec::new();
		let result = {
			let _watch = listener
				.admit(7, &token)
				.expect("the user has not used TextEdit");
			press_chord(
				&source,
				&ansi_keys(&[KeyName::Ctrl, KeyName::Enter]).unwrap(),
				KEY_GAP,
				|event| {
					post_guarded(event, intervention_guard(|| Ok(())), |event| {
						// The user types in TextEdit right after Ctrl goes down.
						listener.record_for_test(7, Instant::now());
						events.push((
							CGEvent::r#type(Some(event)).0,
							CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode),
						));
						Ok(())
					})
				},
			)
		};
		let error = result.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(error.message.contains("in TextEdit during this input"), "{}", error.message);
		assert!(error.message.contains("nothing more was sent"), "{}", error.message);
		// Enter is never pressed; its release and Ctrl's still go out.
		assert_eq!(events, [
			(CGEventType::FlagsChanged.0, 59),
			(CGEventType::KeyUp.0, 36),
			(CGEventType::FlagsChanged.0, 59),
		]);
	}

	#[test]
	fn any_background_key_path_that_runs_the_route_guard_stops_at_the_users_input() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		let listener = control::intervention::Listener::simulated();
		listener.touch(7, Some(1), || "TextEdit".to_string());
		let token = control::CancellationSource::default().token();
		let guard = intervention_guard(|| Ok(()));
		let mut events = Vec::new();
		// Typing runs the route's guard before each press itself, without
		// `post_guarded`.
		let result = {
			let _watch = listener
				.admit(7, &token)
				.expect("the user has not used TextEdit");
			type_keys(&source, &unicode_keys("abc"), Duration::ZERO, &guard, |event| {
				// The user types in TextEdit right after the first key goes out.
				listener.record_for_test(7, Instant::now());
				events.push(CGEvent::r#type(Some(event)).0);
				Ok(())
			})
		};
		let error = result.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(error.message.contains("in TextEdit during this input"), "{}", error.message);
		// Only a is typed; b and c are never pressed.
		assert_eq!(&events[..2], [CGEventType::KeyDown.0, CGEventType::KeyUp.0]);
		assert!(!events[2..].contains(&(CGEventType::KeyDown.0)), "{events:?}");
	}

	#[test]
	fn takeover_keys_held_around_a_pointer_gesture_stop_at_the_users_input() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		let listener = control::intervention::Listener::simulated();
		listener.touch(7, Some(1), || "TextEdit".to_string());
		let token = control::CancellationSource::default().token();
		let mut events = Vec::new();
		// A takeover drag or held mouse holds its keys through the HID tap.
		let result = {
			let _watch = listener
				.admit(7, &token)
				.expect("the user has not used TextEdit");
			with_held_keys(
				&source,
				&[KeyName::Shift, KeyName::Space],
				KEY_GAP,
				|event| {
					post_hid(event, |event| {
						// The user types in TextEdit right after Shift goes down.
						listener.record_for_test(7, Instant::now());
						events.push(shift_transition(event));
					})
				},
				|| panic!("a refused press must not run the gesture"),
			)
		};
		assert_eq!(result.unwrap_err().code, ErrorCode::UserIntervened);
		// Space is never pressed; its release and Shift's still go out.
		assert_eq!(events, [
			SHIFT_SPACE_TRANSITIONS[0],
			SHIFT_SPACE_TRANSITIONS[2],
			SHIFT_SPACE_TRANSITIONS[3]
		]);
	}

	#[test]
	fn a_background_click_stops_at_the_users_input_during_its_preparation() {
		use crate::desktop::error::ErrorCode;
		let listener = control::intervention::Listener::simulated();
		listener.touch(7, Some(1), || "TextEdit".to_string());
		let token = control::CancellationSource::default().token();
		let _watch = listener
			.admit(7, &token)
			.expect("the user has not used TextEdit");
		let recheck = || {
			pointer_recheck(
				(true, false),
				EntryFront(Some(9)),
				(7, 42, "TextEdit"),
				|| Some(9),
				|| false,
			)
		};
		recheck().unwrap();
		// The user types in TextEdit while the click makes its window key.
		listener.record_for_test(7, Instant::now());
		assert_eq!(recheck().unwrap_err().code, ErrorCode::UserIntervened);
	}

	#[test]
	fn a_background_right_double_click_stops_at_the_users_input_after_its_first_click() {
		use crate::desktop::error::ErrorCode;
		let listener = control::intervention::Listener::simulated();
		listener.touch(7, Some(1), || "TextEdit".to_string());
		let token = control::CancellationSource::default().token();
		let _watch = listener
			.admit(7, &token)
			.expect("the user has not used TextEdit");
		let before_press = pointer_rechecks(
			(false, rechecks_report_sent(&right_double_click())),
			EntryFront(Some(9)),
			(7, 42, "TextEdit"),
			|| Some(9),
			|| false,
		);
		let posted = std::cell::RefCell::new(Vec::new());
		let error = button_presses(2, before_press, |pressed, click_state| {
			posted.borrow_mut().push((pressed, click_state));
			// The user clicks in TextEdit as the first right click ends.
			if !pressed {
				listener.record_for_test(7, Instant::now());
			}
			Ok(())
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert_eq!(*posted.borrow(), [(true, 1), (false, 1)]);
	}

	#[test]
	fn a_right_click_stopped_after_its_first_press_says_that_press_may_have_landed() {
		use crate::desktop::error::ErrorCode;
		// The user brings TextEdit (7) forward from the Dock, with no key or
		// click in it, after the first press of a right double click.
		let front = std::cell::Cell::new(9);
		let before_press = pointer_rechecks(
			(false, rechecks_report_sent(&right_double_click())),
			EntryFront(Some(9)),
			(7, 42, "TextEdit"),
			|| Some(front.get()),
			|| false,
		);
		// The gesture's check before its hover says nothing was sent.
		before_press().unwrap();
		let error = button_presses(2, &before_press, |pressed, _| {
			if !pressed {
				front.set(7);
			}
			Ok(())
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(error.message.contains("may already have landed"), "{}", error.message);
	}

	fn right_double_click() -> PointerEvent {
		PointerEvent::Click {
			x:         10.0,
			y:         10.0,
			button:    MouseButton::Right,
			count:     2,
			modifiers: Modifiers::default(),
		}
	}

	#[test]
	fn a_drag_or_holds_held_key_check_says_nothing_was_sent_before_anything_was() {
		use crate::desktop::error::ErrorCode;
		let hold = PointerEvent::Hold {
			x:        10.0,
			y:        10.0,
			button:   MouseButton::Left,
			keys:     vec![KeyName::Shift],
			duration: Duration::from_millis(1),
		};
		let drag = PointerEvent::Drag {
			path:      vec![(10.0, 10.0), (20.0, 20.0)],
			button:    MouseButton::Left,
			modifiers: Modifiers::default(),
			keys:      vec![KeyName::Shift],
		};
		for event in [hold, drag] {
			// TextEdit (7) comes forward after the gesture's own check, before
			// its first held key, which is checked again before it goes out.
			let front = std::cell::Cell::new(9);
			let recheck = pointer_rechecks(
				(false, rechecks_report_sent(&event)),
				EntryFront(Some(9)),
				(7, 42, "TextEdit"),
				|| Some(front.get()),
				|| false,
			);
			recheck().unwrap();
			front.set(7);
			let error = recheck().unwrap_err();
			assert_eq!(error.code, ErrorCode::UserIntervened, "{event:?}");
			assert!(error.message.contains("nothing was sent"), "{event:?}: {}", error.message);
		}
	}

	#[test]
	fn a_takeover_click_stops_at_the_users_input_before_its_press() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		let listener = control::intervention::Listener::simulated();
		listener.touch(7, Some(1), || "TextEdit".to_string());
		let token = control::CancellationSource::default().token();
		let _watch = listener
			.admit(7, &token)
			.expect("the user has not used TextEdit");
		let event = |kind| {
			CGEvent::new_mouse_event(Some(&source), kind, CGPoint::new(1.0, 1.0), CGMouseButton::Left)
				.expect("mouse event")
		};
		let mut posted = Vec::new();
		let mut post =
			|kind| post_hid(&event(kind), |event| posted.push(CGEvent::r#type(Some(event)).0));
		// The user clicks in TextEdit while takeover brings the target forward.
		listener.record_for_test(7, Instant::now());
		let press = post(CGEventType::LeftMouseDown);
		assert_eq!(press.unwrap_err().code, ErrorCode::UserIntervened);
		// Moves and releases still go out.
		post(CGEventType::MouseMoved).unwrap();
		post(CGEventType::LeftMouseUp).unwrap();
		assert_eq!(posted, [CGEventType::MouseMoved.0, CGEventType::LeftMouseUp.0]);
	}

	#[test]
	fn background_keys_stop_once_the_overlay_holding_focus_closes() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		let (id, unreported) = (ax::FocusedWindow::Id, ax::FocusedWindow::Unreported);
		let siblings = Some(KeyboardConflict::Siblings(1));
		// Finder reports no focused window while its rename field, overlay 12
		// on window 7, has focus. Once the rename ends after a, Finder reports
		// window 7 focused and b would land in its file list.
		let rename = |id| (id == 12).then_some(7);
		let renaming = focus_in(unreported, Some(12));
		let focused = std::cell::Cell::new(renaming);
		let guard = || keys_still_reach(1, 7, || siblings, renaming, || focused.get(), rename);
		let mut typed = Vec::new();
		let keys = unicode_keys("ab");
		let result = type_keys(&source, &keys, Duration::ZERO, guard, |event| {
			if matches!(CGEvent::r#type(Some(event)), CGEventType::KeyUp) {
				focused.set(focus_in(id(7), Some(7)));
			}
			typed.push(CGEvent::r#type(Some(event)).0);
			Ok(())
		});
		assert_eq!(result.unwrap_err().code, ErrorCode::InputFailed);
		let (down, up) = (CGEventType::KeyDown.0, CGEventType::KeyUp.0);
		assert_eq!(typed, [down, up]);
		// The rename ending with no focused window reported stops it too.
		let ended = focus_in(unreported, None);
		assert!(keys_still_reach(1, 7, || siblings, renaming, || ended, rename).is_err());
		// Reminders reports window 79 focused under its details popover 90:
		// once the popover closes, or another one on 79 takes focus, keys for
		// the popover would reach window 79 or that other popover.
		let popovers = |id| [90, 91].contains(&id).then_some(79);
		let in_popover = focus_in(id(79), Some(90));
		let closed = focus_in(id(79), Some(79));
		assert!(keys_still_reach(1, 90, || siblings, in_popover, || closed, popovers).is_err());
		let other = focus_in(id(79), Some(91));
		assert!(keys_still_reach(1, 90, || siblings, in_popover, || other, popovers).is_err());
	}

	#[test]
	fn background_keys_stop_once_the_user_brings_the_target_forward() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		// The user's app 9 is in front when typing into app 7 begins; after a,
		// the user clicks the target window, bringing app 7 forward.
		let front = std::cell::Cell::new(Some(9));
		let guard = || recheck_background(true, 7, 41, || front.get(), || false, || Ok(()));
		let mut typed = Vec::new();
		let keys = unicode_keys("ab");
		let result = type_keys(&source, &keys, Duration::ZERO, guard, |event| {
			if matches!(CGEvent::r#type(Some(event)), CGEventType::KeyUp) {
				front.set(Some(7));
			}
			typed.push(CGEvent::r#type(Some(event)).0);
			Ok(())
		});
		assert_eq!(result.unwrap_err().code, ErrorCode::UserIntervened);
		let (down, up) = (CGEventType::KeyDown.0, CGEventType::KeyUp.0);
		assert_eq!(typed, [down, up]);
		// Input into the app the user already had in front is not stopped.
		assert!(recheck_background(false, 7, 41, || Some(7), || false, || Ok(())).is_ok());
	}

	#[test]
	fn a_menu_command_stops_once_the_user_visited_the_target_and_left() {
		// The user clicked the target during the menu's settle wait and went
		// back to their app 9: the front process alone shows nothing, the focus
		// guard's record does.
		let error = recheck_background(true, 7, 41, || Some(9), || true, || Ok(())).unwrap_err();
		assert_eq!(error.code, crate::desktop::error::ErrorCode::UserIntervened);
		assert!(recheck_background(true, 7, 41, || Some(9), || false, || Ok(())).is_ok());
	}

	#[test]
	fn a_menu_press_check_refuses_once_the_user_picked_the_target_during_its_probes() {
		use crate::desktop::error::ErrorCode;
		// App 9 is in front as the check begins; the user picks target 7 while
		// its accessibility probes block.
		let front = std::cell::Cell::new(Some(9));
		let error = menu_press_verdict(
			|| front.get(),
			7,
			41,
			|| {
				front.set(Some(7));
				None
			},
		)
		.expect_err("the target came forward during the probes");
		assert_eq!(error.code, ErrorCode::UserIntervened);
		// Still behind the user: no menu control, nothing to refuse.
		front.set(Some(9));
		assert!(menu_press_verdict(|| front.get(), 7, 41, || None).is_ok());
		// The target was already the user's own front app at entry.
		front.set(Some(7));
		assert!(menu_press_verdict(|| front.get(), 7, 41, || None).is_ok());
	}

	#[test]
	fn a_user_who_came_to_the_target_is_never_handed_a_takeover_rerun() {
		use crate::desktop::error::ErrorCode;
		// The tool reruns only `BackgroundUnavailable` in takeover; the user
		// coming to the target must stop the call with another code.
		let code = |front: Option<i32>, visited: bool| {
			recheck_background(true, 7, 41, || front, || visited, || Ok(()))
				.unwrap_err()
				.code
		};
		assert_eq!(code(Some(7), false), ErrorCode::UserIntervened);
		assert_eq!(code(Some(9), true), ErrorCode::UserIntervened);
		assert_eq!(code(None, true), ErrorCode::UserIntervened);
		// An unknown front app may not be the user's doing.
		assert_eq!(code(None, false), ErrorCode::BackgroundUnavailable);
		assert_eq!(front_refusal(FrontTarget::CameForward, 41).code, ErrorCode::UserIntervened);
		assert_eq!(front_refusal(FrontTarget::UserSibling, 41).code, ErrorCode::UserIntervened);
		assert_eq!(front_refusal(FrontTarget::Unknown, 41).code, ErrorCode::BackgroundUnavailable);
	}

	#[test]
	fn a_background_hold_or_drag_goes_to_the_process_that_takes_the_windows_input() {
		let source = source().expect("event source");
		// TextEdit (pid 7581) shows its Open panel 554, whose input
		// openAndSavePanelService (pid 7592) takes in its window 556.
		let window = DesktopWindow {
			id:      "554".into(),
			title:   String::new(),
			app:     "TextEdit".into(),
			pid:     Some(7581),
			x:       100,
			y:       100,
			width:   600,
			height:  400,
			focused: false,
		};
		let posted = std::cell::RefCell::new(Vec::new());
		let post = |_: Posted, pid, event: &CGEvent| {
			posted.borrow_mut().push((
				pid,
				CGEvent::integer_value_field(Some(event), CGEventField(FIELD_TARGET_PID)),
				CGEvent::integer_value_field(Some(event), CGEventField(FIELD_WINDOW_NUMBER)),
			));
			Ok(())
		};
		let hold = PointerEvent::Hold {
			x:        300.0,
			y:        200.0,
			button:   MouseButton::Middle,
			keys:     Vec::new(),
			duration: Duration::from_millis(1),
		};
		let drag = PointerEvent::Drag {
			path:      vec![(300.0, 200.0), (320.0, 220.0)],
			button:    MouseButton::Middle,
			modifiers: Modifiers::default(),
			keys:      Vec::new(),
		};
		for event in [hold, drag] {
			posted.borrow_mut().clear();
			control::take_drag_note();
			let result = background_gesture(
				&source,
				7581,
				554,
				&window,
				event.clone(),
				EntryFront(Some(9)),
				(7592, 556),
				None,
				false,
				false,
				skylight::TargetVisit::none(),
				&post,
			);
			assert!(result.is_ok(), "{event:?}: {result:?}");
			// A drag no control's value confirms says so; a hold returns no note.
			assert_eq!(
				control::take_drag_note().is_some(),
				matches!(event, PointerEvent::Drag { .. }),
				"{event:?}"
			);
			let posted = posted.borrow();
			// The hover, the press and the release at least.
			assert!(posted.len() >= 3, "{event:?}: {posted:?}");
			assert!(posted.iter().all(|&sent| sent == (7592, 7592, 556)), "{event:?}: {posted:?}");
		}
	}

	#[test]
	fn a_background_left_click_stops_before_its_real_press_once_the_user_comes_forward() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		let window = DesktopWindow {
			id:      "554".into(),
			title:   String::new(),
			app:     "TextEdit".into(),
			pid:     Some(7581),
			x:       100,
			y:       100,
			width:   600,
			height:  400,
			focused: false,
		};
		// The user brings the panel's app forward while the primer runs.
		let front = std::cell::Cell::new(Some(9));
		let posted = std::cell::RefCell::new(Vec::new());
		let before_press =
			|_| recheck_background(true, 7581, 554, || front.get(), || false, || Ok(()));
		let post = |_, event: &CGEvent| {
			let kind = CGEvent::r#type(Some(event));
			if matches!(kind, CGEventType::LeftMouseUp) {
				front.set(Some(7581));
			}
			posted.borrow_mut().push(kind.0);
			Ok(())
		};
		let result = background_left_click(
			&source,
			7592,
			556,
			&window,
			(300.0, 200.0, 1),
			CGEventFlags::empty(),
			before_press,
			post,
		);
		assert_eq!(result.unwrap_err().code, ErrorCode::UserIntervened);
		// The hover and the off-screen press and release went out; the real
		// press did not.
		let (moved, down, up) =
			(CGEventType::MouseMoved.0, CGEventType::LeftMouseDown.0, CGEventType::LeftMouseUp.0);
		assert_eq!(*posted.borrow(), [moved, down, up]);
	}

	#[test]
	fn background_keys_continue_while_the_focus_that_proved_them_holds() {
		let (id, unreported) = (ax::FocusedWindow::Id, ax::FocusedWindow::Unreported);
		let siblings = Some(KeyboardConflict::Siblings(1));
		let still = |wid, conflict, proven, now, parent_of: fn(u32) -> Option<u32>| {
			keys_still_reach(1, wid, || conflict, proven, || now, parent_of).is_ok()
		};
		// Reminders reports the window under its details popover 25579 as
		// focused while the popover takes the keys.
		let popover = |id| (id == 25579).then_some(25567);
		let in_popover = focus_in(id(25567), Some(25579));
		assert!(still(25579, siblings, in_popover, in_popover, popover));
		assert!(still(25579, siblings, in_popover, focus_in(id(25579), Some(25579)), popover));
		assert!(!still(25579, siblings, in_popover, focus_in(id(25600), Some(25600)), popover));
		// Finder reports no focused window while its rename field has focus.
		let rename = |id| (id == 12).then_some(7);
		let renaming = focus_in(unreported, Some(12));
		assert!(still(7, siblings, renaming, renaming, rename));
		assert!(!still(7, siblings, renaming, focus_in(id(9), Some(9)), rename));
		// Focus moving within the window, or into an overlay on it, still
		// reaches it while the application reports it focused.
		let window = focus_in(id(7), Some(7));
		assert!(still(7, siblings, window, focus_in(id(7), Some(12)), rename));
		assert!(!still(7, siblings, window, focus_in(unreported, None), rename));
		assert!(!still(7, siblings, window, focus_in(ax::FocusedWindow::Unmapped, None), rename));
		// A lone window: one opened during the input stops it once key.
		assert!(!still(7, None, window, focus_in(id(9), Some(9)), rename));
		assert!(still(7, None, window, focus_in(unreported, None), rename));
	}

	#[test]
	fn a_window_the_app_opens_while_it_reports_no_focus_stops_the_keys() {
		// Window 7 was the app's only window and it reported no focused window
		// when the keys began; during a long type() it opens window 9 and still
		// reports none, so 9 may be taking the keys.
		let unreported = focus_in(ax::FocusedWindow::Unreported, None);
		let read = std::cell::Cell::new(false);
		let now = || {
			read.set(true);
			Some(KeyboardConflict::Siblings(1))
		};
		assert!(keys_still_reach(1, 7, now, unreported, || unreported, |_| None).is_err());
		assert!(read.get(), "the window set is read again");
		// While the app reports window 7 itself, the window set proves nothing.
		let window = focus_in(ax::FocusedWindow::Id(7), Some(7));
		let unread = || -> Option<KeyboardConflict> { panic!("the window set is not read") };
		assert!(keys_still_reach(1, 7, unread, window, || window, |_| None).is_ok());
	}

	#[test]
	fn a_background_left_click_reads_its_owner_once_the_window_is_key() {
		use crate::desktop::error::ErrorCode;
		// A system Open panel, window 554 of TextEdit (pid 7581), is drawn by
		// openAndSavePanelService (pid 7592) in its window 556, which that
		// process reports focused only once the click made the panel key.
		let key = std::cell::Cell::new(false);
		let owner = || {
			let content = ax::WindowContent::Remote { pid: 7592, window: 556 };
			input_owner(7581, 554, content, |_| key.get().then_some(556))
		};
		let prepare = || {
			key.set(true);
			Ok(true)
		};
		let click = PointerEvent::Click {
			x:         10.0,
			y:         10.0,
			button:    MouseButton::Left,
			count:     1,
			modifiers: Modifiers::default(),
		};
		assert_eq!(pointer_owner(&click, prepare, owner).unwrap(), (true, (7592, 556)));
		// A scroll never makes the window key, so it is not prepared: on a panel
		// that is not key it refuses instead of going to TextEdit, which would
		// drop it.
		key.set(false);
		let scroll = PointerEvent::Scroll { x: 10.0, y: 10.0, dx: 0.0, dy: 3.0 };
		let owned = pointer_owner(&scroll, || panic!("a scroll must not make its window key"), owner);
		assert_eq!(owned.unwrap_err().code, ErrorCode::BackgroundUnavailable);
	}

	#[test]
	fn empty_text_is_done_without_an_insertion_or_keys() {
		// An element addressed in takeover tries the insertion too, so every
		// mode and addressing must skip it for empty text.
		for mode in [DeliveryMode::Background, DeliveryMode::Foreground] {
			for addressed in [true, false] {
				let done = inserts_first(mode, addressed, "", || {
					panic!("an empty AXSelectedText write deletes the field's selection")
				});
				assert!(
					done.unwrap(),
					"{mode:?} addressed={addressed}: empty text must be done without keys"
				);
			}
		}
		// Other text tries the insertion, and keys follow only when it was not
		// attempted.
		assert!(inserts_first(DeliveryMode::Background, false, "x", || Ok(true)).unwrap());
		assert!(!inserts_first(DeliveryMode::Background, false, "x", || Ok(false)).unwrap());
	}

	#[test]
	fn keys_for_a_system_panel_activate_the_process_that_draws_it() {
		// TextEdit (7581) shows a Save sheet that openAndSavePanelService (7592)
		// draws in its window 556: Return presses the sheet's Save button only
		// once that process believes it is active.
		let mut activated = Vec::new();
		activate_owner(7581, (7592, 556), |owner| {
			activated.push(owner);
			Ok(())
		})
		.unwrap();
		assert_eq!(activated, [(7592, 556)]);
		activate_owner(7581, (7581, 554), |_| panic!("the target was activated already")).unwrap();
	}

	/// Time since element keys started, advanced by the test's waits and
	/// reads.
	struct FocusClock(std::cell::Cell<Duration>);

	impl FocusClock {
		fn new() -> Self {
			Self(std::cell::Cell::new(Duration::ZERO))
		}

		fn advance(&self, by: Duration) {
			self.0.update(|v| v + by);
		}

		fn remaining(&self) -> Option<Duration> {
			ELEMENT_FOCUS_TIMEOUT
				.checked_sub(self.0.get())
				.filter(|left| !left.is_zero())
		}
	}

	#[test]
	fn element_keys_wait_until_the_element_reports_focus() {
		let source = source().expect("event source");
		let clock = FocusClock::new();
		let mut bounds = Vec::new();
		let mut pressed = 0;
		let delivery = keys_after_focus(
			|| Ok(()),
			|| clock.remaining(),
			|left| {
				bounds.push(left);
				bounds.len() == 3
			},
			|left| {
				clock.advance(ELEMENT_FOCUS_POLL.min(left));
				Ok(())
			},
			|| panic!("a focused element needs no fresh read"),
			|| {
				type_keys(
					&source,
					&unicode_keys("ab"),
					Duration::ZERO,
					|| Ok(()),
					|event| {
						pressed +=
							usize::from(matches!(CGEvent::r#type(Some(event)), CGEventType::KeyDown));
						Ok(())
					},
				)
			},
		);
		assert!(matches!(delivery, Ok(ElementDelivery::Delivered)));
		// Each read may take only the time left.
		let ms = Duration::from_millis;
		assert_eq!(bounds, [ms(250), ms(240), ms(230)]);
		assert_eq!(pressed, 2);
	}

	#[test]
	fn focus_is_confirmed_once_so_an_auto_advancing_code_input_fills() {
		let source = source().expect("event source");
		let clock = FocusClock::new();
		let focused_box = std::cell::Cell::new(0);
		let reads = std::cell::Cell::new(0);
		let mut boxes = Vec::new();
		let delivery = keys_after_focus(
			|| Ok(()),
			|| clock.remaining(),
			|_| {
				reads.update(|v| v + 1);
				focused_box.get() == 0
			},
			|_| panic!("the first box has focus at once"),
			|| panic!("the first box took focus"),
			|| {
				type_keys(
					&source,
					&unicode_keys("123456"),
					Duration::ZERO,
					|| Ok(()),
					|event| {
						match CGEvent::r#type(Some(event)) {
							CGEventType::KeyDown => boxes.push(focused_box.get()),
							// Each box hands focus to the next once its digit lands.
							CGEventType::KeyUp => focused_box.update(|v| v + 1),
							_ => {},
						}
						Ok(())
					},
				)
			},
		);
		assert!(matches!(delivery, Ok(ElementDelivery::Delivered)));
		assert_eq!(boxes, [0, 1, 2, 3, 4, 5]);
		assert_eq!(reads.get(), 1);
	}

	#[test]
	fn element_keys_are_never_sent_while_the_element_lacks_focus() {
		let clock = FocusClock::new();
		let polls = std::cell::Cell::new(0);
		let delivery = keys_after_focus(
			|| Ok(()),
			|| clock.remaining(),
			|_| false,
			|left| {
				polls.update(|v| v + 1);
				clock.advance(ELEMENT_FOCUS_POLL.min(left));
				Ok(())
			},
			|| KeyboardFocus { window: Some("9".to_owned()), element: None },
			|| panic!("nothing is sent to an element without focus"),
		);
		let Ok(ElementDelivery::Unfocused(focus)) = delivery else {
			panic!("an element that never took focus is refused");
		};
		assert_eq!(focus.window.as_deref(), Some("9"));
		assert_eq!(polls.get(), 25);
		// Cancelling the wait stops it with nothing sent either.
		let cancelled = keys_after_focus(
			|| Ok(()),
			|| Some(ELEMENT_FOCUS_TIMEOUT),
			|_| false,
			|_| Err(DesktopError::cancelled("cancelled")),
			|| panic!("a cancelled wait reads nothing"),
			|| panic!("nothing is sent once the wait is cancelled"),
		);
		assert!(matches!(cancelled, Err(error) if error.code == ErrorCode::Cancelled));
	}

	#[test]
	fn focus_reported_only_after_the_deadline_sends_nothing() {
		let refused = |elapsed_before_read: u64, read_takes: u64| {
			let clock = FocusClock::new();
			clock.advance(Duration::from_millis(elapsed_before_read));
			let fresh_reads = std::cell::Cell::new(0);
			let sent = std::cell::Cell::new(false);
			let delivery = keys_after_focus(
				|| Ok(()),
				|| clock.remaining(),
				|_| {
					clock.advance(Duration::from_millis(read_takes));
					true
				},
				|_| panic!("the first read answers"),
				|| {
					fresh_reads.update(|v| v + 1);
					KeyboardFocus::default()
				},
				|| {
					sent.set(true);
					Ok(())
				},
			);
			let unfocused = matches!(delivery, Ok(ElementDelivery::Unfocused(_)));
			assert_eq!(fresh_reads.get(), usize::from(unfocused));
			assert_eq!(sent.get(), !unfocused);
			unfocused
		};
		// A read that answers yes after the deadline is no confirmation.
		assert!(refused(200, 60));
		assert!(refused(0, 250));
		// One that answers in time is, however close to the deadline.
		assert!(!refused(249, 0));
		assert!(!refused(200, 49));
		// So does a deadline that passed before the first read.
		assert!(refused(250, 0));
	}

	#[test]
	fn a_refused_focus_setter_still_ends_in_the_focus_read() {
		let reads = std::cell::Cell::new(0);
		let delivery = keys_after_focus(
			|| Err(DesktopError::ax_failed("setting AXFocused=true failed")),
			|| (reads.get() < 3).then_some(ELEMENT_FOCUS_TIMEOUT),
			|_| {
				reads.update(|v| v + 1);
				false
			},
			|_| Ok(()),
			|| KeyboardFocus { window: Some("9".to_owned()), element: None },
			|| panic!("nothing is sent to an element without focus"),
		);
		let Ok(ElementDelivery::Unfocused(focus)) = delivery else {
			panic!("a refused setter ends in the refusal naming where focus is");
		};
		assert_eq!(focus.window.as_deref(), Some("9"));
		assert_eq!(reads.get(), 3);
		// A destroyed element is a stale ref at once.
		let gone = keys_after_focus(
			|| Err(DesktopError::stale_ref("the element no longer exists")),
			|| panic!("a destroyed element is not waited for"),
			|_| panic!("a destroyed element is not read"),
			|_| panic!("a destroyed element is not waited for"),
			|| panic!("a destroyed element needs no focus read"),
			|| panic!("nothing is sent to a destroyed element"),
		);
		assert!(matches!(gone, Err(error) if error.code == ErrorCode::StaleRef));
	}

	#[test]
	fn element_text_tries_insertion_in_every_mode_and_window_text_only_in_background() {
		let tried = |mode, addressed| {
			let called = std::cell::Cell::new(false);
			let inserted = inserts_first(mode, addressed, "x", || {
				called.set(true);
				Ok(true)
			})
			.unwrap();
			assert_eq!(inserted, called.get());
			called.get()
		};
		assert!(tried(DeliveryMode::Background, true));
		assert!(tried(DeliveryMode::Foreground, true));
		assert!(tried(DeliveryMode::Background, false));
		// Takeover `win.type` keys whatever the window has focused.
		assert!(!tried(DeliveryMode::Foreground, false));
		// A write that was attempted never falls through to keys.
		let failed = inserts_first(DeliveryMode::Foreground, true, "x", || {
			Err(DesktopError::ax_failed("delivery may be partial"))
		});
		assert!(failed.is_err());
	}

	#[test]
	fn event_source_never_suppresses_local_input() {
		let source = source().expect("Quartz event source");
		// SAFETY: `source` remains live for both CoreGraphics getter calls.
		unsafe {
			assert_eq!(
				get_local_events_suppression_interval(
					std::ptr::from_ref::<CGEventSource>(&source).cast_mut()
				),
				0.0
			);
			assert_eq!(
				get_local_events_filter_during_suppression_state(
					std::ptr::from_ref::<CGEventSource>(&source).cast_mut(),
					SUPPRESSION_INTERVAL,
				),
				LOCAL_EVENT_FILTER,
			);
			assert_eq!(
				get_local_events_filter_during_suppression_state(
					std::ptr::from_ref::<CGEventSource>(&source).cast_mut(),
					REMOTE_MOUSE_DRAG,
				),
				LOCAL_EVENT_FILTER,
			);
		}
	}

	fn record(id: u32, minimized: Option<bool>) -> ax::AxWindowRecord {
		ax::AxWindowRecord { id: Some(id), minimized }
	}

	#[test]
	fn keyboard_destination_counts_only_windows_that_can_be_key() {
		let listed_only = || false;
		assert_eq!(keyboard_conflict(10, &[record(10, Some(false))], listed_only), None);
		assert_eq!(
			keyboard_conflict(10, &[record(10, Some(false)), record(11, Some(true))], listed_only),
			None
		);
		assert_eq!(
			keyboard_conflict(
				10,
				&[record(10, Some(false)), record(11, None), record(12, Some(false))],
				listed_only
			),
			Some(KeyboardConflict::Siblings(2)),
		);
		assert_eq!(
			keyboard_conflict(10, &[record(11, Some(false))], listed_only),
			Some(KeyboardConflict::Unmapped),
		);
	}

	#[test]
	fn ax_window_without_an_id_is_a_sibling_not_a_failure() {
		// Finder lists its desktop in AXWindows with no window id.
		let desktop = ax::AxWindowRecord { id: None, minimized: None };
		assert_eq!(
			keyboard_conflict(10, &[record(10, Some(false)), desktop], || false),
			Some(KeyboardConflict::Siblings(1)),
		);
	}

	#[test]
	fn a_sheet_outside_ax_windows_is_a_window_of_its_application() {
		// Finder's Go to Folder sheet 41740 is attached to window 41732 and
		// missing from AXWindows, which lists the window, another one and the
		// desktop: keys for the sheet wait until it is the focused window.
		let desktop = ax::AxWindowRecord { id: None, minimized: None };
		let records = [record(41732, Some(false)), record(35240, Some(false)), desktop];
		assert_eq!(keyboard_conflict(41740, &records, || true), Some(KeyboardConflict::Siblings(3)),);
		assert_eq!(keyboard_conflict(41740, &records, || false), Some(KeyboardConflict::Unmapped));
		// A sheet opened on a sheet: 191 on 186 on listed window 177.
		let parents = |id| match id {
			191 => Some(186),
			186 => Some(177),
			_ => None,
		};
		assert!(attached_under(191, parents, |parent| parent == 177));
		assert!(!attached_under(177, parents, |parent| parent == 177));
	}

	fn frame(id: u32, x: i32, y: i32, width: u32, height: u32) -> DesktopWindow {
		DesktopWindow {
			id: id.to_string(),
			title: String::new(),
			app: "Calendar".to_string(),
			pid: Some(7),
			x,
			y,
			width,
			height,
			focused: false,
		}
	}

	#[test]
	fn pointer_input_inside_a_popover_or_sheet_goes_to_that_window() {
		// Calendar's event popover 25579 is attached to window 25567, and a
		// second popover 25590 to it; panel 25600 is attached to nothing.
		let parents = |id| match id {
			25579 => Some(25567),
			25590 => Some(25579),
			_ => None,
		};
		let windows = [
			frame(25590, 1350, 500, 50, 50),
			frame(25579, 1200, 200, 326, 400),
			frame(25600, 0, 0, 100, 100),
			frame(25567, 0, 0, 1400, 900),
		];
		let at = |wid, point| attached_at(wid, point, &windows, parents).map(|w| w.id.as_str());
		// The Repeat popup's centre inside the popover, which reports window
		// 25567 as its AXWindow, and a point in the nested popover.
		assert_eq!(at(25567, (1300.0, 330.0)), Some("25579"));
		assert_eq!(at(25567, (1370.0, 520.0)), Some("25590"));
		assert_eq!(at(25579, (1370.0, 520.0)), Some("25590"));
		// The window itself, a window on top that is not attached to it, and a
		// point outside every window keep the target.
		assert_eq!(at(25567, (700.0, 600.0)), None);
		assert_eq!(at(25579, (1300.0, 330.0)), None);
		assert_eq!(at(25567, (50.0, 50.0)), None);
		assert_eq!(at(25567, (3000.0, 50.0)), None);
	}

	#[test]
	fn a_click_into_an_overlay_on_the_focused_window_skips_the_activating_press() {
		// Calendar reports window 25567 as focused while its popover 25579 is
		// open; Automator reports its Save sheet 25670 itself as focused.
		let parents = |id| match id {
			25579 => Some(25567),
			25670 => Some(25656),
			_ => None,
		};
		let window = |id| focus_in(ax::FocusedWindow::Id(id), Some(id));
		assert!(takes_overlay_focus(25579, window(25567), parents));
		assert!(takes_overlay_focus(25670, window(25670), parents));
		// A top-level window, and an overlay on a window that is not focused,
		// are made key with the press as before.
		assert!(!takes_overlay_focus(25567, window(25567), parents));
		assert!(!takes_overlay_focus(25579, window(25656), parents));
		let nothing = focus_in(ax::FocusedWindow::Unreported, None);
		assert!(!takes_overlay_focus(25579, nothing, parents));
	}

	#[test]
	fn background_keyboard_posts_a_press_only_before_keys_for_another_key_window() {
		let source = source().expect("event source");
		for (focused, content, expected) in [
			(Some(7), ax::WindowContent::Own, vec![CGEventType::KeyDown.0, CGEventType::KeyUp.0]),
			(Some(8), ax::WindowContent::Own, vec![
				CGEventType::LeftMouseDown.0,
				CGEventType::LeftMouseUp.0,
				CGEventType::KeyDown.0,
				CGEventType::KeyUp.0,
			]),
			(Some(7), ax::WindowContent::Remote { pid: 900, window: 41 }, vec![
				CGEventType::LeftMouseDown.0,
				CGEventType::LeftMouseUp.0,
				CGEventType::KeyDown.0,
				CGEventType::KeyUp.0,
			]),
			(None, ax::WindowContent::Own, vec![
				CGEventType::LeftMouseDown.0,
				CGEventType::LeftMouseUp.0,
				CGEventType::KeyDown.0,
				CGEventType::KeyUp.0,
			]),
		] {
			let events = std::cell::RefCell::new(Vec::new());
			activating_presses(
				KeyPurpose::Keyboard,
				false,
				|| key_without_press(7, focused, || content),
				|kind, _| {
					events.borrow_mut().push(kind.0);
					Ok(())
				},
			)
			.unwrap();
			type_keys(
				&source,
				&unicode_keys("a"),
				Duration::ZERO,
				|| Ok(()),
				|event| {
					events.borrow_mut().push(CGEvent::r#type(Some(event)).0);
					Ok(())
				},
			)
			.unwrap();
			assert_eq!(*events.borrow(), expected);
		}
	}

	#[test]
	fn pointer_and_menu_preparation_press_unless_an_overlay_holds_focus() {
		for (purpose, overlay, expected) in [
			(KeyPurpose::Pointer, false, vec![
				CGEventType::LeftMouseDown.0,
				CGEventType::LeftMouseUp.0,
			]),
			(KeyPurpose::Menu, false, vec![CGEventType::LeftMouseDown.0, CGEventType::LeftMouseUp.0]),
			(KeyPurpose::Pointer, true, vec![]),
			(KeyPurpose::Menu, true, vec![]),
			(KeyPurpose::Keyboard, true, vec![]),
		] {
			let events = std::cell::RefCell::new(Vec::new());
			activating_presses(
				purpose,
				overlay,
				|| panic!("key-window read is unnecessary"),
				|kind, _| {
					events.borrow_mut().push(kind.0);
					Ok(())
				},
			)
			.unwrap();
			assert_eq!(*events.borrow(), expected);
		}
	}

	#[test]
	fn a_click_into_finders_rename_field_skips_the_activating_press() {
		// Finder reports no focused window while its rename field, overlay 12
		// on window 7, has focus: the press would commit the rename before the
		// click reaches the field.
		let rename = |id| (id == 12).then_some(7);
		let renaming = focus_in(ax::FocusedWindow::Unreported, Some(12));
		assert!(takes_overlay_focus(12, renaming, rename));
		// A click into the window under it still makes that window key.
		assert!(!takes_overlay_focus(7, renaming, rename));
	}

	#[test]
	fn keys_wait_while_the_application_reports_another_focused_window() {
		// Finder's Go to Folder sheet 41740 is attached to window 41732 and is
		// Finder's focused window; keys posted to Finder land in the sheet.
		let sheet = ax::KeyDestination::Other(Some(41740));
		assert_eq!(key_route(7, sheet, None), KeyRoute::Wait);
		assert_eq!(key_route(7, sheet, Some(KeyboardConflict::Siblings(3))), KeyRoute::Wait);
		assert_eq!(key_route(7, ax::KeyDestination::Other(None), None), KeyRoute::Wait);
		assert_eq!(key_route(7, ax::KeyDestination::Target(7), None), KeyRoute::Deliver(7));
		// No focused window reported: only a lone window proves the destination.
		assert_eq!(key_route(7, ax::KeyDestination::Unreported, None), KeyRoute::Deliver(7));
		assert_eq!(
			key_route(7, ax::KeyDestination::Unreported, Some(KeyboardConflict::Siblings(1))),
			KeyRoute::Wait,
		);
	}

	#[test]
	fn keys_for_a_window_behind_its_own_sheet_name_the_sheet() {
		use crate::desktop::error::ErrorCode;
		let parents = |id| match id {
			41740 => Some(41732),
			191 => Some(186),
			186 => Some(177),
			_ => None,
		};
		let sheet = key_refusal(41732, ax::KeyDestination::Other(Some(41740)), None, parents);
		assert_eq!(sheet.code, ErrorCode::InvalidTarget);
		assert!(sheet.message.contains("send them to window 41740"));
		// A sheet opened on another sheet still blocks the window under both.
		let nested = key_refusal(177, ax::KeyDestination::Other(Some(191)), None, parents);
		assert_eq!(nested.code, ErrorCode::InvalidTarget);
		// A focused window that is not attached can still be replaced in
		// takeover.
		let sibling = key_refusal(41732, ax::KeyDestination::Other(Some(35240)), None, parents);
		assert_eq!(sibling.code, ErrorCode::BackgroundUnavailable);
		assert!(sibling.message.contains("window 35240 still is"));
	}

	#[test]
	fn keys_for_a_window_go_to_the_sheet_focused_on_it() {
		use ax::KeyDestination::{Other, Target, Unreported};
		// A document window 177 with an Open sheet 186 and Go to Folder 191 on
		// that, and another window 35240 of the application.
		let parents = |id| match id {
			191 => Some(186),
			186 => Some(177),
			_ => None,
		};
		let go_to = || Some(191);
		let window_keys = |wid, destination, sheet: fn() -> Option<u32>| {
			sheet_key_target(wid, destination, sheet, None::<fn() -> Option<u32>>, Some(191), parents)
		};
		// Keys for the document or the Open sheet go into the focused Go to
		// Folder sheet.
		assert_eq!(window_keys(177, Other(Some(191)), go_to), Some(191));
		assert_eq!(window_keys(186, Other(Some(191)), go_to), Some(191));
		// A focused child window that is not a sheet, such as a popover, keeps
		// the target, whose keys are refused as before.
		assert_eq!(window_keys(177, Other(Some(191)), || None), None);
		// Keys for the sheet itself, for another window of the application, or
		// that reach the target or an unknown window, stay where they were.
		let unread = || -> Option<u32> { panic!("no sheet is read unless one is attached") };
		assert_eq!(window_keys(191, Target(7), unread), None);
		assert_eq!(window_keys(186, Other(Some(177)), unread), None);
		assert_eq!(window_keys(35240, Other(Some(191)), unread), None);
		assert_eq!(window_keys(177, Other(None), unread), None);
		assert_eq!(window_keys(177, Unreported, unread), None);
		// A control reports the document as its window. Its keys follow into
		// the focused sheet only when it is drawn where the focused element is,
		// as the Go to Folder field is; a control of the Open sheet or of the
		// document under it, or one drawn in no window, keeps the document.
		let control = |drawn: Option<u32>, element_window| {
			sheet_key_target(
				177,
				Other(Some(191)),
				go_to,
				Some(move || drawn),
				element_window,
				parents,
			)
		};
		assert_eq!(control(Some(191), Some(191)), Some(191));
		assert_eq!(control(Some(186), Some(191)), None);
		assert_eq!(control(Some(177), Some(191)), None);
		assert_eq!(control(None, None), None);
	}

	#[test]
	fn keys_for_a_system_panel_go_to_the_process_that_draws_it() {
		use crate::desktop::error::ErrorCode;
		let focus = |window, element, mapped| ax::KeyFocus {
			window:         ax::FocusedWindow::Id(window),
			element_window: Some(element),
			element_mapped: mapped,
		};
		let unread = || -> ax::WindowContent { panic!("focus in the window itself proves the host") };
		let unasked = |_| -> Option<u32> { panic!("no other process is involved") };
		// TextEdit (pid 7581) reports its Open panel 554 as focused; the focused
		// list is in window 556 of openAndSavePanelService (pid 7592), which
		// reports that window focused.
		let open = focus(554, 556, true);
		let drawn = |window| move || ax::WindowContent::Remote { pid: 7592, window };
		assert_eq!(key_process(7581, 554, &open, drawn(556), |_| Some(556)).unwrap(), (7592, 556));
		// Its Go to Folder sheet 561: the path field maps to no window, so the
		// ascent ends at the sheet, and the service draws it in window 559.
		let go_to = focus(561, 561, false);
		assert_eq!(key_process(7581, 561, &go_to, drawn(559), |_| Some(559)).unwrap(), (7592, 559));
		// While the service reports focus in another window, nothing is sent.
		let error = key_process(7581, 554, &open, drawn(556), |_| Some(559))
			.expect_err("keys the service would not take must refuse");
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable);
		assert!(error.message.contains("process 7592"));
		// A window drawn by its own process keeps the keys.
		let own = key_process(7581, 554, &open, || ax::WindowContent::Own, unasked);
		assert_eq!(own.unwrap(), (7581, 554));
		// A focused element in the window itself, or Finder's rename overlay
		// while Finder reports no focused window, never reads the content.
		let element = key_process(7581, 543, &focus(543, 543, true), unread, unasked);
		assert_eq!(element.unwrap(), (7581, 543));
		let rename = ax::KeyFocus {
			window:         ax::FocusedWindow::Unreported,
			element_window: Some(41743),
			element_mapped: true,
		};
		assert_eq!(key_process(7, 41732, &rename, unread, unasked).unwrap(), (7, 41732));
	}

	#[test]
	fn background_keys_for_a_system_panel_stop_once_its_service_focuses_another_window() {
		use crate::desktop::error::ErrorCode;
		let source = source().expect("event source");
		// Keys for TextEdit's Open panel 554 go to openAndSavePanelService
		// (pid 7592), focused in its window 556; after a, another service
		// window becomes key.
		let focused = std::cell::Cell::new(Some(556));
		let guard = || owner_still_focused(7581, 554, (7592, 556), |_| focused.get());
		let mut typed = Vec::new();
		let keys = unicode_keys("ab");
		let result = type_keys(&source, &keys, Duration::ZERO, guard, |event| {
			if matches!(CGEvent::r#type(Some(event)), CGEventType::KeyUp) {
				focused.set(Some(570));
			}
			typed.push(CGEvent::r#type(Some(event)).0);
			Ok(())
		});
		assert_eq!(result.unwrap_err().code, ErrorCode::InputFailed);
		let (down, up) = (CGEventType::KeyDown.0, CGEventType::KeyUp.0);
		assert_eq!(typed, [down, up]);
		// Keys the window's own process takes need no such check.
		let unasked = |_| -> Option<u32> { panic!("no other process is involved") };
		assert!(owner_still_focused(7581, 543, (7581, 543), unasked).is_ok());
	}

	#[test]
	fn pointer_input_for_a_system_panel_goes_to_the_window_that_draws_it() {
		use crate::desktop::error::ErrorCode;
		// Clicks for TextEdit's Save sheet 1362 go to openAndSavePanelService
		// (pid 16472) stamped with its window 1363, which it reports focused.
		let drawn = ax::WindowContent::Remote { pid: 16472, window: 1363 };
		assert_eq!(input_owner(16467, 1362, drawn, |_| Some(1363)).unwrap(), (16472, 1363));
		let error = input_owner(16467, 1362, drawn, |_| None)
			.expect_err("a click the service would not take must refuse before anything is sent");
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable);
		let unasked = |_| -> Option<u32> { panic!("no other process is involved") };
		assert_eq!(input_owner(16467, 1337, ax::WindowContent::Own, unasked).unwrap(), (16467, 1337));
	}

	#[test]
	fn shortcut_into_an_application_that_stops_answering_fails() {
		let window = DesktopWindow {
			id:      "42".to_string(),
			title:   "visitor-form.txt".to_string(),
			app:     "TextEdit".to_string(),
			pid:     Some(7),
			x:       0,
			y:       0,
			width:   300,
			height:  200,
			focused: false,
		};
		let save = [KeyName::Meta, KeyName::Char('s')];
		let error = confirm_shortcut_answered(&window, &save, || Ok(true))
			.expect_err("a hung application must not report the shortcut as done");
		assert_eq!(error.code, crate::desktop::error::ErrorCode::InputFailed);
		assert!(
			error
				.message
				.contains("whether the shortcut took effect is unknown")
		);
		assert!(confirm_shortcut_answered(&window, &save, || Ok(false)).is_ok());
		let unchecked =
			|| -> CoreResult<bool> { panic!("a chord without a modifier is not checked") };
		assert!(confirm_shortcut_answered(&window, &[KeyName::Enter], unchecked).is_ok());
	}

	#[test]
	fn a_refused_first_letter_notes_no_key_down_though_its_release_goes_out() {
		let source = source().expect("Quartz event source");
		let chord = [KeyPress { name: KeyName::Shift, code: 56 }, KeyPress {
			name: KeyName::Char('r'),
			code: 15,
		}];
		// The user typed before the letter's press: its guard refuses it, and
		// cleanup releases Shift and the attempted letter unguarded.
		let posted = Cell::new(false);
		let mut events = Vec::new();
		let result = press_chord(&source, &chord, KEY_GAP, |event| {
			let refuse = || -> CoreResult<()> {
				if matches!(CGEvent::r#type(Some(event)), CGEventType::KeyDown) {
					Err(DesktopError::user_intervened("the user typed"))
				} else {
					Ok(())
				}
			};
			post_guarded(event, refuse, |event| {
				note_key_down(&posted, event, |event| {
					events.push(CGEvent::r#type(Some(event)).0);
					Ok(())
				})
			})
		});
		assert!(result.is_err());
		assert!(events.contains(&CGEventType::KeyUp.0), "{events:?}");
		assert!(!events.contains(&CGEventType::KeyDown.0), "{events:?}");
		assert!(!posted.get(), "a release or modifier marked the popup");
		// A key-down whose own post fails (a front-window check inside it) is
		// not noted either; one that went out is.
		let down = |code| CGEvent::new_keyboard_event(Some(&source), code, true).expect("key-down");
		let failed = note_key_down(&posted, &down(15), |_| Err(DesktopError::input_failed("moved")));
		assert!(failed.is_err() && !posted.get());
		note_key_down(&posted, &down(15), |_| Ok(())).unwrap();
		assert!(posted.get());
	}

	#[test]
	fn interrupted_chord_releases_every_attempted_key() {
		let source = source().expect("Quartz event source");
		let mut events = Vec::new();
		let result = press_chord(
			&source,
			&ansi_keys(&[KeyName::Ctrl, KeyName::Enter]).unwrap(),
			KEY_GAP,
			|event| {
				let kind = CGEvent::r#type(Some(event));
				let code =
					CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode);
				events.push((
					kind.0,
					code,
					CGEvent::flags(Some(event)).contains(CGEventFlags::MaskControl),
				));
				if matches!(kind, CGEventType::KeyDown) && code == 36 {
					Err(DesktopError::input_failed("focus changed"))
				} else {
					Ok(())
				}
			},
		);
		assert!(result.is_err());
		// Quartz expresses modifier transitions as FlagsChanged; the final
		// cleared flag proves Ctrl is released even when Enter's press fails.
		assert_eq!(events, vec![
			(CGEventType::FlagsChanged.0, 59, true),
			(CGEventType::KeyDown.0, 36, true),
			(CGEventType::KeyUp.0, 36, true),
			(CGEventType::FlagsChanged.0, 59, false),
		]);
	}

	#[test]
	fn a_chord_waits_its_gap_after_every_release() {
		// iPhone Mirroring samples HID report state: a release and the next
		// transition inside one interval merge, so a press of a right after
		// this chord's a goes up would be lost.
		let source = source().expect("Quartz event source");
		let gap = Duration::from_millis(30);
		let mut posted = Vec::new();
		let chord = [KeyPress { name: KeyName::Shift, code: 56 }, KeyPress {
			name: KeyName::Char('a'),
			code: 0,
		}];
		press_chord(&source, &chord, gap, |_| {
			posted.push(Instant::now());
			Ok(())
		})
		.unwrap();
		let returned = Instant::now();
		assert_eq!(posted.len(), 4);
		for &[earlier, later] in posted.array_windows() {
			assert!(later.duration_since(earlier) >= gap);
		}
		assert!(returned.duration_since(posted[3]) >= gap);
	}

	#[test]
	fn failed_modifier_press_leaves_no_flag_on_cleanup_releases() {
		let source = source().expect("Quartz event source");
		let mut events = Vec::new();
		let result = press_chord(
			&source,
			&ansi_keys(&[KeyName::Ctrl, KeyName::Shift, KeyName::Enter]).unwrap(),
			KEY_GAP,
			|event| {
				let kind = CGEvent::r#type(Some(event));
				let code =
					CGEvent::integer_value_field(Some(event), CGEventField::KeyboardEventKeycode);
				let flags = CGEvent::flags(Some(event));
				let shift = flags.contains(CGEventFlags::MaskShift);
				events.push((kind.0, code, flags.contains(CGEventFlags::MaskControl), shift));
				if code == 56 && shift {
					Err(DesktopError::input_failed("focus changed"))
				} else {
					Ok(())
				}
			},
		);
		assert!(result.is_err());
		// Shift's failed press is released first, so no later release still
		// carries its flag.
		assert_eq!(events, vec![
			(CGEventType::FlagsChanged.0, 59, true, false),
			(CGEventType::FlagsChanged.0, 56, true, true),
			(CGEventType::FlagsChanged.0, 56, true, false),
			(CGEventType::FlagsChanged.0, 59, false, false),
		]);
	}

	#[test]
	fn takeover_requires_exact_hit_test_ownership() {
		let owner = |pid, window| ax::PointOwner { pid, window };
		assert!(!covers(&owner(7, Some(42)), 7, 42));
		assert!(covers(&owner(7, Some(43)), 7, 42));
		assert!(covers(&owner(7, None), 7, 42));
		assert!(covers(&owner(8, Some(42)), 7, 42));
		assert!(covers(&owner(8, None), 7, 42));
	}

	#[test]
	fn a_takeover_point_on_an_attached_suggestion_list_names_the_background_route() {
		// Safari's autofill list, window 62, hangs off its page window 46.
		let parents = |wid| (wid == 62).then_some(46);
		assert_eq!(
			unowned_point(7, Some(62), 7, 46, parents),
			"takeover point is on window 62, which is attached to window 46; no input was sent: a \
			 click without takeover reaches it in the background"
		);
		let unowned = "takeover point has no identifiable native window; no input was sent";
		// Another process's window, one attached elsewhere, or nothing listed.
		assert_eq!(unowned_point(8, Some(62), 7, 46, parents), unowned);
		assert_eq!(unowned_point(7, Some(62), 7, 50, parents), unowned);
		assert_eq!(unowned_point(7, None, 7, 46, parents), unowned);
	}

	#[test]
	fn scroll_primer_starts_inside_the_target_window() {
		let window = DesktopWindow {
			id:      "42".to_string(),
			title:   String::new(),
			app:     String::new(),
			pid:     Some(7),
			x:       100,
			y:       50,
			width:   300,
			height:  200,
			focused: false,
		};
		let scroll = |x| PointerEvent::Scroll { x, y: 80.0, dx: 0.0, dy: -30.0 };
		for x in [100.0, 101.0, 249.0, 250.0, 398.0, 399.0] {
			let [Some((start, _)), Some((end, _))] = event_points(&window, &scroll(x)) else {
				panic!("a scroll at {x} must hit-test its primer start and its point");
			};
			assert_eq!(end, x);
			assert!((100.0..400.0).contains(&start), "primer for {x} starts outside at {start}");
			assert_eq!((start - x).abs(), PRIMER_OFFSETS[0]);
		}
	}

	fn background_window(app: &str) -> DesktopWindow {
		DesktopWindow {
			id:      "42".to_string(),
			title:   String::new(),
			app:     app.to_string(),
			pid:     Some(7),
			x:       0,
			y:       0,
			width:   300,
			height:  200,
			focused: false,
		}
	}

	/// The pointer gestures a background target used to be refused: drags,
	/// holds, modified clicks and right-clicks press a button; scrolls and moves
	/// do not.
	fn gestures() -> (Vec<PointerEvent>, Vec<PointerEvent>) {
		let meta = Modifiers { meta: true, ..Modifiers::default() };
		let shift = Modifiers { shift: true, ..Modifiers::default() };
		let click =
			|button, modifiers| PointerEvent::Click { x: 10.0, y: 10.0, button, count: 1, modifiers };
		let presses = vec![
			PointerEvent::Drag {
				path:      vec![(10.0, 10.0), (90.0, 40.0)],
				button:    MouseButton::Left,
				modifiers: meta,
				keys:      vec![KeyName::Space],
			},
			PointerEvent::Hold {
				x:        10.0,
				y:        10.0,
				button:   MouseButton::Left,
				keys:     Vec::new(),
				duration: Duration::from_secs(1),
			},
			click(MouseButton::Left, meta),
			click(MouseButton::Left, shift),
			click(MouseButton::Right, Modifiers::default()),
			click(MouseButton::Left, Modifiers::default()),
		];
		let others = vec![
			PointerEvent::Scroll { x: 10.0, y: 10.0, dx: 0.0, dy: -40.0 },
			PointerEvent::Scroll { x: 10.0, y: 10.0, dx: -40.0, dy: 0.0 },
			PointerEvent::Move { x: 10.0, y: 10.0 },
		];
		(presses, others)
	}

	#[test]
	fn background_guard_refuses_only_presses_into_a_tk_that_reads_the_hardware_pointer() {
		let window = background_window("Python");
		let (presses, others) = gestures();
		let refused: Vec<_> = presses
			.iter()
			.chain(&others)
			.filter(|event| refuse_pointer(&window, event, || false, || false).is_err())
			.collect();
		assert!(refused.is_empty(), "refused outside Tk: {refused:#?}");
		// Tk 9 places every press at the user's pointer, wherever the event says.
		for event in &presses {
			let refused =
				refuse_pointer(&window, event, || false, || true).expect_err("press into Tk 9");
			assert_eq!(refused.code.as_str(), "BackgroundUnavailable");
		}
		for event in &others {
			assert!(
				refuse_pointer(&window, event, || false, || true).is_ok(),
				"{event:?} was refused"
			);
		}
	}

	#[test]
	fn screen_sharing_refuses_pointer_gestures_that_hold_keys() {
		// Screen Sharing relays only physical key transitions, so the keys and
		// modifier flags of a background gesture would not reach the remote host.
		let window = background_window("Screen Sharing");
		let meta = Modifiers { meta: true, ..Modifiers::default() };
		let drag = |modifiers, keys| PointerEvent::Drag {
			path: vec![(10.0, 10.0), (90.0, 40.0)],
			button: MouseButton::Left,
			modifiers,
			keys,
		};
		let hold = |keys| PointerEvent::Hold {
			x: 10.0,
			y: 10.0,
			button: MouseButton::Left,
			keys,
			duration: Duration::from_secs(1),
		};
		let click = |modifiers| PointerEvent::Click {
			x: 10.0,
			y: 10.0,
			button: MouseButton::Left,
			count: 1,
			modifiers,
		};
		for event in [
			drag(Modifiers::default(), vec![KeyName::Space]),
			drag(meta, Vec::new()),
			hold(vec![KeyName::Shift]),
			click(meta),
		] {
			let refused = refuse_pointer(&window, &event, || true, || false)
				.expect_err("keys into Screen Sharing");
			assert_eq!(refused.code.as_str(), "BackgroundUnavailable", "{event:?}");
			assert!(refuse_pointer(&window, &event, || false, || false).is_ok(), "{event:?}");
		}
		for event in [
			drag(Modifiers::default(), Vec::new()),
			hold(Vec::new()),
			click(Modifiers::default()),
			PointerEvent::Scroll { x: 10.0, y: 10.0, dx: 0.0, dy: -40.0 },
		] {
			assert!(refuse_pointer(&window, &event, || true, || false).is_ok(), "{event:?}");
		}
	}

	#[test]
	fn a_hold_that_can_open_a_context_menu_is_refused_before_anything_is_sent() {
		// The menu would hold the user's keyboard until the button is released.
		let window = background_window("Google Chrome");
		let hold = |button, keys| PointerEvent::Hold {
			x: 10.0,
			y: 10.0,
			button,
			keys,
			duration: Duration::from_secs(100),
		};
		let verdict = |event: &PointerEvent| {
			refuse_pointer(&window, event, || false, || false).map_err(|error| error.code.as_str())
		};
		assert_eq!(verdict(&hold(MouseButton::Right, Vec::new())), Err("BackgroundUnavailable"));
		assert_eq!(
			verdict(&hold(MouseButton::Left, vec![KeyName::Ctrl])),
			Err("BackgroundUnavailable")
		);
		assert_eq!(verdict(&hold(MouseButton::Left, Vec::new())), Ok(()));
		assert_eq!(verdict(&hold(MouseButton::Left, vec![KeyName::Shift])), Ok(()));
		assert_eq!(verdict(&hold(MouseButton::Middle, vec![KeyName::Ctrl])), Ok(()));
		let drag = |button, modifiers| PointerEvent::Drag {
			path: vec![(10.0, 10.0); 500],
			button,
			modifiers,
			keys: Vec::new(),
		};
		assert_eq!(
			verdict(&drag(MouseButton::Right, Modifiers::default())),
			Err("BackgroundUnavailable")
		);
		assert_eq!(
			verdict(&drag(MouseButton::Left, Modifiers { ctrl: true, ..Modifiers::default() })),
			Err("BackgroundUnavailable")
		);
		assert_eq!(verdict(&drag(MouseButton::Left, Modifiers::default())), Ok(()));
		// A right-click ends at once, so its menu is closed instead.
		let right_click = PointerEvent::Click {
			x:         10.0,
			y:         10.0,
			button:    MouseButton::Right,
			count:     1,
			modifiers: Modifiers::default(),
		};
		assert_eq!(verdict(&right_click), Ok(()));
	}

	#[test]
	fn repeated_clicks_that_can_open_a_context_menu_are_refused_before_anything_is_sent() {
		// The menu the first click opens would hold the user's keyboard while
		// the later clicks wait their gaps.
		let window = background_window("Google Chrome");
		let click = |button, count, ctrl| PointerEvent::Click {
			x: 10.0,
			y: 10.0,
			button,
			count,
			modifiers: Modifiers { ctrl, ..Modifiers::default() },
		};
		let verdict = |event: &PointerEvent| {
			refuse_pointer(&window, event, || false, || false).map_err(|error| error.code.as_str())
		};
		assert_eq!(verdict(&click(MouseButton::Right, 2, false)), Err("BackgroundUnavailable"));
		assert_eq!(verdict(&click(MouseButton::Left, 50, true)), Err("BackgroundUnavailable"));
		assert_eq!(verdict(&click(MouseButton::Right, 1, false)), Ok(()));
		assert_eq!(verdict(&click(MouseButton::Left, 1, true)), Ok(()));
		assert_eq!(verdict(&click(MouseButton::Left, 3, false)), Ok(()));
		assert_eq!(verdict(&click(MouseButton::Middle, 2, true)), Ok(()));
	}

	#[test]
	fn held_keys_without_a_key_code_refuse_before_the_target_is_prepared() {
		// `parse_keys` accepts "é", which has no macOS key code; the press
		// preparation would already have made the target's window key.
		let window = background_window("Google Chrome");
		let verdict = |event: &PointerEvent| {
			refuse_pointer(&window, event, || false, || false).map_err(|error| error.code.as_str())
		};
		let drag = |keys| PointerEvent::Drag {
			path: vec![(10.0, 10.0), (90.0, 40.0)],
			button: MouseButton::Left,
			modifiers: Modifiers::default(),
			keys,
		};
		let hold = |keys| PointerEvent::Hold {
			x: 10.0,
			y: 10.0,
			button: MouseButton::Left,
			keys,
			duration: Duration::from_secs(1),
		};
		assert_eq!(verdict(&drag(vec![KeyName::Char('é')])), Err("InvalidKey"));
		assert_eq!(verdict(&hold(vec![KeyName::Shift, KeyName::Char('é')])), Err("InvalidKey"));
		assert_eq!(verdict(&drag(vec![KeyName::Shift])), Ok(()));
		assert_eq!(verdict(&hold(vec![KeyName::Char('a')])), Ok(()));
	}

	#[test]
	fn background_pointer_events_carry_the_time_they_are_routed() {
		// A page times a held press from its events' timestamps; Quartz leaves
		// them at 0, which made a 1 s background hold measure 0 ms.
		let source = source().expect("event source");
		let window = background_window("Electron");
		let event = mouse_event(
			&source,
			CGEventType::LeftMouseDown,
			CGPoint::new(10.0, 10.0),
			CGMouseButton::Left,
		)
		.expect("press");
		let before = control::uptime_ns();
		route_window_pointer(7, 42, &window, &event, 10.0, 10.0, 1, 0).expect("route");
		// SAFETY: `event` is a live CGEvent.
		let stamped =
			unsafe { get_event_timestamp(std::ptr::from_ref::<CGEvent>(&event).cast_mut()) };
		let after = control::uptime_ns();
		assert!((before..=after).contains(&stamped), "{before} <= {stamped} <= {after}");
	}

	#[test]
	fn presses_sent_outside_a_window_stay_off_its_resize_edge() {
		// On the resize edge, macOS 27 resizes the window or replays the press.
		type GetWindowLocation = unsafe extern "C" fn(*mut CGEvent) -> CGPoint;
		let window_location: GetWindowLocation =
			super::super::route::symbol(c"CGEventGetWindowLocation").expect("window location getter");
		let stamp = |event: &CGEvent| {
			// SAFETY: `event` is a live CGEvent.
			unsafe { window_location(std::ptr::from_ref::<CGEvent>(event).cast_mut()) }
		};
		let source = source().expect("event source");
		let window = background_window("Electron");
		let activating = [(CGEventType::LeftMouseDown, 1), (CGEventType::LeftMouseUp, 2)].map(
			|(event_type, number)| {
				let event = activating_press(&source, 42, &window, 0, event_type, number);
				stamp(&event.expect("activating press"))
			},
		);
		assert!(activating.iter().all(|at| at.x < -100.0 && at.y < -100.0), "{activating:?}");
		let presses = std::cell::RefCell::new(Vec::new());
		background_left_click(
			&source,
			7,
			42,
			&window,
			(10.0, 10.0, 1),
			CGEventFlags::empty(),
			|_| Ok(()),
			|_, event: &CGEvent| {
				if CGEvent::r#type(Some(event)) != CGEventType::MouseMoved {
					presses.borrow_mut().push(stamp(event));
				}
				Ok(())
			},
		)
		.expect("click");
		let target = window_local(&window, 10.0, 10.0);
		assert_eq!(*presses.borrow(), [activating[0], activating[1], target, target]);
	}

	#[test]
	fn background_left_clicks_carry_the_time_they_are_posted() {
		// A Chromium page whose click handler calls `history.pushState` lost its
		// renderer to a click dated in the first second after boot.
		let source = source().expect("event source");
		let window = background_window("Electron");
		let stamps = std::cell::RefCell::new(Vec::new());
		let before = control::uptime_ns();
		background_left_click(
			&source,
			7,
			42,
			&window,
			(10.0, 10.0, 2),
			CGEventFlags::empty(),
			|_| Ok(()),
			|_, event: &CGEvent| {
				// SAFETY: `event` is a live CGEvent.
				let stamp =
					unsafe { get_event_timestamp(std::ptr::from_ref::<CGEvent>(event).cast_mut()) };
				stamps.borrow_mut().push(stamp);
				Ok(())
			},
		)
		.expect("click");
		let after = control::uptime_ns();
		let stamps = stamps.into_inner();
		// The hover, the off-screen press and release, and two presses.
		assert_eq!(stamps.len(), 7);
		assert!(stamps.is_sorted(), "{stamps:?}");
		for stamp in stamps {
			assert!((before..=after).contains(&stamp), "{before} <= {stamp} <= {after}");
		}
	}

	#[test]
	fn secondary_presses_are_the_gestures_that_can_open_a_context_menu() {
		let ctrl = Modifiers { ctrl: true, ..Modifiers::default() };
		let click =
			|button, modifiers| PointerEvent::Click { x: 1.0, y: 1.0, button, count: 1, modifiers };
		let drag = |button, modifiers, keys| PointerEvent::Drag {
			path: vec![(1.0, 1.0), (9.0, 9.0)],
			button,
			modifiers,
			keys,
		};
		let hold = |button, keys| PointerEvent::Hold {
			x: 1.0,
			y: 1.0,
			button,
			keys,
			duration: Duration::from_secs(1),
		};
		for event in [
			click(MouseButton::Right, Modifiers::default()),
			click(MouseButton::Left, ctrl),
			drag(MouseButton::Right, Modifiers::default(), Vec::new()),
			drag(MouseButton::Left, ctrl, Vec::new()),
			drag(MouseButton::Left, Modifiers::default(), vec![KeyName::Ctrl]),
			hold(MouseButton::Right, Vec::new()),
			hold(MouseButton::Left, vec![KeyName::Ctrl]),
		] {
			assert!(may_open_context_menu(&event), "{event:?}");
		}
		for event in [
			click(MouseButton::Left, Modifiers { meta: true, ..Modifiers::default() }),
			click(MouseButton::Middle, ctrl),
			drag(MouseButton::Left, Modifiers::default(), vec![KeyName::Space]),
			hold(MouseButton::Left, Vec::new()),
			PointerEvent::Scroll { x: 1.0, y: 1.0, dx: 0.0, dy: 5.0 },
			PointerEvent::Move { x: 1.0, y: 1.0 },
		] {
			assert!(!may_open_context_menu(&event), "{event:?}");
		}
	}

	#[test]
	fn left_clicks_holds_and_drags_press_where_a_control_could_open_its_menu() {
		let drag = |button| PointerEvent::Drag {
			path: vec![(3.0, 4.0), (9.0, 9.0)],
			button,
			modifiers: Modifiers::default(),
			keys: Vec::new(),
		};
		let hold = |button| PointerEvent::Hold {
			x: 5.0,
			y: 6.0,
			button,
			keys: Vec::new(),
			duration: Duration::from_secs(1),
		};
		let click = |button| PointerEvent::Click {
			x: 1.0,
			y: 2.0,
			button,
			count: 1,
			modifiers: Modifiers::default(),
		};
		assert_eq!(left_press(&click(MouseButton::Left)), Some((1.0, 2.0)));
		// A hold or drag that starts on a popup opens its menu as a click does.
		assert_eq!(left_press(&hold(MouseButton::Left)), Some((5.0, 6.0)));
		assert_eq!(left_press(&drag(MouseButton::Left)), Some((3.0, 4.0)));
		for event in [
			click(MouseButton::Right),
			hold(MouseButton::Middle),
			drag(MouseButton::Right),
			PointerEvent::Scroll { x: 1.0, y: 1.0, dx: 0.0, dy: 5.0 },
			PointerEvent::Move { x: 1.0, y: 1.0 },
		] {
			assert_eq!(left_press(&event), None, "{event:?}");
		}
	}

	#[test]
	fn a_hold_drag_or_multi_click_on_a_menu_control_refuses_before_it_is_posted() {
		let window = background_window("TextEdit");
		let left = |count| PointerEvent::Click {
			x: 1.0,
			y: 2.0,
			button: MouseButton::Left,
			count,
			modifiers: Modifiers::default(),
		};
		let hold = PointerEvent::Hold {
			x:        5.0,
			y:        6.0,
			button:   MouseButton::Left,
			keys:     Vec::new(),
			duration: Duration::from_secs(100),
		};
		let drag = PointerEvent::Drag {
			path:      vec![(3.0, 4.0), (9.0, 9.0)],
			button:    MouseButton::Left,
			modifiers: Modifiers::default(),
			keys:      Vec::new(),
		};
		// The popup's menu would take the user's keyboard from the first press
		// until the whole gesture ends.
		for event in [hold.clone(), drag.clone(), left(2)] {
			let error = menu_watch(&window, &event, true, false, || true).expect_err("refused");
			assert_eq!(error.code.as_str(), "BackgroundUnavailable", "{event:?}");
			assert!(
				error
					.message
					.contains("with the item's path as the menu option"),
				"{}",
				error.message
			);
		}
		// One click opens the menu and waits for it, as does one with a path.
		assert_eq!(
			menu_watch(&window, &left(1), true, false, || true).expect("click"),
			Some(ax::open_menu::CONTROL_MENU_TIMEOUT)
		);
		assert_eq!(
			menu_watch(&window, &left(1), true, true, || false).expect("click"),
			Some(ax::open_menu::CONTROL_MENU_TIMEOUT)
		);
		// Elsewhere the gestures run, watching for no menu.
		for event in [hold, drag, left(2)] {
			assert_eq!(
				menu_watch(&window, &event, true, false, || false).expect("off a control"),
				None
			);
		}
		let right = PointerEvent::Click {
			x:         1.0,
			y:         2.0,
			button:    MouseButton::Right,
			count:     1,
			modifiers: Modifiers::default(),
		};
		assert_eq!(
			menu_watch(&window, &right, true, false, || panic!("a secondary press is not hit-tested"))
				.expect("right-click"),
			Some(ax::open_menu::CONTEXT_MENU_TIMEOUT)
		);
		// A frontmost app's context menu stays open for the next call, as the
		// user's would, unless the click names an item to choose.
		let unasked = || panic!("a secondary press is not hit-tested");
		assert_eq!(menu_watch(&window, &right, false, false, unasked).expect("front"), None);
		assert_eq!(
			menu_watch(&window, &right, false, true, unasked).expect("front with menu"),
			Some(ax::open_menu::CONTEXT_MENU_TIMEOUT)
		);
	}

	#[test]
	fn a_background_key_that_opens_a_menu_closes_it_and_fails_listing_its_items() {
		use ax::open_menu::Settled;
		let window = background_window("Fixture");
		let pressed = std::cell::Cell::new(0);
		let settled = std::cell::Cell::new(false);
		let error = key_menu_guarded(
			&window,
			&[KeyName::Down],
			|| true,
			|| Some("AXPopUpButton".to_string()),
			|| Some(vec![7]),
			|| {
				pressed.set(pressed.get() + 1);
				Ok(())
			},
			|before| {
				assert_eq!(before, [7]);
				settled.set(true);
				Ok(Settled::Unchosen {
					refusal: None,
					items:   "\"Alpha\", \"Beta\"".to_string(),
					closed:  true,
				})
			},
		)
		.expect_err("the menu was closed");
		assert_eq!((pressed.get(), settled.get()), (1, true));
		// The key was delivered, so it is a partial delivery, never one a
		// takeover rerun would repeat.
		assert_eq!(error.code.as_str(), "InputFailed");
		assert!(
			error.message.starts_with(
				"the key press down reached window 42 (Fixture) and opened a menu, which takes the \
				 keyboard from the user's app, so it was closed with nothing chosen"
			),
			"{}",
			error.message
		);
		assert!(
			error
				.message
				.contains("press or click the control instead of sending keys")
		);
		assert!(error.message.ends_with("Items: \"Alpha\", \"Beta\"."), "{}", error.message);
		// A menu Escape could not close fails whatever the keys returned.
		let error = key_menu_guarded(
			&window,
			&[KeyName::Alt, KeyName::Up],
			|| true,
			|| Some("AXMenuButton".to_string()),
			|| Some(Vec::new()),
			|| Err(DesktopError::cancelled("cancelled")),
			|_| Ok(Settled::Unchosen { refusal: None, items: String::new(), closed: false }),
		)
		.expect_err("left open");
		assert!(
			error
				.message
				.starts_with("the key press alt+up reached window 42"),
			"{}",
			error.message
		);
		assert!(error.message.contains("that is still open"), "{}", error.message);
	}

	#[test]
	fn a_menu_key_lists_no_menus_off_a_menu_control_or_with_its_app_in_front() {
		let window = background_window("Fixture");
		// The focused element opens no menu, or the user's app is not in front.
		for (background, focused) in [(true, Some("AXTextField")), (false, Some("AXPopUpButton"))] {
			let role = || {
				assert!(background, "the role is read only behind the user's app");
				focused.map(str::to_string)
			};
			key_menu_guarded(
				&window,
				&[KeyName::Space],
				|| background,
				role,
				|| panic!("no menu listing"),
				|| Ok(()),
				|_| panic!("nothing to settle"),
			)
			.expect("posted");
		}
	}

	#[test]
	fn an_unreadable_focused_role_watches_down_but_leaves_letters_unwatched() {
		let window = background_window("Fixture");
		let pressed = std::cell::Cell::new(0);
		let settled = std::cell::Cell::new(false);
		key_menu_guarded(
			&window,
			&[KeyName::Down],
			|| true,
			|| None,
			|| Some(Vec::new()),
			|| {
				pressed.set(pressed.get() + 1);
				Ok(())
			},
			|_| {
				settled.set(true);
				Ok(ax::open_menu::Settled::NoMenu)
			},
		)
		.expect("posted and watched");
		assert_eq!((pressed.get(), settled.get()), (1, true));
		key_menu_guarded(
			&window,
			&[KeyName::Char('a')],
			|| panic!("letters do not check the front application"),
			|| panic!("letters do not read the focused role"),
			|| panic!("letters do not list menus"),
			|| {
				pressed.set(pressed.get() + 1);
				Ok(())
			},
			|_| panic!("letters do not settle menus"),
		)
		.expect("letter posted");
		assert_eq!(pressed.get(), 2);
	}

	#[test]
	fn a_background_hold_of_a_menu_key_on_a_menu_control_is_refused_before_anything_is_sent() {
		let window = background_window("Fixture");
		let error = refuse_key_menu_hold(
			&window,
			&[KeyName::Space],
			|| true,
			|| Some("AXPopUpButton".to_string()),
		)
		.expect_err("refused");
		assert_eq!(error.code.as_str(), "BackgroundUnavailable");
		assert!(error.message.contains("holding space"), "{}", error.message);
		assert!(error.message.contains("nothing was sent"), "{}", error.message);
		// Off a menu control, with the user's app behind the target, or for a
		// key that opens no menu, the hold goes ahead.
		for (keys, background, role) in [
			(vec![KeyName::Down], true, Some("AXTextField")),
			(vec![KeyName::Down], false, Some("AXMenuButton")),
			(vec![KeyName::Shift], true, Some("AXPopUpButton")),
		] {
			refuse_key_menu_hold(
				&window,
				&keys,
				|| background,
				|| {
					assert!(background, "the role is read only behind the user's app");
					role.map(str::to_string)
				},
			)
			.expect("held");
		}
	}

	#[test]
	fn a_menu_key_on_a_control_that_opens_nothing_succeeds_and_an_unlisted_one_sends_nothing() {
		use ax::open_menu::Settled;
		let window = background_window("Fixture");
		for key in [KeyName::Space, KeyName::Up, KeyName::Down, KeyName::Char(' ')] {
			key_menu_guarded(
				&window,
				&[key],
				|| true,
				|| Some("AXPopUpButton".to_string()),
				|| Some(Vec::new()),
				|| Ok(()),
				|_| Ok(Settled::NoMenu),
			)
			.expect("no menu opened");
		}
		let error = key_menu_guarded(
			&window,
			&[KeyName::Down],
			|| true,
			|| Some("AXPopUpButton".to_string()),
			|| None,
			|| panic!("nothing is sent when its menu could not be closed"),
			|_| panic!("nothing to settle"),
		)
		.expect_err("refused");
		assert_eq!(error.code.as_str(), "BackgroundUnavailable");
		assert!(error.message.ends_with("nothing was sent"), "{}", error.message);
	}

	#[test]
	fn held_keys_need_the_proof_typing_needs_whatever_the_button() {
		let ready =
			|button, holds_keys, in_overlay, conflict: Option<KeyboardConflict>, proven: bool| {
				let steps = std::cell::RefCell::new(Vec::new());
				let result = ready_press(
					42,
					button,
					holds_keys,
					in_overlay,
					|| conflict,
					|in_overlay| {
						steps
							.borrow_mut()
							.push(format!("make key, overlay {in_overlay}"));
						Ok(true)
					},
					|| {
						steps.borrow_mut().push("await key".to_string());
						Ok(())
					},
					|seen| {
						steps.borrow_mut().push(format!("prove keys {seen:?}"));
						proven.ok_or_else(|| {
							DesktopError::invalid_target("a sheet attached to window 42 has focus")
						})
					},
					|| Ok(()),
				);
				(
					result
						.map(|proof| proof.is_some())
						.map_err(|error| error.code.as_str()),
					steps.into_inner(),
				)
			};
		let made = "make key, overlay false".to_string();
		// A right or middle press without keys needs no key window.
		assert_eq!(ready(MouseButton::Right, false, false, None, false), (Ok(false), Vec::new()));
		// A left press waits for the window to become key.
		assert_eq!(
			ready(MouseButton::Left, false, false, None, false),
			(Ok(false), vec![made.clone(), "await key".to_string()])
		);
		// In a sheet or popover holding the focus, only the activation goes out,
		// and a popover never becomes the focused window to wait for.
		assert_eq!(
			ready(MouseButton::Left, false, true, None, false),
			(Ok(false), vec!["make key, overlay true".to_string()])
		);
		for button in [MouseButton::Left, MouseButton::Right, MouseButton::Middle] {
			// Held keys go only with the proof typing needs, even into an app
			// whose window list shows no other window: a focused sheet is left
			// out of that list and would take them.
			assert_eq!(
				ready(button, true, false, None, false),
				(Err("InvalidTarget"), vec![made.clone(), "prove keys None".to_string()])
			);
			let siblings = Some(KeyboardConflict::Siblings(1));
			assert_eq!(
				ready(button, true, false, siblings, true),
				(Ok(true), vec![made.clone(), "prove keys Some(Siblings(1))".to_string()])
			);
			assert_eq!(
				ready(button, true, false, Some(KeyboardConflict::Unmapped), true),
				(Err("BackgroundUnavailable"), Vec::new())
			);
		}
	}

	#[test]
	fn a_held_press_stops_when_its_app_comes_to_the_front_during_preparation() {
		let ready = |prepared: bool| {
			let steps = std::cell::RefCell::new(Vec::new());
			let result = ready_press(
				42,
				MouseButton::Left,
				false,
				false,
				|| None,
				|_| Ok(prepared),
				|| {
					steps.borrow_mut().push("await key");
					Ok(())
				},
				|_| -> CoreResult<()> { panic!("no keys are held") },
				|| {
					steps.borrow_mut().push("still behind");
					Err(DesktopError::background_unavailable("came to the front"))
				},
			);
			(result.map(|_| ()).map_err(|error| error.code.as_str()), steps.into_inner())
		};
		// The user can bring the target forward while it becomes key; the press
		// would then switch the key window of the app they type into.
		assert_eq!(ready(true), (Err("BackgroundUnavailable"), vec!["await key", "still behind"]));
		// The target already was the frontmost key window: nothing to re-check.
		assert_eq!(ready(false), (Ok(()), vec!["await key"]));
	}

	#[test]
	fn a_held_key_refused_after_an_earlier_one_went_out_reports_partial_input() {
		let source = source().expect("event source");
		let downs = std::cell::Cell::new(0);
		let post = |_: Posted, _, event: &CGEvent| {
			if CGEvent::r#type(Some(event)).0 == CGEventType::KeyDown.0 {
				downs.update(|v| v + 1);
			}
			Ok(())
		};
		// The user brings the target forward after Space went down.
		let refused = || {
			(downs.get() == 0).ok_or_else(|| {
				DesktopError::background_unavailable(
					"window 42 of TextEdit: it came to the front during background input; nothing was \
					 sent",
				)
			})
		};
		let guarded = guarded_keys(&post, &refused);
		let window = background_window("TextEdit");
		let result = background_hold(
			&source,
			7,
			42,
			&window,
			CGPoint::new(10.0, 10.0),
			MouseButton::Left,
			&[KeyName::Space, KeyName::Tab],
			Duration::from_millis(1),
			&guarded,
		);
		assert_eq!(downs.get(), 1);
		let error = result.expect_err("refused");
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(error.message.contains("may already have landed"), "{}", error.message);
	}

	#[test]
	fn a_held_key_is_pressed_only_while_its_check_passes() {
		let source = source().expect("event source");
		let posted = std::cell::RefCell::new(Vec::new());
		let post = |posted_as: Posted, _, event: &CGEvent| {
			posted
				.borrow_mut()
				.push((posted_as, CGEvent::r#type(Some(event)).0));
			Ok(())
		};
		// The user moved focus to a sheet after the gesture was readied.
		let refused = || Err(DesktopError::background_unavailable("focus moved to window 43"));
		let guarded = guarded_keys(&post, &refused);
		let window = background_window("TextEdit");
		let result = background_hold(
			&source,
			7,
			42,
			&window,
			CGPoint::new(10.0, 10.0),
			MouseButton::Left,
			&[KeyName::Space],
			Duration::from_millis(1),
			&guarded,
		);
		assert_eq!(result.expect_err("refused").code.as_str(), "BackgroundUnavailable");
		// Neither the key nor the press went out.
		assert!(
			posted
				.borrow()
				.iter()
				.all(|&(as_, kind)| as_ == Posted::Key && kind != CGEventType::KeyDown.0),
			"{:?}",
			posted.borrow()
		);
	}

	#[test]
	fn a_drag_is_released_at_the_last_point_attempted_after_a_failed_post() {
		let path = [CGPoint::new(1.0, 1.0), CGPoint::new(5.0, 5.0), CGPoint::new(9.0, 9.0)];
		let run = |fail_on: Option<(Stroke, f64)>| {
			let mut posted = Vec::new();
			let result = stroke_path(
				&path,
				|| false,
				|stroke, at| {
					posted.push((stroke, at.x));
					if fail_on == Some((stroke, at.x)) {
						Err(DesktopError::input_failed("delivery may be partial"))
					} else {
						Ok(())
					}
				},
			);
			(result.is_ok(), posted)
		};
		use Stroke::{Down, Dragged, Up};
		assert_eq!(run(None), (true, vec![(Down, 1.0), (Dragged, 5.0), (Dragged, 9.0), (Up, 9.0)]));
		// A press that may have been delivered is still released.
		assert_eq!(run(Some((Down, 1.0))), (false, vec![(Down, 1.0), (Up, 1.0)]));
		// The release goes where the failed move may have taken the target.
		assert_eq!(run(Some((Dragged, 5.0))), (false, vec![(Down, 1.0), (Dragged, 5.0), (Up, 5.0)]));
	}

	#[test]
	fn a_drag_cancelled_after_its_last_point_reports_the_delivered_stroke() {
		let cancellation = control::CancellationSource::default();
		let token = cancellation.token();
		let path = [CGPoint::new(1.0, 1.0), CGPoint::new(9.0, 9.0)];
		let mut posted = Vec::new();
		// The user stops the agent once every point is out: the release still
		// goes, so the drag landed and must not report `Cancelled`.
		let result = control::with_token_for_test(&token, || {
			stroke_path(
				&path,
				|| false,
				|stroke, at| {
					posted.push((stroke, at.x));
					if stroke == Stroke::Dragged {
						cancellation.cancel();
					}
					Ok(())
				},
			)
		});
		use Stroke::{Down, Dragged, Up};
		assert_eq!(posted, [(Down, 1.0), (Dragged, 9.0), (Up, 9.0)]);
		assert!(!result.expect("the stroke was delivered"));
	}

	#[test]
	fn background_drags_and_holds_run_only_on_controls_that_track_them() {
		let window = background_window("Finder");
		let drag = |button| PointerEvent::Drag {
			path: vec![(3.0, 4.0), (90.0, 40.0)],
			button,
			modifiers: Modifiers::default(),
			keys: Vec::new(),
		};
		let hold = |button| PointerEvent::Hold {
			x: 5.0,
			y: 6.0,
			button,
			keys: Vec::new(),
			duration: Duration::from_secs(1),
		};
		for event in [drag(MouseButton::Left), hold(MouseButton::Left)] {
			// Finder's icons and rows, a table cell, and anything unread can
			// begin a drag-and-drop session.
			for role in [Some("AXImage"), Some("AXRow"), Some("AXCell"), Some("AXWebArea"), None] {
				let error = refuse_drag_source(&window, &event, |_, _| role)
					.expect_err("refused before posting");
				assert_eq!(error.code.as_str(), "BackgroundUnavailable", "{role:?}");
				assert!(error.message.contains("nothing was sent"), "{}", error.message);
				assert!(!error.message.contains("takeover"), "{}", error.message);
			}
			for role in DRAG_TRACKING_ROLES {
				refuse_drag_source(&window, &event, |_, _| Some(role)).expect(role);
			}
		}
		// The point read is where the press goes down.
		let mut at = None;
		let _ = refuse_drag_source(&window, &drag(MouseButton::Left), |x, y| {
			at = Some((x, y));
			None
		});
		assert_eq!(at, Some((3.0, 4.0)));
		// Other gestures pay no hit-test.
		let unread = |_, _| -> Option<&str> { panic!("not hit-tested") };
		refuse_drag_source(&window, &drag(MouseButton::Middle), unread).expect("middle drag");
		refuse_drag_source(&window, &hold(MouseButton::Middle), unread).expect("middle hold");
		let click = PointerEvent::Click {
			x:         1.0,
			y:         1.0,
			button:    MouseButton::Left,
			count:     1,
			modifiers: Modifiers::default(),
		};
		refuse_drag_source(&window, &click, unread).expect("click");
	}

	#[test]
	fn a_drag_selection_looks_for_text_in_the_attached_sheet_and_its_drawing_window() {
		let own = |_: &u32| ax::WindowContent::Own;
		let none = |window, wid| Ok((window, wid));
		let unrouted = |pid| panic!("the window's own input goes nowhere else, not to {pid}");
		assert_eq!(text_window(554, 554, none, own, unrouted).unwrap(), (554, false));
		// TextEdit's Save sheet 1362, attached to its document window 554,
		// takes the press; its fields map to the sheet.
		let sheet = |_, _| Ok((1362, 1362));
		assert_eq!(text_window(554, 554, sheet, own, unrouted).unwrap(), (1362, false));
		// openAndSavePanelService (pid 16472) draws that sheet in its window
		// 1363, the window its text fields map to, and takes the user's input
		// there.
		let drawn = |window: &u32| {
			assert_eq!(*window, 1362, "the content of the attached sheet");
			ax::WindowContent::Remote { pid: 16472, window: 1363 }
		};
		let routed = std::cell::Cell::new(None);
		let route = |pid| routed.set(Some(pid));
		assert_eq!(text_window(554, 554, sheet, drawn, route).unwrap(), (1363, true));
		assert_eq!(routed.get(), Some(16472));
	}

	#[test]
	fn only_a_plain_background_left_drag_on_a_window_may_be_made_as_a_text_selection() {
		let window = Target::Window("41".to_string());
		let drag = |path: Vec<(f64, f64)>, button, modifiers, keys| PointerEvent::Drag {
			path,
			button,
			modifiers,
			keys,
		};
		let plain = drag(
			vec![(3.0, 4.0), (9.0, 4.0), (90.0, 40.0)],
			MouseButton::Left,
			Modifiers::default(),
			Vec::new(),
		);
		// The selection runs from the press to the release; points between
		// only steer the stroke.
		assert_eq!(
			selecting_drag(&window, &plain, DeliveryMode::Background),
			Some(("41", ((3.0, 4.0), (90.0, 40.0))))
		);
		// Takeover posts the drag, so it can still pick up what is pressed.
		assert_eq!(selecting_drag(&window, &plain, DeliveryMode::Foreground), None);
		assert_eq!(selecting_drag(&Target::Desktop, &plain, DeliveryMode::Background), None);
		let shift = Modifiers { shift: true, ..Modifiers::default() };
		for other in [
			drag(
				vec![(3.0, 4.0), (90.0, 40.0)],
				MouseButton::Middle,
				Modifiers::default(),
				Vec::new(),
			),
			drag(vec![(3.0, 4.0), (90.0, 40.0)], MouseButton::Left, shift, Vec::new()),
			drag(vec![(3.0, 4.0), (90.0, 40.0)], MouseButton::Left, Modifiers::default(), vec![
				KeyName::Alt,
			]),
			drag(vec![(3.0, 4.0)], MouseButton::Left, Modifiers::default(), Vec::new()),
		] {
			assert_eq!(selecting_drag(&window, &other, DeliveryMode::Background), None, "{other:?}");
		}
	}

	#[test]
	fn a_drag_that_picks_up_an_item_goes_back_to_its_start_and_is_released_there() {
		use Stroke::{Down, Dragged, Up};
		let path = [
			CGPoint::new(1.0, 1.0),
			CGPoint::new(5.0, 5.0),
			CGPoint::new(9.0, 9.0),
			CGPoint::new(13.0, 13.0),
		];
		// The source begins a drag-and-drop session while it handles the move
		// to 5: carried on, the item would drop wherever the user's pointer is.
		let checks = std::cell::Cell::new(0);
		let picked_up = || {
			checks.update(|v| v + 1);
			checks.get() > 1
		};
		let mut posted = Vec::new();
		let session = stroke_path(&path, picked_up, |stroke, at| {
			posted.push((stroke, at.x));
			Ok(())
		});
		assert!(session.expect("stroked"));
		assert_eq!(posted, [(Down, 1.0), (Dragged, 5.0), (Dragged, 1.0), (Up, 1.0)]);
		let error = picked_up_refusal(&background_window("Finder"));
		assert_eq!(error.code.as_str(), "InputFailed");
		assert!(error.message.contains("released there"), "{}", error.message);
	}

	#[test]
	fn a_drag_that_starts_a_drag_and_drop_session_reports_its_drop_as_unconfirmed() {
		use std::cell::{Cell, RefCell};
		let window = background_window("Font Book");
		// `reads` are the drag pasteboard's change counts after the release, in
		// order; the count before the press was 7.
		let run = |reads: &[isize]| {
			let next = Cell::new(0);
			let log = RefCell::new(Vec::new());
			let outcome = drag_session_outcome(
				&window,
				7,
				|| {
					let count = reads[next.get()];
					next.update(|v| v + 1);
					log.borrow_mut().push(format!("read {count}"));
					count
				},
				|| log.borrow_mut().push("caught up".to_owned()),
			);
			(outcome.map_err(|error| (error.code.as_str(), error.message)), log.into_inner())
		};
		// Font Book wrote the drag pasteboard while it handled the routed
		// drag: its session may drop the font at the path's end, elsewhere or
		// nowhere, so the call throws with the drop unconfirmed instead of
		// returning as if it had moved, and says to read the target first.
		let (outcome, log) = run(&[8]);
		assert_eq!(log, vec!["read 8".to_owned()]);
		let (code, message) = outcome.unwrap_err();
		assert_eq!(code, "InputFailed");
		assert!(message.contains("could not be confirmed"), "{message}");
		assert!(message.contains("may already have been dropped"), "{message}");
		assert!(message.contains("before retrying"), "{message}");
		// A source that begins its session only once it catches up with the
		// events is found by the read after the round trip.
		let (outcome, log) = run(&[7, 9]);
		assert_eq!(log, vec!["read 7".to_owned(), "caught up".to_owned(), "read 9".to_owned()]);
		assert_eq!(outcome.unwrap_err().0, "InputFailed");
		// A drag inside a view (a slider, a selection) leaves the pasteboard
		// alone.
		assert_eq!(
			run(&[7, 7]),
			(Ok(()), vec!["read 7".to_owned(), "caught up".to_owned(), "read 7".to_owned()])
		);
	}

	#[test]
	fn key_window_step_never_moves_the_frontmost_applications_key_window() {
		// A non-key window of the frontmost app shares the user's key window:
		// preparing it would send the user's next keystrokes and pastes there.
		let unread = || -> bool { panic!("a background process's focus is not read") };
		let (user, target) = (EntryFront(Some(9)), EntryFront(Some(7)));
		assert_eq!(front_target(user, Some(9), 7, unread), FrontTarget::Background);
		assert_eq!(front_target(user, None, 7, unread), FrontTarget::Unknown);
		assert_eq!(front_target(target, Some(7), 7, || true), FrontTarget::Key);
		assert_eq!(front_target(target, Some(7), 7, || false), FrontTarget::UserSibling);
	}

	#[test]
	fn the_frontmost_applications_key_window_is_where_its_keys_go() {
		use ax::FocusedWindow::{Id, Unmapped, Unreadable, Unreported};

		let front = |focus, wid| {
			let rename = |id| (id == 12).then_some(7);
			front_target(EntryFront(Some(41)), Some(41), 41, || keys_reach(focus, 41, wid, rename))
		};
		// Finder reports no focused window while its rename field, overlay 12
		// on window 7, has focus: keys for either window reach the field, and
		// another Finder window would take them from it.
		let renaming = ax::KeyFocus {
			window:         Unreported,
			element_window: Some(12),
			element_mapped: true,
		};
		assert_eq!(front(renaming, 7), FrontTarget::Key);
		assert_eq!(front(renaming, 12), FrontTarget::Key);
		assert_eq!(front(renaming, 9), FrontTarget::UserSibling);
		// A reported focused window decides; one that cannot be mapped or read
		// proves nothing.
		let focused = |window| ax::KeyFocus { window, element_window: Some(9), element_mapped: true };
		assert_eq!(front(focused(Id(9)), 9), FrontTarget::Key);
		assert_eq!(front(focused(Id(9)), 7), FrontTarget::UserSibling);
		assert_eq!(front(focused(Unmapped), 9), FrontTarget::UserSibling);
		assert_eq!(front(focused(Unreadable), 9), FrontTarget::UserSibling);
	}

	#[test]
	fn a_target_brought_forward_before_its_key_window_step_refuses_even_as_key() {
		// The user brought the background target forward and picked its window:
		// delivering now would type into the window they just selected.
		assert_eq!(front_target(EntryFront(Some(9)), Some(7), 7, || true), FrontTarget::CameForward);
		assert_eq!(front_target(EntryFront(None), Some(7), 7, || true), FrontTarget::CameForward);
	}

	#[test]
	fn a_target_picked_while_its_probes_block_refuses_as_come_forward() {
		// The user brings the target (7) forward while an accessibility probe
		// of it blocks: the input began with their app (9) in front.
		let front = std::cell::Cell::new(9);
		let (entry, ()) = EntryFront::before(
			|| Some(front.get()),
			|| {
				front.set(7);
				Ok(())
			},
		)
		.unwrap();
		assert_eq!(entry, EntryFront(Some(9)));
		assert_eq!(front_target(entry, Some(7), 7, || true), FrontTarget::CameForward);
	}

	#[test]
	fn a_click_lands_in_its_row_unless_another_row_is_found_first_above_the_hit() {
		// The aimed row is 1; each hit's ancestry is listed from the hit up,
		// marked where it is a row.
		let lands = |ancestry: &[(u32, bool)]| ax::lands_in_row(&1, ancestry.iter().copied());
		assert!(lands(&[(12, false), (11, false), (1, true)]));
		// A web table's text under a link under a cell, deeper than the
		// element side is read.
		assert!(lands(&[(14, false), (13, false), (12, false), (1, true)]));
		// The neighbouring row was sorted into the point, or the old row was
		// rebuilt there as a new element.
		assert!(!lands(&[(22, false), (21, false), (2, true), (1, true)]));
		// A point outside any row lands as it would without the check.
		assert!(lands(&[(30, false), (31, false)]));
	}

	#[test]
	fn row_action_takeover_rechecks_each_press() {
		let lands = Cell::new(true);
		let posted = std::cell::RefCell::new(Vec::new());
		let arrive = || {
			posted.borrow_mut().push(("arrive", 0));
			Ok(())
		};
		let press = |pressed: bool, state: i64| {
			posted
				.borrow_mut()
				.push((if pressed { "press" } else { "release" }, state));
			if !pressed {
				lands.set(false);
			}
			Ok(())
		};
		let error = global_click(2, row_press_check(|| lands.get()), arrive, press).unwrap_err();
		assert_eq!(error.code, crate::desktop::error::ErrorCode::InputFailed);
		assert_eq!(*posted.borrow(), [("arrive", 0), ("press", 1), ("release", 1)]);
		// The move can shift the rows, so the first press is checked after it.
		lands.set(true);
		let shift = || {
			lands.set(false);
			Ok(())
		};
		let press = |_: bool, _: i64| -> CoreResult<()> { panic!("pressed another row") };
		let error = global_click(1, row_press_check(|| lands.get()), shift, press).unwrap_err();
		assert_eq!(error.code, crate::desktop::error::ErrorCode::StaleRef);
	}

	#[test]
	fn row_action_primer_does_not_count_as_a_target_press() {
		let source = source().expect("event source");
		let window = background_window("Electron");
		let lands = Cell::new(true);
		let rows = row_press_check(|| lands.get());
		let posted = std::cell::RefCell::new(Vec::new());
		let error = background_left_click(
			&source,
			7,
			42,
			&window,
			(10.0, 10.0, 1),
			CGEventFlags::empty(),
			rows,
			|_, event| {
				let kind = CGEvent::r#type(Some(event));
				posted.borrow_mut().push(kind);
				if kind == CGEventType::LeftMouseUp {
					lands.set(false);
				}
				Ok(())
			},
		)
		.unwrap_err();
		assert_eq!(error.code, crate::desktop::error::ErrorCode::StaleRef);
		assert!(error.message.contains("nothing was sent"));
		assert_eq!(*posted.borrow(), [
			CGEventType::MouseMoved,
			CGEventType::LeftMouseDown,
			CGEventType::LeftMouseUp,
		]);
	}

	#[test]
	fn a_drag_on_a_control_publishing_its_position_is_judged_only_when_it_could_move() {
		// A 0-100 control a pixel per 0.25, pressed at `pressed` and released
		// at `target` on its straight-line scale.
		let drag = |role, before, pressed, target, moved| TrackedDrag {
			role,
			before,
			range: Some((0.0, 100.0)),
			tolerance: 1.0,
			pressed: Some(pressed),
			target: Some(target),
			moved,
		};
		let slider = |before, target, moved| drag("AXSlider", before, before, target, moved);
		assert_eq!(drag_check(&slider(0.0, 75.0, true), false, true), DragCheck::StepOn);
		assert_eq!(drag_check(&slider(0.0, 75.0, true), true, true), DragCheck::Confirm);
		assert_eq!(drag_check(&slider(0.0, 75.0, true), false, false), DragCheck::Confirm);
		// Native controls at the release's limit, or with no motion along
		// their track, need no change. A web slider's direction is not known.
		assert_eq!(drag_check(&slider(100.0, 100.0, true), false, false), DragCheck::Unread);
		assert_eq!(drag_check(&slider(0.0, 0.0, true), false, false), DragCheck::Unread);
		assert_eq!(
			drag_check(&drag("AXScrollBar", 100.0, 70.0, 100.0, true), false, false),
			DragCheck::Unread
		);
		assert_eq!(drag_check(&slider(100.0, 100.0, true), false, true), DragCheck::StepOn);
		assert_eq!(drag_check(&slider(40.0, 75.0, false), false, false), DragCheck::Unread);
		assert_eq!(drag_check(&slider(100.0, 0.0, true), false, false), DragCheck::Confirm);
		// A native slider pressed and released within the tolerance of its
		// value (a drag shorter than its step) need not change it; one
		// released past it must.
		assert_eq!(drag_check(&slider(50.0, 50.8, true), false, false), DragCheck::Unread);
		assert_eq!(drag_check(&slider(50.0, 51.5, true), false, false), DragCheck::Confirm);
		assert_eq!(drag_check(&slider(50.0, 50.8, true), false, true), DragCheck::StepOn);
		// A knob grabbed off-centre and dragged back over its value moves it
		// by the pointer's travel: 48 to 50.75 takes 50 to about 52.75.
		assert_eq!(
			drag_check(&drag("AXSlider", 50.0, 48.0, 50.75, true), false, false),
			DragCheck::Confirm
		);
		// A scroll bar's thumb grabbed below its value and dragged up to it
		// scrolls on; its track press pages, so it gets no allowance.
		assert_eq!(
			drag_check(&drag("AXScrollBar", 50.0, 30.0, 50.0, true), false, false),
			DragCheck::Confirm
		);
		assert_eq!(
			drag_check(&drag("AXScrollBar", 50.0, 50.0, 50.5, true), false, false),
			DragCheck::Confirm
		);
	}

	#[test]
	fn a_slider_tolerance_is_four_pixels_along_its_track_in_its_values() {
		let frame = AxBounds { x: 0.0, y: 0.0, width: 400.0, height: 16.0 };
		assert_eq!(value_tolerance(frame, (0.0, 100.0), false), 1.0);
		assert_eq!(value_tolerance(frame, (0.0, 100.0), true), 25.0);
		let flat = AxBounds { x: 0.0, y: 0.0, width: 0.0, height: 16.0 };
		assert_eq!(value_tolerance(flat, (0.0, 100.0), false), 0.0);
	}

	#[test]
	fn a_track_press_away_from_the_thumb_is_not_pinned_at_the_old_limit() {
		let frame = AxBounds { x: 0.0, y: 0.0, width: 100.0, height: 16.0 };
		// The thumb is at 100, but the press at 20% and release at 30%
		// should move it down, despite the pointer moving right.
		let drag = TrackedDrag {
			role:      "AXSlider",
			before:    100.0,
			range:     Some((0.0, 100.0)),
			tolerance: value_tolerance(frame, (0.0, 100.0), false),
			pressed:   Some(slider_value_at(frame, (0.0, 100.0), false, CGPoint::new(20.0, 8.0))),
			target:    Some(slider_value_at(frame, (0.0, 100.0), false, CGPoint::new(30.0, 8.0))),
			moved:     true,
		};
		assert_eq!(drag_check(&drag, false, false), DragCheck::Confirm);
		assert_eq!(drag_check(&drag, false, true), DragCheck::StepOn);
	}

	#[test]
	fn an_unchanged_slider_with_no_thumb_does_not_guess_its_direction_in_the_middle() {
		// On a reversed slider, 40 is at 60%: neither the old half-range
		// guard nor an increment of AXValue establishes its direction.
		assert_eq!(
			after_web_drag(40.0, 60.0, (0.0, 100.0), 1.0, || None, || Some(40.0), |_| {}),
			AfterWebDrag::Unsure,
		);
		// A page that takes no press at the path's end either is not stepped.
		let (outcome, presses) = finish_thumbless(AfterWebDrag::Unsure, 40.0, true, |_, _| {});
		let error = outcome.unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(
			error
				.message
				.contains("reads 40 through accessibility after the release and a press on its track"),
			"{}",
			error.message
		);
		assert!(error.message.contains("AXIncrement/AXDecrement"));
		assert!(error.message.contains("arrow keys"));
		assert_eq!(presses, 1);
	}

	/// [`finish_thumbless_drag`] on a 0-100 slider at 40, released at 75%,
	/// after `after`. The page holds `page` and publishes, as `AXValue`, the
	/// value `after` read (40 for `Unsure`); `press(page, published)` is what a
	/// press on the track at the path's end, with the hit test that has the
	/// value published, does, when `pressable`. Returns the outcome and the
	/// presses sent.
	fn finish_thumbless(
		after: AfterWebDrag,
		page: f64,
		pressable: bool,
		press: impl Fn(&Cell<f64>, &Cell<f64>),
	) -> (CoreResult<Option<String>>, u32) {
		let read = match after {
			AfterWebDrag::Left(at) | AfterWebDrag::Short(at) => at,
			AfterWebDrag::Done | AfterWebDrag::Unsure => 40.0,
		};
		let (page, published) = (Cell::new(page), Cell::new(read));
		let presses = Cell::new(0);
		let outcome = finish_thumbless_drag(
			&background_window("Chromium"),
			"AXSlider",
			(40.0, 75.0, 4.0),
			(0.0, 100.0),
			after,
			pressable.then_some(|| {
				presses.update(|n| n + 1);
				press(&page, &published);
				Ok(())
			}),
			|| Some(published.get()),
			|_| {},
		);
		(outcome, presses.get())
	}

	#[test]
	fn a_thumbless_web_slider_a_drag_set_without_publishing_is_read_after_a_press_at_the_release() {
		// Chrome took the drag but kept publishing 40 until an accessibility
		// hit test reached the slider: the press at the path's end, on the
		// thumb now, changes nothing on the page, and the value it publishes
		// is read.
		let (outcome, presses) =
			finish_thumbless(AfterWebDrag::Unsure, 75.0, true, |page, published| {
				published.set(page.get());
			});
		assert_eq!(
			outcome.unwrap().as_deref(),
			Some("the AXSlider reads 75 after a press on its track at the path's end"),
		);
		assert_eq!(presses, 1);
	}

	#[test]
	fn a_thumbless_web_slider_that_ignored_the_drag_takes_the_value_a_press_at_the_release_sets() {
		// Electron took none of the drag; the press at the path's end sets the
		// page's own value there (25 on a slider that runs right to left), and
		// that is what is read.
		let (outcome, presses) =
			finish_thumbless(AfterWebDrag::Unsure, 40.0, true, |page, published| {
				page.set(25.0);
				published.set(25.0);
			});
		assert_eq!(
			outcome.unwrap().as_deref(),
			Some("the AXSlider reads 25 after a press on its track at the path's end"),
		);
		assert_eq!(presses, 1);
	}

	#[test]
	fn a_thumbless_web_slider_that_reads_like_a_press_only_drag_is_never_stepped() {
		// It reads 60, the value under the drag's press, and the press at the
		// release changes nothing. That reading may be stale or a page's own
		// change rather than the press, so it shows no direction: the call
		// fails naming the value instead of stepping toward 75 or 25.
		for pressable in [true, false] {
			let (outcome, _) = finish_thumbless(AfterWebDrag::Short(60.0), 60.0, pressable, |_, _| {});
			let error = outcome.unwrap_err();
			assert_eq!(error.code, ErrorCode::InputFailed);
			assert!(error.message.contains("reads 60 through accessibility"), "{}", error.message);
			assert!(error.message.contains("It was not stepped on"), "{}", error.message);
		}
	}

	#[test]
	fn a_thumbless_drag_that_reads_either_release_value_is_left_there() {
		// Pressed at 25% and released at 75% of a slider that runs left to
		// right, the pointer completed the drag: 75 is also the mirror of the
		// value under the press, so it reads like a press-only drag on a
		// reversed slider. A press at the release that changes nothing, or no
		// press at all (the release point did not hit-test as the slider),
		// leaves it at 75.
		let after = after_web_drag(10.0, 25.0, (0.0, 100.0), 1.0, || None, || Some(75.0), |_| {});
		assert_eq!(after, AfterWebDrag::Short(75.0));
		for pressable in [true, false] {
			let (outcome, presses) = finish_thumbless(after, 75.0, pressable, |_, _| {});
			assert_eq!(outcome.unwrap().as_deref(), Some("the AXSlider reads 75"));
			assert_eq!(presses, u32::from(pressable));
		}
		// Chrome 154, right-to-left range input at 40, dragged from 25% of
		// its width to 75%: the page set 25, the value under the release on
		// its own scale, which mirrors the straight-line 75. It is left there,
		// and the note names the straight-line value it was not checked
		// against.
		let (outcome, _) = finish_thumbless(AfterWebDrag::Short(25.0), 25.0, true, |_, _| {});
		let note = outcome.unwrap().unwrap();
		assert!(note.starts_with("the AXSlider reads 25; the path's end would be 75"), "{note}");
	}

	#[test]
	fn a_thumbless_slider_still_at_the_mirror_of_the_release_is_not_passed_off_as_moved() {
		// A left-to-right slider at 25, dragged from 25% to 75%, that took
		// neither the drag nor the press at its end (or got no press) still
		// reads 25, the mirror of 75: no change shows which way it runs.
		for pressable in [true, false] {
			let error = finish_thumbless_drag(
				&background_window("Chromium"),
				"AXSlider",
				(25.0, 75.0, 4.0),
				(0.0, 100.0),
				AfterWebDrag::Unsure,
				pressable.then_some(|| Ok(())),
				|| Some(25.0),
				|_| {},
			)
			.unwrap_err();
			assert_eq!(error.code, ErrorCode::InputFailed);
			assert!(error.message.contains("reads 25 through accessibility"), "{}", error.message);
			assert!(error.message.contains("no change was observed"), "{}", error.message);
		}
	}

	#[test]
	fn a_thumbless_slider_already_at_the_release_is_left_there() {
		// A range input at its maximum, dragged past its end: neither the drag
		// nor the press at the end changes it, and it reads the straight-line
		// value under the release, where a left-to-right slider belongs (one
		// that runs the other way would have gone to 0).
		let finish = |pressable: bool| {
			let presses = Cell::new(0);
			let outcome = finish_thumbless_drag(
				&background_window("Chromium"),
				"AXSlider",
				(100.0, 100.0, 4.0),
				(0.0, 100.0),
				AfterWebDrag::Unsure,
				pressable.then_some(|| {
					presses.update(|n| n + 1);
					Ok(())
				}),
				|| Some(100.0),
				|_| {},
			);
			(outcome, presses.get())
		};
		let (outcome, presses) = finish(true);
		assert_eq!(outcome.unwrap().as_deref(), Some("the AXSlider reads 100"));
		assert_eq!(presses, 1);
		// With no press (nothing slider-like under the path's end), nothing
		// hit-tested it either: 100 may be the value Chromium still publishes
		// from before the drag, so it is not passed off as the release.
		let error = finish(false).0.unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(error.message.contains("no change was observed"), "{}", error.message);
	}

	#[test]
	fn a_thumbless_slider_the_pointer_left_short_is_pressed_at_the_release() {
		// The pointer moved it to 56, short of 75 on a straight line: the
		// press at the release finishes a slider that took only part of the
		// drag, and one whose own scale puts 56 there stays, as before.
		let (outcome, presses) =
			finish_thumbless(AfterWebDrag::Left(56.0), 56.0, true, |page, published| {
				page.set(75.0);
				published.set(75.0);
			});
		assert_eq!(
			outcome.unwrap().as_deref(),
			Some("the AXSlider reads 75 after a press on its track at the path's end"),
		);
		assert_eq!(presses, 1);
		let (outcome, presses) = finish_thumbless(AfterWebDrag::Left(56.0), 56.0, true, |_, _| {});
		assert!(
			outcome
				.unwrap()
				.unwrap()
				.starts_with("the AXSlider reads 56; the path's end")
		);
		assert_eq!(presses, 1);
		// At the release already: no press.
		let (outcome, presses) = finish_thumbless(AfterWebDrag::Left(74.0), 74.0, true, |_, _| {});
		assert_eq!(outcome.unwrap().as_deref(), Some("the AXSlider reads 74"));
		assert_eq!(presses, 0);
	}

	#[test]
	fn a_press_only_drag_on_a_reversed_thumbless_slider_is_short_not_left() {
		// Pressed at 60% of a slider that runs right to left, it reads 40, the
		// value under the press on its own scale: the page took the press and
		// none of the moves, so the drag is not over.
		assert_eq!(
			after_web_drag(10.0, 60.0, (0.0, 100.0), 1.0, || None, || Some(40.0), |_| {}),
			AfterWebDrag::Short(40.0),
		);
	}

	/// The events [`background_left_click`] posts for the press that finishes
	/// a slider drag, with [`slider_press_check`]: `under` is whether the
	/// slider is still under the point, called once the primer is out, and
	/// `recheck` refuses once `intervened` is set. Returns the error and the
	/// event types posted.
	fn finishing_press(
		under: impl Fn(&Cell<bool>) -> bool,
	) -> (crate::desktop::error::DesktopError, Vec<CGEventType>) {
		let source = source().expect("event source");
		let window = background_window("Google Chrome");
		let (primed, intervened) = (Cell::new(false), Cell::new(false));
		let posted = std::cell::RefCell::new(Vec::new());
		let error = background_left_click(
			&source,
			7,
			42,
			&window,
			(10.0, 10.0, 1),
			CGEventFlags::empty(),
			slider_press_check(
				&window,
				"AXSlider",
				|| {
					if intervened.get() {
						Err(DesktopError::user_intervened("the user came to the app"))
					} else {
						Ok(())
					}
				},
				|| !primed.get() || under(&intervened),
			),
			|_, event| {
				let kind = CGEvent::r#type(Some(event));
				posted.borrow_mut().push(kind);
				if kind == CGEventType::LeftMouseUp {
					primed.set(true);
				}
				Ok(())
			},
		)
		.unwrap_err();
		(error, posted.into_inner())
	}

	#[test]
	fn the_press_that_finishes_a_slider_drag_is_not_sent_once_the_slider_left_its_point() {
		let primer = [CGEventType::MouseMoved, CGEventType::LeftMouseDown, CGEventType::LeftMouseUp];
		// The page put another control over the release point while the
		// press was being primed: the press at the point is not sent, and the
		// error says the drag already went out.
		let (error, posted) = finishing_press(|_| false);
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(error.message.contains("went out"), "{}", error.message);
		assert!(error.message.contains("was not sent"), "{}", error.message);
		assert_eq!(posted, primer);
		// The user came to the app while the slider was hit-tested: the check
		// after that probe stops the press.
		let (error, posted) = finishing_press(|intervened| {
			intervened.set(true);
			true
		});
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert_eq!(posted, primer);
	}

	#[test]
	fn a_geometry_step_away_from_the_release_is_undone_before_failing() {
		let at = Cell::new(40.0);
		let steps = std::cell::RefCell::new(Vec::new());
		let outcome = step_slider_geometry(
			&background_window("WebKit"),
			60.0,
			20.0,
			|| Ok(()),
			|up| {
				steps.borrow_mut().push(up);
				at.set(at.get() + if up { 1.0 } else { -1.0 });
				Ok(())
			},
			|| Some(at.get()),
			|| Some(20.0 + at.get() - 40.0),
			|_| {},
		);
		assert_eq!(outcome.unwrap_err().code, ErrorCode::InputFailed);
		assert_eq!(at.get(), 40.0);
		assert_eq!(steps.into_inner(), [true, false]);
	}

	#[test]
	fn a_geometry_step_waits_only_until_the_changed_value_holds() {
		let at = Cell::new(0.0);
		let waits = Cell::new(0);
		step_slider_geometry(
			&background_window("WebKit"),
			20.0,
			20.0,
			|| Ok(()),
			|up| {
				assert!(up);
				at.set(at.get() + 10.0);
				Ok(())
			},
			|| Some(at.get()),
			|| Some(20.0 - at.get()),
			|gap| {
				assert_eq!(gap, TRACKED_POLL);
				waits.update(|waits| waits + 1);
			},
		)
		.unwrap();
		assert_eq!(waits.get(), 2);
	}

	#[test]
	fn sub_pixel_geometry_steps_still_advance_when_the_value_changes() {
		let at = Cell::new(0.0_f64);
		step_slider_geometry(
			&background_window("WebKit"),
			8.0,
			6.0,
			|| Ok(()),
			|up| {
				assert!(up);
				at.set(at.get() + 0.25);
				Ok(())
			},
			|| Some(at.get()),
			|| Some(6.0 - at.get().floor()),
			|_| {},
		)
		.unwrap();
		assert_eq!(at.get(), 2.0);
	}

	#[test]
	fn a_drag_that_leaves_its_control_where_it_was_reports_no_change_observed() {
		use std::cell::Cell;
		let window = background_window("Electron");
		let drag = |before| TrackedDrag {
			role: "AXSlider",
			before,
			range: Some((0.0, 100.0)),
			tolerance: 1.0,
			pressed: Some(0.0),
			target: Some(100.0),
			moved: true,
		};
		// `reads` are the control's values after the release, in order; the
		// last repeats. Returns the verdict and how many reads it took.
		let run = |drag: &TrackedDrag<'_>, reads: &[Option<f64>]| {
			let next = Cell::new(0);
			let waits = Cell::new(0);
			let outcome = tracked_drag_outcome(
				&window,
				drag,
				|| {
					let value = reads[next.get().min(reads.len() - 1)];
					next.update(|v| v + 1);
					value
				},
				|gap| {
					assert_eq!(gap, TRACKED_POLL);
					waits.update(|v| v + 1);
				},
			);
			(outcome.map_err(|error| (error.code.as_str(), error.message)), next.get(), waits.get())
		};
		// The page took the press and none of the drag: the slider still reads
		// 0 after every read, so the call says so instead of returning done.
		let (outcome, reads, waits) = run(&drag(0.0), &[Some(0.0)]);
		let (code, message) = outcome.unwrap_err();
		assert_eq!(code, "InputFailed");
		assert!(message.contains("could not be confirmed"), "{message}");
		assert!(message.contains("no change was observed"), "{message}");
		assert!(message.contains("before retrying"), "{message}");
		assert!(message.contains("takeover"), "{message}");
		assert_eq!((reads, waits), (TRACKED_POLLS as usize, TRACKED_POLLS - 1));
		// A value that follows late is still seen, and a moved one at once.
		assert_eq!(run(&drag(0.0), &[Some(0.0), Some(0.0), Some(74.0)]), (Ok(()), 3, 2));
		assert_eq!(run(&drag(50.0), &[Some(20.0)]), (Ok(()), 1, 0));
		// A control that is gone after the drag is not one seen unchanged.
		assert_eq!(run(&drag(50.0), &[None]), (Ok(()), 1, 0));
	}

	#[test]
	fn a_web_slider_the_pointer_left_short_is_stepped_on_from_where_it_stopped() {
		use std::cell::Cell;
		// `reads` are the slider's values after the release, in order; the
		// last repeats. A drag from 2 (the press) toward 75 on a 0-100 slider
		// at `before` whose thumb stands where its value says; returns where it
		// stands and how many reads it took.
		let run = |before: f64, reads: &[Option<f64>]| {
			let next = Cell::new(0usize);
			let after = after_web_drag(
				before,
				2.0,
				(0.0, 100.0),
				1.0,
				|| {
					Some(75.0 - reads[next.get().saturating_sub(1).min(reads.len() - 1)].unwrap_or(75.0))
				},
				|| {
					let value = reads[next.get().min(reads.len() - 1)];
					next.update(|v| v + 1);
					value
				},
				|_| {},
			);
			(after, next.get())
		};
		// The page took none of it: steps start where it was.
		assert_eq!(run(0.0, &[Some(0.0)]), (AfterWebDrag::Short(0.0), TRACKED_POLLS as usize));
		// It took the press and none of the moves: steps start from there,
		// once the value holds.
		assert_eq!(run(0.0, &[Some(0.0), Some(2.0)]), (AfterWebDrag::Short(2.0), 3));
		// With a thumb, a partial pointer move past the midpoint still needs
		// steps.
		assert_eq!(run(0.0, &[Some(40.0)]), (AfterWebDrag::Short(40.0), 2));
		// A thumb at the release is done; a coarser step is checked by stepping.
		assert_eq!(run(0.0, &[Some(75.0)]), (AfterWebDrag::Done, 2));
		assert_eq!(run(0.0, &[Some(80.0)]), (AfterWebDrag::Short(80.0), 2));
		assert_eq!(run(0.0, &[Some(2.0), Some(30.0), Some(75.0)]), (AfterWebDrag::Done, 4));
		// A slider no longer readable has nothing left to step.
		assert_eq!(run(0.0, &[None]), (AfterWebDrag::Done, 1));
		assert_eq!(run(0.0, &[Some(2.0), None]), (AfterWebDrag::Done, 2));
		// Without a thumb: at the value under the press, it is stepped on.
		assert_eq!(
			after_web_drag(0.0, 30.0, (0.0, 100.0), 1.0, || None, || Some(29.0), |_| {}),
			AfterWebDrag::Short(29.0),
		);
		// Unmoved and far from the value under the press (a slider that runs
		// right to left, pressed on its thumb): not stepped.
		assert_eq!(
			after_web_drag(98.0, 2.0, (0.0, 100.0), 1.0, || None, || Some(98.0), |_| {}),
			AfterWebDrag::Unsure,
		);
	}

	#[test]
	fn a_non_linear_web_slider_the_pointer_completed_is_not_stepped() {
		assert_eq!(
			after_web_drag(0.0, 2.0, (0.0, 100.0), 1.0, || Some(0.0), || Some(10.0), |_| {}),
			AfterWebDrag::Done,
		);
	}

	#[test]
	fn a_web_slider_with_no_thumb_the_pointer_moved_is_left_where_it_held() {
		// A curved scale the pointer set fully (56 under three quarters), a
		// value rounded off the straight-line estimate, and a move that stopped
		// part-way: none is stepped and none fails; the result names the value.
		for at in [56.0, 75.0, 40.0] {
			assert_eq!(
				after_web_drag(0.0, 2.0, (0.0, 100.0), 1.0, || None, || Some(at), |_| {}),
				AfterWebDrag::Left(at),
			);
		}
		// The note names the value, and the straight-line value only when it
		// is more than the tolerance away.
		assert_eq!(left_note("AXSlider", 75.0, 75.25, 1.0), "the AXSlider reads 75");
		let note = left_note("AXSlider", 56.0, 75.0, 1.0);
		assert!(note.starts_with("the AXSlider reads 56; the path's end would be 75"), "{note}");
		assert!(note.contains("no thumb position"), "{note}");
		assert_eq!(shown(75.253_7), "75.25");
		assert_eq!(shown(40.0), "40");
	}

	#[test]
	fn a_non_linear_web_slider_is_stepped_to_the_nearest_thumb_position() {
		use std::cell::Cell;
		let index = Cell::new(0usize);
		let positions = [35.0, 10.0, -20.0];
		let steps = Cell::new(0);
		let outcome = step_slider_geometry(
			&background_window("Electron"),
			75.0,
			positions[0],
			|| Ok(()),
			|up| {
				steps.update(|steps| steps + 1);
				index.set(if up { index.get() + 1 } else { index.get() - 1 });
				Ok(())
			},
			|| Some(index.get() as f64),
			|| Some(positions[index.get()]),
			|_| {},
		);
		assert!(outcome.is_ok(), "{outcome:?}");
		assert_eq!((index.get(), steps.get()), (1, 3));
	}

	#[test]
	fn the_value_under_a_paths_end_is_read_on_a_straight_line_clamped_to_the_track() {
		let frame = AxBounds { x: 26.0, y: 221.0, width: 400.0, height: 16.0 };
		// The kit's drag ends three quarters along a 0-100 range input.
		let end = CGPoint::new(26.0 + 300.0, 229.0);
		assert_eq!(slider_value_at(frame, (0.0, 100.0), false, end), 75.0);
		assert_eq!(slider_value_at(frame, (0.0, 100.0), false, CGPoint::new(900.0, 229.0)), 100.0);
		let tall = AxBounds { x: 0.0, y: 100.0, width: 16.0, height: 200.0 };
		assert_eq!(slider_value_at(tall, (0.0, 10.0), true, CGPoint::new(8.0, 150.0)), 7.5);
	}

	#[test]
	fn a_recheck_after_a_drag_went_out_does_not_say_nothing_was_sent() {
		let error = pointer_recheck(
			(false, true),
			EntryFront(Some(9)),
			(7, 59, "Electron"),
			|| None,
			|| false,
		)
		.map_err(sent_refusal)
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(!error.message.contains("nothing was sent"), "{}", error.message);
		assert!(error.message.contains("may already have landed"), "{}", error.message);
		// The user at the target stays theirs: never rerun in takeover.
		let error = pointer_recheck(
			(false, true),
			EntryFront(Some(9)),
			(7, 59, "Electron"),
			|| Some(7),
			|| false,
		)
		.map_err(sent_refusal)
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(!error.message.contains("nothing was sent"), "{}", error.message);
	}

	#[test]
	fn a_drag_target_picked_while_its_selection_probes_block_is_left_to_the_user() {
		use crate::desktop::error::ErrorCode;
		// The drag began with the user's app (9) in front, and they bring the
		// target (7) forward while its window and text probes block.
		let user = EntryFront(Some(9));
		let picked = || Some(7);
		// The selection hears the target was behind, so its write refuses.
		let mut told = None;
		let selection = selection_behind(user, picked, 7, 42, |behind| {
			told = Some(behind);
			Ok(Some("quick"))
		});
		assert_eq!(told, Some(true));
		assert_eq!(selection.unwrap(), Some("quick"));
		// With no selection, the drag is not handed on to be posted there.
		let error = selection_behind(user, picked, 7, 42, |_| Ok(None::<&str>)).unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		// Still behind, or in front from the start: it is posted as input.
		assert_eq!(selection_behind(user, || Some(9), 7, 42, |_| Ok(None::<&str>)).unwrap(), None);
		let front = EntryFront(Some(7));
		let mut told = None;
		let posted = selection_behind(front, picked, 7, 42, |behind| {
			told = Some(behind);
			Ok(None::<&str>)
		});
		assert_eq!((told, posted.unwrap()), (Some(false), None));
		// An unknown front app counts as the target's, as for `select`.
		assert!(!EntryFront(None).known_behind(7));
	}

	#[test]
	fn a_pointer_event_that_never_made_its_window_key_refuses_once_the_user_came_to_it() {
		use crate::desktop::error::ErrorCode;
		let user = EntryFront(Some(9));
		let target = (7, 42, "TextEdit");
		// A right click, move or scroll (never prepared) while the user (9)
		// brought the target (7) forward during its owner lookup.
		let error = pointer_recheck((false, false), user, target, || Some(7), || false).unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(
			error
				.message
				.contains("window 42 of TextEdit: it came to the front")
		);
		assert!(error.message.contains("; nothing was sent;"), "{}", error.message);
		// The user came to the target and left again.
		assert!(pointer_recheck((false, false), user, target, || Some(9), || true).is_err());
		// Still behind the user, or the user's own front app from the start.
		pointer_recheck((false, false), user, target, || Some(9), || false).unwrap();
		pointer_recheck((false, false), EntryFront(Some(7)), target, || Some(7), || false).unwrap();
		// A left click that made the window key refuses once the front process
		// cannot be read; its primer and key-making press were already posted.
		let error = pointer_recheck((true, true), user, target, || None, || false).unwrap_err();
		assert!(error.message.contains("could not be identified"));
		assert!(error.message.contains("no further input was sent"), "{}", error.message);
	}

	#[test]
	fn a_pointer_event_refuses_when_the_front_process_cannot_be_read() {
		// A right click, move or scroll was never prepared, but an unknown front
		// process may be the target the user just picked, as on the left-click
		// path.
		let error = pointer_recheck(
			(false, false),
			EntryFront(Some(9)),
			(7, 42, "TextEdit"),
			|| None,
			|| false,
		);
		assert_eq!(error.unwrap_err().code, crate::desktop::error::ErrorCode::BackgroundUnavailable);
	}

	#[test]
	fn iphone_mirroring_taps_are_primed_once_after_a_takeover_activated_the_window() {
		use crate::desktop::error::ErrorCode;
		let event = PointerEvent::Click {
			x:         0.0,
			y:         0.0,
			button:    MouseButton::Left,
			count:     1,
			modifiers: Modifiers::default(),
		};
		let (down, up) = (CGEventType::LeftMouseDown.0, CGEventType::LeftMouseUp.0);
		let log = std::cell::RefCell::new(Vec::new());
		let check = || {
			log.borrow_mut().push(("check", 0));
			Ok(())
		};
		let prime = || {
			log.borrow_mut().push(("prime", 0));
			Ok(())
		};
		let tap = || {
			report_taps(1, check, |event_type, _| {
				log.borrow_mut().push(("post", event_type.0));
				Ok(())
			})
		};
		let no_tap = || -> CoreResult<()> { panic!("no pointer input") };
		let unprimed = [("check", 0), ("post", down), ("post", up)];
		// A takeover activated only window 43: a tap in 42 goes out unprimed.
		let mut awaiting = HashSet::from([(7, 43)]);
		primed(&mut awaiting, (7, 42), &event, check, prime, tap).unwrap();
		assert_eq!(log.take(), unprimed);
		// A scroll skips even the primer's check, sends once, and leaves the
		// takeover mark for the following tap.
		awaiting.insert((7, 42));
		let scroll = PointerEvent::Scroll { x: 0.0, y: 0.0, dx: 0.0, dy: 300.0 };
		let sends = std::cell::Cell::new(0);
		primed(&mut awaiting, (7, 42), &scroll, check, prime, || -> CoreResult<()> {
			sends.set(sends.get() + 1);
			Ok(())
		})
		.unwrap();
		assert_eq!(sends.get(), 1);
		assert!(log.take().is_empty());
		assert!(awaiting.contains(&(7, 42)));
		// Only the next tap is primed.
		primed(&mut awaiting, (7, 42), &event, check, prime, tap).unwrap();
		assert_eq!(log.take(), [
			("check", 0),
			("prime", 0),
			("check", 0),
			("post", down),
			("post", up),
		]);
		primed(&mut awaiting, (7, 42), &event, check, prime, tap).unwrap();
		assert_eq!(log.take(), unprimed);
		assert_eq!(awaiting, HashSet::from([(7, 43)]));
		// A primer the key route refuses, or one that fails otherwise, still
		// taps, and is not retried.
		for failure in [
			DesktopError::background_unavailable("the keys cannot reach it"),
			DesktopError::invalid_target("a sheet attached to window 42 has focus"),
			DesktopError::input_failed("cannot read the sender connection"),
		] {
			awaiting.insert((7, 42));
			let failing = || Err(failure.clone());
			primed(&mut awaiting, (7, 42), &event, check, failing, tap).unwrap();
			assert_eq!(log.take(), [("check", 0), ("check", 0), ("post", down), ("post", up)]);
			primed(&mut awaiting, (7, 42), &event, check, prime, tap).unwrap();
			assert_eq!(log.take(), unprimed);
		}
		// The user already has the target: nothing primes or posts.
		awaiting.insert((7, 42));
		let refused = || Err(DesktopError::user_intervened("the user has the target"));
		let error = primed(&mut awaiting, (7, 42), &event, refused, prime, no_tap).unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(log.take().is_empty());
		// A primer the user stopped keeps its code, sends no pointer input, and
		// leaves the next call primed.
		let error = primed(&mut awaiting, (7, 42), &event, check, refused, no_tap).unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(awaiting.contains(&(7, 42)));
		// A cancel while priming stops before any pointer event.
		let cancellation = control::CancellationSource::default();
		let token = cancellation.token();
		let result = control::with_token_for_test(&token, || {
			primed(
				&mut awaiting,
				(7, 42),
				&event,
				|| Ok(()),
				|| {
					cancellation.cancel();
					Ok(())
				},
				no_tap,
			)
		});
		assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
		// The primer ran, so the next call is not primed again.
		assert!(!awaiting.contains(&(7, 42)));
	}

	#[test]
	fn iphone_mirroring_taps_and_scrolls_stop_as_user_intervened_once_brought_forward() {
		use crate::desktop::error::ErrorCode;
		let (down, up) = (CGEventType::LeftMouseDown.0, CGEventType::LeftMouseUp.0);
		// The user (9) brings iPhone Mirroring (7) forward after the first tap
		// of a double tap: the second press would land in the window they took.
		// The user stepped into the target, so the stop is `UserIntervened`,
		// which computer.backgroundFallback never reruns in takeover.
		let front = std::cell::Cell::new(9);
		let before_post = || {
			pointer_recheck(
				(false, false),
				EntryFront(Some(9)),
				(7, 42, "iPhone Mirroring"),
				|| Some(front.get()),
				|| false,
			)
		};
		let posted = std::cell::RefCell::new(Vec::new());
		let error = report_taps(2, before_post, |event_type, click_state| {
			posted.borrow_mut().push((event_type.0, click_state));
			if event_type.0 == up {
				front.set(7);
			}
			Ok(())
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert_eq!(*posted.borrow(), [(down, 1), (up, 1)]);
		// A scroll checks before its aiming release and before each wheel event.
		front.set(9);
		let scrolled = std::cell::Cell::new(false);
		let aim = || {
			front.set(7);
			Ok(())
		};
		let scroll = |_, _| {
			scrolled.set(true);
			Ok(())
		};
		let error = report_scroll(0.0, 600.0, before_post, aim, scroll, |_| Ok(())).unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(!scrolled.get(), "nothing scrolls once the user has the target");
		let aimed = std::cell::Cell::new(false);
		let aim = || {
			aimed.set(true);
			Ok(())
		};
		let error =
			report_scroll(0.0, 600.0, before_post, aim, |_, _| Ok(()), |_| Ok(())).unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		assert!(!aimed.get(), "no aiming release once the user has the target");
	}

	#[test]
	fn report_scroll_aims_once_then_posts_the_requested_distance_in_paced_chunks() {
		let posted = std::cell::RefCell::new(Vec::new());
		report_scroll(
			300.0,
			600.0,
			|| {
				posted.borrow_mut().push(("check", 0, 0));
				Ok(())
			},
			|| {
				posted.borrow_mut().push(("aim", 0, 0));
				Ok(())
			},
			|x, y| {
				posted.borrow_mut().push(("wheel", x, y));
				Ok(())
			},
			|gap| {
				posted
					.borrow_mut()
					.push(("wait", i32::try_from(gap.as_millis()).unwrap(), 0));
				Ok(())
			},
		)
		.unwrap();
		let mut expected = vec![("check", 0, 0), ("aim", 0, 0), ("wait", 60, 0)];
		for index in 0..20 {
			if index > 0 {
				expected.push(("wait", 16, 0));
			}
			expected.push(("check", 0, 0));
			expected.push(("wheel", -15, -30));
		}
		assert_eq!(posted.into_inner(), expected);
	}

	#[test]
	fn report_scroll_stops_mid_train_and_keeps_long_distances_in_small_steps() {
		use crate::desktop::error::ErrorCode;
		let wheels = std::cell::Cell::new(0);
		let error = report_scroll(
			0.0,
			300.0,
			|| Ok(()),
			|| Ok(()),
			|_, _| {
				wheels.set(wheels.get() + 1);
				Ok(())
			},
			|gap| {
				if gap == WHEEL_STEP_GAP {
					Err(DesktopError::cancelled("cancelled"))
				} else {
					Ok(())
				}
			},
		)
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::Cancelled);
		assert_eq!(wheels.get(), 1, "a cancel in the first gap stops the train after one event");
		let mut steps = Vec::new();
		report_scroll(
			0.0,
			6000.0,
			|| Ok(()),
			|| Ok(()),
			|x, y| {
				steps.push((x, y));
				Ok(())
			},
			|_| Ok(()),
		)
		.unwrap();
		assert_eq!(steps, vec![(0, -30); 200]);
		// One pixel more still sums exactly, with one step over 30.
		let longer = wheel_steps_within(0, -6001, MAX_REPORT_WHEEL_EVENTS);
		assert_eq!(longer.iter().map(|&(_, y)| y).sum::<i32>(), -6001);
		assert_eq!(longer.iter().map(|&(_, y)| y).min(), Some(-31));
		assert_eq!(longer.len(), 200);
		let mut posted = false;
		report_scroll(
			0.0,
			0.0,
			|| Ok(()),
			|| {
				posted = true;
				Ok(())
			},
			|_, _| Ok(()),
			|_| Ok(()),
		)
		.unwrap();
		assert!(!posted, "a zero scroll aims nothing");
	}

	#[test]
	fn a_native_text_write_refuses_once_its_app_came_forward() {
		use crate::desktop::error::ErrorCode;
		// The window lookup blocks while the user picks the target. The
		// front process must be sampled after that lookup, not before it.
		let front = std::cell::Cell::new(Some(9));
		let error = EntryFront(Some(9))
			.require_behind(
				|| front.get(),
				7,
				|| {
					front.set(Some(7));
					42
				},
			)
			.unwrap_err();
		assert_eq!(error.code, ErrorCode::UserIntervened);
		// Still behind the user, or already the user's own app: the write goes.
		EntryFront(Some(9))
			.require_behind(|| Some(9), 7, || 42)
			.unwrap();
		EntryFront(Some(7))
			.require_behind(|| Some(7), 7, || 42)
			.unwrap();
	}

	#[test]
	fn a_target_that_comes_to_the_front_during_preparation_stops_the_input() {
		// Once the user brings the target forward, the activation step would
		// move the key window of the app they now type into.
		assert!(!left_background(Some(9), 7));
		assert!(left_background(Some(7), 7));
		assert!(left_background(None, 7));
	}

	#[test]
	fn input_into_an_inactive_application_waits_until_it_reports_the_activation() {
		use std::cell::RefCell;
		// The activation flushes an accessibility edit into NSDocument, whose
		// first edit holds the save lock until the run loop turns; a ⌘S queued
		// right behind it blocked TextEdit forever. The app's report of the
		// activation comes from such a turn. Here it reports three polls late.
		let app = RefCell::new((false, 0usize));
		let log = RefCell::new(Vec::new());
		activate_then_await(
			Some(false),
			ACTIVE_STATE_TIMEOUT,
			|| {
				log.borrow_mut().push("activate".to_owned());
				app.borrow_mut().1 = 3;
				Ok(())
			},
			|| {
				let mut app = app.borrow_mut();
				app.1 = app.1.saturating_sub(1);
				app.0 |= app.1 == 0;
				log.borrow_mut().push(format!("reports {}", app.0));
				Some(app.0)
			},
			|| Ok(()),
		)
		.expect("activation");
		assert_eq!(log.into_inner(), ["activate", "reports false", "reports false", "reports true"]);
	}

	#[test]
	fn activation_waits_only_for_a_report_it_can_observe_in_time() {
		let unread = || -> Option<bool> { panic!("no report is awaited") };
		let no_wait = || -> CoreResult<()> { panic!("no poll interval is slept") };
		// An application already active: the activation changes nothing
		// observable, so delivery follows at once.
		activate_then_await(Some(true), ACTIVE_STATE_TIMEOUT, || Ok(()), unread, no_wait)
			.expect("activation");
		// An application that never reports the activation does not stop the
		// input once the bound has passed.
		activate_then_await(Some(false), Duration::ZERO, || Ok(()), || Some(false), no_wait)
			.expect("an unreported activation is not an error");
	}

	#[test]
	fn scroll_deltas_map_down_and_right_to_negative_quartz_axes() {
		assert_eq!(quartz_scroll_deltas(40.0, 300.0).unwrap(), (-40, -300));
		assert_eq!(quartz_scroll_deltas(-40.0, -300.0).unwrap(), (40, 300));
		assert_eq!(quartz_scroll_deltas(0.0, 0.0).unwrap(), (0, 0));
		let error = quartz_scroll_deltas(0.0, -3e9).unwrap_err();
		assert!(error.message.contains("vertical scroll delta -3000000000"), "{}", error.message);
	}

	#[test]
	fn paced_scrolls_go_down_and_right_as_negative_wheel_steps() {
		assert_eq!(scroll_plan(40.0, 300.0).unwrap(), vec![(-4, -30); 10]);
		assert_eq!(scroll_plan(-40.0, -300.0).unwrap(), vec![(4, 30); 10]);
	}

	#[test]
	fn wheel_steps_split_into_bounded_events_that_sum_to_the_request() {
		assert_eq!(wheel_steps(0, -300), vec![(0, -30); 10]);
		assert_eq!(wheel_steps(0, 30), vec![(0, 30)]);
		assert_eq!(wheel_steps(0, 0), Vec::<(i32, i32)>::new());
		// (dx, dy, event count, largest per-axis step allowed)
		for (dx, dy, count, largest) in [
			(0, -31, 2, 30),
			(7, 95, 4, 30),
			(-301, 44, 11, 30),
			(1, -1, 1, 30),
			(0, 1200, 40, 30),
			(0, -1201, 40, 31),
			(-100_003, 2, 40, 2501),
			(i32::MIN, i32::MAX, 40, 53_687_092),
		] {
			let steps = wheel_steps(dx, dy);
			assert_eq!(steps.len(), count, "({dx}, {dy})");
			assert!(
				steps
					.iter()
					.all(|&(x, y)| x.unsigned_abs() <= largest && y.unsigned_abs() <= largest),
				"({dx}, {dy}) exceeded {largest} px per event: {steps:?}"
			);
			assert_eq!(steps.iter().map(|step| step.0).sum::<i32>(), dx);
			assert_eq!(steps.iter().map(|step| step.1).sum::<i32>(), dy);
		}
	}
}
