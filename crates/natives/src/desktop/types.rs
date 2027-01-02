use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;

/// Monitor geometry in both global logical desktop coordinates and composite
/// screenshot pixels.
#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopDisplay {
	pub id:           String,
	pub name:         String,
	pub x:            i32,
	pub y:            i32,
	pub width:        u32,
	pub height:       u32,
	pub scale:        f64,
	pub pixel_x:      u32,
	pub pixel_y:      u32,
	pub pixel_width:  u32,
	pub pixel_height: u32,
	pub is_primary:   bool,
}

/// One capturable top-level window in global logical desktop coordinates.
#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopWindow {
	/// Backend-defined opaque window id, valid as a capture target while the
	/// window lives. Numeric on X11/Win32/macOS; a composite AT-SPI string on
	/// Wayland (e.g. `atspi::1.31:/org/a11y/atspi/accessible/1`). Never parse
	/// it.
	pub id:      String,
	/// Window title; may be empty for untitled windows.
	pub title:   String,
	/// Owning application name.
	pub app:     String,
	/// Owning process id when the platform exposes it.
	pub pid:     Option<u32>,
	pub x:       i32,
	pub y:       i32,
	pub width:   u32,
	pub height:  u32,
	/// Whether the window currently holds input focus.
	pub focused: bool,
}

#[napi(object)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopCapture {
	/// Opaque session-local ID of a usable, target-bound full observation. Zooms
	/// inherit the full frame's ID.
	pub observation_id:    Option<String>,
	/// Process-relative monotonic milliseconds at native acquisition, not
	/// encoding or delivery.
	pub acquired_ms:       f64,
	/// `buffer` for a native sample timestamp; `read` for completion of a
	/// synchronous acquisition.
	pub timestamp_kind:    String,
	/// Verified post-acquisition window descriptor; never copied from a
	/// caller-supplied identity.
	pub observation_owner: Option<super::DesktopObservationOwner>,
	/// Whether a window capture isolated its source rather than cropping a
	/// shared display.
	pub window_isolated:   Option<bool>,
	#[cfg_attr(feature = "desktop-helper", serde(skip))]
	pub data:              Uint8Array,
	pub width:             u32,
	pub height:            u32,
	/// Pre-scaling capture width in native pixels; equals `width` when unscaled.
	pub source_width:      u32,
	/// Pre-scaling capture height in native pixels; equals `height` when
	/// unscaled.
	pub source_height:     u32,
	/// Dimensions of the full screenshot coordinate frame used by pointer input.
	pub coordinate_width:  u32,
	pub coordinate_height: u32,
	/// Region in the full screenshot's coordinates; zoom pixels are not input
	/// coordinates.
	pub region:            Option<CaptureRegion>,
	pub target:            String,
	pub displays:          Vec<DesktopDisplay>,
	pub backend:           String,
	pub display_server:    Option<String>,
	/// The user session was unavailable when this frame was taken. On macOS,
	/// a display capture shows the lock screen and a window capture its last
	/// frame. Windows also detects disconnected sessions and secure desktops.
	pub screen_locked:     bool,
	/// The target window appeared fully covered around this frame, and its app
	/// can stop drawing while covered (Chromium on Windows), so the frame may
	/// be stale.
	pub covered:           bool,
}

#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopCapabilities {
	pub backend: String,
	pub display_server: Option<String>,
	pub capture: bool,
	pub input: bool,
	pub ax: bool,
	pub background_window_input: bool,
	/// Whether window input accepts `takeover: true` (briefly activate the
	/// target and post real input).
	pub takeover: bool,
	pub applications: bool,
	pub menus: bool,
	pub held_input: bool,
	pub spaces: bool,
	/// Native global Escape cancellation of takeover input (`takeover: true`,
	/// held control, desktop/display-level input, raises, activating launches).
	/// Without held control, background window input never watches the user's
	/// keys; it and Wayland stop only through the host interrupt. False on
	/// macOS while `secureInput` holds: the Escape monitor then sees no keys.
	pub global_escape: bool,
	/// Secure Event Input is on (a focused password field, or a terminal's
	/// secure keyboard entry): macOS hides every key from event monitors, so
	/// the user's Escape and typing go unseen. Only macOS detects this.
	pub secure_input: bool,
	/// The app holding secure input, when macOS names its process.
	pub secure_input_app: Option<String>,
	pub capture_permission: String,
	pub input_permission: String,
	pub ax_permission: String,
	/// Displays capture and coordinate input can use; absent while the backend
	/// cannot tell yet: Wayland learns its monitor from the first capture.
	pub display_count: Option<u32>,
	/// The session is locked, or on Windows disconnected or on a secure
	/// desktop. Linux reports `false`.
	pub screen_locked: bool,
	/// The display is asleep, so nothing can be captured until it wakes. Only
	/// macOS detects this; other backends report `false`.
	pub display_asleep: bool,
}

impl DesktopCapabilities {
	pub(crate) fn unavailable() -> Self {
		Self {
			backend: "unavailable".to_string(),
			display_server: None,
			capture: false,
			input: false,
			ax: false,
			background_window_input: false,
			takeover: false,
			applications: super::applications::supported(),
			menus: false,
			held_input: false,
			spaces: false,
			global_escape: false,
			secure_input: false,
			secure_input_app: None,
			capture_permission: "unavailable".to_string(),
			input_permission: "unavailable".to_string(),
			ax_permission: "unavailable".to_string(),
			display_count: Some(0),
			screen_locked: false,
			display_asleep: false,
		}
	}
}

/// Lock and display-sleep state of the user session, read live per call.
/// macOS detects both; Windows detects lock state; Linux reports both false.
#[napi(object, js_name = "DesktopScreenState")]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct ScreenState {
	#[napi(js_name = "screenLocked")]
	#[cfg_attr(feature = "desktop-helper", serde(rename = "screenLocked"))]
	pub locked:         bool,
	pub display_asleep: bool,
}

impl ScreenState {
	/// Sentence appended to a failure while the session is locked or the
	/// display is asleep, so the model learns why instead of guessing.
	pub(crate) const fn failure_note(self) -> Option<&'static str> {
		match (self.locked, self.display_asleep) {
			(true, true) => Some("the screen is locked and the display is asleep"),
			(true, false) => Some("the screen is locked"),
			(false, true) => Some("the display is asleep"),
			(false, false) => None,
		}
	}
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopSessionOptions {
	pub display:         Option<String>,
	/// Sessions created with the same key share one physical-Escape stop
	/// count, which `desktopEscapeStops` reads after they close.
	pub escape_stop_key: Option<String>,
	/// The registry id of the agent this session acts for, named to other
	/// sessions that wait for its input/focus control.
	pub agent_id:        Option<String>,
	/// Show the animated agent cursor where this session's pointer input
	/// lands (default true; `false` turns it off).
	pub agent_cursor:    Option<bool>,
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct CaptureCaps {
	pub max_width:  Option<u32>,
	pub max_height: Option<u32>,
}

/// Rectangle in pixels of the most recent full screenshot of the same target.
#[napi(object)]
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct CaptureRegion {
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct PointerOptions {
	pub button:       Option<String>,
	pub count:        Option<u32>,
	pub modifiers:    Option<Vec<String>>,
	/// Arbitrary keys held for the duration of a drag.
	pub keys:         Option<Vec<String>>,
	/// Briefly activate the target window and post real input instead of the
	/// default background delivery.
	pub takeover:     Option<bool>,
	/// With `takeover`, hand focus back to the user's app even if they typed
	/// or clicked during the action; only a third app they switched to keeps
	/// it. The host sets this when it reruns a refused background action.
	pub return_focus: Option<bool>,
	/// Item path to choose in the menu a click opens, matched like a menu-bar
	/// path, e.g. a context menu's `["Add to", "Fonts"]`; the call opens the
	/// menu, presses the item and returns with the menu closed.
	pub menu:         Option<Vec<String>>,
	/// Refuse a background left click that lands on a control that opens a
	/// menu (on macOS a menu button or popup button), or a drag that starts on
	/// one, with `BackgroundUnavailable` before anything is sent. The host sets
	/// this when the user refuses foreground takeover: an open menu takes their
	/// keyboard.
	pub refuse_menu:  Option<bool>,
}

#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct HoldOptions {
	/// Duration in seconds, from zero through 100.
	pub duration:     f64,
	pub button:       Option<String>,
	pub keys:         Option<Vec<String>>,
	pub takeover:     Option<bool>,
	/// With `takeover`, hand focus back to the user's app even after their
	/// input during the hold; see `PointerOptions.returnFocus`.
	pub return_focus: Option<bool>,
	/// Refuse a background left hold that starts on a control that opens a
	/// menu; see `PointerOptions.refuseMenu`.
	pub refuse_menu:  Option<bool>,
}

/// Where focus ended after a takeover input call.
///
/// Input calls resolve to it on macOS, Windows and X11 when they took over, as
/// the window server (on X11, the window manager's active window) reports it;
/// an X11 window manager that names no active window, other backends and
/// background delivery resolve to `null`.
#[napi(object)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopFocusReturn {
	/// Whether the takeover handed the front back to the app front before it.
	pub handed_back:  bool,
	/// The process front before the takeover.
	pub previous_pid: Option<u32>,
	/// The process front once the takeover ended; absent when unreadable.
	pub front_pid:    Option<u32>,
	/// What a macOS takeover did with the user's keyboard; absent elsewhere and
	/// when it did not reach the hand-back.
	pub keyboard:     Option<DesktopKeyboardReturn>,
}

/// What a macOS takeover did to give the user back their keyboard. Nothing
/// outside an app can see which of its windows is key, so these name what was
/// sent, not a key state that was observed.
#[napi(string_enum)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub enum DesktopKeyboardReturn {
	/// The window that was key when the takeover began was made key again.
	#[napi(value = "handedBack")]
	HandedBack,
	/// The user clicked, used a shortcut or switched during the takeover, so
	/// nothing was sent over their choice.
	#[napi(value = "leftAsChosen")]
	LeftAsChosen,
	/// The user's app never left the front (the target was another of its
	/// windows) and still reported its key window, so nothing was sent.
	#[napi(value = "kept")]
	Kept,
	/// The user's app showed no window: only its front status came back.
	#[napi(value = "frontOnly")]
	FrontOnly,
	/// macOS refused the hand-back or the user's last input was still being
	/// read, so their window was not made key.
	#[napi(value = "notSent")]
	NotSent,
}

/// What a drag call did: made a text selection, or posted input.
#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopDragResult {
	/// The selection a macOS background left drag across the text of one
	/// native text element made through accessibility, read back; absent when
	/// the drag was posted as input.
	pub selection:    Option<AxTextSelection>,
	/// Where focus ended when the drag ran in takeover; see
	/// [`DesktopFocusReturn`].
	pub focus_return: Option<DesktopFocusReturn>,
	/// What the drag found about its outcome that it does not show by itself:
	/// on macOS, the value a web slider with no thumb position reads after the
	/// drag or after a press on its track at the path's end, and the
	/// straight-line value under the path's end when the two differ.
	pub note:         Option<String>,
}

/// What a typing call did.
#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopTypeResult {
	/// Why the text was sent but the target may not have read it: Windows
	/// takeover typing did not see it read before focus went back, or the
	/// target of Windows background typing did not answer, or could not be
	/// asked before the run ended. Absent otherwise, and on backends that
	/// check neither.
	pub unconfirmed:  Option<String>,
	/// Where focus ended when typing ran in takeover; see
	/// [`DesktopFocusReturn`].
	pub focus_return: Option<DesktopFocusReturn>,
}

#[napi(object)]
#[derive(Debug, Clone, Copy)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopControlState {
	pub active: bool,
}

#[napi(object)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopObservation {
	pub capture:       DesktopCapture,
	pub accessibility: AxSnapshot,
}

#[napi(object)]
#[derive(Debug, Clone, Copy)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopPoint {
	pub x: f64,
	pub y: f64,
}

#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxNode {
	#[napi(js_name = "ref")]
	#[cfg_attr(feature = "desktop-helper", serde(rename = "ref"))]
	pub ref_:        String,
	pub role:        String,
	pub native_role: String,
	pub title:       Option<String>,
	pub value:       Option<String>,
	pub description: Option<String>,
	pub enabled:     bool,
	pub focused:     bool,
	pub x:           Option<f64>,
	pub y:           Option<f64>,
	pub width:       Option<f64>,
	pub height:      Option<f64>,
	pub actions:     Option<Vec<String>>,
	pub child_count: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxSnapshot {
	pub text:       String,
	pub node_count: u32,
	pub truncated:  bool,
	/// The window appeared fully covered around the read, and its app can stop
	/// updating its tree while covered (Chromium on Windows), so the tree may
	/// be stale.
	pub covered:    bool,
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxSnapshotOptions {
	pub max_depth: Option<u32>,
	pub max_nodes: Option<u32>,
	pub all:       Option<bool>,
}

#[napi(object)]
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxQuery {
	pub role:  Option<String>,
	pub title: Option<String>,
	pub value: Option<String>,
	pub limit: Option<u32>,
}

/// What `axFind` matched, and how much of the window the search read: an
/// empty or short `nodes` proves absence only when `complete`.
#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxFindResult {
	/// Matching elements in tree order, at most the query's `limit`.
	pub nodes:     Vec<AxNode>,
	/// Every element under the window was read with every property: no
	/// budget stopped the walk, no element kept children unread and none
	/// failed to read. Elements the app destroyed mid-walk are absent, not
	/// unread. Stopping at `limit` matches does not clear it.
	pub complete:  bool,
	/// Elements read.
	pub visited:   u32,
	/// The node or depth budget stopped the walk, or an element had more
	/// children than were read.
	pub truncated: bool,
	/// Elements known to be unread: children left under oversized elements
	/// plus elements that failed to read. A budget stop leaves an uncounted
	/// remainder besides.
	pub unread:    u32,
}

/// Where `axSelectText` looks for its text and what it selects there.
#[napi(object)]
#[derive(Debug, Clone, Default)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Deserialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxSelectTextOptions {
	/// Text that must directly precede the match.
	pub prefix: Option<String>,
	/// Text that must directly follow the match.
	pub suffix: Option<String>,
	/// `text` (default) selects the match; `start` and `end` place a caret.
	pub select: Option<String>,
}

/// The selection read back after `axSelectText`, in UTF-16 code units.
#[napi(object)]
#[derive(Debug, Clone)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct AxTextSelection {
	pub start:   u32,
	pub length:  u32,
	/// The selected text, empty for a caret.
	pub text:    String,
	/// Whether the element is focused in its app: typing and AX insertion
	/// act on the focused element.
	pub focused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
	Desktop,
	/// Canonical target key, including the reserved `display:` prefix.
	Display(String),
	Window(String),
}

impl Target {
	pub(crate) fn parse(value: &str) -> Self {
		if value.eq_ignore_ascii_case("desktop") {
			Self::Desktop
		} else if let Some(selector) = value.strip_prefix("display:") {
			let selector = selector.trim();
			let selector = if selector.eq_ignore_ascii_case("active") || selector.is_empty() {
				"active"
			} else if selector.eq_ignore_ascii_case("all") {
				"all"
			} else {
				selector
			};
			Self::Display(format!("display:{selector}"))
		} else {
			Self::Window(value.to_string())
		}
	}

	pub(crate) fn key(&self) -> &str {
		match self {
			Self::Desktop => "desktop",
			Self::Window(id) | Self::Display(id) => id,
		}
	}

	pub(crate) fn display_selector(&self) -> Option<DisplaySelector> {
		match self {
			Self::Display(key) => {
				Some(DisplaySelector::parse(Some(key["display:".len()..].to_string())))
			},
			_ => None,
		}
	}
}

#[derive(Debug, Clone)]
pub enum DisplaySelector {
	Active,
	All,
	Id(String),
}

impl DisplaySelector {
	pub(crate) fn parse(display: Option<String>) -> Self {
		match display.as_deref().map(str::trim) {
			None | Some("") => Self::Active,
			Some(value) if value.eq_ignore_ascii_case("active") => Self::Active,
			Some(value) if value.eq_ignore_ascii_case("all") => Self::All,
			Some(id) => Self::Id(id.to_string()),
		}
	}

	pub(crate) fn select(
		&self,
		mut displays: Vec<DesktopDisplay>,
		focused: Option<&DesktopWindow>,
	) -> super::error::CoreResult<Vec<DesktopDisplay>> {
		match self {
			Self::All => {},
			Self::Id(id) => displays.retain(|display| display.id == *id),
			Self::Active => {
				let selected = focused
					.and_then(|window| {
						displays
							.iter()
							.enumerate()
							.map(|(index, display)| {
								let left = i64::from(window.x).max(i64::from(display.x));
								let top = i64::from(window.y).max(i64::from(display.y));
								let right = (i64::from(window.x) + i64::from(window.width))
									.min(i64::from(display.x) + i64::from(display.width));
								let bottom = (i64::from(window.y) + i64::from(window.height))
									.min(i64::from(display.y) + i64::from(display.height));
								let area = (right - left).max(0) as u64 * (bottom - top).max(0) as u64;
								(index, area, display.is_primary)
							})
							.filter(|(_, area, _)| *area > 0)
							.max_by_key(|(_, area, primary)| (*area, *primary))
							.map(|(index, ..)| index)
					})
					.or_else(|| displays.iter().position(|display| display.is_primary))
					.or_else(|| (!displays.is_empty()).then_some(0));
				if let Some(index) = selected {
					let display = displays.swap_remove(index);
					displays.clear();
					displays.push(display);
				}
			},
		}
		if displays.is_empty() {
			return Err(match self {
				Self::Id(id) => super::error::DesktopError::invalid_target(format!(
					"selected display id '{id}' is not active"
				)),
				Self::Active | Self::All => {
					super::error::DesktopError::capture_failed("no active displays were found")
				},
			});
		}
		Ok(displays)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn display(id: &str, x: i32, primary: bool) -> DesktopDisplay {
		DesktopDisplay {
			id: id.to_string(),
			name: id.to_string(),
			x,
			y: 0,
			width: 100,
			height: 100,
			scale: 1.0,
			pixel_x: 0,
			pixel_y: 0,
			pixel_width: 100,
			pixel_height: 100,
			is_primary: primary,
		}
	}

	#[test]
	fn display_keys_never_alias_windows_or_the_root_desktop() {
		assert!(matches!(Target::parse("display:active"), Target::Display(_)));
		assert_eq!(Target::parse("display:ACTIVE").key(), "display:active");
		assert_eq!(Target::parse("display:all").key(), "display:all");
		assert_eq!(Target::parse("display:screen-1").key(), "display:screen-1");
		assert_eq!(Target::parse("screen-1").key(), "screen-1");
		assert!(matches!(Target::parse("screen-1"), Target::Window(_)));
		assert_ne!(Target::parse("display:active"), Target::parse("desktop"));
	}

	#[test]
	fn active_default_selects_largest_focused_window_intersection_with_primary_fallback() {
		assert!(matches!(DisplaySelector::parse(None), DisplaySelector::Active));
		assert!(matches!(DisplaySelector::parse(Some("active".into())), DisplaySelector::Active));
		let displays = vec![display("left", -100, true), display("right", 0, false)];
		let window = DesktopWindow {
			id:      "window".into(),
			title:   String::new(),
			app:     String::new(),
			pid:     None,
			x:       -10,
			y:       10,
			width:   70,
			height:  50,
			focused: true,
		};
		let selected = DisplaySelector::Active
			.select(displays.clone(), Some(&window))
			.unwrap();
		assert_eq!(selected[0].id, "right");
		let selected = DisplaySelector::Active
			.select(displays.clone(), None)
			.unwrap();
		assert_eq!(selected[0].id, "left");
		let offscreen = DesktopWindow { x: 1000, ..window };
		assert_eq!(
			DisplaySelector::Active
				.select(displays.clone(), Some(&offscreen))
				.unwrap()[0]
				.id,
			"left"
		);
		assert_eq!(
			DisplaySelector::parse(Some("all".into()))
				.select(displays.clone(), None)
				.unwrap()
				.len(),
			2
		);
		assert_eq!(
			DisplaySelector::parse(Some("right".into()))
				.select(displays.clone(), None)
				.unwrap()[0]
				.id,
			"right"
		);
		assert!(
			DisplaySelector::Id("missing".into())
				.select(displays, None)
				.is_err()
		);
	}
}
