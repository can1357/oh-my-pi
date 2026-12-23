//! The agent cursor's timeline: where it is, how it moves and how it fades at
//! any instant. Pure state, separate from any window, so its timing is tested
//! without a display.

use std::time::{Duration, Instant};

use super::{
	Appearance,
	drag::{Drag, Marks, Scene},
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
pub(super) const PRESS_OUT: Duration = Duration::from_millis(140);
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
	/// the first appearance.
	at:       Option<Point>,
	glide:    Option<Glide>,
	/// When the cursor last appeared; `None` while hidden.
	shown_at: Option<Instant>,
	press:    Press,
	ripples:  [Option<Instant>; RIPPLES],
	/// When the cursor last received a cue.
	touched:  Instant,
	/// The current press and the path it took, until its marks are gone.
	drag:     Option<Drag>,
}

impl Motion {
	pub(super) const fn new(now: Instant) -> Self {
		Self {
			reduced:  false,
			at:       None,
			glide:    None,
			shown_at: None,
			press:    Press { down: false, from: 0.0, since: now, release_at: None },
			ripples:  [None; RIPPLES],
			touched:  now,
			drag:     None,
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
	fn reveal(&mut self, now: Instant) -> bool {
		if self.shown_at.is_some() {
			return false;
		}
		self.shown_at = Some(now);
		self.press = Press { down: false, from: 0.0, since: now, release_at: None };
		self.ripples = [None; RIPPLES];
		self.drag = None;
		true
	}

	fn retarget(&mut self, to: Point, duration: Duration, now: Instant) {
		let from = self.position(now);
		if !self.held() {
			self.drag = None;
		} else if let (Some(from), Some(drag)) = (from, self.drag.as_mut()) {
			drag.travel(from, to, now, now + duration);
		}
		self.glide = from.map(|from| Glide { from, to, start: now, duration });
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

	/// Drag points arrive at the backend's pace. Easing between them would
	/// leave the cursor travelling after the button came up.
	pub(super) fn drag(&mut self, at: Point, now: Instant) {
		self.reveal(now);
		if let (Some(from), Some(drag)) = (self.position(now), self.drag.as_mut()) {
			drag.travel(from, at, now, now);
		}
		self.glide = None;
		self.at = Some(at);
		self.ripples = [None; RIPPLES];
		self.press(true, now);
	}

	/// Follow a real-time point (a gesture step) without delaying it.
	pub(super) fn track(&mut self, to: Point, now: Instant) {
		self.advance(now);
		// A scoped capture hides the overlay, not the gesture. Restart
		// from the last contact without reviving pre-capture marks.
		let held = self.held();
		if self.reveal(now) && held {
			self.press(true, now);
		}
		let duration = self.paced(self.distance_to(to, now), TRACK);
		self.retarget(to, duration, now);
	}

	/// A button change. A new press starts a drag where the cursor rests; its
	/// release leaves the drag's marks to go out by themselves.
	pub(super) fn press(&mut self, down: bool, now: Instant) {
		if self.shown_at.is_none() && down {
			return;
		}
		let held = self.held();
		self.press.release_at = None;
		self.press.set(down, now);
		if self.reduced {
			self.press.from = if down { 1.0 } else { 0.0 };
		}
		self.touched = now;
		if down && !held {
			// A gesture can press before its approach glide finishes. Land on
			// the submitted contact so the approach never becomes a drag leg.
			self.glide = None;
			self.drag = self.at.map(|at| Drag::new(at, now));
		} else if !down
			&& held
			&& let Some(drag) = self.drag.as_mut()
		{
			drag.release(now);
		}
	}

	/// A click of `count` presses: a press pulse and one ripple per press.
	pub(super) fn click(&mut self, count: u32, now: Instant) {
		if self.shown_at.is_none() {
			return;
		}
		self.drag = None;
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
	pub(super) const fn conceal(&mut self) {
		self.glide = None;
		self.shown_at = None;
		self.ripples = [None; RIPPLES];
	}

	/// Advance the glide and the click release to `now`.
	fn advance(&mut self, now: Instant) {
		if let Some(at) = self.press.release_at
			&& now >= at
		{
			self.press.release_at = None;
			self.press.set(false, at);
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
		for start in self.ripples.iter().flatten() {
			at = at.max(*start + RIPPLE);
		}
		at
	}

	pub(super) const fn held(&self) -> bool {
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

	/// Fill `marks` with what the current drag adds to `frame`, or nothing.
	pub(super) fn decorate(
		&mut self,
		frame: &Frame,
		now: Instant,
		appearance: Appearance,
		marks: &mut Marks,
	) {
		marks.clear();
		let Some(drag) = self.drag.as_mut() else {
			return;
		};
		if drag.finished(now, self.reduced) {
			self.drag = None;
			return;
		}
		let scene = Scene {
			at: (frame.x, frame.y),
			press: frame.press,
			reduced: self.reduced,
			now,
			palette: appearance.palette,
		};
		drag.paint(&scene, marks);
	}

	/// When the next frame is due: soon while anything animates or fades, at
	/// the idle deadline while resting, never while hidden or held at rest.
	/// A drag's marks animate on top of the cursor's own settling; idling
	/// still counts from the latter.
	pub(super) fn next_wake(&self, now: Instant) -> Option<Instant> {
		self.shown_at?;
		let settled = self.settled_at();
		let held = self.held();
		let busy = self
			.drag
			.as_ref()
			.and_then(|d| d.settles_at(self.reduced))
			.map_or(settled, |at| at.max(settled));
		if now < busy || (!held && now >= settled + IDLE) {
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
	fn a_drag_stops_at_the_last_point_sent_even_when_released_mid_path() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		m.lead((0.0, 0.0), MAX_LEAD, t0);
		let down = t0 + REVEAL;
		m.drag((0.0, 0.0), down);
		m.drag((600.0, 0.0), down + ms(16));
		let corner = m.frame(down + ms(16)).unwrap();
		assert_eq!((corner.x, corner.y), (600.0, 0.0));
		let up = down + ms(32);
		m.drag((100.0, 50.0), up);
		m.press(false, up);
		let released = m.frame(up).unwrap();
		assert_eq!((released.x, released.y), (100.0, 50.0));
		let settled = m.frame(up + PRESS_OUT).unwrap();
		assert_eq!((settled.x, settled.y, settled.press), (100.0, 50.0, 0.0));
	}

	/// How many marks the drag adds to the frame at `now`.
	fn marks_at(m: &mut Motion, marks: &mut Marks, now: Instant) -> usize {
		let f = m.frame(now).unwrap();
		m.decorate(&f, now, Appearance::default(), marks);
		marks.dots().len()
	}

	#[test]
	fn a_drag_animates_its_marks_then_needs_no_frames_while_held_still() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		let mut marks = Marks::default();
		m.lead((0.0, 0.0), MAX_LEAD, t0);
		let down = t0 + REVEAL;
		m.drag((0.0, 0.0), down);
		assert_eq!(marks_at(&mut m, &mut marks, down), 0, "a press alone adds nothing");
		assert_eq!(m.next_wake(down + PRESS_IN), None, "held without moving: no frames");
		let moved = down + ms(100);
		m.drag((150.0, 0.0), moved);
		assert!(marks_at(&mut m, &mut marks, moved + ms(16)) > 0);
		assert_eq!(m.next_wake(moved + ms(16)), Some(moved + ms(16) + FRAME_INTERVAL));
		let still = moved + ms(700);
		assert!(marks_at(&mut m, &mut marks, still) > 0, "Grip stays while held");
		assert_eq!(m.next_wake(still), None, "held still: no idle wakeups");
		m.press(false, still);
		assert!(marks_at(&mut m, &mut marks, still + ms(60)) > 0, "letting go");
		assert_eq!(marks_at(&mut m, &mut marks, still + PRESS_OUT), 0);
		assert_eq!(m.next_wake(still + PRESS_OUT), Some(still + PRESS_OUT + IDLE), "idles as before");
	}

	#[test]
	fn only_a_held_contact_leaves_marks_and_a_conceal_or_new_action_drops_them() {
		let t0 = Instant::now();
		let mut m = Motion::new(t0);
		let mut marks = Marks::default();
		m.lead((0.0, 0.0), MAX_LEAD, t0);
		let t1 = t0 + ms(300);
		m.track((200.0, 0.0), t1);
		assert_eq!(marks_at(&mut m, &mut marks, t1 + ms(20)), 0, "a move without the button");
		// A gesture: the button goes down where the cursor rests, a later step
		// moves.
		m.press(true, t1 + ms(100));
		m.track((200.0, 150.0), t1 + ms(200));
		assert!(marks_at(&mut m, &mut marks, t1 + ms(230)) > 0, "a held gesture step drags");
		m.conceal();
		let t2 = t1 + ms(300);
		m.lead((300.0, 0.0), MAX_LEAD, t2);
		assert_eq!(marks_at(&mut m, &mut marks, t2), 0, "nothing survives a conceal");
		// A released drag's trail goes out by itself, or at the next click.
		m.drag((300.0, 0.0), t2 + ms(200));
		m.drag((300.0, 120.0), t2 + ms(216));
		m.press(false, t2 + ms(266));
		assert!(marks_at(&mut m, &mut marks, t2 + ms(300)) > 0, "the trail outlives the drop");
		m.click(1, t2 + ms(320));
		assert_eq!(marks_at(&mut m, &mut marks, t2 + ms(320)), 0);
		// The glide to the next action is not part of the drag.
		let t3 = t2 + ms(1000);
		m.drag((300.0, 120.0), t3);
		m.drag((300.0, 0.0), t3 + ms(16));
		m.press(false, t3 + ms(66));
		let wait = m.lead((300.0, 400.0), MAX_LEAD, t3 + ms(80));
		assert_eq!(marks_at(&mut m, &mut marks, t3 + ms(80) + wait), 0);
	}

	#[test]
	fn pressing_during_an_approach_starts_the_trail_at_contact() {
		let now = Instant::now();
		let mut m = Motion::new(now);
		m.lead((100.0, 100.0), MAX_LEAD, now);
		let down = now + REVEAL;
		m.track((200.0, 100.0), down);
		m.press(true, down);
		m.track((200.0, 160.0), down + ms(5));
		let moving = down + ms(30);
		let frame = m.frame(moving).unwrap();
		assert_eq!(frame.x, 200.0);
		let mut marks = Marks::default();
		m.decorate(&frame, moving, Appearance::default(), &mut marks);
		assert!(marks.dots().iter().any(|p| p.y < -10), "the vertical drag is visible");
		assert!(marks.dots().iter().all(|p| (-12..=21).contains(&p.x)), "no approach trail");
	}

	#[test]
	fn finishing_during_a_gesture_glide_leaves_a_trail_into_the_drop() {
		let now = Instant::now();
		let mut m = Motion::new(now);
		m.lead((0.0, 0.0), MAX_LEAD, now);
		m.press(true, now);
		m.track((200.0, 0.0), now + REVEAL);
		m.press(false, now + REVEAL + ms(1));
		let mut marks = Marks::default();
		marks_at(&mut m, &mut marks, now + REVEAL + TRACK);
		assert!(marks.dots().iter().any(|p| (-50..-10).contains(&p.x)));
	}

	#[test]
	fn a_held_gesture_resumes_after_capture_but_a_hidden_release_ends_it() {
		let now = Instant::now();
		let mut m = Motion::new(now);
		let mut marks = Marks::default();
		m.lead((0.0, 0.0), MAX_LEAD, now);
		m.press(true, now);
		m.track((100.0, 0.0), now + ms(100));
		m.conceal();
		m.track((100.0, 100.0), now + ms(200));
		assert!(marks_at(&mut m, &mut marks, now + ms(280)) > 0);
		assert!(marks.dots().iter().all(|p| p.x > -12), "no old horizontal leg");
		m.conceal();
		m.press(false, now + ms(300));
		m.track((200.0, 100.0), now + ms(400));
		assert_eq!(marks_at(&mut m, &mut marks, now + ms(480)), 0);
	}

	#[test]
	fn fractional_steps_eventually_light_grip() {
		let now = Instant::now();
		let mut m = Motion::new(now);
		let mut marks = Marks::default();
		for i in 0..=40 {
			m.drag((f64::from(i) / 4.0, 0.0), now + ms(i as u64 * 16));
		}
		assert!(marks_at(&mut m, &mut marks, now + ms(650)) > 0);
	}

	#[test]
	fn reduced_motion_keeps_the_same_rim_even_on_a_fast_jump() {
		let now = Instant::now();
		let mut m = Motion::new(now);
		m.set_reduced(true);
		m.drag((0.0, 0.0), now);
		m.drag((250.0, 0.0), now + ms(16));
		let mut marks = Marks::default();
		assert!(marks_at(&mut m, &mut marks, now + ms(16)) > 0);
		let first = marks.dots().to_vec();
		assert!(first.iter().all(|mark| mark.x >= -2), "no trail behind the rim");
		marks_at(&mut m, &mut marks, now + ms(200));
		assert_eq!(marks.dots(), first);
		assert_eq!(m.next_wake(now + ms(200)), None, "no animation while held");
		let up = now + ms(600);
		m.press(false, up);
		assert_eq!(marks_at(&mut m, &mut marks, up), 0, "the rim vanishes on release");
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
