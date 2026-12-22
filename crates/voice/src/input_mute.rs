//! Microphone mute state shared by the live audio backends.
//!
//! On macOS 14+, `AVAudioApplication` reports Bluetooth audio accessory mute
//! gestures (an `AirPods` stem press configured for mute) to the process doing
//! the call's audio I/O. The process-wide handler block is installed once and
//! stays registered for the process lifetime; active live calls register a
//! listener while their microphone capture is open, and dropping that
//! registration detaches them. Other platforms, and older macOS, keep the
//! inert registry below.

use std::sync::{
	Arc, LazyLock,
	atomic::{AtomicBool, Ordering},
};

use parking_lot::Mutex;

/// Receives a mute state requested by the OS; returns whether it was handled.
type InputMuteHandler = Arc<dyn Fn(bool) -> bool + Send + Sync>;

/// Registration of one active input-mute listener. Dropping it removes the
/// listener.
pub(crate) struct InputMuteRegistration {
	id: u64,
}

impl Drop for InputMuteRegistration {
	fn drop(&mut self) {
		listeners().lock().remove(self.id);
	}
}

/// Shared microphone mute state of one live call. OMP's own mute changes and
/// hardware gestures both pass through here so the OS application mute state
/// stays in sync without echoing a change back to the controller.
pub(crate) struct MuteSwitch {
	muted: Arc<AtomicBool>,
}

impl MuteSwitch {
	pub(crate) fn new() -> Self {
		Self { muted: Arc::new(AtomicBool::new(false)) }
	}

	/// The flag the microphone pipeline checks to send silence while muted.
	pub(crate) fn shared(&self) -> Arc<AtomicBool> {
		Arc::clone(&self.muted)
	}

	/// Applies a mute change from OMP (controller, RPC, or UI). Emits no
	/// change event: the caller already owns this state.
	pub(crate) fn set(&self, muted: bool) {
		self.muted.store(muted, Ordering::Release);
		sync_system_input_muted(muted);
	}

	/// Mirrors the current mute state into the OS application input state.
	pub(crate) fn sync_system(&self) {
		sync_system_input_muted(self.muted.load(Ordering::Acquire));
	}

	/// Applies a mute state requested by a hardware gesture or system
	/// notification, calling `changed` only when the state actually changed.
	pub(crate) fn apply_gesture(&self, muted: bool, notify: impl FnOnce(bool)) {
		let changed = self.muted.swap(muted, Ordering::AcqRel) != muted;
		sync_system_input_muted(muted);
		if changed {
			notify(muted);
		}
	}
}

#[derive(Default)]
struct ListenerTable {
	next_id:   u64,
	listeners: Vec<(u64, InputMuteHandler)>,
}

impl ListenerTable {
	fn insert(&mut self, handler: InputMuteHandler) -> u64 {
		self.next_id += 1;
		let id = self.next_id;
		self.listeners.push((id, handler));
		id
	}

	fn remove(&mut self, id: u64) {
		if let Some(index) = self
			.listeners
			.iter()
			.position(|(listener, _)| *listener == id)
		{
			self.listeners.remove(index);
		}
	}

	fn is_empty(&self) -> bool {
		self.listeners.is_empty()
	}

	fn handlers(&self) -> Vec<InputMuteHandler> {
		self
			.listeners
			.iter()
			.map(|(_, handler)| Arc::clone(handler))
			.collect()
	}
}

static LISTENERS: LazyLock<Mutex<ListenerTable>> =
	LazyLock::new(|| Mutex::new(ListenerTable::default()));

fn listeners() -> &'static Mutex<ListenerTable> {
	&LISTENERS
}

/// Registers a listener for hardware mute gestures. The returned guard removes
/// it when dropped.
pub(crate) fn register(
	handler: impl Fn(bool) -> bool + Send + Sync + 'static,
) -> InputMuteRegistration {
	platform::install();
	let id = listeners().lock().insert(Arc::new(handler));
	InputMuteRegistration { id }
}

/// Clears a stale application input-mute state before opening capture. Only
/// runs while no live call listener is attached, so it cannot affect an open
/// call.
pub(crate) fn prepare_capture() {
	if listeners().lock().is_empty() {
		platform::set_input_muted(false);
	}
}

/// Mirrors OMP's mute state into the OS application mute state while a live
/// call is attached.
fn sync_system_input_muted(muted: bool) {
	if !listeners().lock().is_empty() {
		platform::set_input_muted(muted);
	}
}

fn dispatch_from_system(muted: bool) -> bool {
	let handlers = listeners().lock().handlers();
	let mut handled = false;
	for handler in handlers {
		handled |= handler(muted);
	}
	handled
}

#[cfg(target_os = "macos")]
mod platform {
	use std::{
		ffi::{CStr, c_char, c_void},
		mem,
		ptr::NonNull,
		sync::Once,
	};

	use block2::RcBlock;
	use objc2::{available, rc::autoreleasepool, runtime::Bool};
	use objc2_avf_audio::AVAudioApplication;
	use objc2_foundation::{NSDictionary, NSNotification, NSNotificationCenter, NSString};

	static INSTALL: Once = Once::new();

	/// `RTLD_DEFAULT` on Darwin.
	const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

	unsafe extern "C" {
		fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
	}

	pub(super) fn install() {
		INSTALL.call_once(|| {
			if !available!(macos = 14.0) {
				return;
			}
			autoreleasepool(|_| {
				install_handler();
				install_observer();
			});
		});
	}

	pub(super) fn set_input_muted(muted: bool) {
		if !available!(macos = 14.0) {
			return;
		}
		autoreleasepool(|_| {
			// SAFETY: `AVAudioApplication` is available on macOS 14+, checked
			// above; the call only reads and updates the application's mute state.
			unsafe {
				let application = AVAudioApplication::sharedInstance();
				if application.isInputMuted() != muted {
					let _ = application.setInputMuted_error(muted);
				}
			}
		});
	}

	fn install_handler() {
		let block: RcBlock<dyn Fn(Bool) -> Bool> =
			RcBlock::new(|muted: Bool| Bool::new(super::dispatch_from_system(muted.as_bool())));
		// SAFETY: `AVAudioApplication` is available on macOS 14+, checked
		// before this install runs; the block is leaked only after the API
		// accepted it, so it outlives the process-lifetime registration.
		let installed = unsafe {
			AVAudioApplication::sharedInstance().setInputMuteStateChangeHandler_error(Some(&block))
		};
		if installed.is_ok() {
			mem::forget(block);
		}
	}

	fn install_observer() {
		// SAFETY: the symbol is looked up dynamically so older macOS versions do
		// not fail to load on a missing constant.
		let Some(name) =
			(unsafe { symbol::<NSString>(c"AVAudioApplicationInputMuteStateChangeNotification") })
		else {
			return;
		};
		let block: RcBlock<dyn Fn(NonNull<NSNotification>)> =
			RcBlock::new(|notification: NonNull<NSNotification>| {
				// SAFETY: Foundation supplies a live notification for the duration
				// of this callback.
				let muted = unsafe { muted_from_notification(notification.as_ref()) };
				let _ = super::dispatch_from_system(muted);
			});
		// SAFETY: `NSNotificationCenter.defaultCenter` is thread-safe; the
		// observer token is leaked to keep the process-lifetime observer alive.
		let token = unsafe {
			NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
				Some(name),
				None,
				None,
				&block,
			)
		};
		mem::forget(token);
		mem::forget(block);
	}

	unsafe fn muted_from_notification(notification: &NSNotification) -> bool {
		// SAFETY: the symbol lookup only reads a framework constant when present.
		let key = unsafe { symbol::<NSString>(c"AVAudioApplicationMuteStateKey") };
		let user_info: Option<_> = notification.userInfo();
		if let (Some(key), Some(info)) = (key, user_info) {
			let dictionary: &NSDictionary = &info;
			if let Some(value) = dictionary.objectForKey(key)
				&& let Ok(number) = value.downcast::<objc2_foundation::NSNumber>()
			{
				return number.boolValue();
			}
		}
		// SAFETY: `AVAudioApplication` is available on macOS 14+; this callback
		// is only installed there.
		unsafe { AVAudioApplication::sharedInstance().isInputMuted() }
	}

	unsafe fn symbol<T>(name: &CStr) -> Option<&'static T> {
		// SAFETY: `dlsym` only reads the NUL-terminated symbol name.
		let handle = unsafe { dlsym(RTLD_DEFAULT, name.as_ptr()) };
		if handle.is_null() {
			return None;
		}
		// SAFETY: AVFAudio exports these constants as pointer variables; the
		// symbol address points at a live pointer for the process lifetime.
		let value = unsafe { *handle.cast::<*const T>() };
		// SAFETY: the pointer is a framework constant with process lifetime.
		unsafe { value.as_ref() }
	}
}

#[cfg(not(target_os = "macos"))]
mod platform {
	pub(super) fn install() {}
	pub(super) fn set_input_muted(_muted: bool) {}
}

#[cfg(test)]
mod tests {
	use std::sync::atomic::{AtomicUsize, Ordering};

	use super::*;

	#[test]
	fn gestures_dispatch_every_listener_and_remove_on_drop() {
		let mut table = ListenerTable::default();
		let first = Arc::new(AtomicUsize::new(0));
		let second = Arc::new(AtomicUsize::new(0));
		let first_seen = Arc::clone(&first);
		let second_seen = Arc::clone(&second);
		let first_id = table.insert(Arc::new(move |_| {
			first_seen.fetch_add(1, Ordering::SeqCst);
			true
		}));
		let second_id = table.insert(Arc::new(move |_| {
			second_seen.fetch_add(1, Ordering::SeqCst);
			false
		}));

		assert!(dispatch(&table, true));
		assert_eq!(first.load(Ordering::SeqCst), 1);
		assert_eq!(second.load(Ordering::SeqCst), 1);

		table.remove(first_id);
		assert!(!dispatch(&table, false));
		assert_eq!(first.load(Ordering::SeqCst), 1);
		assert_eq!(second.load(Ordering::SeqCst), 2);

		table.remove(second_id);
		assert!(table.is_empty());
	}

	#[test]
	fn gestures_dedupe_repeated_requests_and_ignore_omp_set() {
		let mute = MuteSwitch::new();
		let reported = Arc::new(AtomicUsize::new(0));
		let last = Arc::new(AtomicBool::new(false));

		mute.set(true);
		assert!(mute.shared().load(Ordering::Acquire));
		assert_eq!(reported.load(Ordering::SeqCst), 0, "OMP-owned mute emits no event");

		let seen = Arc::clone(&reported);
		let seen_state = Arc::clone(&last);
		mute.apply_gesture(true, |muted| {
			seen.fetch_add(1, Ordering::SeqCst);
			seen_state.store(muted, Ordering::SeqCst);
		});
		assert_eq!(reported.load(Ordering::SeqCst), 0, "same state is a no-op");

		mute.apply_gesture(false, |muted| {
			seen.fetch_add(1, Ordering::SeqCst);
			seen_state.store(muted, Ordering::SeqCst);
		});
		assert_eq!(reported.load(Ordering::SeqCst), 1);
		assert!(!last.load(Ordering::SeqCst));

		mute.apply_gesture(false, |_| panic!("duplicate gesture must be deduped"));
		assert_eq!(reported.load(Ordering::SeqCst), 1);
	}

	fn dispatch(table: &ListenerTable, muted: bool) -> bool {
		let mut handled = false;
		for handler in table.handlers() {
			handled |= handler(muted);
		}
		handled
	}
}
