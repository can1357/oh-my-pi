use std::{
	ptr::with_exposed_provenance_mut,
	time::{Duration, Instant},
};

use uiautomation::{
	UIAutomation, UIElement,
	patterns::{
		UIExpandCollapsePattern, UIInvokePattern, UILegacyIAccessiblePattern, UIScrollItemPattern,
		UISelectionItemPattern, UITogglePattern, UIValuePattern,
	},
	types::{ControlType, ExpandCollapseState, Handle, Point, UIProperty},
	variants::Value,
};
use windows_sys::Win32::{
	Foundation::{HWND, POINT},
	UI::{
		Input::KeyboardAndMouse::IsWindowEnabled,
		WindowsAndMessaging::{GA_PARENT, GetAncestor, GetDesktopWindow, IsWindow, WindowFromPoint},
	},
};

use super::{
	super::{
		ax::{AxBounds, AxHandle, AxProps, normalize_role_uia},
		backend::AxBackend,
		control,
		error::{CoreResult, DesktopError},
		types::DesktopWindow,
	},
	delivery::is_wpf_class,
	window,
};

/// Ancestors of a hit-tested element searched for the control that owns it.
const MAX_PRESS_ANCESTORS: usize = 8;

pub(super) struct Win32Ax {
	automation_initialized: bool,
}

impl Win32Ax {
	pub(super) const fn new() -> Self {
		Self { automation_initialized: false }
	}

	/// Uses the COM apartment already initialized and owned by the caller.
	pub(super) const fn new_initialized() -> Self {
		Self { automation_initialized: true }
	}

	fn automation(&mut self) -> CoreResult<UIAutomation> {
		if self.automation_initialized {
			UIAutomation::new_direct().map_err(ax_error)
		} else {
			let automation = UIAutomation::new().map_err(ax_error)?;
			self.automation_initialized = true;
			Ok(automation)
		}
	}

	#[allow(
		clippy::missing_const_for_fn,
		clippy::unnecessary_wraps,
		reason = "in test configuration handle matching can return an error"
	)]
	fn element(handle: &AxHandle) -> CoreResult<&UIElement> {
		match handle {
			AxHandle::Uia(element, _) => Ok(element),
			#[cfg(test)]
			_ => Err(DesktopError::ax_failed("accessibility handle does not belong to UI Automation")),
		}
	}

	/// The control window `handle` is itself, such as a classic edit box's;
	/// `None` for a windowless element drawn inside a parent's window.
	pub(super) fn own_window(handle: &AxHandle) -> CoreResult<Option<HWND>> {
		Ok(native_window(Self::element(handle)?))
	}

	fn walker(&mut self) -> CoreResult<uiautomation::UITreeWalker> {
		self.automation()?.get_raw_view_walker().map_err(ax_error)
	}

	/// Top-level window hosting `element`, found through the nearest ancestor
	/// that owns a native window; `None` for the desktop itself.
	pub(super) fn host_root(&mut self, element: &UIElement) -> Option<HWND> {
		let walker = self.walker().ok()?;
		Self::host_root_from(element, &walker, native_window(element))
	}

	fn host_root_from(
		element: &UIElement,
		walker: &uiautomation::UITreeWalker,
		mut direct: Option<HWND>,
	) -> Option<HWND> {
		let mut current = element.clone();
		for depth in 0..64 {
			if let Some(hwnd) = direct {
				let root = window::root(hwnd);
				// SAFETY: GetDesktopWindow has no preconditions.
				return (root != unsafe { GetDesktopWindow() }).then_some(root);
			}
			current = walker.get_parent(&current).ok()?;
			if depth < 63 {
				direct = native_window(&current);
			}
		}
		None
	}

	/// Refuses known self-activating providers rather than disabling a foreign
	/// window or trying to undo a foreground steal after the action. The check
	/// runs again after `lookup`'s provider queries, right before `send`: the
	/// user may switch windows while a provider answers.
	fn contained<A>(
		&mut self,
		element: &UIElement,
		lookup: impl FnOnce() -> CoreResult<A>,
		send: impl FnOnce(A) -> CoreResult<()>,
	) -> CoreResult<()> {
		Self::contained_root(self.host_root(element), lookup, send)
	}

	fn contained_root<A>(
		root: Option<HWND>,
		lookup: impl FnOnce() -> CoreResult<A>,
		send: impl FnOnce(A) -> CoreResult<()>,
	) -> CoreResult<()> {
		Self::contained_or(root, |_, refusal| Err(refusal), lookup, send)
	}

	/// [`Self::contained_root`], with containment's refusal handed to
	/// `refused`, which returns it or takes another route.
	fn contained_or<A>(
		root: Option<HWND>,
		refused: impl FnOnce(HWND, DesktopError) -> CoreResult<()>,
		lookup: impl FnOnce() -> CoreResult<A>,
		send: impl FnOnce(A) -> CoreResult<()>,
	) -> CoreResult<()> {
		let root = root.ok_or_else(|| {
			DesktopError::ax_failed("cannot establish the native window hosting this UIA element")
		})?;
		match window::ensure_pattern_safe(root) {
			Ok(()) => {
				let action = lookup()?;
				window::ensure_pattern_safe(root)?;
				send(action)
			},
			Err(refusal) => refused(root, refusal),
		}
	}

	/// Presses the control under a physical screen point through UI
	/// Automation, for toolkits that drop posted clicks (WPF, `WinUI` 3, Tk,
	/// GTK). Returns whether a pattern ran.
	///
	/// Only controls whose click does the same thing wherever it lands inside
	/// them qualify, so canvases and panes keep pixel semantics and stay
	/// refused. The point must hit `root`'s visible window tree, so an
	/// occluding window is never pressed.
	pub(super) fn invoke_at_point(&mut self, root: HWND, point: POINT) -> CoreResult<bool> {
		// SAFETY: WindowFromPoint takes a scalar point.
		let visible = unsafe { WindowFromPoint(point) };
		if visible.is_null() || window::root(visible) != root {
			return Ok(false);
		}
		let automation = self.automation()?;
		let walker = automation.get_raw_view_walker().map_err(ax_error)?;
		let mut element = automation
			.element_from_point(Point::new(point.x, point.y))
			.map_err(ax_error)?;
		// A process can own several independent top-level windows. Process ID
		// equality (or an overlapping rectangle) cannot prove this membership.
		if self.host_root(&element) != Some(root) {
			return Ok(false);
		}
		for _ in 0..MAX_PRESS_ANCESTORS {
			let control_type = element.get_control_type().map_err(ax_error)?;
			if let Some(press) = positionless_press(&element) {
				let rect = element.get_bounding_rectangle().map_err(ax_error)?;
				if point.x < rect.get_left()
					|| point.x >= rect.get_right()
					|| point.y < rect.get_top()
					|| point.y >= rect.get_bottom()
					|| !element.is_enabled().map_err(ax_error)?
					|| element.is_offscreen().map_err(ax_error)?
					|| self.host_root(&element) != Some(root)
				{
					return Ok(false);
				}
				// Recheck occlusion after provider queries, before any action.
				// SAFETY: WindowFromPoint takes a scalar point.
				if window::root(unsafe { WindowFromPoint(point) }) != root {
					return Ok(false);
				}
				window::ensure_pattern_safe(root)?;
				press.run().map_err(|error| {
					DesktopError::ax_failed(format!(
						"UIA coordinate action failed and may already have taken effect; do not replay \
						 it automatically: {error}"
					))
				})?;
				return Ok(true);
			}
			// Only decorative content may inherit a parent's primary click.
			// Never climb from a canvas/list/tree/split button into an outer
			// invokable container and silently lose the requested coordinates.
			if native_window(&element) == Some(root)
				|| !matches!(control_type, ControlType::Text | ControlType::Image)
			{
				break;
			}
			element = walker.get_parent(&element).map_err(ax_error)?;
		}
		Ok(false)
	}
}

fn ax_error(error: impl std::fmt::Display) -> DesktopError {
	DesktopError::ax_failed(format!("UI Automation failed: {error}"))
}

/// Handle for `element` carrying the `RuntimeId` that identifies it across
/// reads, or none when the element reports none. Read as a property:
/// `UIElement::get_runtime_id` leaks the array UI Automation returns.
fn uia_handle(element: UIElement) -> AxHandle {
	let runtime_id = match element
		.get_property_value(UIProperty::RuntimeId)
		.and_then(|value| value.get_value())
	{
		Ok(Value::ArrayI4(id)) if !id.is_empty() => Some(id.into_boxed_slice()),
		_ => None,
	};
	AxHandle::Uia(element, runtime_id)
}

/// Native window handle `element` represents, if any.
fn native_window(element: &UIElement) -> Option<HWND> {
	let raw: isize = element.get_native_window_handle().ok()?.into();
	(raw != 0).then(|| with_exposed_provenance_mut(raw as usize))
}

/// Presses the enabled native button `element` represents through `BM_CLICK`
/// ([`window::click_button`]) while it stays inside `top`. A `WinForms` check
/// box draws itself and keeps its state out of `BM_GETCHECK`, so its Toggle
/// state shows whether the click changed it: unread or unchanged, the click is
/// reported as unconfirmed (an app may manage the box's state itself and leave
/// it as it was).
fn press_button(element: &UIElement, button: HWND, top: HWND) -> CoreResult<()> {
	if window::native_auto_button(button) {
		return window::click_button(button, top);
	}
	let toggle = match element.get_pattern::<UITogglePattern>() {
		Ok(toggle) => toggle,
		Err(error) => {
			let kind = element.get_control_type().map_err(|error| {
				DesktopError::input_failed(format!(
					"the button's control type could not be read ({error}); nothing was clicked"
				))
			})?;
			if kind == ControlType::CheckBox {
				return Err(DesktopError::input_failed(format!(
					"the check box's Toggle pattern could not be read ({error}); nothing was clicked"
				)));
			}
			return window::click_button(button, top);
		},
	};
	let before = toggle.get_toggle_state().map_err(|error| {
		DesktopError::input_failed(format!(
			"the check box's state could not be read ({error}); nothing was clicked"
		))
	})?;
	window::click_button(button, top)?;
	match toggle.get_toggle_state() {
		Ok(after) if after != before => Ok(()),
		Ok(_) => Err(DesktopError::ax_unconfirmed(
			"the check box processed its click but its state did not change; the app may manage it \
			 itself or have refused the click; inspect the target before pressing again",
		)),
		// Not `AxUnconfirmed`: naming the target would query the same,
		// possibly unresponsive, provider again.
		Err(error) => Err(DesktopError::input_failed(format!(
			"the check box processed its click and may have changed, but its state could not be read \
			 afterwards ({error}); inspect the target before pressing again"
		))),
	}
}

/// How long a WPF check box pressed through `LegacyIAccessible` is given to
/// show its new state: WPF runs the action from its dispatcher after the call
/// returns.
const LEGACY_READBACK: Duration = Duration::from_millis(500);

/// Whether `root` is a WPF window, where UI Automation's control patterns
/// bring the window to the front while `LegacyIAccessible`'s actions leave it
/// behind. A Chromium/`WebView2` child HWND excludes the window; visually
/// hosted `WebView2` composition controls have no child HWND and are not
/// detected. Web elements are excluded by framework ID. XAML hosts stay
/// refused.
fn legacy_window(root: HWND) -> bool {
	is_wpf_class(&window::class_name(root)) && !window::has_chromium_descendant(root)
}

/// A WPF button's `Invoke` or check box's `Toggle` through
/// `LegacyIAccessible`'s default action, for a [`legacy_window`] that
/// [`window::ensure_pattern_safe`] refused.
struct LegacyPress {
	action: UILegacyIAccessiblePattern,
	toggle: Option<UITogglePattern>,
}

impl LegacyPress {
	/// `None` where the window or element does not qualify, so the caller
	/// keeps its refusal: only a button's or check box's default action is
	/// that same press (a list item's may be "Double Click", a combo box's
	/// "Open"). Nothing is sent here.
	fn prepare(element: &UIElement, root: HWND) -> Option<Self> {
		if !legacy_window(root) {
			return None;
		}
		let kind = element.get_control_type().ok()?;
		if !matches!(kind, ControlType::Button | ControlType::CheckBox)
			|| element.get_framework_id().ok()? != "WPF"
		{
			return None;
		}
		let toggle = if kind == ControlType::CheckBox {
			Some(element.get_pattern::<UITogglePattern>().ok()?)
		} else {
			element.get_pattern::<UIInvokePattern>().ok()?;
			None
		};
		let action = element.get_pattern::<UILegacyIAccessiblePattern>().ok()?;
		if action.get_default_action().ok()?.trim().is_empty() {
			return None;
		}
		Some(Self { action, toggle })
	}

	/// Sends the default action, unless the host stopped qualifying during the
	/// provider reads (`refusal` stands) or a modal dialog disabled it. A check
	/// box is polled for its new state for at most [`LEGACY_READBACK`] within
	/// the call's deadline; a change not seen by then reports the sent action
	/// as unconfirmed. A read already in flight is not interrupted.
	fn run(self, element: &UIElement, root: HWND, refusal: DesktopError) -> CoreResult<()> {
		if !element.is_enabled().map_err(ax_error)? {
			return Err(DesktopError::input_failed(
				"the WPF control is disabled; nothing was pressed",
			));
		}
		let before = self
			.toggle
			.as_ref()
			.map(UITogglePattern::get_toggle_state)
			.transpose()
			.map_err(ax_error)?;
		// After the provider reads, which run app code: a Chromium child
		// attached meanwhile takes the window out of this route, and a modal
		// dialog disables the host window, not the control.
		if !legacy_window(root) {
			return Err(refusal);
		}
		// SAFETY: IsWindowEnabled only queries the handle.
		if unsafe { IsWindowEnabled(root) } == 0 {
			return Err(DesktopError::input_failed(format!(
				"window {} is disabled (behind a dialog, for instance); nothing was pressed",
				root.expose_provenance()
			)));
		}
		control::check()?;
		control::dispatching()?;
		self.action.do_default_action().map_err(ax_error)?;
		let (Some(toggle), Some(before)) = (self.toggle, before) else {
			return Ok(());
		};
		let until = Instant::now()
			+ control::time_left().map_or(LEGACY_READBACK, |left| left.min(LEGACY_READBACK));
		loop {
			if Instant::now() >= until {
				return Err(DesktopError::ax_unconfirmed(
					"the check box's default action was sent but no change of its state was seen in \
					 time; the app may manage it itself, have refused it or not have applied it yet; \
					 inspect the target before pressing again",
				));
			}
			// Not `AxUnconfirmed`: naming the target would query the same,
			// possibly unresponsive, provider again.
			let after = toggle.get_toggle_state().map_err(|error| {
				DesktopError::input_failed(format!(
					"the check box's default action was sent and may have changed it, but its state \
					 could not be read afterwards ({error}); inspect the target before pressing again"
				))
			})?;
			// A read answered after the window closed confirms nothing.
			if after != before && Instant::now() < until {
				return Ok(());
			}
			control::wait(
				until
					.saturating_duration_since(Instant::now())
					.min(Duration::from_millis(20)),
			)?;
		}
	}
}

/// UI Automation pattern performing a control's position-independent click.
enum PositionlessPress {
	Invoke(UIInvokePattern),
	Expand(UIExpandCollapsePattern),
	Collapse(UIExpandCollapsePattern),
	Toggle(UITogglePattern),
	Select(UISelectionItemPattern),
}

impl PositionlessPress {
	fn run(&self) -> Result<(), uiautomation::Error> {
		match self {
			Self::Invoke(pattern) => pattern.invoke(),
			Self::Expand(pattern) => pattern.expand(),
			Self::Collapse(pattern) => pattern.collapse(),
			Self::Toggle(pattern) => pattern.toggle(),
			Self::Select(pattern) => pattern.select(),
		}
	}
}

/// A UI Automation action whose pattern has been looked up, ready to send.
enum PatternAction {
	Press(PositionlessPress),
	ScrollIntoView(UIScrollItemPattern),
	DefaultAction(UILegacyIAccessiblePattern),
}

impl PatternAction {
	/// The pattern `action` sends on `element`.
	fn lookup(element: &UIElement, action: &str) -> CoreResult<Self> {
		let press = |pattern| -> CoreResult<Self> { Ok(Self::Press(pattern)) };
		match action {
			"press" => {
				if let Some(pattern) = positionless_press(element) {
					return press(pattern);
				}
				if let Ok(pattern) = element.get_pattern::<UIInvokePattern>() {
					return press(PositionlessPress::Invoke(pattern));
				}
				if let Ok(pattern) = element.get_pattern::<UITogglePattern>() {
					return press(PositionlessPress::Toggle(pattern));
				}
				if let Ok(pattern) = element.get_pattern::<UISelectionItemPattern>() {
					return press(PositionlessPress::Select(pattern));
				}
				let pattern = element
					.get_pattern::<UILegacyIAccessiblePattern>()
					.map_err(ax_error)?;
				if pattern.get_default_action().map_err(ax_error)?.is_empty() {
					return Err(DesktopError::ax_failed("UIA element has no default press action"));
				}
				Ok(Self::DefaultAction(pattern))
			},
			"invoke" => press(PositionlessPress::Invoke(element.get_pattern().map_err(ax_error)?)),
			"toggle" => press(PositionlessPress::Toggle(element.get_pattern().map_err(ax_error)?)),
			"expand" => press(PositionlessPress::Expand(element.get_pattern().map_err(ax_error)?)),
			"collapse" => press(PositionlessPress::Collapse(element.get_pattern().map_err(ax_error)?)),
			"select" => press(PositionlessPress::Select(element.get_pattern().map_err(ax_error)?)),
			"scrollintoview" => Ok(Self::ScrollIntoView(element.get_pattern().map_err(ax_error)?)),
			other => {
				Err(DesktopError::ax_failed(format!("unsupported UI Automation action '{other}'")))
			},
		}
	}

	fn send(&self) -> Result<(), uiautomation::Error> {
		match self {
			Self::Press(press) => press.run(),
			Self::ScrollIntoView(pattern) => pattern.scroll_into_view(),
			Self::DefaultAction(pattern) => pattern.do_default_action(),
		}
	}
}

/// The press for a control whose click does the same thing wherever it lands
/// inside it. Menu items with a submenu toggle it through `ExpandCollapse`,
/// where `Invoke` does nothing.
fn positionless_press(element: &UIElement) -> Option<PositionlessPress> {
	let control_type = element.get_control_type().ok()?;
	if !coordinate_click_supported(control_type) {
		return None;
	}
	if control_type == ControlType::MenuItem
		&& let Ok(pattern) = element.get_pattern::<UIExpandCollapsePattern>()
	{
		match pattern.get_state() {
			Ok(ExpandCollapseState::Collapsed | ExpandCollapseState::PartiallyExpanded) => {
				return Some(PositionlessPress::Expand(pattern));
			},
			Ok(ExpandCollapseState::Expanded) => return Some(PositionlessPress::Collapse(pattern)),
			Ok(ExpandCollapseState::LeafNode) | Err(_) => {},
		}
	}
	if control_type == ControlType::CheckBox {
		return element
			.get_pattern::<UITogglePattern>()
			.ok()
			.map(PositionlessPress::Toggle);
	}
	if matches!(control_type, ControlType::TabItem | ControlType::RadioButton) {
		return element
			.get_pattern::<UISelectionItemPattern>()
			.ok()
			.map(PositionlessPress::Select);
	}
	element
		.get_pattern::<UIInvokePattern>()
		.ok()
		.map(PositionlessPress::Invoke)
}

/// Split buttons, trees and list rows have independently clickable subregions;
/// their default action cannot substitute for a pixel-addressed click.
const fn coordinate_click_supported(control_type: ControlType) -> bool {
	matches!(
		control_type,
		ControlType::Button
			| ControlType::MenuItem
			| ControlType::Hyperlink
			| ControlType::CheckBox
			| ControlType::RadioButton
			| ControlType::TabItem
	)
}

fn optional(value: Result<String, uiautomation::Error>) -> Option<String> {
	value.ok().filter(|value| !value.is_empty())
}

fn actions(element: &UIElement) -> Vec<String> {
	let can_invoke = element.get_pattern::<UIInvokePattern>().is_ok();
	let can_toggle = element.get_pattern::<UITogglePattern>().is_ok();
	let can_select = element.get_pattern::<UISelectionItemPattern>().is_ok();
	let can_expand = element.get_pattern::<UIExpandCollapsePattern>().is_ok();
	let can_legacy_press = element
		.get_pattern::<UILegacyIAccessiblePattern>()
		.and_then(|pattern| pattern.get_default_action())
		.is_ok_and(|action| !action.is_empty());
	let mut actions = Vec::with_capacity(8);
	if can_invoke
		|| can_toggle
		|| can_select
		|| can_legacy_press
		|| (can_expand && element.get_control_type().ok() == Some(ControlType::MenuItem))
	{
		actions.push("press".to_string());
	}
	if can_invoke {
		actions.push("invoke".to_string());
	}
	if can_toggle {
		actions.push("toggle".to_string());
	}
	if can_expand {
		actions.push("expand".to_string());
		actions.push("collapse".to_string());
	}
	if can_select {
		actions.push("select".to_string());
	}
	if element.get_pattern::<UIScrollItemPattern>().is_ok() {
		actions.push("scrollintoview".to_string());
	}
	actions
}

fn pattern_value(element: &UIElement) -> Option<String> {
	element
		.get_pattern::<UIValuePattern>()
		.and_then(|pattern| pattern.get_value())
		.ok()
}

fn legacy_value(element: &UIElement) -> Option<String> {
	element
		.get_pattern::<UILegacyIAccessiblePattern>()
		.and_then(|pattern| pattern.get_value())
		.ok()
}

fn value(element: &UIElement) -> Option<String> {
	pattern_value(element)
		.filter(|value| !value.is_empty())
		.or_else(|| legacy_value(element).filter(|value| !value.is_empty()))
}

fn truncate(value: impl ToString) -> String {
	let value = value.to_string();
	if value.chars().count() <= 200 {
		value
	} else {
		value
			.chars()
			.take(199)
			.chain(std::iter::once('…'))
			.collect()
	}
}

impl AxBackend for Win32Ax {
	fn window_id(&mut self, handle: &AxHandle, windows: &[DesktopWindow]) -> CoreResult<String> {
		let root = self.host_root(Self::element(handle)?).ok_or_else(|| {
			DesktopError::ax_failed("cannot establish the native window hosting this UIA element")
		})?;
		// SAFETY: IsWindow validates the provider-supplied native handle.
		if unsafe { IsWindow(root) } == 0 {
			return Err(DesktopError::window_not_found("the UIA element's window no longer exists"));
		}
		let address = root.expose_provenance();
		windows
			.iter()
			.find(|window| window.id.parse::<usize>().ok() == Some(address))
			.map(|window| window.id.clone())
			.ok_or_else(|| {
				DesktopError::window_not_found(
					"the UIA element's exact native window is not an available target",
				)
			})
	}

	fn window_root(&mut self, window: &DesktopWindow) -> CoreResult<AxHandle> {
		let address = window.id.parse::<usize>().map_err(|_| {
			DesktopError::ax_failed(format!("invalid Win32 window id '{}'", window.id))
		})?;
		let handle = Handle::from(address as isize);
		self
			.automation()?
			.element_from_handle(handle)
			.map(uia_handle)
			.map_err(ax_error)
	}

	fn props(&mut self, handle: &AxHandle) -> CoreResult<AxProps> {
		let element = Self::element(handle)?;
		let control_type = element.get_control_type().map_err(ax_error)?;
		let native_role = control_type.to_string();
		let walker = self.walker()?;
		let child_count = walker
			.get_children(element)
			.map_or(0, |children| children.len().min(u32::MAX as usize) as u32);
		// UIA rectangles already use physical desktop pixels, the same
		// native coordinate space as window metadata and capture geometry.
		let bounds = element.get_bounding_rectangle().ok().map(|rect| AxBounds {
			x:      f64::from(rect.get_left()),
			y:      f64::from(rect.get_top()),
			width:  f64::from(rect.get_right()) - f64::from(rect.get_left()),
			height: f64::from(rect.get_bottom()) - f64::from(rect.get_top()),
		});
		Ok(AxProps {
			#[cfg(test)]
			read_as_fingerprint: None,
			role: normalize_role_uia(&native_role),
			native_role,
			title: optional(element.get_name()),
			value: value(element),
			description: optional(element.get_help_text()),
			enabled: element.is_enabled().unwrap_or(false),
			focused: element.has_keyboard_focus().unwrap_or(false),
			bounds,
			actions: actions(element),
			child_count,
			identity: None,
			partial: false,
			label_complete: false,
			selected: false,
			role_name: None,
			unread_children: 0,
		})
	}

	fn children(&mut self, handle: &AxHandle) -> CoreResult<Vec<AxHandle>> {
		let element = Self::element(handle)?;
		Ok(self
			.walker()?
			.get_children(element)
			.unwrap_or_default()
			.into_iter()
			.map(uia_handle)
			.collect())
	}

	fn parent(&mut self, handle: &AxHandle) -> CoreResult<Option<AxHandle>> {
		let element = Self::element(handle)?;
		Ok(self.walker()?.get_parent(element).ok().map(uia_handle))
	}

	fn perform(&mut self, handle: &AxHandle, action: &str) -> CoreResult<()> {
		let element = Self::element(handle)?;
		let action = action.trim().to_ascii_lowercase();
		// Preserve containment's walker-then-HWND query order, retaining even
		// an absent direct handle so the fallback never queries it twice.
		let walker = self.walker().ok();
		let direct = walker.as_ref().and_then(|_| native_window(element));
		// A native-button candidate's Invoke lookup, made before containment and
		// reused after it: asking a provider again could reach the Invoke this
		// route avoids, which takes the foreground.
		let mut invoke = None;
		if matches!(action.as_str(), "press" | "invoke")
			&& let Some((hwnd, button)) =
				direct.and_then(|hwnd| window::native_button(hwnd).map(|state| (hwnd, state)))
		{
			// The top-level window now, before any provider call runs app code.
			let top = window::root(hwnd);
			// Only native-button candidates query Invoke before containment.
			// Other controls keep the containment guard ahead of provider calls.
			if action == "press"
				|| invoke
					.insert(element.get_pattern::<UIInvokePattern>())
					.is_ok()
			{
				return match button {
					window::NativeButton::Disabled => Err(DesktopError::input_failed(format!(
						"button {} is disabled, or its window is (behind a dialog, for instance); \
						 nothing was clicked",
						hwnd.expose_provenance()
					))),
					window::NativeButton::Enabled => press_button(element, hwnd, top),
				};
			}
		}
		let root = walker.and_then(|walker| Self::host_root_from(element, &walker, direct));
		// Where containment refuses the window, a WPF button or check box takes
		// its default action instead; anything else keeps the refusal.
		let refused = |root: HWND, refusal: DesktopError| {
			if action == "press"
				&& let Some(press) = LegacyPress::prepare(element, root)
			{
				return press.run(element, root, refusal);
			}
			Err(refusal)
		};
		Self::contained_or(
			root,
			refused,
			|| match invoke {
				Some(pattern) => pattern
					.map(|pattern| PatternAction::Press(PositionlessPress::Invoke(pattern)))
					.map_err(ax_error),
				None => PatternAction::lookup(element, &action),
			},
			|action| {
				control::dispatching()?;
				action.send().map_err(ax_error)
			},
		)
	}

	fn set_value(&mut self, handle: &AxHandle, text: &str) -> CoreResult<()> {
		let element = Self::element(handle)?;
		let password = element.is_password().ok();
		let secure = password.unwrap_or(true);
		let hwnd = native_window(element).map(super::value_write::combo_target);
		let class = hwnd.map_or_default(window::class_name);
		let parent_class = hwnd.map_or_default(|hwnd| {
			// SAFETY: GetAncestor only queries the native control's true parent.
			window::class_name(unsafe { GetAncestor(hwnd, GA_PARENT) })
		});
		match super::value_write::route(&class, &parent_class) {
			super::value_write::ValueRoute::Combo => {
				return super::value_write::set_combo(
					hwnd.ok_or_else(|| {
						DesktopError::ax_failed(
							"combo box has no native window; select the item via press/click instead",
						)
					})?,
					text,
					element.is_enabled().map_err(ax_error)?,
					secure,
				);
			},
			super::value_write::ValueRoute::RefuseCombo => {
				return Err(DesktopError::ax_failed(
					"this combo box cannot notify the app through setValue; select the item via \
					 press/click instead",
				));
			},
			super::value_write::ValueRoute::Edit => {
				return super::value_write::set_edit(
					hwnd.ok_or_else(|| DesktopError::ax_failed("text field has no native window"))?,
					text,
					element.is_enabled().map_err(ax_error)?,
					password,
				);
			},
			super::value_write::ValueRoute::Pattern => self.contained(
				element,
				|| element.get_pattern::<UIValuePattern>().map_err(ax_error),
				|pattern| pattern.set_value(text).map_err(ax_error),
			)?,
		}
		// Password providers cannot supply evidence, so do not query hidden
		// or protected representations just to discard them.
		let pattern = if password == Some(true) {
			None
		} else {
			pattern_value(element)
		};
		let legacy = if password != Some(true) && pattern.is_none() {
			legacy_value(element)
		} else {
			None
		};
		let read = pattern.as_deref().or(legacy.as_deref());
		if read.is_some_and(|read| super::value_write::rich_edit_holds(&class, text, read)) {
			return Ok(());
		}
		super::value_write::verdict(text, pattern.as_deref(), legacy.as_deref(), password)
	}

	fn focus(&mut self, handle: &AxHandle) -> CoreResult<()> {
		Self::element(handle)?.set_focus().map_err(ax_error)
	}

	fn element_at(&mut self, x: f64, y: f64) -> CoreResult<Option<AxHandle>> {
		self
			.automation()?
			.element_from_point(Point::new(x.round() as i32, y.round() as i32))
			.map(uia_handle)
			.map(Some)
			.map_err(ax_error)
	}

	fn focused_element(&mut self) -> CoreResult<Option<AxHandle>> {
		self
			.automation()?
			.get_focused_element()
			.map(uia_handle)
			.map(Some)
			.map_err(ax_error)
	}

	fn attributes(&mut self, handle: &AxHandle) -> CoreResult<Vec<(String, String)>> {
		let element = Self::element(handle)?;
		let properties = [
			UIProperty::RuntimeId,
			UIProperty::BoundingRectangle,
			UIProperty::ProcessId,
			UIProperty::ControlType,
			UIProperty::LocalizedControlType,
			UIProperty::Name,
			UIProperty::AcceleratorKey,
			UIProperty::AccessKey,
			UIProperty::HasKeyboardFocus,
			UIProperty::IsKeyboardFocusable,
			UIProperty::IsEnabled,
			UIProperty::AutomationId,
			UIProperty::ClassName,
			UIProperty::HelpText,
			UIProperty::ClickablePoint,
			UIProperty::Culture,
			UIProperty::IsControlElement,
			UIProperty::IsContentElement,
			UIProperty::IsPassword,
			UIProperty::NativeWindowHandle,
			UIProperty::ItemType,
			UIProperty::IsOffscreen,
			UIProperty::Orientation,
			UIProperty::FrameworkId,
			UIProperty::IsRequiredForForm,
			UIProperty::ItemStatus,
			UIProperty::AriaRole,
			UIProperty::AriaProperties,
			UIProperty::ProviderDescription,
			UIProperty::FullDescription,
		];
		let mut attributes = Vec::with_capacity(properties.len());
		for property in properties {
			if let Ok(value) = element.get_property_value(property)
				&& !value.is_null()
			{
				attributes.push((property.to_string(), truncate(value)));
			}
		}
		Ok(attributes)
	}

	/// `RuntimeId`s are only unique among live elements. Any failure to read
	/// the stored element counts as gone: a needless new ref is harmless, a ref
	/// renewed onto another element is not.
	fn alive(&mut self, handle: &AxHandle) -> bool {
		Self::element(handle).is_ok_and(|element| element.get_process_id().is_ok())
	}
}

#[cfg(test)]
mod tests {
	use windows_sys::Win32::{
		System::LibraryLoader::GetModuleHandleW,
		UI::{
			Input::KeyboardAndMouse::EnableWindow,
			WindowsAndMessaging::{
				BS_PUSHBUTTON, CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW,
				WNDCLASSW, WS_CHILD, WS_POPUP,
			},
		},
	};

	use super::{
		super::{
			super::error::ErrorCode,
			window::tests::{ButtonThread, button, button_parent, click_messages, clicks, record},
		},
		*,
	};

	#[test]
	fn native_buttons_are_pressed_by_their_click_message_and_never_behind_a_dialog() {
		let fixture = ButtonThread::new();
		let (parent_id, pushed_id) = fixture.run(|| {
			let parent = button_parent();
			let pushed = button(parent, "BUTTON", BS_PUSHBUTTON as u32);
			record(pushed);
			(parent as usize, pushed as usize)
		});
		let parent = parent_id as HWND;
		let pushed = pushed_id as HWND;
		let mut ax = Win32Ax::new();
		let element = ax
			.automation()
			.unwrap()
			.element_from_handle(Handle::from(pushed.expose_provenance() as isize))
			.unwrap();
		let handle = uia_handle(element);

		// The button's own synchronous click must finish before the action
		// returns.
		ax.perform(&handle, "press").unwrap();
		assert_eq!(fixture.run(|| (clicks(), click_messages())), (1, 1));
		ax.perform(&handle, "invoke").unwrap();
		assert_eq!(fixture.run(|| (clicks(), click_messages())), (2, 2));

		// A form behind its modal dialog: refused with nothing sent, never
		// handed on to UI Automation.
		// SAFETY: the fixture keeps the window alive.
		unsafe { EnableWindow(parent, 0) };
		let error = ax.perform(&handle, "press").unwrap_err();
		assert!(matches!(error.code, ErrorCode::InputFailed), "{error:?}");
		assert_eq!(fixture.run(|| (clicks(), click_messages())), (2, 2));
		// SAFETY: the fixture thread owns the window.
		fixture.run(move || unsafe { DestroyWindow(parent_id as HWND) });
	}

	#[test]
	fn legacy_presses_qualify_only_a_wpf_window_without_a_chromium_child() {
		let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
		let (wpf, chromium) = (wide("HwndWrapper[omp-test;;legacy]"), wide("Chrome_WidgetWin_8"));
		for class in [&wpf, &chromium] {
			// SAFETY: the class name outlives every window created from it here.
			let atom = unsafe {
				RegisterClassW(&WNDCLASSW {
					lpfnWndProc: Some(DefWindowProcW),
					hInstance: GetModuleHandleW(std::ptr::null()),
					lpszClassName: class.as_ptr(),
					..Default::default()
				})
			};
			assert_ne!(atom, 0);
		}
		let create = |class: &[u16], style: u32, parent: HWND| {
			// SAFETY: the class name outlives the synchronous call.
			let hwnd = unsafe {
				CreateWindowExW(
					0,
					class.as_ptr(),
					std::ptr::null(),
					style,
					0,
					0,
					100,
					100,
					parent,
					std::ptr::null_mut(),
					GetModuleHandleW(std::ptr::null()),
					std::ptr::null(),
				)
			};
			assert!(!hwnd.is_null());
			hwnd
		};
		let wpf_window = create(&wpf, WS_POPUP, std::ptr::null_mut());
		let hosting = create(&wpf, WS_POPUP, std::ptr::null_mut());
		create(&chromium, WS_CHILD, hosting);
		let other = create(&wide("STATIC"), WS_POPUP, std::ptr::null_mut());
		assert!(legacy_window(wpf_window));
		assert!(!legacy_window(hosting), "a WebView2 or CEF child");
		assert!(!legacy_window(other));
		// SAFETY: this thread owns the windows; destroying `hosting` destroys
		// its child.
		unsafe {
			DestroyWindow(wpf_window);
			DestroyWindow(hosting);
			DestroyWindow(other);
		}
	}

	/// A WPF window with buttons, check boxes, a disabled button and a list
	/// row, and an unrelated window of the same app placed beside it, in its
	/// own `PowerShell` process as an app's would be. It prints `ready` and the
	/// two windows' handles once both show, then what its controls do
	/// (`checked` when the check box's state changes, `clicked` for its
	/// `Click`, which a UI Automation toggle does not raise), `activated`
	/// whenever the window becomes active, `mark` for each mark posted to it,
	/// and `modal` once the dialog [`PRESS_MODAL`] opens over it shows.
	const WPF_PRESS: &str = r#"
Add-Type -ReferencedAssemblies PresentationFramework,PresentationCore,WindowsBase,System.Xaml,UIAutomationProvider,UIAutomationTypes -TypeDefinition @'
using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls.Primitives;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;
public class StickyBox : CheckBox {
	protected override void OnToggle() { Console.Out.WriteLine("sticky"); Console.Out.Flush(); }
}
public static class Fixture {
	static Window window, other;
	static int bumps, checks;
	static void Say(string line) { Console.Out.WriteLine(line); Console.Out.Flush(); }
	static IntPtr Hook(IntPtr hwnd, int message, IntPtr w, IntPtr l, ref bool handled) {
		if (message == 0x8007) window.Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(() => {
			Say("counts " + bumps + " " + checks);
			Say("mark");
		}));
		else if (message == 0x8008) window.Dispatcher.BeginInvoke(new Action(() => {
			// A window without content never raises ContentRendered.
			var dialog = new Window { Owner = window, Title = "omp test: wpf modal", Width = 200, Height = 100, Content = "modal" };
			dialog.ContentRendered += (sender, e) => Say("modal");
			dialog.ShowDialog();
		}));
		return IntPtr.Zero;
	}
	static IntPtr Handle(Window window) { return new WindowInteropHelper(window).Handle; }
	static T Named<T>(T element, string name) where T : FrameworkElement {
		AutomationProperties.SetName(element, name);
		return element;
	}
	public static void Run() {
		var bump = Named(new Button { Content = "Bump" }, "Bump");
		bump.Click += (sender, e) => { bumps++; Say("bumped"); };
		var check = Named(new CheckBox { Content = "Check" }, "Check");
		check.Checked += (sender, e) => { checks++; Say("checked True"); };
		check.Unchecked += (sender, e) => { checks++; Say("checked False"); };
		check.Click += (sender, e) => Say("clicked");
		var off = Named(new Button { Content = "Off", IsEnabled = false }, "Off");
		off.Click += (sender, e) => Say("clicked off");
		var nonqualifying = Named(new ToggleButton { Content = "Disabled toggle", IsEnabled = false }, "Disabled toggle");
		nonqualifying.Click += (sender, e) => Say("clicked disabled toggle");
		var sticky = Named(new StickyBox { Content = "Sticky" }, "Sticky");
		var row = Named(new ListBoxItem { Content = "Row" }, "Row");
		row.Selected += (sender, e) => Say("selected row");
		row.MouseDoubleClick += (sender, e) => Say("opened row");
		var list = new ListBox();
		list.Items.Add(row);
		var panel = new StackPanel();
		foreach (UIElement child in new UIElement[] { bump, check, off, nonqualifying, sticky, list }) panel.Children.Add(child);
		window = new Window { Title = "omp test: wpf press", Left = 40, Top = 40, Width = 300, Height = 240, Content = panel };
		other = new Window { Title = "omp test: wpf other", Left = 500, Top = 40, Width = 240, Height = 160 };
		window.SourceInitialized += (sender, e) => HwndSource.FromHwnd(Handle(window)).AddHook(Hook);
		window.ContentRendered += (sender, e) => {
			other.Show();
			window.Activated += (s, a) => Say("activated");
			Say("ready " + Handle(window) + " " + Handle(other));
			if (other.IsActive) Say("other activated");
			else other.Activated += (s, a) => Say("other activated");
		};
		window.ShowDialog();
	}
}
'@
[Fixture]::Run()
"#;

	struct WpfPress {
		host:   std::process::Child,
		output: flume::Receiver<String>,
		window: HWND,
	}

	impl WpfPress {
		fn line(&self) -> String {
			self.output.recv().expect("the WPF fixture closed")
		}

		/// The lines the window prints until `line`.
		fn until(&self, line: &str) -> Vec<String> {
			let mut lines = Vec::new();
			loop {
				match self.line() {
					found if found == line => return lines,
					other => lines.push(other),
				}
			}
		}

		/// Posts `message` to the window.
		fn post(&self, message: u32) {
			use windows_sys::Win32::UI::WindowsAndMessaging::PostMessageW;
			// SAFETY: a plain message to a window this test's fixture owns.
			let posted = unsafe { PostMessageW(self.window, message, 0, 0) };
			assert_ne!(posted, 0, "fixture post failed");
		}

		/// Events before an idle-priority dispatcher barrier, which a press's
		/// default action, run from the window's dispatcher after the call
		/// returns, precedes; with event counts.
		fn printed(&self, bumps: u32, checks: u32) -> Vec<String> {
			self.post(PRESS_MARK);
			let mut lines = self.until("mark");
			assert_eq!(lines.pop(), Some(format!("counts {bumps} {checks}")));
			lines
		}
	}

	impl Drop for WpfPress {
		fn drop(&mut self) {
			let _ = self.host.kill();
			let _ = self.host.wait();
		}
	}

	/// Posted to the WPF window: it prints `mark` when it reads it.
	const PRESS_MARK: u32 = 0x8007;
	/// Posted to the WPF window: it opens a modal dialog it owns, which
	/// disables it.
	const PRESS_MODAL: u32 = 0x8008;

	#[test]
	#[ignore = "moves the foreground between windows it opens; run with --ignored from a focused \
	            terminal in a signed-in desktop session"]
	fn press_acts_on_a_wpf_window_behind_another_and_leaves_it_there() {
		use std::{process::Stdio, sync::Arc};

		use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

		use crate::desktop::{
			Request, Response, Worker,
			control::{self, CancellationSource},
			error::ErrorCode,
			types::{AxQuery, DisplaySelector, Target},
		};

		let _serial = control::OWNERSHIP_TEST.lock();
		let mut host = std::process::Command::new("powershell")
			.args(["-NoProfile", "-Command", WPF_PRESS])
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		let stdout = host.stdout.take().unwrap();
		let (send, output) = flume::unbounded();
		// From here a failed assertion still closes the windows and the pipe.
		let mut app = WpfPress { host, output, window: std::ptr::null_mut() };
		std::thread::spawn(move || {
			use std::io::BufRead;
			for line in std::io::BufReader::new(stdout).lines() {
				let Ok(line) = line else { break };
				if send.send(line.trim().to_string()).is_err() {
					break;
				}
			}
		});
		let ready = app.line();
		let words = ready.split(' ').collect::<Vec<_>>();
		assert_eq!(words[0], "ready");
		let handle = |word: &str| with_exposed_provenance_mut(word.parse::<usize>().unwrap());
		let (window, other): (HWND, HWND) = (handle(words[1]), handle(words[2]));
		app.window = window;
		app.until("other activated");
		let mut worker = Worker::new(DisplaySelector::Active, Arc::default(), Arc::default());
		let token = CancellationSource::default().token();
		let target = Target::Window(window.expose_provenance().to_string());
		// SAFETY: GetForegroundWindow has no preconditions.
		let foreground = || unsafe { GetForegroundWindow() };
		let press = |worker: &mut Worker, name: &str| {
			let query = AxQuery { title: Some(name.to_string()), ..AxQuery::default() };
			let request =
				Request::AxQuery { target: target.clone(), query, reply: flume::unbounded().0 };
			let Response::Nodes(nodes) = worker.execute(&request, &token).unwrap() else {
				panic!("AxQuery returns nodes");
			};
			let request = Request::AxPerform {
				reference: nodes[0].ref_.clone(),
				action:    "press".to_string(),
				menu:      None,
				reply:     flume::unbounded().0,
			};
			worker.execute(&request, &token).map(drop)
		};

		// Behind the app's other window, a button and a check box press
		// through their default action, and the window stays behind.
		press(&mut worker, "Bump").unwrap();
		assert_eq!(app.printed(1, 0), ["bumped"]);
		press(&mut worker, "Check").unwrap();
		assert_eq!(app.printed(1, 1), ["checked True"]);
		// A row's default action is not its press (it may open the row), and a
		// disabled button takes none: neither sends anything.
		let error = press(&mut worker, "Row").unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable, "{error}");
		let error = press(&mut worker, "Off").unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed, "{error}");
		let error = press(&mut worker, "Disabled toggle").unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable, "{error}");
		assert_eq!(app.printed(1, 1), Vec::<String>::new());
		let error = press(&mut worker, "Sticky").unwrap_err();
		let printed = app.printed(1, 1);
		assert_eq!(error.code, ErrorCode::AxUnconfirmed, "{error}; fixture events: {printed:?}");
		assert_eq!(printed, ["sticky"], "{error}; fixture events: {printed:?}");
		let id = window.expose_provenance().to_string();
		assert!(
			error
				.message
				.split(|c: char| c.is_whitespace() || matches!(c, ';' | '(' | ')'))
				.any(|word| word == id),
			"{error}"
		);
		assert_eq!(foreground(), other);

		// Behind its own modal dialog the window is disabled while its controls
		// still report themselves enabled: nothing is sent.
		app.post(PRESS_MODAL);
		assert_eq!(app.until("modal"), Vec::<String>::new());
		for name in ["Bump", "Check"] {
			let error = press(&mut worker, name).unwrap_err();
			assert_eq!(error.code, ErrorCode::InputFailed, "{name}: {error}");
			assert!(error.message.contains("behind a dialog"), "{name}: {error}");
		}
		assert_eq!(app.printed(1, 1), Vec::<String>::new());
	}

	#[test]
	fn coordinate_click_rejects_controls_with_position_dependent_subregions() {
		for role in [
			ControlType::SplitButton,
			ControlType::TreeItem,
			ControlType::ListItem,
			ControlType::Pane,
			ControlType::Custom,
			ControlType::Document,
		] {
			assert!(!coordinate_click_supported(role), "{role:?}");
		}
		for role in [
			ControlType::Button,
			ControlType::CheckBox,
			ControlType::RadioButton,
			ControlType::TabItem,
		] {
			assert!(coordinate_click_supported(role), "{role:?}");
		}
	}
}
