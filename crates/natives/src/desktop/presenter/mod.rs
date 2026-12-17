//! A native window containing *only* an owned transparent annotation scene.
//! Never splice it into capture surfaces. Native monitoring revokes rather
//! than stretching a stale observation after a move, resize or display change.
//!
//! The scene is live: a presenter thread animates the canvas stage and sends
//! only damaged rectangles to the native surface, paced by an upload budget.
use std::{
	sync::{
		Arc, Weak,
		atomic::{AtomicBool, Ordering},
		mpsc,
	},
	thread,
	time::{Duration, Instant},
};

use parking_lot::Mutex;

use super::{
	CoreResult, DesktopDisplay, DesktopError, DesktopWindow, ErrorCode, FrameGeometry, Target,
	canvas::{Frame, Snapshot, Stage, frame_interval},
	control::PresentationLease,
};

#[cfg(target_os = "macos")]
#[path = "darwin.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod platform;
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
	use super::{Anchor, CoreResult, DesktopError, Frame};
	pub(super) fn available(_: Option<&str>) -> bool {
		false
	}
	pub(super) fn raster(a: &Anchor) -> (u32, u32) {
		(a.bounds.width, a.bounds.height)
	}
	pub(super) enum Native {}
	impl Native {
		pub(super) fn open(
			_: Anchor,
			_: (u32, u32),
			_: Option<&str>,
			_: &std::fs::File,
		) -> CoreResult<Self> {
			Err(DesktopError::unsupported("no native annotation presenter on this platform"))
		}

		pub(super) fn active(&self) -> bool {
			match *self {}
		}

		pub(super) fn push(&self, _: Frame) -> Result<(), Frame> {
			match *self {}
		}

		pub(super) const fn exclusion(&self) -> super::Exclusion {
			match *self {}
		}
	}
}
mod isolation;
#[cfg(any(windows, target_os = "linux"))]
mod ui_thread;

pub(super) struct Abilities {
	pub window:  bool,
	pub display: bool,
}

#[cfg_attr(
	target_os = "macos",
	allow(
		clippy::missing_const_for_fn,
		reason = "availability is a runtime probe on other platforms"
	)
)]
pub(super) fn abilities(display_server: Option<&str>) -> Abilities {
	#[cfg(target_os = "linux")]
	{
		platform::abilities(display_server)
	}
	#[cfg(not(target_os = "linux"))]
	{
		let available = platform::available(display_server);
		Abilities { window: available, display: available }
	}
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
	x:      i32,
	y:      i32,
	width:  u32,
	height: u32,
}
impl Rect {
	fn contains(self, inner: Self) -> bool {
		inner.width > 0
			&& inner.height > 0
			&& inner.x >= self.x
			&& inner.y >= self.y
			&& i64::from(inner.x) + i64::from(inner.width) <= i64::from(self.x) + i64::from(self.width)
			&& i64::from(inner.y) + i64::from(inner.height)
				<= i64::from(self.y) + i64::from(self.height)
	}
}

#[derive(Clone, Copy, Debug)]
struct Anchor {
	window:         Option<(u32, u32, Rect)>, // native id, owner pid, observed full bounds
	display:        u32,
	display_bounds: Rect,
	scale:          f64,
	bounds:         Rect, // actual observed region, not necessarily the whole window
}

fn wayland_output_for_rect(part: Rect) -> (u32, Rect, f64) {
	#[cfg(target_os = "linux")]
	{
		let outputs = crate::desktop::linux::wayland::layer::outputs();
		let to_rect = |o: &crate::desktop::linux::wayland::layer::OutputInfo| Rect {
			x:      o.x,
			y:      o.y,
			width:  o.width,
			height: o.height,
		};
		let overlap = |a: Rect, b: Rect| {
			let x1 = i64::from(a.x).max(i64::from(b.x));
			let y1 = i64::from(a.y).max(i64::from(b.y));
			let x2 = (i64::from(a.x) + i64::from(a.width)).min(i64::from(b.x) + i64::from(b.width));
			let y2 = (i64::from(a.y) + i64::from(a.height)).min(i64::from(b.y) + i64::from(b.height));
			x1 < x2 && y1 < y2
		};
		if let Some(out) = outputs
			.iter()
			.find(|o| to_rect(o).contains(part))
			.or_else(|| outputs.iter().find(|o| overlap(to_rect(o), part)))
		{
			return (out.id, to_rect(out), f64::from(out.scale.max(1)));
		}
	}
	(0, part, 1.0)
}

impl Anchor {
	fn resolve(
		target: &Target,
		frame: &FrameGeometry,
		window: Option<&DesktopWindow>,
		displays: &[DesktopDisplay],
		display_server: Option<&str>,
	) -> CoreResult<Self> {
		let wayland = display_server == Some("wayland");
		let display_rect =
			|d: &DesktopDisplay| Rect { x: d.x, y: d.y, width: d.width, height: d.height };
		let numeric = |id: &str| {
			id.parse().map_err(|_| {
				DesktopError::unsupported("target does not have a native presenter identity")
			})
		};
		let wayland_numeric = |id: &str| -> CoreResult<u32> {
			if wayland {
				Ok(id.parse().unwrap_or(0))
			} else {
				numeric(id)
			}
		};
		let (window, bounds, display_id, display_bounds, scale) = match target {
			Target::Window(id) => {
				let w = window.filter(|w| w.id == *id).ok_or_else(|| {
					DesktopError::window_not_found("presenter window identity changed")
				})?;
				let pid = w.pid.filter(|pid| *pid != 0).ok_or_else(|| {
					DesktopError::unsupported("presenter cannot verify this window's owner")
				})?;
				let full = Rect { x: w.x, y: w.y, width: w.width, height: w.height };
				let (x, y, width, height) = frame.window_part(w);
				let part = Rect { x, y, width, height };
				if !full.contains(part) {
					return Err(DesktopError::invalid_coordinate_frame(
						"presenter region extends beyond the target",
					));
				}
				let mut matches = displays.iter().filter(|d| display_rect(d).contains(part));
				let matched = matches.next().filter(|_| matches.next().is_none());
				let (disp_id, disp_bounds, scale) = if let Some(d) = matched {
					(wayland_numeric(&d.id)?, display_rect(d), d.scale)
				} else if wayland {
					wayland_output_for_rect(part)
				} else {
					return Err(DesktopError::unsupported(
						"presenter needs an observed region on one unambiguous display",
					));
				};
				(Some((wayland_numeric(id)?, pid, full)), part, disp_id, disp_bounds, scale)
			},
			Target::Display(key) => {
				let id = key.strip_prefix("display:").unwrap_or("");
				if matches!(id, "" | "active" | "all") {
					return Err(DesktopError::unsupported(
						"presenter needs a concrete display identity",
					));
				}
				let display = displays
					.iter()
					.find(|d| d.id == id && frame.contains_display(id))
					.ok_or_else(|| {
						DesktopError::invalid_coordinate_frame(
							"presenter display is no longer in the observation",
						)
					})?;
				(
					None,
					display_rect(display),
					wayland_numeric(&display.id)?,
					display_rect(display),
					display.scale,
				)
			},
			Target::Desktop => {
				return Err(DesktopError::unsupported(
					"presenter needs one window or a concrete display",
				));
			},
		};
		if !scale.is_finite() || scale <= 0.0 {
			return Err(DesktopError::invalid_coordinate_frame("invalid display scale"));
		}
		Ok(Self { window, bounds, display: display_id, display_bounds, scale })
	}
}

/// What keeps a visible overlay out of composited (display) captures.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Exclusion {
	/// The system hides the overlay from every capture API.
	pub by_system: bool,
	/// Native window number a capture filter can leave out.
	pub window:    Option<u32>,
}

// Field order matters: drop/reap the UI before unlocking cross-process capture.
struct Presented {
	native:  platform::Native,
	_lease:  std::fs::File,
	basis:   Option<Weak<AtomicBool>>,
	/// Fading out after its duration; edits no longer reach it.
	closing: bool,
}
impl Presented {
	fn active(&mut self) -> bool {
		let Some(bound) = &self.basis else {
			return self.native.active();
		};
		let Some(live) = bound.upgrade() else {
			return false;
		};
		if !live.load(Ordering::Acquire) {
			return false;
		}
		if self.native.active() {
			true
		} else {
			// The native monitor saw the placement fail. Restoring the old
			// geometry must not resurrect this window basis.
			live.store(false, Ordering::Release);
			false
		}
	}
}
type Surface = Mutex<Option<Presented>>;
#[derive(Default)]
struct Gate {
	readers:    usize,
	surface:    Weak<Surface>,
	read_lease: Option<std::fs::File>,
}
static GATE: Mutex<Gate> =
	Mutex::new(Gate { readers: 0, surface: Weak::new(), read_lease: None });
fn busy() -> DesktopError {
	DesktopError::input_busy("annotation presentation and raw capture cannot overlap")
}
fn ended() -> DesktopError {
	DesktopError::new(ErrorCode::Closed, "annotation presentation has ended")
}

/// How a capture may proceed beside this process's overlay.
#[derive(Debug, PartialEq, Eq)]
enum Admission {
	/// Reads one window alone, never the separate overlay window.
	Isolated,
	/// Reads composited pixels; `own_surface` when our visible overlay is
	/// excluded (and our exclusive presenter lease shuts out other processes).
	Composited { own_surface: bool },
}

/// Exact-window sources never composite other windows, except the Windows
/// GDI fallback that reads the screen through the window DC. A composited
/// capture may overlap a visible overlay only if it cannot contain it.
fn admit(
	target: &Target,
	excludes_overlay: bool,
	live: Option<Exclusion>,
) -> CoreResult<Admission> {
	if matches!(target, Target::Window(_)) && !cfg!(windows) {
		return Ok(Admission::Isolated);
	}
	match live {
		None => Ok(Admission::Composited { own_surface: false }),
		Some(x) if x.by_system || (excludes_overlay && x.window.is_some()) => {
			Ok(Admission::Composited { own_surface: true })
		},
		Some(_) => Err(busy()),
	}
}

impl Gate {
	/// Exclusion of the visible overlay, dropping a surface that went away.
	fn live(&self) -> Option<Exclusion> {
		let surface = self.surface.upgrade()?;
		let mut slot = surface.lock();
		if slot.as_mut().is_some_and(Presented::active) {
			slot.as_ref().map(|p| p.native.exclusion())
		} else {
			*slot = None;
			None
		}
	}

	fn admit_capture(&mut self, target: &Target, excludes_overlay: bool) -> CoreResult<Admission> {
		let admission = admit(target, excludes_overlay, self.live())?;
		if admission != Admission::Isolated {
			self.readers += 1;
		}
		Ok(admission)
	}

	fn release_capture(&mut self) {
		self.readers -= 1;
		if self.readers == 0 {
			self.read_lease = None;
		}
	}

	fn admit_presenter(&self) -> CoreResult<()> {
		if self.readers != 0 || self.live().is_some() {
			return Err(busy());
		}
		Ok(())
	}
}

pub(super) struct RawCaptureGuard {
	counted: bool,
}
/// Admit an OS capture of `target` beside a visible overlay. Exact-window
/// sources read only that window and are never blocked. Composited captures
/// run only if the overlay cannot appear in them: the system hides it, or
/// `excludes_overlay` promises the capture leaves out [`overlay_windows`].
/// Otherwise fail immediately, as when another operation is mapping an
/// overlay. The guard covers OS capture, not PNG encoding or delivery.
pub(super) fn raw_capture_guard(
	target: &Target,
	excludes_overlay: bool,
) -> CoreResult<RawCaptureGuard> {
	if matches!(target, Target::Window(_)) && !cfg!(windows) {
		return Ok(RawCaptureGuard { counted: false });
	}
	let mut gate = GATE.try_lock().ok_or_else(busy)?;
	let admission = gate.admit_capture(target, excludes_overlay)?;
	// Our own visible overlay holds the exclusive cross-process lease, so no
	// other process can present; otherwise hold a shared one meanwhile.
	if admission == (Admission::Composited { own_surface: false }) && gate.read_lease.is_none() {
		match isolation::acquire(false) {
			Ok(file) => gate.read_lease = Some(file),
			Err(e) => {
				gate.release_capture();
				return Err(e);
			},
		}
	}
	Ok(RawCaptureGuard { counted: admission != Admission::Isolated })
}
impl Drop for RawCaptureGuard {
	fn drop(&mut self) {
		if self.counted {
			GATE.lock().release_capture();
		}
	}
}

/// Native window numbers of this process's visible overlay, for composited
/// captures to leave out. Stable while a composited capture guard is held:
/// no overlay opens during one.
#[cfg(any(target_os = "macos", windows))]
pub(super) fn overlay_windows() -> Vec<u32> {
	let mut windows: Vec<u32> = GATE
		.lock()
		.live()
		.and_then(|live| live.window)
		.into_iter()
		.collect();
	windows.extend(crate::desktop::cursor::capture_exclusions());
	windows
}

/// One presentation request, validated by the worker.
pub(super) struct Showing<'a> {
	pub target:         &'a Target,
	pub geometry:       &'a FrameGeometry,
	pub basis:          Option<Weak<AtomicBool>>,
	pub window:         Option<&'a DesktopWindow>,
	pub displays:       &'a [DesktopDisplay],
	pub canvas:         u32,
	pub preview:        bool,
	pub snapshot:       Snapshot,
	/// How long it stays up before fading out.
	pub duration:       Duration,
	pub display_server: Option<&'a str>,
}

struct Watch {
	updates: mpsc::Sender<Snapshot>,
	thread:  thread::JoinHandle<()>,
	canvas:  u32,
	preview: bool,
}

#[derive(Default)]
pub(super) struct Presenter {
	surface: Arc<Surface>,
	watch:   Option<Watch>,
}
/// Largest native surface, in pixels.
const MAX_RASTER: u64 = 32 * 1024 * 1024;
/// Native liveness and lease checks while presenting.
const LIVENESS: Duration = Duration::from_millis(100);
/// Fade-out allowed after the duration before the surface closes.
const FADE_OUT: Duration = Duration::from_millis(300);

impl Presenter {
	pub(super) fn show(&mut self, s: Showing<'_>, token: PresentationLease) -> CoreResult<()> {
		self.close();
		token.check()?;
		if s
			.basis
			.as_ref()
			.is_some_and(|b| b.upgrade().is_none_or(|b| !b.load(Ordering::Acquire)))
		{
			return Err(DesktopError::invalid_coordinate_frame("presented canvas basis has expired"));
		}
		let size = s.geometry.dimensions();
		if size.0 == 0 || size.1 == 0 {
			return Err(DesktopError::invalid_coordinate_frame(
				"presentation requires a nonempty scene matching the observation",
			));
		}
		let anchor = Anchor::resolve(s.target, s.geometry, s.window, s.displays, s.display_server)?;
		let raster = platform::raster(&anchor);
		if raster.0 == 0 || raster.1 == 0 || u64::from(raster.0) * u64::from(raster.1) > MAX_RASTER {
			return Err(DesktopError::unsupported("presentation exceeds the native bitmap limit"));
		}
		let mut gate = GATE.try_lock().ok_or_else(busy)?;
		gate.admit_presenter()?;
		let lease = isolation::acquire(true)?;
		let basis = s.basis;
		let native =
			platform::Native::open(anchor, raster, s.display_server, &lease).inspect_err(|error| {
				if matches!(
					error.code,
					ErrorCode::WindowUnavailable | ErrorCode::InvalidCoordinateFrame
				) && let Some(live) = basis.as_ref().and_then(Weak::upgrade)
				{
					live.store(false, Ordering::Release);
				}
			})?;
		token.check()?;
		let now = Instant::now();
		let stage = Stage::new(s.snapshot, size, raster, now);
		let until = now + s.duration;
		let (updates, rx) = mpsc::channel();
		let surface = self.surface.clone();
		let mut slot = self.surface.lock();
		let thread = thread::Builder::new()
			.name("annotation-presenter".into())
			.spawn(move || {
				animate(&surface, &rx, stage, &token, until);
				*surface.lock() = None;
			})
			.map_err(|e| DesktopError::internal(format!("cannot animate presentation: {e}")))?;
		*slot = Some(Presented { native, _lease: lease, basis, closing: false });
		gate.surface = Arc::downgrade(&self.surface);
		self.watch = Some(Watch { updates, thread, canvas: s.canvas, preview: s.preview });
		Ok(())
	}

	/// The canvas a live presentation shows and whether it includes the
	/// preview; `None` once it closed, expired or began fading out.
	pub(super) fn presented(&self) -> Option<(u32, bool)> {
		let watch = self.watch.as_ref()?;
		self
			.surface
			.lock()
			.as_ref()
			.is_some_and(|p| !p.closing)
			.then_some((watch.canvas, watch.preview))
	}

	/// Carry an edit of the presented canvas to the overlay. Refused once
	/// the presentation is gone.
	pub(super) fn sync(&self, snapshot: Snapshot) -> CoreResult<()> {
		if self.presented().is_none() {
			return Err(ended());
		}
		let watch = self.watch.as_ref().ok_or_else(ended)?;
		watch.updates.send(snapshot).map_err(|_| ended())
	}

	/// Record native placement failure before the worker uses or replaces its
	/// basis, rather than waiting for the watcher's next tick.
	pub(super) fn poll_basis(&self) {
		if self.watch.is_some() {
			let mut slot = self.surface.lock();
			if slot
				.as_mut()
				.is_some_and(|s| s.basis.is_some() && !s.active())
			{
				*slot = None;
			}
		}
	}

	pub(super) fn close(&mut self) {
		self.poll_basis();
		if let Some(Watch { updates, thread, .. }) = self.watch.take() {
			drop(updates);
			let _ = thread.join();
		}
		*self.surface.lock() = None;
	}
}
impl Drop for Presenter {
	fn drop(&mut self) {
		self.close();
	}
}

/// Run one presentation: apply edits, send damage at a bounded rate, check
/// liveness and authority, and fade out when the duration ends. Returns
/// when the presentation must close.
fn animate(
	surface: &Surface,
	updates: &mpsc::Receiver<Snapshot>,
	mut stage: Stage,
	token: &PresentationLease,
	until: Instant,
) {
	let mut next_frame = Instant::now();
	let mut checked = Instant::now();
	let mut closing: Option<Instant> = None;
	loop {
		let now = Instant::now();
		if token.check().is_err() {
			return;
		}
		if closing.is_none() && now >= until {
			stage.sync(Snapshot::empty(), now);
			closing = Some(now + FADE_OUT);
			match surface.lock().as_mut() {
				Some(p) => p.closing = true,
				None => return,
			}
		}
		if closing.is_some_and(|end| now >= end || stage.is_clear()) {
			return;
		}
		if now >= next_frame
			&& let Some(frame) = stage.frame(now)
		{
			let bytes = frame.bytes();
			let mut slot = surface.lock();
			let Some(p) = slot.as_mut() else {
				return;
			};
			if let Err(frame) = p.native.push(frame) {
				stage.retry(&frame);
			}
			next_frame = now + frame_interval(bytes);
		}
		if now.saturating_duration_since(checked) >= LIVENESS {
			checked = now;
			let mut slot = surface.lock();
			if !slot.as_mut().is_some_and(Presented::active) {
				*slot = None;
				return;
			}
		}
		let mut wake = checked + LIVENESS;
		if stage.animating(now) {
			wake = wake.min(next_frame.max(now + Duration::from_millis(1)));
		}
		wake = wake.min(closing.unwrap_or(until));
		match updates.recv_timeout(wake.saturating_duration_since(Instant::now())) {
			Ok(snapshot) => {
				if closing.is_none() {
					stage.sync(snapshot, Instant::now());
				}
			},
			Err(mpsc::RecvTimeoutError::Timeout) => {},
			Err(mpsc::RecvTimeoutError::Disconnected) => return,
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn clipped_window_must_fit_a_single_display() {
		let window = DesktopWindow {
			id:      "12".into(),
			app:     "a".into(),
			title:   String::new(),
			pid:     Some(7),
			x:       -130,
			y:       -10,
			width:   150,
			height:  100,
			focused: true,
		};
		let display = DesktopDisplay {
			id:           "2".into(),
			name:         "d".into(),
			x:            -100,
			y:            0,
			width:        100,
			height:       100,
			scale:        2.,
			pixel_x:      0,
			pixel_y:      0,
			pixel_width:  200,
			pixel_height: 200,
			is_primary:   false,
		};
		let frame = FrameGeometry::for_window_part(&window, (-100, 0, 100, 90), 100, 90);
		let target = Target::Window("12".into());
		let anchor =
			Anchor::resolve(&target, &frame, Some(&window), std::slice::from_ref(&display), None)
				.unwrap();
		assert_eq!(anchor.bounds, Rect { x: -100, y: 0, width: 100, height: 90 });
		assert_eq!(anchor.display, 2);
		assert!(
			Anchor::resolve(
				&Target::Window("13".into()),
				&frame,
				Some(&window),
				std::slice::from_ref(&display),
				None,
			)
			.is_err()
		);
		let full = FrameGeometry::for_window(&window, 150, 100);
		assert!(Anchor::resolve(&target, &full, Some(&window), &[display], None).is_err());
	}
	#[test]
	fn wayland_atspi_window_resolves_without_displays() {
		let window = DesktopWindow {
			id:      "atspi::1.2:/org/a11y/atspi/accessible/1".into(),
			app:     "demo".into(),
			title:   "Demo".into(),
			pid:     Some(42),
			x:       100,
			y:       200,
			width:   640,
			height:  480,
			focused: true,
		};
		let frame = FrameGeometry::for_window(&window, 640, 480);
		let target = Target::Window(window.id.clone());
		let anchor = Anchor::resolve(&target, &frame, Some(&window), &[], Some("wayland")).unwrap();
		assert_eq!(anchor.bounds, Rect { x: 100, y: 200, width: 640, height: 480 });
		assert_eq!(anchor.window.map(|(id, pid, _)| (id, pid)), Some((0, 42)));
	}
	#[test]
	fn presentation_cannot_begin_until_last_capture_finishes() {
		let display = Target::Display("display:1".into());
		let mut gate = Gate::default();
		gate.admit_capture(&display, false).unwrap();
		gate.admit_capture(&display, false).unwrap();
		gate.release_capture();
		assert!(gate.admit_presenter().is_err());
		gate.release_capture();
		gate.admit_presenter().unwrap();
	}
	#[test]
	fn window_capture_is_allowed_while_presenting() {
		let window = Target::Window("12".into());
		let unexcluded = Some(Exclusion::default());
		let admitted = admit(&window, false, unexcluded);
		if cfg!(windows) {
			// The GDI fallback reads the screen through the window DC.
			assert_eq!(admitted.unwrap_err().code, crate::desktop::ErrorCode::InputBusy);
		} else {
			assert_eq!(admitted.unwrap(), Admission::Isolated);
		}
		// Isolated reads never count, so they cannot hold a presentation off.
		let mut gate = Gate::default();
		if !cfg!(windows) {
			gate.admit_capture(&window, false).unwrap();
			gate.admit_presenter().unwrap();
		}
	}
	#[test]
	fn display_capture_runs_beside_an_overlay_only_when_it_cannot_contain_it() {
		let display = Target::Display("display:1".into());
		let panel = Some(Exclusion { by_system: false, window: Some(42) });
		assert_eq!(admit(&display, true, panel).unwrap(), Admission::Composited {
			own_surface: true,
		});
		assert_eq!(
			admit(&display, false, panel).unwrap_err().code,
			crate::desktop::ErrorCode::InputBusy
		);
		assert_eq!(
			admit(&display, true, Some(Exclusion::default()))
				.unwrap_err()
				.code,
			crate::desktop::ErrorCode::InputBusy
		);
		let hidden = Some(Exclusion { by_system: true, window: None });
		assert_eq!(admit(&display, false, hidden).unwrap(), Admission::Composited {
			own_surface: true,
		});
		assert_eq!(admit(&display, false, None).unwrap(), Admission::Composited {
			own_surface: false,
		});
	}
	#[test]
	fn edits_after_dismissal_are_refused() {
		let mut presenter = Presenter::default();
		assert!(presenter.presented().is_none());
		assert!(presenter.sync(Snapshot::empty()).is_err());
		presenter.close();
		assert_eq!(
			presenter.sync(Snapshot::empty()).unwrap_err().code,
			crate::desktop::ErrorCode::Closed
		);
	}
	#[test]
	fn a_presentation_outlives_its_run_until_the_session_is_cancelled() {
		let source = crate::desktop::control::CancellationSource::default();
		let lease = source.token().for_presentation().unwrap();
		source.retire();
		source.release_control();
		source.set_deadline(Some(Instant::now()));
		lease.check().unwrap();
		let ended = source.token();
		source.cancel();
		assert_eq!(lease.check().unwrap_err().code, crate::desktop::ErrorCode::Cancelled);
		assert_eq!(
			ended.for_presentation().err().unwrap().code,
			crate::desktop::ErrorCode::Cancelled
		);
		source.token().for_presentation().unwrap().check().unwrap();
	}
}
