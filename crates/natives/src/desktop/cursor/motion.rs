//! The agent cursor's timeline: where it is, how it moves and how it fades at
//! any instant. Pure state, separate from any window, so its timing is tested
//! without a display.

use std::{
	collections::VecDeque,
	time::{Duration, Instant},
};

/// A point in the backend's global input coordinates.
pub(super) type Point = (f64, f64);

/// Skydive's balanced pointer rate in desktop points per second (its Cursor
/// speed prompt: "Balanced and deliberate use 5200 and 2600 desktop points per
/// second").
const RATE: f64 = 5200.0;
/// Skydive's logarithmic move timing matches [`RATE`] at this distance and is
/// `ln(1 + d / KNEE)` shaped elsewhere (`log1p(d / 100) * 600 / ln 7`).
const CALIBRATION: f64 = 600.0;
const KNEE: f64 = 100.0;
/// Longest wait before input is delivered; longer glides are compressed.
pub(super) const MAX_LEAD: Duration = Duration::from_millis(200);
/// Gesture steps arrive in real time: the cursor tracks them this quickly.
const TRACK: Duration = Duration::from_millis(48);
const REVEAL: Duration = Duration::from_millis(120);
const PRESS_IN: Duration = Duration::from_millis(60);
const PRESS_OUT: Duration = Duration::from_millis(140);
const CLICK_HOLD: Duration = Duration::from_millis(70);
const RIPPLE: Duration = Duration::from_millis(420);
const RIPPLE_STAGGER: Duration = Duration::from_millis(110);
/// How long the cursor stays after its last motion, then how long it fades.
pub(super) const IDLE: Duration = Duration::from_millis(1500);
const FADE_OUT: Duration = Duration::from_millis(300);
/// Redraw interval while anything animates.
pub(super) const FRAME_INTERVAL: Duration = Duration::from_millis(16);
pub(super) const RIPPLES: usize = 3;

/// How long a glide over `distance` takes: Skydive's logarithmic timing at the
/// balanced rate, capped at `cap`.
pub(super) fn glide_duration(distance: f64, cap: Duration) -> Duration {
	if distance.is_nan() || distance <= 0.5 {
		return Duration::ZERO;
	}
	let effective = (distance / KNEE).ln_1p() * CALIBRATION / (CALIBRATION / KNEE).ln_1p();
	Duration::from_secs_f64(effective / RATE).min(cap)
}

/// One rendered state of the cursor.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Frame {
	/// Hotspot (arrow tip) in global input coordinates.
	pub x:       f64,
	pub y:       f64,
	pub opacity: f32,
	/// 0 at rest, 1 fully pressed (the arrow shrinks toward its tip).
	pub press:   f32,
	/// Progress of each live click ripple around the hotspot, 0 to 1.
	pub ripples: [Option<f32>; RIPPLES],
}

#[derive(Clone, Copy, Debug)]
struct Glide {
	from:     Point,
	to:       Point,
	start:    Instant,
	duration: Duration,
}

impl Glide {
	fn end(&self) -> Instant {
		self.start + self.duration
	}

	fn at(&self, now: Instant) -> Point {
		let t = if self.duration.is_zero() {
			1.0
		} else {
			(now.saturating_duration_since(self.start).as_secs_f64() / self.duration.as_secs_f64())
				.min(1.0)
		};
		// Ease out: leave quickly, settle onto the target as input lands.
		let e = 1.0 - (1.0 - t).powi(3);
		(
			(self.to.0 - self.from.0).mul_add(e, self.from.0),
			(self.to.1 - self.from.1).mul_add(e, self.from.1),
		)
	}
}

#[derive(Clone, Copy, Debug)]
struct Press {
	down:       bool,
	/// Value when the last change began, and when it began.
	from:       f32,
	since:      Instant,
	release_at: Option<Instant>,
}

impl Press {
	fn value(&self, now: Instant) -> f32 {
		let (target, span) = if self.down {
			(1.0, PRESS_IN)
		} else {
			(0.0, PRESS_OUT)
		};
		let t =
			(now.saturating_duration_since(self.since).as_secs_f32() / span.as_secs_f32()).min(1.0);
		(target - self.from).mul_add(t, self.from)
	}

	fn set(&mut self, down: bool, now: Instant) {
		if self.down != down {
			self.from = self.value(now);
			self.down = down;
			self.since = now;
		}
	}

	fn settled_at(&self) -> Instant {
		match self.release_at {
			Some(at) => at + PRESS_OUT,
			None if self.down => self.since + PRESS_IN,
			// Never pressed since it appeared: nothing to settle.
			None if self.from == 0.0 => self.since,
			None => self.since + PRESS_OUT,
		}
	}
}

/// The cursor's whole timeline.
#[derive(Debug)]
pub(super) struct Motion {
	reduced:  bool,
	/// Where the current glide ends, or where the cursor rests; `None` until
	/// the first appearance. Queued drag segments continue from here.
	at:       Option<Point>,
	glide:    Option<Glide>,
	queue:    VecDeque<(Point, Duration)>,
	/// When the cursor last appeared; `None` while hidden.
	shown_at: Option<Instant>,
	press:    Press,
	ripples:  [Option<Instant>; RIPPLES],
	/// When the cursor last received a cue.
	touched:  Instant,
}

impl Motion {
	pub(super) const fn new(now: Instant) -> Self {
		Self {
			reduced:  false,
			at:       None,
			glide:    None,
			queue:    VecDeque::new(),
			shown_at: None,
			press:    Press { down: false, from: 0.0, since: now, release_at: None },
			ripples:  [None; RIPPLES],
			touched:  now,
		}
	}

	/// Reduced motion (the system preference): glides and fades become cuts.
	pub(super) const fn set_reduced(&mut self, reduced: bool) {
		self.reduced = reduced;
	}

	fn position(&self, now: Instant) -> Option<Point> {
		self.glide.map(|g| g.at(now)).or(self.at)
	}

	fn distance_to(&self, to: Point, now: Instant) -> f64 {
		self
			.position(now)
			.map_or(0.0, |from| (to.0 - from.0).hypot(to.1 - from.1))
	}

	fn paced(&self, distance: f64, cap: Duration) -> Duration {
		if self.reduced {
			Duration::ZERO
		} else {
			glide_duration(distance, cap)
		}
	}

	/// Appear (fading in) if hidden; true when this call revealed it.
	const fn reveal(&mut self, now: Instant) -> bool {
		if self.shown_at.is_some() {
			return false;
		}
		self.shown_at = Some(now);
		self.press = Press { down: false, from: 0.0, since: now, release_at: None };
		self.ripples = [None; RIPPLES];
		true
	}

	fn retarget(&mut self, to: Point, duration: Duration, now: Instant) {
		self.queue.clear();
		self.glide = self
			.position(now)
			.map(|from| Glide { from, to, start: now, duration });
		self.at = Some(to);
		self.touched = now;
	}

	/// Glide from wherever the cursor is to `to`, appearing first if hidden.
	/// Returns how long the caller should wait before delivering input there,
	/// at most `cap`.
	pub(super) fn lead(&mut self, to: Point, cap: Duration, now: Instant) -> Duration {
		self.advance(now);
		let glide = self.paced(self.distance_to(to, now), cap);
		let revealed = self.reveal(now);
		self.retarget(to, glide, now);
		if revealed && !self.reduced {
			// Let the user see it before the input it announces lands.
			glide.max(REVEAL).min(cap)
		} else {
			glide
		}
	}

	/// Queue a glide through each point after the current one, each paced by
	/// [`glide_duration`] (a drag the backend is delivering meanwhile).
	pub(super) fn follow(&mut self, path: &[Point], now: Instant) {
		self.advance(now);
		self.reveal(now);
		let mut from = self.queue.back().map(|&(p, _)| p).or(self.at);
		for &to in path {
			let distance = from.map_or(0.0, |f: Point| (to.0 - f.0).hypot(to.1 - f.1));
			self.queue.push_back((to, self.paced(distance, MAX_LEAD)));
			from = Some(to);
		}
		self.touched = now;
		self.advance(now);
	}

	/// Follow a real-time point (a gesture step) without delaying it.
	pub(super) fn track(&mut self, to: Point, now: Instant) {
		self.advance(now);
		self.reveal(now);
		let duration = self.paced(self.distance_to(to, now), TRACK);
		self.retarget(to, duration, now);
	}

	pub(super) fn press(&mut self, down: bool, now: Instant) {
		if self.shown_at.is_none() {
			return;
		}
		self.press.release_at = None;
		self.press.set(down, now);
		self.touched = now;
	}

	/// A click of `count` presses: a press pulse and one ripple per press.
	pub(super) fn click(&mut self, count: u32, now: Instant) {
		if self.shown_at.is_none() {
			return;
		}
		self.press.set(true, now);
		let presses = count.clamp(1, RIPPLES as u32);
		self.press.release_at = Some(now + CLICK_HOLD + RIPPLE_STAGGER * (presses - 1));
		if !self.reduced {
			let mut start = now;
			for slot in self.ripples.iter_mut().take(presses as usize) {
				*slot = Some(start);
				start += RIPPLE_STAGGER;
			}
		}
		self.touched = now;
	}

	/// Hide at once (capture, cancellation); the next cue reveals it again
	/// from where it was.
	pub(super) fn conceal(&mut self) {
		if let Some(&(last, _)) = self.queue.back() {
			self.at = Some(last);
		}
		self.queue.clear();
		self.glide = None;
		self.shown_at = None;
		self.ripples = [None; RIPPLES];
	}

	/// Advance queued glides and the click release to `now`.
	fn advance(&mut self, now: Instant) {
		if let Some(at) = self.press.release_at
			&& now >= at
		{
			self.press.release_at = None;
			self.press.set(false, at);
		}
		while self.glide.is_none_or(|g| now >= g.end()) {
			let Some((to, duration)) = self.queue.pop_front() else {
				break;
			};
			let start = self.glide.map_or(now, |g| g.end());
			let from = self.at.unwrap_or(to);
			self.glide = Some(Glide { from, to, start, duration });
			self.at = Some(to);
		}
		if self.glide.is_some_and(|g| now >= g.end()) {
			self.glide = None;
		}
		for slot in &mut self.ripples {
			if slot.is_some_and(|start| now >= start + RIPPLE) {
				*slot = None;
			}
		}
	}

	/// When everything in flight finishes; idling starts there.
	fn settled_at(&self) -> Instant {
		let mut at = self.touched.max(self.press.settled_at());
		if let Some(shown_at) = self.shown_at
			&& !self.reduced
		{
			at = at.max(shown_at + REVEAL);
		}
		if let Some(g) = self.glide {
			at = at.max(g.end());
		}
		at += self.queue.iter().map(|&(_, d)| d).sum::<Duration>();
		for start in self.ripples.iter().flatten() {
			at = at.max(*start + RIPPLE);
		}
		at
	}

	const fn held(&self) -> bool {
		self.press.down && self.press.release_at.is_none()
	}

	/// The frame to show at `now`, or `None` once the cursor is hidden (never
	/// shown, concealed or faded out after idling).
	pub(super) fn frame(&mut self, now: Instant) -> Option<Frame> {
		self.advance(now);
		let shown_at = self.shown_at?;
		let (x, y) = self.position(now)?;
		let idle_at = self.settled_at() + IDLE;
		let fade = if self.reduced {
			Duration::ZERO
		} else {
			FADE_OUT
		};
		// A held button keeps the cursor up however long the hold lasts.
		let held = self.held();
		if !held && now >= idle_at + fade {
			self.conceal();
			return None;
		}
		let fade_out = if held || now < idle_at {
			1.0
		} else {
			1.0 - (now - idle_at).as_secs_f32() / FADE_OUT.as_secs_f32()
		};
		let fade_in = if self.reduced {
			1.0
		} else {
			(now.saturating_duration_since(shown_at).as_secs_f32() / REVEAL.as_secs_f32()).min(1.0)
		};
		let mut ripples = [None; RIPPLES];
		for (out, start) in ripples.iter_mut().zip(self.ripples) {
			*out = start.filter(|s| now >= *s).map(|s| {
				(now.saturating_duration_since(s).as_secs_f32() / RIPPLE.as_secs_f32()).min(1.0)
			});
		}
		Some(Frame {
			x,
			y,
			opacity: (fade_in * fade_out).clamp(0.0, 1.0),
			press: self.press.value(now).clamp(0.0, 1.0),
			ripples,
		})
	}

	/// When the next frame is due: soon while anything animates or fades, at
	/// the idle deadline while resting, never while hidden or held at rest.
	pub(super) fn next_wake(&self, now: Instant) -> Option<Instant> {
		self.shown_at?;
		let settled = self.settled_at();
		let held = self.held();
		if now < settled || (!held && now >= settled + IDLE) {
			Some(now + FRAME_INTERVAL)
		} else if held {
			None
		} else {
			Some(settled + IDLE)
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn ms(n: u64) -> Duration {
		Duration::from_millis(n)
	}

	#[test]
	fn glide_timing_matches_skydive_balanced_rate_and_is_capped() {
		// 600 points at 5200 points per second.
		let at_600 = glide_duration(600.0, Duration::MAX).as_secs_f64();
		assert!((at_600 - 600.0 / 5200.0).abs() < 1e-9, "{at_600}");
		// Logarithmic: short hops are proportionally slower, long ones faster.
		let at_100 = glide_duration(100.0, Duration::MAX).as_secs_f64();
		let at_2000 = glide_duration(2000.0, Duration::MAX).as_secs_f64();
		assert!(at_100 > 100.0 / 5200.0 && at_100 < at_600);
		assert!(at_2000 < 2000.0 / 5200.0 && at_2000 > at_600);
		assert_eq!(glide_duration(10_000.0, MAX_LEAD), MAX_LEAD);
		assert_eq!(glide_duration(0.2, MAX_LEAD), Duration::ZERO);
		assert_eq!(glide_duration(f64::NAN, MAX_LEAD), Duration::ZERO);
	}

	#[test]
	fn first_lead_reveals_at_the_target_then_later_leads_glide_from_it() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		assert!(m.frame(t0).is_none(), "hidden before any cue");
		let wait = m.lead((100.0, 100.0), MAX_LEAD, t0);
		assert_eq!(wait, REVEAL, "a first appearance waits for the reveal");
		let f = m.frame(t0 + ms(60)).unwrap();
		assert_eq!((f.x, f.y), (100.0, 100.0));
		assert!(f.opacity > 0.0 && f.opacity < 1.0, "fading in: {}", f.opacity);

		let t1 = t0 + ms(500);
		let wait = m.lead((700.0, 100.0), MAX_LEAD, t1);
		assert_eq!(wait, glide_duration(600.0, MAX_LEAD));
		let mid = m.frame(t1 + wait / 2).unwrap();
		assert!(mid.x > 100.0 && mid.x < 700.0, "mid-glide: {}", mid.x);
		assert_eq!(mid.opacity, 1.0);
		let end = m.frame(t1 + wait).unwrap();
		assert_eq!((end.x, end.y), (700.0, 100.0), "arrives exactly when the wait ends");
	}

	#[test]
	fn a_new_lead_starts_from_the_interpolated_position_not_the_old_target() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.lead((0.0, 0.0), MAX_LEAD, t0);
		let t1 = t0 + ms(400);
		let wait = m.lead((1000.0, 0.0), MAX_LEAD, t1);
		let x = m.frame(t1 + wait / 3).unwrap().x;
		let t2 = t1 + wait / 3;
		m.lead((x, 300.0), MAX_LEAD, t2);
		let f = m.frame(t2 + ms(1)).unwrap();
		assert!((f.x - x).abs() < 1.0, "no jump back toward the abandoned target: {} vs {x}", f.x);
	}

	#[test]
	fn click_pulses_press_and_staggers_one_ripple_per_press() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.lead((10.0, 10.0), MAX_LEAD, t0);
		let t1 = t0 + ms(300);
		m.click(2, t1);
		let pressed = m.frame(t1 + PRESS_IN).unwrap();
		assert_eq!(pressed.press, 1.0);
		assert!(pressed.ripples[0].is_some() && pressed.ripples[1].is_none());
		let both = m.frame(t1 + RIPPLE_STAGGER + ms(10)).unwrap();
		assert!(both.ripples[0].is_some() && both.ripples[1].is_some());
		let released = m
			.frame(t1 + CLICK_HOLD + RIPPLE_STAGGER + PRESS_OUT)
			.unwrap();
		assert_eq!(released.press, 0.0, "a click releases by itself");
		let done = m.frame(t1 + RIPPLE_STAGGER + RIPPLE).unwrap();
		assert_eq!(done.ripples, [None; RIPPLES]);
	}

	#[test]
	fn idles_then_fades_out_then_hides_and_reappears_where_it_was() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.lead((50.0, 60.0), MAX_LEAD, t0);
		let settled = t0 + REVEAL;
		let just_before_idle = settled + IDLE.checked_sub(ms(1)).unwrap();
		assert_eq!(m.frame(just_before_idle).unwrap().opacity, 1.0);
		let fading = m.frame(settled + IDLE + FADE_OUT / 2).unwrap();
		assert!(fading.opacity > 0.0 && fading.opacity < 1.0);
		assert!(m.frame(settled + IDLE + FADE_OUT).is_none());
		assert_eq!(m.next_wake(settled + IDLE + FADE_OUT), None, "no frames while hidden");
		// The next lead fades in at the old spot and glides from it.
		let t1 = settled + ms(5000);
		m.lead((650.0, 60.0), MAX_LEAD, t1);
		let f = m.frame(t1).unwrap();
		assert_eq!((f.x, f.y), (50.0, 60.0));
	}

	#[test]
	fn a_held_button_keeps_the_cursor_up_until_released() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.lead((0.0, 0.0), MAX_LEAD, t0);
		m.press(true, t0 + REVEAL);
		let later = t0 + ms(10_000);
		assert_eq!(m.frame(later).unwrap().press, 1.0);
		assert_eq!(m.next_wake(later), None, "a held, settled cursor needs no frames");
		m.press(false, later);
		assert!(m.frame(later + PRESS_OUT + IDLE + FADE_OUT).is_none());
	}

	#[test]
	fn follow_walks_a_drag_path_segment_by_segment() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.lead((0.0, 0.0), MAX_LEAD, t0);
		let t1 = t0 + REVEAL;
		m.follow(&[(600.0, 0.0), (600.0, 600.0)], t1);
		let first = glide_duration(600.0, MAX_LEAD);
		let at_corner = m.frame(t1 + first).unwrap();
		assert!((at_corner.x - 600.0).abs() < 1e-6 && at_corner.y.abs() < 1e-6);
		let end = m.frame(t1 + first * 2).unwrap();
		assert_eq!((end.x, end.y), (600.0, 600.0));
	}

	#[test]
	fn conceal_hides_immediately_and_reduced_motion_cuts() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.set_reduced(true);
		assert_eq!(m.lead((5.0, 5.0), MAX_LEAD, t0), Duration::ZERO);
		assert_eq!(m.lead((900.0, 5.0), MAX_LEAD, t0), Duration::ZERO);
		let f = m.frame(t0).unwrap();
		assert_eq!((f.x, f.opacity), (900.0, 1.0));
		m.click(1, t0);
		assert_eq!(m.frame(t0).unwrap().ripples, [None; RIPPLES]);
		m.conceal();
		assert!(m.frame(t0).is_none());
	}
}
