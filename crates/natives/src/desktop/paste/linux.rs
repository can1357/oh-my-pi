//! Clipboard ownership on X11/Wayland cannot be loaned and safely restored.
//! Use the exact AT-SPI object's `InsertText` method; never `PasteText` (which
//! consults the current selection), a keyboard event or a Delete + Insert.
use std::{
	cell::Cell,
	time::{Duration, Instant},
};

use atspi::{
	Interface, ObjectRefOwned, Role, State,
	proxy::{
		accessible::ObjectRefExt, application::ApplicationProxy, editable_text::EditableTextProxy,
		text::TextProxy,
	},
	zbus::{Connection, proxy::CacheProperties},
};
use tokio::runtime::Runtime;

use super::{
	AxHandle, CoreResult, DesktopError, DesktopWindow, Format, OperationToken, changed, uncertain,
};

pub(super) struct Offer<'a> {
	object: &'a ObjectRefOwned,
	text:   &'a str,
}

pub(super) fn prepare<'a>(
	handle: &'a AxHandle,
	_: &DesktopWindow,
	format: Format,
	text: &'a str,
) -> CoreResult<Offer<'a>> {
	if format != Format::Text {
		return Err(DesktopError::unsupported(
			"AT-SPI cannot insert rendered Markdown or HTML at the authorized field; use text for \
			 literal source. Nothing was sent",
		));
	}
	#[allow(
		irrefutable_let_patterns,
		reason = "outside tests `AtSpi` is the only `AxHandle` variant on Linux"
	)]
	let AxHandle::AtSpi(object) = handle else {
		return Err(changed());
	};
	Ok(Offer { object, text })
}

impl Offer<'_> {
	pub(super) fn send(
		self,
		token: &OperationToken,
		(runtime, conn): (&Runtime, &Connection),
	) -> CoreResult<()> {
		let sent = Cell::new(false);
		let budget = token.deadline().map_or(Duration::from_secs(2), |d| {
			d.saturating_duration_since(Instant::now())
				.min(Duration::from_secs(2))
		});
		runtime.block_on(async {
			tokio::time::timeout(budget, async {
				let object = self.object;
				let name = object.name().ok_or_else(changed)?;
				let accessible = object
					.as_accessible_proxy(conn)
					.await
					.map_err(|_| changed())?;
				let role = accessible.get_role().await.map_err(|_| changed())?;
				if role == Role::PasswordText {
					return Err(changed());
				}
				let interfaces = accessible.get_interfaces().await.map_err(|_| changed())?;
				if !(interfaces.contains(Interface::Text)
					&& interfaces.contains(Interface::EditableText))
				{
					return Err(changed());
				}
				let app = accessible.get_application().await.map_err(|_| changed())?;
				if app.name() != Some(name) {
					return Err(changed());
				}
				let toolkit = ApplicationProxy::builder(conn)
					.destination(name.clone())
					.and_then(|b| b.path(app.path().clone()))
					.map_err(|_| changed())?
					.cache_properties(CacheProperties::No)
					.build()
					.await
					.map_err(|_| changed())?
					.toolkit_name()
					.await
					.map_err(|_| changed())?;
				let reader = TextProxy::builder(conn)
					.destination(name.clone())
					.and_then(|b| b.path(object.path().clone()))
					.map_err(|_| changed())?
					.cache_properties(CacheProperties::No)
					.build()
					.await
					.map_err(|_| changed())?;
				let edit = EditableTextProxy::builder(conn)
					.destination(name.clone())
					.and_then(|b| b.path(object.path().clone()))
					.map_err(|_| changed())?
					.cache_properties(CacheProperties::No)
					.build()
					.await
					.map_err(|_| changed())?;
				let state = accessible.get_state().await.map_err(|_| changed())?;
				if !(state.contains(State::Focused)
					&& state.contains(State::Editable)
					&& !state.contains(State::ReadOnly)
					&& (state.contains(State::Enabled) || state.contains(State::Sensitive)))
				{
					return Err(changed());
				}
				let qt = toolkit.eq_ignore_ascii_case("qt");
				if !(toolkit.eq_ignore_ascii_case("gtk") || qt && state.contains(State::MultiLine)) {
					return Err(DesktopError::unsupported(
						"this AT-SPI provider has no known selection-local text insertion; nothing was \
						 sent",
					));
				}
				let count = reader.character_count().await.map_err(|_| changed())?;
				if count < 0
					|| count > 0
						&& super::super::ax::masked(
							&reader
								.get_text(0, count.min(24))
								.await
								.map_err(|_| changed())?,
						) {
					return Err(changed());
				}
				let caret = reader.caret_offset().await.map_err(|_| changed())?;
				if caret < 0 || caret > count {
					return Err(changed());
				}
				match reader.get_n_selections().await.map_err(|_| changed())? {
					0 => {},
					1 if reader.get_selection(0).await.map_err(|_| changed())? == (caret, caret) => {},
					_ => {
						return Err(DesktopError::unsupported(
							"AT-SPI cannot replace a nonempty selection atomically; nothing was sent",
						));
					},
				}
				let length = if qt {
					self.text.encode_utf16().count()
				} else {
					self.text.len()
				} as i32;
				let read_length = if qt {
					length
				} else {
					self.text.chars().count() as i32
				};
				let end = caret.checked_add(read_length).ok_or_else(changed)?;
				super::dispatching(token)?;
				sent.set(true);
				if !edit
					.insert_text(caret, self.text, length)
					.await
					.map_err(|_| uncertain())?
					|| reader.get_text(caret, end).await.map_err(|_| uncertain())? != self.text
				{
					return Err(uncertain());
				}
				Ok(())
			})
			.await
			.unwrap_or_else(|_| {
				Err(if sent.get() {
					uncertain()
				} else {
					DesktopError::timeout("the paste target did not answer before dispatch")
				})
			})
		})
	}
}
