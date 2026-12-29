use std::time::{Duration, Instant};

use image::RgbaImage;

use super::{
	ax::{AxBounds, AxHandle, AxProps, WalkBounds},
	control::OperationToken,
	error::{CoreResult, DesktopError, ErrorCode},
	frame::FrameGeometry,
	input_settle::{self, InputSettle},
	keys::KeyName,
	menus::DesktopMenuItem,
	text_range::TextSelectRequest,
	types::{
		AxTextSelection, CaptureCaps, DesktopCapabilities, DesktopDisplay, DesktopWindow,
		DisplaySelector, ScreenState, Target,
	},
};

/// The macOS action an AX `perform` action names, which runs whichever of
/// the element's own actions matches it regardless of case: `press`, `raise`
/// and `showmenu` (or `show_menu`) name `AXPress`, `AXRaise` and
/// `AXShowMenu`, and any other name gains an `AX` prefix unless it starts with
/// one in any case. The tool's refusals of foreground actions name them by the
/// same rule.
pub(crate) fn native_action_name(action: &str) -> String {
	let action = action.trim();
	match action.to_ascii_lowercase().as_str() {
		"press" => "AXPress".to_owned(),
		"raise" => "AXRaise".to_owned(),
		"showmenu" | "show_menu" => "AXShowMenu".to_owned(),
		lower if lower.starts_with("ax") => format!("AX{}", &action[2..]),
		_ => format!("AX{action}"),
	}
}

/// Whether an AX `perform` action names a raise, so a raise that arms the
/// physical-Escape stop is exactly a raise that runs as `AXRaise`.
pub(crate) fn is_raise_action(action: &str) -> bool {
	native_action_name(action).eq_ignore_ascii_case("AXRaise")
}

/// How window-targeted input reaches its target.
///
/// `Background` avoids deliberate activation and physical pointer movement;
/// unsupported routes refuse, and detected focus side effects surface as
/// potentially delivered input. `Foreground` is the explicit `takeover: true`
/// escalation: it activates the target and restores state where the OS allows,
/// without overwriting a newer user focus choice. `ForegroundReturnFocus`
/// (`takeover` with `returnFocus`) is the host's own rerun of a refused
/// background action: it hands focus back to the user's app even after the user
/// clicked or pressed a shortcut meanwhile, and leaves it only on a third app
/// the user switched to. Backends that cannot tell the two apart treat it as
/// `Foreground`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DeliveryMode {
	#[default]
	Background,
	Foreground,
	ForegroundReturnFocus,
}

impl DeliveryMode {
	pub(crate) const fn from_takeover(takeover: Option<bool>) -> Self {
		if matches!(takeover, Some(true)) {
			Self::Foreground
		} else {
			Self::Background
		}
	}

	/// Upgrades a foreground mode to return focus; background stays background.
	pub(crate) const fn returning_focus(self, return_focus: bool) -> Self {
		match self {
			Self::Foreground if return_focus => Self::ForegroundReturnFocus,
			mode => mode,
		}
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MouseButton {
	#[default]
	Left,
	Right,
	Middle,
}

impl MouseButton {
	pub(crate) fn parse(value: Option<&str>) -> CoreResult<Self> {
		match value.map(str::trim) {
			None => Ok(Self::Left),
			Some(value) if value.eq_ignore_ascii_case("left") => Ok(Self::Left),
			Some(value) if value.eq_ignore_ascii_case("right") => Ok(Self::Right),
			Some(value) if value.eq_ignore_ascii_case("middle") => Ok(Self::Middle),
			Some(value) => Err(DesktopError::input_failed(format!("unknown button '{value}'"))),
		}
	}
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Modifiers {
	pub ctrl:  bool,
	pub alt:   bool,
	pub shift: bool,
	pub meta:  bool,
}

#[derive(Debug, Clone)]
pub enum PointerEvent {
	Click {
		x:         f64,
		y:         f64,
		button:    MouseButton,
		count:     u32,
		modifiers: Modifiers,
	},
	Move {
		x: f64,
		y: f64,
	},
	Drag {
		path:      Vec<(f64, f64)>,
		button:    MouseButton,
		modifiers: Modifiers,
		keys:      Vec<KeyName>,
	},
	Hold {
		x:        f64,
		y:        f64,
		button:   MouseButton,
		keys:     Vec<KeyName>,
		duration: Duration,
	},
	/// `dx`/`dy` are pixels on every platform (positive: right/down); backends
	/// that scroll by wheel notch convert them with [`wheel_notches`].
	Scroll {
		x:  f64,
		y:  f64,
		dx: f64,
		dy: f64,
	},
}

/// Pixels a wheel notch stands for where input scrolls by notch.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) const PIXELS_PER_WHEEL_NOTCH: f64 = 100.0;

/// Signed wheel notches for a scroll of `delta` pixels on backends that scroll
/// by notch (Windows, X11): one per [`PIXELS_PER_WHEEL_NOTCH`], rounded to
/// the nearest, and at least one for any nonzero delta so a small scroll
/// still moves. Saturates at `i32::MAX` notches.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn wheel_notches(delta: f64) -> i32 {
	if delta.abs() < f64::EPSILON {
		0
	} else {
		let magnitude = ((delta.abs() + PIXELS_PER_WHEEL_NOTCH / 2.0) / PIXELS_PER_WHEEL_NOTCH)
			.floor()
			.max(1.0);
		delta.signum() as i32 * magnitude.min(f64::from(i32::MAX)) as i32
	}
}

/// Most wheel notches one Linux scroll sends per axis (27,300 px), the
/// Windows background wheel's limit, so an oversized delta is refused instead
/// of turning the wheel for minutes.
#[cfg(target_os = "linux")]
pub(crate) const MAX_WHEEL_NOTCHES: u32 = 273;

/// A held prevent-idle-display-sleep assertion; dropping it releases it.
pub type DisplayAwakeHold = Box<dyn Send>;

/// Keyboard input addressed to one accessibility element.
#[derive(Debug, Clone)]
pub enum ElementInput {
	Text(String),
	Chord(Vec<KeyName>),
}

/// Where an application's keyboard focus is, read when an element it was
/// given to did not report holding it.
#[derive(Clone, Default)]
pub struct KeyboardFocus {
	/// The window holding keyboard focus, when it can be identified.
	pub window:  Option<String>,
	/// The application's focused element, when it reports one.
	pub element: Option<AxHandle>,
}

/// Outcome of keyboard input addressed to an element.
pub enum ElementDelivery {
	Delivered,
	/// The element never reported keyboard focus; no keys were sent.
	#[cfg_attr(
		not(target_os = "macos"),
		allow(dead_code, reason = "only macOS reads which element holds keyboard focus")
	)]
	Unfocused(KeyboardFocus),
}

/// How a click is sent, as `win.click` and `el.click` ask for it.
#[derive(Debug, Clone, Copy)]
pub struct ClickOptions<'a> {
	pub button:      MouseButton,
	pub count:       u32,
	pub modifiers:   Modifiers,
	/// The item path to choose in the menu the click opens.
	pub menu:        Option<&'a [String]>,
	/// Refuse a background click that would open a control's menu.
	pub refuse_menu: bool,
	pub mode:        DeliveryMode,
}

impl ClickOptions<'_> {
	/// The click at `(x, y)`.
	pub const fn at(&self, x: f64, y: f64) -> PointerEvent {
		PointerEvent::Click {
			x,
			y,
			button: self.button,
			count: self.count,
			modifiers: self.modifiers,
		}
	}

	/// Sends the click `event` to `target`, choosing [`Self::menu`] in the menu
	/// it opens when that is set. With [`Self::refuse_menu`], a background
	/// click that would open a control's menu is refused first
	/// ([`Backend::refuse_menu_press`]).
	pub fn send<B: Backend + ?Sized>(
		&self,
		backend: &mut B,
		target: &Target,
		event: PointerEvent,
		frame: &FrameGeometry,
		token: &OperationToken,
	) -> CoreResult<()> {
		if let Some(path) = self.menu {
			return backend.pointer_menu(target, event, path, frame, self.mode, token);
		}
		if self.checks_menu_press() {
			backend.refuse_menu_press(target, &event)?;
		}
		backend.pointer(target, event, frame, self.mode, token)
	}

	/// Whether [`Self::send`] asks [`Backend::refuse_menu_press`] first: a
	/// background click without a menu path, with [`Self::refuse_menu`] set.
	pub fn checks_menu_press(&self) -> bool {
		self.menu.is_none() && refuses_menu_press(self.refuse_menu, self.mode)
	}
}

/// Whether input asked to `refuse` a control's menu is refused before a press
/// that would open one: only in the background, where an open menu would take
/// the user's keyboard ([`Backend::refuse_menu_press`]).
pub fn refuses_menu_press(refuse: bool, mode: DeliveryMode) -> bool {
	refuse && mode == DeliveryMode::Background
}

/// The [`locate_element_click`] error for an element without bounds; the
/// worker names the element's ref in it.
pub const NO_CLICKABLE_BOUNDS: &str = "the element has no clickable bounds";

/// Where `click` goes on `element`: its owning window and a point on it.
/// Both are read from the element's application.
pub fn locate_element_click<B: Backend + ?Sized>(
	backend: &mut B,
	element: &AxHandle,
	click: &ClickOptions,
) -> CoreResult<(Target, PointerEvent)> {
	let ax = backend.ax().ok_or_else(DesktopError::ax_unsupported)?;
	let bounds = ax
		.props(element)?
		.bounds
		.ok_or_else(|| DesktopError::ax_failed(NO_CLICKABLE_BOUNDS))?;
	let (x, y) = ax.click_point(element, bounds, click.mode)?;
	let windows = backend.windows()?;
	// Desktop refs and parent traversal can leave the snapshot's original
	// window; only the live element can establish ownership.
	let ax = backend.ax().ok_or_else(DesktopError::ax_unsupported)?;
	let id = ax.window_id(element, &windows)?;
	let event = click.at(x, y);
	super::cursor::announce_element_click(&event, windows.iter().find(|w| w.id == id));
	Ok((Target::Window(id), event))
}

pub trait Backend: Send {
	/// True only when the explicit scoped path can capture a window without
	/// unrelated pixels.
	fn window_capture_isolated(&self) -> bool {
		false
	}
	/// Ordinary screenshot paths need not offer the stronger private-window
	/// guarantee.
	fn legacy_window_isolated(&self) -> bool {
		false
	}
	/// Can a specifically selected display be sampled repeatedly without
	/// widening/reopening its source?
	fn display_feed_supported(&self) -> bool {
		true
	}
	/// Refuse a protected or changed interactive OS session before and after a
	/// scoped read.
	fn validate_scoped_session(&mut self) -> CoreResult<()> {
		Ok(())
	}
	fn validate_observation_layout(&mut self, frame: &FrameGeometry) -> CoreResult<()> {
		self.validate_frame_layout(frame)
	}
	fn validate_isolated_window(
		&mut self,
		_window: &DesktopWindow,
		_frame: &FrameGeometry,
	) -> CoreResult<()> {
		Ok(())
	}
	/// Sample one specifically authorized source; a failed window capture must
	/// never fall back to the desktop.
	fn capture_scoped(
		&mut self,
		target: &Target,
		caps: &CaptureCaps,
		base: Option<&FrameGeometry>,
		_owner: Option<&DesktopWindow>,
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<(RgbaImage, FrameGeometry, super::observation::Acquisition)> {
		if matches!(target, Target::Window(_)) && !self.legacy_window_isolated() {
			return Err(DesktopError::unsupported("this backend has no isolated window image source"));
		}
		check()?;
		let selector = base
			.and_then(FrameGeometry::capture_selector)
			.or_else(|| target.display_selector());
		let (pixels, geometry) = self.capture(target, caps, selector.as_ref())?;
		let acquired = geometry
			.source_acquired
			.unwrap_or_else(super::observation::Acquisition::now);
		check()?;
		Ok((pixels, geometry, acquired))
	}
	fn gesture_route(
		&mut self,
		_window: &DesktopWindow,
	) -> CoreResult<Box<dyn super::gesture::Route>> {
		Err(DesktopError::unsupported("no strict window gesture route on this desktop"))
	}
	#[cfg(target_os = "linux")]
	fn viewer_owner_pid(&mut self, _id: &str) -> CoreResult<u32> {
		Err(DesktopError::unsupported("no server-attested viewer owner"))
	}
	fn capabilities(&mut self) -> DesktopCapabilities;
	fn displays(&mut self) -> CoreResult<Vec<DesktopDisplay>>;
	fn windows(&mut self) -> CoreResult<Vec<DesktopWindow>>;
	/// Logical bounds and owner of one exact visible window. This route
	/// neither acquires pixels nor asks for screen recording permission.
	fn canvas_window(&mut self, id: &str) -> CoreResult<DesktopWindow> {
		self
			.windows()?
			.into_iter()
			.find(|w| w.id == id)
			.ok_or_else(|| {
				DesktopError::window_not_found(format!("canvas window '{id}' was not found"))
			})
	}
	fn canvas_logical_size(&mut self, w: &DesktopWindow) -> CoreResult<(u32, u32)> {
		Ok((w.width, w.height))
	}
	/// Platform-specific protection/visibility checks before presenting over a
	/// window. A private logical scene does not require access to its pixels.
	fn validate_canvas_presentation_window(&mut self, _w: &DesktopWindow) -> CoreResult<()> {
		Ok(())
	}
	/// Whether display captures leave out this process's annotation overlay
	/// windows (`presenter::overlay_windows`), so they may run while one is
	/// visible.
	fn display_capture_excludes_overlay(&self) -> bool {
		false
	}
	/// A minimized window's exact accessibility root, for inspection only.
	/// This never adds a window to the roster used for input or menu dispatch.
	fn minimized_root(
		&mut self,
		_id: &str,
		_retained: Option<&AxHandle>,
	) -> CoreResult<Option<super::ax::WindowRoot>> {
		Ok(None)
	}
	/// The process owning window `id`, found even when the window is off the
	/// current Space, without listing every window.
	#[cfg(target_os = "macos")]
	fn window_app(&mut self, id: &str) -> Option<libc::pid_t>;
	/// The name of process `pid`'s application.
	#[cfg(target_os = "macos")]
	fn app_name(&mut self, pid: libc::pid_t) -> String;
	/// The process that draws window `id` of process `pid` and takes the
	/// user's input there, such as `openAndSavePanelService` for a system Open
	/// or Save panel; `pid` itself when the window draws its own content or
	/// cannot be read.
	#[cfg(target_os = "macos")]
	fn window_input(&mut self, id: &str, pid: libc::pid_t) -> libc::pid_t;
	/// Live lock and display-sleep state; `display` narrows the sleep check to
	/// the display a request targets, else the session's. Backends that cannot
	/// tell report both as false.
	fn screen_state(&mut self, _display: Option<&DisplaySelector>) -> ScreenState {
		ScreenState::default()
	}
	/// Whether window `id` appears fully covered and its app can stop drawing
	/// and updating its tree while covered, so both may be stale. Backends
	/// that do not detect it report false.
	fn window_covered(&mut self, _id: &str) -> bool {
		false
	}
	/// Waits, before a window or element takeover takes the input lease,
	/// until the backend lets it start: X11, macOS and Windows wait for the
	/// user to pause. Backends that see no user input admit it at once.
	fn admit_takeover(&mut self) -> CoreResult<()> {
		Ok(())
	}
	/// With the lease held: whether the last [`Self::admit_takeover`] still
	/// holds (on X11 and macOS, the user has pressed nothing since; on Windows,
	/// the session has had no input but OMP's).
	fn takeover_admitted(&mut self) -> CoreResult<bool> {
		Ok(true)
	}
	/// Start the platform's prevent-idle-display-sleep assertion, held until the
	/// returned guard drops. Backends without one return `None`.
	fn hold_display_awake(&mut self) -> Option<DisplayAwakeHold> {
		None
	}
	/// Undo what the session changed on the desktop when the session closes,
	/// reporting what could not be undone; dropping the backend only tries.
	fn close(&mut self) -> CoreResult<()> {
		Ok(())
	}
	/// Why `target` is missing from the last [`Self::windows`] when that is
	/// not because the window closed, such as an application that did not
	/// answer the listing.
	fn missing_window(&self, _target: &Target) -> Option<DesktopError> {
		None
	}
	/// Explicit display keyboard input must establish the focused surface's
	/// real global monitor, not infer it from window-relative coordinates.
	fn focused_keyboard_window(&mut self) -> CoreResult<DesktopWindow> {
		self
			.windows()?
			.into_iter()
			.find(|window| window.focused)
			.ok_or_else(|| {
				DesktopError::invalid_target("no focused window was found for display keyboard input")
			})
	}
	/// Refuses every pointer and keyboard input call when this desktop has no
	/// input route at all. Callers ask before waiting for the input lease or
	/// resolving the call's target or frame, which would otherwise refuse with
	/// a step the call can never get past, such as taking a screenshot first.
	fn refuse_input(&mut self) -> CoreResult<()> {
		Ok(())
	}
	fn validate_frame_layout(&mut self, frame: &FrameGeometry) -> CoreResult<()> {
		let displays = self.displays().map_err(|error| {
			DesktopError::invalid_coordinate_frame(format!(
				"cannot establish current display layout: {error}"
			))
		})?;
		frame.validate_layout(&displays)
	}
	fn capture(
		&mut self,
		target: &Target,
		caps: &CaptureCaps,
		selector: Option<&DisplaySelector>,
	) -> CoreResult<(RgbaImage, FrameGeometry)>;
	fn pointer(
		&mut self,
		target: &Target,
		ev: PointerEvent,
		frame: &FrameGeometry,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()>;
	/// A drag `ev` made as a text selection instead of pointer input, as a
	/// macOS background left drag across one native text element is; `None`
	/// when `ev` is to be posted through [`Self::pointer`].
	fn drag_selection(
		&mut self,
		_target: &Target,
		_ev: &PointerEvent,
		_mode: DeliveryMode,
		_token: &OperationToken,
	) -> CoreResult<Option<AxTextSelection>> {
		Ok(None)
	}
	/// [`Self::pointer`] for a click that opens a menu, then chooses the item
	/// at `path` in that menu before returning.
	fn pointer_menu(
		&mut self,
		_target: &Target,
		_ev: PointerEvent,
		_path: &[String],
		_frame: &FrameGeometry,
		_mode: DeliveryMode,
		_token: &OperationToken,
	) -> CoreResult<()> {
		Err(DesktopError::new(
			ErrorCode::Unsupported,
			"choosing a menu item in the click that opens the menu is available only on macOS",
		))
	}
	/// Refuses, before anything is sent, background pointer input `ev` on
	/// `target` whose left press would open a control's menu: a click that
	/// lands on one, or a mouse hold or drag that starts there. Only macOS opens
	/// one for a plain background press (a menu button or popup button), so
	/// other backends accept every press.
	fn refuse_menu_press(&mut self, _target: &Target, _ev: &PointerEvent) -> CoreResult<()> {
		Ok(())
	}
	fn type_text(
		&mut self,
		target: &Target,
		text: &str,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()>;
	fn key_chord(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()>;
	/// Types or presses `input` into `element`, a live element, in the window
	/// that holds it. The backend looks that window up itself, so it can read
	/// what it needs about the user's state before the lookup reaches the
	/// element's application. Backends that cannot read which element holds
	/// keyboard focus focus it and send through the window's keyboard path.
	fn element_input(
		&mut self,
		element: &AxHandle,
		input: &ElementInput,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<ElementDelivery> {
		let windows = self.windows()?;
		let ax = self.ax().ok_or_else(DesktopError::ax_unsupported)?;
		let target = Target::Window(ax.window_id(element, &windows)?);
		ax.focus(element)?;
		match input {
			ElementInput::Text(text) => self.type_text(&target, text, mode, token)?,
			ElementInput::Chord(keys) => self.key_chord(&target, keys, mode, token)?,
		}
		Ok(ElementDelivery::Delivered)
	}
	/// Clicks `element`, a live element, at a point on it in the window that
	/// holds it ([`locate_element_click`]). The backend reads both from the
	/// element's application itself, as for [`Self::element_input`].
	fn element_click(
		&mut self,
		element: &AxHandle,
		click: &ClickOptions,
		token: &OperationToken,
	) -> CoreResult<()> {
		let (target, event) = locate_element_click(self, element, click)?;
		click.send(self, &target, event, &FrameGeometry::identity_global(), token)
	}
	fn hold_keys(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		duration: Duration,
		mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()>;
	fn menu_items(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
	) -> CoreResult<Vec<DesktopMenuItem>>;
	/// Lists exposed descendants in one window context on macOS.
	fn menu_tree(
		&mut self,
		_window: &DesktopWindow,
		_path: &[String],
		_limit: u32,
	) -> CoreResult<Vec<DesktopMenuItem>> {
		Err(DesktopError::unsupported("single-context menu trees are available only on macOS"))
	}
	fn menu_select(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
		token: &OperationToken,
	) -> CoreResult<()>;
	fn bring_to_current_space(&mut self, _id: &str, _token: &OperationToken) -> CoreResult<()> {
		Err(DesktopError::new(
			super::error::ErrorCode::SpaceUnsupported,
			"moving windows between Spaces is available only on macOS",
		))
	}
	fn raise_window(&mut self, id: &str, token: &OperationToken) -> CoreResult<()>;
	fn ax(&mut self) -> Option<&mut dyn AxBackend>;
	/// Before a read, waits until what `settle`'s input went to stops
	/// changing ([`input_settle`]): bounded, ended by a cancel of `token`, and
	/// never failing the read. This default reads a cheap fingerprint of the
	/// windows ([`input_settle::fingerprint`]) until two reads in a row
	/// agree, for at most [`input_settle::POLLED_CAP`] after the input.
	fn settle_input(&mut self, settle: &InputSettle, token: &OperationToken) {
		let now = Instant::now();
		let until =
			input_settle::wait_until(settle.sent, input_settle::POLLED_CAP, now, token.deadline());
		if now >= until || token.check().is_err() {
			return;
		}
		let settled = input_settle::until_stable(
			|| input_settle::fingerprint(self, settle.window.as_deref()),
			until,
			Instant::now,
			|pause| token.wait(pause),
		);
		log::debug!("read after input waited {:?} to settle: {settled:?}", now.elapsed());
	}
}

/// An element's properties and children.
pub type AxRead = (AxProps, Vec<AxHandle>);

pub trait AxBackend {
	#[cfg(target_os = "linux")]
	fn paste_bus(&self) -> Option<(&tokio::runtime::Runtime, &atspi::zbus::Connection)> {
		None
	}
	fn window_root(&mut self, win: &DesktopWindow) -> CoreResult<AxHandle>;
	/// Resolves an element's owning top-level window for coordinate input.
	/// Refuses missing or ambiguous ownership instead of hit-testing unrelated
	/// windows.
	fn window_id(&mut self, h: &AxHandle, windows: &[DesktopWindow]) -> CoreResult<String>;
	fn props(&mut self, h: &AxHandle) -> CoreResult<AxProps>;
	/// Choose a clickable point in the live bounds before aiming the cursor.
	fn click_point(
		&mut self,
		_h: &AxHandle,
		bounds: AxBounds,
		_mode: DeliveryMode,
	) -> CoreResult<(f64, f64)> {
		Ok(bounds.center())
	}
	fn children(&mut self, h: &AxHandle) -> CoreResult<Vec<AxHandle>>;
	/// Fills in the actions of an element [`Self::walk_node`] read, for a
	/// backend whose walk leaves them out because they cost a request of their
	/// own. The app may replace the element's children in answering, so read
	/// those first. Unreadable actions stay empty; the call fails only when the
	/// app has stopped answering or the operation ran out of time.
	fn read_actions(&mut self, _h: &AxHandle, _props: &mut AxProps) -> CoreResult<()> {
		Ok(())
	}
	/// Reads an element and its children for a tree walk, letting a backend
	/// share one children read and skip bounds the walk does not need. A
	/// backend may read a subset of up to `max_children` children, counting
	/// the rest in [`AxProps::unread_children`].
	fn walk_node(
		&mut self,
		h: &AxHandle,
		_bounds: WalkBounds,
		_max_children: u32,
	) -> CoreResult<(AxProps, Vec<AxHandle>)> {
		Ok((self.props(h)?, self.children(h)?))
	}
	/// Reads the elements a walk of `root` will visit, in its order and within
	/// its limits, where requests about them can overlap. The walk makes a
	/// read missing here itself, with [`Self::walk_node`].
	fn walk_reads(
		&mut self,
		_root: &AxHandle,
		_bounds: WalkBounds,
		_max_nodes: u32,
		_max_depth: u32,
	) -> CoreResult<Vec<(AxHandle, CoreResult<AxRead>)>> {
		Ok(Vec::new())
	}
	fn parent(&mut self, h: &AxHandle) -> CoreResult<Option<AxHandle>>;
	fn perform(&mut self, h: &AxHandle, action: &str) -> CoreResult<()>;
	/// [`Self::perform`] for an action that opens a menu, then chooses the item
	/// at `path` in that menu before returning.
	fn perform_menu(&mut self, _h: &AxHandle, _action: &str, _path: &[String]) -> CoreResult<()> {
		Err(DesktopError::new(
			ErrorCode::Unsupported,
			"choosing a menu item in the action that opens the menu is available only on macOS, and \
			 on Linux for a combo box's options",
		))
	}
	/// Whether the app would answer a press of `h` with success and drop it.
	fn drops_press(&mut self, _h: &AxHandle) -> bool {
		false
	}
	fn set_value(&mut self, h: &AxHandle, value: &str) -> CoreResult<()>;
	fn focus(&mut self, h: &AxHandle) -> CoreResult<()>;
	/// Selects the text `request` names in the element's value, leaving the
	/// value unchanged, and returns the selection read back.
	fn select_text(
		&mut self,
		_h: &AxHandle,
		_request: &TextSelectRequest,
	) -> CoreResult<AxTextSelection> {
		Err(DesktopError::new(
			super::error::ErrorCode::Unsupported,
			"selecting text by accessibility is available only on macOS and Linux",
		))
	}
	fn element_at(&mut self, x: f64, y: f64) -> CoreResult<Option<AxHandle>>;
	fn focused_element(&mut self) -> CoreResult<Option<AxHandle>>;
	fn attributes(&mut self, h: &AxHandle) -> CoreResult<Vec<(String, String)>>;
	/// Whether the element `h` was read from still exists. Backends whose
	/// identities a later element can take over once the first is gone check
	/// it, so a ref is never renewed onto the newcomer.
	fn alive(&mut self, _h: &AxHandle) -> bool {
		true
	}
	/// Whether the app has provably destroyed the element `h` was read from,
	/// rather than a request on it failing on another element. Only then does
	/// a `StaleRef` name the one element left with its fields.
	fn destroyed(&mut self, _h: &AxHandle) -> bool {
		false
	}
	/// The element that holds keyboard focus in `h`'s application, when the
	/// backend reads focus per application rather than per element.
	fn focused_within(&mut self, _h: &AxHandle) -> Option<AxHandle> {
		None
	}
	/// Whether the element answers that `setValue` can write its value;
	/// `None` when it gave no answer or the backend cannot ask.
	fn value_settable(&mut self, _h: &AxHandle) -> Option<bool> {
		None
	}
	/// Whether input already sent to `h` may not show yet (on macOS, letters
	/// typed on a popup button), so a read of it would wait ([`Self::settle`]).
	fn pending(&mut self, _h: &AxHandle) -> bool {
		false
	}
	/// Waits until a read of `h` would show the input [`Self::pending`] names.
	fn settle(&mut self, _h: &AxHandle) -> CoreResult<()> {
		Ok(())
	}
}
