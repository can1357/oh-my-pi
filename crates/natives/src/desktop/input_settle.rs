//! The wait before a read of what input just went to.
//!
//! An app takes a moment to show what input did: a click that opens a sheet,
//! navigates or filters a list returns before the app has drawn and published
//! the change, so a read right after it can show the previous UI, and an
//! agent acting on that read repeats the click or addresses a control that is
//! gone. So the worker notes each input that may have gone out, an uncertain
//! or partial one included ([`SentInputs::note`]), and the next read of its
//! window or app takes the note ([`SentInputs::take_for`]) and first waits,
//! once, for the app to stop changing
//! ([`Backend::settle_input`](super::backend::Backend::settle_input)): on
//! macOS until the app's accessibility notifications pause
//! ([`until_quiet`]), elsewhere until a cheap fingerprint of the windows reads
//! the same twice ([`until_stable`]). The wait is bounded, ends at a cancel
//! and never fails the read. Input itself never waits, so no input lease is
//! held meanwhile.

use std::{
	hash::{DefaultHasher, Hash, Hasher},
	time::{Duration, Instant},
};

#[cfg(any(target_os = "macos", test))]
use super::control::OperationToken;
use super::{
	backend::Backend,
	error::{CoreResult, ErrorCode},
};

/// How long after input a change-driven wait ([`until_quiet`]) may last.
#[cfg(any(target_os = "macos", test))]
pub(crate) const NOTIFIED_CAP: Duration = Duration::from_millis(1500);
/// How long after input the app may take to report its first change before
/// it counts as settled.
#[cfg(any(target_os = "macos", test))]
const FIRST_CHANGE: Duration = Duration::from_millis(100);
/// The least a change-driven wait listens, for changes already on their way
/// when it starts.
#[cfg(any(target_os = "macos", test))]
const MIN_LISTEN: Duration = Duration::from_millis(30);
/// How long the app must report no change, after one, to count as settled.
#[cfg(any(target_os = "macos", test))]
const QUIET: Duration = Duration::from_millis(200);
/// The longest a change-driven wait listens before it checks for a cancel.
#[cfg(any(target_os = "macos", test))]
const SLICE: Duration = Duration::from_millis(25);
/// How long after input a polled wait ([`until_stable`]) may last.
pub(crate) const POLLED_CAP: Duration = Duration::from_millis(600);
/// The gap between a polled wait's reads.
const POLL: Duration = Duration::from_millis(50);
/// Input this old has settled by any wait's measure, so its note is dropped.
const FORGET_AFTER: Duration = Duration::from_secs(5);

/// What a read waits for before it shows a window or the desktop
/// ([`Backend::settle_input`](super::backend::Backend::settle_input)).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InputSettle {
	/// The window the read shows; `None` for a desktop or display read.
	pub(crate) window: Option<String>,
	/// The process to watch: the read window's, else the one the latest
	/// input went to; `None` when neither is known. Only macOS names one.
	#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only macOS watches an app"))]
	pub(crate) app:    Option<u32>,
	/// When the latest input the read shows returned.
	pub(crate) sent:   Instant,
}

/// Input that went out to one window or app since it was last read.
#[derive(Debug)]
struct Sent {
	/// The window it went to; `None` for desktop or display input, which goes
	/// to whatever has focus.
	window: Option<String>,
	/// The process that took it, where the backend names one (macOS).
	app:    Option<u32>,
	/// When the latest such input returned.
	at:     Instant,
}

/// The input each window or app was sent since its last read; each session's
/// worker holds its own.
#[derive(Debug, Default)]
pub(crate) struct SentInputs(Vec<Sent>);

impl SentInputs {
	/// Notes input to `window` of process `app` that returned `at`; later
	/// input to the same window and process joins its note, so a burst of
	/// input costs its next read one wait.
	pub(crate) fn note(&mut self, window: Option<String>, app: Option<u32>, at: Instant) {
		self
			.0
			.retain(|sent| at.saturating_duration_since(sent.at) < FORGET_AFTER);
		match self
			.0
			.iter_mut()
			.find(|sent| sent.window == window && sent.app == app)
		{
			Some(sent) => sent.at = sent.at.max(at),
			None => self.0.push(Sent { window, app, at }),
		}
	}

	pub(crate) const fn is_empty(&self) -> bool {
		self.0.is_empty()
	}

	/// Takes the notes a read of `window` of process `app` shows: input to
	/// that window, to another window of the same process (one the input
	/// opened, say), and desktop input. A desktop or display read (`window`
	/// `None`) shows all of them. Returns what the read waits for, by the
	/// latest of them; `None` when it waits for nothing.
	pub(crate) fn take_for(
		&mut self,
		window: Option<&str>,
		app: Option<u32>,
	) -> Option<InputSettle> {
		let mut latest: Option<&Sent> = None;
		let mut shown = Vec::new();
		for (index, sent) in self.0.iter().enumerate() {
			if window.is_none()
				|| sent.window.is_none()
				|| sent.window.as_deref() == window
				|| (app.is_some() && sent.app == app)
			{
				shown.push(index);
				if latest.is_none_or(|latest| sent.at > latest.at) {
					latest = Some(sent);
				}
			}
		}
		let settle = latest.map(|sent| InputSettle {
			window: window.map(str::to_owned),
			app:    app.or(sent.app),
			sent:   sent.at,
		});
		for index in shown.into_iter().rev() {
			self.0.swap_remove(index);
		}
		settle
	}
}

/// What a refusal says when its call sent nothing. "Nothing more was sent" is
/// not one: input went out before it.
const NOTHING_SENT: [&str; 6] = [
	"nothing was sent",
	"nothing was clicked",
	"nothing was pressed",
	"nothing was typed",
	"nothing was posted",
	"nothing was performed",
];

/// Whether input whose backend call returned `result` may have gone out:
/// anything but a refusal of its arguments, target or permission, or one that
/// says nothing was sent. An uncertain or partial send counts.
pub(crate) fn may_have_sent<T>(result: &CoreResult<T>) -> bool {
	let Err(error) = result else {
		return true;
	};
	if matches!(
		error.code,
		ErrorCode::InvalidTarget
			| ErrorCode::InvalidKey
			| ErrorCode::InvalidCoordinateFrame
			| ErrorCode::PermissionDenied
			| ErrorCode::InputBusy
			| ErrorCode::AxUnsupported
			| ErrorCode::Unsupported
			| ErrorCode::SpaceUnsupported
	) {
		return false;
	}
	let message = error.message.to_ascii_lowercase();
	!NOTHING_SENT.iter().any(|said| message.contains(said))
}

/// When a wait for input that returned `sent` must end: `cap` after it, and
/// within a quarter of the time the operation has left by `deadline`, so the
/// read itself keeps the rest.
pub(crate) fn wait_until(
	sent: Instant,
	cap: Duration,
	now: Instant,
	deadline: Option<Instant>,
) -> Instant {
	let until = sent + cap;
	deadline.map_or(until, |deadline| until.min(now + deadline.saturating_duration_since(now) / 4))
}

/// How a wait for input to settle ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Settled {
	/// The app stopped changing.
	Quiet,
	/// The app was still changing when the wait's time ran out.
	TimedOut,
	/// The read was cancelled.
	Cancelled,
	/// What the wait watches could not be read; the read goes on at once.
	Unread,
}

/// What a change-driven wait ([`until_quiet`]) hears from the app.
#[cfg(any(target_os = "macos", test))]
pub(crate) trait Changes {
	/// Waits up to `timeout` for the app to report a change; whether it did.
	fn next(&mut self, timeout: Duration) -> bool;
	/// Whether the app last reported itself busy, as a page that is loading
	/// does.
	fn busy(&self) -> bool;
}

/// Waits until the app `changes` hears from goes quiet after input that
/// returned `sent`: [`QUIET`] after its last change, or, when none comes,
/// [`FIRST_CHANGE`] after the input (and at least [`MIN_LISTEN`] from now),
/// held open while the app reports itself busy. Ends at `until` or once
/// `token` is cancelled; `now` is the clock.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn until_quiet(
	changes: &mut impl Changes,
	sent: Instant,
	until: Instant,
	now: impl Fn() -> Instant,
	token: &OperationToken,
) -> Settled {
	let mut quiet_at = (sent + FIRST_CHANGE).max(now() + MIN_LISTEN);
	loop {
		if token.check().is_err() {
			return Settled::Cancelled;
		}
		let at = now();
		let busy = changes.busy();
		if !busy && at >= quiet_at {
			return Settled::Quiet;
		}
		if at >= until {
			return Settled::TimedOut;
		}
		let end = if busy { until } else { quiet_at.min(until) };
		if changes.next(end.saturating_duration_since(at).min(SLICE)) {
			quiet_at = now() + QUIET;
		}
	}
}

/// Reads `fingerprint` every [`POLL`] until two reads in a row agree, or
/// until `until`; `pause` waits between reads and fails once the read is
/// cancelled, and `now` is the clock.
pub(crate) fn until_stable(
	mut fingerprint: impl FnMut() -> Option<u64>,
	until: Instant,
	now: impl Fn() -> Instant,
	mut pause: impl FnMut(Duration) -> CoreResult<()>,
) -> Settled {
	let mut last = None;
	loop {
		let Some(print) = fingerprint() else {
			return Settled::Unread;
		};
		if last == Some(print) {
			return Settled::Quiet;
		}
		last = Some(print);
		let at = now();
		if at >= until {
			return Settled::TimedOut;
		}
		if pause(POLL.min(until.saturating_duration_since(at))).is_err() {
			return Settled::Cancelled;
		}
	}
}

/// A cheap fingerprint of what a read of `window` (the focused window when
/// `None`) shows, for [`until_stable`]: each listed window's id, title, place,
/// size and focus, and the shown window's accessibility root's role, title,
/// value and child count where the backend reads them. `None` when the
/// windows cannot be listed.
pub(crate) fn fingerprint<B: Backend + ?Sized>(
	backend: &mut B,
	window: Option<&str>,
) -> Option<u64> {
	let windows = backend.windows().ok()?;
	let mut hasher = DefaultHasher::new();
	for listed in &windows {
		(&listed.id, &listed.title, listed.x, listed.y, listed.width, listed.height, listed.focused)
			.hash(&mut hasher);
	}
	let shown = windows
		.iter()
		.find(|listed| window.map_or(listed.focused, |id| listed.id == id));
	if let Some(shown) = shown
		&& let Some(ax) = backend.ax()
		&& let Ok(root) = ax.window_root(shown)
		&& let Ok(props) = ax.props(&root)
	{
		(props.role, props.title, props.value, props.child_count).hash(&mut hasher);
	}
	Some(hasher.finish())
}

#[cfg(test)]
mod tests {
	use std::{cell::Cell, collections::VecDeque};

	use super::*;
	use crate::desktop::{control::CancellationSource, error::DesktopError};

	#[test]
	fn later_input_to_one_window_costs_its_next_read_one_wait() {
		let start = Instant::now();
		let mut sent = SentInputs::default();
		sent.note(Some("a".to_string()), Some(7), start);
		let later = start + Duration::from_millis(40);
		sent.note(Some("a".to_string()), Some(7), later);
		let settle = sent.take_for(Some("a"), Some(7)).unwrap();
		assert_eq!(settle.sent, later);
		assert_eq!(sent.take_for(Some("a"), Some(7)), None, "the next read goes on at once");
	}

	#[test]
	fn a_read_waits_only_for_input_it_shows() {
		let start = Instant::now();
		let mut sent = SentInputs::default();
		sent.note(Some("a".to_string()), Some(7), start);
		sent.note(Some("b".to_string()), Some(8), start + Duration::from_millis(1));
		// Another app's window shows neither.
		assert_eq!(sent.take_for(Some("c"), Some(9)), None);
		// A window the input to "a" opened in its app shows it, not "b".
		let opened = sent.take_for(Some("d"), Some(7)).unwrap();
		assert_eq!((opened.app, opened.sent), (Some(7), start));
		assert_eq!(sent.take_for(Some("a"), Some(7)), None);
		// Where no app is named, the window alone matches.
		assert_eq!(sent.take_for(Some("b"), None).unwrap().app, Some(8));
		assert!(sent.is_empty());
		// Desktop input may have gone to any window; a desktop read shows all.
		sent.note(None, None, start);
		assert!(sent.take_for(Some("c"), Some(9)).is_some());
		sent.note(Some("a".to_string()), Some(7), start);
		sent.note(Some("b".to_string()), Some(8), start);
		assert_eq!(sent.take_for(None, None).unwrap().window, None);
		assert!(sent.is_empty());
	}

	#[test]
	fn only_a_refusal_before_sending_leaves_input_unnoted() {
		assert!(may_have_sent(&Ok(())));
		let unsent = [
			DesktopError::invalid_coordinate_frame("no capture of 'w' yet"),
			DesktopError::user_intervened("the user was using Notes; nothing was sent; read again"),
			DesktopError::background_unavailable("lands on a popup button; Nothing was sent"),
		];
		for error in unsent {
			assert!(!may_have_sent::<()>(&Err(error)));
		}
		let uncertain = [
			DesktopError::ax_unconfirmed("the press may have landed; inspect before retrying"),
			DesktopError::input_failed("typed 3 of 5 characters; nothing more was sent"),
			DesktopError::cancelled("desktop operation cancelled; input may be partial"),
		];
		for error in uncertain {
			assert!(may_have_sent::<()>(&Err(error)));
		}
	}

	#[test]
	fn a_short_operation_budget_shortens_the_wait() {
		let now = Instant::now();
		assert_eq!(wait_until(now, POLLED_CAP, now, None), now + POLLED_CAP);
		let deadline = now + Duration::from_millis(400);
		assert_eq!(
			wait_until(now, POLLED_CAP, now, Some(deadline)),
			now + Duration::from_millis(100)
		);
	}

	/// An app that reports a change at each of `changes`, on the test's clock.
	struct Script<'a> {
		clock:   &'a Cell<Instant>,
		changes: VecDeque<Instant>,
		busy:    Vec<(Instant, bool)>,
		/// Cancelled once the clock reaches the instant.
		cancel:  Option<(Instant, CancellationSource)>,
	}

	impl Changes for Script<'_> {
		fn next(&mut self, timeout: Duration) -> bool {
			let end = self.clock.get() + timeout;
			let changed = self.changes.front().is_some_and(|at| *at <= end);
			let reached = if changed {
				self.changes.pop_front().unwrap().max(self.clock.get())
			} else {
				end
			};
			self.clock.set(reached);
			if let Some((at, source)) = &self.cancel
				&& reached >= *at
			{
				source.cancel();
			}
			changed
		}

		fn busy(&self) -> bool {
			self
				.busy
				.iter()
				.rev()
				.find(|(at, _)| *at <= self.clock.get())
				.is_some_and(|(_, busy)| *busy)
		}
	}

	fn script<'a>(clock: &'a Cell<Instant>, changes: &[u64]) -> Script<'a> {
		let start = clock.get();
		Script {
			clock,
			changes: changes
				.iter()
				.map(|ms| start + Duration::from_millis(*ms))
				.collect(),
			busy: Vec::new(),
			cancel: None,
		}
	}

	fn waited(clock: &Cell<Instant>, start: Instant) -> u128 {
		clock.get().duration_since(start).as_millis()
	}

	#[test]
	fn an_app_that_reports_no_change_is_settled_soon_after_the_input() {
		let start = Instant::now();
		let clock = Cell::new(start + Duration::from_millis(20));
		let token = CancellationSource::default().token();
		let mut app = script(&clock, &[]);
		let until = start + NOTIFIED_CAP;
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::Quiet);
		assert_eq!(waited(&clock, start), 100);
		// A read long after the input still listens briefly.
		let late = start + Duration::from_secs(1);
		clock.set(late);
		let mut app = script(&clock, &[]);
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::Quiet);
		assert_eq!(waited(&clock, late), 30);
	}

	#[test]
	fn each_change_restarts_the_quiet_time() {
		let start = Instant::now();
		let clock = Cell::new(start);
		let token = CancellationSource::default().token();
		let mut app = script(&clock, &[50, 150, 300]);
		let until = start + NOTIFIED_CAP;
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::Quiet);
		assert_eq!(waited(&clock, start), 500);
	}

	#[test]
	fn an_app_that_keeps_changing_is_read_at_the_cap() {
		let start = Instant::now();
		let clock = Cell::new(start);
		let token = CancellationSource::default().token();
		let changes: Vec<u64> = (1..100).map(|step| step * 50).collect();
		let mut app = script(&clock, &changes);
		let until = start + NOTIFIED_CAP;
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::TimedOut);
		assert_eq!(waited(&clock, start), 1500);
	}

	#[test]
	fn a_busy_app_holds_the_wait_until_it_is_done() {
		let start = Instant::now();
		let clock = Cell::new(start);
		let token = CancellationSource::default().token();
		let until = start + NOTIFIED_CAP;
		let mut app = script(&clock, &[10, 700]);
		app.busy = vec![
			(start + Duration::from_millis(10), true),
			(start + Duration::from_millis(700), false),
		];
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::Quiet);
		assert_eq!(waited(&clock, start), 900);
		// One that stays busy is read at the cap.
		clock.set(start);
		let mut app = script(&clock, &[10]);
		app.busy = vec![(start + Duration::from_millis(10), true)];
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::TimedOut);
		assert_eq!(waited(&clock, start), 1500);
	}

	#[test]
	fn a_cancel_ends_the_wait_within_a_slice() {
		let start = Instant::now();
		let clock = Cell::new(start);
		let source = CancellationSource::default();
		let token = source.token();
		let changes: Vec<u64> = (1..100).map(|step| step * 50).collect();
		let mut app = script(&clock, &changes);
		app.cancel = Some((start + Duration::from_millis(260), source));
		let until = start + NOTIFIED_CAP;
		assert_eq!(until_quiet(&mut app, start, until, || clock.get(), &token), Settled::Cancelled);
		assert!(waited(&clock, start) <= 260 + SLICE.as_millis());
	}

	#[test]
	fn a_polled_wait_ends_once_two_reads_agree() {
		let start = Instant::now();
		let clock = Cell::new(start);
		let mut prints = VecDeque::from([1, 2, 2, 3]);
		let pause = |gap: Duration| {
			clock.set(clock.get() + gap);
			Ok(())
		};
		let settled = until_stable(|| prints.pop_front(), start + POLLED_CAP, || clock.get(), pause);
		assert_eq!(settled, Settled::Quiet);
		assert_eq!(waited(&clock, start), 100);
	}

	#[test]
	fn a_polled_wait_is_bounded_and_cancellable() {
		let start = Instant::now();
		let clock = Cell::new(start);
		let mut print = 0;
		let changing = || {
			print += 1;
			Some(print)
		};
		let pause = |gap: Duration| {
			clock.set(clock.get() + gap);
			Ok(())
		};
		assert_eq!(
			until_stable(changing, start + POLLED_CAP, || clock.get(), pause),
			Settled::TimedOut
		);
		assert_eq!(waited(&clock, start), 600);
		// A cancel during a pause ends it.
		let mut print = 0;
		let changing = || {
			print += 1;
			Some(print)
		};
		let cancelled = |_: Duration| Err(DesktopError::cancelled("cancelled"));
		assert_eq!(
			until_stable(changing, start + POLLED_CAP, Instant::now, cancelled),
			Settled::Cancelled
		);
		// A backend that cannot list its windows waits for nothing.
		assert_eq!(
			until_stable(|| None, start + POLLED_CAP, Instant::now, |_| Ok(())),
			Settled::Unread
		);
	}
}
