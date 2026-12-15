//! The macOS wait for input to settle before a read
//! ([`input_settle`](crate::desktop::input_settle)): a short-lived
//! `AXObserver` on the app hears its focus, layout, creation, destruction,
//! sheet, value, title, menu and busy notifications, and the wait ends once
//! they pause ([`input_settle::until_quiet`]).

use std::{
	cell::Cell,
	ffi::c_void,
	ptr::{self, NonNull},
	rc::Rc,
	time::{Duration, Instant},
};

use objc2_application_services::{AXError, AXObserver, AXUIElement};
use objc2_core_foundation::{CFRetained, CFRunLoop, CFRunLoopRunResult, CFRunLoopSource, CFString};

use super::{super::skylight, copy_bool, create_application};
use crate::desktop::{
	control::OperationToken,
	input_settle::{self, Changes, InputSettle},
};

/// The run loop mode the watch's notifications arrive in, so no other source
/// on the worker's run loop runs while it listens.
const MODE: &str = "pi.input-settle";

/// The notifications that show an app still taking in input, registered on
/// the application element, which hears them from all its elements.
const NOTIFICATIONS: [&str; 14] = [
	"AXFocusedWindowChanged",
	"AXFocusedUIElementChanged",
	"AXLayoutChanged",
	"AXCreated",
	"AXUIElementDestroyed",
	"AXSheetCreated",
	"AXWindowCreated",
	BUSY_CHANGED,
	"AXValueChanged",
	"AXTitleChanged",
	"AXMenuOpened",
	"AXLoadComplete",
	"AXSelectedChildrenChanged",
	"AXRowCountChanged",
];
const BUSY_CHANGED: &str = "AXElementBusyChanged";

/// How long the app may take to answer a registration: a responsive app
/// answers at once, and one that does not is busy, which its read reports.
const REGISTER_TIMEOUT_SECONDS: f32 = 0.2;
/// How long the read of whether an element is busy may take.
const BUSY_TIMEOUT_SECONDS: f32 = 0.1;

/// Waits, before a read, for the app `settle` names (else the front app) to
/// stop changing after the input; see [`input_settle::until_quiet`]. An app
/// that cannot be watched is read at once.
pub(in crate::desktop::macos) fn settle_input(settle: &InputSettle, token: &OperationToken) {
	let now = Instant::now();
	let until =
		input_settle::wait_until(settle.sent, input_settle::NOTIFIED_CAP, now, token.deadline());
	if now >= until || token.check().is_err() {
		return;
	}
	let Some(pid) = settle
		.app
		.and_then(|app| libc::pid_t::try_from(app).ok())
		.or_else(skylight::front_pid)
	else {
		return;
	};
	let Some(mut watch) = Watch::new(pid) else {
		log::debug!("read after input: process {pid} could not be watched for it to settle");
		return;
	};
	let settled = input_settle::until_quiet(&mut watch, settle.sent, until, Instant::now, token);
	log::debug!(
		"read after input waited {:?} for process {pid} to settle: {settled:?}",
		now.elapsed()
	);
}

/// What the notification callback writes.
#[derive(Default)]
struct Heard {
	/// A notification came since the watch last listened.
	changed: Cell<bool>,
	/// The element whose busy state changed last said it is busy.
	busy:    Cell<bool>,
}

/// An app's [`NOTIFICATIONS`], registered on this thread's run loop in a mode
/// of its own; dropping the watch removes the registrations and the source.
struct Watch {
	observer: CFRetained<AXObserver>,
	app:      CFRetained<AXUIElement>,
	source:   CFRetained<CFRunLoopSource>,
	run_loop: CFRetained<CFRunLoop>,
	/// The notifications the app took.
	added:    Vec<&'static str>,
	/// The app answered every registration asked of it, so removing them
	/// costs no wait.
	answered: bool,
	heard:    Rc<Heard>,
}

impl Watch {
	fn new(pid: libc::pid_t) -> Option<Self> {
		let app = create_application(pid).ok()?;
		// SAFETY: the retained application element is valid for the timeout
		// update.
		let _ = unsafe { app.set_messaging_timeout(REGISTER_TIMEOUT_SECONDS) };
		let run_loop = CFRunLoop::current()?;
		let mut raw = ptr::null_mut();
		// SAFETY: `raw` is a valid out pointer, and `noticed` matches
		// `AXObserverCallback`.
		let created = unsafe { AXObserver::create(pid, Some(noticed), NonNull::from(&mut raw)) };
		if created != AXError::Success {
			return None;
		}
		// SAFETY: a successful create returns an observer the caller owns.
		let observer = unsafe { CFRetained::from_raw(NonNull::new(raw)?) };
		// SAFETY: the observer is valid; its source is retained here.
		let source = unsafe { observer.run_loop_source() };
		run_loop.add_source(Some(&source), Some(&CFString::from_static_str(MODE)));
		let mut watch = Self {
			observer,
			app,
			source,
			run_loop,
			added: Vec::with_capacity(NOTIFICATIONS.len()),
			answered: true,
			heard: Rc::default(),
		};
		for name in NOTIFICATIONS {
			// SAFETY: `refcon` points at `heard`, which the watch keeps alive and
			// only reads through shared references, until `Drop` has removed the
			// registrations and the source.
			let added = unsafe {
				watch.observer.add_notification(
					&watch.app,
					&CFString::from_static_str(name),
					Rc::as_ptr(&watch.heard).cast_mut().cast(),
				)
			};
			match added {
				AXError::Success => watch.added.push(name),
				// The app is busy or gone, or accessibility is off: asking again
				// would only wait again.
				AXError::CannotComplete | AXError::InvalidUIElement | AXError::APIDisabled => {
					watch.answered = added != AXError::CannotComplete;
					break;
				},
				// An app may not post some notifications at all.
				_ => {},
			}
		}
		(!watch.added.is_empty()).then_some(watch)
	}
}

impl Changes for Watch {
	fn next(&mut self, timeout: Duration) -> bool {
		self.heard.changed.set(false);
		let mode = CFString::from_static_str(MODE);
		if CFRunLoop::run_in_mode(Some(&mode), timeout.as_secs_f64(), true)
			== CFRunLoopRunResult::Finished
		{
			// The mode lost its source, so the run loop cannot wait in it.
			std::thread::sleep(timeout);
		}
		while CFRunLoop::run_in_mode(Some(&mode), 0.0, true) == CFRunLoopRunResult::HandledSource {}
		self.heard.changed.get()
	}

	fn busy(&self) -> bool {
		self.heard.busy.get()
	}
}

impl Drop for Watch {
	fn drop(&mut self) {
		// An app that did not answer would keep each removal waiting; its
		// registrations end with the observer's port instead.
		if self.answered {
			for name in &self.added {
				// SAFETY: removes a registration `new` added, before `heard` drops.
				let _ = unsafe {
					self
						.observer
						.remove_notification(&self.app, &CFString::from_static_str(name))
				};
			}
		}
		self
			.run_loop
			.remove_source(Some(&self.source), Some(&CFString::from_static_str(MODE)));
		self.source.invalidate();
	}
}

/// Notes that the app reported a change, and, for a busy change, whether the
/// element is busy now.
unsafe extern "C-unwind" fn noticed(
	_: NonNull<AXObserver>,
	element: NonNull<AXUIElement>,
	notification: NonNull<CFString>,
	refcon: *mut c_void,
) {
	// SAFETY: `refcon` is the `Heard` a live `Watch` owns; the callback runs
	// only while that watch listens to its source on this thread, and
	// `element` and `notification` are valid for the call.
	let (heard, element, notification) =
		unsafe { (&*refcon.cast::<Heard>(), element.as_ref(), notification.as_ref()) };
	heard.changed.set(true);
	if *notification == *CFString::from_static_str(BUSY_CHANGED) {
		// SAFETY: the element is valid for the timeout update.
		let _ = unsafe { element.set_messaging_timeout(BUSY_TIMEOUT_SECONDS) };
		heard
			.busy
			.set(copy_bool(element, "AXElementBusy").unwrap_or(false));
	}
}
