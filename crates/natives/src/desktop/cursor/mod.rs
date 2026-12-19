//! The agent cursor: an animated pointer, separate from the user's, that shows
//! where agent input lands. Before each pointer action it glides from its last
//! spot to the target (Skydive's logarithmic timing, at most [`MAX_LEAD`]),
//! pulses and ripples on clicks, follows drags and gesture steps (leaving a
//! fading trail and a lit rim while the button is down), and fades after
//! idling.
//!
//! The overlay is click-through, never activates or takes focus, never moves
//! the real pointer and stays out of screen capture where the platform allows
//! it; elsewhere it is concealed before each capture. It is decoration: any
//! failure turns it off for the session ([`AgentCursor::available`]) and never
//! fails or blocks the input it announces.

mod drag;
mod motion;
mod sprite;

use std::{
	cell::RefCell,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
		mpsc,
	},
	thread,
	time::{Duration, Instant},
};

use drag::Marks;
use motion::{Frame, MAX_LEAD, Motion, Point};

use super::{CoreResult, DesktopWindow, OperationToken, backend::PointerEvent};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Scope {
	Display,
	Window { id: u64, pid: u32, origin: (i32, i32) },
	Hidden,
}

impl Scope {
	pub(super) fn window(window: &DesktopWindow) -> Self {
		if !cfg!(target_os = "macos") {
			return Self::Display;
		}
		match (window.id.parse::<u32>(), window.pid) {
			(Ok(id), Some(pid)) if id != 0 && pid != 0 => {
				Self::Window { id: id.into(), pid, origin: (window.x, window.y) }
			},
			_ => Self::Hidden,
		}
	}
}

#[cfg(target_os = "macos")]
#[path = "darwin.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "x11.rs"]
mod platform;
#[cfg(target_os = "linux")]
use platform::WindowId;
#[cfg(target_os = "linux")]
pub(super) use platform::{ServerId, owns_window};
#[cfg(not(target_os = "linux"))]
type WindowId = u32;
#[cfg(all(target_os = "linux", test))]
pub(super) use platform::tests::mapped_cursor;
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
	use super::{CoreResult, Surface};
	use crate::desktop::DesktopError;

	pub(super) fn available(_: Option<&str>) -> bool {
		false
	}

	pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
		Err(DesktopError::unsupported("no agent cursor overlay on this platform"))
	}
}

/// A missing fill selects the signature Pass palette. Stops are packed sRGB.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Appearance {
	pub dark: bool,
	pub fill: Option<[u32; 3]>,
}

/// A native overlay showing [`Frame`]s. Created, used and dropped on the
/// cursor's own thread.
trait Surface {
	/// Desktop input units per artwork point at the hotspot. Only Windows
	/// reports physical pixels instead of points on a scaled display.
	fn input_scale(&self, _frame: &Frame) -> f64 {
		1.0
	}
	/// Show `frame` with the drag's `marks`, moving, resizing to the marks'
	/// extent and redrawing the overlay as needed. The hotspot stays at the
	/// frame's point whatever the extent. A refresh redraws the last cue, not
	/// a new input position.
	fn show(
		&mut self,
		frame: &Frame,
		marks: &Marks,
		appearance: Appearance,
		scope: Scope,
		refresh: bool,
	) -> CoreResult<()>;
	/// Take the overlay off screen; returns once it no longer shows.
	fn hide(&mut self) -> CoreResult<()>;
	/// The system asks for reduced motion.
	fn reduced_motion(&self) -> bool;
	/// Screen capture leaves the overlay out by itself, so captures need not
	/// conceal it first.
	fn capture_excluded(&self) -> bool;
	/// Serve the overlay's own window events between frames.
	fn pump(&mut self) {}
	/// The overlay's native window identity, so captures and annotation
	/// visibility checks can distinguish it from other windows.
	fn window(&self) -> Option<WindowId> {
		None
	}
}

/// Native identities of this process's agent cursor overlays, registered while
/// each exists.
static WINDOWS: parking_lot::Mutex<Vec<WindowId>> = parking_lot::Mutex::new(Vec::new());

/// Window numbers display captures leave out so no agent cursor appears in
/// them (as Skydive's capture filter excludes its model cursor window).
#[cfg(any(target_os = "macos", windows))]
pub(in crate::desktop) fn capture_exclusions() -> Vec<u32> {
	WINDOWS.lock().clone()
}

#[cfg(windows)]
pub(super) use platform::owns_window;

thread_local! {
	/// The worker's cursor and token while `around_pointer` runs the backend.
	static POINTER: RefCell<Option<(AgentCursor, OperationToken)>> = const { RefCell::new(None) };
}

/// Shows an element click at its resolved global point: the cursor glides
/// there (bounded like [`AgentCursor::lead`]) and pulses, before the backend
/// posts the press. Does nothing outside [`AgentCursor::around_pointer`].
pub(in crate::desktop) fn announce_element_click(
	event: &PointerEvent,
	window: Option<&DesktopWindow>,
) {
	let PointerEvent::Click { x, y, count, .. } = *event else {
		return;
	};
	POINTER.with_borrow_mut(|scope| {
		if let Some((cursor, token)) = scope {
			cursor.lead((x, y), window.map_or(Scope::Hidden, Scope::window), token);
			cursor.click(count);
		}
	});
}

/// Start feedback after posting the press. Keep the guard through release.
/// Outside [`AgentCursor::around_pointer`] the guard does nothing.
pub(in crate::desktop) fn begin_drag(at: Point) -> Pressed {
	let held = POINTER.with_borrow_mut(|scope| {
		Pressed(
			scope
				.as_mut()
				.and_then(|(cursor, _)| cursor.sender(false).cloned()),
		)
	});
	held.dragged(at);
	held
}

/// Puts the cursor back when the pointer action ends, however it ends.
struct Restore<'a>(&'a mut AgentCursor);

impl Drop for Restore<'_> {
	fn drop(&mut self) {
		if let Some((cursor, _)) = POINTER.take() {
			*self.0 = cursor;
		}
	}
}

/// Keeps an overlay's identity in [`WINDOWS`] while it lives.
struct Registered(Option<WindowId>);

impl Registered {
	fn new(surface: &dyn Surface) -> Self {
		let window = surface.window();
		if let Some(id) = window {
			WINDOWS.lock().push(id);
		}
		Self(window)
	}
}

impl Drop for Registered {
	fn drop(&mut self) {
		if let Some(window) = self.0 {
			WINDOWS.lock().retain(|w| *w != window);
		}
	}
}

type Opener = Arc<dyn Fn() -> CoreResult<Box<dyn Surface>> + Send + Sync>;

enum Command {
	Lead(Point, Scope, mpsc::SyncSender<Duration>),
	Drag(Point),
	Track(Point, Scope),
	Press(bool),
	Click(u32),
	Conceal(mpsc::SyncSender<()>),
}

/// State shared by the session, its worker and the cursor thread.
#[derive(Default)]
pub(super) struct Shared {
	pub appearance: parking_lot::Mutex<Appearance>,
	failed:         AtomicBool,
	excluded:       AtomicBool,
	visible:        AtomicBool,
}

struct Driver {
	tx:     Option<mpsc::Sender<Command>>,
	thread: Option<thread::JoinHandle<()>>,
}

impl Drop for Driver {
	fn drop(&mut self) {
		// Disconnecting ends the loop; the thread hides and destroys the
		// overlay before it exits.
		self.tx = None;
		if let Some(thread) = self.thread.take() {
			let _ = thread.join();
		}
	}
}

/// The session's agent cursor. Disabled cursors and those whose overlay
/// failed do nothing.
pub(super) struct AgentCursor {
	enabled: bool,
	open:    Opener,
	shared:  Arc<Shared>,
	driver:  Option<Driver>,
}

impl Default for AgentCursor {
	/// A disabled cursor.
	fn default() -> Self {
		Self::new(false, Arc::default())
	}
}

/// Releases the button the cursor shows pressed when dropped, on every path
/// out of the press it covers.
#[derive(Default)]
pub(super) struct Pressed(Option<mpsc::Sender<Command>>);

impl Pressed {
	/// Report a submitted move in global desktop coordinates.
	pub(in crate::desktop) fn dragged(&self, at: Point) {
		if let Some(tx) = &self.0 {
			let _ = tx.send(Command::Drag(at));
		}
	}
}

impl Drop for Pressed {
	fn drop(&mut self) {
		if let Some(tx) = &self.0 {
			let _ = tx.send(Command::Press(false));
		}
	}
}

impl AgentCursor {
	/// The session's cursor, shown when `enabled` and the platform has an
	/// overlay.
	pub(super) fn new(enabled: bool, shared: Arc<Shared>) -> Self {
		Self::with_opener(enabled, Arc::new(platform::open), shared)
	}

	fn with_opener(enabled: bool, open: Opener, shared: Arc<Shared>) -> Self {
		Self { enabled, open, shared, driver: None }
	}

	/// Whether this session shows the cursor on the `backend` desktop: enabled,
	/// supported there, and its overlay has not failed.
	pub(super) fn available(&self, backend: Option<&str>) -> bool {
		self.enabled && !self.shared.failed.load(Ordering::Acquire) && platform::available(backend)
	}

	/// The cursor thread's queue, starting the thread when `start` (motion
	/// cues) and none runs; other cues only modify a cursor already shown.
	fn sender(&mut self, start: bool) -> Option<&mpsc::Sender<Command>> {
		if !self.enabled || self.shared.failed.load(Ordering::Acquire) {
			return None;
		}
		if self
			.driver
			.as_ref()
			.is_some_and(|d| d.thread.as_ref().is_some_and(|t| t.is_finished()))
		{
			self.driver = None;
			self.shared.failed.store(true, Ordering::Release);
			return None;
		}
		if self.driver.is_none() {
			if !start {
				return None;
			}
			let (tx, rx) = mpsc::channel();
			let open = Arc::clone(&self.open);
			let shared = Arc::clone(&self.shared);
			let thread = thread::Builder::new()
				.name("omp-agent-cursor".into())
				.spawn(move || run(&*open, &rx, &shared))
				.ok();
			let Some(thread) = thread else {
				self.shared.failed.store(true, Ordering::Release);
				return None;
			};
			self.driver = Some(Driver { tx: Some(tx), thread: Some(thread) });
		}
		self.driver.as_ref().and_then(|d| d.tx.as_ref())
	}

	fn send(&mut self, start: bool, command: Command) {
		if let Some(tx) = self.sender(start) {
			let _ = tx.send(command);
		}
	}

	/// Glide to `to` and wait until it arrives before the caller delivers
	/// input there. The whole wait, including opening the overlay on the first
	/// cue, is bounded by [`MAX_LEAD`] and ends early on cancellation.
	pub(super) fn lead(&mut self, to: Point, scope: Scope, token: &OperationToken) {
		let started = Instant::now();
		let (reply, glide) = mpsc::sync_channel(1);
		let Some(tx) = self.sender(true) else {
			return;
		};
		if tx.send(Command::Lead(to, scope, reply)).is_err() {
			return;
		}
		if let Ok(wait) = glide.recv_timeout(MAX_LEAD) {
			let left = (started + wait.min(MAX_LEAD)).saturating_duration_since(Instant::now());
			// The input that follows refuses on the same cancelled token, so
			// a cut-short wait is not this cue's to report.
			let _ = token.wait(left);
		}
		if token.check().is_err() {
			self.conceal();
		}
	}

	/// Show a click of `count` presses landing where the cursor is.
	pub(super) fn click(&mut self, count: u32) {
		self.send(false, Command::Click(count));
	}

	/// Show the button held until the returned guard drops.
	pub(super) fn press(&mut self) -> Pressed {
		let tx = self.sender(false).cloned();
		if let Some(tx) = &tx {
			let _ = tx.send(Command::Press(true));
		}
		Pressed(tx)
	}

	/// Show a button change of a gesture, which spans requests.
	pub(super) fn button(&mut self, down: bool) {
		self.send(false, Command::Press(down));
	}

	/// Follow a real-time gesture point without delaying it.
	pub(super) fn track(&mut self, to: Point, scope: Scope) {
		self.send(true, Command::Track(to, scope));
	}

	/// Let the backend report points as it resolves or submits them.
	pub(super) fn around_pointer<T>(
		&mut self,
		token: &OperationToken,
		send: impl FnOnce() -> T,
	) -> T {
		if !self.enabled {
			return send();
		}
		POINTER.set(Some((std::mem::take(self), token.clone())));
		let _restore = Restore(self);
		send()
	}

	/// Take the cursor off screen before a capture that would otherwise see
	/// it. Returns once it is hidden (bounded); a no-op when hidden already or
	/// when the overlay is excluded from capture.
	pub(super) fn conceal(&mut self) {
		if self.driver.is_none()
			|| self.shared.excluded.load(Ordering::Acquire)
			|| !self.shared.visible.load(Ordering::Acquire)
		{
			return;
		}
		let (reply, done) = mpsc::sync_channel(1);
		self.send(false, Command::Conceal(reply));
		let _ = done.recv_timeout(Duration::from_millis(500));
	}
}

/// Hides the overlay on any error, recording the failure for the session.
fn render(
	surface: &mut dyn Surface,
	motion: &mut Motion,
	marks: &mut Marks,
	scope: Scope,
	shared: &Shared,
	now: Instant,
	refresh: bool,
) -> bool {
	let result = match motion.frame(now) {
		Some(frame) => {
			let appearance = *shared.appearance.lock();
			marks.input_scale = surface.input_scale(&frame);
			motion.decorate(&frame, now, appearance, marks);
			surface
				.show(&frame, marks, appearance, scope, refresh && !motion.held())
				.map(|()| true)
		},
		None if shared.visible.load(Ordering::Acquire) => surface.hide().map(|()| false),
		None => Ok(false),
	};
	match result {
		Ok(visible) => {
			shared.visible.store(visible, Ordering::Release);
			true
		},
		Err(_) => false,
	}
}

/// The cursor thread: opens the overlay on the first cue, then animates until
/// the session drops its cursor.
fn run(
	open: &(dyn Fn() -> CoreResult<Box<dyn Surface>> + Send + Sync),
	rx: &mpsc::Receiver<Command>,
	shared: &Shared,
) {
	let Ok(first) = rx.recv() else {
		return;
	};
	let Ok(mut surface) = open() else {
		shared.failed.store(true, Ordering::Release);
		return;
	};
	let _registered = Registered::new(&*surface);
	shared
		.excluded
		.store(surface.capture_excluded(), Ordering::Release);
	let mut motion = Motion::new(Instant::now());
	motion.set_reduced(surface.reduced_motion());
	let mut marks = Marks::default();
	let mut next = Some(first);
	let mut scope = Scope::Display;
	let mut refresh = true;
	loop {
		let now = Instant::now();
		if let Some(command) = next.take() {
			// A click or release alone keeps the window-relative anchor. A point
			// anywhere in this batch places it anew, even if a click follows.
			if matches!(command, Command::Lead(..) | Command::Track(..) | Command::Drag(_)) {
				refresh = false;
			}
			if let Command::Lead(_, target, _) | Command::Track(_, target) = &command
				&& *target != scope
			{
				// A parked cursor follows its window. After a move, the old
				// global position is no longer a valid starting point either.
				scope = *target;
				motion = Motion::new(now);
				motion.set_reduced(surface.reduced_motion());
			}
			match command {
				Command::Lead(to, _, reply) => {
					let _ = reply.try_send(motion.lead(to, MAX_LEAD, now));
				},
				Command::Drag(at) => motion.drag(at, now),
				Command::Track(to, _) => motion.track(to, now),
				Command::Press(down) => motion.press(down, now),
				Command::Click(count) => motion.click(count, now),
				Command::Conceal(reply) => {
					motion.conceal();
					let hidden =
						render(&mut *surface, &mut motion, &mut marks, scope, shared, now, false);
					let _ = reply.try_send(());
					if !hidden {
						break;
					}
				},
			}
			// Apply every queued cue before drawing.
			if let Ok(command) = rx.try_recv() {
				next = Some(command);
				continue;
			}
		}
		if !render(&mut *surface, &mut motion, &mut marks, scope, shared, now, refresh) {
			break;
		}
		refresh = true;
		surface.pump();
		let mut wait = motion
			.next_wake(Instant::now())
			.map_or(Duration::from_millis(250), |at| at.saturating_duration_since(Instant::now()));
		if matches!(scope, Scope::Window { .. }) && shared.visible.load(Ordering::Acquire) {
			// A stationary pointer still has to follow a moved or closed window.
			wait = wait.min(motion::FRAME_INTERVAL);
		}
		let received = rx.recv_timeout(wait);
		match received {
			Ok(command) => next = Some(command),
			Err(mpsc::RecvTimeoutError::Timeout) => {},
			Err(mpsc::RecvTimeoutError::Disconnected) => {
				if shared.visible.load(Ordering::Acquire) {
					let _ = surface.hide();
					shared.visible.store(false, Ordering::Release);
				}
				return;
			},
		}
	}
	// A failed overlay stays off for the session.
	shared.failed.store(true, Ordering::Release);
	shared.visible.store(false, Ordering::Release);
	let _ = surface.hide();
}

/// Where each shown frame put the cursor, and whether it showed a click.
#[cfg(test)]
pub(super) type Shown = Arc<parking_lot::Mutex<Vec<((f64, f64), bool)>>>;

/// An enabled cursor whose overlay records what it shows, for worker tests.
#[cfg(test)]
pub(super) fn recording() -> (AgentCursor, Shown) {
	struct Recorder(Shown);
	impl Surface for Recorder {
		fn show(&mut self, f: &Frame, _: &Marks, _: Appearance, _: Scope, _: bool) -> CoreResult<()> {
			self.0.lock().push(((f.x, f.y), f.ripples[0].is_some()));
			Ok(())
		}

		fn hide(&mut self) -> CoreResult<()> {
			Ok(())
		}

		fn reduced_motion(&self) -> bool {
			false
		}

		fn capture_excluded(&self) -> bool {
			true
		}
	}
	let shown = Shown::default();
	let log = Arc::clone(&shown);
	let cursor = AgentCursor::with_opener(
		true,
		Arc::new(move || Ok(Box::new(Recorder(Arc::clone(&log))) as Box<dyn Surface>)),
		Arc::default(),
	);
	(cursor, shown)
}

#[cfg(test)]
mod tests {
	use parking_lot::Mutex;

	use super::*;
	use crate::desktop::{DesktopError, control::CancellationSource};

	#[derive(Clone, Debug, PartialEq)]
	enum Event {
		Show(Frame, Appearance, bool),
		Hide,
	}

	#[derive(Default)]
	struct Log {
		events:  Mutex<Vec<Event>>,
		opened:  Mutex<u32>,
		dropped: AtomicBool,
	}

	struct Fake {
		log:      Arc<Log>,
		excluded: bool,
		fail:     bool,
	}

	impl Surface for Fake {
		fn show(
			&mut self,
			frame: &Frame,
			_: &Marks,
			appearance: Appearance,
			_: Scope,
			refresh: bool,
		) -> CoreResult<()> {
			if self.fail {
				return Err(DesktopError::window_unavailable("overlay gone"));
			}
			self
				.log
				.events
				.lock()
				.push(Event::Show(*frame, appearance, refresh));
			Ok(())
		}

		fn hide(&mut self) -> CoreResult<()> {
			self.log.events.lock().push(Event::Hide);
			Ok(())
		}

		fn reduced_motion(&self) -> bool {
			false
		}

		fn capture_excluded(&self) -> bool {
			self.excluded
		}
	}

	impl Drop for Fake {
		fn drop(&mut self) {
			self.log.dropped.store(true, Ordering::Release);
		}
	}

	fn cursor(log: &Arc<Log>, excluded: bool, fail: bool) -> AgentCursor {
		let log = Arc::clone(log);
		AgentCursor::with_opener(
			true,
			Arc::new(move || {
				*log.opened.lock() += 1;
				Ok(Box::new(Fake { log: Arc::clone(&log), excluded, fail }) as Box<dyn Surface>)
			}),
			Arc::default(),
		)
	}

	fn token() -> (CancellationSource, OperationToken) {
		let source = CancellationSource::default();
		let token = source.token();
		(source, token)
	}

	fn shown(log: &Log) -> Vec<Frame> {
		log.events
			.lock()
			.iter()
			.filter_map(|e| match e {
				Event::Show(f, ..) => Some(*f),
				Event::Hide => None,
			})
			.collect()
	}

	#[test]
	fn a_stationary_overlay_follows_the_sessions_palette_and_reset() {
		let session = crate::desktop::DesktopSession::new(None).unwrap();
		let now = Instant::now();
		let mut motion = Motion::new(now);
		motion.lead((10.0, 10.0), MAX_LEAD, now);
		let mut surface = Fake { log: Arc::default(), excluded: true, fail: false };
		let tint = Appearance { dark: true, fill: Some([0x123456, 0x789abc, 0xdef012]) };
		for look in [tint, Appearance::default()] {
			session.set_agent_cursor_appearance(look.dark, look.fill.map(Into::into));
			assert!(render(
				&mut surface,
				&mut motion,
				&mut Marks::default(),
				Scope::Display,
				&session.core.cursor_state,
				now,
				false
			));
			assert!(
				matches!(surface.log.events.lock().pop(), Some(Event::Show(_, actual, _)) if actual == look)
			);
		}
	}

	#[test]
	fn lead_waits_for_the_glide_and_the_overlay_lands_on_the_target() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, true, false);
		let (_source, token) = token();
		c.lead((10.0, 10.0), Scope::Display, &token);
		let started = Instant::now();
		c.lead((610.0, 10.0), Scope::Display, &token);
		let waited = started.elapsed();
		let glide = motion::glide_duration(600.0, MAX_LEAD);
		assert!(waited >= glide, "input waits for the glide: {waited:?} < {glide:?}");
		assert!(waited < glide + Duration::from_millis(150), "bounded: {waited:?}");
		thread::sleep(motion::FRAME_INTERVAL * 3);
		let frames = shown(&log);
		let last = frames.last().unwrap();
		assert_eq!((last.x, last.y), (610.0, 10.0));
		assert!(frames.iter().any(|f| f.x > 10.0 && f.x < 610.0), "drawn in between");
		assert_eq!(*log.opened.lock(), 1, "one overlay per session");
	}

	#[test]
	fn switching_windows_neither_glides_across_the_desktop_nor_replays_the_click() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, true, false);
		let window = |id, x| Scope::Window { id, pid: 42, origin: (x, 0) };
		// A busy renderer can skip intermediate frames. Check the glide decision.
		let mut lead = |x, scope| {
			let (reply, wait) = mpsc::sync_channel(1);
			c.send(true, Command::Lead((x, 10.0), scope, reply));
			wait.recv().unwrap()
		};
		let reveal = lead(10.0, window(1, 0));
		assert_eq!(lead(610.0, window(1, 0)), motion::glide_duration(600.0, MAX_LEAD));
		assert_eq!(lead(730.0, window(1, 50)), reveal, "the window moved");
		c.click(1);
		c.track((900.0, 10.0), window(2, 50));
		drop(c);
		let frames = shown(&log);
		assert!(
			frames
				.iter()
				.all(|f| f.x <= 610.0 || f.x == 730.0 || f.x == 900.0)
		);
		let last = frames.last().unwrap();
		assert_eq!((last.x, last.y), (900.0, 10.0));
		assert!(last.ripples.iter().all(Option::is_none));
	}

	#[test]
	fn click_and_press_reach_the_overlay_and_the_guard_releases() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, true, false);
		let (_source, token) = token();
		c.lead((10.0, 10.0), Scope::Window { id: 1, pid: 42, origin: (0, 0) }, &token);
		{
			let _held = c.press();
			thread::sleep(Duration::from_millis(100));
			assert!(shown(&log).last().unwrap().press > 0.9, "held while the guard lives");
		}
		thread::sleep(Duration::from_millis(220));
		assert_eq!(shown(&log).last().unwrap().press, 0.0, "released on drop");
		// After the window moves, a gesture cleanup or click without a new
		// point must not place the cursor back at the old screen coordinates.
		let start = log.events.lock().len();
		c.button(false);
		c.click(1);
		drop(c);
		assert!(shown(&log).last().unwrap().ripples[0].is_some());
		assert!(
			!log.events.lock()[start..]
				.iter()
				.any(|e| matches!(e, Event::Show(_, _, false)))
		);
	}

	#[test]
	fn conceal_hides_synchronously_unless_capture_already_excludes_it() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, false, false);
		let (_source, token) = token();
		c.lead((5.0, 5.0), Scope::Display, &token);
		c.conceal();
		assert_eq!(log.events.lock().last(), Some(&Event::Hide), "hidden before returning");

		let excluded = Arc::new(Log::default());
		let mut c = cursor(&excluded, true, false);
		c.lead((5.0, 5.0), Scope::Display, &token);
		c.conceal();
		assert!(!excluded.events.lock().contains(&Event::Hide), "no conceal when excluded");
	}

	#[test]
	fn overlay_failure_turns_the_cursor_off_without_failing_or_delaying_input() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, false, true);
		let (_source, token) = token();
		c.lead((5.0, 5.0), Scope::Display, &token);
		thread::sleep(Duration::from_millis(50));
		let started = Instant::now();
		c.lead((900.0, 5.0), Scope::Display, &token);
		c.click(1);
		let _held = c.press();
		assert!(started.elapsed() < Duration::from_millis(20), "no wait once failed");
		assert!(!c.available(Some("quartz")));
		assert!(log.dropped.load(Ordering::Acquire), "failed overlay destroyed");

		let refused = Arc::new(Log::default());
		let opened = Arc::clone(&refused);
		let mut c = AgentCursor::with_opener(
			true,
			Arc::new(move || {
				*opened.opened.lock() += 1;
				Err(DesktopError::unsupported("no overlay"))
			}),
			Arc::default(),
		);
		c.lead((1.0, 1.0), Scope::Display, &token);
		c.lead((2.0, 1.0), Scope::Display, &token);
		assert_eq!(*refused.opened.lock(), 1, "a refused overlay is not retried");
	}

	#[test]
	fn only_motion_opens_the_overlay() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, false, false);
		c.button(false);
		c.click(1);
		drop(c.press());
		c.conceal();
		assert_eq!(*log.opened.lock(), 0, "releases and captures never open an overlay");
		c.track((3.0, 4.0), Scope::Display);
		thread::sleep(Duration::from_millis(30));
		assert_eq!(*log.opened.lock(), 1);
	}

	#[test]
	fn disabled_cursor_never_opens_an_overlay() {
		let log = Arc::new(Log::default());
		let opened = Arc::clone(&log);
		let mut c = AgentCursor::with_opener(
			false,
			Arc::new(move || {
				*opened.opened.lock() += 1;
				Ok(Box::new(Fake { log: Arc::clone(&opened), excluded: true, fail: false })
					as Box<dyn Surface>)
			}),
			Arc::default(),
		);
		let (_source, token) = token();
		c.lead((1.0, 1.0), Scope::Display, &token);
		c.track((2.0, 2.0), Scope::Display);
		assert_eq!(*log.opened.lock(), 0);
		assert!(!c.available(Some("quartz")));
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn mac_view_matches_the_bitmap_at_rest_and_while_held() {
		use std::process::Command;

		let dir = tempfile::tempdir().unwrap();
		let exe = dir.path().join("offscreen");
		std::fs::write(dir.path().join("helper.m"), include_bytes!("helper.m")).unwrap();
		std::fs::write(dir.path().join("offscreen.m"), include_bytes!("offscreen.m")).unwrap();
		let built = Command::new("/usr/bin/xcrun")
			.current_dir(dir.path())
			.args([
				"clang",
				"-fobjc-arc",
				"-fblocks",
				"-framework",
				"AppKit",
				"-framework",
				"CoreGraphics",
			])
			.args(["offscreen.m", "-o", "offscreen"])
			.status()
			.unwrap();
		assert!(built.success());
		let mac = Command::new(exe).output().unwrap();
		assert!(mac.status.success());

		let mut bitmap = sprite::Sprite::default();
		for (i, press) in [0.0, 1.0].into_iter().enumerate() {
			let frame = Frame { x: 0.0, y: 0.0, opacity: 1.0, press, ripples: [None; 3] };
			bitmap.render(&frame, &Marks::default(), 1.0, Appearance::default());
			let start = i * bitmap.pixels.len();
			assert!(
				mac.stdout[start..start + bitmap.pixels.len()] == bitmap.pixels,
				"arrow at press {press}"
			);
		}
		// The third frame has a half-faded ring. Its glow rasterizes
		// differently in Core Graphics, but neither cap should be opaque.
		let ring = &mac.stdout[2 * bitmap.pixels.len()..];
		let tip = sprite::HOTSPOT as usize;
		for y in tip - 15..=tip - 13 {
			let alpha = ring[4 * (y * sprite::side(1.0) as usize + tip) + 3];
			assert!((127..=161).contains(&alpha), "Mac tick at {y}: {alpha}");
		}
	}

	#[test]
	fn cancellation_cuts_the_wait_and_dropping_the_session_cursor_hides_it() {
		let log = Arc::new(Log::default());
		let mut c = cursor(&log, false, false);
		let (source, token) = token();
		c.lead((0.0, 0.0), Scope::Display, &token);
		let canceller = thread::spawn(move || {
			thread::sleep(Duration::from_millis(20));
			source.cancel();
		});
		let started = Instant::now();
		c.lead((4000.0, 0.0), Scope::Display, &token);
		canceller.join().unwrap();
		assert!(started.elapsed() < MAX_LEAD, "cancelled lead returns early");
		assert_eq!(log.events.lock().last(), Some(&Event::Hide), "cancelled cursor hides");

		let (_source, token) = super::tests::token();
		c.lead((10.0, 0.0), Scope::Display, &token);
		drop(c);
		assert!(log.dropped.load(Ordering::Acquire), "overlay destroyed with the session");
		assert_eq!(log.events.lock().last(), Some(&Event::Hide));
	}
}
