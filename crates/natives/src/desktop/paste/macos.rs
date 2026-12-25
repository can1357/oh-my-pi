//! `NSPasteboard.changeCount` detects an intervening copy, but checking it
//! followed by `clearContents` is not compare-and-swap. Neither sequence may
//! be used to restore the general pasteboard. `AXSelectedText` is a single
//! target-local replacement; unlike posting Cmd-V it never consults it.
use std::ptr::{self, NonNull};

use objc2_application_services::{AXError, AXUIElement};
use objc2_core_foundation::{CFBoolean, CFRetained, CFString, CFType};

use super::{
	AxHandle, CoreResult, DesktopError, DesktopWindow, Format, OperationToken, changed, uncertain,
};

pub(super) struct Offer<'a> {
	element: &'a AXUIElement,
	value:   CFRetained<CFString>,
}

fn attribute(element: &AXUIElement, name: &str) -> CoreResult<Option<CFRetained<CFType>>> {
	let mut value: *const CFType = ptr::null();
	// SAFETY: the out slot is valid and a successful Copy returns a +1 object.
	match unsafe {
		element.copy_attribute_value(&CFString::from_str(name), NonNull::from(&mut value))
	} {
		AXError::Success => Ok(NonNull::new(value.cast_mut()).map(|p| {
			// SAFETY: the successful Copy above returned this +1 object, and
			// `CFRetained` takes over exactly that one reference.
			unsafe { CFRetained::from_raw(p) }
		})),
		AXError::AttributeUnsupported | AXError::NoValue => Ok(None),
		_ => Err(changed()),
	}
}

fn check(element: &AXUIElement) -> CoreResult<()> {
	let string = |name| -> CoreResult<Option<String>> {
		attribute(element, name)?
			.map(|v| {
				v.downcast::<CFString>()
					.map(|v| v.to_string())
					.map_err(|_| changed())
			})
			.transpose()
	};
	if !matches!(string("AXRole")?.as_deref(), Some("AXTextArea" | "AXTextField" | "AXComboBox"))
		|| string("AXSubrole")?.as_deref() == Some("AXSecureTextField")
	{
		return Err(changed());
	}
	for name in ["AXFocused", "AXEnabled"] {
		let yes = attribute(element, name)?
			.and_then(|v| v.downcast::<CFBoolean>().ok())
			.is_some_and(|v| v.as_bool());
		if !yes {
			return Err(changed());
		}
	}
	// A sheet sometimes advertises the parent as AXWindow. Require the
	// independent top-level element too; never paste into its modal sheet.
	let owner = attribute(element, "AXWindow")?.ok_or_else(changed)?;
	let top = attribute(element, "AXTopLevelUIElement")?.ok_or_else(changed)?;
	if *owner != *top {
		return Err(changed());
	}
	let mut writable = 0;
	// SAFETY: `writable` lives through the synchronous call.
	if unsafe {
		element.is_attribute_settable(
			&CFString::from_static_str("AXSelectedText"),
			NonNull::from(&mut writable),
		)
	} != AXError::Success
		|| writable == 0
	{
		return Err(DesktopError::unsupported(
			"the focused element does not support scoped AXSelectedText insertion",
		));
	}
	Ok(())
}

pub(super) fn prepare<'a>(
	handle: &'a AxHandle,
	_: &DesktopWindow,
	format: Format,
	content: &str,
) -> CoreResult<Offer<'a>> {
	if format != Format::Text {
		return Err(DesktopError::unsupported(
			"macOS AXSelectedText accepts String, not attributed text. Rendered Markdown and HTML \
			 cannot be delivered through this element; use text for literal source. Nothing was sent",
		));
	}
	#[allow(
		irrefutable_let_patterns,
		reason = "outside tests `Mac` is the only `AxHandle` variant on macOS"
	)]
	let AxHandle::Mac(element) = handle else {
		return Err(changed());
	};
	Ok(Offer { element, value: CFString::from_str(content) })
}

impl Offer<'_> {
	pub(super) fn send(self, token: &OperationToken) -> CoreResult<()> {
		check(self.element)?;
		super::super::control::intervention::check_press()?;
		super::dispatching(token)?;
		// SAFETY: both CF arguments and the exact registered AX endpoint are
		// retained until the synchronous setter returns. No focus action.
		match unsafe {
			self
				.element
				.set_attribute_value(&CFString::from_static_str("AXSelectedText"), &self.value)
		} {
			AXError::Success => Ok(()),
			_ => Err(uncertain()),
		}
	}
}
