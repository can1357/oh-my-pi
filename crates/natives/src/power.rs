//! Cross-platform power assertions for preventing idle sleep.
//!
//! Exposes a small N-API handle that acquires the platform's sleep-inhibition
//! primitive on construction and releases it on `stop()`/drop. Unsupported
//! platforms retain a no-op handle so higher layers can use one code path.

use napi_derive::napi;

/// Options for starting a power assertion.
///
/// Each boolean maps to a `caffeinate(8)` flag and the closest corresponding
/// platform capability. Multiple flags can be combined; when set, one
/// assertion is taken per flag and all are released together when the
/// handle is stopped or dropped.
///
/// If every flag is unset (or omitted), the handle behaves as if `idle`
/// were `true` — preserving the historical default of `caffeinate -i`.
#[napi(object, js_name = "PowerAssertionOptions")]
pub struct PowerAssertionOptions {
	/// Human-readable reason shown in platform power diagnostics.
	pub reason:  Option<String>,
	/// `caffeinate -i`: prevent the system from idle-sleeping.
	pub idle:    Option<bool>,
	/// `caffeinate -s`: prevent the system from sleeping (AC power only).
	pub system:  Option<bool>,
	/// `caffeinate -u`: declare the user is active (wakes the display).
	pub user:    Option<bool>,
	/// `caffeinate -d`: prevent the display from idle-sleeping.
	pub display: Option<bool>,
}

#[cfg(target_os = "macos")]
pub(crate) mod platform {
	use std::{
		ffi::{CString, c_char, c_void},
		ptr,
	};

	use napi::{Error, Result};

	const UTF8_ENCODING: u32 = 0x0800_0100;
	const ASSERTION_LEVEL_ON: u32 = 255;
	const ASSERTION_ID_NONE: u32 = 0;
	const PREVENT_USER_IDLE_SYSTEM_SLEEP: &str = "PreventUserIdleSystemSleep";
	const PREVENT_SYSTEM_SLEEP: &str = "PreventSystemSleep";
	const PREVENT_USER_IDLE_DISPLAY_SLEEP: &str = "PreventUserIdleDisplaySleep";
	const USER_IS_ACTIVE: &str = "UserIsActive";

	/// Variants this module knows how to acquire. Mirrors the `caffeinate(8)`
	/// flag set the public API exposes (`-i`, `-s`, `-u`, `-d`).
	#[derive(Clone, Copy, Debug, PartialEq, Eq)]
	pub enum AssertionKind {
		PreventIdleSystemSleep,
		PreventSystemSleep,
		DeclareUserActive,
		PreventDisplaySleep,
	}

	impl AssertionKind {
		const fn iokit_name(self) -> &'static str {
			match self {
				Self::PreventIdleSystemSleep => PREVENT_USER_IDLE_SYSTEM_SLEEP,
				Self::PreventSystemSleep => PREVENT_SYSTEM_SLEEP,
				Self::DeclareUserActive => USER_IS_ACTIVE,
				Self::PreventDisplaySleep => PREVENT_USER_IDLE_DISPLAY_SLEEP,
			}
		}
	}

	type CFStringRef = *const c_void;
	type CFTypeRef = *const c_void;
	type IOPMAssertionID = u32;
	type IOPMAssertionLevel = u32;
	type IOReturn = i32;

	#[link(name = "CoreFoundation", kind = "framework")]
	unsafe extern "C" {
		fn CFStringCreateWithCString(
			alloc: *const c_void,
			c_str: *const c_char,
			encoding: u32,
		) -> CFStringRef;
		fn CFRelease(value: CFTypeRef);
	}

	#[link(name = "IOKit", kind = "framework")]
	unsafe extern "C" {
		fn IOPMAssertionCreateWithName(
			assertion_type: CFStringRef,
			assertion_level: IOPMAssertionLevel,
			assertion_name: CFStringRef,
			assertion_id: *mut IOPMAssertionID,
		) -> IOReturn;
		fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> IOReturn;
	}

	struct CfString(CFStringRef);

	impl CfString {
		fn new(value: &str) -> Result<Self> {
			let c_string = CString::new(value).map_err(|_| {
				Error::from_reason("Power assertion strings must not contain NUL bytes")
			})?;
			// SAFETY: `c_string` is a valid, NUL-terminated UTF-8 byte sequence
			// for the duration of the call, and CoreFoundation copies the
			// contents into a new `CFString` when creation succeeds.
			let string_ref =
				unsafe { CFStringCreateWithCString(ptr::null(), c_string.as_ptr(), UTF8_ENCODING) };
			if string_ref.is_null() {
				return Err(Error::from_reason(
					"Failed to allocate CoreFoundation string for power assertion",
				));
			}
			Ok(Self(string_ref))
		}

		const fn as_ptr(&self) -> CFStringRef {
			self.0
		}
	}

	impl Drop for CfString {
		fn drop(&mut self) {
			if self.0.is_null() {
				return;
			}
			// SAFETY: `self.0` was returned by `CFStringCreateWithCString` in
			// `CfString::new` and this wrapper owns the single outstanding
			// reference, so releasing it here balances creation exactly once.
			unsafe { CFRelease(self.0) };
		}
	}

	pub struct AssertionInner {
		assertion_id: IOPMAssertionID,
	}

	impl AssertionInner {
		pub fn start(kind: AssertionKind, reason: &str) -> Result<Self> {
			let assertion_type = CfString::new(kind.iokit_name())?;
			let assertion_reason = CfString::new(reason)?;
			let mut assertion_id = ASSERTION_ID_NONE;
			// SAFETY: both `CFStringRef` values are valid live CoreFoundation
			// strings owned by this stack frame, `ASSERTION_LEVEL_ON` is the
			// documented enabled value, and `assertion_id` points to writable
			// storage for the returned identifier.
			let status = unsafe {
				IOPMAssertionCreateWithName(
					assertion_type.as_ptr(),
					ASSERTION_LEVEL_ON,
					assertion_reason.as_ptr(),
					&mut assertion_id,
				)
			};
			if status != 0 {
				return Err(Error::from_reason(format!(
					"Failed to acquire macOS power assertion {kind:?} (IOReturn={status})"
				)));
			}
			Ok(Self { assertion_id })
		}

		pub fn stop(&mut self) -> Result<()> {
			if self.assertion_id == ASSERTION_ID_NONE {
				return Ok(());
			}
			let assertion_id = self.assertion_id;
			self.assertion_id = ASSERTION_ID_NONE;
			// SAFETY: `assertion_id` came from a successful
			// `IOPMAssertionCreateWithName` call owned by this handle, and we
			// clear local ownership before releasing so the same assertion
			// cannot be released twice.
			let status = unsafe { IOPMAssertionRelease(assertion_id) };
			if status != 0 {
				return Err(Error::from_reason(format!(
					"Failed to release macOS power assertion (IOReturn={status})"
				)));
			}
			Ok(())
		}
	}

	impl Drop for AssertionInner {
		fn drop(&mut self) {
			let _ = self.stop();
		}
	}
}

#[cfg(target_os = "linux")]
mod platform {
	use std::time::Duration;

	use log::debug;
	use napi::{Error, Result};
	use parking_lot::Mutex;
	use zbus::{Connection, connection::Builder, zvariant::OwnedFd};

	use crate::dbus_rt::run;

	/// Message prefix marking "no platform backend present". Mirrored by
	/// `POWER_BACKEND_UNAVAILABLE_CODE` in `packages/coding-agent`.
	const POWER_BACKEND_UNAVAILABLE_CODE: &str = "PowerBackendUnavailable";
	/// Message prefix marking "login1 did not answer in time". Mirrored by
	/// `POWER_BACKEND_UNRESPONSIVE_CODE` in `packages/coding-agent`.
	const POWER_BACKEND_UNRESPONSIVE_CODE: &str = "PowerBackendUnresponsive";
	/// Upper bound on every D-Bus call. Acquisition runs synchronously on the
	/// JavaScript thread, so a hung service (e.g. a `systemd-logind` stuck in
	/// uninterruptible sleep) would otherwise freeze prompt dispatch forever.
	const DBUS_CALL_TIMEOUT: Duration = Duration::from_secs(2);
	const LOGIN1_DESTINATION: &str = "org.freedesktop.login1";
	const LOGIN1_PATH: &str = "/org/freedesktop/login1";
	const LOGIN1_MANAGER: &str = "org.freedesktop.login1.Manager";
	const SCREENSAVER_DESTINATION: &str = "org.freedesktop.ScreenSaver";
	const SCREENSAVER_PATH: &str = "/org/freedesktop/ScreenSaver";
	const SCREENSAVER_INTERFACE: &str = "org.freedesktop.ScreenSaver";
	const INHIBIT_MODE: &str = "block";
	const INHIBIT_WHO: &str = "omp";

	// The connections own their D-Bus transports, while each assertion owns
	// only its login1 inhibitor fd and ScreenSaver cookie. Reuse healthy
	// transports so a new assertion does not synchronously reconnect from the
	// JavaScript thread. The system bus is dropped after a login1 call failure
	// (login1 inhibitors are fd-backed, so reconnecting never orphans them);
	// the shared session bus is never dropped on a ScreenSaver call error,
	// because doing so would release every other session's still-valid cookie.
	static SYSTEM_BUS: Mutex<Option<Connection>> = Mutex::new(None);
	static SESSION_BUS: Mutex<Option<Connection>> = Mutex::new(None);

	/// Holds login1's inhibitor descriptor and the desktop `ScreenSaver` cookie.
	/// Closing the descriptor and releasing the cookie removes both inhibits.
	pub struct AssertionInner {
		login1_inhibitor:   Option<OwnedFd>,
		screensaver_cookie: Option<u32>,
	}

	impl AssertionInner {
		pub fn start(what: Option<&str>, display: bool, reason: &str) -> Result<Self> {
			// Propagate login1 failure when sleep prevention was requested;
			// display-only (`"idle"`) degrades to `ScreenSaver`.
			let login1_inhibitor = match what {
				Some("idle") => match Self::start_login1("idle", reason) {
					Ok(fd) => Some(fd),
					Err(error) => {
						debug!("Unable to acquire login1 idle display inhibitor: {error}");
						None
					},
				},
				Some(what) => Some(Self::start_login1(what, reason)?),
				None => None,
			};
			// The desktop ScreenSaver inhibit is a best-effort supplement (it
			// only keeps an attached display awake). On headless/SSH sessions it
			// is unavailable, and propagating that failure would drop the login1
			// inhibitor acquired above during unwinding — leaving the caller
			// with no sleep prevention at all. Degrade to login1-only.
			let screensaver_cookie = if display {
				match Self::start_screensaver(reason) {
					Ok(cookie) => Some(cookie),
					Err(error) => {
						debug!("Unable to acquire ScreenSaver display inhibitor: {error}");
						None
					},
				}
			} else {
				None
			};
			Ok(Self { login1_inhibitor, screensaver_cookie })
		}

		fn start_login1(what: &str, reason: &str) -> Result<OwnedFd> {
			let mut system_bus = SYSTEM_BUS.lock();
			// Connect only when the cache is empty: `get_or_insert` would open and
			// drop a fresh connection on every acquisition.
			let connection = match &mut *system_bus {
				Some(connection) => connection,
				slot => slot.insert(
					connect(Builder::system())
						.map_err(|error| failure("Unable to connect to the system bus", &error))?,
				),
			};
			let reply = match Self::call_inhibit(connection, what, reason) {
				Ok(reply) => reply,
				Err(error) if matches!(what, "sleep" | "idle:sleep") && is_polkit_denial(&error) => {
					debug!("login1 {what} inhibit denied by polkit ({error}); falling back to idle");
					match Self::call_inhibit(connection, "idle", reason) {
						Ok(reply) => reply,
						Err(fallback_error) => {
							*system_bus = None;
							return Err(failure("login1 Inhibit failed", &fallback_error));
						},
					}
				},
				Err(error) => {
					*system_bus = None;
					return Err(failure("login1 Inhibit failed", &error));
				},
			};
			reply.body().deserialize::<OwnedFd>().map_err(|error| {
				Error::from_reason(format!("Invalid login1 inhibitor response: {error}"))
			})
		}

		fn call_inhibit(
			connection: &Connection,
			what: &str,
			reason: &str,
		) -> zbus::Result<zbus::Message> {
			run(connection.call_method(
				Some(LOGIN1_DESTINATION),
				LOGIN1_PATH,
				Some(LOGIN1_MANAGER),
				"Inhibit",
				&(what, INHIBIT_WHO, reason, INHIBIT_MODE),
			))
		}

		fn start_screensaver(reason: &str) -> Result<u32> {
			let mut session_bus = SESSION_BUS.lock();
			let connection = match &mut *session_bus {
				Some(connection) => connection,
				slot => slot.insert(
					connect(Builder::session())
						.map_err(|error| failure("Unable to connect to the session bus", &error))?,
				),
			};
			let reply = match run(connection.call_method(
				Some(SCREENSAVER_DESTINATION),
				SCREENSAVER_PATH,
				Some(SCREENSAVER_INTERFACE),
				"Inhibit",
				&(INHIBIT_WHO, reason),
			)) {
				Ok(reply) => reply,
				Err(error) => {
					// A method error does not invalidate the shared transport,
					// and dropping it here would orphan every other session's
					// ScreenSaver cookie (the service releases inhibitors when
					// the connection closes). Leave the connection in place;
					// only the connection-acquisition failure above leaves it
					// unset for the next acquisition to reconnect.
					return Err(Error::from_reason(format!("ScreenSaver Inhibit failed: {error}")));
				},
			};
			reply.body().deserialize::<u32>().map_err(|error| {
				Error::from_reason(format!("Invalid ScreenSaver inhibitor response: {error}"))
			})
		}

		pub fn stop(&mut self) {
			self.login1_inhibitor.take();
			let Some(cookie) = self.screensaver_cookie.take() else {
				return;
			};
			let mut session_bus = SESSION_BUS.lock();
			let Some(connection) = session_bus.as_mut() else {
				return;
			};
			// Best-effort release: ignore errors so a failed UnInhibit never
			// drops the shared transport out from under other sessions' cookies.
			let _ = run(connection.call_method(
				Some(SCREENSAVER_DESTINATION),
				SCREENSAVER_PATH,
				Some(SCREENSAVER_INTERFACE),
				"UnInhibit",
				&(cookie,),
			));
		}
	}

	impl Drop for AssertionInner {
		fn drop(&mut self) {
			self.stop();
		}
	}

	/// Open a bus connection whose method calls fail after
	/// [`DBUS_CALL_TIMEOUT`].
	fn connect(builder: zbus::Result<Builder<'_>>) -> zbus::Result<Connection> {
		run(builder?.method_timeout(DBUS_CALL_TIMEOUT).build())
	}

	/// Map a zbus failure to a napi error, prefixed with a stable code where
	/// the coding agent treats the failure class specially: an absent bus
	/// socket means this host has no D-Bus at all (headless container), and a
	/// timeout means the service is hung. A bus that exists but refuses or
	/// rejects us stays a plain failure.
	fn failure(context: &str, error: &zbus::Error) -> Error {
		let kind = match error {
			zbus::Error::Connection(source, _) | zbus::Error::InputOutput(source) => source.kind(),
			_ => return Error::from_reason(format!("{context}: {error}")),
		};
		let code = match kind {
			std::io::ErrorKind::NotFound => POWER_BACKEND_UNAVAILABLE_CODE,
			std::io::ErrorKind::TimedOut => POWER_BACKEND_UNRESPONSIVE_CODE,
			_ => return Error::from_reason(format!("{context}: {error}")),
		};
		Error::from_reason(format!("{code}: {context}: {error}"))
	}

	fn is_polkit_denial(error: &zbus::Error) -> bool {
		matches!(
			error,
			zbus::Error::MethodError(name, ..)
				if matches!(
					name.as_str(),
					"org.freedesktop.DBus.Error.AccessDenied"
						| "org.freedesktop.DBus.Error.AuthFailed"
						| "org.freedesktop.DBus.Error.InteractiveAuthorizationRequired"
				)
		)
	}

	#[cfg(test)]
	mod tests {
		use std::{
			fs::File,
			os::{
				fd,
				linux::net::SocketAddrExt,
				unix::net::{SocketAddr, UnixListener},
			},
			sync::{
				Mutex as StdMutex, MutexGuard as StdMutexGuard,
				atomic::{AtomicUsize, Ordering},
				mpsc,
			},
			thread,
		};

		use futures::StreamExt;
		use zbus::{Guid, Message, MessageStream, zvariant::Fd};

		use super::*;
		use crate::power::{PowerAssertion, PowerAssertionOptions};

		static TEST_SERIAL: StdMutex<()> = StdMutex::new(());

		struct BusGuard(
			#[expect(dead_code, reason = "held for test serialization")] StdMutexGuard<'static, ()>,
		);

		impl BusGuard {
			fn acquire() -> Self {
				let guard = TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
				*SYSTEM_BUS.lock() = None;
				*SESSION_BUS.lock() = None;
				Self(guard)
			}
		}

		impl Drop for BusGuard {
			fn drop(&mut self) {
				*SYSTEM_BUS.lock() = None;
				*SESSION_BUS.lock() = None;
			}
		}

		enum BusAction {
			Hang,
			ReplyFd(fd::OwnedFd),
			ReplyCookie(u32),
			Ack,
			Error(&'static str),
		}

		fn fake_bus(respond: impl Fn(&Message) -> BusAction + Send + 'static) -> String {
			static NEXT_ID: AtomicUsize = AtomicUsize::new(0);
			let name = format!(
				"omp-power-fake-bus-{}-{}",
				std::process::id(),
				NEXT_ID.fetch_add(1, Ordering::Relaxed)
			);
			let listener =
				UnixListener::bind_addr(&SocketAddr::from_abstract_name(&name).unwrap()).unwrap();
			thread::spawn(move || {
				let (stream, _) = listener.accept().unwrap();
				stream.set_nonblocking(true).unwrap();
				let rt = tokio::runtime::Builder::new_current_thread()
					.enable_all()
					.build()
					.unwrap();
				rt.block_on(async move {
					let stream = tokio::net::UnixStream::from_std(stream).unwrap();
					let server = Builder::unix_stream(stream)
						.server(Guid::generate())
						.unwrap()
						.p2p()
						.build()
						.await
						.unwrap();
					let mut messages = MessageStream::from(&server);
					while let Some(Ok(message)) = messages.next().await {
						let header = message.header();
						if header.member().is_some_and(|member| member == "Hello") {
							server.reply(&header, &":1.1").await.unwrap();
							continue;
						}
						match respond(&message) {
							BusAction::Hang => {},
							BusAction::ReplyFd(inhibitor) => {
								server.reply(&header, &Fd::from(inhibitor)).await.unwrap();
							},
							BusAction::ReplyCookie(cookie) => {
								server.reply(&header, &cookie).await.unwrap();
							},
							BusAction::Ack => {
								server.reply(&header, &()).await.unwrap();
							},
							BusAction::Error(error_name) => {
								server
									.reply_error(&header, error_name, &"denied")
									.await
									.unwrap();
							},
						}
					}
				});
			});
			format!("unix:abstract={name}")
		}

		#[test]
		fn an_unanswered_login1_inhibit_fails_as_unresponsive_and_drops_the_bus() {
			let _guard = BusGuard::acquire();
			*SYSTEM_BUS.lock() =
				Some(connect(Builder::address(fake_bus(|_| BusAction::Hang).as_str())).unwrap());
			let (sender, receiver) = mpsc::channel();
			thread::spawn(move || {
				let result = AssertionInner::start(Some("sleep"), false, "test");
				sender
					.send(result.map(drop).map_err(|error| error.reason))
					.unwrap();
			});
			let result = receiver
				.recv_timeout(DBUS_CALL_TIMEOUT * 5)
				.expect("login1 Inhibit blocked past the call timeout");
			let reason = result.expect_err("a swallowed Inhibit cannot yield an inhibitor");
			assert!(reason.starts_with("PowerBackendUnresponsive: login1 Inhibit failed"), "{reason}");
			assert!(SYSTEM_BUS.lock().is_none(), "the hung system bus stays cached");
		}

		#[test]
		fn default_assertion_inhibits_only_sleep_while_display_adds_idle() {
			let _guard = BusGuard::acquire();
			*SESSION_BUS.lock() = Some(
				connect(Builder::address(
					fake_bus(|_| BusAction::Error("org.freedesktop.DBus.Error.ServiceUnknown")).as_str(),
				))
				.unwrap(),
			);
			let (sender, receiver) = mpsc::channel();
			let address = fake_bus(move |message| {
				let (what, ..): (String, String, String, String) =
					message.body().deserialize().unwrap();
				let _ = sender.send(what);
				BusAction::ReplyFd(File::open("/dev/null").unwrap().into())
			});
			*SYSTEM_BUS.lock() = Some(connect(Builder::address(address.as_str())).unwrap());

			let options = |idle, system, display, user| {
				Some(PowerAssertionOptions {
					reason:  None,
					idle:    Some(idle),
					system:  Some(system),
					user:    Some(user),
					display: Some(display),
				})
			};
			for (opts, expected) in [
				(None, Some("sleep")),
				(options(false, true, false, false), Some("sleep")),
				(options(true, false, true, false), Some("idle:sleep")),
				(options(false, true, true, false), Some("idle:sleep")),
				(options(false, false, true, false), Some("idle")),
				(options(false, false, false, true), None),
			] {
				let assertion = PowerAssertion::start(opts).unwrap();
				assert_eq!(receiver.try_recv().ok().as_deref(), expected);
				drop(assertion);
			}
		}

		#[test]
		fn sleep_polkit_denial_falls_back_to_idle_inhibitor() {
			let _guard = BusGuard::acquire();
			let (sender, receiver) = mpsc::channel();
			let address = fake_bus(move |message| {
				let (what, ..): (String, String, String, String) =
					message.body().deserialize().unwrap();
				let _ = sender.send(what.clone());
				if what.contains("sleep") {
					BusAction::Error("org.freedesktop.DBus.Error.InteractiveAuthorizationRequired")
				} else {
					BusAction::ReplyFd(File::open("/dev/null").unwrap().into())
				}
			});
			*SYSTEM_BUS.lock() = Some(connect(Builder::address(address.as_str())).unwrap());

			let assertion = PowerAssertion::start(None).unwrap();
			let calls: Vec<String> = receiver.try_iter().collect();
			assert_eq!(calls, vec!["sleep", "idle"]);
			drop(assertion);

			let display_assertion = AssertionInner::start(Some("idle:sleep"), false, "test").unwrap();
			let display_calls: Vec<String> = receiver.try_iter().collect();
			assert_eq!(display_calls, vec!["idle:sleep", "idle"]);
			drop(display_assertion);
		}

		#[test]
		fn display_only_falls_back_to_screensaver_when_login1_fails() {
			let _guard = BusGuard::acquire();
			*SYSTEM_BUS.lock() = Some(
				connect(Builder::address(
					fake_bus(|_| BusAction::Error("org.freedesktop.DBus.Error.ServiceUnknown")).as_str(),
				))
				.unwrap(),
			);
			let (sender, receiver) = mpsc::channel();
			let session = fake_bus(move |message| {
				let member = message.header().member().unwrap().to_string();
				let _ = sender.send(member.clone());
				if member == "Inhibit" {
					BusAction::ReplyCookie(42)
				} else {
					BusAction::Ack
				}
			});
			*SESSION_BUS.lock() = Some(connect(Builder::address(session.as_str())).unwrap());

			let assertion = PowerAssertion::start(Some(PowerAssertionOptions {
				reason:  None,
				idle:    Some(false),
				system:  Some(false),
				user:    Some(false),
				display: Some(true),
			}))
			.unwrap();
			assert_eq!(receiver.try_recv().as_deref(), Ok("Inhibit"));
			drop(assertion);
			assert_eq!(receiver.try_recv().as_deref(), Ok("UnInhibit"));
		}
	}
}

#[cfg(target_os = "windows")]
mod platform {
	use std::{
		sync::mpsc::{self, Sender},
		thread::{self, JoinHandle},
	};

	use napi::{Error, Result};
	use windows_sys::Win32::System::Power::{
		ES_CONTINUOUS, EXECUTION_STATE, SetThreadExecutionState,
	};

	pub struct AssertionInner {
		release: Option<Sender<()>>,
		worker:  Option<JoinHandle<()>>,
	}

	impl AssertionInner {
		pub fn start(flags: EXECUTION_STATE) -> Result<Self> {
			let (ready_sender, ready_receiver) = mpsc::sync_channel(1);
			let (release, release_receiver) = mpsc::channel();
			// SetThreadExecutionState is thread-affine: acquire and release must
			// happen on the same dedicated thread for the full lifetime of this
			// handle.
			let worker = thread::spawn(move || {
				// SAFETY: `flags` contains only documented `EXECUTION_STATE` bits.
				let result = unsafe { SetThreadExecutionState(flags) };
				let acquired = result != 0;
				let _ = ready_sender
					.send(acquired.ok_or_else(|| std::io::Error::last_os_error().to_string()));
				if !acquired {
					return;
				}
				let _ = release_receiver.recv();
				// SAFETY: this is the same dedicated thread that acquired the
				// state.
				unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
			});
			match ready_receiver.recv() {
				Ok(Ok(())) => Ok(Self { release: Some(release), worker: Some(worker) }),
				Ok(Err(error)) => {
					let _ = worker.join();
					Err(Error::from_reason(format!(
						"Failed to acquire Windows power assertion: {error}"
					)))
				},
				Err(error) => {
					let _ = worker.join();
					Err(Error::from_reason(format!(
						"Windows power assertion worker exited before initialization: {error}"
					)))
				},
			}
		}

		pub fn stop(&mut self) {
			if let Some(release) = self.release.take() {
				let _ = release.send(());
			}
			if let Some(worker) = self.worker.take() {
				let _ = worker.join();
			}
		}
	}

	impl Drop for AssertionInner {
		fn drop(&mut self) {
			self.stop();
		}
	}
}

/// Long-lived cross-platform power assertion.
///
/// macOS uses `IOKit`, Linux holds login1 and desktop `ScreenSaver` inhibitors,
/// and Windows holds thread-affine execution state until the handle is stopped
/// or dropped. Other platforms return a no-op handle.
#[napi(js_name = "PowerAssertion")]
pub struct PowerAssertion {
	#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
	inners: Vec<platform::AssertionInner>,
}

#[napi]
impl PowerAssertion {
	/// Acquire a power assertion. Unsupported platforms return a no-op handle
	/// so callers can stay cross-platform.
	#[napi(factory)]
	pub fn start(options: Option<PowerAssertionOptions>) -> napi::Result<Self> {
		let reason = options
			.as_ref()
			.and_then(|value| value.reason.as_deref())
			.filter(|value| !value.trim().is_empty())
			.unwrap_or("omp agent session");
		let idle = options.as_ref().and_then(|v| v.idle).unwrap_or(false);
		let system = options.as_ref().and_then(|v| v.system).unwrap_or(false);
		let user = options.as_ref().and_then(|v| v.user).unwrap_or(false);
		let display = options.as_ref().and_then(|v| v.display).unwrap_or(false);

		// Preserve historical default: an empty options object behaves as
		// `caffeinate -i` (prevent idle system sleep).
		let effective_idle = idle || !(system || user || display);

		#[cfg(target_os = "macos")]
		{
			let mut kinds: Vec<platform::AssertionKind> = Vec::new();
			if effective_idle {
				kinds.push(platform::AssertionKind::PreventIdleSystemSleep);
			}
			if system {
				kinds.push(platform::AssertionKind::PreventSystemSleep);
			}
			if user {
				kinds.push(platform::AssertionKind::DeclareUserActive);
			}
			if display {
				kinds.push(platform::AssertionKind::PreventDisplaySleep);
			}
			let mut inners: Vec<platform::AssertionInner> = Vec::with_capacity(kinds.len());
			for kind in kinds {
				inners.push(platform::AssertionInner::start(kind, reason)?);
			}
			Ok(Self { inners })
		}
		#[cfg(target_os = "linux")]
		{
			let _ = user;
			// Wayland/KDE idle daemons treat `"idle"` as screen-blank inhibit.
			let what = match (display, effective_idle || system) {
				(true, true) => Some("idle:sleep"),
				(true, false) => Some("idle"),
				(false, true) => Some("sleep"),
				(false, false) => None,
			};
			Ok(Self { inners: vec![platform::AssertionInner::start(what, display, reason)?] })
		}
		#[cfg(target_os = "windows")]
		{
			use windows_sys::Win32::System::Power::{
				ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
			};

			// SetThreadExecutionState carries no diagnostic string, so `reason`
			// has nowhere to go on Windows.
			let _ = (user, reason);
			// ES_CONTINUOUS makes the state persist until the handle clears it.
			let mut flags = ES_CONTINUOUS;
			// Windows has no separate system-sleep assertion: `ES_SYSTEM_REQUIRED`
			// is the strongest available equivalent for both `idle` and `system`.
			if effective_idle || system {
				flags |= ES_SYSTEM_REQUIRED;
			}
			if display {
				flags |= ES_DISPLAY_REQUIRED;
			}
			Ok(Self { inners: vec![platform::AssertionInner::start(flags)?] })
		}
		#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
		{
			let _ = (reason, effective_idle, system, user, display);
			Ok(Self {})
		}
	}

	/// Release every assertion held by this handle. Safe to call multiple
	/// times; subsequent calls are a no-op.
	#[napi]
	#[allow(clippy::missing_const_for_fn, reason = "not const on supported platforms")]
	pub fn stop(&mut self) -> napi::Result<()> {
		#[cfg(target_os = "macos")]
		{
			let mut first_err: Option<napi::Error> = None;
			for mut inner in self.inners.drain(..) {
				if let Err(err) = inner.stop()
					&& first_err.is_none()
				{
					first_err = Some(err);
				}
			}
			if let Some(err) = first_err {
				return Err(err);
			}
		}
		#[cfg(any(target_os = "linux", target_os = "windows"))]
		for mut inner in self.inners.drain(..) {
			inner.stop();
		}
		Ok(())
	}
}
