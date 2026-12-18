use std::{
	cell::{Cell, RefCell},
	ffi::c_void,
	mem, ptr,
	sync::{
		LazyLock,
		atomic::{AtomicBool, AtomicU32, Ordering},
	},
	thread,
	time::{Duration, Instant},
};

use libc::pid_t;
use objc2_app_kit::NSRunningApplication;
use objc2_core_foundation::{
	CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint,
};
use objc2_core_graphics::{
	CGEvent, CGEventField, CGEventSource, CGEventSourceStateID, CGEventType,
};
use objc2_foundation::NSProcessInfo;
use parking_lot::Mutex;

use super::{
	super::{
		control,
		error::{CoreResult, DesktopError, ErrorCode},
		types::{DesktopFocusReturn, DesktopKeyboardReturn},
	},
	ax, capture,
	clicks::{Apps, ClickJournal, Reading},
	key_reroute::KeyReroute,
	permission, process,
	release::Route,
	release_guard,
	route::{self, Routes, symbol},
	window_order,
};

const EVENT_RECORD_LENGTH: usize = 248;
const EVENT_RECORD_LENGTH_BYTE: u8 = 0xf8;
const WINDOW_ID_OFFSET: usize = 0x3c;
/// `kCPSUserGenerated`: lets `AppKit` install the requested native key window.
const CPS_USER_GENERATED: u32 = 0x200;
/// `kCPSNoWindows`: changes the front process without raising its windows.
const CPS_NO_WINDOWS: u32 = 0x400;
/// Covers delayed AX/AppKit activation after the synchronous action returns:
/// its end is the action's last act on its target ([`note_send`]), so the
/// guard watches the whole [`ACTION_REFLEX`] after it, and an app left in
/// front then still fails the action. The lease is joined before returning;
/// it never continues fighting the user.
const BACKGROUND_SETTLE: Duration = ACTION_REFLEX;
/// Upper bound on waiting for a foreground activation to become observable.
const ACTIVATION_TIMEOUT: Duration = Duration::from_millis(400);
const ACTIVATION_POLL: Duration = Duration::from_millis(10);
/// How long before an app came forward a click, ⌘/⌃ chord or panel counts as
/// the user's switch to it. Measured on a VM: ⌘-Tab activates the chosen app
/// about 3 ms after ⌘ is released.
const USER_SWITCH_WINDOW: Duration = Duration::from_millis(250);
/// How soon after one of the action's own sends another app coming forward is
/// the action's doing, to be sent back: Finder's ⌘O brings `TextEdit` forward
/// 100-220 ms after the key. Another app coming forward later is the user's or
/// unrelated; the target is sent back however late, unless the user picked it.
const ACTION_REFLEX: Duration = Duration::from_millis(500);
/// How often the switch sampler shows the lease the front app, ⌘/⌃, clicks
/// and the keyboard's process: well inside the ~100 ms a ⌘-Tab holds ⌘, on a
/// thread no AX probe blocks.
const SWITCH_SAMPLE: Duration = Duration::from_millis(5);
/// Keeps the target frontmost until it has consumed foreground input.
const FOREGROUND_SETTLE: Duration = Duration::from_millis(40);
/// `SLSSetFrontProcessWithInfo`'s result when a user key press or click was
/// dispatched after the request's timestamp.
const EXPIRED_FRONT_REQUEST: i32 = -13066;

unsafe extern "C" {
	fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
	fn CGEventSourceCounterForEventType(state: i32, event_type: u32) -> u32;
	fn CGEventSourceFlagsState(state: i32) -> u64;
	fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
	fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
}

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct ProcessSerialNumber {
	high: u32,
	low:  u32,
}

type SLPSPostEventRecordToFn = unsafe extern "C" fn(*const ProcessSerialNumber, *const u8) -> i32;
type SLPSGetFrontProcessFn = unsafe extern "C" fn(*mut ProcessSerialNumber) -> i32;
/// Writes the process holding keyboard focus and a status byte.
type SLPSGetKeyFocusProcessFn = unsafe extern "C" fn(*mut ProcessSerialNumber, *mut u8) -> i32;
type CGSMainConnectionIDFn = unsafe extern "C" fn() -> u32;
type SLSGetWindowOwnerFn = unsafe extern "C" fn(u32, u32, *mut u32) -> i32;
type SLSGetConnectionPSNFn = unsafe extern "C" fn(u32, *mut ProcessSerialNumber) -> i32;
type GetProcessForPIDFn = unsafe extern "C" fn(pid_t, *mut ProcessSerialNumber) -> i32;
type GetProcessPIDFn = unsafe extern "C" fn(*const ProcessSerialNumber, *mut pid_t) -> i32;
type CGEventSetWindowLocationFn = unsafe extern "C" fn(*mut c_void, CGPoint);
type SLPSSetFrontProcessWithOptionsFn =
	unsafe extern "C" fn(*const ProcessSerialNumber, u32, u32) -> i32;
type SLSSetFrontProcessWithInfoFn =
	unsafe extern "C" fn(*const ProcessSerialNumber, u32, u32, *const c_void) -> i32;

#[derive(Clone, Copy)]
struct PsnLookup {
	main_connection:     Option<CGSMainConnectionIDFn>,
	get_window_owner:    Option<SLSGetWindowOwnerFn>,
	get_connection_psn:  Option<SLSGetConnectionPSNFn>,
	get_process_for_pid: Option<GetProcessForPIDFn>,
}

impl PsnLookup {
	fn can_resolve(self) -> bool {
		(self.main_connection.is_some()
			&& self.get_window_owner.is_some()
			&& self.get_connection_psn.is_some())
			|| self.get_process_for_pid.is_some()
	}
}

#[derive(Clone, Copy)]
struct RequiredSpi {
	routes:              &'static Routes,
	set_window_location: CGEventSetWindowLocationFn,
	main_connection:     CGSMainConnectionIDFn,
}

#[derive(Clone, Copy)]
struct ForegroundSpi {
	set_front:     SLPSSetFrontProcessWithOptionsFn,
	get_front:     SLPSGetFrontProcessFn,
	/// Differs from the front process while a panel of another process, such
	/// as Spotlight or a launcher, has the keyboard.
	get_key_focus: Option<SLPSGetKeyFocusProcessFn>,
	/// `None` below macOS 15 ([`records_encodable`]).
	post_record:   Option<SLPSPostEventRecordToFn>,
	psn:           PsnLookup,
	conditional:   Option<ConditionalFront>,
}

/// The front-process request `WindowServer` refuses when the user pressed a
/// key or clicked after the request's timestamp.
#[derive(Clone, Copy)]
struct ConditionalFront {
	set_front:     SLSSetFrontProcessWithInfoFn,
	/// `kSLSSetFrontProcessRequestTimestampKey`, a process-lived `CFString`.
	timestamp_key: *const CFString,
}

// SAFETY: `timestamp_key` points at an immutable, process-lived CFString
// constant exported by SkyLight.
unsafe impl Send for ConditionalFront {}
// SAFETY: as above; the pointee is never mutated.
unsafe impl Sync for ConditionalFront {}

/// The front process as `WindowServer` reports it. Unlike
/// `NSWorkspace.frontmostApplication`, this does not depend on an `AppKit`
/// run loop in this process observing activation changes.
#[derive(Clone, Copy)]
struct FrontProcess {
	psn: ProcessSerialNumber,
	pid: Option<pid_t>,
}

/// When a guarded action last sent its target input, or its own step
/// returned ([`note_send`]).
static LAST_SEND: Mutex<Option<Instant>> = Mutex::new(None);

/// Records that the action just acted on its target: an app coming forward
/// within [`ACTION_REFLEX`] of it is the action's doing.
fn note_send() {
	*LAST_SEND.lock() = Some(Instant::now());
}

fn psn_pid(psn: &ProcessSerialNumber) -> Option<pid_t> {
	(*PROCESS_PID).and_then(|get_pid| {
		let mut pid: pid_t = 0;
		// SAFETY: Both pointers are valid for the synchronous lookup and the
		// symbol has the exact GetProcessPID ABI.
		(unsafe { get_pid(psn, &mut pid) } == 0 && pid > 0).then_some(pid)
	})
}

/// An application's name and pid for an error message.
fn app_label(pid: Option<pid_t>) -> String {
	let Some(pid) = pid else {
		return "an unidentified process".to_string();
	};
	NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
		.and_then(|app| app.localizedName())
		.map_or_else(|| format!("process {pid}"), |name| format!("{name} (pid {pid})"))
}

static REQUIRED: LazyLock<Option<RequiredSpi>> = LazyLock::new(resolve_required);
static FOREGROUND: LazyLock<Option<ForegroundSpi>> = LazyLock::new(resolve_foreground);
static PROCESS_PID: LazyLock<Option<GetProcessPIDFn>> = LazyLock::new(|| symbol(c"GetProcessPID"));

pub(super) fn is_available() -> bool {
	required().is_ok() && takeover_available()
}

pub(super) fn takeover_available() -> bool {
	FOREGROUND.is_some() && PROCESS_PID.is_some()
}

fn required() -> CoreResult<&'static RequiredSpi> {
	REQUIRED.as_ref().ok_or_else(|| {
		DesktopError::background_unavailable(
			"skylight-spi-missing: required SkyLight background input symbols are unavailable",
		)
	})
}

fn resolve_required() -> Option<RequiredSpi> {
	Some(RequiredSpi {
		routes:              route::routes()?,
		set_window_location: symbol(c"CGEventSetWindowLocation")?,
		main_connection:     symbol(c"CGSMainConnectionID")?,
	})
}

fn resolve_foreground() -> Option<ForegroundSpi> {
	route::load_skylight()?;
	let psn = PsnLookup {
		main_connection:     symbol(c"CGSMainConnectionID"),
		get_window_owner:    symbol(c"SLSGetWindowOwner"),
		get_connection_psn:  symbol(c"SLSGetConnectionPSN"),
		get_process_for_pid: symbol(c"GetProcessForPID"),
	};
	if !psn.can_resolve() {
		return None;
	}
	Some(ForegroundSpi {
		set_front: symbol(c"_SLPSSetFrontProcessWithOptions")?,
		get_front: symbol(c"_SLPSGetFrontProcess")?,
		get_key_focus: symbol(c"SLPSGetKeyFocusProcess"),
		post_record: if records_encodable() {
			Some(symbol(c"SLPSPostEventRecordTo")?)
		} else {
			None
		},
		psn,
		conditional: resolve_conditional_front(),
	})
}

/// Whether `SLPSPostEventRecordTo` can take the hand-built make-key record
/// ([`make_key_record`]). Below macOS 15 it archives the record with
/// `NSKeyedArchiver`, which reads part of it as an object pointer and
/// crashes the process (issue #20951).
fn records_encodable() -> bool {
	NSProcessInfo::processInfo()
		.operatingSystemVersion()
		.majorVersion
		>= 15
}

fn resolve_conditional_front() -> Option<ConditionalFront> {
	let key: *const *const CFString = symbol(c"kSLSSetFrontProcessRequestTimestampKey")?;
	// SAFETY: the exported symbol is a `CFStringRef` variable that SkyLight
	// initializes before any of its functions can be called.
	let timestamp_key = unsafe { key.read() };
	if timestamp_key.is_null() {
		return None;
	}
	Some(ConditionalFront { set_front: symbol(c"SLSSetFrontProcessWithInfo")?, timestamp_key })
}

const fn event_ptr(event: &CGEvent) -> *mut c_void {
	std::ptr::from_ref(event).cast_mut().cast()
}

/// Stamps raw `SkyLight` integer event fields onto `event`.
pub(super) fn set_fields(event: &CGEvent, fields: &[(u32, i64)]) -> CoreResult<()> {
	let routes = required()?.routes;
	let ptr = event_ptr(event);
	for &(field, value) in fields {
		// SAFETY: The event is alive for the call.
		unsafe { routes.set_field(ptr, field, value) };
	}
	Ok(())
}

/// Stamps a window-local point, measured from the window's top-left including
/// its title bar, for hit-testing a pid-addressed pointer event.
pub(super) fn set_window_location(event: &CGEvent, location: CGPoint) -> CoreResult<()> {
	let spi = required()?;
	// SAFETY: The event is alive for the call and the setter passed the atomic
	// exact-signature probe.
	unsafe { (spi.set_window_location)(event_ptr(event), location) };
	Ok(())
}

/// Posts a pointer event through `SkyLight` alone (see [`Routes::routed`]).
pub(super) fn post_routed(pid: pid_t, event: &CGEvent) -> CoreResult<()> {
	post_to_pid(Route::Routed(pid), event, |routes, event| {
		// SAFETY: `post_to_pid` passes the live event it retains for the call.
		unsafe { routes.routed(pid, event) };
		mark_sent();
		Ok(())
	})
}

/// [`post_routed`] for an event that only makes a window key, outside its
/// frame: no input of the call has reached the target yet
/// ([`reporting_partial`]).
pub(super) fn post_activation(pid: pid_t, event: &CGEvent) -> CoreResult<()> {
	post_to_pid(Route::Routed(pid), event, |routes, event| {
		// SAFETY: `post_to_pid` passes the live event it retains for the call.
		unsafe { routes.routed(pid, event) };
		Ok(())
	})
}

/// Posts a background pointer event through `SkyLight` and, where it is a
/// separate function, the public per-pid queue (see [`Routes::public`]).
pub(super) fn post_dual(pid: pid_t, event: &CGEvent) -> CoreResult<()> {
	post_to_pid(Route::Dual(pid), event, |routes, event| {
		// SAFETY: `post_to_pid` passes the live event it retains for the call.
		unsafe { routes.routed(pid, event) };
		mark_sent();
		control::check()?;
		// SAFETY: as above.
		unsafe { routes.public(pid, event) };
		Ok(())
	})
}

/// Posts a keyboard event on the authenticated `SkyLight` route (see
/// [`Routes::keyboard`]).
pub(super) fn post_keyboard(pid: pid_t, event: &CGEvent) -> CoreResult<()> {
	post_to_pid(Route::Keyboard(pid), event, |routes, event| {
		// SAFETY: `post_to_pid` passes the live event it retains for the call.
		unsafe { routes.keyboard(pid, event) };
		mark_sent();
		Ok(())
	})
}

/// Posts `event`, tagged as synthetic, through `post` on `route`, telling the
/// input request's release helper what it holds. `post` receives a live
/// event, retained for the synchronous call.
fn post_to_pid(
	route: Route,
	event: &CGEvent,
	post: impl FnOnce(&Routes, *mut c_void) -> CoreResult<()>,
) -> CoreResult<()> {
	control::check()?;
	CGEvent::set_integer_value_field(
		Some(event),
		CGEventField::EventSourceUserData,
		control::SYNTHETIC_EVENT_TAG,
	);
	let routes = required()?.routes;
	release_guard::post(route, event, || post(routes, event_ptr(event)))?;
	note_send();
	Ok(())
}

thread_local! {
	/// Whether the background call running on this thread has posted input
	/// to its target ([`reporting_partial`]).
	static SENT: Cell<bool> = const { Cell::new(false) };
}

fn mark_sent() {
	SENT.with(|sent| sent.set(true));
}

/// Runs one background call's `action`. A `BackgroundUnavailable` it returns
/// after it posted input becomes `InputFailed`: the tool reruns only
/// `BackgroundUnavailable` in takeover, which would repeat input that landed.
pub(super) fn reporting_partial<T>(action: impl FnOnce() -> CoreResult<T>) -> CoreResult<T> {
	let outer = SENT.with(|sent| sent.replace(false));
	let result = action();
	let sent = SENT.with(|sent| sent.replace(outer || sent.get()));
	partial(sent, result)
}

fn partial<T>(sent: bool, result: CoreResult<T>) -> CoreResult<T> {
	match result {
		Err(error) if sent && error.code == ErrorCode::BackgroundUnavailable => {
			let reason = [", so nothing was sent", "; nothing was sent", " so nothing was sent"]
				.into_iter()
				.find_map(|unsent| error.message.strip_suffix(unsent))
				.unwrap_or(&error.message);
			Err(DesktopError::input_failed(format!(
				"{reason}; earlier input of this call may already have landed, so inspect the target \
				 before retrying"
			)))
		},
		result => result,
	}
}

/// This process's `WindowServer` connection, which `AppKit` stamps on the
/// window events it builds as their window context.
pub(super) fn sender_connection() -> CoreResult<i64> {
	let spi = required()?;
	// SAFETY: The no-argument connection query was resolved with its exact
	// signature.
	Ok(i64::from(unsafe { (spi.main_connection)() }))
}

/// One of the paired records (`kind` 0x01, then 0x02) that make window `wid`
/// the native key window of its process.
fn make_key_record(wid: u32, kind: u8) -> [u8; EVENT_RECORD_LENGTH] {
	let mut record = [0u8; EVENT_RECORD_LENGTH];
	record[0x04] = EVENT_RECORD_LENGTH_BYTE;
	record[0x08] = kind;
	record[0x20..0x30].fill(0xff);
	record[0x3a] = 0x10;
	record[WINDOW_ID_OFFSET..WINDOW_ID_OFFSET + 4].copy_from_slice(&wid.to_le_bytes());
	record
}

fn post_record(
	post: SLPSPostEventRecordToFn,
	psn: ProcessSerialNumber,
	record: &[u8; EVENT_RECORD_LENGTH],
) -> bool {
	// SAFETY: The PSN and the complete 248-byte record live through the
	// synchronous SPI call.
	unsafe { post(&psn, record.as_ptr()) == 0 }
}

fn front_process(get_front: SLPSGetFrontProcessFn) -> Option<FrontProcess> {
	let mut psn = ProcessSerialNumber::default();
	// SAFETY: `psn` is writable and exactly the 8-byte PSN record expected by
	// this SPI.
	if unsafe { get_front(&mut psn) } != 0 {
		return None;
	}
	Some(FrontProcess { psn, pid: psn_pid(&psn) })
}

/// The front process and the process that has the keyboard, by pid: `None`
/// when `WindowServer` cannot name the front one, and no keyboard holder when
/// it cannot name that one.
pub(super) fn keyboard_holders() -> Option<(pid_t, Option<pid_t>)> {
	let spi = FOREGROUND.as_ref()?;
	let front = front_process(spi.get_front)?.pid?;
	let focus = spi.get_key_focus.and_then(|get_key_focus| {
		let mut psn = ProcessSerialNumber::default();
		let mut status = 0u8;
		// SAFETY: Both out-pointers are writable for the synchronous call, which
		// writes the 8-byte PSN and one status byte.
		(unsafe { get_key_focus(&mut psn, &mut status) } == 0)
			.then(|| psn_pid(&psn))
			.flatten()
	});
	Some((front, focus))
}

/// Joins the action and its cleanup without hiding a failed restoration or
/// encouraging an unsafe blind retry of an action that may already have landed.
pub(super) fn after_cleanup<T>(result: CoreResult<T>, cleanup: CoreResult<()>) -> CoreResult<T> {
	match (result, cleanup) {
		(result, Ok(())) => result,
		(Ok(_), Err(error)) => Err(DesktopError::input_failed(format!(
			"input may already have been delivered, but restoration failed: {error}; inspect the \
			 desktop before retrying"
		))),
		(Err(action), Err(cleanup)) => Err(DesktopError::input_failed(format!(
			"{action}; restoration also failed: {cleanup}; inspect the desktop before retrying"
		))),
	}
}

/// How many presses of `event_type` the HID system has counted. Hardware
/// mouse presses ([`control::POINTER_PRESS_TYPES`]) are how a user picks a
/// window, while typing in their own window is not. Presses posted to the HID
/// event tap advance these counters, omp's own included; events posted to a
/// pid do not.
pub(super) fn hid_counter(event_type: u32) -> u32 {
	// SAFETY: HIDSystemState (1) and these public CGEventType values are
	// defined by CGEventSource.h / CGEventTypes.h; this is a read-only query.
	unsafe { CGEventSourceCounterForEventType(1, event_type) }
}

/// Physical activity is a conservative veto, not proof of which app the user
/// chose. A source that updates HID counters for synthetic events can also veto
/// restoration; yielding control is safer than fighting a deliberate switch.
fn activation_activity() -> [u32; 5] {
	// Pointer presses, key press, and modifiers can change activation: the
	// types the takeover monitor watches, pointer presses first.
	control::MONITORED_TYPES.map(hid_counter)
}

/// `WindowServer`'s HID counters for the types the takeover monitor watches,
/// next to how many of each the monitor has seen. Both count omp's own HID
/// posts too.
#[derive(Clone, Copy, Debug)]
struct MonitorProgress {
	counted: [u32; 5],
	seen:    [u32; 5],
}

impl MonitorProgress {
	fn now() -> Self {
		// Counted first: an event counted after this read cannot make the
		// monitor look behind.
		let counted = activation_activity();
		Self { counted, seen: control::monitor_seen() }
	}

	/// Whether the monitor has seen, since `baseline`, at least as many events
	/// of every type as `WindowServer` counted: none of them is still in the
	/// tap's queue. A tap without Input Monitoring sees nothing, so it never
	/// catches up once anything is counted.
	fn caught_up_since(self, baseline: Self) -> bool {
		(0..self.seen.len()).all(|i| {
			self.seen[i].wrapping_sub(baseline.seen[i])
				>= self.counted[i].wrapping_sub(baseline.counted[i])
		})
	}
}

/// How long takeover's hand-back waits for the monitor to catch up before it
/// leaves the front application as it is.
const MONITOR_CATCH_UP: Duration = Duration::from_millis(50);

/// Waits up to [`MONITOR_CATCH_UP`] for the takeover monitor to have seen
/// every event `WindowServer` counted since `baseline`.
fn monitor_settled(baseline: MonitorProgress) -> bool {
	let deadline = Instant::now() + MONITOR_CATCH_UP;
	loop {
		if MonitorProgress::now().caught_up_since(baseline) {
			return true;
		}
		if Instant::now() >= deadline || control::wait(Duration::from_millis(2)).is_err() {
			return false;
		}
	}
}

/// What the user picked during a stretch of takeover.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UserChoice {
	/// No click or shortcut of theirs.
	None,
	/// A click or a shortcut the monitor classified as a choice.
	Made,
	/// The monitor has not caught up with all `WindowServer` counted, so one
	/// may still be on its way.
	Pending,
}

/// Whether the user picked something since the baselines were read: a click
/// or a shortcut the monitor classified as a choice. With Input Monitoring
/// the monitor sees every key and press, and its count is complete once it
/// has caught up with all `WindowServer` counted (`settled`), whichever of
/// omp's own presses are still on their way. Without it the tap sees nothing,
/// which leaves the HID press counters net of omp's own presses
/// (`counters_show_press`); keys are then known only to `WindowServer`, which
/// refuses the hand-back for those after its timestamp.
fn takeover_user_choice(
	monitor_sees_input: bool,
	settled: impl FnOnce() -> bool,
	choices_changed: impl FnOnce() -> bool,
	counters_show_press: impl FnOnce() -> bool,
) -> UserChoice {
	let made = if monitor_sees_input {
		if !settled() {
			return UserChoice::Pending;
		}
		choices_changed()
	} else {
		counters_show_press()
	};
	if made {
		UserChoice::Made
	} else {
		UserChoice::None
	}
}

/// Pointer presses omp posted to the HID event tap ([`note_hid_post`]).
static OWN_POINTER_PRESSES: AtomicU32 = AtomicU32::new(0);

/// Counts `event_type` as omp's own pointer press when it is one; called just
/// before the event is posted to the HID event tap, so a reader never sees
/// the HID counter move ahead of this count.
pub(super) fn note_hid_post(event_type: CGEventType) {
	if control::is_pointer_press(event_type.0) {
		OWN_POINTER_PRESSES.fetch_add(1, Ordering::AcqRel);
	}
}

/// The HID pointer-press counters next to omp's own presses posted to the HID
/// event tap, so a baseline taken before omp's own clicks still tells the
/// user's presses apart from them.
#[derive(Clone, Copy, Debug)]
struct PointerPresses {
	hid: [u32; 3],
	own: u32,
}

impl PointerPresses {
	fn now() -> Self {
		// Own first: a press of omp's posted between the two reads then looks
		// like the user's, which only stands the hand-back down.
		let own = OWN_POINTER_PRESSES.load(Ordering::Acquire);
		Self { hid: control::POINTER_PRESS_TYPES.map(hid_counter), own }
	}

	/// Whether the HID counters show more presses since `baseline` than omp
	/// posted: one of them, at least, is the user's.
	fn user_pressed_since(self, baseline: Self) -> bool {
		let hid =
			(0..3).fold(0u32, |sum, i| sum.wrapping_add(self.hid[i].wrapping_sub(baseline.hid[i])));
		hid > self.own.wrapping_sub(baseline.own)
	}
}

/// `kCGEventSourceStateHIDSystemState`: input from hardware. Events posted to a
/// pid, as background input is, leave it unchanged.
const HID_SYSTEM_STATE: i32 = 1;
/// Left, right and other mouse button down and up (`CGEventType`).
pub(super) const MOUSE_BUTTON_EVENTS: [u32; 6] = [1, 2, 3, 4, 25, 26];
/// Indices of the button-down counters in `MOUSE_BUTTON_EVENTS`.
const PRESS_COUNTERS: [usize; 3] = [0, 2, 4];
/// ⌘ and ⌃ (`kCGEventFlagMaskCommand | Control`). ⌥ is left out: it types
/// characters on German, Polish, French and Nordic layouts, and alone it
/// picks no app (⌥-click counts as a click).
const SWITCH_MODIFIERS: u64 = 0x0010_0000 | 0x0004_0000;
/// How soon after a click [`ClickPlacer`] still places it where the pointer is.
const CLICK_PLACE: Duration = Duration::from_millis(30);
/// ⌥ (`kCGEventFlagMaskAlternate`). It types characters on many layouts, so it
/// only keeps an app from being taken for the browser: launchers open on
/// ⌥-Space.
const OPTION_MODIFIER: u64 = 0x0008_0000;
/// How long after [`front_app`] reads the user's app the [`PickLog`] keeps
/// watching for the user picking an app: the relay holds the app in front
/// only for a window that omp's input opens within a second.
const PICK_WATCH: Duration = Duration::from_secs(1);
/// How often [`FrontApp::keep_in_front`] checks the front app; a keystroke
/// typed between an activation and the next check goes to the activated app.
const HOLD_POLL: Duration = Duration::from_millis(2);

/// The flags a held modifier shows in the HID state: ⇧, ⌃, ⌥, ⌘ and fn
/// (`kCGEventFlagMaskShift | Control | Alternate | Command | SecondaryFn`).
/// Caps Lock's alpha-shift flag is left out: it is a lock, set from the press
/// that turns it on to the one that turns it off.
const HELD_MODIFIERS: u64 = 0x0002_0000 | SWITCH_MODIFIERS | OPTION_MODIFIER | 0x0080_0000;

/// Whether the user holds a modifier or a mouse button in the HID system
/// state. Holding one makes no new presses, so a takeover's pause waits for it
/// to be let go ([`control::intervention::admit_takeover`]). Any other key
/// repeats while it is held, and the repeats keep that pause waiting already;
/// read as held instead, a key a program posts down and never releases would
/// hold every takeover off, since nothing the user types releases it.
pub(crate) fn input_held() -> bool {
	held(
		// SAFETY: a read-only query of the HID system state.
		unsafe { CGEventSourceFlagsState(HID_SYSTEM_STATE) },
		// SAFETY: as above, with a mouse button number in the range
		// CGEventSource.h defines.
		|button| unsafe { CGEventSourceButtonState(HID_SYSTEM_STATE, button) },
	)
}

/// [`input_held`] over the given HID flags and button state.
fn held(flags: u64, button_down: impl Fn(u32) -> bool) -> bool {
	flags & HELD_MODIFIERS != 0 || (0..32u32).any(button_down)
}

/// The HID counters of `MOUSE_BUTTON_EVENTS`.
pub(super) fn hid_buttons() -> [u32; 6] {
	MOUSE_BUTTON_EVENTS.map(|event_type| {
		// SAFETY: HIDSystemState and these public CGEventType values are
		// defined by CGEventSource.h / CGEventTypes.h; a read-only query.
		unsafe { CGEventSourceCounterForEventType(HID_SYSTEM_STATE, event_type) }
	})
}

/// How long ago a mouse button last went down or up.
pub(super) fn since_last_click() -> Option<Duration> {
	MOUSE_BUTTON_EVENTS
		.into_iter()
		// SAFETY: as in `hid_buttons`.
		.map(|event_type| unsafe {
			CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, event_type)
		})
		.filter_map(|seconds| Duration::try_from_secs_f64(seconds).ok())
		.min()
}

/// Whether ⌘ or ⌃ ([`SWITCH_MODIFIERS`]) is held now, as while the user picks
/// an app in the ⌘-Tab switcher.
fn switch_modifier_held() -> bool {
	// SAFETY: HIDSystemState is defined by CGEventSource.h; a read-only query.
	let flags = unsafe { CGEventSourceFlagsState(HID_SYSTEM_STATE) };
	flags & SWITCH_MODIFIERS != 0
}

/// `kCGEventFlagsChanged`: a modifier went down or up.
const FLAGS_CHANGED: u32 = 12;
/// How recent a modifier change keeps [`rekey_unless_chosen`]'s records back.
/// A ⌃-arrow or ⌘-Tab released just before the check may still sit in the
/// monitor's queue, where nothing else shows it. The monitor's lag behind a
/// typing stream is not measured; 250 ms is five times the 50 ms it is waited
/// for, and a typist's next ⇧ or a text expander's ⌘V inside it reports
/// nothing sent.
const MODIFIER_QUIET: Duration = Duration::from_millis(250);

/// Whether the keyboard keeps [`rekey_unless_chosen`]'s records back: ⌘ or ⌃
/// held (`switch_held`), a modifier changed within [`MODIFIER_QUIET`]
/// (`since_modifier_change` seconds ago), or a function key down. A bare F3
/// or F11 opens Mission Control or Show Desktop without any modifier, and the
/// monitor counts it only once its tap reaches it. `WindowServer` keeps one
/// time for all modifiers, ⇧ and keys another process posts to the HID event
/// tap included.
fn keys_keep_records_back(
	switch_held: bool,
	since_modifier_change: f64,
	function_key: bool,
) -> bool {
	switch_held
		|| function_key
		|| Duration::try_from_secs_f64(since_modifier_change)
			.is_ok_and(|since| since < MODIFIER_QUIET)
}

/// [`keys_keep_records_back`] read from the HID system state.
fn keyboard_keeps_records_back() -> bool {
	// SAFETY: HIDSystemState and kCGEventFlagsChanged are defined by
	// CGEventSource.h / CGEventTypes.h; a read-only query.
	let since = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, FLAGS_CHANGED) };
	let function_key = control::FUNCTION_KEYS.into_iter().any(|key| {
		// SAFETY: a virtual key code from Events.h; a read-only query.
		unsafe { CGEventSourceKeyState(HID_SYSTEM_STATE, key) }
	});
	keys_keep_records_back(switch_modifier_held(), since, function_key)
}

/// What one reading sees of how the user could be switching apps. Typing,
/// Shift and Caps Lock pick no app, so none of them appear here.
#[derive(Clone, Copy)]
struct SwitchSignals {
	/// HID counters of `MOUSE_BUTTON_EVENTS`, plus the user's button events
	/// they skipped that the session's tap delivered.
	buttons:     [u32; 6],
	/// When a mouse button last went down or up.
	last_click:  Option<Instant>,
	/// A switch modifier is held now.
	chord:       bool,
	/// The process that has the keyboard.
	key_focus:   Option<ProcessSerialNumber>,
	/// When the action last acted on its target ([`note_send`]).
	last_send:   Option<Instant>,
	/// The latest click landed on the user's own app, as the [`Placement`]
	/// placed it: menus and Dock tiles over a window count as theirs, not the
	/// window's.
	in_user_app: bool,
	/// The latest click landed outside the user's app, so it cannot turn out
	/// to be theirs later; one the tap has not delivered yet is neither.
	elsewhere:   bool,
}

impl SwitchSignals {
	const fn new(
		buttons: [u32; 6],
		last_click: Option<Instant>,
		flags: u64,
		key_focus: Option<ProcessSerialNumber>,
	) -> Self {
		Self {
			buttons,
			last_click,
			chord: flags & SWITCH_MODIFIERS != 0,
			key_focus,
			last_send: None,
			in_user_app: false,
			elsewhere: false,
		}
	}

	/// These signals after the action acted on its target at `at`.
	const fn sent_at(self, at: Instant) -> Self {
		Self { last_send: Some(at), ..self }
	}

	/// These signals with their latest click placed in the user's own app.
	#[cfg(test)]
	const fn in_user_app(self) -> Self {
		Self { in_user_app: true, ..self }
	}

	/// These signals with their latest click placed outside the user's app.
	#[cfg(test)]
	const fn placed_elsewhere(self) -> Self {
		Self { elsewhere: true, ..self }
	}

	/// The signals of `reading`, with `hid_click` when the HID state last saw a
	/// mouse button go down or up. A click the HID counters skipped, such as
	/// a remote tool's post to the session tap, is dated by its delivery.
	fn of(
		reading: Reading,
		hid_click: Option<Instant>,
		flags: u64,
		key_focus: Option<ProcessSerialNumber>,
	) -> Self {
		let mut signals =
			Self::new(reading.buttons, hid_click.max(reading.skipped), flags, key_focus);
		signals.in_user_app = reading.placed == Some(true);
		signals.elsewhere = reading.placed == Some(false);
		signals
	}

	/// Reads the signals at `now`, with where `placement` has the latest click
	/// land. Nothing here waits on another app.
	fn read(spi: &ForegroundSpi, now: Instant, placement: Placement<'_>) -> Self {
		let reading = match placement {
			Placement::Tap(clicks, apps) => clicks.place(apps),
			Placement::HitTest(placer) => {
				let buttons = hid_buttons();
				Reading { buttons, placed: placer.in_user_app(buttons).then_some(true), skipped: None }
			},
		};
		let hid_click = since_last_click().and_then(|since| now.checked_sub(since));
		// SAFETY: HIDSystemState is defined by CGEventSource.h; a read-only
		// query.
		let flags = unsafe { CGEventSourceFlagsState(HID_SYSTEM_STATE) };
		let key_focus = spi.get_key_focus.and_then(|get_key_focus| {
			let mut psn = ProcessSerialNumber::default();
			let mut status = 0u8;
			// SAFETY: Both out-pointers are writable for the synchronous call,
			// which writes the 8-byte PSN and one status byte.
			(unsafe { get_key_focus(&mut psn, &mut status) } == 0).then_some(psn)
		});
		let signals = Self::of(reading, hid_click, flags, key_focus);
		let last_send = *LAST_SEND.lock();
		match last_send {
			Some(at) => signals.sent_at(at),
			None => signals,
		}
	}
}

/// The click that left the HID button counters at `buttons`, and whether it
/// landed on the user's own app.
#[derive(Clone, Copy)]
struct ClickPlace {
	buttons:     [u32; 6],
	in_user_app: bool,
}

/// Places the user's clicks by the accessibility hit-test the pointer's
/// position gets, on a thread of its own: the hit-test can block for an AX
/// probe's half-second timeout, and the switch sampler must never wait on it.
/// A reading the placement has not reached yet counts the click as outside
/// the user's app; [`UserSwitchWatch`] takes that back once it arrives.
struct ClickPlacer {
	/// The user's app.
	user:   Option<pid_t>,
	latest: Mutex<Option<ClickPlace>>,
}

impl ClickPlacer {
	const fn new(user: Option<pid_t>) -> Self {
		Self { user, latest: Mutex::new(None) }
	}

	/// Places the latest click unless it is placed already: one within
	/// [`CLICK_PLACE`] where the pointer is now, an older one nowhere. Blocks
	/// for as long as the hit-test does.
	fn place(&self) {
		let Some(user) = self.user else {
			return;
		};
		self.place_at(hid_buttons(), || {
			since_last_click().is_some_and(|since| since <= CLICK_PLACE) && pointer_over(user)
		});
	}

	/// Places the click that left the button counters at `buttons`, by
	/// `hit_test` unless the counters are placed already. A release counted
	/// since the last placement ends the click its press began, so it keeps
	/// that press's place: a hit-test that blocked past the release would
	/// otherwise leave the press placed under counters no reading has any
	/// more, and the release too late to place.
	fn place_at(&self, buttons: [u32; 6], hit_test: impl FnOnce() -> bool) {
		let latest = *self.latest.lock();
		if let Some(place) = latest {
			if place.buttons == buttons {
				return;
			}
			if PRESS_COUNTERS
				.iter()
				.all(|&i| place.buttons[i] == buttons[i])
			{
				*self.latest.lock() = Some(ClickPlace { buttons, ..place });
				return;
			}
		}
		let in_user_app = hit_test();
		*self.latest.lock() = Some(ClickPlace { buttons, in_user_app });
	}

	/// Whether the click that left the button counters at `buttons` has been
	/// placed in the user's own app.
	fn in_user_app(&self, buttons: [u32; 6]) -> bool {
		self
			.latest
			.lock()
			.is_some_and(|place| place.buttons == buttons && place.in_user_app)
	}
}

/// Where a reading learns whether the latest click landed on the user's app.
#[derive(Clone, Copy)]
enum Placement<'a> {
	/// The tap of the session the input belongs to, which names the process
	/// `WindowServer` routed each click to as it delivers it; with the user's
	/// app and the target.
	Tap(&'a ClickJournal, Apps),
	/// [`ClickPlacer`]'s hit-test, without a tap that sees input.
	HitTest(&'a ClickPlacer),
}

/// How the user, rather than an app, changed the front app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UserSwitch {
	/// A hardware mouse button went down or up outside the user's own app: on
	/// the target's or another app's window, the Dock, the app switcher or a
	/// Spotlight result.
	Click,
	/// ⌘ or ⌃ was held: ⌘-Tab, ⌘-H, Spaces, launcher hotkeys.
	Chord,
	/// Another process's panel had the keyboard, as Spotlight's does while the
	/// user types an app name and presses Return.
	Panel,
}

/// Whether [`UserSwitchWatch`]'s latest button change, counted as a click
/// outside the user's app, may still be placed in their app: not once the
/// [`Placement`] has placed it elsewhere.
#[derive(Clone, Copy)]
enum ClickPlacement {
	Settled,
	/// The [`Placement`] may place the change in the user's app only some
	/// readings later; `previous` is the click to put back then, and `press`
	/// when the change pressed a button, the user's own-app click it becomes.
	Pending {
		previous: Option<Instant>,
		press:    Option<Instant>,
	},
}

/// Answers "did the user switch to this app on purpose, and how?" for an
/// action between the user's app and the `target`, whose own focus grabs are
/// not the user's doing. It sees every reading of the switch sampler, which
/// no AX probe blocks, so a whole ⌘-Tab or launcher pick between two of the
/// observer's polls is still seen when it happened. Clicks are timed from the
/// HID state, or by their delivery when the HID counters skipped them.
struct UserSwitchWatch {
	user:      ProcessSerialNumber,
	target:    ProcessSerialNumber,
	buttons:   [u32; 6],
	click:     Option<Instant>,
	placement: ClickPlacement,
	chord:     Option<Instant>,
	/// The other process last seen holding the keyboard, and when.
	panel:     Option<(ProcessSerialNumber, Instant)>,
	/// The one seen before it: Spotlight's panel, once the app picked from it
	/// takes the keyboard a moment before `WindowServer` lists it in front.
	before:    Option<(ProcessSerialNumber, Instant)>,
	/// When a click placed in the user's own app was last seen, until a
	/// change of their key window uses it ([`Self::take_own_click`]).
	own_click: Option<Instant>,
}

impl UserSwitchWatch {
	/// Starts with the user's app in front at `now`; a click up to `lookback`
	/// earlier still counts.
	fn new(
		user: ProcessSerialNumber,
		target: ProcessSerialNumber,
		signals: SwitchSignals,
		now: Instant,
		lookback: Duration,
	) -> Self {
		let mut watch = Self {
			user,
			target,
			buttons: signals.buttons,
			click: signals
				.last_click
				.filter(|at| !signals.in_user_app && now.saturating_duration_since(*at) <= lookback),
			placement: if signals.in_user_app || signals.elsewhere {
				ClickPlacement::Settled
			} else {
				ClickPlacement::Pending {
					previous: None,
					press:    signals
						.last_click
						.filter(|at| now.saturating_duration_since(*at) <= lookback),
				}
			},
			chord: None,
			panel: None,
			before: None,
			own_click: signals
				.last_click
				.filter(|at| signals.in_user_app && now.saturating_duration_since(*at) <= lookback),
		};
		watch.observe_held(signals, user, now);
		watch
	}

	fn observe(&mut self, signals: SwitchSignals, front: ProcessSerialNumber, now: Instant) {
		if signals.buttons != self.buttons {
			// A press, not its release, is the click: the sampler can see the two
			// on separate readings.
			let pressed = PRESS_COUNTERS
				.into_iter()
				.any(|i| signals.buttons[i] != self.buttons[i]);
			self.buttons = signals.buttons;
			// A click in the user's own app, menus included, picks no app: the
			// target activating itself right after is still sent back.
			let pending = self.placement;
			self.placement = ClickPlacement::Settled;
			if signals.in_user_app {
				if pressed {
					self.own_click = Some(signals.last_click.unwrap_or(now));
				} else {
					// The release came with its press's placement.
					self.settle_in_user_app(pending);
				}
			} else {
				self.placement = match pending {
					_ if signals.elsewhere => ClickPlacement::Settled,
					// A release while its press still waits for placement is part
					// of that click.
					ClickPlacement::Pending { previous, press } if !pressed => {
						ClickPlacement::Pending { previous, press }
					},
					_ => ClickPlacement::Pending {
						previous: self.click,
						press:    pressed.then(|| signals.last_click.unwrap_or(now)),
					},
				};
				self.click = Some(signals.last_click.unwrap_or(now));
			}
		} else if signals.in_user_app {
			// Placed in the user's app after a reading had counted it.
			let pending = self.placement;
			self.placement = ClickPlacement::Settled;
			self.settle_in_user_app(pending);
		} else if signals.elsewhere {
			// Placed outside it: no later placement takes it back.
			self.placement = ClickPlacement::Settled;
		}
		self.observe_held(signals, front, now);
	}

	/// Takes back the click `pending` counted outside the user's app, now
	/// placed in it: the click before it counts again, and its press is the
	/// user's own-app click.
	const fn settle_in_user_app(&mut self, pending: ClickPlacement) {
		if let ClickPlacement::Pending { previous, press } = pending {
			self.click = previous;
			if press.is_some() {
				self.own_click = press;
			}
		}
	}

	/// Whether a click in the user's own app, seen up to
	/// [`USER_SWITCH_WINDOW`] before `now`, may have picked another of their
	/// windows.
	fn own_click_since(&self, now: Instant) -> bool {
		self
			.own_click
			.is_some_and(|at| now.saturating_duration_since(at) <= USER_SWITCH_WINDOW)
	}

	/// [`Self::own_click_since`], using the click up: one click explains one
	/// change of the user's key window; a later change, such as a window opened
	/// from the keyboard, is the user's switch.
	fn take_own_click(&mut self, now: Instant) -> bool {
		self
			.own_click
			.take()
			.is_some_and(|at| now.saturating_duration_since(at) <= USER_SWITCH_WINDOW)
	}

	fn observe_held(&mut self, signals: SwitchSignals, front: ProcessSerialNumber, now: Instant) {
		if signals.chord {
			self.chord = Some(now);
		}
		// The keyboard in a process other than the front app and the action's
		// two apps: a panel such as Spotlight's or a launcher's, which takes the
		// keyboard while the user's app stays in front.
		if let Some(focus) = signals.key_focus
			&& focus != front
			&& focus != self.user
			&& focus != self.target
		{
			if self.panel.is_some_and(|(psn, _)| psn != focus) {
				self.before = self.panel;
			}
			self.panel = Some((focus, now));
		}
	}

	/// The latest switch that picked `front`, which came forward at `came`: a
	/// click from [`USER_SWITCH_WINDOW`] before on, which may be on `front`
	/// itself, or a ⌘/⌃ chord or panel in that window up to `came`. A ⌃ or ⌘
	/// key once `front` is in front is typing there, not a switch to it. A
	/// process that had the keyboard just before coming forward is that app
	/// taking focus a moment before `WindowServer` lists it in front, not a
	/// panel it was picked from.
	fn picked(&self, came: Instant, front: ProcessSerialNumber) -> Option<UserSwitch> {
		let start = came.checked_sub(USER_SWITCH_WINDOW);
		let end = came + SWITCH_SAMPLE;
		let after_start = |at: &Instant| start.is_none_or(|start| *at >= start);
		let before_came = |at: &Instant| after_start(at) && *at <= end;
		let panel = [self.panel, self.before]
			.into_iter()
			.flatten()
			.filter(|(psn, at)| *psn != front && before_came(at))
			.map(|(_, at)| at)
			.max();
		[
			(self.click.filter(after_start), UserSwitch::Click),
			(self.chord.filter(before_came), UserSwitch::Chord),
			(panel, UserSwitch::Panel),
		]
		.into_iter()
		.filter_map(|(at, how)| at.map(|at| (at, how)))
		.max_by_key(|(at, _)| *at)
		.map(|(_, how)| how)
	}
}

#[derive(Debug, PartialEq, Eq)]
enum FocusDecision {
	Observe,
	Restore,
	Disarm,
}

/// Once the user changes the front app/window, later target activations cannot
/// resurrect this action's old focus claim.
struct BackgroundFocusLease {
	previous:    ProcessSerialNumber,
	target:      ProcessSerialNumber,
	/// The user's key window; `None` when the front app showed no window. A
	/// click of theirs in their app that picks another of its windows makes
	/// that one the key window kept here.
	key:         Option<u32>,
	user:        UserSwitchWatch,
	/// When the action started, its first act on the target.
	started:     Instant,
	/// The app in front, when it came forward, and whether that came within
	/// [`ACTION_REFLEX`] of one of the action's acts on its target.
	front_since: Option<(ProcessSerialNumber, Instant, bool)>,
	disarmed:    bool,
	/// The user came to the target ([`TargetVisit`]).
	visited:     bool,
}

impl BackgroundFocusLease {
	fn new(
		previous: ProcessSerialNumber,
		target: ProcessSerialNumber,
		key: Option<u32>,
		signals: SwitchSignals,
		now: Instant,
	) -> Self {
		let user = UserSwitchWatch::new(previous, target, signals, now, USER_SWITCH_WINDOW);
		Self {
			previous,
			target,
			key,
			user,
			started: now,
			front_since: None,
			disarmed: false,
			visited: false,
		}
	}

	/// When `front` came forward, first seen at `now`, and whether it came
	/// within [`ACTION_REFLEX`] of the action's latest act on its target: what
	/// makes an app other than the target the action's doing.
	fn came_forward(
		&mut self,
		front: ProcessSerialNumber,
		signals: SwitchSignals,
		now: Instant,
	) -> (Instant, bool) {
		match self.front_since {
			Some((psn, came, caused)) if psn == front => (came, caused),
			_ => {
				let sent = signals
					.last_send
					.map_or(self.started, |at| at.max(self.started));
				let caused = now.saturating_duration_since(sent) <= ACTION_REFLEX;
				self.front_since = Some((front, now, caused));
				(now, caused)
			},
		}
	}

	fn observe(
		&mut self,
		front: ProcessSerialNumber,
		key: Option<u32>,
		signals: SwitchSignals,
		now: Instant,
	) -> FocusDecision {
		self.observe_read(front, key, now, signals, now)
	}

	/// [`Self::observe`] with the user's `key` window read from `asked` on: a
	/// click of theirs that may have picked it is aged from then, since that
	/// read can block, while `signals` and `now` come after it.
	fn observe_read(
		&mut self,
		front: ProcessSerialNumber,
		key: Option<u32>,
		asked: Instant,
		signals: SwitchSignals,
		now: Instant,
	) -> FocusDecision {
		self.user.observe(signals, front, now);
		let (came, caused) = self.came_forward(front, signals, now);
		// The target coming forward with no switch of the user's just before is
		// the target activating itself, however long after the action's last
		// act, even while the user kept typing. Another app is the action's
		// doing only when it came right after one of the action's acts on its
		// target, as `TextEdit` does after Finder's ⌘O; any other app coming
		// forward is the user's (a slow launch, a Space swipe, an ⌥ or F-key
		// switcher) or unrelated, and the guard stands down. The switch sampler
		// sees every app as it comes forward, however long the observer's AX
		// probes block it.
		let action_brought =
			(front == self.target || caused) && self.user.picked(came, front).is_none();
		// A click in the user's own app that picked another of its windows
		// keeps them in their app: that window is the one the lease keeps.
		if !self.disarmed
			&& front == self.previous
			&& key.is_some_and(|key| Some(key) != self.key)
			&& self.user.take_own_click(asked)
		{
			self.key = key;
		}
		if self.disarmed
			|| (front == self.previous && key.is_some_and(|key| Some(key) != self.key))
			|| (front != self.previous && !action_brought)
		{
			// The target in front now is the user's: they acted there, or the
			// lease no longer sends it back.
			self.visited |= front == self.target;
			self.disarmed = true;
			return FocusDecision::Disarm;
		}
		if front == self.previous {
			FocusDecision::Observe
		} else {
			FocusDecision::Restore
		}
	}

	/// Whether an app the action brought forward is in front at the end of the
	/// action without the user having switched to it: it came back after a
	/// hand-back, or macOS refused every hand-back while the user typed.
	fn left_in_front(
		&mut self,
		front: ProcessSerialNumber,
		signals: SwitchSignals,
		now: Instant,
	) -> bool {
		front != self.previous && self.observe(front, None, signals, now) == FocusDecision::Restore
	}
}

/// Whether the pointer is over a surface of `pid`, hit-tested the way a click
/// there lands: a menu, the menu bar or a Dock tile over the target's window
/// is not the target, while the pointer sprite and transparent overlays that
/// let clicks through do not count.
fn pointer_over(pid: pid_t) -> bool {
	let Some(source) = CGEventSource::new(CGEventSourceStateID::HIDSystemState) else {
		return false;
	};
	let Some(event) = CGEvent::new(Some(&source)) else {
		return false;
	};
	let point = CGEvent::location(Some(&event));
	ax::point_owner(point.x, point.y).is_some_and(|(owner, _)| owner.pid == pid)
}

/// Whether the user has come to the background target since its guard
/// began: the target came forward right after a click, chord or panel of
/// theirs, or was in front after the guard stood down. A hand-back macOS
/// refuses for typing is none. Later steps of the input must stop then, even
/// once the user has left the target again.
#[derive(Clone, Copy)]
pub(super) struct TargetVisit<'a>(&'a AtomicBool);

static NO_VISIT: AtomicBool = AtomicBool::new(false);

impl TargetVisit<'_> {
	/// For input into the application already in front, which no guard
	/// watches.
	pub(super) fn none() -> TargetVisit<'static> {
		TargetVisit(&NO_VISIT)
	}

	pub(super) fn happened(self) -> bool {
		self.0.load(Ordering::Acquire)
	}
}

/// [`with_background_watch`] for an action that has no later steps to stop.
pub(super) fn with_background_guard<T>(
	pid: pid_t,
	action: impl FnOnce() -> CoreResult<T>,
) -> CoreResult<T> {
	with_background_watch(pid, |_| action())
}

/// Contains asynchronous self-activation during background input and its
/// bounded post-action settle, without a process-lived observer or run loop.
/// The target, whenever it comes forward without the user picking it, and a
/// third app the action brings forward (Finder's ⌘O opening a document in
/// `TextEdit`) within [`ACTION_REFLEX`] of one of the action's acts on the
/// target, are sent back behind the original front app. A changed prior key
/// window that no click of the user's in their app just picked, an app coming
/// forward right after a click elsewhere, a ⌘/⌃ chord or a Spotlight-style
/// panel, or a third app coming forward later permanently disarms the lease;
/// typing does not, even where macOS
/// refuses a hand-back because of it. `action` gets the [`TargetVisit`] the
/// guard records, which keeps being watched after the lease disarms.
pub(super) fn with_background_watch<T>(
	pid: pid_t,
	action: impl FnOnce(TargetVisit<'_>) -> CoreResult<T>,
) -> CoreResult<T> {
	let action = |visit: TargetVisit<'_>| reporting_partial(|| action(visit));
	control::check()?;
	let spi = FOREGROUND.as_ref().ok_or_else(|| {
		DesktopError::background_unavailable(
			"the focus-restoration SPI is unavailable, so background input could not keep the user's \
			 focus; nothing was sent",
		)
	})?;
	let previous = front_process(spi.get_front).ok_or_else(|| {
		DesktopError::background_unavailable(
			"cannot establish the current front process before background input; nothing was sent",
		)
	})?;
	if previous.pid == Some(pid) {
		return action(TargetVisit::none());
	}
	let target = process_psn(spi.psn, pid, 0).ok_or_else(|| {
		DesktopError::background_unavailable(
			"cannot resolve the background target process; nothing was sent",
		)
	})?;
	let previous_key = restoration_key_in_front(
		previous,
		|| previous.pid.and_then(restoration_key),
		|| front_process(spi.get_front),
	)?;
	// The tap of the session this input belongs to places each click as it
	// delivers it, and a click it has not delivered counts as outside the
	// user's app. Without one that sees input, as when Input Monitoring is
	// off for the app that launched omp, a click just before the action is
	// placed before the guard starts, and later ones on the placer's thread.
	let clicks = control::intervention::clicks();
	let placer = ClickPlacer::new(previous.pid);
	let placement = match (clicks.as_deref(), previous.pid) {
		(Some(clicks), Some(user)) if permission::listen_events() => {
			Placement::Tap(clicks, Apps::new(user, pid))
		},
		_ => {
			placer.place();
			Placement::HitTest(&placer)
		},
	};
	// The stacking the action must leave as it found it, read before anything
	// is sent.
	let order = previous
		.pid
		.zip(capture::stacked_windows())
		.and_then(|(user, stack)| window_order::EntryOrder::new(pid, user, previous_key, &stack));
	let now = Instant::now();
	let lease = Mutex::new(BackgroundFocusLease::new(
		previous.psn,
		target,
		previous_key,
		SwitchSignals::read(spi, now, placement),
		now,
	));
	// Sends the user's keys back to their app while the target holds the
	// keyboard uninvited, until the guard below has put their app back.
	let _reroute = previous.pid.and_then(|user| KeyReroute::arm(user, pid));
	let stopped = AtomicBool::new(false);
	let visited = AtomicBool::new(false);
	let start_failed = |error: std::io::Error| {
		DesktopError::background_unavailable(format!(
			"could not start the background focus guard: {error}; nothing was sent"
		))
	};
	thread::scope(|scope| {
		let visit = &visited;
		let lease = &lease;
		let desktop = WindowServerDesktop {
			spi,
			previous,
			key: previous_key,
			placement,
			stopped: &stopped,
			order: RefCell::new(order),
			raises: Cell::new(0),
		};
		let observer = thread::Builder::new()
			.name("desktop-focus-lease".to_string())
			.spawn_scoped(scope, move || guard_focus(lease, &desktop, visit))
			.map_err(start_failed)?;
		struct StopObserver<'a> {
			stopped: &'a AtomicBool,
			thread:  thread::Thread,
		}
		impl Drop for StopObserver<'_> {
			fn drop(&mut self) {
				self.stopped.store(true, Ordering::Release);
				self.thread.unpark();
			}
		}
		let stop = StopObserver { stopped: &stopped, thread: observer.thread().clone() };
		// Shows the lease every front app and switch as it happens, apart from
		// the observer, whose AX probes can block it for up to half a second,
		// until the action ends.
		let stopped = &stopped;
		thread::Builder::new()
			.name("desktop-switch-sampler".to_string())
			.spawn_scoped(scope, move || {
				while !stopped.load(Ordering::Acquire) {
					let now = Instant::now();
					if let Some(front) = front_process(spi.get_front) {
						// The placement taken after the front app: one that has
						// arrived meanwhile is used already.
						let signals = SwitchSignals::read(spi, now, placement);
						sample_switches(lease, front.psn, signals, now, visit);
					}
					thread::sleep(SWITCH_SAMPLE);
				}
			})
			.map_err(start_failed)?;
		// Places each click for the readings, apart from the sampler, which
		// its AX hit-test must never hold up.
		if let Placement::HitTest(placer) = placement {
			thread::Builder::new()
				.name("desktop-click-placer".to_string())
				.spawn_scoped(scope, move || {
					while !stopped.load(Ordering::Acquire) {
						placer.place();
						thread::sleep(SWITCH_SAMPLE);
					}
				})
				.map_err(start_failed)?;
		}
		let result = run_then_settle(
			|| action(TargetVisit(&visited)),
			|| {
				// AX can bring an app forward as the step returns. A disarmed
				// lease can't send it back, so there is nothing to wait for.
				note_send();
				(!lease.lock().disarmed).then_some(BACKGROUND_SETTLE)
			},
		);
		drop(stop);
		let cleanup = observer.join().unwrap_or_else(|_| {
			Err(DesktopError::input_failed("background focus guard terminated unexpectedly"))
		});
		after_cleanup(result, cleanup)
	})
}

/// What the background guard's observer reads from `WindowServer` and asks of
/// it.
trait GuardedDesktop {
	/// The front process; `None` when `WindowServer` cannot tell.
	fn front(&self) -> Option<ProcessSerialNumber>;
	/// The user's app's key window, read while that app is in front.
	fn user_key(&self) -> Option<u32>;
	fn now(&self) -> Instant;
	fn signals(&self, now: Instant) -> SwitchSignals;
	/// [`control::uptime_ns`].
	fn event_clock(&self) -> u64;
	/// Puts the user's app back in front unless they pressed a key or clicked
	/// after `since` ([`set_front_unless_user_acted`]).
	fn hand_back(&self, since: u64) -> CoreResult<FrontRequest>;
	/// Makes `key` the user's key window again unless they pressed a key or
	/// clicked after `since` ([`make_window_key_unless_user_acted`]). Their
	/// app's hand-back (`kCPSNoWindows`) leaves it with no key window, which
	/// nothing outside the app can see, so this always sends the make-key
	/// records when it is not refused.
	fn restore_key(&self, key: u32, since: u64) -> CoreResult<FrontRequest>;
	/// The name and pid of the app `psn`, for an error message.
	fn describe(&self, psn: ProcessSerialNumber) -> String;
	/// Whether the action and its settle are over.
	fn stopped(&self) -> bool;
	/// Waits one poll, or until the action ends.
	fn wait(&self);
	/// Whether the user's key window covered the target when the action
	/// began, so there is a stacking to keep.
	fn has_order(&self) -> bool;
	/// Raises again the user's key window when it covered the target as the
	/// action began and the target now covers it ([`window_order::keep`]),
	/// asking `still_kept` again right before the raise; on the `last` pass, an
	/// error names it if it stayed behind.
	fn keep_order(&self, last: bool, still_kept: &dyn Fn() -> bool) -> CoreResult<()>;
}

struct WindowServerDesktop<'a> {
	spi:       &'a ForegroundSpi,
	/// The user's app.
	previous:  FrontProcess,
	/// Its key window; `None` when it showed no window.
	key:       Option<u32>,
	placement: Placement<'a>,
	stopped:   &'a AtomicBool,
	/// The stacking at entry; `None` when nothing covered the target.
	order:     RefCell<Option<window_order::EntryOrder>>,
	raises:    Cell<u8>,
}

impl GuardedDesktop for WindowServerDesktop<'_> {
	fn front(&self) -> Option<ProcessSerialNumber> {
		front_process(self.spi.get_front).map(|front| front.psn)
	}

	fn user_key(&self) -> Option<u32> {
		self.previous.pid.and_then(ax::key_window_id)
	}

	fn now(&self) -> Instant {
		Instant::now()
	}

	fn signals(&self, now: Instant) -> SwitchSignals {
		SwitchSignals::read(self.spi, now, self.placement)
	}

	fn event_clock(&self) -> u64 {
		control::uptime_ns()
	}

	fn hand_back(&self, since: u64) -> CoreResult<FrontRequest> {
		set_front_unless_user_acted(self.spi, self.previous.psn, self.key.unwrap_or(0), since)
	}

	fn restore_key(&self, key: u32, since: u64) -> CoreResult<FrontRequest> {
		make_window_key_unless_user_acted(self.spi, self.previous.psn, key, since)
	}

	fn describe(&self, psn: ProcessSerialNumber) -> String {
		app_label(psn_pid(&psn))
	}

	fn stopped(&self) -> bool {
		self.stopped.load(Ordering::Acquire)
	}

	fn wait(&self) {
		thread::park_timeout(ACTIVATION_POLL);
	}

	fn has_order(&self) -> bool {
		self.order.borrow().is_some()
	}

	fn keep_order(&self, last: bool, still_kept: &dyn Fn() -> bool) -> CoreResult<()> {
		let mut order = self.order.borrow_mut();
		let Some(order) = order.as_mut() else {
			return Ok(());
		};
		let mut tries = self.raises.get();
		let kept = keep_key_window(order, &mut tries, last, still_kept);
		self.raises.set(tries);
		kept
	}
}

/// One pass of [`window_order::keep`] on the desktop: the user's key window is
/// raised through accessibility, and a failure on the `last` pass names it.
fn keep_key_window(
	order: &mut window_order::EntryOrder,
	tries: &mut u8,
	last: bool,
	still_kept: &dyn Fn() -> bool,
) -> CoreResult<()> {
	window_order::keep(
		order,
		tries,
		capture::stacked_down_to,
		still_kept,
		|window| match ax::window_by_id(window.pid, window.id) {
			Ok(found) => window_order::Found::Window(found),
			Err(error) if error.code == ErrorCode::WindowNotFound => window_order::Found::Unraisable,
			Err(_) => window_order::Found::Failed,
		},
		// The user's own app, which just answered the lookup, says which of its
		// windows is key; a panel the stacking leaves out counts too. Only its
		// focused window counts: the main window `key_window_id` falls back to
		// can be the one behind that panel, so an unreadable focus raises
		// nothing.
		|window| ax::focused_window_id(window.pid),
		|found| {
			// A failure shows in a later reading.
			let _ = ax::raise(&found);
		},
		|| thread::sleep(window_order::SHOW_WAIT),
		last,
	)
	.map_err(|window| {
		DesktopError::input_failed(format!(
			"the user's window {} of {} covered the target when the action began, and the target is \
			 still in front of it after raising it again; the input was sent to the target",
			window.id,
			app_label(Some(window.pid)),
		))
	})
}

/// One switch-sampler reading of the front app: the lease sees every app as
/// it comes forward and every user switch as it happens, however long the
/// observer's AX probes block it, and `visit` records whether the user came
/// to the target. Only the observer sends apps back.
fn sample_switches(
	lease: &Mutex<BackgroundFocusLease>,
	front: ProcessSerialNumber,
	signals: SwitchSignals,
	now: Instant,
	visit: &AtomicBool,
) {
	let mut lease = lease.lock();
	lease.observe(front, None, signals, now);
	visit.store(lease.visited, Ordering::Release);
}

/// The guard's observer: polls the front process until the action and its
/// settle end, sending an app the action brought forward back behind the
/// user's app while the lease is armed, and publishing in `visit` whether the
/// user came to the target.
fn guard_focus(
	lease: &Mutex<BackgroundFocusLease>,
	desktop: &impl GuardedDesktop,
	visit: &AtomicBool,
) -> CoreResult<()> {
	let (previous, entry_key) = {
		let lease = lease.lock();
		(lease.previous, lease.key)
	};
	let observe = |front, key| {
		let now = desktop.now();
		let signals = desktop.signals(now);
		lease.lock().observe(front, key, signals, now)
	};
	// The make-key records carry a front request for the user's app, made
	// conditional like the hand-back's and asked only while their app is
	// still in front, so a switch of theirs that races it wins.
	let restore = |key| {
		request_after_check(
			|| desktop.event_clock(),
			|| desktop.front() == Some(previous),
			|since| desktop.restore_key(key, since),
		)
		.map(|request| request == Some(FrontRequest::Done))
	};
	// A key window still to put back after `WindowServer` refused it.
	let mut owed = None;
	loop {
		// Once disarmed, nothing is sent back any more, but the lease keeps
		// watching for the user coming to the target.
		let disarmed = lease.lock().disarmed;
		match desktop.front() {
			None if disarmed => {},
			None => {
				return Err(DesktopError::input_failed(
					"lost the front process during background input",
				));
			},
			Some(front) => {
				// The user's key window read can block, so a click of theirs is
				// aged from when it began; the signals and the poll's time come
				// after it, never older than what the sampler already fed the
				// lease.
				let asked = desktop.now();
				let key = if !disarmed && front == previous {
					desktop.user_key()
				} else {
					None
				};
				let now = desktop.now();
				let signals = desktop.signals(now);
				if lease.lock().observe_read(front, key, asked, signals, now) == FocusDecision::Restore
				{
					// Re-check immediately before changing focus: an AX probe may
					// have raced a newer application or user switch.
					// `WindowServer` then refuses the hand-back if the user
					// pressed a key or clicked after the re-check began. The
					// refusal does not say which, and typing picks no app, so the
					// guard asks again on its next poll; there a click, ⌘/⌃ chord
					// or panel that chose the app disarms the lease instead.
					let handed_back = request_after_check(
						|| desktop.event_clock(),
						|| {
							desktop.front() == Some(front)
								&& observe(front, None) == FocusDecision::Restore
						},
						|since| desktop.hand_back(since),
					)?;
					// A hand-back puts the user's key window back too. After a click
					// in their app it is the one their app reports now that it is in
					// front again: that click may have picked another of its
					// windows, which is then the one the lease keeps. That read can
					// block, so the window is put back only while the lease is still
					// armed, and the click is used up only then. Otherwise the
					// re-check observed instead (a disarm it recorded stops the
					// hand-backs from the next poll), or `WindowServer` refused.
					if handed_back == Some(FrontRequest::Done) {
						let (kept, own_click) = {
							let lease = lease.lock();
							(lease.key, lease.user.own_click_since(desktop.now()))
						};
						let fresh = if own_click { desktop.user_key() } else { None };
						if (!own_click || !lease.lock().disarmed)
							&& let Some(key) = fresh.or(kept)
						{
							owed = (!restore(key)?).then_some(key);
							if owed.is_none() {
								let mut lease = lease.lock();
								lease.key = Some(key);
								if own_click {
									lease.user.own_click = None;
								}
							}
						}
					}
				} else if let Some(key) = owed
					&& front == previous
				{
					// A refused key window is asked for again while the user's app
					// stays in front and the lease armed. Typing refuses it only
					// for that instant; a click in their app picked a window,
					// which is then key, and a switch away has disarmed the lease.
					let chose = {
						let lease = lease.lock();
						lease.disarmed
							|| lease.key != Some(key)
							|| lease.user.own_click_since(desktop.now())
					};
					owed = if chose {
						None
					} else {
						(!restore(key)?).then_some(key)
					};
				}
			},
		}
		visit.store(lease.lock().visited, Ordering::Release);
		// The user's key window goes back in front of a target the action
		// ordered over it while their app is in front and they have neither
		// switched, come to the target, nor picked another of their windows (a
		// click in their app the lease kept). After looking the window up,
		// `keep_order` asks their app which window is key, asks again and
		// reads the stacking again, so a switch of theirs meanwhile is
		// honoured, one within their app included, which this thread cannot
		// see while the lookup blocks it; one made during that last stacking
		// read (about 0.15 ms on a VM) or before `AXRaise` reaches their app
		// still sees one raise of their key window, which the next poll then
		// leaves alone. Once a poll is enough: checking every millisecond
		// showed the target for 19 ms rather than 28 (median, on a VM) at four
		// times the window-list reads.
		let keeps_order = || {
			let armed = {
				let lease = lease.lock();
				!lease.disarmed && !lease.visited && lease.key == entry_key
			};
			armed && desktop.front() == Some(previous)
		};
		let stopped = desktop.stopped();
		if desktop.has_order() && keeps_order() {
			desktop.keep_order(stopped, &keeps_order)?;
		}
		if stopped {
			let now = desktop.now();
			let signals = desktop.signals(now);
			let left = desktop
				.front()
				.filter(|front| lease.lock().left_in_front(*front, signals, now));
			if let Some(front) = left {
				return Err(DesktopError::input_failed(format!(
					"{} came forward during the background action and is still in front of {}: it came \
					 back after focus restoration or macOS refused to send it back while the user \
					 typed; input may already have landed there; inspect the desktop before sending \
					 more",
					desktop.describe(front),
					desktop.describe(previous),
				)));
			}
			return Ok(());
		}
		desktop.wait();
	}
}

/// Runs a guarded action, then the settle during which the guard still sends
/// back an app the action brought forward, or takeover still holds the front
/// for its input. The settle follows a failed action too: an AX action can
/// report an error and still activate its app, as `AXOpen` on a file in
/// Chrome's Open panel fails with -25205 within 20 ms and Chrome comes to the
/// front some 20 ms later. A cancel during the settle leaves the action's
/// result as it was ([`control::settle`]).
fn run_then_settle<T>(
	action: impl FnOnce() -> CoreResult<T>,
	settle: impl FnOnce() -> Option<Duration>,
) -> CoreResult<T> {
	let result = action();
	if let Some(delay) = settle() {
		control::settle(delay);
	}
	result
}

fn set_front(spi: &ForegroundSpi, psn: ProcessSerialNumber, wid: u32) -> CoreResult<()> {
	control::check()?;
	// SAFETY: The PSN was resolved from WindowServer. kCPSNoWindows changes
	// only the front process; no activate-all-windows fallback is permitted.
	if unsafe { (spi.set_front)(&psn, wid, CPS_NO_WINDOWS) } != 0 {
		return Err(DesktopError::input_failed(
			"WindowServer rejected front-process restoration/activation",
		));
	}
	Ok(())
}

/// The app the user had in front when [`front_app`] read it.
#[derive(Clone, Copy)]
pub(in super::super) struct FrontApp {
	psn:     ProcessSerialNumber,
	read_at: Instant,
}

/// The app `WindowServer` has in front now; `None` without the focus SPI.
/// Starts the [`PickLog`] watching what the user does from now on.
pub(in super::super) fn front_app() -> Option<FrontApp> {
	let spi = FOREGROUND.as_ref()?;
	let read_at = Instant::now();
	let picks = Picks::read(spi);
	let psn = picks.front?;
	watch_picks(spi, picks, read_at);
	Some(FrontApp { psn, read_at })
}

impl FrontApp {
	/// Extend only an unbroken watch, before the blocking worker is queued.
	pub(in super::super) fn extend_pick_watch(&self, deadline: Instant) {
		PICK_LOG
			.lock()
			.extend(self.read_at, Instant::now(), deadline);
	}

	/// Until `deadline`, puts this app back in front without raising its
	/// windows each time the app that took the front from it takes it again,
	/// as [`FrontHold`] decides, and returns how many times it did. Typing does
	/// not end it. Holds nothing once the [`PickLog`] has not watched without a
	/// break since the read (from [`PICK_WATCH`] after the latest read): a pick
	/// the user made in the gap would go unseen. Owns desktop input/focus
	/// control only while it asks for the front back, and is busy then if
	/// another operation owns it.
	pub(in super::super) fn keep_in_front(&self, deadline: Instant) -> CoreResult<u32> {
		let spi = FOREGROUND.as_ref().ok_or_else(|| {
			DesktopError::background_unavailable("the front-process SPI is unavailable")
		})?;
		let Some(before) = PICK_LOG.lock().since(self.read_at, Instant::now()) else {
			return Ok(0);
		};
		let mut hold = FrontHold::new(self.psn, before);
		let desktop = WindowServerHold { spi, user: self.psn, read_at: self.read_at, deadline };
		hold_front(&mut hold, &desktop)
	}
}

/// One reading of what can show the user picking an app.
#[derive(Clone, Copy)]
struct Picks {
	/// The modifier keys held (`CGEventFlags`).
	flags:     u64,
	front:     Option<ProcessSerialNumber>,
	/// The process holding the keyboard.
	key_focus: Option<ProcessSerialNumber>,
}

impl Picks {
	fn read(spi: &ForegroundSpi) -> Self {
		Self {
			// SAFETY: HIDSystemState is defined by CGEventSource.h; a read-only
			// query.
			flags:     unsafe { CGEventSourceFlagsState(HID_SYSTEM_STATE) },
			front:     front_process(spi.get_front).map(|front| front.psn),
			key_focus: spi.get_key_focus.and_then(|get_key_focus| {
				let mut psn = ProcessSerialNumber::default();
				let mut status = 0u8;
				// SAFETY: Both out-pointers are writable for the synchronous call,
				// which writes the 8-byte PSN and one status byte.
				(unsafe { get_key_focus(&mut psn, &mut status) } == 0).then_some(psn)
			}),
		}
	}

	/// A process other than the front app holding the keyboard: a launcher's
	/// or Spotlight's panel, or an app taking the keyboard a moment before
	/// `WindowServer` lists it in front.
	fn panel(self) -> Option<ProcessSerialNumber> {
		self.key_focus.filter(|focus| Some(*focus) != self.front)
	}
}

/// What the user did that can pick an app, sampled every [`SWITCH_SAMPLE`]
/// from each [`front_app`] read until [`PICK_WATCH`] after the latest one, so
/// a hold that starts later still sees a ⌘-Tab or launcher pick made before
/// it. Each signal keeps when it was last seen.
struct PickLog {
	/// When the running sampler started, so its watch has had no break since.
	watch_from:  Option<Instant>,
	watch_until: Option<Instant>,
	/// Latest completed reading; a requested deadline is not evidence of
	/// progress.
	sampled_at:  Option<Instant>,
	sampling:    bool,
	/// A ⌘ or ⌃ key held.
	chord:       Option<Instant>,
	/// ⌥ held.
	option:      Option<Instant>,
	/// The processes last seen holding the keyboard while not in front (see
	/// [`Picks::panel`]), latest first.
	panels:      [Option<(ProcessSerialNumber, Instant)>; 2],
}

static PICK_LOG: Mutex<PickLog> = Mutex::new(PickLog {
	watch_from:  None,
	watch_until: None,
	sampled_at:  None,
	sampling:    false,
	chord:       None,
	option:      None,
	panels:      [None; 2],
});

impl PickLog {
	fn record(&mut self, picks: Picks, now: Instant) {
		// Progress and each signal are monotonic even when concurrent reads
		// finish out of order. Older positive evidence must not be discarded.
		if self
			.sampled_at
			.is_some_and(|last| now.saturating_duration_since(last) > SWITCH_SAMPLE * 2)
		{
			self.watch_from = Some(now);
		}
		self.sampled_at = self.sampled_at.max(Some(now));
		if picks.flags & SWITCH_MODIFIERS != 0 {
			self.chord = self.chord.max(Some(now));
		}
		if picks.flags & OPTION_MODIFIER != 0 {
			self.option = self.option.max(Some(now));
		}
		if let Some(panel) = picks.panel() {
			let mut panels = [self.panels[0], self.panels[1], Some((panel, now))];
			panels.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.map(|(_, at)| at)));
			self.panels[0] = panels[0];
			self.panels[1] = panels
				.into_iter()
				.flatten()
				.find(|(psn, _)| self.panels[0].is_none_or(|(first, _)| first != *psn));
		}
	}

	/// What was seen from `at` on; `None` unless the log has watched without a
	/// break from `at` to `now`.
	fn since(&self, at: Instant, now: Instant) -> Option<PickEvidence> {
		let watched = self.watch_from.is_some_and(|from| from <= at)
			&& self.watch_until.is_some_and(|until| until >= now)
			&& self
				.sampled_at
				.is_some_and(|last| now.saturating_duration_since(last) <= SWITCH_SAMPLE * 2);
		if !watched {
			return None;
		}
		let seen = |when: Option<Instant>| when.filter(|when| *when >= at);
		Some(PickEvidence {
			chord:  seen(self.chord),
			option: seen(self.option).is_some(),
			panels: self
				.panels
				.map(|panel| panel.filter(|(_, when)| *when >= at).map(|(psn, _)| psn)),
		})
	}

	fn extend(&mut self, at: Instant, now: Instant, deadline: Instant) {
		if self.since(at, now).is_some() {
			self.watch_until = Some(
				self
					.watch_until
					.map_or(deadline, |until| until.max(deadline)),
			);
		}
	}

	/// The sampler could not start: what follows the latest read goes unseen,
	/// so the watch vouches for nothing ([`Self::since`]).
	const fn lose_sampler(&mut self) {
		self.sampling = false;
		self.watch_from = None;
	}
}

/// Records `picks`, read at `now`, and keeps the [`PickLog`] sampling until
/// [`PICK_WATCH`] after it, starting its sampler unless one runs.
fn watch_picks(spi: &'static ForegroundSpi, picks: Picks, now: Instant) {
	let mut log = PICK_LOG.lock();
	log.record(picks, now);
	log.watch_until = Some(now + PICK_WATCH);
	if mem::replace(&mut log.sampling, true) {
		return;
	}
	log.watch_from = Some(now);
	drop(log);
	let sampler = thread::Builder::new()
		.name("desktop-pick-log".to_string())
		.spawn(move || {
			loop {
				thread::sleep(SWITCH_SAMPLE);
				let now = Instant::now();
				let picks = Picks::read(spi);
				let mut log = PICK_LOG.lock();
				log.record(picks, now);
				if log.watch_until.is_none_or(|until| now >= until) {
					log.sampling = false;
					return;
				}
			}
		});
	// Without a sampler nothing vouches for the time until the hold.
	if sampler.is_err() {
		PICK_LOG.lock().lose_sampler();
	}
}

/// What the [`PickLog`] saw between the read of the user's app and the start
/// of its hold.
#[derive(Clone, Copy, Default)]
struct PickEvidence {
	/// When a ⌘ or ⌃ key was last seen held.
	chord:  Option<Instant>,
	option: bool,
	panels: [Option<ProcessSerialNumber>; 2],
}

/// One reading during a hold.
#[derive(Clone, Copy)]
struct HoldInput {
	at:      Instant,
	/// A hardware mouse button went down or up since the user's app was read.
	clicked: bool,
	picks:   Picks,
	/// Fresh sampler evidence since the original read; absent after a watch gap.
	logged:  Option<PickEvidence>,
}

#[derive(Debug, PartialEq, Eq)]
enum HoldStep {
	Wait,
	HandBack,
	Stop,
}

/// Decides, reading by reading, whether the app that took the front from the
/// user's app goes back behind it. A click anywhere or a held ⌘/⌃ is the user
/// picking an app and ends the hold. Only the first app to take the front is
/// sent back, as Chrome takes it again to show a popup window; any other app
/// coming forward ends the hold. No app goes back, the first taker again
/// included, once ⌥ was held (a launcher may be opening) or another process
/// held the keyboard while not in front (a launcher's or Spotlight's panel the
/// user may have picked it from), nor when it comes forward within
/// [`USER_SWITCH_WINDOW`] of a ⌘/⌃ key held since the read, or was already in
/// front at the first reading after one (a ⌘-Tab done before the hold began,
/// however late its app is listed in front). Typing, Shift included, picks no
/// app.
struct FrontHold {
	user:   ProcessSerialNumber,
	taker:  Option<ProcessSerialNumber>,
	first:  bool,
	option: bool,
	/// When a ⌘ or ⌃ key was last seen held between the read and the hold.
	chord:  Option<Instant>,
	/// Processes other than the user's app seen holding the keyboard while not
	/// in front, since the read.
	panels: Vec<ProcessSerialNumber>,
}

impl FrontHold {
	fn new(user: ProcessSerialNumber, before: PickEvidence) -> Self {
		let mut hold = Self {
			user,
			taker: None,
			first: true,
			option: before.option,
			chord: before.chord,
			panels: Vec::new(),
		};
		for panel in before.panels.into_iter().flatten() {
			hold.note_panel(panel);
		}
		hold
	}

	fn note_panel(&mut self, panel: ProcessSerialNumber) {
		if panel != self.user && !self.panels.contains(&panel) {
			self.panels.push(panel);
		}
	}

	fn observe(&mut self, front: ProcessSerialNumber, input: &HoldInput) -> HoldStep {
		let Some(logged) = input.logged else {
			return HoldStep::Stop;
		};
		// Do not snapshot the log at hold creation: a worker can stall while a
		// complete modifier chord or launcher choice is sampled and released.
		if logged.chord > self.chord && !self.first {
			return HoldStep::Stop;
		}
		self.chord = self.chord.max(logged.chord);
		self.option |= logged.option;
		for panel in logged.panels.into_iter().flatten() {
			self.note_panel(panel);
		}
		let first = mem::replace(&mut self.first, false);
		self.option |= input.picks.flags & OPTION_MODIFIER != 0;
		if let Some(panel) = input.picks.panel() {
			self.note_panel(panel);
		}
		if input.clicked || input.picks.flags & SWITCH_MODIFIERS != 0 {
			return HoldStep::Stop;
		}
		if front == self.user {
			return HoldStep::Wait;
		}
		let switched = self.chord.is_some_and(|chord| {
			first || input.at.saturating_duration_since(chord) <= USER_SWITCH_WINDOW
		});
		// A process that held the keyboard before coming forward is that app
		// taking focus a moment early, not a panel it was picked from.
		let picked = self.panels.iter().any(|panel| *panel != front) || switched;
		if self.option || picked {
			return HoldStep::Stop;
		}
		match self.taker {
			Some(taker) if taker == front => HoldStep::HandBack,
			Some(_) => HoldStep::Stop,
			None => {
				self.taker = Some(front);
				HoldStep::HandBack
			},
		}
	}
}

/// What a hold reads from `WindowServer` and asks of it.
trait HoldDesktop {
	/// The front process; `None` when `WindowServer` cannot tell.
	fn front(&self) -> Option<ProcessSerialNumber>;
	fn input(&self) -> HoldInput;
	/// [`control::uptime_ns`].
	fn event_clock(&self) -> u64;
	/// Puts the user's app back in front unless they pressed a key or clicked
	/// after `since` ([`set_front_unless_user_acted`]).
	fn hand_back(&self, since: u64) -> CoreResult<FrontRequest>;
	/// Whether the hold's time is up.
	fn over(&self) -> bool;
	/// Waits one poll.
	fn wait(&self);
}

/// Runs `hold` until it stops or its time is up; returns how many times it
/// put the user's app back. It owns desktop input/focus control only around
/// each request, so a computer task can start while it waits; one running
/// then makes the request busy.
fn hold_front(hold: &mut FrontHold, desktop: &impl HoldDesktop) -> CoreResult<u32> {
	let mut handed_back = 0;
	while !desktop.over() {
		if let Some(front) = desktop.front() {
			match hold.observe(front, &desktop.input()) {
				HoldStep::Wait => {},
				HoldStep::Stop => break,
				HoldStep::HandBack => {
					let _owner = control::own_focus()?;
					// Re-check right before the request: `WindowServer` refuses it
					// if the user pressed a key or clicked after the
					// re-check began. The refusal does not say which,
					// and typing picks no app, so the next
					// reading decides again; a click or ⌘/⌃ there ends the hold.
					// A stop the re-check finds ends it now, as a ⌘/⌃ released
					// before the next reading leaves no trace, and time spent
					// getting here counts against the deadline.
					let mut recheck = HoldStep::Wait;
					let handed = request_after_check(
						|| desktop.event_clock(),
						|| {
							if desktop.over() || desktop.front() != Some(front) {
								return false;
							}
							recheck = hold.observe(front, &desktop.input());
							recheck == HoldStep::HandBack
						},
						|since| desktop.hand_back(since),
					)?;
					if handed == Some(FrontRequest::Done) {
						handed_back += 1;
					}
					if recheck == HoldStep::Stop {
						break;
					}
				},
			}
		}
		desktop.wait();
	}
	Ok(handed_back)
}

struct WindowServerHold {
	spi:      &'static ForegroundSpi,
	/// The user's app.
	user:     ProcessSerialNumber,
	/// When the user's app was read.
	read_at:  Instant,
	deadline: Instant,
}

impl HoldDesktop for WindowServerHold {
	fn front(&self) -> Option<ProcessSerialNumber> {
		front_process(self.spi.get_front).map(|front| front.psn)
	}

	fn input(&self) -> HoldInput {
		let at = Instant::now();
		let elapsed = at.saturating_duration_since(self.read_at).as_secs_f64();
		HoldInput {
			at,
			clicked: MOUSE_BUTTON_EVENTS.into_iter().any(|event_type| {
				// SAFETY: HIDSystemState and these public CGEventType values are
				// defined by CGEventSource.h / CGEventTypes.h; a read-only query.
				let since =
					unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, event_type) };
				since < elapsed
			}),
			picks: Picks::read(self.spi),
			logged: PICK_LOG.lock().since(self.read_at, Instant::now()),
		}
	}

	fn event_clock(&self) -> u64 {
		control::uptime_ns()
	}

	fn hand_back(&self, since: u64) -> CoreResult<FrontRequest> {
		set_front_unless_user_acted(self.spi, self.user, 0, since)
	}

	fn over(&self) -> bool {
		Instant::now() >= self.deadline
	}

	fn wait(&self) {
		thread::sleep(HOLD_POLL);
	}
}

/// What a front-process request through [`set_front_unless_user_acted`] did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FrontRequest {
	Done,
	/// `WindowServer` refused it: the user pressed a key or clicked after its
	/// timestamp. Which one, and whether it chose an app, the caller decides.
	UserActed,
}

/// Runs `request` with a timestamp taken from `now` before `still_ours`
/// confirms the hand-back is still wanted; `None` when it no longer is.
/// `WindowServer` refuses the request if the user pressed a key or clicked
/// after that timestamp, so input arriving between the check and the request
/// vetoes it as well.
fn request_after_check(
	now: impl FnOnce() -> u64,
	still_ours: impl FnOnce() -> bool,
	request: impl FnOnce(u64) -> CoreResult<FrontRequest>,
) -> CoreResult<Option<FrontRequest>> {
	let since = now();
	if !still_ours() {
		return Ok(None);
	}
	request(since).map(Some)
}

/// How many timestamps takeover's hand-back tries while the user keeps typing.
const TAKEOVER_HAND_BACK_TRIES: usize = 3;

/// Takeover's hand-back through [`request_after_check`], asked again with a
/// fresh timestamp while `WindowServer` refuses it and `typed_since` shows the
/// takeover monitor saw the user type after the refused timestamp. Such
/// typing reached the target only because takeover held the front.
///
/// The monitor's tap trails `WindowServer`, so a retry also needs `settled`:
/// the monitor has classified every key, modifier and press `WindowServer`
/// counted. It is asked before the monitor's typing is trusted and again
/// after each retry's timestamp, so a choice still in the tap's queue (the
/// arrow of a Control-Up after its Control) cannot be outrun. A refusal the
/// monitor cannot account for (a choice, input it has not caught up with, or
/// no monitor at all) stands, as does any try `still_ours` rejects.
fn hand_back_through_typing(
	mut now: impl FnMut() -> u64,
	mut still_ours: impl FnMut() -> bool,
	mut typed_since: impl FnMut(u64) -> bool,
	mut settled: impl FnMut() -> bool,
	mut request: impl FnMut(u64) -> CoreResult<FrontRequest>,
) -> CoreResult<Option<FrontRequest>> {
	let mut asked = 0;
	let mut handed = request_after_check(&mut now, &mut still_ours, |since| {
		asked = since;
		request(since)
	})?;
	for _ in 1..TAKEOVER_HAND_BACK_TRIES {
		if handed != Some(FrontRequest::UserActed) || !(settled() && typed_since(asked)) {
			break;
		}
		handed = request_after_check(
			&mut now,
			|| settled() && still_ours(),
			|since| {
				asked = since;
				request(since)
			},
		)?;
	}
	Ok(handed)
}

/// [`request_after_check`] for the make-key records while the takeover monitor
/// is behind, asked again with a fresh timestamp while `WindowServer` refuses
/// it and nothing shows a choice, up to [`TAKEOVER_HAND_BACK_TRIES`] requests:
/// such a refusal came from input that picked nothing, such as typing. Each
/// request is checked first: `chose` reads the user's choices without the
/// monitor, `held` whether the keyboard keeps them back
/// ([`keys_keep_records_back`]), and `in_front` whether their app is still
/// the front one. `None` when `chose` stood the records down; `UserActed`
/// when nothing was sent for another reason (`WindowServer` kept refusing,
/// another app came forward, or `held`, which another process's posted
/// shortcut sets as well as the user's own chord).
fn rekey_unless_chosen(
	mut now: impl FnMut() -> u64,
	mut chose: impl FnMut() -> bool,
	mut held: impl FnMut() -> bool,
	mut in_front: impl FnMut() -> bool,
	mut request: impl FnMut(u64) -> CoreResult<FrontRequest>,
) -> CoreResult<Option<FrontRequest>> {
	let mut chosen = false;
	let mut handed = None;
	for _ in 0..TAKEOVER_HAND_BACK_TRIES {
		let undisturbed = || {
			chosen = chose();
			!chosen && !held() && in_front()
		};
		handed = request_after_check(&mut now, undisturbed, &mut request)?;
		if handed != Some(FrontRequest::UserActed) {
			break;
		}
	}
	Ok(handed.or_else(|| (!chosen).then_some(FrontRequest::UserActed)))
}

/// Makes `psn` the front process unless the user pressed a key or clicked
/// after `since` ([`control::uptime_ns`]). `WindowServer` decides on its own
/// event clock, so polling delays cannot hide that input. It counts keys and
/// clicks posted to the HID event tap, takeover input included, but not
/// events posted to a process. Where the conditional request is unavailable,
/// the front process changes unconditionally.
fn set_front_unless_user_acted(
	spi: &ForegroundSpi,
	psn: ProcessSerialNumber,
	wid: u32,
	since: u64,
) -> CoreResult<FrontRequest> {
	let Some(conditional) = spi.conditional else {
		return set_front(spi, psn, wid).map(|()| FrontRequest::Done);
	};
	control::check()?;
	let timestamp = CFNumber::new_i64(i64::try_from(since).unwrap_or(i64::MAX));
	// SAFETY: `timestamp_key` is SkyLight's process-lived CFString constant.
	let key = unsafe { &*conditional.timestamp_key };
	let info = CFDictionary::<CFString, CFNumber>::from_slices(&[key], &[&*timestamp]);
	// SAFETY: The PSN was resolved from WindowServer and `info` stays alive
	// for the synchronous call. kCPSNoWindows changes only the front process.
	let status =
		unsafe { (conditional.set_front)(&psn, wid, CPS_NO_WINDOWS, ptr::from_ref(&*info).cast()) };
	front_request(status)
}

fn front_request(status: i32) -> CoreResult<FrontRequest> {
	match status {
		0 => Ok(FrontRequest::Done),
		EXPIRED_FRONT_REQUEST => Ok(FrontRequest::UserActed),
		_ => Err(DesktopError::input_failed(
			"WindowServer rejected front-process restoration/activation",
		)),
	}
}

/// What the user's front application gets back after input elsewhere.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UserKey {
	Window(u32),
	/// It provably shows no window, as an app that just closed its last
	/// window: only the front process is restored.
	Windowless,
	/// Its keyboard focus sits outside every window, as Finder's does on the
	/// desktop after a click on it while its windows stay open: only the front
	/// process is restored, which leaves that focus where it was.
	OutsideWindows,
}

impl UserKey {
	const fn window(self) -> Option<u32> {
		match self {
			Self::Window(id) => Some(id),
			Self::Windowless | Self::OutsideWindows => None,
		}
	}
}

/// The front application `pid`'s [`UserKey`]; `None` when neither its key
/// window nor its windowlessness can be established.
fn restoration_key(pid: pid_t) -> Option<UserKey> {
	let (key, outside_windows) = ax::restoration_window(pid);
	restorable_key(
		key,
		|| outside_windows,
		|| ax::window_records(pid).map(|records| records.iter().any(|record| record.id.is_some())),
		|| capture::has_onscreen_window(pid),
	)
}

/// The background guard's restoration window for the user's app `previous`,
/// read by `probe`, refused when `front` shows another app once the probe
/// ends: an AX probe can block for half a second, longer than a switch counts
/// as the user's when the guard starts, and an app the user picked meanwhile
/// is not one for the guard to send back.
fn restoration_key_in_front(
	previous: FrontProcess,
	probe: impl FnOnce() -> Option<UserKey>,
	front: impl FnOnce() -> Option<FrontProcess>,
) -> CoreResult<Option<u32>> {
	let key = probe().ok_or_else(|| {
		DesktopError::background_unavailable(
			"cannot establish the user's key window for background focus restoration; nothing was \
			 sent",
		)
	})?;
	let now = front();
	if now.is_none_or(|now| now.psn != previous.psn) {
		return Err(DesktopError::background_unavailable(format!(
			"the front application changed from {} to {} while background input was being prepared; \
			 no input was sent; inspect the desktop and retry",
			app_label(previous.pid),
			now.map_or_else(|| "an unknown process".to_string(), |now| app_label(now.pid)),
		)));
	}
	Ok(key.window())
}

/// [`restoration_key`]'s decision: an app with no key window counts as
/// windowless only when both its accessibility windows (Finder's unmappable
/// desktop entry aside) and `WindowServer`'s on-screen list show none of its
/// windows. An unreadable answer from either refuses. An app whose focused
/// window is no window at all (`focus_outside_windows`), as Finder's desktop
/// after a click on it is, keeps that focus whether or not it shows windows.
fn restorable_key(
	key: Option<u32>,
	focus_outside_windows: impl FnOnce() -> bool,
	ax_lists_window: impl FnOnce() -> Option<bool>,
	shows_window: impl FnOnce() -> Option<bool>,
) -> Option<UserKey> {
	if let Some(key) = key {
		return Some(UserKey::Window(key));
	}
	if focus_outside_windows() {
		return Some(UserKey::OutsideWindows);
	}
	(ax_lists_window() == Some(false) && shows_window() == Some(false))
		.then_some(UserKey::Windowless)
}

/// The window id a takeover gives the user's key back to, `None` for the
/// front process alone, or why it cannot put the user's focus back. Takeover
/// of a window of the user's own app (`same_app`) makes that window key, and
/// focus outside every window, such as Finder's desktop, has no window to
/// make key again afterwards.
const fn takeover_key(key: Option<UserKey>, same_app: bool) -> Result<Option<u32>, &'static str> {
	match key {
		None => {
			Err("cannot identify the previous key window for takeover restoration; no input was sent")
		},
		Some(UserKey::OutsideWindows) if same_app => Err(
			"the user's focus sits outside every window of this window's application (as on Finder's \
			 desktop), and taking over one of its windows could not put that focus back; no input \
			 was sent",
		),
		Some(key) => Ok(key.window()),
	}
}

/// The input a takeover brings `wid` forward for: only a pointer refusal names
/// the background route to a window attached under the focused one.
#[derive(Clone, Copy)]
pub(super) enum ForegroundInput {
	Keys,
	Pointer,
}

/// Makes `wid` the frontmost key window, runs `action`, then restores the
/// previous front process (or, within one process, its previous key window),
/// with its key window back in front of the target's ([`window_order`]).
///
/// `action` receives whether focus actually moved, so keyboard delivery can
/// give a just-activated surface time to arm its input handling. A target that
/// already is the key window of the front process is not re-activated:
/// re-activating it can clear Chromium's renderer focus. The window is made
/// key without being raised; callers that need it unobstructed raise it.
/// `return_focus` restores even after user input during the action; see
/// [`hands_focus_back`]. It starts from the worker's admission, which waited
/// for the user to pause in every app, and fails without sending anything if
/// they pressed a key or clicked since
/// ([`control::intervention::start_takeover`]): a key they type once the target
/// is in front lands in it.
pub(super) fn with_foreground<T>(
	pid: pid_t,
	wid: u32,
	return_focus: bool,
	input: ForegroundInput,
	action: impl FnOnce(bool) -> CoreResult<T>,
) -> CoreResult<T> {
	control::check()?;
	control::intervention::start_takeover()?;
	let choices = control::user_choices();
	// Read with `choices`, before takeover posts anything: a click of the
	// user's at any later point is then a choice the monitor counts once it has
	// caught up with `WindowServer`, or a press beyond takeover's own.
	let presses = PointerPresses::now();
	let progress = MonitorProgress::now();
	let monitor_sees_input = permission::listen_events();
	let spi = FOREGROUND.as_ref().ok_or_else(|| {
		DesktopError::input_failed("exact-window takeover SPI is unavailable; no input was sent")
	})?;
	let previous = front_process(spi.get_front).ok_or_else(|| {
		DesktopError::input_failed(
			"cannot identify the front process for takeover restoration; no input was sent",
		)
	})?;
	let target = process_psn(spi.psn, pid, wid).ok_or_else(|| {
		DesktopError::input_failed("cannot resolve the exact takeover target; no input was sent")
	})?;
	let focused = ax::focused_window_id(pid);
	if preserves_exact_existing_focus(Some(previous.psn), target, focused, wid) {
		let result = run_then_settle(|| action(false), || Some(FOREGROUND_SETTLE));
		report_focus_return(false, None, previous.pid);
		return result;
	}
	let previous_pid = previous.pid.ok_or_else(|| {
		DesktopError::input_failed(
			"cannot identify the previous application for takeover restoration; no input was sent",
		)
	})?;
	let previous_key = takeover_key(restoration_key(previous_pid), previous_pid == pid)
		.map_err(DesktopError::input_failed)?;
	// The stacking the hand-back must leave as it found it, read before
	// anything is sent: the takeover's input can leave the target's window in
	// front of the user's, and the hand-back brings their app forward without
	// its windows.
	let mut order = capture::stacked_windows()
		.and_then(|stack| window_order::EntryOrder::new(pid, previous_pid, previous_key, &stack));
	// The reads above can take a while in a busy app; a press or hold of the
	// user's meanwhile refuses here, before the target comes forward.
	control::intervention::start_takeover()?;
	let handed_back = Cell::new(false);
	let keyboard = Cell::new(None);
	let restore = || {
		// Keys the user types while takeover holds the front land in the target
		// without them choosing it, so only a click or a shortcut of theirs, or
		// a switch elsewhere, leaves the front application alone. Whether the
		// monitor has caught up is always judged from entry: a backlog from
		// before a later baseline could otherwise cover a click after it.
		let user_choice = |choices, presses| {
			takeover_user_choice(
				monitor_sees_input,
				|| monitor_settled(progress),
				|| control::user_choices() != choices,
				|| PointerPresses::now().user_pressed_since(presses),
			)
		};
		let still_ours = || {
			let now = if front_process(spi.get_front).is_some_and(|front| front.psn == target) {
				FocusAfterTakeover::Target
			} else {
				FocusAfterTakeover::Elsewhere
			};
			let user_chose = user_choice(choices, presses) != UserChoice::None;
			hands_focus_back(return_focus, user_chose, now)
		};
		// Nothing went to the user's window: say why when it was theirs.
		let left = || keyboard.set(left_alone(user_choice(choices, presses)));
		if !still_ours() {
			left();
			return Ok(());
		}
		let same_app = previous_pid == pid;
		let since = choice_baseline(same_app, (choices, presses), || {
			(control::user_choices(), PointerPresses::now())
		});
		// The action and its settle are over, so takeover's own keys and
		// clicks, which `WindowServer` counts like the user's, came before this
		// timestamp; user input after it refuses the hand-back, and the
		// make-key records below are then never posted.
		let request = hand_back_through_typing(
			control::uptime_ns,
			still_ours,
			|since| control::last_user_typing() >= since,
			|| monitor_settled(progress),
			|since| set_front_unless_user_acted(spi, previous.psn, previous_key.unwrap_or(0), since),
		)?;
		match request {
			Some(FrontRequest::Done) => {},
			// `WindowServer` refused: the user clicked, or kept typing, after the
			// request's timestamp.
			Some(FrontRequest::UserActed) => {
				let left = left_alone(user_choice(choices, presses));
				keyboard.set(Some(left.unwrap_or(DesktopKeyboardReturn::NotSent)));
				return Ok(());
			},
			None => {
				left();
				return Ok(());
			},
		}
		handed_back.set(true);
		// While the monitor is behind, a choice since `since` is read without
		// it: one it has counted already, a press on the HID counters, or
		// another window of their app focused, as a window picked from the
		// keyboard is (read once: AX can block). A ⌘ or ⌃ held now, any
		// modifier changed within `MODIFIER_QUIET` (a ⌃-arrow whose arrow the
		// monitor has not reached) or a function key down (a bare F3 it has
		// not reached) also keeps the records back. Keys another process
		// posts to the HID event tap are counted by `WindowServer` but never
		// seen by the monitor, so such typing keeps it behind for as long as
		// it lasts.
		let rekey_unseen = |key| {
			let picked = ax::focused_window_id(previous_pid)
				.is_some_and(|focused| focused != key && !(same_app && focused == wid));
			rekey_unless_chosen(
				control::uptime_ns,
				|| {
					picked
						|| control::user_choices() != since.0
						|| PointerPresses::now().user_pressed_since(since.1)
				},
				keyboard_keeps_records_back,
				|| front_process(spi.get_front).is_some_and(|front| front.psn == previous.psn),
				|asked| make_window_key_unless_user_acted(spi, previous.psn, key, asked),
			)
		};
		keyboard.set(Some(give_key_back(
			previous_key,
			same_app,
			|| ax::focused_window_id(previous_pid),
			|| user_choice(since.0, since.1),
			|key| make_exact_window_key(spi, previous.psn, key),
			rekey_unseen,
			// The user's own key window gets no route to it in the refusal.
			|key| await_window_focused(spi, previous_pid, key, previous.psn, ForegroundInput::Keys),
		)?));
		// Their key window goes back in front of the target too, unless they
		// switched or chose meanwhile; raising it keeps it key.
		if let Some(order) = order.as_mut() {
			let still_kept = || {
				hand_back_keeps_order(
					keyboard.get(),
					front_process(spi.get_front).is_some_and(|front| front.psn == previous.psn),
					|| user_choice(since.0, since.1),
				)
			};
			if still_kept() {
				keep_key_window(order, &mut 0, true, &still_kept)?;
			}
		}
		Ok(())
	};
	let prepare = set_front(spi, target, wid)
		.and_then(|()| make_exact_window_key(spi, target, wid))
		.and_then(|()| await_window_focused(spi, pid, wid, target, input));
	let result = if let Err(error) = prepare {
		after_cleanup(Err(error), control::cleanup(restore))
	} else {
		let result = run_then_settle(|| action(true), || Some(FOREGROUND_SETTLE));
		after_cleanup(result, control::cleanup(restore))
	};
	report_focus_return(handed_back.get(), keyboard.get(), previous.pid);
	result
}

/// Whether takeover's hand-back puts the user's key window back in front of
/// the target: only once it handed their keyboard back to that window, while
/// their app is still in front and they have chosen nothing since the
/// hand-back's request. Asked again right before the raise.
fn hand_back_keeps_order(
	keyboard: Option<DesktopKeyboardReturn>,
	user_front: bool,
	choice: impl FnOnce() -> UserChoice,
) -> bool {
	keyboard == Some(DesktopKeyboardReturn::HandedBack) && user_front && choice() == UserChoice::None
}

/// Records for the host where a takeover left focus, read from `WindowServer`
/// after restoration, and what it did with the user's keyboard.
fn report_focus_return(
	handed_back: bool,
	keyboard: Option<DesktopKeyboardReturn>,
	previous: Option<pid_t>,
) {
	let pid = |pid: pid_t| u32::try_from(pid).ok();
	control::report_focus_return(DesktopFocusReturn {
		handed_back,
		previous_pid: previous.and_then(pid),
		front_pid: front_pid().and_then(pid),
		keyboard,
	});
}

/// Why a takeover that did not hand the front back sent nothing to the user's
/// window: their own choice, a choice the monitor may not have counted yet,
/// or neither (another app came forward by itself).
const fn left_alone(choice: UserChoice) -> Option<DesktopKeyboardReturn> {
	match choice {
		UserChoice::Made => Some(DesktopKeyboardReturn::LeftAsChosen),
		UserChoice::Pending => Some(DesktopKeyboardReturn::NotSent),
		UserChoice::None => None,
	}
}

/// Where focus sits when a takeover ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FocusAfterTakeover {
	/// The target process is front, whichever of its windows is key.
	Target,
	/// Another process is front: the user's own app again, or a third app.
	Elsewhere,
}

/// Whether a takeover hands focus back to the app the user was in.
///
/// An explicit takeover yields to a click or shortcut of the user's during the
/// action (`user_chose`), so a window they picked keeps focus where it went;
/// typing is no choice, since it lands in the target without the user picking
/// it. Otherwise it hands focus back whichever of the target's windows is key:
/// a document the action opened or a sheet it closed is not the user's
/// choice. A returning takeover (the host's rerun of a refused background
/// action) hands focus back even after such a choice: the user was working in
/// their own app when the agent took the screen. Neither overwrites a process
/// the user switched to, which is either their own app already or a
/// deliberately chosen third app.
const fn hands_focus_back(return_focus: bool, user_chose: bool, now: FocusAfterTakeover) -> bool {
	match now {
		FocusAfterTakeover::Elsewhere => false,
		FocusAfterTakeover::Target => return_focus || !user_chose,
	}
}

/// Gives the user's previous key window back once takeover's front request
/// handed their app the front, and says what it did.
///
/// That request (`kCPSNoWindows`) activates an app that was behind the target
/// without installing any key window, so its window comes back inactive until
/// the make-key records follow (measured on macOS 26.5). Nothing outside the
/// app can tell: its `AXFocusedWindow` still names the window, and
/// `WindowServer`'s front and key-focus process are the app's either way, so
/// no reading skips the records there, and there they do not land on an
/// already-key window, which in Chromium can clear the renderer's focus. Only
/// an app that never left the front (`same_app`: the target was one of its own
/// windows) kept a key window that its `AXFocusedWindow` reports truthfully,
/// and one already key there is left alone. A click or shortcut of the user's
/// is their choice and keeps the records back (`choice`, counted from
/// [`choice_baseline`]). Typing is no choice, but while it streams the
/// monitor may not catch up, and typing it never sees (keys another process
/// posts) keeps it behind for good; an app left in front without its key
/// window would then show the user's window inactive. So while the monitor
/// is behind, `rekey_unseen` makes the window key unless a choice, a held ⌘
/// or ⌃, a recent modifier change or a function key down shows without it
/// ([`rekey_unless_chosen`]), and says what it did: `None` when a choice
/// showed, `UserActed` when nothing was sent for another
/// reason. Sent records are confirmed as on the monitor's own path. A
/// previous app that showed no window gets only its front status back.
fn give_key_back(
	previous_key: Option<u32>,
	same_app: bool,
	key_window: impl FnOnce() -> Option<u32>,
	choice: impl FnOnce() -> UserChoice,
	make_key: impl FnOnce(u32) -> CoreResult<()>,
	rekey_unseen: impl FnOnce(u32) -> CoreResult<Option<FrontRequest>>,
	confirm: impl FnOnce(u32) -> CoreResult<()>,
) -> CoreResult<DesktopKeyboardReturn> {
	let Some(key) = previous_key else {
		return Ok(DesktopKeyboardReturn::FrontOnly);
	};
	if same_app && key_window() == Some(key) {
		confirm(key)?;
		return Ok(DesktopKeyboardReturn::Kept);
	}
	match choice() {
		UserChoice::Made => return Ok(DesktopKeyboardReturn::LeftAsChosen),
		UserChoice::Pending => match rekey_unseen(key)? {
			Some(FrontRequest::Done) => {},
			Some(FrontRequest::UserActed) => return Ok(DesktopKeyboardReturn::NotSent),
			None => return Ok(DesktopKeyboardReturn::LeftAsChosen),
		},
		UserChoice::None => make_key(key)?,
	}
	confirm(key)?;
	Ok(DesktopKeyboardReturn::HandedBack)
}

/// From when a choice of the user's keeps [`give_key_back`]'s records back:
/// where their app never left the front, any choice during the call, as
/// before; after bringing it forward from behind the target, which
/// `return_focus` does over an earlier choice, only one made after the
/// hand-back `request`, or their app would be left with no key window.
fn choice_baseline<T>(same_app: bool, entry: T, request: impl FnOnce() -> T) -> T {
	if same_app { entry } else { request() }
}

pub(super) fn require_front_window(pid: pid_t, wid: u32) -> CoreResult<()> {
	control::check()?;
	is_front_window(pid, wid).ok_or_else(|| {
		DesktopError::input_failed(format!(
			"takeover window {wid} lost exact keyboard focus; stopped input, which may be partial; \
			 inspect the target before retrying"
		))
	})
}

pub(super) fn is_front_window(pid: pid_t, wid: u32) -> bool {
	FOREGROUND.as_ref().is_some_and(|spi| {
		front_process(spi.get_front).is_some_and(|front| front.pid == Some(pid))
			&& ax::focused_window_id(pid) == Some(wid)
	})
}

/// Read-only focus identity used to verify non-activating Space operations.
pub(super) fn front_window_context() -> Option<(pid_t, u32)> {
	let spi = FOREGROUND.as_ref()?;
	let pid = front_process(spi.get_front)?.pid?;
	Some((pid, ax::key_window_id(pid)?))
}

/// The front process's pid as `WindowServer` reports it.
pub(in crate::desktop) fn front_pid() -> Option<pid_t> {
	front_process(FOREGROUND.as_ref()?.get_front)?.pid
}

type SLSWindowQueryWindowsFn = unsafe extern "C" fn(i32, &CFArray, u32) -> *mut CFType;
type SLSWindowQueryResultCopyWindowsFn = unsafe extern "C" fn(&CFType) -> *mut CFType;
type SLSWindowIteratorAdvanceFn = unsafe extern "C" fn(&CFType) -> bool;
type SLSWindowIteratorGetIdFn = unsafe extern "C" fn(&CFType) -> u32;

#[derive(Clone, Copy)]
struct WindowQuerySpi {
	connection: CGSMainConnectionIDFn,
	query:      SLSWindowQueryWindowsFn,
	windows:    SLSWindowQueryResultCopyWindowsFn,
	advance:    SLSWindowIteratorAdvanceFn,
	window_id:  SLSWindowIteratorGetIdFn,
	parent_id:  SLSWindowIteratorGetIdFn,
}

static WINDOW_QUERY: LazyLock<Option<WindowQuerySpi>> = LazyLock::new(|| {
	route::load_skylight()?;
	Some(WindowQuerySpi {
		connection: symbol(c"CGSMainConnectionID")?,
		query:      symbol(c"SLSWindowQueryWindows")?,
		windows:    symbol(c"SLSWindowQueryResultCopyWindows")?,
		advance:    symbol(c"SLSWindowIteratorAdvance")?,
		window_id:  symbol(c"SLSWindowIteratorGetWindowID")?,
		parent_id:  symbol(c"SLSWindowIteratorGetParentID")?,
	})
});

/// The window `wid` is a child of in `WindowServer`, such as the window a
/// sheet or an inline editor's overlay is attached to; `None` for a top-level
/// window or when the query is unavailable.
pub(super) fn window_parent(wid: u32) -> Option<u32> {
	let spi = WINDOW_QUERY.as_ref()?;
	let number = CFNumber::new_i64(i64::from(wid));
	let windows = CFArray::from_objects(&[&*number]);
	// SAFETY: The no-argument connection query has its exact signature.
	let connection = unsafe { (spi.connection)() } as i32;
	// SAFETY: `windows` holds one CFNumber window id and outlives the call; the
	// result is a create-rule object or null.
	let query = retained(unsafe { (spi.query)(connection, windows.as_opaque(), 0) })?;
	// SAFETY: `query` is a live window query; the result is create-rule or null.
	let iterator = retained(unsafe { (spi.windows)(&query) })?;
	// SAFETY: `iterator` stays retained across every iterator call.
	while unsafe { (spi.advance)(&iterator) } {
		// SAFETY: As above; the iterator was advanced onto a window.
		if unsafe { (spi.window_id)(&iterator) } == wid {
			// SAFETY: As above.
			return Some(unsafe { (spi.parent_id)(&iterator) }).filter(|&parent| parent != 0);
		}
	}
	None
}

type SLSConnectionGetPIDFn = unsafe extern "C" fn(u32, *mut pid_t) -> i32;

#[derive(Clone, Copy)]
struct WindowOwnerSpi {
	connection: CGSMainConnectionIDFn,
	owner:      SLSGetWindowOwnerFn,
	pid:        SLSConnectionGetPIDFn,
}

static WINDOW_OWNER: LazyLock<Option<WindowOwnerSpi>> = LazyLock::new(|| {
	route::load_skylight()?;
	Some(WindowOwnerSpi {
		connection: symbol(c"CGSMainConnectionID")?,
		owner:      symbol(c"SLSGetWindowOwner")?,
		pid:        symbol(c"SLSConnectionGetPID")?,
	})
});

/// The process that owns window `wid` in `WindowServer`, including the
/// windows a remote-view service keeps off the window list, such as the one
/// `openAndSavePanelService` draws an application's Open panel in.
pub(super) fn window_owner_pid(wid: u32) -> Option<pid_t> {
	let spi = WINDOW_OWNER.as_ref()?;
	let mut owner = 0u32;
	// SAFETY: The connection query takes no arguments, and `owner` is writable
	// for the exact window-owner signature.
	if unsafe { (spi.owner)((spi.connection)(), wid, &mut owner) } != 0 || owner == 0 {
		return None;
	}
	let mut pid: pid_t = 0;
	// SAFETY: `pid` is writable for the exact connection-pid signature.
	(unsafe { (spi.pid)(owner, &mut pid) } == 0 && pid > 0).then_some(pid)
}

/// Takes ownership of a create-rule `CFType` pointer, which may be null.
fn retained(pointer: *mut CFType) -> Option<CFRetained<CFType>> {
	// SAFETY: Every caller passes the +1 result of a copy or create call.
	ptr::NonNull::new(pointer).map(|pointer| unsafe { CFRetained::from_raw(pointer) })
}

/// Whether the target already is the key window of the front process.
fn preserves_exact_existing_focus(
	previous: Option<ProcessSerialNumber>,
	target: ProcessSerialNumber,
	focused: Option<u32>,
	wid: u32,
) -> bool {
	previous == Some(target) && focused == Some(wid)
}

/// Makes exactly `wid` the native key window of its front process without
/// raising it.
///
/// `AXFocusedWindow` can change without `AppKit` making the matching
/// `NSWindow` key, and menu validation and first-responder installation follow
/// the latter. This marks the front-process request as user generated and
/// posts the paired make-key records for the one window.
fn make_exact_window_key(
	spi: &ForegroundSpi,
	target: ProcessSerialNumber,
	wid: u32,
) -> CoreResult<()> {
	control::check()?;
	// SAFETY: Target PSN is valid and kCPSUserGenerated only changes how the
	// request is attributed.
	if unsafe { (spi.set_front)(&target, wid, CPS_USER_GENERATED) } != 0 {
		return Err(DesktopError::input_failed(format!(
			"window {wid} rejected exact key-window activation"
		)));
	}
	post_make_key_records(spi, target, wid)
}

/// [`make_exact_window_key`] with its front request made conditional, as
/// [`set_front_unless_user_acted`] makes the hand-back's: `WindowServer`
/// refuses it when the user pressed a key or clicked after `since`, and then
/// no records are sent, so a switch of theirs that raced the request keeps
/// the app they chose in front. Where the conditional request is unavailable,
/// the window is made key unconditionally.
fn make_window_key_unless_user_acted(
	spi: &ForegroundSpi,
	target: ProcessSerialNumber,
	wid: u32,
	since: u64,
) -> CoreResult<FrontRequest> {
	let Some(conditional) = spi.conditional else {
		return make_exact_window_key(spi, target, wid).map(|()| FrontRequest::Done);
	};
	control::check()?;
	let timestamp = CFNumber::new_i64(i64::try_from(since).unwrap_or(i64::MAX));
	// SAFETY: `timestamp_key` is SkyLight's process-lived CFString constant.
	let key = unsafe { &*conditional.timestamp_key };
	let info = CFDictionary::<CFString, CFNumber>::from_slices(&[key], &[&*timestamp]);
	// SAFETY: The PSN was resolved from WindowServer and `info` stays alive
	// for the synchronous call. kCPSUserGenerated only changes how the request
	// is attributed.
	let status = unsafe {
		(conditional.set_front)(&target, wid, CPS_USER_GENERATED, ptr::from_ref(&*info).cast())
	};
	match status {
		0 => post_make_key_records(spi, target, wid).map(|()| FrontRequest::Done),
		EXPIRED_FRONT_REQUEST => Ok(FrontRequest::UserActed),
		_ => Err(DesktopError::input_failed(format!(
			"window {wid} rejected exact key-window activation"
		))),
	}
}

/// The paired make-key records (`0x01`, then `0x02`) that make `wid` the
/// native key window of its process once that process is in front. Where the
/// records cannot be posted ([`records_encodable`]), nothing is sent and the
/// front request alone decides the key window.
fn post_make_key_records(
	spi: &ForegroundSpi,
	target: ProcessSerialNumber,
	wid: u32,
) -> CoreResult<()> {
	let Some(post) = spi.post_record else {
		return Ok(());
	};
	for kind in [0x01, 0x02] {
		if !post_record(post, target, &make_key_record(wid, kind)) {
			return Err(DesktopError::input_failed(format!(
				"window {wid} rejected its make-key record"
			)));
		}
	}
	Ok(())
}

/// Waits until `wid` is its application's focused window.
///
/// Global HID input goes to whichever window is key, so a target that still
/// reports another focused window at the deadline refuses before any input is
/// sent. A front process alone is not proof of the exact key window. The
/// refusal names what held focus instead, so the caller can address it.
fn await_window_focused(
	spi: &ForegroundSpi,
	pid: pid_t,
	wid: u32,
	target: ProcessSerialNumber,
	input: ForegroundInput,
) -> CoreResult<()> {
	let deadline = Instant::now() + ACTIVATION_TIMEOUT;
	loop {
		let focused = ax::focused_window_id(pid);
		let front = front_process(spi.get_front);
		let target_front = front.is_some_and(|front| front.psn == target);
		if focused == Some(wid) && target_front {
			return Ok(());
		}
		if Instant::now() >= deadline {
			let seen = if target_front {
				KeyWindowSeen::Focused(ax::focused_window_label(pid))
			} else {
				let pid = front.and_then(|front| front.pid);
				KeyWindowSeen::Front { pid, name: pid.and_then(process::application_name) }
			};
			return Err(DesktopError::input_failed(unconfirmed_key_window(
				wid,
				&seen,
				input,
				window_parent,
			)));
		}
		control::wait(ACTIVATION_POLL)?;
	}
}

/// What held focus when a window could not be confirmed as the frontmost key
/// window.
#[derive(Debug, PartialEq, Eq)]
enum KeyWindowSeen {
	/// Another process stayed in front.
	Front { pid: Option<pid_t>, name: Option<String> },
	/// The target's process came to the front with this focused window, if any.
	Focused(Option<ax::WindowLabel>),
}

/// The refusal for `wid`, never confirmed key. A window attached to the
/// focused window, as a suggestion list is to the window it drops from, does
/// not become key, so the refusal names the route that reaches it.
fn unconfirmed_key_window(
	wid: u32,
	seen: &KeyWindowSeen,
	input: ForegroundInput,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> String {
	let held = match seen {
		KeyWindowSeen::Front { pid: Some(pid), name: Some(name) } => {
			format!("{name} (pid {pid}) stayed the front application")
		},
		KeyWindowSeen::Front { pid: Some(pid), name: None } => {
			format!("pid {pid} stayed the front application")
		},
		KeyWindowSeen::Front { pid: None, .. } => {
			"the front application could not be identified".to_owned()
		},
		KeyWindowSeen::Focused(None) => "its application reports no focused window".to_owned(),
		KeyWindowSeen::Focused(Some(window)) => {
			let title = window.title.as_ref().map(|title| format!(" \"{title}\""));
			let kind = window.kind.as_ref().map(|kind| format!(" ({kind})"));
			let (title, kind) = (title.unwrap_or_default(), kind.unwrap_or_default());
			match window.id {
				Some(id) => format!("its application's focused window is window {id}{title}{kind}"),
				None => format!("its application's focused window{title}{kind} has no window id"),
			}
		},
	};
	let attached = match (input, seen) {
		(
			ForegroundInput::Pointer,
			KeyWindowSeen::Focused(Some(ax::WindowLabel { id: Some(focused), .. })),
		) => super::input::attached_under(wid, parent_of, |parent| parent == *focused),
		_ => false,
	};
	let route = if attached {
		format!(
			"; window {wid} is attached to that window and does not become key, as a suggestion list \
			 does not: a click without takeover reaches it in the background"
		)
	} else {
		String::new()
	};
	format!("window {wid} could not be confirmed as the exact frontmost key window: {held}{route}")
}

fn process_psn(lookup: PsnLookup, pid: pid_t, wid: u32) -> Option<ProcessSerialNumber> {
	if let (Some(main_connection), Some(get_window_owner), Some(get_connection_psn)) =
		(lookup.main_connection, lookup.get_window_owner, lookup.get_connection_psn)
	{
		// SAFETY: The no-argument connection query was resolved with its exact
		// signature.
		let main_connection = unsafe { main_connection() };
		let mut owner_connection = 0u32;
		// SAFETY: `owner_connection` is writable for the synchronous lookup.
		if unsafe { get_window_owner(main_connection, wid, &mut owner_connection) } == 0
			&& owner_connection != 0
		{
			let mut psn = ProcessSerialNumber::default();
			// SAFETY: `psn` is writable and has the exact 8-byte layout required
			// by the SPI.
			if unsafe { get_connection_psn(owner_connection, &mut psn) } == 0 {
				return Some(psn);
			}
		}
	}
	let fallback = lookup.get_process_for_pid?;
	let mut psn = ProcessSerialNumber::default();
	// SAFETY: `psn` is writable and `fallback` was resolved with the exact
	// GetProcessForPID ABI.
	if unsafe { fallback(pid, &mut psn) } == 0 {
		Some(psn)
	} else {
		None
	}
}

#[cfg(test)]
mod tests {
	use std::cell::Cell;

	use super::*;
	use crate::desktop::error::ErrorCode;

	const PREVIOUS: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 7 };
	const TARGET: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 8 };
	const THIRD: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 9 };
	const SPOTLIGHT: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 10 };
	// HID flag states as a USB keyboard reports them on macOS.
	const NO_MODIFIERS: u64 = 0x100;
	const SHIFT: u64 = 0x2_0102;
	const CAPS_LOCK: u64 = 0x1_0100;
	const FN: u64 = 0x80_0100;
	const COMMAND: u64 = 0x10_0108;
	const OPTION: u64 = 0x8_0120;
	const CONTROL: u64 = 0x4_0101;

	/// Signals after `clicks` hardware clicks (left down and up), timed between
	/// readings, with no key focus reading.
	fn input(clicks: u32, flags: u64) -> SwitchSignals {
		SwitchSignals::new([clicks, clicks, 0, 0, 0, 0], None, flags, None)
	}

	/// Signals after one click at `at`, timed by the HID state.
	fn clicked_at(at: Instant) -> SwitchSignals {
		SwitchSignals::new([1, 1, 0, 0, 0, 0], Some(at), NO_MODIFIERS, None)
	}

	/// Signals with no clicks or modifiers while `process` has the keyboard.
	fn keyboard_in(process: ProcessSerialNumber) -> SwitchSignals {
		SwitchSignals::new([0; 6], None, NO_MODIFIERS, Some(process))
	}

	fn ms(millis: u64) -> Duration {
		Duration::from_millis(millis)
	}

	/// A lease started at `start`, the user's last hardware click at
	/// `last_click`.
	fn lease_at(start: Instant, last_click: Option<Instant>) -> BackgroundFocusLease {
		let signals = SwitchSignals::new([0; 6], last_click, NO_MODIFIERS, None);
		BackgroundFocusLease::new(PREVIOUS, TARGET, Some(42), signals, start)
	}

	/// Feeds the switch sampler's `(front, signals, at)` readings to a lease the
	/// observer shares; returns whether they published a visit to the target.
	fn sample_all(
		lease: &Mutex<BackgroundFocusLease>,
		readings: &[(ProcessSerialNumber, SwitchSignals, Instant)],
	) -> bool {
		let visit = AtomicBool::new(false);
		for &(front, signals, at) in readings {
			sample_switches(lease, front, signals, at, &visit);
		}
		visit.load(Ordering::Acquire)
	}

	#[test]
	fn a_held_modifier_or_button_counts_and_a_lock_or_other_key_does_not() {
		let no_button = |_| false;
		// Nothing held; Caps Lock on; a key a program posted down and never
		// released (flags as the HID state read on a VM).
		for flags in [NO_MODIFIERS, CAPS_LOCK, 0x2000_0000] {
			assert!(!held(flags, no_button), "{flags:#x}");
		}
		for flags in [SHIFT, CONTROL, OPTION, COMMAND, FN, SHIFT | CAPS_LOCK] {
			assert!(held(flags, no_button), "{flags:#x}");
		}
		assert!(held(NO_MODIFIERS, |button| button == 0));
	}

	#[test]
	fn user_switch_watch_names_how_the_user_picked_an_app() {
		let t0 = Instant::now();
		let watch = |signals| UserSwitchWatch::new(PREVIOUS, TARGET, signals, t0, ms(250));
		// Typing, Shift, Caps Lock, the Globe key and ⌥ switch nothing.
		for flags in [NO_MODIFIERS, OPTION] {
			assert_eq!(watch(input(0, flags)).picked(t0, TARGET), None, "flags {flags:#x}");
		}
		assert_eq!(watch(input(0, COMMAND)).picked(t0, TARGET), Some(UserSwitch::Chord));
		assert_eq!(watch(keyboard_in(THIRD)).picked(t0, TARGET), Some(UserSwitch::Panel));
		// The keyboard in either app of the action is not another panel.
		assert_eq!(watch(keyboard_in(PREVIOUS)).picked(t0, TARGET), None);
		assert_eq!(watch(keyboard_in(TARGET)).picked(t0, TARGET), None);
		// Nor is the keyboard in the app coming forward: it takes focus a moment
		// before `WindowServer` lists it in front.
		assert_eq!(watch(keyboard_in(THIRD)).picked(t0, THIRD), None);

		// A click is timed by the HID state, not by when a reading saw it, and
		// counts from the switch window before the app came on, even on it.
		let mut clicked = watch(input(0, NO_MODIFIERS));
		clicked.observe(clicked_at(t0 + ms(5)), PREVIOUS, t0 + ms(40));
		assert_eq!(clicked.picked(t0, TARGET), Some(UserSwitch::Click));
		assert_eq!(clicked.picked(t0 + ms(255), TARGET), Some(UserSwitch::Click));
		assert_eq!(clicked.picked(t0 + ms(256), TARGET), None, "the click came too long before");
		// A click older than the lookback when watching starts does not count.
		let started = UserSwitchWatch::new(PREVIOUS, TARGET, clicked_at(t0), t0 + ms(251), ms(250));
		assert_eq!(started.picked(t0 + ms(251), TARGET), None);

		// A ⌘/⌃ counts in the switch window up to the app coming forward, not
		// once it is in front: a ⌃A or ⌘S then is typing there.
		let mut chord = watch(input(0, NO_MODIFIERS));
		chord.observe(input(0, COMMAND), PREVIOUS, t0 + ms(100));
		assert_eq!(chord.picked(t0 + ms(100), TARGET), Some(UserSwitch::Chord));
		assert_eq!(chord.picked(t0 + ms(350), TARGET), Some(UserSwitch::Chord));
		assert_eq!(chord.picked(t0 + ms(351), TARGET), None, "the chord came too long before");
		assert_eq!(chord.picked(t0 + ms(90), TARGET), None, "the chord came after the app");

		// The latest switch names the reason.
		let mut both = watch(input(0, COMMAND));
		both.observe(keyboard_in(THIRD), PREVIOUS, t0 + ms(30));
		assert_eq!(both.picked(t0 + ms(30), TARGET), Some(UserSwitch::Panel));
		assert_eq!(both.picked(t0 + ms(10), TARGET), Some(UserSwitch::Chord));

		// Spotlight's panel, then the app picked from it taking the keyboard just
		// before it is listed in front: the panel sighting is kept.
		let mut spotlight = watch(input(0, NO_MODIFIERS));
		spotlight.observe(keyboard_in(SPOTLIGHT), PREVIOUS, t0 + ms(100));
		spotlight.observe(keyboard_in(THIRD), PREVIOUS, t0 + ms(110));
		assert_eq!(spotlight.picked(t0 + ms(115), THIRD), Some(UserSwitch::Panel));
	}

	#[test]
	fn a_refusal_after_the_call_posted_input_is_never_offered_for_a_rerun() {
		let refused = || -> CoreResult<()> {
			Err(DesktopError::background_unavailable(
				"window 41 did not become its application's key window; nothing was sent",
			))
		};
		// Before anything went out: the tool may rerun it in takeover.
		assert_eq!(reporting_partial(refused).unwrap_err().code, ErrorCode::BackgroundUnavailable);
		// `win.type("hello")` sent "he", then the next key was refused.
		let error = reporting_partial(|| {
			mark_sent();
			refused()
		})
		.unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(!error.message.contains("nothing was sent"), "{}", error.message);
		assert!(error.message.contains("may already have landed"), "{}", error.message);
		// A nested call's input counts for the call around it.
		let nested = reporting_partial(|| {
			reporting_partial(|| {
				mark_sent();
				Ok(())
			})?;
			refused()
		});
		assert_eq!(nested.unwrap_err().code, ErrorCode::InputFailed);
		// The next call starts unsent, and other codes pass through.
		assert_eq!(reporting_partial(refused).unwrap_err().code, ErrorCode::BackgroundUnavailable);
		let cancelled = reporting_partial(|| -> CoreResult<()> {
			mark_sent();
			Err(DesktopError::cancelled("stopped"))
		});
		assert_eq!(cancelled.unwrap_err().code, ErrorCode::Cancelled);
	}

	#[test]
	fn user_focus_changes_permanently_disarm_background_restoration() {
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		// The user clicks a third app forward.
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(TARGET, None, idle, t0), FocusDecision::Restore);
		assert_eq!(
			guard.observe(THIRD, None, input(1, NO_MODIFIERS), t0 + ms(10)),
			FocusDecision::Disarm
		);
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(20)), FocusDecision::Disarm);

		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(PREVIOUS, Some(43), idle, t0 + ms(10)), FocusDecision::Disarm);
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(20)), FocusDecision::Disarm);
	}

	#[test]
	fn a_third_app_the_action_brings_forward_is_sent_back_like_the_target() {
		// Finder's ⌘O opens a file in TextEdit, which comes forward 100-220 ms
		// later while the user types on, with no click, chord or panel.
		let t0 = Instant::now();
		for flags in [NO_MODIFIERS, SHIFT, OPTION] {
			let mut guard = lease_at(t0, None);
			assert_eq!(
				guard.observe(PREVIOUS, Some(42), input(0, flags), t0 + ms(10)),
				FocusDecision::Observe
			);
			assert_eq!(
				guard.observe(THIRD, None, input(0, flags), t0 + ms(220)),
				FocusDecision::Restore,
				"flags {flags:#x}"
			);
			assert_eq!(
				guard.observe(PREVIOUS, Some(42), input(0, flags), t0 + ms(240)),
				FocusDecision::Observe
			);
		}
		// The third app holding the keyboard as it comes forward is no panel.
		let mut guard = lease_at(t0, None);
		assert_eq!(
			guard.observe(THIRD, None, keyboard_in(THIRD), t0 + ms(20)),
			FocusDecision::Restore
		);
		// A third app the user ⌘-Tabs or Spotlights to stays.
		let mut guard = lease_at(t0, None);
		assert_eq!(
			guard.observe(PREVIOUS, Some(42), input(0, COMMAND), t0 + ms(100)),
			FocusDecision::Observe
		);
		assert_eq!(
			guard.observe(THIRD, None, input(0, NO_MODIFIERS), t0 + ms(113)),
			FocusDecision::Disarm
		);
		let mut guard = lease_at(t0, None);
		let spotlight = ProcessSerialNumber { high: 0, low: 10 };
		assert_eq!(
			guard.observe(PREVIOUS, Some(42), keyboard_in(spotlight), t0 + ms(100)),
			FocusDecision::Observe
		);
		assert_eq!(
			guard.observe(THIRD, None, keyboard_in(THIRD), t0 + ms(116)),
			FocusDecision::Disarm
		);
		// The app picked from Spotlight takes the keyboard just before it is
		// listed in front: the panel sighting before it still counts.
		let lease = Mutex::new(lease_at(t0, None));
		sample_all(&lease, &[
			(PREVIOUS, keyboard_in(spotlight), t0 + ms(100)),
			(PREVIOUS, keyboard_in(THIRD), t0 + ms(110)),
			(THIRD, keyboard_in(THIRD), t0 + ms(115)),
		]);
		assert_eq!(
			lease
				.lock()
				.observe(THIRD, None, keyboard_in(THIRD), t0 + ms(120)),
			FocusDecision::Disarm
		);
	}

	#[test]
	fn the_target_is_sent_back_however_late_but_another_app_only_right_after_an_act() {
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		// Finder's ⌘O sent at 800 ms brings TextEdit forward 200 ms later.
		let opened = idle.sent_at(t0 + ms(800));
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(THIRD, None, opened, t0 + ms(1000)), FocusDecision::Restore);
		// The target activating itself 20 ms after the action's last key.
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(TARGET, None, opened, t0 + ms(820)), FocusDecision::Restore);
		// The target activating itself long after the action's last act, as
		// after a click in the user's busy app 700 ms into a held key: it is
		// sent back too, and so is an ⌥ or F-key switch to it, which shows no
		// click or ⌘/⌃.
		for signals in [idle, input(0, OPTION)] {
			let lease = Mutex::new(lease_at(t0, None));
			let late = signals.sent_at(t0 + ms(100));
			let visited =
				sample_all(&lease, &[(PREVIOUS, idle, t0 + ms(300)), (TARGET, late, t0 + ms(1400))]);
			assert!(!visited);
			let mut lease = lease.lock();
			assert_eq!(lease.observe(TARGET, None, late, t0 + ms(1500)), FocusDecision::Restore);
			assert!(lease.left_in_front(TARGET, late, t0 + ms(1600)));
		}
		// A cold launch from the Dock the user clicked well before, a Space swipe
		// or an ⌥ or F-key switcher to another app, or an unrelated alert: an app
		// other than the target coming forward long after the action's last act
		// is the user's or not the action's, and the guard stands down, leaving
		// it in front without failing the action.
		for signals in [clicked_at(t0 + ms(100)), input(0, OPTION)] {
			let lease = Mutex::new(lease_at(t0, None));
			let late = signals.sent_at(t0 + ms(100));
			let visited =
				sample_all(&lease, &[(PREVIOUS, idle, t0 + ms(300)), (THIRD, late, t0 + ms(1400))]);
			assert!(!visited);
			let mut lease = lease.lock();
			assert_eq!(lease.observe(THIRD, None, late, t0 + ms(1500)), FocusDecision::Disarm);
			assert!(!lease.left_in_front(THIRD, late, t0 + ms(1600)));
		}
		// The window is counted from when the app came forward, not from when a
		// later reading saw it: a hand-back refused for typing is asked again.
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(THIRD, None, opened, t0 + ms(1000)), FocusDecision::Restore);
		assert_eq!(guard.observe(THIRD, None, opened, t0 + ms(1600)), FocusDecision::Restore);
	}

	#[test]
	fn typing_through_a_target_self_activation_keeps_the_users_app_in_front() {
		let t0 = Instant::now();
		// A capital letter's Shift, Caps Lock, the Globe key, or ⌥ typing a
		// character on a German, Polish, French or Nordic layout.
		for flags in [NO_MODIFIERS, SHIFT, CAPS_LOCK, FN, OPTION] {
			let mut guard = lease_at(t0, None);
			assert_eq!(
				guard.observe(PREVIOUS, Some(42), input(0, flags), t0 + ms(10)),
				FocusDecision::Observe
			);
			// The target activates itself while the key is held.
			assert_eq!(
				guard.observe(TARGET, None, input(0, flags), t0 + ms(20)),
				FocusDecision::Restore,
				"flags {flags:#x}"
			);
			// It may do so again later in the same lease.
			assert_eq!(
				guard.observe(PREVIOUS, Some(42), input(0, NO_MODIFIERS), t0 + ms(30)),
				FocusDecision::Observe
			);
			assert_eq!(
				guard.observe(TARGET, None, input(0, SHIFT), t0 + ms(40)),
				FocusDecision::Restore
			);
		}

		// Shift or ⌥ pressed and released while the observer was blocked for
		// 500 ms in an AX probe, then the target activates itself right after
		// the action's click at 490 ms.
		let idle = input(0, NO_MODIFIERS);
		let clicked_by_action = idle.sent_at(t0 + ms(490));
		for flags in [SHIFT, OPTION] {
			let lease = Mutex::new(lease_at(t0, None));
			sample_all(&lease, &[
				(PREVIOUS, input(0, flags), t0 + ms(400)),
				(PREVIOUS, idle, t0 + ms(480)),
				(TARGET, clicked_by_action, t0 + ms(505)),
			]);
			assert_eq!(
				lease.lock().observe(TARGET, None, idle, t0 + ms(510)),
				FocusDecision::Restore,
				"flags {flags:#x}"
			);
		}
		// ⌘C early in the same stall: the chord is 400 ms old when the target
		// comes.
		let lease = Mutex::new(lease_at(t0, None));
		sample_all(&lease, &[
			(PREVIOUS, input(0, COMMAND), t0 + ms(100)),
			(PREVIOUS, idle, t0 + ms(110)),
			(TARGET, clicked_by_action, t0 + ms(505)),
		]);
		assert_eq!(lease.lock().observe(TARGET, None, idle, t0 + ms(510)), FocusDecision::Restore);

		// A chord or click that ended longer ago than the switch window picked
		// nothing the target's activation follows from.
		let late = t0 + USER_SWITCH_WINDOW + ms(1);
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(PREVIOUS, Some(42), input(1, COMMAND), t0), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, input(1, NO_MODIFIERS), late), FocusDecision::Restore);
		let mut guard = lease_at(t0 + ms(50), Some(t0));
		assert_eq!(guard.observe(TARGET, None, input(0, NO_MODIFIERS), late), FocusDecision::Restore);

		// The keyboard in the user's app, or taken by the target itself, is no
		// user switch either.
		for holder in [PREVIOUS, TARGET] {
			let mut guard = lease_at(t0, None);
			assert_eq!(
				guard.observe(PREVIOUS, Some(42), keyboard_in(holder), t0 + ms(10)),
				FocusDecision::Observe
			);
			assert_eq!(
				guard.observe(TARGET, None, keyboard_in(TARGET), t0 + ms(20)),
				FocusDecision::Restore
			);
		}
	}

	#[test]
	fn a_click_chord_or_spotlight_right_before_the_target_comes_forward_is_the_users_switch() {
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		// ⌘-Tab: ⌘ held at the last poll, released just before the target came
		// forward (13 ms apart on a VM).
		let mut guard = lease_at(t0, None);
		assert_eq!(
			guard.observe(PREVIOUS, Some(42), input(0, COMMAND), t0 + ms(100)),
			FocusDecision::Observe
		);
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(113)), FocusDecision::Disarm);
		assert_eq!(
			guard.observe(TARGET, None, idle, t0 + ms(1000)),
			FocusDecision::Disarm,
			"a switch disarms the lease for good"
		);

		// ⌘ or ⌃ still held as the target comes forward (⌘-H, Spaces,
		// launchers).
		for flags in [COMMAND, CONTROL] {
			let mut guard = lease_at(t0, None);
			assert_eq!(
				guard.observe(TARGET, None, input(0, flags), t0 + ms(10)),
				FocusDecision::Disarm,
				"flags {flags:#x}"
			);
		}

		// A whole ⌘-Tab while the observer was blocked in an AX probe: it never
		// saw ⌘ held, but the sampler did until its release.
		let lease = Mutex::new(lease_at(t0, None));
		sample_all(&lease, &[
			(PREVIOUS, input(0, COMMAND), t0 + ms(400)),
			(PREVIOUS, input(0, COMMAND), t0 + ms(500)),
			(TARGET, idle, t0 + ms(505)),
		]);
		assert_eq!(lease.lock().observe(TARGET, None, idle, t0 + ms(510)), FocusDecision::Disarm);

		// A click on the Dock or another window, seen by the poll that also sees
		// the target in front (a click seen earlier is in the test below).
		let mut guard = lease_at(t0, None);
		assert_eq!(
			guard.observe(TARGET, None, input(1, NO_MODIFIERS), t0 + ms(10)),
			FocusDecision::Disarm
		);

		// A click just before the action began, or a chord held as it began.
		let mut guard = lease_at(t0 + ms(50), Some(t0));
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(60)), FocusDecision::Disarm);
		let mut guard = BackgroundFocusLease::new(PREVIOUS, TARGET, Some(42), input(0, COMMAND), t0);
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(10)), FocusDecision::Disarm);

		// Spotlight: its panel has the keyboard while the user's app stays in
		// front, then Return brings the target forward (about 10 ms later on a
		// VM).
		let mut guard = lease_at(t0, None);
		assert_eq!(
			guard.observe(PREVIOUS, Some(42), keyboard_in(THIRD), t0 + ms(500)),
			FocusDecision::Observe
		);
		assert_eq!(
			guard.observe(TARGET, None, keyboard_in(TARGET), t0 + ms(525)),
			FocusDecision::Disarm
		);
	}

	#[test]
	fn a_click_placed_in_the_users_app_does_not_let_the_target_keep_the_front() {
		let t0 = Instant::now();
		// The user clicks in their own app, a menu of it included, and the
		// target activates itself right after: it is sent back.
		let mut guard = lease_at(t0, None);
		let own = clicked_at(t0 + ms(5)).in_user_app();
		assert_eq!(guard.observe(PREVIOUS, Some(42), own, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, own, t0 + ms(100)), FocusDecision::Restore);
		// The same click just before the action began.
		let mut guard = BackgroundFocusLease::new(
			PREVIOUS,
			TARGET,
			Some(42),
			clicked_at(t0).in_user_app(),
			t0 + ms(50),
		);
		// A later reading still counts that click, now too old to place.
		assert_eq!(guard.observe(TARGET, None, clicked_at(t0), t0 + ms(60)), FocusDecision::Restore);
		// A click outside the user's app, or one no reading placed in time,
		// may be the one that picked the target: it stays in front.
		let mut guard = lease_at(t0, None);
		let click = clicked_at(t0 + ms(5));
		assert_eq!(guard.observe(PREVIOUS, Some(42), click, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, click, t0 + ms(100)), FocusDecision::Disarm);
		assert_eq!(guard.observe(TARGET, None, click, t0 + ms(1000)), FocusDecision::Disarm);
	}

	#[test]
	fn a_click_placed_in_the_users_app_after_a_reading_counted_it_still_sends_the_target_back() {
		// The click placer's AX hit-test, off the switch sampler, is still
		// running when a reading first sees the user's click in their own app:
		// that reading counts it as a click elsewhere. The placement arrives with
		// the target activating itself.
		let t0 = Instant::now();
		let click = clicked_at(t0 + ms(5));
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(PREVIOUS, Some(42), click, t0 + ms(10)), FocusDecision::Observe);
		let placed = click.in_user_app();
		assert_eq!(guard.observe(TARGET, None, placed, t0 + ms(60)), FocusDecision::Restore);
		// A click elsewhere before it still counts once it is taken back.
		let mut guard = lease_at(t0, None);
		let own = SwitchSignals::new([2, 2, 0, 0, 0, 0], Some(t0 + ms(40)), NO_MODIFIERS, None);
		assert_eq!(guard.observe(PREVIOUS, Some(42), click, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(PREVIOUS, Some(42), own, t0 + ms(45)), FocusDecision::Observe);
		let placed = own.in_user_app();
		assert_eq!(guard.observe(TARGET, None, placed, t0 + ms(60)), FocusDecision::Disarm);
	}

	#[test]
	fn the_switch_sampler_sees_what_a_blocked_observer_misses() {
		// The observer polls at 10 ms and next at 700 ms, after an AX probe's
		// 0.5 s timeout; by then any switch during the stall is older than the
		// switch window, so only the sampler's readings can show it.
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		let late = t0 + ms(700);
		let after = |readings: &[(ProcessSerialNumber, SwitchSignals, Instant)]| {
			let lease = Mutex::new(lease_at(t0, None));
			let decision = lease.lock().observe(PREVIOUS, Some(42), idle, t0 + ms(10));
			assert_eq!(decision, FocusDecision::Observe);
			let visited = sample_all(&lease, readings);
			(lease, visited)
		};
		// Readings after one click at 15 ms, with `flags` held.
		let since_click =
			|flags| SwitchSignals::new([1, 1, 0, 0, 0, 0], Some(t0 + ms(15)), flags, None);
		let clicked = since_click(NO_MODIFIERS);

		// The user clicked the target forward.
		let (lease, _) = after(&[(TARGET, clicked, t0 + ms(20))]);
		assert_eq!(lease.lock().observe(TARGET, None, clicked, late), FocusDecision::Disarm);
		// The target coming forward long after the click is the action's doing.
		let (lease, _) = after(&[(PREVIOUS, clicked, t0 + ms(20)), (TARGET, clicked, t0 + ms(400))]);
		assert_eq!(lease.lock().observe(TARGET, None, clicked, late), FocusDecision::Restore);

		// An ⌥-Space launcher took the keyboard, and the user typed the
		// target's name and pressed Return.
		let (lease, _) = after(&[
			(PREVIOUS, keyboard_in(THIRD), t0 + ms(105)),
			(PREVIOUS, keyboard_in(THIRD), t0 + ms(400)),
			(TARGET, keyboard_in(TARGET), t0 + ms(405)),
		]);
		assert_eq!(
			lease
				.lock()
				.observe(TARGET, None, keyboard_in(TARGET), late),
			FocusDecision::Disarm
		);
		// An app the action brings forward can take the keyboard a moment before
		// `WindowServer` lists it in front: that is no panel it was picked from.
		let (lease, _) = after(&[
			(PREVIOUS, keyboard_in(THIRD), t0 + ms(400)),
			(THIRD, keyboard_in(THIRD), t0 + ms(405)),
		]);
		assert_eq!(
			lease.lock().observe(THIRD, None, keyboard_in(THIRD), late),
			FocusDecision::Restore
		);

		// The user clicked the target forward and ⌘-Tabbed back to their app:
		// the observer never saw the target in front, but the visit stands.
		let (lease, visited) = after(&[
			(TARGET, clicked, t0 + ms(20)),
			(TARGET, since_click(COMMAND), t0 + ms(300)),
			(PREVIOUS, clicked, t0 + ms(305)),
		]);
		assert!(visited, "the sampler publishes the visit");
		assert_eq!(lease.lock().observe(PREVIOUS, Some(42), clicked, late), FocusDecision::Disarm);
		assert!(lease.lock().visited);
		// The target's own activation, gone again before the observer's next
		// poll, is no visit.
		let (lease, visited) = after(&[(TARGET, idle, t0 + ms(20)), (PREVIOUS, idle, t0 + ms(40))]);
		assert!(!visited);
		assert_eq!(lease.lock().observe(PREVIOUS, Some(42), idle, late), FocusDecision::Observe);
	}

	#[test]
	fn an_app_the_action_left_in_front_at_the_end_is_an_error_only_without_a_user_switch() {
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		// The target, or a third app the action opened something in, is in
		// front: input may have landed there.
		assert!(lease_at(t0, None).left_in_front(TARGET, idle, t0 + ms(10)));
		assert!(lease_at(t0, None).left_in_front(THIRD, idle, t0 + ms(10)));
		// The user switched to it just as the action ended.
		assert!(!lease_at(t0, None).left_in_front(TARGET, input(0, COMMAND), t0 + ms(10)));
		assert!(!lease_at(t0, None).left_in_front(TARGET, keyboard_in(THIRD), t0 + ms(10)));
		// The user's app is in front.
		assert!(!lease_at(t0, None).left_in_front(PREVIOUS, idle, t0 + ms(10)));
	}

	#[test]
	fn a_window_appearing_in_a_windowless_front_app_is_a_user_focus_change() {
		// Finder in front after a click on the desktop: no key window to restore.
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		let lease = || BackgroundFocusLease::new(PREVIOUS, TARGET, None, idle, t0);
		let mut guard = lease();
		assert_eq!(guard.observe(PREVIOUS, None, idle, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(20)), FocusDecision::Restore);

		// The user opened a Finder window meanwhile: hands off.
		let mut guard = lease();
		assert_eq!(guard.observe(PREVIOUS, Some(43), idle, t0 + ms(10)), FocusDecision::Disarm);
		assert_eq!(guard.observe(TARGET, None, idle, t0 + ms(20)), FocusDecision::Disarm);
	}

	#[test]
	fn a_visit_to_the_target_is_kept_after_the_user_leaves_it() {
		let t0 = Instant::now();
		let clicked = input(1, NO_MODIFIERS);
		// The user clicks the target, then goes back to their app.
		let mut guard = lease_at(t0, None);
		guard.observe(TARGET, None, clicked, t0 + ms(10));
		guard.observe(PREVIOUS, Some(42), clicked, t0 + ms(20));
		assert!(guard.visited);
		// After the user clicks a third app forward the lease stands down, yet
		// still sees the user come to the target.
		let mut guard = lease_at(t0, None);
		guard.observe(THIRD, None, clicked, t0 + ms(10));
		assert!(!guard.visited);
		guard.observe(TARGET, None, clicked, t0 + ms(500));
		assert!(guard.visited);
		// The target's own activation, sent back even while the user types, is
		// not a visit.
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(TARGET, None, input(0, SHIFT), t0 + ms(10)), FocusDecision::Restore);
		assert!(!guard.visited);
	}

	#[test]
	fn a_front_app_without_a_key_window_is_restored_only_when_nothing_is_lost() {
		let unread = || -> Option<bool> { panic!("a known key window needs no window scan") };
		let unasked = || -> bool { panic!("a known key window needs no focus read") };
		assert_eq!(restorable_key(Some(42), unasked, unread, unread), Some(UserKey::Window(42)));
		// Finder after a click on its desktop, with its windows still open: its
		// focused window is the desktop, which is no window, and keeps focus.
		assert_eq!(restorable_key(None, || true, unread, unread), Some(UserKey::OutsideWindows));
		// TextEdit after closing its last document.
		let inside = || false;
		assert_eq!(
			restorable_key(None, inside, || Some(false), || Some(false)),
			Some(UserKey::Windowless)
		);
		// Windows that AX or WindowServer reports, or an unreadable answer,
		// refuse.
		assert_eq!(restorable_key(None, inside, || Some(true), || Some(false)), None);
		assert_eq!(restorable_key(None, inside, || Some(false), || Some(true)), None);
		assert_eq!(restorable_key(None, inside, || None, || Some(false)), None);
		assert_eq!(restorable_key(None, inside, || Some(false), || None), None);
	}

	#[test]
	fn takeover_in_the_users_own_app_refuses_focus_it_cannot_put_back() {
		let outside = Some(UserKey::OutsideWindows);
		assert_eq!(takeover_key(outside, false), Ok(None));
		assert!(takeover_key(outside, true).is_err_and(|why| why.contains("outside every window")));
		assert_eq!(takeover_key(Some(UserKey::Window(42)), true), Ok(Some(42)));
		assert_eq!(takeover_key(Some(UserKey::Windowless), true), Ok(None));
		assert!(takeover_key(None, false).is_err_and(|why| why.contains("previous key window")));
	}

	#[test]
	fn a_failed_action_still_settles_under_the_guard() {
		// AXOpen in Chrome's Open panel fails with -25205, then Chrome comes
		// forward: the guard must still be watching.
		let started = Instant::now();
		let result: CoreResult<()> = run_then_settle(
			|| Err(DesktopError::ax_failed("AX action 'AXOpen' failed (AXError(-25205))")),
			|| Some(BACKGROUND_SETTLE),
		);
		assert!(started.elapsed() >= BACKGROUND_SETTLE);
		let error = result.expect_err("the action failed");
		assert_eq!(
			(error.code, error.message.as_str()),
			(ErrorCode::AxFailed, "AX action 'AXOpen' failed (AXError(-25205))")
		);
	}

	#[test]
	fn a_cancel_once_the_input_is_out_keeps_it_through_the_settle() {
		// Escape or an abort arriving once takeover's keys are out.
		let source = control::CancellationSource::default();
		let token = source.token();
		let result = control::with_token_for_test(&token, || {
			run_then_settle(
				|| {
					source.cancel();
					Ok(7)
				},
				|| Some(FOREGROUND_SETTLE),
			)
		});
		assert_eq!(result.ok(), Some(7));
		assert!(token.check().is_err(), "the cancel still stops what follows");
	}

	/// The guard's view of a desktop where the target has just come forward over
	/// the user's app. `WindowServer` puts the user's app back, except that the
	/// first request is refused for input the user gives after the guard's
	/// check, which leaves `refused_for` as the signals the next poll reads.
	/// Polls are 10 ms apart; an app comes forward of itself at `arrives`; the
	/// action and its settle end at `end`.
	struct FakeDesktop {
		clock:              Cell<Instant>,
		end:                Instant,
		front:              Cell<ProcessSerialNumber>,
		arrives:            Cell<Option<(Instant, ProcessSerialNumber)>>,
		signals:            Cell<SwitchSignals>,
		refused_for:        Cell<Option<SwitchSignals>>,
		after_hand_back:    Option<ProcessSerialNumber>,
		hand_backs:         Cell<usize>,
		keys:               std::cell::RefCell<Vec<u32>>,
		/// The key window the user's app reports.
		user_window:        u32,
		/// The app the user ⌘-Tabs to, with what the next reading sees of it,
		/// while that report is read.
		switch_on_key_read: Cell<Option<(ProcessSerialNumber, SwitchSignals)>>,
		/// How long that report takes to read.
		key_read_takes:     Duration,
		/// Refuses the next key-window request for the user's input after its
		/// timestamp: the app then in front, and what the next reading sees.
		refused_key_for:    Cell<Option<(ProcessSerialNumber, SwitchSignals)>>,
		/// Each order pass the guard made: whether it was the last, and
		/// whether the user's app was in front.
		order_passes:       std::cell::RefCell<Vec<(bool, bool)>>,
		/// Whether the user's key window covered the target at entry.
		has_order:          bool,
		/// Polls waited.
		polls:              Cell<u32>,
	}

	impl GuardedDesktop for FakeDesktop {
		fn front(&self) -> Option<ProcessSerialNumber> {
			Some(self.front.get())
		}

		fn user_key(&self) -> Option<u32> {
			self.clock.update(|v| v + self.key_read_takes);
			if let Some((front, signals)) = self.switch_on_key_read.take() {
				self.front.set(front);
				self.signals.set(signals);
			}
			Some(self.user_window)
		}

		fn now(&self) -> Instant {
			self.clock.get()
		}

		fn signals(&self, _now: Instant) -> SwitchSignals {
			self.signals.get()
		}

		fn event_clock(&self) -> u64 {
			7
		}

		fn hand_back(&self, _since: u64) -> CoreResult<FrontRequest> {
			self.hand_backs.update(|v| v + 1);
			if let Some(after) = self.refused_for.take() {
				self.signals.set(after);
				return Ok(FrontRequest::UserActed);
			}
			self.front.set(self.after_hand_back.unwrap_or(PREVIOUS));
			Ok(FrontRequest::Done)
		}

		fn restore_key(&self, key: u32, _since: u64) -> CoreResult<FrontRequest> {
			if let Some((front, after)) = self.refused_key_for.take() {
				self.front.set(front);
				self.signals.set(after);
				return Ok(FrontRequest::UserActed);
			}
			self.keys.borrow_mut().push(key);
			Ok(FrontRequest::Done)
		}

		fn describe(&self, psn: ProcessSerialNumber) -> String {
			format!("app {}", psn.low)
		}

		fn stopped(&self) -> bool {
			self.clock.get() >= self.end
		}

		fn wait(&self) {
			self.polls.update(|polls| polls + 1);
			self.step(ACTIVATION_POLL);
		}

		fn has_order(&self) -> bool {
			self.has_order
		}

		fn keep_order(&self, last: bool, still_kept: &dyn Fn() -> bool) -> CoreResult<()> {
			assert!(still_kept(), "a pass runs only while the order is kept");
			self
				.order_passes
				.borrow_mut()
				.push((last, self.front.get() == PREVIOUS));
			Ok(())
		}
	}

	impl FakeDesktop {
		fn step(&self, by: Duration) {
			let now = self.clock.get() + by;
			self.clock.set(now);
			if let Some((at, app)) = self.arrives.get()
				&& now >= at
			{
				self.arrives.set(None);
				self.front.set(app);
			}
		}
	}

	#[test]
	fn the_guard_skips_make_key_when_front_moves_after_hand_back() {
		let t0 = Instant::now();
		let desktop = FakeDesktop {
			clock:              Cell::new(t0 + ms(20)),
			end:                t0 + ms(20),
			front:              Cell::new(TARGET),
			arrives:            Cell::new(None),
			signals:            Cell::new(input(0, NO_MODIFIERS)),
			refused_for:        Cell::new(None),
			after_hand_back:    Some(THIRD),
			hand_backs:         Cell::new(0),
			keys:               std::cell::RefCell::default(),
			user_window:        42,
			switch_on_key_read: Cell::new(None),
			key_read_takes:     Duration::ZERO,
			refused_key_for:    Cell::new(None),
			order_passes:       std::cell::RefCell::default(),
			has_order:          false,
			polls:              Cell::new(0),
		};
		let lease = Mutex::new(lease_at(t0, None));
		assert!(guard_focus(&lease, &desktop, &AtomicBool::new(false)).is_err());
		assert_eq!(desktop.hand_backs.get(), 1);
		assert!(desktop.front.get() == THIRD);
		assert!(desktop.keys.into_inner().is_empty());
	}

	#[test]
	fn the_guard_asks_again_after_a_refusal_for_typing_but_not_for_a_switch() {
		let t0 = Instant::now();
		let idle = input(0, NO_MODIFIERS);
		// The target came forward 20 ms into the action while the user typed;
		// `WindowServer` refuses the guard's first hand-back for `input` the user
		// gave after the guard's check.
		let run = |input: SwitchSignals, has_order: bool, back: Option<Instant>| {
			let desktop = FakeDesktop {
				clock: Cell::new(t0 + ms(20)),
				end: t0 + ms(120),
				front: Cell::new(TARGET),
				arrives: Cell::new(back.map(|at| (at, PREVIOUS))),
				signals: Cell::new(idle),
				refused_for: Cell::new(Some(input)),
				after_hand_back: None,
				hand_backs: Cell::new(0),
				keys: std::cell::RefCell::default(),
				user_window: 42,
				switch_on_key_read: Cell::new(None),
				key_read_takes: Duration::ZERO,
				refused_key_for: Cell::new(None),
				order_passes: std::cell::RefCell::default(),
				has_order,
				polls: Cell::new(0),
			};
			let lease = Mutex::new(lease_at(t0, None));
			let visit = AtomicBool::new(false);
			let result = guard_focus(&lease, &desktop, &visit);
			assert!(result.is_ok(), "the guard ends without an error");
			let visited = visit.load(Ordering::Acquire);
			let passes = desktop.order_passes.take();
			let polls = desktop.polls.get();
			(
				desktop.front.get(),
				desktop.hand_backs.get(),
				desktop.keys.into_inner(),
				visited,
				passes,
				polls,
			)
		};
		// A key, a capital letter's Shift, a ⌃A or ⌘S, or a panel opened once
		// the target is in front picks no app: the guard asks again and the
		// user's app and key window are back, and from then on the windows
		// that covered the target are kept in front of it, through the last
		// poll.
		for typing in [idle, input(0, SHIFT), input(0, OPTION), input(0, CONTROL), keyboard_in(THIRD)]
		{
			let (front, hand_backs, keys, visited, passes, polls) = run(typing, true, None);
			assert!(front == PREVIOUS, "the user's app is back in front");
			assert_eq!((hand_backs, keys, visited), (2, vec![42], false));
			// The stacking is checked once a poll, and on every poll the user's
			// app is in front, not only the last.
			assert!(passes.len() > 1, "{} passes", passes.len());
			assert!(passes.len() <= polls as usize + 1, "{} passes in {polls} polls", passes.len());
			// With no order to keep, the guard polls as before and checks
			// nothing.
			let (_, _, _, _, none, polls) = run(typing, false, None);
			assert_eq!(none, vec![]);
			assert!(polls > 0);
			// Only polls that see the user's app in front keep the stacking:
			// the first ones, with the target in front, do not.
			assert!(passes.iter().all(|&(_, user_front)| user_front));
			assert_eq!(passes.last(), Some(&(true, true)), "the last poll checks the stacking");
			assert!(passes[..passes.len() - 1].iter().all(|&(last, _)| !last));
		}
		// A click after the check, into the target, say, chose it: it stays in
		// front, later steps of the input see the visit, and its window keeps
		// the place the user gave it.
		let (front, hand_backs, keys, visited, passes, _) = run(clicked_at(t0 + ms(21)), true, None);
		assert!(front == TARGET, "the target the user chose stays in front");
		assert_eq!((hand_backs, keys, visited, passes), (1, vec![], true, vec![]));
		// Their app coming back in front later does not re-arm it: nothing is
		// raised over what they chose.
		let (front, _, _, visited, passes, _) = run(clicked_at(t0 + ms(21)), true, Some(t0 + ms(60)));
		assert!(front == PREVIOUS, "the user went back to their app");
		assert_eq!((visited, passes), (true, vec![]));
	}

	#[test]
	fn a_window_the_user_clicked_in_their_app_is_kept_when_the_target_comes_forward() {
		let t0 = Instant::now();
		// The user clicks another window (43) of their app, which the guard
		// sees key before the target activates itself: the target is sent back.
		let mut guard = lease_at(t0, None);
		let own = clicked_at(t0 + ms(5)).in_user_app();
		assert_eq!(guard.observe(PREVIOUS, Some(43), own, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.key, Some(43));
		assert_eq!(guard.observe(TARGET, None, own, t0 + ms(30)), FocusDecision::Restore);
		// Another key window with no click of theirs in it, a window they
		// opened from the keyboard, say, still stands the guard down.
		let mut guard = lease_at(t0, None);
		let idle = input(0, NO_MODIFIERS);
		assert_eq!(guard.observe(PREVIOUS, Some(43), idle, t0 + ms(10)), FocusDecision::Disarm);
		// So does one opened long after their click, or a second change that
		// one click is taken to explain already.
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(PREVIOUS, Some(42), own, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(PREVIOUS, Some(43), own, t0 + ms(600)), FocusDecision::Disarm);
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(PREVIOUS, Some(43), own, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(PREVIOUS, Some(44), own, t0 + ms(20)), FocusDecision::Disarm);
		// The click's press and release seen on separate readings are still one
		// click.
		let mut guard = lease_at(t0, None);
		let down = SwitchSignals::new([1, 0, 0, 0, 0, 0], Some(t0 + ms(5)), NO_MODIFIERS, None);
		let up = clicked_at(t0 + ms(8)).in_user_app();
		assert_eq!(
			guard.observe(PREVIOUS, Some(43), down.in_user_app(), t0 + ms(10)),
			FocusDecision::Observe
		);
		assert_eq!(guard.observe(PREVIOUS, Some(43), up, t0 + ms(15)), FocusDecision::Observe);
		assert_eq!(guard.observe(PREVIOUS, Some(44), up, t0 + ms(20)), FocusDecision::Disarm);
		// A click already in the guard's first reading counts too.
		let own_at_start = clicked_at(t0).in_user_app();
		let mut guard =
			BackgroundFocusLease::new(PREVIOUS, TARGET, Some(42), own_at_start, t0 + ms(5));
		assert_eq!(
			guard.observe(PREVIOUS, Some(43), own_at_start, t0 + ms(10)),
			FocusDecision::Observe
		);
		// So does one the click placer reaches only after a reading counted it
		// as a click elsewhere.
		let mut guard = lease_at(t0, None);
		let click = clicked_at(t0 + ms(5));
		assert_eq!(guard.observe(PREVIOUS, Some(42), click, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(
			guard.observe(PREVIOUS, Some(43), click.in_user_app(), t0 + ms(20)),
			FocusDecision::Observe
		);
		// Even when its press and its release are both counted before the
		// placement arrives: the target coming forward is then sent back.
		let mut guard = lease_at(t0, None);
		let down = SwitchSignals::new([1, 0, 0, 0, 0, 0], Some(t0 + ms(5)), NO_MODIFIERS, None);
		let up = clicked_at(t0 + ms(8));
		assert_eq!(guard.observe(PREVIOUS, Some(42), down, t0 + ms(10)), FocusDecision::Observe);
		assert_eq!(guard.observe(PREVIOUS, Some(42), up, t0 + ms(15)), FocusDecision::Observe);
		let placed = up.in_user_app();
		assert_eq!(guard.observe(PREVIOUS, Some(43), placed, t0 + ms(20)), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, placed, t0 + ms(30)), FocusDecision::Restore);
	}

	#[test]
	fn a_press_placed_only_after_its_release_still_places_the_click() {
		let t0 = Instant::now();
		let placer = ClickPlacer::new(Some(1));
		let (down, up) = ([1, 0, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0]);
		let read = |buttons: [u32; 6], at: Instant| {
			let mut signals = SwitchSignals::new(buttons, Some(at), NO_MODIFIERS, None);
			signals.in_user_app = placer.in_user_app(buttons);
			signals
		};
		let mut guard = lease_at(t0, None);
		// The sampler counts the press and then its release while the press's
		// hit-test blocks; the hit-test finds the user's app only after both.
		assert_eq!(
			guard.observe(PREVIOUS, Some(42), read(down, t0 + ms(5)), t0 + ms(10)),
			FocusDecision::Observe
		);
		assert_eq!(
			guard.observe(PREVIOUS, Some(42), read(up, t0 + ms(8)), t0 + ms(15)),
			FocusDecision::Observe
		);
		placer.place_at(down, || true);
		// The placer's next round comes past `CLICK_PLACE`, where a hit-test
		// of the release would find nothing: the release keeps its press's
		// place.
		placer.place_at(up, || false);
		let placed = read(up, t0 + ms(8));
		assert_eq!(guard.observe(PREVIOUS, Some(43), placed, t0 + ms(60)), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, placed, t0 + ms(70)), FocusDecision::Restore);
		// A new press is hit-tested afresh.
		let again = [2, 1, 0, 0, 0, 0];
		placer.place_at(again, || false);
		assert!(!placer.in_user_app(again));
	}

	#[test]
	fn a_release_placed_with_its_press_takes_the_press_back_and_a_press_elsewhere_stays() {
		let t0 = Instant::now();
		let down = SwitchSignals::new([1, 0, 0, 0, 0, 0], Some(t0 + ms(5)), NO_MODIFIERS, None);
		let up = SwitchSignals::new([1, 1, 0, 0, 0, 0], Some(t0 + ms(60)), NO_MODIFIERS, None);
		// A reading counts the user's press before the tap delivers it; their
		// release comes with the click placed in their app: the target
		// activating itself is sent back.
		let mut guard = lease_at(t0, None);
		assert_eq!(guard.observe(PREVIOUS, Some(42), down, t0 + ms(6)), FocusDecision::Observe);
		let placed = up.in_user_app();
		assert_eq!(guard.observe(PREVIOUS, Some(42), placed, t0 + ms(61)), FocusDecision::Observe);
		assert_eq!(guard.observe(TARGET, None, placed, t0 + ms(100)), FocusDecision::Restore);
		// A press the tap placed elsewhere stays the user's pick, whatever a
		// later reading says, whether a reading saw it unplaced first or not:
		// dragged out of the target and dropped in the user's app, say.
		let elsewhere = down.placed_elsewhere();
		for readings in [&[down, elsewhere][..], &[elsewhere]] {
			let mut guard = lease_at(t0, None);
			for (i, &reading) in readings.iter().enumerate() {
				let at = t0 + ms(6 + i as u64);
				assert_eq!(guard.observe(PREVIOUS, Some(42), reading, at), FocusDecision::Observe);
			}
			let own = down.in_user_app();
			assert_eq!(guard.observe(PREVIOUS, Some(42), own, t0 + ms(10)), FocusDecision::Observe);
			assert_eq!(guard.observe(PREVIOUS, Some(42), placed, t0 + ms(61)), FocusDecision::Observe);
			assert_eq!(guard.observe(TARGET, None, placed, t0 + ms(100)), FocusDecision::Disarm);
		}
	}

	#[test]
	fn a_hand_back_restores_the_window_the_user_clicked_as_the_target_came_forward() {
		// The user's app, whose key window was 42 when the action began,
		// reports 43 once handed back, and the target came forward in the same
		// reading as `signals`.
		let t0 = Instant::now();
		let run = |signals: SwitchSignals, switch: Option<(ProcessSerialNumber, SwitchSignals)>| {
			let desktop = FakeDesktop {
				clock:              Cell::new(t0 + ms(20)),
				end:                t0 + ms(40),
				front:              Cell::new(TARGET),
				arrives:            Cell::new(None),
				signals:            Cell::new(signals),
				refused_for:        Cell::new(None),
				after_hand_back:    None,
				hand_backs:         Cell::new(0),
				keys:               std::cell::RefCell::default(),
				user_window:        43,
				switch_on_key_read: Cell::new(switch),
				key_read_takes:     Duration::ZERO,
				refused_key_for:    Cell::new(None),
				order_passes:       std::cell::RefCell::default(),
				// Window 42 covered the target when the action began.
				has_order:          true,
				polls:              Cell::new(0),
			};
			let lease = Mutex::new(lease_at(t0, None));
			let result = guard_focus(&lease, &desktop, &AtomicBool::new(false));
			assert!(result.is_ok(), "the guard ends without an error");
			let lease = lease.into_inner();
			let passes = desktop.order_passes.take().len();
			((desktop.front.get().low, desktop.keys.into_inner(), lease.key, lease.disarmed), passes)
		};
		let own = clicked_at(t0 + ms(15)).in_user_app();
		// A click in their app picked window 43: it is put back, and the lease
		// keeps it, so the next poll does not take it for a switch of theirs.
		// Window 42 is then no longer theirs to have kept in front: no order
		// pass raises it over the window they picked.
		let (picked, passes) = run(own, None);
		assert_eq!(picked, (PREVIOUS.low, vec![43], Some(43), false));
		assert_eq!(passes, 0, "window 42 is not raised over the window they picked");
		// With no click, the window the action began with is put back and kept
		// in front of the target; 43 turning up later in the user's app is
		// then their switch.
		let (kept, passes) = run(input(0, NO_MODIFIERS), None);
		assert_eq!(kept, (PREVIOUS.low, vec![42], Some(42), true));
		assert!(passes > 0, "window 42 is kept in front until the switch");
		// The user went to another app while their key window was read: no
		// window of the app they left is made key.
		assert_eq!(run(own, Some((THIRD, input(1, COMMAND)))).0, (THIRD.low, vec![], Some(42), true));
		// The target came forward again while that window was read: the next
		// hand-back still puts back the window the user clicked.
		assert_eq!(run(own, Some((TARGET, own))), ((PREVIOUS.low, vec![43], Some(43), false), 0));
	}

	#[test]
	fn a_takeover_puts_the_key_window_back_in_front_only_when_it_handed_the_keyboard_back() {
		use DesktopKeyboardReturn::{FrontOnly, HandedBack, Kept, LeftAsChosen, NotSent};
		let none = || UserChoice::None;
		assert!(hand_back_keeps_order(Some(HandedBack), true, none));
		// A switch away, or a click or shortcut of theirs after the request:
		// their choice stands.
		assert!(!hand_back_keeps_order(Some(HandedBack), false, none));
		assert!(!hand_back_keeps_order(Some(HandedBack), true, || UserChoice::Made));
		assert!(!hand_back_keeps_order(Some(HandedBack), true, || UserChoice::Pending));
		// Nothing was handed back, or the target was one of their app's windows.
		for keyboard in [None, Some(Kept), Some(FrontOnly), Some(LeftAsChosen), Some(NotSent)] {
			assert!(!hand_back_keeps_order(keyboard, true, || panic!("not asked")));
		}
	}

	#[test]
	fn a_switch_that_races_the_key_window_request_keeps_the_app_the_user_chose() {
		// The guard handed the user's app back; `WindowServer` then refuses its
		// key-window request for input of theirs after the request's timestamp.
		let t0 = Instant::now();
		let run = |refusal: (ProcessSerialNumber, SwitchSignals)| {
			let desktop = FakeDesktop {
				clock:              Cell::new(t0 + ms(20)),
				end:                t0 + ms(60),
				front:              Cell::new(TARGET),
				arrives:            Cell::new(None),
				signals:            Cell::new(input(0, NO_MODIFIERS)),
				refused_for:        Cell::new(None),
				hand_backs:         Cell::new(0),
				keys:               std::cell::RefCell::default(),
				user_window:        42,
				switch_on_key_read: Cell::new(None),
				key_read_takes:     Duration::ZERO,
				refused_key_for:    Cell::new(Some(refusal)),
				after_hand_back:    None,
				order_passes:       std::cell::RefCell::default(),
				has_order:          false,
				polls:              Cell::new(0),
			};
			let lease = Mutex::new(lease_at(t0, None));
			assert!(guard_focus(&lease, &desktop, &AtomicBool::new(false)).is_ok());
			let lease = lease.into_inner();
			(desktop.front.get().low, desktop.keys.into_inner(), lease.disarmed)
		};
		// A ⌘-Tab to a third app: no make-key records, and the app they chose
		// stays in front.
		assert_eq!(run((THIRD, input(1, COMMAND))), (THIRD.low, vec![], true));
		// Typing in their own app refuses only that instant: the window is put
		// back on the next poll.
		assert_eq!(run((PREVIOUS, input(0, NO_MODIFIERS))), (PREVIOUS.low, vec![42], false));
	}

	#[test]
	fn a_users_click_does_not_age_while_their_key_window_is_read() {
		// Reading the user's key window takes the accessibility timeout; it
		// reports window 43, which their click just before the read picked.
		let t0 = Instant::now();
		let desktop = FakeDesktop {
			clock:              Cell::new(t0 + ms(20)),
			end:                t0 + ms(30),
			front:              Cell::new(PREVIOUS),
			arrives:            Cell::new(None),
			signals:            Cell::new(clicked_at(t0 + ms(15)).in_user_app()),
			refused_for:        Cell::new(None),
			after_hand_back:    None,
			hand_backs:         Cell::new(0),
			keys:               std::cell::RefCell::default(),
			user_window:        43,
			switch_on_key_read: Cell::new(None),
			key_read_takes:     ms(600),
			refused_key_for:    Cell::new(None),
			order_passes:       std::cell::RefCell::default(),
			has_order:          false,
			polls:              Cell::new(0),
		};
		let lease = Mutex::new(lease_at(t0, None));
		assert!(guard_focus(&lease, &desktop, &AtomicBool::new(false)).is_ok());
		let lease = lease.into_inner();
		assert_eq!((lease.key, lease.disarmed), (Some(43), false));
	}

	#[test]
	fn a_switch_read_after_a_blocked_key_window_read_is_timed_after_it() {
		// A poll's read of the user's key window blocked from 20 ms to 620 ms;
		// they held ⌘ to switch meanwhile, and the target came forward at 630 ms
		// once ⌘ was up: their switch, not the target's own.
		let t0 = Instant::now();
		let mut guard = lease_at(t0, None);
		let held = input(0, COMMAND);
		assert_eq!(
			guard.observe_read(PREVIOUS, Some(42), t0 + ms(20), held, t0 + ms(620)),
			FocusDecision::Observe
		);
		let released = input(0, NO_MODIFIERS);
		assert_eq!(guard.observe(TARGET, None, released, t0 + ms(630)), FocusDecision::Disarm);
	}

	#[test]
	fn an_app_never_handed_back_before_the_action_ends_fails_it() {
		// The target, or a third app the action opened something in, came
		// forward on the action's last poll, and `WindowServer` refused the
		// hand-back for the user's typing: it keeps the user's keystrokes.
		let t0 = Instant::now();
		for brought in [TARGET, THIRD] {
			let desktop = FakeDesktop {
				clock:              Cell::new(t0 + ms(20)),
				end:                t0 + ms(20),
				front:              Cell::new(brought),
				arrives:            Cell::new(None),
				signals:            Cell::new(input(0, NO_MODIFIERS)),
				refused_for:        Cell::new(Some(input(0, SHIFT))),
				after_hand_back:    None,
				hand_backs:         Cell::new(0),
				keys:               std::cell::RefCell::default(),
				user_window:        42,
				switch_on_key_read: Cell::new(None),
				key_read_takes:     Duration::ZERO,
				refused_key_for:    Cell::new(None),
				order_passes:       std::cell::RefCell::default(),
				has_order:          false,
				polls:              Cell::new(0),
			};
			let lease = Mutex::new(lease_at(t0, None));
			let result = guard_focus(&lease, &desktop, &AtomicBool::new(false));
			assert_eq!(desktop.hand_backs.get(), 1, "the guard asked once");
			let error = result.expect_err("the app is still in front");
			assert_eq!(error.code, ErrorCode::InputFailed, "process {}", brought.low);
			let names = format!("app {} came forward during the background action", brought.low);
			assert!(error.message.starts_with(&names), "{}", error.message);
			assert!(error.message.contains("still in front of app 7"), "{}", error.message);
		}
	}

	#[test]
	fn an_app_the_last_act_brings_forward_late_in_its_reflex_is_sent_back_before_the_guard_ends() {
		// The action's last act on its target, Finder's ⌘O say, returns at
		// `sent`, and `TextEdit` comes forward just inside the action reflex
		// after it, while the guard settles.
		let t0 = Instant::now();
		let sent = t0 + ms(100);
		let desktop = FakeDesktop {
			clock:              Cell::new(sent),
			end:                sent + BACKGROUND_SETTLE,
			front:              Cell::new(PREVIOUS),
			arrives:            Cell::new(Some((sent + ACTION_REFLEX - ms(10), THIRD))),
			signals:            Cell::new(input(0, NO_MODIFIERS).sent_at(sent)),
			refused_for:        Cell::new(None),
			after_hand_back:    None,
			hand_backs:         Cell::new(0),
			keys:               std::cell::RefCell::default(),
			user_window:        42,
			switch_on_key_read: Cell::new(None),
			key_read_takes:     Duration::ZERO,
			refused_key_for:    Cell::new(None),
			order_passes:       std::cell::RefCell::default(),
			has_order:          false,
			polls:              Cell::new(0),
		};
		let lease = Mutex::new(lease_at(t0, None));
		let result = guard_focus(&lease, &desktop, &AtomicBool::new(false));
		assert!(result.is_ok(), "the guard sent it back before it ended");
		assert_eq!((desktop.hand_backs.get(), desktop.keys.into_inner()), (1, vec![42]));
		assert!(desktop.front.get() == PREVIOUS, "the user's app is back in front");
	}

	#[test]
	fn an_app_picked_while_the_restoration_window_is_read_refuses_the_guard() {
		// The user picked another app, or the target itself, while the AX read
		// of their key window stalled for half a second: the guard starts too
		// late to see that switch, so it refuses before any input.
		let process = |psn: ProcessSerialNumber| FrontProcess { psn, pid: None };
		for picked in [THIRD, TARGET] {
			let front = Cell::new(PREVIOUS);
			let result = restoration_key_in_front(
				process(PREVIOUS),
				|| {
					front.set(picked);
					Some(UserKey::Window(42))
				},
				|| Some(process(front.get())),
			);
			assert_eq!(
				result.expect_err("the front app changed").code,
				ErrorCode::BackgroundUnavailable,
				"process {}",
				picked.low
			);
		}
		let key = |user_key| {
			restoration_key_in_front(process(PREVIOUS), || user_key, || Some(process(PREVIOUS)))
		};
		assert_eq!(key(Some(UserKey::Window(42))).ok(), Some(Some(42)));
		assert_eq!(key(Some(UserKey::Windowless)).ok(), Some(None));
		assert_eq!(
			key(None).expect_err("no restoration window").code,
			ErrorCode::BackgroundUnavailable
		);
	}

	#[test]
	fn only_the_exact_key_window_of_the_front_process_skips_activation() {
		let target = ProcessSerialNumber { high: 0, low: 7 };
		let other = ProcessSerialNumber { high: 0, low: 8 };
		assert!(preserves_exact_existing_focus(Some(target), target, Some(42), 42));
		assert!(!preserves_exact_existing_focus(Some(other), target, Some(42), 42));
		assert!(!preserves_exact_existing_focus(Some(target), target, Some(41), 42));
		assert!(!preserves_exact_existing_focus(Some(target), target, None, 42));
		assert!(!preserves_exact_existing_focus(None, target, Some(42), 42));
	}

	#[test]
	fn the_hand_back_timestamp_precedes_the_last_check() {
		use std::cell::RefCell;
		let steps = RefCell::new(Vec::new());
		let handed = request_after_check(
			|| {
				steps.borrow_mut().push("clock");
				7
			},
			|| {
				steps.borrow_mut().push("check");
				true
			},
			|since| {
				steps.borrow_mut().push("request");
				assert_eq!(since, 7, "the request carries the timestamp taken before the check");
				Ok(FrontRequest::UserActed)
			},
		);
		assert_eq!(handed.ok(), Some(Some(FrontRequest::UserActed)));
		assert_eq!(*steps.borrow(), ["clock", "check", "request"]);

		let unwanted =
			request_after_check(|| 7, || false, |_| panic!("no request once the check fails"));
		assert_eq!(unwanted.ok(), Some(None));
	}

	#[test]
	fn a_front_request_the_user_overtook_is_their_choice_not_an_error() {
		assert_eq!(front_request(0).ok(), Some(FrontRequest::Done));
		assert_eq!(front_request(EXPIRED_FRONT_REQUEST).ok(), Some(FrontRequest::UserActed));
		assert_eq!(
			front_request(-1)
				.expect_err("other failures stay errors")
				.code,
			ErrorCode::InputFailed
		);
	}

	#[test]
	fn a_user_click_before_the_hand_back_stands_out_from_takeovers_own_presses() {
		// Baseline taken before takeover's action posts anything.
		let before = PointerPresses { hid: [7, 2, u32::MAX], own: u32::MAX };
		// Takeover's own left click, counted by the HID counters too.
		let own_click = PointerPresses { hid: [8, 2, u32::MAX], own: 0 };
		assert!(!own_click.user_pressed_since(before));
		// A press noted but not yet counted by the HID counters.
		assert!(!PointerPresses { hid: [7, 2, u32::MAX], own: 0 }.user_pressed_since(before));
		// The user's click after the action, before the cleanup runs and before
		// the monitor counts it.
		let user_click = PointerPresses { hid: [8, 2, 0], own: 0 };
		assert!(user_click.user_pressed_since(before));
		assert!(PointerPresses { hid: [7, 3, u32::MAX], own: u32::MAX }.user_pressed_since(before));
	}

	#[test]
	fn only_pointer_presses_posted_to_the_hid_tap_count_as_omps() {
		let before = OWN_POINTER_PRESSES.load(Ordering::Acquire);
		for kind in [
			CGEventType::LeftMouseDown,
			CGEventType::RightMouseDown,
			CGEventType::OtherMouseDown,
			CGEventType::LeftMouseUp,
			CGEventType::MouseMoved,
			CGEventType::KeyDown,
			CGEventType::ScrollWheel,
		] {
			note_hid_post(kind);
		}
		assert_eq!(
			OWN_POINTER_PRESSES
				.load(Ordering::Acquire)
				.wrapping_sub(before),
			3
		);
	}

	#[test]
	fn takeover_hands_back_through_the_users_typing_but_not_their_click() {
		use std::cell::Cell;
		// The monitor saw the user type after each refused timestamp, and
		// nothing else changed: a fresh timestamp is asked for until it goes
		// through.
		let clock = Cell::new(0);
		let stamps = std::cell::RefCell::new(Vec::new());
		let handed = hand_back_through_typing(
			|| {
				clock.update(|v| v + 1);
				clock.get()
			},
			|| true,
			|since| since <= 1,
			|| true,
			|since| {
				stamps.borrow_mut().push(since);
				Ok(if since < 2 {
					FrontRequest::UserActed
				} else {
					FrontRequest::Done
				})
			},
		);
		assert_eq!(handed.ok(), Some(Some(FrontRequest::Done)));
		assert_eq!(*stamps.borrow(), [1, 2]);

		// A click after the refusal: the target stays the user's.
		let clicked = Cell::new(false);
		let requests = Cell::new(0);
		let handed = hand_back_through_typing(
			|| 1,
			|| !clicked.get(),
			|_| true,
			|| true,
			|_| {
				requests.update(|v| v + 1);
				clicked.set(true);
				Ok(FrontRequest::UserActed)
			},
		);
		assert_eq!(handed.ok(), Some(None));
		assert_eq!(requests.get(), 1);

		// A refusal the monitor has seen no typing for (a click or shortcut it
		// has not counted yet, or no monitor at all) stands after one request.
		let requests = Cell::new(0);
		let handed = hand_back_through_typing(
			|| 5,
			|| true,
			|_| false,
			|| true,
			|_| {
				requests.update(|v| v + 1);
				Ok(FrontRequest::UserActed)
			},
		);
		assert_eq!(handed.ok(), Some(Some(FrontRequest::UserActed)));
		assert_eq!(requests.get(), 1);

		// Typing never pauses: a bounded number of requests, then it gives up.
		let requests = Cell::new(0);
		let handed = hand_back_through_typing(
			|| 1,
			|| true,
			|_| true,
			|| true,
			|_| {
				requests.update(|v| v + 1);
				Ok(FrontRequest::UserActed)
			},
		);
		assert_eq!(handed.ok(), Some(Some(FrontRequest::UserActed)));
		assert_eq!(requests.get(), TAKEOVER_HAND_BACK_TRIES);
	}

	#[test]
	fn a_typing_retry_waits_for_the_monitor_to_classify_everything_counted() {
		use std::cell::{Cell, RefCell};
		// The monitor still has the arrow of a Control-Up queued: the typing it
		// saw (the Control) does not earn a retry.
		let requests = Cell::new(0);
		let handed = hand_back_through_typing(
			|| 1,
			|| true,
			|_| true,
			|| false,
			|_| {
				requests.update(|v| v + 1);
				Ok(FrontRequest::UserActed)
			},
		);
		assert_eq!(handed.ok(), Some(Some(FrontRequest::UserActed)));
		assert_eq!(requests.get(), 1);

		// The retry's own check waits for the monitor again after taking its
		// timestamp, and only then reads the user's choices.
		let steps = RefCell::new(Vec::new());
		let settles = Cell::new(0);
		let handed = hand_back_through_typing(
			|| {
				steps.borrow_mut().push("clock");
				1
			},
			|| {
				steps.borrow_mut().push("choices");
				true
			},
			|_| true,
			|| {
				steps.borrow_mut().push("settled");
				settles.update(|v| v + 1);
				settles.get() < 2
			},
			|_| {
				steps.borrow_mut().push("request");
				Ok(FrontRequest::UserActed)
			},
		);
		assert_eq!(handed.ok(), Some(None));
		assert_eq!(*steps.borrow(), ["clock", "choices", "request", "settled", "clock", "settled"]);
	}

	#[test]
	fn the_monitor_catches_up_once_it_has_seen_what_window_server_counted() {
		let baseline =
			MonitorProgress { counted: [4, 0, 0, 90, 30], seen: [2, 0, 0, u32::MAX, 7] };
		let caught_up = MonitorProgress { counted: [5, 0, 0, 92, 31], seen: [3, 0, 0, 1, 8] };
		assert!(caught_up.caught_up_since(baseline));
		// The Control-Up arrow is counted but not yet through the tap.
		let behind = MonitorProgress { counted: [5, 0, 0, 93, 31], seen: [3, 0, 0, 1, 8] };
		assert!(!behind.caught_up_since(baseline));
		// Takeover's own press and the user's click: the HID counters show one
		// more press, the user's, counted ahead of omp's still pending press,
		// and the monitor has not classified it yet.
		let click = MonitorProgress { counted: [5, 0, 0, 92, 31], seen: [2, 0, 0, 1, 8] };
		assert!(!click.caught_up_since(baseline));
		// Events only the tap sees (posted to the session) never hold it back.
		let ahead = MonitorProgress { counted: [4, 0, 0, 90, 30], seen: [2, 0, 0, 3, 7] };
		assert!(ahead.caught_up_since(baseline));
	}

	#[test]
	fn a_user_click_counted_ahead_of_takeovers_own_pending_press_still_counts() {
		// With Input Monitoring, the monitor's count decides only once it has
		// seen all `WindowServer` counted: a queued click or Control-Up counts
		// as the user's choice, before any hand-back timestamp is taken.
		use UserChoice::{Made, None, Pending};
		assert_eq!(takeover_user_choice(true, || false, || panic!(), || panic!()), Pending);
		assert_eq!(takeover_user_choice(true, || true, || true, || panic!()), Made);
		assert_eq!(takeover_user_choice(true, || true, || false, || panic!()), None);
		// Without it the tap sees nothing; the HID counters net of omp's own
		// presses are all there is.
		assert_eq!(takeover_user_choice(false, || panic!(), || panic!(), || false), None);
		assert_eq!(takeover_user_choice(false, || panic!(), || panic!(), || true), Made);
	}

	#[test]
	fn the_hand_back_makes_the_previous_window_key_whatever_its_app_reports() {
		use std::cell::{Cell, RefCell};

		use DesktopKeyboardReturn::{FrontOnly, HandedBack, Kept, LeftAsChosen, NotSent};
		let (previous, other) = (7, 9);
		let rekey = Cell::new(Some(FrontRequest::Done));
		// What the hand-back sent, in order, and what it says it did.
		let run = |previous_key, same_app, reported, since| {
			let acts = RefCell::new(Vec::new());
			let returned = give_key_back(
				previous_key,
				same_app,
				|| reported,
				|| since,
				|key| {
					acts.borrow_mut().push(("make key", key));
					Ok(())
				},
				|key| {
					acts.borrow_mut().push(("make key unless chosen", key));
					Ok(rekey.get())
				},
				|key| {
					acts.borrow_mut().push(("confirm", key));
					Ok(())
				},
			);
			(returned.ok(), acts.into_inner())
		};
		let rekeyed = (Some(HandedBack), vec![("make key", previous), ("confirm", previous)]);
		// An app brought back from behind the target has no key window, though
		// its AX answer names the previous one: the records always go out.
		assert_eq!(run(Some(previous), false, Some(previous), UserChoice::None), rekeyed);
		assert_eq!(run(Some(previous), false, Some(other), UserChoice::None), rekeyed);
		// An app that kept the front reports its key window truthfully; one
		// already key gets no records, which can clear Chromium's focus.
		assert_eq!(
			run(Some(previous), true, Some(previous), UserChoice::None),
			(Some(Kept), vec![("confirm", previous)])
		);
		assert_eq!(run(Some(previous), true, Some(other), UserChoice::None), rekeyed);
		// A click or shortcut after the request is the user's choice.
		assert_eq!(
			run(Some(previous), false, Some(previous), UserChoice::Made),
			(Some(LeftAsChosen), vec![])
		);
		// Typing the monitor has not caught up with is no choice: the window is
		// made key unless one shows without the monitor (`None`), or nothing
		// went for another reason (`UserActed`), which claims no choice.
		let pending = |outcome| {
			rekey.set(outcome);
			run(Some(previous), false, Some(previous), UserChoice::Pending)
		};
		let asked = ("make key unless chosen", previous);
		assert_eq!(
			pending(Some(FrontRequest::Done)),
			(Some(HandedBack), vec![asked, ("confirm", previous)])
		);
		assert_eq!(pending(None), (Some(LeftAsChosen), vec![asked]));
		assert_eq!(pending(Some(FrontRequest::UserActed)), (Some(NotSent), vec![asked]));
		// A previous app with no window gets only its front back.
		assert_eq!(run(None, false, Some(previous), UserChoice::None), (Some(FrontOnly), vec![]));
		// Without a hand-back, the user's own switch is named as theirs; an app
		// that came forward by itself is not.
		assert_eq!(left_alone(UserChoice::Made), Some(LeftAsChosen));
		assert_eq!(left_alone(UserChoice::Pending), Some(NotSent));
		assert_eq!(left_alone(UserChoice::None), None);
		// A rejected record or an unconfirmed window fails the hand-back.
		let rejected = give_key_back(
			Some(previous),
			false,
			|| Some(previous),
			|| UserChoice::None,
			|_| Err(DesktopError::input_failed("window 7 rejected its make-key record")),
			|_| panic!("the monitor caught up"),
			|_| panic!("nothing to confirm after a rejected record"),
		);
		assert!(rejected.is_err());
		let unconfirmed = give_key_back(
			Some(previous),
			false,
			|| Some(previous),
			|| UserChoice::None,
			|_| Ok(()),
			|_| panic!("the monitor caught up"),
			|_| Err(DesktopError::input_failed("window 7 could not be confirmed")),
		);
		assert!(unconfirmed.is_err());
	}

	#[test]
	fn typing_the_monitor_has_not_seen_still_gets_the_key_window_back_but_a_choice_wins() {
		use std::cell::{Cell, RefCell};

		use FrontRequest::{Done, UserActed};
		// Refusals while nothing shows a choice are typing: a fresh timestamp
		// each time, up to `TAKEOVER_HAND_BACK_TRIES` requests.
		let clock = Cell::new(0);
		let stamps = RefCell::new(Vec::new());
		let handed = rekey_unless_chosen(
			|| {
				clock.update(|v| v + 1);
				clock.get()
			},
			|| false,
			|| false,
			|| true,
			|since| {
				stamps.borrow_mut().push(since);
				Ok(if since < 3 { UserActed } else { Done })
			},
		);
		assert_eq!(handed.ok(), Some(Some(Done)));
		assert_eq!(*stamps.borrow(), [1, 2, 3]);
		let requests = Cell::new(0);
		let refused = |chose: bool, in_front: bool| {
			let checks = Cell::new(0);
			requests.set(0);
			rekey_unless_chosen(
				|| 1,
				|| {
					checks.update(|v| v + 1);
					checks.get() > 1 && chose
				},
				|| false,
				|| checks.get() == 1 || in_front,
				|_| {
					requests.update(|v| v + 1);
					Ok(UserActed)
				},
			)
			.ok()
		};
		assert_eq!(refused(false, true), Some(Some(UserActed)));
		assert_eq!(requests.get(), TAKEOVER_HAND_BACK_TRIES);
		// A choice after a refusal stops the requests and is named as one.
		assert_eq!(refused(true, true), Some(None));
		assert_eq!(requests.get(), 1);
		// Another app that came forward by itself is no choice of theirs.
		assert_eq!(refused(false, false), Some(Some(UserActed)));
		assert_eq!(requests.get(), 1);
		// A choice before the first request sends nothing.
		let handed = rekey_unless_chosen(
			|| 1,
			|| true,
			|| false,
			|| true,
			|_| panic!("no request after a choice"),
		);
		assert_eq!(handed.ok(), Some(None));
	}

	#[test]
	fn keys_the_monitor_has_not_reached_keep_the_records_back_without_naming_a_choice() {
		use FrontRequest::{Done, UserActed};
		// The keyboard as the records would go, after the front request went
		// out: ⌘ or ⌃ held (the switcher, or a text expander's ⌘V), seconds
		// since a modifier changed (a ⌃-→ whose arrow is still queued), a
		// function key down (a bare F3 opening Mission Control).
		let quiet = MODIFIER_QUIET.as_secs_f64();
		let rekey = |keys: (bool, f64, bool), chose: bool| {
			let front_sent = std::cell::Cell::new(false);
			let requests = std::cell::Cell::new(0);
			let front = hand_back_through_typing(
				|| 1,
				|| true,
				|_| false,
				|| true,
				|_| {
					front_sent.set(true);
					Ok(Done)
				},
			);
			assert_eq!(front.ok(), Some(Some(Done)));
			let handed = rekey_unless_chosen(
				|| 2,
				|| chose,
				|| front_sent.get() && keys_keep_records_back(keys.0, keys.1, keys.2),
				|| true,
				|_| {
					requests.update(|v| v + 1);
					Ok(Done)
				},
			);
			(handed.ok().flatten(), requests.get())
		};
		assert_eq!(rekey((false, quiet + 0.01, false), false), (Some(Done), 1));
		assert_eq!(rekey((true, quiet + 0.01, false), false), (Some(UserActed), 0));
		assert_eq!(rekey((false, quiet - 0.01, false), false), (Some(UserActed), 0));
		assert_eq!(rekey((false, quiet + 0.01, true), false), (Some(UserActed), 0));
		// A real choice alongside them is still named as one.
		assert_eq!(rekey((true, 0.0, true), true), (None, 0));
	}

	#[test]
	fn a_choice_during_the_call_keeps_the_records_back_only_where_the_app_never_left_the_front() {
		// Same app: a window the user picked at any point in the call stays
		// theirs, so the hand-back counts choices from entry and never reads
		// a later baseline.
		assert_eq!(choice_baseline(true, "entry", || panic!("no later baseline")), "entry");
		// Brought forward from behind the target: only choices after the
		// hand-back request count.
		assert_eq!(choice_baseline(false, "entry", || "request"), "request");
	}

	#[test]
	fn an_unconfirmed_key_window_names_what_held_focus_instead() {
		let focused = |id, title: Option<&str>, kind: &str| {
			KeyWindowSeen::Focused(Some(ax::WindowLabel {
				id,
				title: title.map(str::to_owned),
				kind: Some(kind.to_owned()),
			}))
		};
		let refusal = |wid, seen| unconfirmed_key_window(wid, &seen, ForegroundInput::Keys, |_| None);
		let prefix = "could not be confirmed as the exact frontmost key window: ";
		// Calendar's untitled recurring-event alert held key over its window 66.
		assert_eq!(
			refusal(66, focused(Some(93), None, "AXDialog")),
			format!("window 66 {prefix}its application's focused window is window 93 (AXDialog)")
		);
		assert_eq!(
			refusal(186, focused(Some(191), Some("Go to Folder"), "AXSheet")),
			format!(
				"window 186 {prefix}its application's focused window is window 191 \"Go to Folder\" \
				 (AXSheet)"
			)
		);
		assert_eq!(
			refusal(186, focused(None, Some("Open"), "AXSheet")),
			format!(
				"window 186 {prefix}its application's focused window \"Open\" (AXSheet) has no window \
				 id"
			)
		);
		assert_eq!(
			refusal(66, KeyWindowSeen::Focused(None)),
			format!("window 66 {prefix}its application reports no focused window")
		);
		assert_eq!(
			refusal(66, KeyWindowSeen::Front { pid: Some(367), name: Some("iTerm2".to_owned()) }),
			format!("window 66 {prefix}iTerm2 (pid 367) stayed the front application")
		);
		assert_eq!(
			refusal(66, KeyWindowSeen::Front { pid: Some(367), name: None }),
			format!("window 66 {prefix}pid 367 stayed the front application")
		);
		assert_eq!(
			refusal(66, KeyWindowSeen::Front { pid: None, name: None }),
			format!("window 66 {prefix}the front application could not be identified")
		);
	}

	#[test]
	fn a_suggestion_list_attached_to_the_focused_window_names_the_background_route() {
		// Safari's autofill list, window 62, hangs off its page window 46,
		// which keeps key.
		let seen = KeyWindowSeen::Focused(Some(ax::WindowLabel {
			id:    Some(46),
			title: Some("Probe login".to_owned()),
			kind:  None,
		}));
		let parents = |wid| (wid == 62).then_some(46);
		assert_eq!(
			unconfirmed_key_window(62, &seen, ForegroundInput::Pointer, parents),
			"window 62 could not be confirmed as the exact frontmost key window: its application's \
			 focused window is window 46 \"Probe login\"; window 62 is attached to that window and \
			 does not become key, as a suggestion list does not: a click without takeover reaches it \
			 in the background"
		);
		// A window attached elsewhere gets no route.
		assert!(
			!unconfirmed_key_window(70, &seen, ForegroundInput::Pointer, |_| Some(50))
				.contains("without takeover")
		);
		// Key takeover must not suggest a pointer route for the same attached
		// target.
		assert!(
			!unconfirmed_key_window(62, &seen, ForegroundInput::Keys, parents)
				.contains("without takeover")
		);
	}

	#[test]
	fn a_returning_takeover_hands_focus_back_after_typing_but_not_over_a_third_app() {
		use FocusAfterTakeover::{Elsewhere, Target};
		// The user clicked or pressed a shortcut while the target was front: a
		// returning takeover still hands focus back, an explicit one yields.
		assert!(hands_focus_back(true, true, Target));
		assert!(!hands_focus_back(false, true, Target));
		// With no such choice both hand focus back, whichever of the target's
		// windows the action left key (a document it opened, a sheet it closed).
		assert!(hands_focus_back(true, false, Target));
		assert!(hands_focus_back(false, false, Target));
		// A process the user switched to keeps focus either way.
		for (return_focus, user_chose) in [(true, true), (true, false), (false, false)] {
			assert!(!hands_focus_back(return_focus, user_chose, Elsewhere));
		}
	}

	const HOLD_USER: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 7 };
	const HOLD_BROWSER: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 8 };
	const HOLD_THIRD: ProcessSerialNumber = ProcessSerialNumber { high: 0, low: 9 };

	/// A hold reading with `front` in front and holding the keyboard.
	fn reading(front: ProcessSerialNumber, flags: u64) -> HoldInput {
		reading_at(front, flags, Instant::now())
	}

	fn reading_at(front: ProcessSerialNumber, flags: u64, at: Instant) -> HoldInput {
		HoldInput {
			at,
			clicked: false,
			picks: Picks { flags, front: Some(front), key_focus: Some(front) },
			logged: Some(PickEvidence::default()),
		}
	}

	fn hold() -> FrontHold {
		FrontHold::new(HOLD_USER, PickEvidence::default())
	}

	#[test]
	fn a_hold_sends_back_only_the_app_that_took_the_front_while_the_user_types() {
		let mut hold = hold();
		assert_eq!(hold.observe(HOLD_USER, &reading(HOLD_USER, SHIFT)), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::HandBack);
		assert_eq!(hold.observe(HOLD_USER, &reading(HOLD_USER, SHIFT)), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::HandBack);
		assert_eq!(hold.observe(HOLD_THIRD, &reading(HOLD_THIRD, 0)), HoldStep::Stop);
	}

	#[test]
	fn a_click_a_held_command_or_control_key_or_a_launcher_ends_a_hold() {
		let clicked = HoldInput { clicked: true, ..reading(HOLD_USER, 0) };
		for picking in [clicked, reading(HOLD_USER, COMMAND), reading(HOLD_USER, CONTROL)] {
			assert_eq!(hold().observe(HOLD_USER, &picking), HoldStep::Stop);
		}
		let mut hold = hold();
		assert_eq!(hold.observe(HOLD_USER, &reading(HOLD_USER, OPTION_MODIFIER)), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_THIRD, &reading(HOLD_THIRD, 0)), HoldStep::Stop);
	}

	#[test]
	fn an_app_picked_from_a_launcher_panel_stays_in_front() {
		// Spotlight held the keyboard over the user's app when omp's input read
		// it; the user picks the browser from it with Return.
		let before = PickEvidence { panels: [Some(HOLD_THIRD), None], ..PickEvidence::default() };
		let mut hold = FrontHold::new(HOLD_USER, before);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::Stop);
		// The panel opens during the hold.
		let mut hold = self::hold();
		let panel = HoldInput {
			picks: Picks { flags: 0, front: Some(HOLD_USER), key_focus: Some(HOLD_THIRD) },
			..reading(HOLD_USER, 0)
		};
		assert_eq!(hold.observe(HOLD_USER, &panel), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::Stop);
		// The browser itself taking the keyboard a moment before it is listed in
		// front is no panel.
		let mut hold = self::hold();
		let early = HoldInput {
			picks: Picks { flags: 0, front: Some(HOLD_USER), key_focus: Some(HOLD_BROWSER) },
			..reading(HOLD_USER, 0)
		};
		assert_eq!(hold.observe(HOLD_USER, &early), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::HandBack);
	}

	#[test]
	fn an_app_in_front_before_the_hold_began_goes_back_unless_a_command_or_control_key_was_held() {
		// Shift typed since the read, however long ago: still the browser's
		// doing.
		assert_eq!(hold().observe(HOLD_BROWSER, &reading(HOLD_BROWSER, SHIFT)), HoldStep::HandBack);
		// ⌘ held between the read and the hold: a ⌘-Tab finished before it began.
		let read = Instant::now();
		let chord = PickEvidence { chord: Some(read), ..PickEvidence::default() };
		let late = read + USER_SWITCH_WINDOW * 2;
		assert_eq!(
			FrontHold::new(HOLD_USER, chord).observe(HOLD_BROWSER, &reading_at(HOLD_BROWSER, 0, late)),
			HoldStep::Stop
		);
		// A chord typed in the user's own app before the browser came forward
		// later does not keep the browser in front.
		let mut hold = FrontHold::new(HOLD_USER, chord);
		assert_eq!(hold.observe(HOLD_USER, &reading_at(HOLD_USER, 0, late)), HoldStep::Wait);
		assert_eq!(
			hold.observe(HOLD_BROWSER, &reading_at(HOLD_BROWSER, 0, late + HOLD_POLL)),
			HoldStep::HandBack
		);
	}

	#[test]
	fn an_app_a_command_tab_picked_before_the_hold_stays_in_front_however_late_it_is_listed() {
		// ⌘ released just before the hold; its first reading still shows the
		// user's app, and the chosen app is listed in front a poll later.
		let released = Instant::now();
		let chord = PickEvidence { chord: Some(released), ..PickEvidence::default() };
		let mut hold = FrontHold::new(HOLD_USER, chord);
		let first = released + SWITCH_SAMPLE;
		assert_eq!(hold.observe(HOLD_USER, &reading_at(HOLD_USER, 0, first)), HoldStep::Wait);
		assert_eq!(
			hold.observe(HOLD_THIRD, &reading_at(HOLD_THIRD, 0, first + HOLD_POLL)),
			HoldStep::Stop
		);
	}

	fn pick_log(watch: Option<(Instant, Instant)>) -> PickLog {
		PickLog {
			watch_from:  watch.map(|(from, _)| from),
			watch_until: watch.map(|(_, until)| until),
			sampled_at:  watch.map(|(_, until)| until),
			sampling:    false,
			chord:       None,
			option:      None,
			panels:      [None; 2],
		}
	}

	#[test]
	fn the_pick_log_reports_only_what_came_after_the_read() {
		let start = Instant::now();
		let later = start + SWITCH_SAMPLE;
		let mut log = pick_log(Some((start, start + PICK_WATCH)));
		log.record(
			Picks { flags: COMMAND, front: Some(HOLD_USER), key_focus: Some(HOLD_THIRD) },
			start,
		);
		log.record(
			Picks { flags: SHIFT, front: Some(HOLD_USER), key_focus: Some(HOLD_BROWSER) },
			later,
		);
		let all = log.since(start, later).expect("watched since the read");
		assert!(all.chord == Some(start) && !all.option);
		assert!(all.panels == [Some(HOLD_BROWSER), Some(HOLD_THIRD)]);
		let after = log.since(later, later).expect("watched since the read");
		assert!(after.chord.is_none());
		assert!(after.panels == [Some(HOLD_BROWSER), None]);
	}

	#[test]
	fn the_pick_log_vouches_for_nothing_it_did_not_watch_without_a_break() {
		let read = Instant::now();
		// The watch ended before the hold asked: a ⌘-Tab after it went unseen.
		let ended = pick_log(Some((read, read + PICK_WATCH)));
		assert!(ended.since(read, read + PICK_WATCH + HOLD_POLL).is_none());
		// A later read restarted the sampler after a gap.
		let restarted = pick_log(Some((read + PICK_WATCH * 2, read + PICK_WATCH * 3)));
		assert!(
			restarted
				.since(read, read + PICK_WATCH * 2 + HOLD_POLL)
				.is_none()
		);
		assert!(pick_log(None).since(read, read).is_none());
		assert!(ended.since(read, read + PICK_WATCH).is_some());
		// The sampler could not start.
		let mut lost = pick_log(Some((read, read + PICK_WATCH)));
		lost.lose_sampler();
		assert!(lost.since(read, read).is_none());
	}

	#[test]
	fn the_pick_watch_is_extended_before_the_worker_can_be_delayed() {
		let read = Instant::now();
		let queued = (read + PICK_WATCH).checked_sub(SWITCH_SAMPLE).unwrap();
		let mut log = pick_log(Some((read, read + PICK_WATCH)));
		log.sampled_at = Some(queued);
		log.extend(read, queued, queued + Duration::from_millis(500));
		let started = read + PICK_WATCH + SWITCH_SAMPLE;
		// The sampler kept running while the worker was queued.
		log.sampled_at = Some(started);
		assert!(log.since(read, started).is_some());
	}

	#[test]
	fn the_pick_log_requires_recent_completed_samples_and_rejects_gaps() {
		let read = Instant::now();
		let mut log = pick_log(Some((read, read + PICK_WATCH)));
		log.sampled_at = Some(read);
		let stalled = read + SWITCH_SAMPLE * 3;
		assert!(log.since(read, stalled).is_none());
		log.record(reading(HOLD_USER, 0).picks, stalled);
		assert!(log.since(read, stalled).is_none());
		assert!(log.since(stalled, stalled).is_some());
	}

	#[test]
	fn the_pick_log_never_moves_modifier_or_panel_evidence_backwards() {
		let read = Instant::now();
		let newer = read + SWITCH_SAMPLE;
		let mut log = pick_log(Some((read, read + PICK_WATCH)));
		let picks = Picks {
			flags:     COMMAND | OPTION_MODIFIER,
			front:     Some(HOLD_USER),
			key_focus: Some(HOLD_THIRD),
		};
		log.record(picks, newer);
		log.record(picks, read);
		let evidence = log.since(newer, newer).unwrap();
		assert_eq!(evidence.chord, Some(newer));
		assert!(evidence.option);
		assert!(evidence.panels.contains(&Some(HOLD_THIRD)));
	}

	#[test]
	fn a_completed_chord_sampled_during_the_hold_stops_the_hand_back() {
		let mut hold = hold();
		let at = Instant::now();
		assert_eq!(hold.observe(HOLD_USER, &reading_at(HOLD_USER, 0, at)), HoldStep::Wait);
		let mut input = reading_at(HOLD_BROWSER, 0, at + SWITCH_SAMPLE);
		input.logged = Some(PickEvidence { chord: Some(at), ..PickEvidence::default() });
		assert_eq!(hold.observe(HOLD_BROWSER, &input), HoldStep::Stop);
		input.logged = None;
		assert_eq!(self::hold().observe(HOLD_BROWSER, &input), HoldStep::Stop);
	}

	#[test]
	fn a_launcher_used_after_a_hand_back_keeps_the_taker_it_picks_in_front() {
		// ⌥ held over the user's app (a launcher opening), then the browser
		// comes forward again.
		let mut hold = hold();
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::HandBack);
		assert_eq!(hold.observe(HOLD_USER, &reading(HOLD_USER, OPTION_MODIFIER)), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::Stop);
		// A launcher's panel holds the keyboard over the user's app, and the
		// user picks the browser from it.
		let mut hold = self::hold();
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::HandBack);
		let panel = HoldInput {
			picks: Picks { flags: 0, front: Some(HOLD_USER), key_focus: Some(HOLD_THIRD) },
			..reading(HOLD_USER, 0)
		};
		assert_eq!(hold.observe(HOLD_USER, &panel), HoldStep::Wait);
		assert_eq!(hold.observe(HOLD_BROWSER, &reading(HOLD_BROWSER, 0)), HoldStep::Stop);
	}

	/// A desktop where the browser is in front and each hand-back answers in
	/// turn: `(click_before_it, answer)`. It notes whether desktop control was
	/// free at every wait and owned at every hand-back; tests running it hold
	/// `OWNERSHIP_TEST`. `chord_at` holds ⌘ for that one reading (counted from
	/// 1), and from reading `over_at` on the hold's time is up.
	struct FakeHold {
		front:            Cell<ProcessSerialNumber>,
		clicked:          Cell<bool>,
		answers:          std::cell::RefCell<std::collections::VecDeque<(bool, FrontRequest)>>,
		polls:            Cell<u32>,
		free_at_waits:    Cell<bool>,
		owned_at_answers: Cell<bool>,
		inputs:           Cell<u32>,
		chord_at:         Option<u32>,
		over_at:          Option<u32>,
	}

	impl FakeHold {
		fn new(answers: &[(bool, FrontRequest)]) -> Self {
			Self {
				front:            Cell::new(HOLD_BROWSER),
				clicked:          Cell::new(false),
				answers:          std::cell::RefCell::new(answers.iter().copied().collect()),
				polls:            Cell::new(0),
				free_at_waits:    Cell::new(true),
				owned_at_answers: Cell::new(true),
				inputs:           Cell::new(0),
				chord_at:         None,
				over_at:          None,
			}
		}
	}

	impl HoldDesktop for FakeHold {
		fn front(&self) -> Option<ProcessSerialNumber> {
			Some(self.front.get())
		}

		fn input(&self) -> HoldInput {
			let n = self.inputs.get() + 1;
			self.inputs.set(n);
			let flags = if self.chord_at == Some(n) { COMMAND } else { 0 };
			HoldInput { clicked: self.clicked.get(), ..reading(self.front.get(), flags) }
		}

		fn event_clock(&self) -> u64 {
			u64::from(self.polls.get())
		}

		fn hand_back(&self, _since: u64) -> CoreResult<FrontRequest> {
			self
				.owned_at_answers
				.set(self.owned_at_answers.get() && control::own_focus().is_err());
			let (click, answer) = self
				.answers
				.borrow_mut()
				.pop_front()
				.expect("an expected hand-back");
			self.clicked.set(self.clicked.get() || click);
			if answer == FrontRequest::Done {
				self.front.set(HOLD_USER);
			}
			Ok(answer)
		}

		fn over(&self) -> bool {
			self.polls.get() >= 10 || self.over_at.is_some_and(|at| self.inputs.get() >= at)
		}

		fn wait(&self) {
			self
				.free_at_waits
				.set(self.free_at_waits.get() && control::own_focus().is_ok());
			self.polls.set(self.polls.get() + 1);
		}
	}

	#[test]
	fn a_click_between_the_last_check_and_the_hand_back_keeps_the_browser_in_front() {
		let _serial = control::OWNERSHIP_TEST.lock();
		// WindowServer refuses the hand-back the click overtook; the next reading
		// sees the click and ends the hold.
		let desktop = FakeHold::new(&[(true, FrontRequest::UserActed)]);
		assert_eq!(hold_front(&mut hold(), &desktop).unwrap(), 0);
		assert!(desktop.front.get() == HOLD_BROWSER);
		assert_eq!(desktop.polls.get(), 1, "the hold ended at the reading after the refusal");
	}

	#[test]
	fn a_hand_back_refused_for_typing_is_asked_again() {
		let _serial = control::OWNERSHIP_TEST.lock();
		let desktop = FakeHold::new(&[(false, FrontRequest::UserActed), (false, FrontRequest::Done)]);
		assert_eq!(hold_front(&mut hold(), &desktop).unwrap(), 1);
		assert!(desktop.front.get() == HOLD_USER);
	}

	#[test]
	fn a_hold_owns_desktop_control_only_while_it_asks_for_the_front_back() {
		let _serial = control::OWNERSHIP_TEST.lock();
		let desktop = FakeHold::new(&[(false, FrontRequest::Done)]);
		assert_eq!(hold_front(&mut hold(), &desktop).unwrap(), 1);
		assert_eq!(desktop.polls.get(), 10, "the hold waited out its time");
		assert!(desktop.owned_at_answers.get(), "control is owned for the request");
		assert!(desktop.free_at_waits.get(), "a computer task can start while the hold waits");
	}

	#[test]
	fn a_hold_asks_nothing_while_a_computer_task_owns_desktop_control() {
		let _serial = control::OWNERSHIP_TEST.lock();
		let source = control::CancellationSource::default();
		control::grant_for_test(&source);
		// No answers: a hand-back would panic.
		let desktop = FakeHold::new(&[]);
		let busy = hold_front(&mut hold(), &desktop).unwrap_err();
		source.release_control();
		assert_eq!(busy.code, ErrorCode::InputBusy);
		assert!(desktop.front.get() == HOLD_BROWSER);
	}

	#[test]
	fn a_command_key_only_the_hand_back_recheck_sees_ends_the_hold() {
		let _serial = control::OWNERSHIP_TEST.lock();
		// ⌘ is held at the recheck (reading 2) and released before the next
		// poll; no hand-back may follow (none is answered).
		let desktop = FakeHold { chord_at: Some(2), ..FakeHold::new(&[]) };
		assert_eq!(hold_front(&mut hold(), &desktop).unwrap(), 0);
		assert!(desktop.front.get() == HOLD_BROWSER);
		assert_eq!(desktop.polls.get(), 0, "the hold ended at the recheck");
	}

	#[test]
	fn no_hand_back_goes_out_once_the_hold_time_is_up_before_the_request() {
		let _serial = control::OWNERSHIP_TEST.lock();
		// The browser takes the front at the last reading in time; the time is
		// up by the recheck (none is answered).
		let desktop = FakeHold { over_at: Some(1), ..FakeHold::new(&[]) };
		assert_eq!(hold_front(&mut hold(), &desktop).unwrap(), 0);
		assert!(desktop.front.get() == HOLD_BROWSER);
	}

	#[test]
	fn a_target_pick_the_hid_counters_skip_still_picks_it() {
		// A remote tool posts the user's click on the target to the session
		// tap: the tap delivers it, the HID counters never count it, and the
		// target comes forward because of it. The HID state dates the user's
		// last click of their own seconds before.
		let t0 = Instant::now();
		let signals =
			|reading| SwitchSignals::of(reading, t0.checked_sub(ms(5000)), NO_MODIFIERS, None);
		let idle = signals(Reading { buttons: [0; 6], placed: Some(true), skipped: None });
		let pressed = signals(Reading {
			buttons: [1, 0, 0, 0, 0, 0],
			placed:  Some(false),
			skipped: Some(t0 + ms(10)),
		});
		let pick = |came: Duration| {
			let mut guard = lease_at(t0, None);
			assert_eq!(guard.observe(PREVIOUS, Some(42), idle, t0 + ms(1)), FocusDecision::Observe);
			assert_eq!(
				guard.observe(PREVIOUS, Some(42), pressed, t0 + ms(10)),
				FocusDecision::Observe
			);
			guard.observe(TARGET, None, pressed, t0 + ms(10) + came)
		};
		assert_eq!(pick(ms(40)), FocusDecision::Disarm);
		// The target coming forward on its own once that click is past the
		// switch window is still sent back.
		assert_eq!(pick(ms(300)), FocusDecision::Restore);
	}

	#[test]
	fn a_press_read_once_after_a_reading_gave_up_on_it_leaves_the_target_sent_back() {
		// The user's press at 10 ms, which `WindowServer` counts and a reading
		// gives up on at 70 ms before the tap delivers it: the journal reads
		// it once, whatever the tap delivers next.
		let t0 = Instant::now();
		let reading = |buttons, placed| Reading { buttons, placed, skipped: None };
		let idle = SwitchSignals::of(
			reading([0; 6], Some(true)),
			t0.checked_sub(ms(5000)),
			NO_MODIFIERS,
			None,
		);
		let pressed = |placed| {
			SwitchSignals::of(
				reading([1, 0, 0, 0, 0, 0], placed),
				Some(t0 + ms(10)),
				NO_MODIFIERS,
				None,
			)
		};
		let lease_after = |readings: &[(Option<bool>, Duration)]| {
			let mut guard = lease_at(t0, None);
			assert_eq!(guard.observe(PREVIOUS, Some(42), idle, t0 + ms(1)), FocusDecision::Observe);
			for &(placed, at) in [(None, ms(20)), (None, ms(70))].iter().chain(readings) {
				let decision = guard.observe(PREVIOUS, Some(42), pressed(placed), t0 + at);
				assert_eq!(decision, FocusDecision::Observe);
			}
			guard
		};
		// The tap delivers it in the user's app at 100 ms: the target coming
		// forward on its own right after is sent back.
		let mut guard = lease_after(&[(Some(true), ms(100))]);
		let decision = guard.observe(TARGET, None, pressed(Some(true)), t0 + ms(140));
		assert_eq!(decision, FocusDecision::Restore);
		// The trade-off: a remapping tool swallowed it, so it stays owed, and a
		// remote tool's press on the target at 1 s, posted to the session tap,
		// pays it off and adds no click; the target coming forward because of
		// it is sent back too, leaving the user's app in front.
		let mut guard = lease_after(&[(Some(true), ms(80)), (Some(false), ms(1000))]);
		let decision = guard.observe(TARGET, None, pressed(Some(false)), t0 + ms(1040));
		assert_eq!(decision, FocusDecision::Restore);
	}

	#[test]
	fn a_swallowed_press_given_up_with_the_target_in_front_leaves_it_sent_back() {
		// The user's press at 10 ms, which `WindowServer` counts and a remapping
		// tool swallows, while the target comes forward on its own. The reading
		// that gives up on the press at 70 ms places it in the user's app.
		let t0 = Instant::now();
		let idle = SwitchSignals::of(
			Reading { buttons: [0; 6], placed: Some(true), skipped: None },
			t0.checked_sub(ms(5000)),
			NO_MODIFIERS,
			None,
		);
		let pressed = |placed| {
			SwitchSignals::of(
				Reading { buttons: [1, 0, 0, 0, 0, 0], placed, skipped: None },
				Some(t0 + ms(10)),
				NO_MODIFIERS,
				None,
			)
		};
		let target_at = |placed, at| {
			let mut guard = lease_at(t0, None);
			assert_eq!(guard.observe(PREVIOUS, Some(42), idle, t0 + ms(1)), FocusDecision::Observe);
			let decision = guard.observe(PREVIOUS, Some(42), pressed(None), t0 + ms(20));
			assert_eq!(decision, FocusDecision::Observe);
			(guard.observe(TARGET, None, pressed(placed), t0 + at), guard)
		};
		// The target in front on that reading is sent back, and the guard
		// stays armed for the rest of the action.
		let (decision, guard) = target_at(Some(true), ms(70));
		assert_eq!(decision, FocusDecision::Restore);
		assert!(!guard.disarmed && !guard.visited);
		// The limit: while the press is undelivered it may be the user's click
		// on the target, so the target coming forward then is left in front.
		let (decision, guard) = target_at(None, ms(60));
		assert_eq!(decision, FocusDecision::Disarm);
		assert!(guard.disarmed && guard.visited);
	}
}
