//! A paste must deliver *this* offer to *this* editable element. A shortcut
//! or `WM_PASTE` reads whatever the global clipboard contains when the target
//! processes the event. Another application's copy can therefore leak into
//! the field. Instead, pass the payload to the retained native endpoint. No
//! snapshot, ownership change, restoration race, or clipboard permission is
//! required, even when the current clipboard contains promised/custom data.

#[cfg(any(windows, test))]
mod cf_html;
#[cfg(target_os = "linux")]
#[path = "paste/linux.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "paste/macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "paste/windows.rs"]
mod platform;

use std::sync::Arc;

use napi_derive::napi;

use super::{
	DesktopSession, DesktopWindow, Request, Response, Target, Worker,
	ax::AxHandle,
	control::OperationToken,
	error::{CoreResult, DesktopError, ErrorCode},
};
use crate::task;

/// Coarse OS capability, not a promise that a specific control imports
/// these formats. In particular HTML and rendered Markdown require a
/// `RichEdit` TOM range for which `CanPaste` accepts our private `CF_HTML`
/// offer.
pub(super) const fn supported_formats() -> &'static [&'static str] {
	if cfg!(windows) {
		&["text", "markdown", "html"]
	} else if cfg!(any(target_os = "macos", target_os = "linux")) {
		&["text"]
	} else {
		&[]
	}
}

pub(super) const fn supported() -> bool {
	!supported_formats().is_empty()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Format {
	Text,
	Markdown,
	Html,
}

impl Format {
	fn parse(format: &str, content: &str) -> CoreResult<Self> {
		if content.is_empty() || content.len() > 1024 * 1024 || content.contains('\0') {
			return Err(DesktopError::invalid_target(
				"paste requires 1 byte to 1 MiB of NUL-free UTF-8",
			));
		}
		match format {
			"text" => Ok(Self::Text),
			"markdown" => Ok(Self::Markdown),
			"html" => Ok(Self::Html),
			_ => Err(DesktopError::invalid_target("paste format must be text, markdown or html")),
		}
	}
}

#[napi(object)]
pub struct DesktopPasteResult {
	/// `accepted`: the element's edit API answered; not proof of its effect.
	pub delivery:  String,
	/// `untouched`: no system clipboard data was read, cleared or replaced.
	pub clipboard: String,
}

fn changed() -> DesktopError {
	DesktopError::invalid_target(
		"paste destination is not the exact observed focused editable control; nothing was sent",
	)
}

fn require_foreground(windows: &[DesktopWindow], target: &DesktopWindow) -> CoreResult<()> {
	let mut focused = windows.iter().filter(|window| window.focused);
	match focused.next() {
		Some(live) if live.id == target.id && live.pid == target.pid && focused.next().is_none() => {
			Ok(())
		},
		_ => Err(changed()),
	}
}

fn uncertain() -> DesktopError {
	DesktopError::new(
		ErrorCode::AxUnconfirmed,
		"the target did not confirm the paste request; inspect the field before retrying",
	)
}

/// Cross the timeout fence only once, immediately before the target-local edit.
fn dispatching(token: &OperationToken) -> CoreResult<()> {
	token.check()?;
	if token
		.deadline()
		.is_some_and(|d| std::time::Instant::now() >= d)
	{
		return Err(DesktopError::timeout("paste expired before dispatch; nothing was sent"));
	}
	super::control::dispatching()
}

fn commit_offer<C, T>(
	context: &mut C,
	check: impl FnOnce(&mut C) -> CoreResult<()>,
	offer: T,
	send: impl FnOnce(&mut C, T) -> CoreResult<()>,
) -> CoreResult<DesktopPasteResult> {
	check(context)?;
	send(context, offer)?;
	Ok(DesktopPasteResult { delivery: "accepted".into(), clipboard: "untouched".into() })
}

impl Worker {
	fn check_paste_endpoint(
		&mut self,
		target: &Target,
		observation: &str,
		handle: &AxHandle,
		token: &OperationToken,
	) -> CoreResult<DesktopWindow> {
		token.check()?;
		let (_, window) = self.require_observation(target, observation)?;
		let window = window
			.filter(|window| window.focused && window.pid.is_some())
			.ok_or_else(changed)?;
		// Include *all* candidates: e.g. two X11 windows from one application
		// with the same title do not identify an AT-SPI frame unambiguously.
		let windows = self.backend()?.windows()?;
		require_foreground(&windows, &window)?;
		let ax = self.ax()?;
		if !ax.alive(handle) || ax.window_id(handle, &windows)? != window.id {
			return Err(changed());
		}
		// The system focus handle is a direct query on macOS and Windows.
		// AT-SPI's global focus search walks *every application's* controls;
		// instead check the state on the authorized object on its original bus.
		#[cfg(not(target_os = "linux"))]
		if ax.focused_element()?.as_ref() != Some(handle) {
			return Err(changed());
		}
		Ok(window)
	}

	pub(super) fn paste(
		&mut self,
		target: &Target,
		observation: &str,
		reference: &str,
		format: &str,
		content: &str,
		token: &OperationToken,
	) -> CoreResult<DesktopPasteResult> {
		let format = Format::parse(format, content)?;
		let Target::Window(id) = target else {
			return Err(changed());
		};
		self.registry.require_actionable(reference)?;
		if &self.registry.target(reference)? != id {
			return Err(changed());
		}
		let handle = self.registry.resolve(reference)?;
		let window = self.check_paste_endpoint(target, observation, &handle, token)?;
		#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
		{
			let offer = platform::prepare(&handle, &window, format, content)?;
			commit_offer(
				self,
				|worker| {
					worker.check_paste_endpoint(target, observation, &handle, token)?;
					#[cfg(target_os = "macos")]
					{
						let _guard = worker.registry.expect_read_as(reference);
						super::ax::require_read_as(|| {
							let p = worker.ax()?.props(&handle)?;
							Ok(p.label_complete.then(|| {
								super::ax::AxReadAs::from_labels(
									p.role,
									[p.title, p.description, p.role_name],
									None,
									|_| false,
								)
							}))
						})?;
					}
					token.check()
				},
				offer,
				|worker, offer| {
					#[cfg(target_os = "linux")]
					{
						offer.send(token, worker.ax()?.paste_bus().ok_or_else(changed)?)
					}
					#[cfg(not(target_os = "linux"))]
					{
						let _ = worker;
						offer.send(token)
					}
				},
			)
		}
		#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
		{
			let _ = (format, window);
			Err(DesktopError::unsupported("no scoped editable endpoint on this OS"))
		}
	}
}

#[napi]
impl DesktopSession {
	#[napi]
	pub fn paste(
		&self,
		target: String,
		observation: String,
		reference: String,
		format: String,
		content: String,
	) -> task::Promise<DesktopPasteResult> {
		let core = Arc::clone(&self.core);
		let token = core.cancellation.token();
		let granted = core.cancellation.control_active();
		task::blocking("desktop.paste", (), move |_| {
			if !granted {
				return Err(
					DesktopError::permission_denied("paste requires prior task-scoped control approval")
						.into(),
				);
			}
			match core.call(token, |reply| Request::Paste {
				target: Target::parse(&target),
				observation,
				reference,
				format,
				content,
				reply,
			})? {
				Response::Paste(result) => Ok(result),
				_ => Err(DesktopError::internal("unexpected paste reply")),
			}
			.map_err(Into::into)
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	// A private offer has an owner independent of the global pasteboard.
	// Simulate an app that would otherwise consult the latter at delivery.
	#[test]
	fn scoped_paste_does_not_consume_or_restore_over_an_intervening_copy() {
		let original = vec![
			("text/plain", &b"original"[..]),
			("text/html", b"<b>x</b>"),
			("image/png", b"\x89PNG"),
			("custom", b"\x00\xff"),
		];
		let fragment = "<i>paste</i>";
		for concurrent in [false, true] {
			let mut board = original.clone();
			let mut field = String::new();
			let offer = cf_html::encode(fragment);
			commit_offer(
				&mut board,
				|board| {
					if concurrent {
						*board = vec![("custom", b"new owner's copy")];
					}
					Ok(())
				},
				offer,
				|board, private_offer| {
					// Model a receiver which, like TOM, would read the global board
					// if invoked with an empty data object.
					let bytes = if private_offer.is_empty() {
						board[0].1
					} else {
						&private_offer
					};
					let html = std::str::from_utf8(bytes).map_err(|_| uncertain())?;
					let start = html
						.split_once("<!--StartFragment-->")
						.ok_or_else(uncertain)?
						.1;
					field.push_str(
						start
							.split_once("<!--EndFragment-->")
							.ok_or_else(uncertain)?
							.0,
					);
					Ok(())
				},
			)
			.unwrap();
			assert_eq!(field, fragment);
			if concurrent {
				assert_eq!(board[0], ("custom", &b"new owner's copy"[..]));
			} else {
				assert_eq!(board, original);
			}
		}
	}

	#[test]
	fn cancellation_or_target_mismatch_discards_prepared_offer_unsent() {
		use crate::desktop::control::CancellationSource;
		let target = DesktopWindow {
			id:      "1".into(),
			app:     "editor".into(),
			title:   "Document".into(),
			pid:     Some(7),
			x:       0,
			y:       0,
			width:   100,
			height:  100,
			focused: true,
		};
		let sibling = DesktopWindow { id: "2".into(), ..target.clone() };
		let mut live = vec![sibling];
		let error = commit_offer(
			&mut live,
			|w| require_foreground(w, &target),
			"sensitive",
			|_, _| panic!("sent to sibling"),
		);
		assert!(matches!(error, Err(e) if e.code == ErrorCode::InvalidTarget));

		let source = CancellationSource::default();
		let token = source.token();
		source.cancel();
		let error = commit_offer(
			&mut (),
			|()| token.check(),
			"sensitive",
			|(), _| panic!("sent after cancellation"),
		);
		assert!(matches!(error, Err(e) if e.code == ErrorCode::Cancelled));
	}
}
