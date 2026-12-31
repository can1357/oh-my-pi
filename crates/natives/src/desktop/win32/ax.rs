use std::{
	cmp::Ordering,
	ptr::with_exposed_provenance_mut,
	time::{Duration, Instant},
};

use uiautomation::{
	UIAutomation, UIElement, UITreeWalker,
	patterns::{
		UIExpandCollapsePattern, UIInvokePattern, UILegacyIAccessiblePattern, UIRangeValuePattern,
		UIScrollItemPattern, UIScrollPattern, UISelectionItemPattern, UISelectionPattern,
		UITogglePattern, UIValuePattern,
	},
	types::{ControlType, ExpandCollapseState, Handle, Point, ScrollAmount, TreeScope, UIProperty},
	variants::{Value, Variant},
};
use windows_sys::Win32::{
	Foundation::{HWND, POINT},
	UI::WindowsAndMessaging::{
		GA_PARENT, GetAncestor, GetDesktopWindow, IsWindow, SPI_GETWHEELSCROLLCHARS,
		SPI_GETWHEELSCROLLLINES, SystemParametersInfoW, WindowFromPoint,
	},
};

use super::{
	super::{
		ax::{
			AxBounds, AxHandle, AxProps, WalkBounds, decimal_value, normalize_role_uia, plain_decimal,
			real_reached,
		},
		backend::AxBackend,
		control,
		error::{CoreResult, DesktopError, ErrorCode},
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

	/// Reads `element` in one request to its app and lists its children once.
	/// The children are asked for one at a time, so no single request grows
	/// with the app's list.
	fn read_node(&mut self, element: &UIElement) -> CoreResult<(AxProps, Vec<UIElement>)> {
		let automation = self.automation()?;
		let request = automation.create_cache_request().map_err(ax_error)?;
		for property in NODE_PROPERTIES {
			request.add_property(property).map_err(ax_error)?;
		}
		let cached = element.build_updated_cache(&request).map_err(ax_error)?;
		let control_type = cached.get_cached_control_type().map_err(ax_error)?;
		let children = automation
			.get_raw_view_walker()
			.map_err(ax_error)?
			.get_children(element)
			.unwrap_or_default();
		let native_role = control_type.to_string();
		// UIA rectangles already use physical desktop pixels, the same
		// native coordinate space as window metadata and capture geometry.
		let bounds = cached
			.get_cached_bounding_rectangle()
			.ok()
			.map(|rect| AxBounds {
				x:      f64::from(rect.get_left()),
				y:      f64::from(rect.get_top()),
				width:  f64::from(rect.get_right()) - f64::from(rect.get_left()),
				height: f64::from(rect.get_bottom()) - f64::from(rect.get_top()),
			});
		let props = AxProps {
			#[cfg(test)]
			read_as_fingerprint: None,
			role: normalize_role_uia(&native_role),
			native_role,
			title: cached_text(&cached, UIProperty::Name),
			value: cached_text(&cached, UIProperty::ValueValue)
				.or_else(|| cached_text(&cached, UIProperty::LegacyIAccessibleValue)),
			description: cached_text(&cached, UIProperty::HelpText),
			url: None,
			enabled: cached.is_cached_enabled().unwrap_or(false),
			focused: cached.has_cached_keyboard_focus().unwrap_or(false),
			bounds,
			actions: actions(&cached, control_type),
			child_count: u32::try_from(children.len()).unwrap_or(u32::MAX),
			identity: None,
			partial: false,
			label_complete: false,
			selected: None,
			role_name: None,
			unread_children: 0,
		};
		Ok((props, children))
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
		for depth in 0..MAX_ANCESTORS {
			if let Some(hwnd) = direct {
				let root = window::root(hwnd);
				// SAFETY: GetDesktopWindow has no preconditions.
				return (root != unsafe { GetDesktopWindow() }).then_some(root);
			}
			current = walker.get_parent(&current).ok()?;
			if depth + 1 < MAX_ANCESTORS {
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
	/// occluding window is never pressed. Where containment refuses `root`, a
	/// WPF button takes its [`LegacyPress`] default action.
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
				if let Err(refusal) = window::ensure_pattern_safe(root) {
					return match LegacyPress::prepare(&element, root, Some(point)) {
						Some(legacy) => legacy.run(&element, root, refusal).map(|()| true),
						None => Err(refusal),
					};
				}
				press.run().map_err(coordinate_failure)?;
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

	/// Writes `text` into a windowless control without a text value: as a
	/// number into a range control (a WPF slider), or by selecting the item it
	/// names in a selection container (a WPF combo box or list). Either is read
	/// back.
	fn set_number_or_item(&mut self, element: &UIElement, text: &str) -> CoreResult<()> {
		if let Some(range) = present(element.get_pattern::<UIRangeValuePattern>(), "RangeValue")? {
			let root = self.write_root(element)?;
			control::check()?;
			return Self::set_number(root, &range, text);
		}
		if let Some(selection) = present(element.get_pattern::<UISelectionPattern>(), "Selection")? {
			let root = self.write_root(element)?;
			control::check()?;
			return self.select_item(root, element, &selection, text);
		}
		Err(DesktopError::ax_failed(
			"this element offers none of UI Automation's Value, RangeValue and Selection patterns, \
			 so it takes no text, number or item; nothing was written; set it via press/click instead",
		))
	}

	fn write_root(&mut self, element: &UIElement) -> CoreResult<HWND> {
		let root = self.host_root(element).ok_or_else(|| {
			DesktopError::background_unavailable(
				"cannot establish the window hosting this UIA element; nothing was sent",
			)
		})?;
		fresh_write(root)?;
		Ok(root)
	}

	fn set_number(root: HWND, range: &UIRangeValuePattern, text: &str) -> CoreResult<()> {
		let current = range.get_value().map_err(ax_error)?;
		control::check()?;
		let refusal = |reason: &str| {
			DesktopError::ax_failed(format!("{reason}; it reads {current} now; nothing was written"))
		};
		// The number written must spell the text back, so no digit is lost to
		// the parse.
		let value = plain_decimal(text)
			.filter(|_| {
				let (_, integer, fraction) = decimal_value(text);
				let digits = if integer.is_empty() {
					fraction.trim_start_matches('0').len()
				} else {
					integer.len() + fraction.len()
				};
				digits <= 15
			})
			.and_then(|_| text.parse::<f64>().ok())
			.filter(|value| decimal_value(text) == decimal_value(&value.to_string()))
			.ok_or_else(|| {
				refusal(
					"this control takes a number and the text given is not one it can hold: write \
					 plain digits such as \"75\" or \"0.5\", at most 32 characters and 15 significant \
					 digits",
				)
			})?;
		let readonly = range.is_readonly().map_err(ax_error)?;
		control::check()?;
		if readonly {
			return Err(refusal("this control is read-only"));
		}
		let (minimum, maximum) =
			(range.get_minimum().map_err(ax_error)?, range.get_maximum().map_err(ax_error)?);
		control::check()?;
		if !(minimum..=maximum).contains(&value) {
			return Err(refusal(&format!(
				"{text} is outside the control's range {minimum} to {maximum}"
			)));
		}
		fresh_write(root)?;
		range.set_value(value).map_err(|error| {
			DesktopError::input_failed(format!(
				"RangeValue.SetValue({text}) was attempted and may have taken effect ({error})"
			))
		})?;
		let read = range.get_value().map_err(|error| {
			readback_error(
				format_args!("wrote {text}"),
				format_args!("the control's value could not be read back ({error})"),
			)
		})?;
		confirm_number(text, value, read)
	}

	/// Selects the item of the selection container `element` named exactly
	/// `text` among the items currently exposed. A cold combo is opened to
	/// expose its items and closed again while its window remains in front.
	/// Read-back follows a bounded pause for deferred close handlers.
	fn select_item(
		&mut self,
		root: HWND,
		element: &UIElement,
		selection: &UISelectionPattern,
		text: &str,
	) -> CoreResult<()> {
		let items = self.selection_items(element)?;
		if !items.is_empty() {
			let item = pick(items, text)?;
			self.preserve_selection(selection, Some(&item.element))?;
			fresh_write(root)?;
			item.pattern.select().map_err(|error| {
				DesktopError::input_failed(format!(
					"SelectionItem.Select({text:?}) was attempted and may have taken effect ({error})"
				))
			})?;
			return self.confirm_selected(selection, &item.element, text, false);
		}
		let combo = matches!(element.get_control_type().map_err(ax_error)?, ControlType::ComboBox);
		control::check()?;
		let expander = if combo {
			let pattern = present(element.get_pattern::<UIExpandCollapsePattern>(), "ExpandCollapse")?;
			control::check()?;
			match pattern {
				Some(pattern) => {
					let state = pattern.get_state().map_err(|error| {
						DesktopError::ax_failed(format!("ExpandCollapse.GetState failed ({error})"))
					})?;
					control::check()?;
					matches!(state, ExpandCollapseState::Collapsed).then_some(pattern)
				},
				None => None,
			}
		} else {
			None
		};
		let Some(expander) = expander else {
			return Err(DesktopError::ax_failed(
				"this list exposes no selectable items to UI Automation; nothing was selected",
			));
		};
		// Before Expand, cancellation or loss of foreground still sent nothing.
		self.preserve_selection(selection, None)?;
		fresh_write(root)?;
		let expanded = expander.expand();
		let selected = expanded
			.map_err(|error| format!("Expand was attempted and failed ({error})"))
			.and_then(|()| {
				let foreground = || {
					control::check().map_err(|error| error.message)?;
					if !window::owns_foreground(root) {
						return Err(
							"the window lost the foreground after Expand; Select was not sent".to_string(),
						);
					}
					Ok(())
				};
				let realize = std::time::Duration::from_millis(500);
				let realize = control::time_left().map_or(realize, |left| left.min(realize));
				let until = std::time::Instant::now() + realize;
				// A cold combo can return from Expand before its items enter
				// the UIA tree. Wait only while the hosting window stays in front.
				let items = loop {
					foreground()?;
					let items = self
						.selection_items(element)
						.map_err(|error| error.message)?;
					foreground()?;
					let left = until.saturating_duration_since(std::time::Instant::now());
					if !items.is_empty() || left.is_zero() {
						break items;
					}
					let pause = left.min(std::time::Duration::from_millis(10));
					let pause = control::time_left().map_or(pause, |left| left.min(pause));
					control::wait(pause).map_err(|error| error.message)?;
				};
				let item = pick(items, text).map_err(|error| error.message)?;
				fresh_write(root).map_err(|error| {
					if error.code == ErrorCode::BackgroundUnavailable {
						"the window lost the foreground after Expand; Select was not sent".to_string()
					} else {
						format!("Select was not sent: {}", error.message)
					}
				})?;
				item.pattern.select().map_err(|error| {
					format!("SelectionItem.Select({text:?}) was attempted and failed ({error})")
				})?;
				Ok(item)
			});
		// Expand was attempted, even if it returned an error. Cleanup must not
		// be skipped by cancellation or by an unreadable expansion state.
		let before_close = std::time::Instant::now();
		let deadline = control::time_left().map(|left| before_close + left);
		let closed = Self::close_opened(root, &expander);
		match (selected, closed) {
			(Ok(item), Ok(())) => {
				let settle = std::time::Duration::from_millis(150);
				if deadline.is_some_and(|deadline| std::time::Instant::now() + settle > deadline) {
					return Err(DesktopError::ax_unconfirmed(format!(
						"selected {text:?} and the list now reads closed, but the remaining time cannot \
						 cover the full post-close settling window; the selection could not be \
						 confirmed; inspect it before writing again"
					)));
				}
				control::wait(settle).map_err(|error| {
					DesktopError::ax_unconfirmed(format!(
						"selected {text:?} and the list now reads closed, but the selection could not \
						 be confirmed because the full post-close settling window did not finish ({}); \
						 inspect the selection before writing again",
						error.message
					))
				})?;
				self.confirm_selected(selection, &item.element, text, true)
			},
			(Ok(_), Err(close)) => Err(DesktopError::input_failed(format!(
				"selected {text:?}; Expand was attempted; {close}"
			))),
			(Err(failed), closed) => Err(DesktopError::input_failed(format!(
				"Expand was attempted; {failed}; {}",
				closed
					.err()
					.unwrap_or_else(|| "the list now reads closed".to_string())
			))),
		}
	}

	/// Cleanup is independent of cancellation, but never sends Collapse
	/// after the hosting window loses the foreground.
	fn close_opened(root: HWND, expander: &UIExpandCollapsePattern) -> Result<(), String> {
		let before = expander.get_state();
		if matches!(before, Ok(ExpandCollapseState::Collapsed)) {
			return Ok(());
		}
		if !window::owns_foreground(root) {
			return Err(match before {
				Ok(_) => "the list still reads open; the window lost the foreground, so Collapse was \
				          not sent"
					.to_string(),
				Err(error) => format!(
					"the list state is unknown ({error}); the window lost the foreground, so Collapse \
					 was not sent"
				),
			});
		}
		let collapsed = expander.collapse();
		// A provider error does not prove the mutation had no effect.
		match (collapsed, expander.get_state()) {
			(Ok(()), Ok(ExpandCollapseState::Collapsed)) => Ok(()),
			(Err(error), Ok(ExpandCollapseState::Collapsed)) => {
				Err(format!("Collapse failed ({error}), but the list now reads closed"))
			},
			(Ok(()), Ok(_)) => Err("Collapse returned, but the list still reads open".to_string()),
			(Err(error), Ok(_)) => {
				Err(format!("Collapse failed ({error}); the list still reads open"))
			},
			(Ok(()), Err(error)) => {
				Err(format!("Collapse returned, but the list state could not be read ({error})"))
			},
			(Err(error), Err(read)) => {
				Err(format!("Collapse failed ({error}); the list state could not be read ({read})"))
			},
		}
	}

	/// The selectable items of the selection container `element`: exposed
	/// descendants offering `SelectionItem` whose container it is, which a
	/// grouped list nests under its groups.
	fn selection_items(&mut self, element: &UIElement) -> CoreResult<Vec<SelectionItem>> {
		let read_failed = |error: uiautomation::Error| {
			DesktopError::ax_failed(format!(
				"reading the list's items failed ({error}); nothing was selected"
			))
		};
		let automation = self.automation()?;
		let condition = automation
			.create_property_condition(
				UIProperty::IsSelectionItemPatternAvailable,
				Variant::from(true),
				None,
			)
			.map_err(ax_error)?;
		let mut items = Vec::new();
		let found = element
			.find_all(TreeScope::Descendants, &condition)
			.map_err(read_failed)?;
		control::check()?;
		for found in found {
			let pattern = found
				.get_pattern::<UISelectionItemPattern>()
				.map_err(read_failed)?;
			let container = pattern.get_selection_container().map_err(read_failed)?;
			control::check()?;
			if automation
				.compare_elements(&container, element)
				.map_err(read_failed)?
			{
				items.push(SelectionItem {
					name: found.get_name().map_err(read_failed)?,
					element: found,
					pattern,
				});
			}
		}
		control::check()?;
		Ok(items)
	}

	/// Select replaces the whole selection, even in a multiple-selection list.
	fn preserve_selection(
		&mut self,
		selection: &UISelectionPattern,
		target: Option<&UIElement>,
	) -> CoreResult<()> {
		if !selection.can_select_multiple().map_err(ax_error)? {
			return Ok(());
		}
		let selected = selection.get_selection().map_err(ax_error)?;
		let automation = self.automation()?;
		for item in selected {
			if let Some(target) = target
				&& automation
					.compare_elements(&item, target)
					.map_err(ax_error)?
			{
				continue;
			}
			return Err(DesktopError::ax_failed(
				"setValue would replace other selected items in this multiple-selection list; nothing \
				 was changed; press the item or select via click instead",
			));
		}
		Ok(())
	}

	/// Checks that the container's selection is the item selected, alone.
	fn confirm_selected(
		&mut self,
		selection: &UISelectionPattern,
		item: &UIElement,
		text: &str,
		closed: bool,
	) -> CoreResult<()> {
		let automation = self.automation().map_err(|error| {
			readback_error(
				format_args!("selected {text:?}"),
				format_args!("UI Automation was unavailable during read-back ({error})"),
			)
		})?;
		let selected = selection.get_selection().map_err(|error| {
			readback_error(
				format_args!("selected {text:?}"),
				format_args!("the selection could not be read back ({error})"),
			)
		})?;
		if let [only] = selected.as_slice() {
			let same = automation.compare_elements(only, item).map_err(|error| {
				readback_error(
					format_args!("selected {text:?}"),
					format_args!("CompareElements failed during read-back ({error})"),
				)
			})?;
			if same {
				return Ok(());
			}
		}
		let names = selected
			.iter()
			.map(|item| item.get_name().unwrap_or_default())
			.collect::<Vec<_>>()
			.join(", ");
		Err(selection_mismatch(text, &truncate(names), closed))
	}

	/// WPF drops posted wheels, and `ScrollPattern` can activate its window.
	/// Only a foreground container under the point may receive these steps.
	/// `Ok(false)` and `BackgroundUnavailable` send nothing: the caller refuses
	/// the scroll so the background fallback can rerun it with a real wheel.
	pub(super) fn scroll_at_point(
		&mut self,
		root: HWND,
		point: POINT,
		horizontal: i32,
		vertical: i32,
	) -> CoreResult<bool> {
		// Keep horizontal first: the prepared plan is indexed by `!across`.
		let axes = [
			(true, horizontal, wheel_setting(SPI_GETWHEELSCROLLCHARS)),
			(false, vertical, wheel_setting(SPI_GETWHEELSCROLLLINES)),
		];
		// The takeover wheel still scrolls WPF with these settings at 0 (measured
		// on Windows 10), so this refusal leaves the scroll to the fallback.
		if axes
			.iter()
			.all(|&(_, notches, per_notch)| notches == 0 || per_notch == 0)
		{
			return Err(DesktopError::background_unavailable(
				"Windows wheel scrolling is set to 0 lines or characters per notch, so UI Automation \
				 has no step size for this scroll; no input was sent",
			));
		}
		let prepared = wheel_axes(axes);
		let mut run =
			ScrollRun { cutoff: control::reply_deadline(), now: Instant::now, sent: false };
		if !window::owns_foreground(root) || !shows_at(root, point) {
			return Ok(false);
		}
		let automation = run.call(|| self.automation())?;
		let walker = run.call(|| automation.get_raw_view_walker())?;
		let mut eligible = false;
		// A requested axis with no scroll container keeps an unsent scroll for
		// the real wheel, even when the other axis is already at its end.
		let mut unserved = false;
		for (across, notches, per_notch) in axes {
			if notches == 0 || per_notch == 0 {
				continue;
			}
			let axis = if across { "horizontal" } else { "vertical" };
			// Each axis starts under the point after the preceding axis moves.
			let Ok(mut element) = run.call(|| {
				Ok::<_, DesktopError>(automation.element_from_point(Point::new(point.x, point.y)))
			})?
			else {
				if run.sent {
					return Err(run.failure(
						ErrorCode::BackgroundUnavailable,
						format!("no element under the point for the {axis} scroll"),
					));
				}
				return Ok(false);
			};
			let mut found = None;
			for _ in 0..MAX_ANCESTORS {
				if let Ok(pattern) =
					run.call(|| Ok::<_, DesktopError>(element.get_pattern::<UIScrollPattern>()))?
					&& run.call(|| {
						if across {
							pattern.is_horizontally_scrollable()
						} else {
							pattern.is_vertically_scrollable()
						}
					})? {
					let container = run.call(|| Ok::<_, DesktopError>(element.clone()))?;
					found =
						bind_scroll_candidate((pattern, container), root.expose_provenance(), || {
							let raw: isize = run.call(|| element.get_native_window_handle())?.into();
							if raw != 0 {
								return Ok(Some(
									window::root(with_exposed_provenance_mut(raw as usize))
										.expose_provenance(),
								));
							}
							let Ok(parent) =
								run.call(|| Ok::<_, DesktopError>(walker.get_parent(&element)))?
							else {
								return Ok(Some(0));
							};
							element = parent;
							Ok(None)
						})?;
					break;
				}
				let raw: isize = run.call(|| element.get_native_window_handle())?.into();
				if raw != 0 && with_exposed_provenance_mut::<std::ffi::c_void>(raw as usize) == root {
					break;
				}
				let Ok(parent) = run.call(|| Ok::<_, DesktopError>(walker.get_parent(&element)))?
				else {
					break;
				};
				element = parent;
			}
			let Some((pattern, container)) = found else {
				if run.sent {
					return Err(run.failure(
						ErrorCode::BackgroundUnavailable,
						format!("no WPF scroll container under the point for the {axis} scroll"),
					));
				}
				unserved = true;
				continue;
			};
			// An ineligible route still leaves the scroll to takeover. Once a
			// container qualifies, refuse either invalid axis before sending.
			let (amount, steps) = prepared.as_ref().map_err(Clone::clone)?[usize::from(!across)];
			eligible = true;
			let mut anchor = None;
			for _ in 0..steps {
				if !run.step(
					notches > 0,
					|run, fresh| {
						let position = run.call(|| {
							if across {
								pattern.get_horizontal_scroll_percent()
							} else {
								pattern.get_vertical_scroll_percent()
							}
						})?;
						if fresh {
							anchor = content_child(run, &automation, &walker, &container, point)?;
						}
						let offset = match &anchor {
							Some(anchor) => {
								let rect = run.call(|| anchor.get_bounding_rectangle())?;
								let edge = if across {
									rect.get_left()
								} else {
									rect.get_top()
								};
								(rect.get_width() > 0 && rect.get_height() > 0).then(|| -f64::from(edge))
							},
							None => None,
						};
						if !window::owns_foreground(root) || !shows_at(root, point) {
							return Err(run.failure(
								ErrorCode::BackgroundUnavailable,
								"the WPF window is no longer in front under the point",
							));
						}
						Ok(Sample { position, offset })
					},
					|| {
						if across {
							pattern.scroll(amount, ScrollAmount::NoAmount)
						} else {
							pattern.scroll(ScrollAmount::NoAmount, amount)
						}
					},
					control::wait,
				)? {
					break;
				}
			}
		}
		run.finish(eligible, unserved)
	}
}

/// A sent write whose result cannot be observed must not invite a blind retry.
fn readback_error(
	written: std::fmt::Arguments<'_>,
	reason: std::fmt::Arguments<'_>,
) -> DesktopError {
	DesktopError::ax_unconfirmed(format!(
		"{written} and it may have taken effect, but {reason}; inspect it before writing again"
	))
}

/// How long a text write's read-back waits for the value to show: Chromium
/// answers the write before its page has applied it.
const WRITE_SETTLE: Duration = Duration::from_millis(500);

/// The interval between a text write's read-backs.
const WRITE_POLL: Duration = Duration::from_millis(25);

/// Where a text write's read-back stands after a value that does not hold.
enum Settling {
	/// It paused for another try.
	Paused,
	/// The field had all of [`WRITE_SETTLE`].
	Over,
	/// The run was cancelled or ends before that.
	Interrupted,
}

/// Judges a sent write by `confirm`, which returns whether the value could be
/// read and the verdict on it, reading again while the value does not hold and
/// `settling` paused for another try. A value that cannot be read says nothing
/// about the write, unless another value was read before: the write is then
/// unconfirmed, as it is when the field had no time to settle.
fn confirm_settled(
	mut confirm: impl FnMut() -> (bool, CoreResult<()>),
	mut settling: impl FnMut() -> Settling,
) -> CoreResult<()> {
	let mut mismatched = false;
	loop {
		let (readable, verdict) = confirm();
		if mismatched && !readable {
			return Err(readback_error(
				format_args!("wrote the text"),
				format_args!("the field showed another value and then could not be read"),
			));
		}
		if verdict.is_ok() {
			return verdict;
		}
		match settling() {
			Settling::Paused => mismatched = true,
			Settling::Over => return verdict,
			Settling::Interrupted => {
				return Err(readback_error(
					format_args!("wrote the text"),
					format_args!("the run ended while the field still showed another value"),
				));
			},
		}
	}
}

fn confirm_number(text: &str, value: f64, read: f64) -> CoreResult<()> {
	if real_reached(value, read) {
		Ok(())
	} else {
		Err(DesktopError::ax_failed(format!(
			"wrote {text}; the control now reads {read}. The app may have rounded it to a step or \
			 not taken it: inspect it before writing again"
		)))
	}
}

fn selection_mismatch(text: &str, names: &str, closed: bool) -> DesktopError {
	if closed {
		DesktopError::ax_failed(format!(
			"after the list closed, the selection reads [{names}] instead of {text:?}; inspect it \
			 before writing again, do not retry blindly"
		))
	} else {
		DesktopError::ax_failed(format!(
			"selected {text:?}, but the selection now reads [{names}]; the app may have changed it"
		))
	}
}

/// Fresh writes honour cancellation after provider reads and require the
/// exact host window in front, regardless of its toolkit or class.
fn fresh_write(root: HWND) -> CoreResult<()> {
	control::check()?;
	if !window::owns_foreground(root) {
		return Err(DesktopError::background_unavailable(
			"the window must own the foreground for this UIA write; nothing was sent",
		));
	}
	Ok(())
}

/// A selectable item of a selection container.
struct SelectionItem {
	name:    String,
	element: UIElement,
	pattern: UISelectionItemPattern,
}

/// The one item of `items` named exactly `text`.
fn pick(items: Vec<SelectionItem>, text: &str) -> CoreResult<SelectionItem> {
	let count = items.iter().filter(|item| item.name == text).count();
	if count > 1 {
		return Err(DesktopError::ax_failed(format!(
			"{count} items are named {text:?}; nothing was selected"
		)));
	}
	if count == 0 {
		let names = items
			.iter()
			.map(|item| item.name.as_str())
			.collect::<Vec<_>>()
			.join(", ");
		return Err(DesktopError::ax_failed(format!(
			"no currently exposed item is named exactly {text:?}; the exposed items are {}; \
			 virtualized offscreen rows are not searched; nothing was selected",
			truncate(names)
		)));
	}
	Ok(items
		.into_iter()
		.find(|item| item.name == text)
		.expect("one item has the name"))
}

fn bind_scroll_candidate<T>(
	candidate: T,
	root: usize,
	mut next_host: impl FnMut() -> CoreResult<Option<usize>>,
) -> CoreResult<Option<T>> {
	for _ in 0..MAX_ANCESTORS {
		if let Some(host) = next_host()? {
			return Ok((host == root).then_some(candidate));
		}
	}
	Ok(None)
}

/// The most raw-view parents any walk here climbs: to an element's host
/// window, from a hit to its scroll container and from the container to its
/// host, and back from a step's anchor to the container. One limit for all,
/// so no walk gives up on a tree another one accepted.
const MAX_ANCESTORS: usize = 64;

/// The container's child under `point`: content that a scroll moves by what
/// it moves the view, and that rows added or removed past it and a resized
/// view leave in place. `None` when the point shows no such content, such as
/// the container's own scroll bar or a column header, which do not scroll.
fn content_child<N: Fn() -> Instant>(
	run: &ScrollRun<N>,
	automation: &UIAutomation,
	walker: &UITreeWalker,
	container: &UIElement,
	point: POINT,
) -> CoreResult<Option<UIElement>> {
	let Ok(hit) = run.call(|| {
		Ok::<_, DesktopError>(automation.element_from_point(Point::new(point.x, point.y)))
	})?
	else {
		return Ok(None);
	};
	let Some(child) = child_of(
		hit,
		|element| {
			Ok(run
				.call(|| Ok::<_, DesktopError>(walker.get_parent(element)))?
				.ok())
		},
		|parent| run.call(|| automation.compare_elements(parent, container)),
	)?
	else {
		return Ok(None);
	};
	let kind = run.call(|| child.get_control_type())?;
	Ok((!matches!(kind, ControlType::ScrollBar | ControlType::Header)).then_some(child))
}

/// `start` or its ancestor whose parent is the container, within
/// [`MAX_ANCESTORS`] parents.
fn child_of<T>(
	start: T,
	mut parent: impl FnMut(&T) -> CoreResult<Option<T>>,
	mut is_container: impl FnMut(&T) -> CoreResult<bool>,
) -> CoreResult<Option<T>> {
	let mut element = start;
	for _ in 0..MAX_ANCESTORS {
		let Some(up) = parent(&element)? else {
			return Ok(None);
		};
		if is_container(&up)? {
			return Ok(Some(element));
		}
		element = up;
	}
	Ok(None)
}

#[derive(Clone, Copy)]
struct Sample {
	/// `ScrollPattern`'s percent, read only to skip a step at the end: rows
	/// added or removed and a resized view move it too.
	position: f64,
	/// How far the step's anchor moved back: its leading edge, negated, so a
	/// forward step raises it. `None` with no anchor or an anchor not drawn.
	offset:   Option<f64>,
}

/// Every provider call, including lookups and each property read, shares
/// one operation cutoff. A late reply cannot confirm an already sent step.
struct ScrollRun<N> {
	cutoff: Option<Instant>,
	now:    N,
	sent:   bool,
}

impl<N: Fn() -> Instant> ScrollRun<N> {
	/// An unsent failure ends with the closing clause `worker.ts` drops when it
	/// reruns a `BackgroundUnavailable` refusal in takeover.
	fn failure(&self, code: ErrorCode, reason: impl std::fmt::Display) -> DesktopError {
		if self.sent {
			return DesktopError::new(
				ErrorCode::AxUnconfirmed,
				format!("{reason}; scroll sent, not confirmed; inspect before retrying"),
			);
		}
		DesktopError::new(code, format!("{reason}; nothing was sent"))
	}

	fn finish(&self, eligible: bool, unserved: bool) -> CoreResult<bool> {
		if eligible && !self.sent {
			if unserved {
				return Err(self.failure(
					ErrorCode::BackgroundUnavailable,
					"one axis is already at its end and the other has no scroll container under the \
					 point",
				));
			}
			return Err(DesktopError::input_failed("already at the end; nothing was sent"));
		}
		Ok(self.sent)
	}

	fn check(&self) -> CoreResult<()> {
		if self.cutoff.is_some_and(|cutoff| (self.now)() >= cutoff) {
			return Err(self.failure(ErrorCode::Timeout, "the operation's time ran out"));
		}
		control::check().map_err(|error| self.failure(error.code, error.message))
	}

	fn call<T, E: std::fmt::Display>(&self, call: impl FnOnce() -> Result<T, E>) -> CoreResult<T> {
		self.check()?;
		let result = call();
		self.check()?;
		result.map_err(|error| {
			self.failure(
				ErrorCode::BackgroundUnavailable,
				format!("UI Automation unavailable ({error})"),
			)
		})
	}

	fn step(
		&mut self,
		forward: bool,
		mut sample: impl FnMut(&Self, bool) -> CoreResult<Sample>,
		send: impl FnOnce() -> uiautomation::Result<()>,
		mut wait: impl FnMut(Duration) -> CoreResult<()>,
	) -> CoreResult<bool> {
		self.check()?;
		let before = sample(self, true)?;
		self.check()?;
		if before.position < 0.0 {
			return Err(self.failure(ErrorCode::BackgroundUnavailable, "no WPF scroll position"));
		}
		if (forward && before.position >= 100.0) || (!forward && before.position <= 0.0) {
			return Ok(false);
		}
		self.sent = true;
		let result = send();
		self.check()?;
		result.map_err(|error| self.failure(ErrorCode::AxFailed, error))?;
		let Some(from) = before.offset.filter(|from| from.is_finite()) else {
			return Err(self.failure(ErrorCode::AxUnconfirmed, "no scroll offset to read back"));
		};
		let until = (self.now)() + Duration::from_millis(500);
		loop {
			let after = sample(self, false)?;
			self.check()?;
			match after
				.offset
				.filter(|to| to.is_finite())
				.map(|to| to.total_cmp(&from))
			{
				Some(Ordering::Equal) => {},
				Some(Ordering::Greater) if forward => return Ok(true),
				Some(Ordering::Less) if !forward => return Ok(true),
				_ => {
					return Err(self.failure(
						ErrorCode::AxUnconfirmed,
						"the scroll offset read back moved the other way or could not be read",
					));
				},
			}
			let now = (self.now)();
			if now >= until {
				return Err(DesktopError::input_failed(
					"a sent scroll step left the scroll offset where it was; inspect before retrying",
				));
			}
			let end = self.cutoff.map_or(until, |cutoff| cutoff.min(until));
			wait(
				end.saturating_duration_since(now)
					.min(Duration::from_millis(10)),
			)
			.map_err(|error| self.failure(error.code, error.message))?;
		}
	}
}

fn shows_at(root: HWND, point: POINT) -> bool {
	// SAFETY: WindowFromPoint takes a scalar point.
	let visible = unsafe { WindowFromPoint(point) };
	!visible.is_null() && window::root(visible) == root
}

fn wheel_setting(action: u32) -> u32 {
	let mut value = 3_u32;
	// SAFETY: these actions write one u32 to the pointer given.
	let read = unsafe { SystemParametersInfoW(action, 0, (&raw mut value).cast(), 0) };
	if read == 0 { 3 } else { value }
}

/// Bound expanded steps by the posted wheel's maximum notch count, so wheel
/// settings cannot multiply one axis into thousands of provider calls.
const fn wheel_amount(notches: i32, per_notch: u32) -> Option<(ScrollAmount, u32)> {
	let steps = notches.unsigned_abs();
	let (amount, steps) = match (notches > 0, per_notch == u32::MAX) {
		(true, true) => (ScrollAmount::LargeIncrement, steps),
		(false, true) => (ScrollAmount::LargeDecrement, steps),
		(true, false) => (ScrollAmount::SmallIncrement, steps.saturating_mul(per_notch)),
		(false, false) => (ScrollAmount::SmallDecrement, steps.saturating_mul(per_notch)),
	};
	if steps > super::input::MAX_BACKGROUND_WHEEL_STEPS {
		None
	} else {
		Some((amount, steps))
	}
}

/// Prepare both axes before dispatch: a rejected second axis must not leave
/// the first partly applied. Raw wheel range errors retain their hard refusal.
fn wheel_axes(axes: [(bool, i32, u32); 2]) -> CoreResult<[(ScrollAmount, u32); 2]> {
	for (_, notches, _) in axes {
		super::input::background_wheel(notches)?;
	}
	let amounts = axes.map(|(_, notches, per_notch)| wheel_amount(notches, per_notch));
	match amounts {
		[Some(horizontal), Some(vertical)] => Ok([horizontal, vertical]),
		_ => Err(DesktopError::background_unavailable(format!(
			"this scroll exceeds {} UI Automation steps on an axis after applying the Windows wheel \
			 setting; no input was sent",
			super::input::MAX_BACKGROUND_WHEEL_STEPS
		))),
	}
}

fn ax_error(error: impl std::fmt::Display) -> DesktopError {
	DesktopError::ax_failed(format!("UI Automation failed: {error}"))
}

/// The pattern a lookup found, or `None` when the element does not offer it:
/// UI Automation answers that with success and no interface, which reaches us
/// as an error with code 0 ("The operation completed successfully"). Any
/// other failure is an error naming the pattern.
fn present<P>(lookup: uiautomation::Result<P>, name: &str) -> CoreResult<Option<P>> {
	match lookup {
		Ok(pattern) => Ok(Some(pattern)),
		Err(error) if error.code() == 0 => Ok(None),
		Err(error) => Err(DesktopError::ax_failed(format!(
			"reading UI Automation's {name} pattern failed: {error}"
		))),
	}
}

/// Maps a failed lookup of a pattern an action needs, as [`present`] tells
/// a missing pattern from a failed lookup.
fn pattern_error(name: &'static str) -> impl Fn(uiautomation::Error) -> DesktopError {
	move |error| {
		if error.code() == 0 {
			DesktopError::ax_failed(format!(
				"this element does not offer UI Automation's {name} pattern; nothing was sent"
			))
		} else {
			ax_error(error)
		}
	}
}

/// Handle for `element` carrying the `RuntimeId` that identifies it across
/// reads, or none when the element reports none. Read as a property:
/// `UIElement::get_runtime_id` leaks the array UI Automation returns.
pub(in super::super) fn uia_handle(element: UIElement) -> AxHandle {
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
/// refused. For a click, `root` must also show its `point`: a point under
/// another window is no evidence of what lies there.
fn legacy_window(root: HWND, point: Option<POINT>) -> bool {
	is_wpf_class(&window::class_name(root))
		&& !window::has_chromium_descendant(root)
		&& point.is_none_or(|point| shows_at(root, point))
}

/// A coordinate action's failed send, which may already have taken effect.
fn coordinate_failure(error: impl std::fmt::Display) -> DesktopError {
	DesktopError::ax_failed(format!(
		"UIA coordinate action failed and may already have taken effect; do not replay it \
		 automatically: {error}"
	))
}

/// A WPF button's `Invoke` or check box's `Toggle` through
/// `LegacyIAccessible`'s default action, pressed or (a button) clicked at
/// `point`, for a [`legacy_window`] that [`window::ensure_pattern_safe`]
/// refused.
struct LegacyPress {
	action: UILegacyIAccessiblePattern,
	toggle: Option<UITogglePattern>,
	point:  Option<POINT>,
}

impl LegacyPress {
	/// Whether a control of `kind` takes its default action for a press
	/// (`point` is `None`) or a click at `point`: only a button's or check
	/// box's default action is that same press (a list item's may be "Double
	/// Click", a combo box's "Open"), and only a button's that same click: a
	/// check box's toggles it without raising its `Click`.
	const fn qualifies(kind: ControlType, point: Option<POINT>) -> bool {
		matches!((kind, point), (ControlType::Button, _) | (ControlType::CheckBox, None))
	}

	/// `None` where the window or element does not qualify, so the caller
	/// keeps its refusal ([`Self::qualifies`]). Nothing is sent here.
	fn prepare(element: &UIElement, root: HWND, point: Option<POINT>) -> Option<Self> {
		if !legacy_window(root, point) {
			return None;
		}
		let kind = element.get_control_type().ok()?;
		if !Self::qualifies(kind, point) || element.get_framework_id().ok()? != "WPF" {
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
		Some(Self { action, toggle, point })
	}

	/// Sends the default action, unless the host stopped qualifying during the
	/// provider reads (`refusal` stands) or a modal dialog disabled it. A
	/// control disabled meanwhile keeps a click's refusal, as before the
	/// provider reads. A check box is polled for its new state for at most
	/// [`LEGACY_READBACK`] within the call's deadline; a change not seen by
	/// then reports the sent action as unconfirmed. A read already in flight
	/// is not interrupted.
	fn run(self, element: &UIElement, root: HWND, refusal: DesktopError) -> CoreResult<()> {
		if !element.is_enabled().map_err(ax_error)? {
			return Err(if self.point.is_some() {
				refusal
			} else {
				DesktopError::input_failed("the WPF control is disabled; nothing was pressed")
			});
		}
		let before = self
			.toggle
			.as_ref()
			.map(UITogglePattern::get_toggle_state)
			.transpose()
			.map_err(ax_error)?;
		// After the provider reads, which run app code: a Chromium child
		// attached meanwhile or a window moved over the point takes the window
		// out of this route, and a modal dialog disables the host window, not
		// the control.
		if !legacy_window(root, self.point) {
			return Err(refusal);
		}
		window::ensure_window_enabled(root, "pressed")?;
		control::check()?;
		control::dispatching()?;
		let point = self.point;
		self.action.do_default_action().map_err(|error| {
			if point.is_some() {
				coordinate_failure(error)
			} else {
				ax_error(error)
			}
		})?;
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

/// Everything [`AxProps`] reports of an element, fetched in one request:
/// each property or pattern asked for alone is a round trip to the app.
const NODE_PROPERTIES: [UIProperty; 14] = [
	UIProperty::ControlType,
	UIProperty::Name,
	UIProperty::HelpText,
	UIProperty::BoundingRectangle,
	UIProperty::IsEnabled,
	UIProperty::HasKeyboardFocus,
	UIProperty::ValueValue,
	UIProperty::LegacyIAccessibleValue,
	UIProperty::LegacyIAccessibleDefaultAction,
	UIProperty::IsInvokePatternAvailable,
	UIProperty::IsTogglePatternAvailable,
	UIProperty::IsSelectionItemPatternAvailable,
	UIProperty::IsExpandCollapsePatternAvailable,
	UIProperty::IsScrollItemPatternAvailable,
];

/// Text `cached` holds for `property`; `None` when it is empty or the app
/// failed to answer it.
fn cached_text(cached: &UIElement, property: UIProperty) -> Option<String> {
	match cached.get_cached_property_value(property).ok()?.get_value() {
		Ok(Value::STRING(text)) if !text.is_empty() => Some(text),
		_ => None,
	}
}

fn cached_flag(cached: &UIElement, property: UIProperty) -> bool {
	cached
		.get_cached_property_value(property)
		.and_then(|value| value.get_value())
		.is_ok_and(|value| matches!(value, Value::BOOL(true)))
}

fn actions(cached: &UIElement, control_type: ControlType) -> Vec<String> {
	let can_invoke = cached_flag(cached, UIProperty::IsInvokePatternAvailable);
	let can_toggle = cached_flag(cached, UIProperty::IsTogglePatternAvailable);
	let can_select = cached_flag(cached, UIProperty::IsSelectionItemPatternAvailable);
	let can_expand = cached_flag(cached, UIProperty::IsExpandCollapsePatternAvailable);
	let can_legacy_press = cached_text(cached, UIProperty::LegacyIAccessibleDefaultAction).is_some();
	let mut actions = Vec::with_capacity(8);
	if can_invoke
		|| can_toggle
		|| can_select
		|| can_legacy_press
		|| (can_expand && control_type == ControlType::MenuItem)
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
	if cached_flag(cached, UIProperty::IsScrollItemPatternAvailable) {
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
		let address = root.expose_provenance();
		// SAFETY: IsWindow validates the provider-supplied native handle.
		if unsafe { IsWindow(root) } == 0 {
			return Err(
				DesktopError::window_not_found("the UIA element's window no longer exists")
					.name_missing_window(&address.to_string()),
			);
		}
		windows
			.iter()
			.find(|window| window.id.parse::<usize>().ok() == Some(address))
			.map(|window| window.id.clone())
			.ok_or_else(|| {
				DesktopError::window_not_found(
					"the UIA element's exact native window is not an available target",
				)
				.name_missing_window(&address.to_string())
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
		Ok(self.read_node(Self::element(handle)?)?.0)
	}

	fn walk_node(
		&mut self,
		handle: &AxHandle,
		_bounds: WalkBounds,
		_max_children: u32,
	) -> CoreResult<(AxProps, Vec<AxHandle>)> {
		let (props, children) = self.read_node(Self::element(handle)?)?;
		Ok((props, children.into_iter().map(uia_handle).collect()))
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
				&& let Some(press) = LegacyPress::prepare(element, root, None)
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
		// A windowless control without a text value, such as a WPF slider or
		// combo box, takes a number or the item it should select.
		let native = native_window(element);
		let mut value = None;
		if native.is_none() {
			self.contained(
				element,
				|| present(element.get_pattern::<UIValuePattern>(), "Value"),
				|found| {
					value = found;
					Ok(())
				},
			)?;
			if value.is_none() {
				return self.set_number_or_item(element, text);
			}
		}
		let password = element.is_password().ok();
		let secure = password.unwrap_or(true);
		let hwnd = native.map(super::value_write::combo_target);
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
				|| match value {
					Some(pattern) => Ok(pattern),
					None => element
						.get_pattern::<UIValuePattern>()
						.map_err(pattern_error("Value")),
				},
				|pattern| pattern.set_value(text).map_err(ax_error),
			)?,
		}
		// Password providers cannot supply evidence, so do not query hidden
		// or protected representations just to discard them.
		let confirm = || {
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
				return (true, Ok(()));
			}
			let verdict =
				super::value_write::verdict(text, pattern.as_deref(), legacy.as_deref(), password);
			(read.is_some(), verdict)
		};
		let written = Instant::now();
		let allowed = control::time_left().map_or(WRITE_SETTLE, |left| left.min(WRITE_SETTLE));
		confirm_settled(confirm, || {
			let waited = written.elapsed();
			if waited >= WRITE_SETTLE {
				Settling::Over
			} else if waited >= allowed || control::check().is_err() {
				Settling::Interrupted
			} else {
				control::settle(WRITE_POLL);
				Settling::Paused
			}
		})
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
			super::{
				ax::{AxRegistry, RootState, WindowRoot, query},
				error::ErrorCode,
				types::AxQuery,
			},
			window::tests::{
				ButtonThread, button, button_parent, click_messages, clicks, object_requests, record,
				rect, window as topmost,
			},
		},
		*,
	};

	#[test]
	fn expanded_wheel_steps_are_bounded_before_dispatch() {
		// 273 expanded steps is the cap; the wheel setting multiplies notches,
		// page scrolling counts one step per notch.
		assert_eq!(wheel_amount(-91, 3), Some((ScrollAmount::SmallDecrement, 273)));
		assert_eq!(wheel_amount(274, 1), None);
		assert_eq!(wheel_amount(3, 100), None);
		assert_eq!(wheel_amount(273, u32::MAX), Some((ScrollAmount::LargeIncrement, 273)));
		assert_eq!(wheel_amount(i32::MIN, u32::MAX - 1), None);
	}

	#[test]
	fn oversized_second_axis_refuses_the_whole_scroll_plan() {
		let error = wheel_axes([(true, 1, 3), (false, 3, 100)]).unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable);
		// No axis plan is returned for dispatch, including the valid first axis.
		let error = wheel_axes([(true, 1, 3), (false, 274, 3)]).unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		let axes = wheel_axes([(true, 1, 3), (false, 91, 3)]).unwrap();
		assert_eq!((axes[0].1, axes[1].1), (3, 273));
	}

	#[test]
	fn a_write_is_judged_by_the_value_it_settles_on() {
		let judge = |reads: &[Option<&str>], end: fn() -> Settling| {
			let read = std::cell::Cell::new(0);
			confirm_settled(
				|| {
					let value = reads[read.get()];
					let verdict = super::super::value_write::verdict("new", value, None, Some(false));
					(value.is_some(), verdict)
				},
				|| {
					read.set(read.get() + 1);
					if read.get() < reads.len() {
						Settling::Paused
					} else {
						end()
					}
				},
			)
		};
		// Chromium still shows the old value right after answering the write.
		assert!(judge(&[Some("old"), Some("old"), Some("new")], || Settling::Over).is_ok());
		let error = judge(&[Some("old"), Some("NEW")], || Settling::Over).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed);
		assert!(error.message.contains("NEW"), "{error}");
		// The page removed the field: nothing shows it took the value.
		let error = judge(&[Some("old"), None], || Settling::Over).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
		// The run ended before the field could settle: the old value is no
		// evidence of failure.
		let error = judge(&[Some("old")], || Settling::Interrupted).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
	}

	#[test]
	fn unreadable_readback_after_a_sent_write_is_unconfirmed() {
		for (written, reason) in [
			("wrote 75", "the control's value could not be read back"),
			("selected \"Two\"", "UI Automation was unavailable during read-back"),
			("selected \"Two\"", "the selection could not be read back"),
			("selected \"Two\"", "CompareElements failed during read-back"),
		] {
			let error = readback_error(format_args!("{written}"), format_args!("{reason}"));
			assert_eq!(error.code, ErrorCode::AxUnconfirmed);
			assert!(error.message.contains(written), "{error}");
			assert!(error.message.contains(reason), "{error}");
			assert!(error.message.contains("may have taken effect"), "{error}");
		}
	}

	#[test]
	fn a_readable_number_mismatch_after_a_write_is_failed() {
		confirm_number("75", 75.0, 75.0).unwrap();
		let error = confirm_number("75", 75.0, 70.0).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed);
		assert!(error.message.contains("wrote 75"), "{error}");
		assert!(error.message.contains("now reads 70"), "{error}");
	}

	#[test]
	fn a_readable_selection_mismatch_is_failed_whether_warm_or_closed() {
		for closed in [false, true] {
			let error = selection_mismatch("Two", "One", closed);
			assert_eq!(error.code, ErrorCode::AxFailed);
			assert!(error.message.contains("\"Two\""), "{error}");
			assert!(error.message.contains("reads [One]"), "{error}");
		}
	}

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
	fn find_looks_a_control_up_once_and_reads_it_whole() {
		let fixture = ButtonThread::new();
		let (parent_id, button_id) = fixture.run(|| {
			let parent = button_parent();
			let button = button(parent, "BUTTON", BS_PUSHBUTTON as u32);
			record(button);
			(parent as usize, button as usize)
		});
		let mut ax = Win32Ax::new();
		let element = ax
			.automation()
			.unwrap()
			.element_from_handle(Handle::from(button_id as isize))
			.unwrap();
		let root = WindowRoot {
			id:      button_id.to_string(),
			app:     String::new(),
			state:   RootState::Visible { focused: false },
			element: uia_handle(element),
		};
		fixture.run(object_requests);

		let found = query(&mut ax, &mut AxRegistry::default(), &root, &AxQuery::default()).unwrap();

		let mut requests = fixture.run(object_requests);
		let sent = requests.len();
		requests.sort_unstable();
		requests.dedup();
		assert_ne!(sent, 0);
		assert_eq!(requests.len(), sent, "an object was asked for twice");
		let [node] = &found.nodes[..] else {
			panic!("{found:?}")
		};
		assert_eq!((node.role.as_str(), node.title.as_deref()), ("button", Some("b")));
		assert_eq!(node.actions.as_deref(), Some(&["press".to_string(), "invoke".to_string()][..]));
		// SAFETY: the fixture thread owns the window.
		fixture.run(move || unsafe { DestroyWindow(parent_id as HWND) });
	}

	/// A WPF window with a slider, a combo box and a second combo box nobody
	/// opens before the test, and an unrelated window of the same app, in its
	/// own `PowerShell` process as an app's would be. It prints `ready` and
	/// the two windows' handles once they show, then what happens to its
	/// controls (`level`, `opened`, `selected`, `closed`) and `mark` for each
	/// mark posted to it.
	const WPF_VALUES: &str = r#"
Add-Type -ReferencedAssemblies PresentationFramework,PresentationCore,WindowsBase,System.Xaml,System.Windows.Forms,WindowsFormsIntegration,System.Drawing -TypeDefinition @'
using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
public static class Fixture {
	static Window window, other;
	static ListBox multiple;
	static bool steal;
	static void Say(string line) { Console.Out.WriteLine(line); Console.Out.Flush(); }
	static IntPtr Hook(IntPtr hwnd, int message, IntPtr w, IntPtr l, ref bool handled) {
		if (message == 0x8007) Say("mark");
		else if (message == 0x8008) steal = true;
		else if (message == 0x8009) {
			string selected = "";
			foreach (var item in multiple.SelectedItems) selected += item + ",";
			Say("multiple " + selected);
		}
		return IntPtr.Zero;
	}
	static ComboBox Combo(string name, params string[] items) {
		var combo = new ComboBox();
		foreach (var item in items) combo.Items.Add(item);
		AutomationProperties.SetName(combo, name);
		combo.DropDownOpened += (sender, e) => {
			Say("opened");
			if (steal) { steal = false; other.Activate(); }
		};
		combo.DropDownClosed += (sender, e) => Say("closed");
		combo.SelectionChanged += (sender, e) => Say("selected " + combo.SelectedItem);
		return combo;
	}
	static IntPtr Handle(Window window) { return new WindowInteropHelper(window).Handle; }
	public static void Run() {
		var level = new Slider { Minimum = 0, Maximum = 100 };
		AutomationProperties.SetName(level, "Level");
		level.ValueChanged += (sender, e) => Say("level " + e.NewValue);
		var panel = new StackPanel();
		panel.Children.Add(level);
		panel.Children.Add(Combo("Choice", "One", "Two", "Three"));
		panel.Children.Add(Combo("Cold", "Red", "Blue"));
		panel.Children.Add(Combo("Missing", "Red", "Blue"));
		var reset = Combo("Reset", "One", "Two");
		reset.DropDownClosed += (sender, e) => { reset.SelectedItem = "One"; };
		panel.Children.Add(reset);
		var commit = Combo("Commit", "One", "Two");
		commit.SelectionChanged += (sender, e) => {
			if (commit.IsDropDownOpen && (string)commit.SelectedItem == "Two") commit.SelectedItem = "One";
		};
		commit.DropDownClosed += (sender, e) => { commit.SelectedItem = "Two"; };
		panel.Children.Add(commit);
		multiple = new ListBox { SelectionMode = SelectionMode.Multiple };
		AutomationProperties.SetName(multiple, "Multiple");
		foreach (var item in new[] { "Red", "Green", "Blue" }) multiple.Items.Add(item);
		multiple.SelectedItems.Add("Red");
		multiple.SelectedItems.Add("Green");
		panel.Children.Add(multiple);
		var button = new Button { Content = "OffSide" };
		AutomationProperties.SetName(button, "OffSide");
		button.Click += (sender, e) => Say("clicked");
		var offSide = new System.Windows.Forms.Form {
			Text = "omp test: off-side", StartPosition = System.Windows.Forms.FormStartPosition.Manual,
			Left = 360, Top = 40, Width = 240, Height = 140
		};
		offSide.Controls.Add(new System.Windows.Forms.Integration.ElementHost {
			Child = button, Dock = System.Windows.Forms.DockStyle.Fill
		});
		window = new Window { Title = "omp test: wpf values", Left = 40, Top = 40, Width = 300, Height = 400, Content = panel };
		other = new Window { Title = "omp test: wpf other", ShowActivated = false, Left = 360, Top = 40, Width = 240, Height = 140 };
		window.SourceInitialized += (sender, e) => HwndSource.FromHwnd(Handle(window)).AddHook(Hook);
		window.ContentRendered += (sender, e) => {
			offSide.Show(); other.Show(); window.Activate();
			Say("ready " + Handle(window) + " " + Handle(other) + " " + offSide.Handle);
		};
		window.ShowDialog();
	}
}
'@
[Fixture]::Run()
"#;

	struct WpfValues {
		host:   std::process::Child,
		output: std::io::BufReader<std::process::ChildStdout>,
		window: HWND,
	}

	impl WpfValues {
		fn line(&mut self) -> String {
			use std::io::BufRead;
			let mut line = String::new();
			assert_ne!(self.output.read_line(&mut line).unwrap(), 0, "the WPF window closed");
			line.trim().to_string()
		}

		/// Posts `message` to the window.
		fn post(&self, message: u32) {
			use windows_sys::Win32::UI::WindowsAndMessaging::PostMessageW;
			// SAFETY: a plain message to a window this test's fixture owns.
			unsafe { PostMessageW(self.window, message, 0, 0) };
		}

		/// What the window printed since the last call: everything that
		/// happened in it before it read a mark posted now.
		fn printed(&mut self) -> Vec<String> {
			self.post(MARK);
			let mut lines = Vec::new();
			loop {
				match self.line() {
					mark if mark == "mark" => return lines,
					line => lines.push(line),
				}
			}
		}
	}

	impl Drop for WpfValues {
		fn drop(&mut self) {
			let _ = self.host.kill();
			let _ = self.host.wait();
		}
	}

	/// Posted to the WPF window: it prints `mark` when it reads it.
	const MARK: u32 = 0x8007;
	/// Posted to the WPF window: the next list to open activates its other
	/// window, as a user switching windows would.
	const STEAL: u32 = 0x8008;

	#[test]
	#[ignore = "moves the foreground between windows it opens; run with --ignored from a focused \
	            terminal in a signed-in desktop session"]
	fn set_value_writes_a_wpf_slider_as_a_number_and_a_combo_box_as_its_item() {
		use std::{process::Stdio, sync::Arc, time::Duration};

		use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow};

		use crate::desktop::{
			Request, Response, Worker,
			control::{self, CancellationSource},
			types::{AxQuery, DisplaySelector, Target},
		};

		let _serial = control::OWNERSHIP_TEST.lock();
		let mut host = std::process::Command::new("powershell")
			.args(["-NoProfile", "-Command", WPF_VALUES])
			.stdout(Stdio::piped())
			.spawn()
			.unwrap();
		let output = std::io::BufReader::new(host.stdout.take().unwrap());
		// From here a failed assertion still closes the windows.
		let mut app = WpfValues { host, output, window: std::ptr::null_mut() };
		let ready = app.line();
		let words = ready.split(' ').collect::<Vec<_>>();
		assert_eq!(words[0], "ready");
		let handle = |word: &str| with_exposed_provenance_mut(word.parse::<usize>().unwrap());
		let (window, other): (HWND, HWND) = (handle(words[1]), handle(words[2]));
		let off_side: HWND = handle(words[3]);
		app.window = window;
		let mut worker =
			Worker::new(DisplaySelector::Active, Arc::default(), Arc::default(), Default::default());
		let token = CancellationSource::default().token();
		// SAFETY: GetForegroundWindow has no preconditions.
		let foreground = || unsafe { GetForegroundWindow() };
		let mut set = |name: &str, value: &str| {
			let query = AxQuery { title: Some(name.to_string()), ..AxQuery::default() };
			let request = Request::AxQuery {
				target: Target::Window(
					if name == "OffSide" { off_side } else { window }
						.expose_provenance()
						.to_string(),
				),
				query,
				reply: flume::unbounded().0,
			};
			let Response::Found(found) = worker.execute(&request, &token).unwrap() else {
				panic!("AxQuery returns a find result");
			};
			let nodes = found.nodes;
			let request = Request::AxSetValue {
				reference: nodes[0].ref_.clone(),
				value:     value.to_string(),
				reply:     flume::unbounded().0,
			};
			worker.execute(&request, &token).map(drop)
		};
		// SAFETY: a window of this test's fixture.
		unsafe { SetForegroundWindow(window) };
		assert!(
			window::wait_for_foreground(window, Duration::from_secs(2)).unwrap(),
			"the WPF window did not come to the front: run from a focused terminal"
		);

		set("Level", "0.5").unwrap();
		assert_eq!(app.printed(), ["level 0.5"]);
		// More digits than the number written holds: refused before writing.
		let error = set("Level", "0.5000000000000001").unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed, "{error}");
		assert_eq!(app.printed(), Vec::<String>::new());

		let error = set("Multiple", "Blue").unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed, "{error}");
		app.post(0x8009);
		assert_eq!(app.printed(), ["multiple Red,Green,"]);

		// A combo box never opened has no items until its list opens: it is
		// opened, the item selected, and the list closed again.
		set("Choice", "Two").unwrap();
		assert_eq!(app.printed(), ["opened", "selected Two", "closed"]);
		let error = set("Choice", "Four").unwrap_err();
		assert!(
			error
				.message
				.contains("the exposed items are One, Two, Three"),
			"{error}"
		);
		assert_eq!(app.printed(), Vec::<String>::new());

		let error = set("Missing", "Green").unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed, "{error}");
		assert!(error.message.contains("the list now reads closed"), "{error}");
		// UIA's Collapsed state can precede WPF's deferred DropDownClosed.
		// Wait for the event, not a posted mark, before checking what was sent.
		let mut printed = Vec::new();
		loop {
			let line = app.line();
			let closed = line == "closed";
			printed.push(line);
			if closed {
				break;
			}
		}
		assert_eq!(printed, ["opened", "closed"]);
		assert_eq!(app.printed(), Vec::<String>::new());

		let error = set("Reset", "Two").unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed, "{error}");
		assert!(
			error
				.message
				.contains("after the list closed, the selection reads"),
			"{error}"
		);
		assert!(error.message.contains("selection reads [One]"), "{error}");
		assert_eq!(app.printed(), ["opened", "selected Two", "closed", "selected One"]);

		// The selected item is restored while open but committed on close.
		set("Commit", "Two").unwrap();
		assert_eq!(app.printed(), [
			"opened",
			"selected Two",
			"selected One",
			"closed",
			"selected Two"
		]);

		// The window losing the foreground once the list is open stops the
		// selection.
		app.post(STEAL);
		assert_eq!(app.printed(), Vec::<String>::new());
		let error = set("Cold", "Blue").unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed, "{error}");
		assert!(error.message.contains("lost the foreground"), "{error}");
		let printed = app.printed();
		assert!(printed.iter().any(|line| line == "opened"), "{printed:?}");
		assert!(!printed.iter().any(|line| line.starts_with("selected")), "{printed:?}");
		assert_eq!(foreground(), other);

		// Behind another window nothing is sent.
		// A covered windowless button in an unguarded WinForms host still
		// refuses for its missing writable patterns, not its foreground.
		let error = set("OffSide", "anything").unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed, "{error}");
		for (name, value) in [("Level", "70"), ("Choice", "Three")] {
			let error = set(name, value).unwrap_err();
			assert_eq!(error.code, ErrorCode::BackgroundUnavailable, "{error}");
		}
		assert_eq!(app.printed(), Vec::<String>::new());
		assert_eq!(foreground(), other);
	}

	#[test]
	fn scroll_candidate_rejects_foreign_and_unknown_hosts() {
		// A container whose host window is 20 parents up, past the old limit.
		let deep = [vec![None; 20], vec![Some(1)]].concat();
		for (hosts, expected) in [
			(&deep[..], Some("pattern")),
			(&[None, Some(2)][..], None),
			(&[None; MAX_ANCESTORS][..], None),
		] {
			let mut hosts = hosts.iter().copied();
			assert_eq!(
				bind_scroll_candidate("pattern", 1, || Ok(hosts.next().flatten())).unwrap(),
				expected
			);
		}
	}

	#[test]
	fn anchor_walk_reaches_any_container_the_container_walk_finds() {
		// Element `n`'s parent is `n + 1`; the container is `depth` parents
		// above the hit, as under a nested tree item.
		for (depth, expected) in [(MAX_ANCESTORS, Some(MAX_ANCESTORS - 1)), (MAX_ANCESTORS + 1, None)]
		{
			let child = child_of(0, |element| Ok(Some(element + 1)), |parent| Ok(*parent == depth));
			assert_eq!(child.unwrap(), expected, "container {depth} parents up");
		}
	}

	#[test]
	fn wpf_provider_failure_before_send_leaves_the_scroll_to_the_fallback() {
		let run = ScrollRun { cutoff: None, now: Instant::now, sent: false };
		let error = run
			.call(|| Err::<(), _>("provider disappeared"))
			.unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable);
		// `worker.ts` drops this closing clause from the takeover notice.
		assert!(error.message.ends_with("; nothing was sent"), "{error}");
	}

	#[test]
	fn a_mixed_wpf_scroll_with_an_axis_without_a_container_falls_back_only_unsent() {
		// One axis's container is at its end; the other requested axis has none.
		for (sent, expected) in [(false, Err(ErrorCode::BackgroundUnavailable)), (true, Ok(true))] {
			let run = ScrollRun { cutoff: None, now: Instant::now, sent };
			assert_eq!(run.finish(true, true).map_err(|error| error.code), expected, "sent: {sent}");
		}
	}

	#[test]
	fn wpf_scroll_deadline_and_offset_readback() {
		use std::cell::Cell;

		use super::super::super::error::ErrorCode::{AxUnconfirmed, InputFailed, Timeout};

		// A list that scrolls by item, in rows: (offset, rows shown, rows).
		// The anchor's movement gives the offset in rows when it exists.
		type Layout = (f64, f64, f64);
		let coherent = |layout: Layout| (layout, Some(layout.0));
		let percent = |(offset, shown, rows): Layout| 100.0 * offset / (rows - shown);
		let top = coherent((2.0, 4.0, 400.0));
		// The anchor is arbitrary; all decisions use the injected clock.
		let start = Instant::now();
		for (case, before, after, expected, reads, sends) in [
			("expired", top, top, Err(Timeout), 0, 0),
			("late", top, coherent((3.0, 4.0, 400.0)), Err(AxUnconfirmed), 3, 1),
			// A tall row leaves and five short rows fit: the same percent and view
			// size as the removal below.
			(
				"moved, one more row shown",
				coherent((4.0, 4.0, 400.0)),
				coherent((5.0, 5.0, 400.0)),
				Ok(true),
				4,
				1,
			),
			(
				"rows removed",
				coherent((4.0, 4.0, 400.0)),
				coherent((4.0, 4.0, 320.0)),
				Err(InputFailed),
				6,
				1,
			),
			(
				"offset moved back",
				coherent((5.0, 4.0, 400.0)),
				coherent((4.0, 4.0, 400.0)),
				Err(AxUnconfirmed),
				4,
				1,
			),
			(
				"no anchor",
				((2.0, 4.0, 400.0), None),
				((3.0, 4.0, 400.0), None),
				Err(AxUnconfirmed),
				1,
				1,
			),
			("end", coherent((396.0, 4.0, 400.0)), top, Err(InputFailed), 2, 0),
		] {
			let cutoff = start + Duration::from_secs(1);
			let clock = Cell::new(if case == "expired" { cutoff } else { start });
			let (read_count, send_count) = (Cell::new(0), Cell::new(0));
			let mut run = ScrollRun { cutoff: Some(cutoff), now: || clock.get(), sent: false };
			let result = run.step(
				true,
				|run, _anchor| {
					let (position, offset) = if run.sent { after } else { before };
					let read = |value: f64| {
						read_count.set(read_count.get() + 1);
						if run.sent && case == "late" {
							clock.set(cutoff);
						}
						Ok::<_, DesktopError>(value)
					};
					Ok(Sample {
						position: run.call(|| read(percent(position)))?,
						offset:   offset.map(|offset| run.call(|| read(offset))).transpose()?,
					})
				},
				|| {
					send_count.set(send_count.get() + 1);
					Ok(())
				},
				|_| {
					clock.set(clock.get() + Duration::from_millis(600));
					Ok(())
				},
			);
			let result = result.and_then(|moved| {
				if moved {
					Ok(true)
				} else {
					run.finish(true, false)
				}
			});
			assert_eq!(result.map_err(|error| error.code), expected, "{case}");
			assert_eq!((read_count.get(), send_count.get()), (reads, sends), "{case}");
		}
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
		assert!(legacy_window(wpf_window, None));
		assert!(!legacy_window(hosting, None), "a WebView2 or CEF child");
		assert!(!legacy_window(other, None));
		// A click qualifies only where no window, even disabled, covers it.
		let behind = topmost("HwndWrapper[omp-test;;legacy]", rect(450, 100, 550, 200));
		let front = topmost("HwndWrapper[omp-test;;legacy]", rect(500, 100, 600, 200));
		let (shown, covered) = (POINT { x: 475, y: 150 }, POINT { x: 525, y: 150 });
		assert!(legacy_window(behind, Some(shown)));
		assert!(!legacy_window(behind, Some(covered)), "a covered point");
		// SAFETY: this thread owns `front`.
		unsafe { EnableWindow(front, 0) };
		assert!(!legacy_window(behind, Some(covered)), "a point a disabled window covers");
		// SAFETY: this thread owns the windows; destroying `hosting` destroys
		// its child.
		unsafe {
			DestroyWindow(wpf_window);
			DestroyWindow(hosting);
			DestroyWindow(other);
			DestroyWindow(behind);
			DestroyWindow(front);
		}
	}

	/// A WPF window with buttons, check boxes, a disabled button and a list
	/// row, and an unrelated window of the same app placed beside it, in its
	/// own `PowerShell` process as an app's would be. It prints `ready` and the
	/// two windows' handles once both show, then what its controls do
	/// (`checked` when the check box's state changes, `clicked` for its
	/// `Click`, which a UI Automation toggle does not raise), `activated`
	/// whenever the window becomes active, `mark` for each mark posted to it,
	/// and `modal` once the dialog [`PRESS_MODAL`] opens over it shows; also
	/// `covered` once [`PRESS_COVER`] moved the other window.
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
		else if (message == 0x8009) window.Dispatcher.BeginInvoke(new Action(() => {
			other.Left = window.Left;
			other.Top = window.Top;
			window.Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(() => Say("covered")));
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
			self
				.output
				.recv_timeout(Duration::from_secs(60))
				.expect("the WPF fixture closed or printed nothing for 60 s")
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
	/// Posted to the WPF window: it moves its app's other window over it.
	const PRESS_COVER: u32 = 0x8009;

	#[test]
	#[ignore = "moves the foreground between windows it opens; run with --ignored from a focused \
	            terminal in a signed-in desktop session"]
	fn press_acts_on_a_wpf_window_behind_another_and_leaves_it_there() {
		use std::{process::Stdio, sync::Arc};

		use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

		use crate::desktop::{
			ParsedPointerOptions, Request, Response, Worker,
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
		let mut worker =
			Worker::new(DisplaySelector::Active, Arc::default(), Arc::default(), Default::default());
		let token = CancellationSource::default().token();
		let target = Target::Window(window.expose_provenance().to_string());
		// SAFETY: GetForegroundWindow has no preconditions.
		let foreground = || unsafe { GetForegroundWindow() };
		let find = |worker: &mut Worker, name: &str| {
			let query = AxQuery { title: Some(name.to_string()), ..AxQuery::default() };
			let request =
				Request::AxQuery { target: target.clone(), query, reply: flume::unbounded().0 };
			let Response::Found(found) = worker.execute(&request, &token).unwrap() else {
				panic!("AxQuery returns a find result");
			};
			let nodes = found.nodes;
			nodes[0].ref_.clone()
		};
		let press = |worker: &mut Worker, name: &str| {
			let request = Request::AxPerform {
				reference: find(worker, name),
				action:    "press".to_string(),
				menu:      None,
				reply:     flume::unbounded().0,
			};
			worker.execute(&request, &token).map(drop)
		};
		let click = |worker: &mut Worker, name: &str| {
			let request = Request::AxClick {
				reference: find(worker, name),
				options:   ParsedPointerOptions::parse(None).unwrap(),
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

		// A button clicked where the window shows takes the same route. A check
		// box's default action would skip its `Click`, and a control another
		// window covers is not what the caller saw: both send nothing.
		click(&mut worker, "Bump").unwrap();
		assert_eq!(app.printed(2, 1), ["bumped"]);
		let error = click(&mut worker, "Check").unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable, "{error}");
		assert_eq!(app.printed(2, 1), Vec::<String>::new());
		app.post(PRESS_COVER);
		assert_eq!(app.until("covered"), Vec::<String>::new());
		let error = click(&mut worker, "Bump").unwrap_err();
		assert_eq!(error.code, ErrorCode::BackgroundUnavailable, "{error}");
		assert_eq!(app.printed(2, 1), Vec::<String>::new());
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
		assert_eq!(app.printed(2, 1), Vec::<String>::new());
	}

	#[test]
	fn a_check_box_takes_its_default_action_for_a_press_not_a_click() {
		let point = Some(POINT { x: 1, y: 1 });
		assert!(LegacyPress::qualifies(ControlType::Button, point));
		assert!(!LegacyPress::qualifies(ControlType::CheckBox, point), "its action skips Click");
		assert!(LegacyPress::qualifies(ControlType::CheckBox, None));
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
