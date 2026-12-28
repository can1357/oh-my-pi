//! What a drag adds around the agent cursor once the contact has moved.
//!
//! Comet: a short dithered ribbon at the contact that breaks into specks shed
//! on the path actually taken. Each mark spends its life by distance back and
//! by age together, so nothing lies further than [`REACH`] from the sprite or
//! outlives [`LIFE`], however long the drag, and the trail keeps going out
//! after the drop. The drag's origin is never drawn.
//!
//! Grip: a lit one-pixel rim on the sprite's own edge. It closes from the
//! contact to the heel when the drag is recognized, stays for as long as the
//! button is down and lets go in dither as the press does.
//!
//! Reduced motion keeps only a static Grip. Pure state: each overlay paints
//! the [`Marks`] it is given.
//!
//! The Chrome relay draws the same trail on a canvas in
//! `packages/browser-relay/extension/overlay/drag.ts`, a port of `walk`,
//! `wake` and `ribbon` checked against [`comet_fixture`]. Their arithmetic
//! avoids fused multiply-adds and `hypot` so the port computes the same
//! values; only `powf` may differ in its last bit. Grip's rim, the ramps and
//! the constants reach the relay through `agent_cursor_art`.

use std::{
	collections::VecDeque,
	time::{Duration, Instant},
};

use super::{
	motion::{PRESS_OUT, Point},
	palette::{self, Palette},
	sprite::{self, HIGHLIGHT, HOTSPOT, INK, SIDE, blend, diagonal, grain},
};

/// How far back along the path a trail reaches, in points.
pub(super) const REACH: f64 = 128.0;
/// How long a mark lasts after the contact passed it.
pub(super) const LIFE: Duration = Duration::from_millis(700);
/// The contact is dragging once it is this far from where the button went down.
pub(super) const SLOP: f64 = 3.0;
/// How long Grip takes to close around the sprite.
pub(super) const GRIP_CLOSE: Duration = Duration::from_millis(70);
/// The ribbon's station spacing along the path; the wake's is twice it.
pub(super) const PITCH: f64 = 0.75;
/// Path corners kept. Backends space drag points 16 ms apart, so one
/// [`LIFE`] needs about 44; a denser path loses its far end first.
const CORNERS: usize = 64;
/// Upper bound on the marks of one frame.
const MAX_MARKS: usize = 4096;
/// Marks stay within this many points of the hotspot.
const BOUND: i32 = REACH as i32 + 16;
/// The overlay grows around the sprite's cell in steps of this many points,
/// so a trail resizes it rarely.
const GROWTH: i32 = 16;
/// Opacity of the ink pixel under every trail mark, below and to its right.
pub(super) const EDGE: f64 = 0.42;

/// One point-sized dot, in points from the hotspot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Mark {
	pub x:    i16,
	pub y:    i16,
	/// `0xAARRGGBB`, straight alpha.
	pub argb: u32,
}

/// Overlay bounds in points from the hotspot: `left..right` by `top..bottom`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Extent {
	pub left:   i32,
	pub top:    i32,
	pub right:  i32,
	pub bottom: i32,
}

impl Extent {
	/// The sprite's own cell, which also holds the widest click ring.
	pub(super) const BASE: Self = Self {
		left:   -(HOTSPOT as i32),
		top:    -(HOTSPOT as i32),
		right:  (SIDE - HOTSPOT) as i32,
		bottom: (SIDE - HOTSPOT) as i32,
	};

	fn around(dots: &[Mark]) -> Self {
		let base = Self::BASE;
		let Some(first) = dots.first() else {
			return base;
		};
		let (mut left, mut top) = (first.x, first.y);
		let (mut right, mut bottom) = (first.x, first.y);
		for m in dots {
			left = left.min(m.x);
			top = top.min(m.y);
			right = right.max(m.x);
			bottom = bottom.max(m.y);
		}
		let grow = |by: i32| (by.max(0) + GROWTH - 1) / GROWTH * GROWTH;
		Self {
			left:   base.left - grow(base.left - i32::from(left)),
			top:    base.top - grow(base.top - i32::from(top)),
			right:  base.right + grow(i32::from(right) + 1 - base.right),
			bottom: base.bottom + grow(i32::from(bottom) + 1 - base.bottom),
		}
	}
}

/// The marks of one frame, painted in order over click rings and under the
/// sprite, with the overlay extent that holds them all.
pub(super) struct Marks {
	pub input_scale: f64,
	dots:            Vec<Mark>,
	extent:          Extent,
	tones:           Option<(u8, Tones)>,
	/// Grip's rim for each press step, computed on first use.
	rims:            [Vec<RimPixel>; 5],
	lit:             Vec<Lit>,
	trail:           Vec<Sample>,
}

impl Default for Marks {
	fn default() -> Self {
		Self {
			input_scale: 1.0,
			dots:        Vec::new(),
			extent:      Extent::BASE,
			tones:       None,
			rims:        Default::default(),
			lit:         Vec::new(),
			trail:       Vec::new(),
		}
	}
}

impl Marks {
	pub(super) fn dots(&self) -> &[Mark] {
		&self.dots
	}

	pub(super) const fn extent(&self) -> Extent {
		self.extent
	}

	pub(super) fn clear(&mut self) {
		self.dots.clear();
		self.extent = Extent::BASE;
	}
}

/// A 32-step color ramp, as the canvas guides sample it.
pub(super) struct Ramp(pub [u32; 32]);

impl Ramp {
	fn new(colors: &[u32], at: &[f64]) -> Self {
		Self(std::array::from_fn(|n| {
			let u = n as f64 / 31.0;
			let mut i = 0;
			while i < at.len() - 2 && u > at[i + 1] {
				i += 1;
			}
			let t = ((u - at[i]) / (at[i + 1] - at[i])).clamp(0.0, 1.0);
			blend(colors[i], colors[i + 1], t)
		}))
	}

	fn even(colors: &[u32]) -> Self {
		let last = (colors.len() - 1) as f64;
		let at: Vec<f64> = (0..colors.len()).map(|i| i as f64 / last).collect();
		Self::new(colors, &at)
	}

	fn at(&self, u: f64) -> u32 {
		self.0[ramp_index(u)]
	}
}

/// The ramp step that `u`, 0 to 1, samples.
fn ramp_index(u: f64) -> usize {
	(u.clamp(0.0, 1.0) * 31.0).round() as usize
}

/// Everything the marks paint with, from the palette's stops and caps.
pub(super) struct Tones {
	/// The face's gradient: sparks.
	pub hot:  Ramp,
	/// The gradient a quarter toward the caps: Grip's rim.
	pub mid:  Ramp,
	/// The caps: embers.
	pub deep: Ramp,
	/// From the heel's stop at the contact back to the first cap: the ribbon.
	pub cool: Ramp,
}

impl Tones {
	pub(super) fn new(colors: &Palette) -> Self {
		let stops = colors.stops;
		let caps = &colors.caps[..];
		let mids: [u32; 3] = std::array::from_fn(|i| {
			let cap = (i * (caps.len() - 1)) as f64 / 2.0;
			blend(stops[i], caps[cap.round() as usize], 0.25)
		});
		let face = [0.0, 0.52, 1.0];
		Self {
			hot:  Ramp::new(&stops, &face),
			mid:  Ramp::new(&mids, &face),
			deep: Ramp::even(caps),
			cool: Ramp::new(&[mids[2], mids[1], mids[0], caps[0]], &[0.0, 0.38, 0.74, 1.0]),
		}
	}
}

/// One pixel of Grip's rim: its offset from the contact, how closed Grip must
/// be to light it, the grain it lets go at, and its step of the `mid` ramp.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct RimPixel {
	pub x:     i16,
	pub y:     i16,
	pub close: f64,
	pub grain: f64,
	pub shade: u8,
}

/// Grip's rim at press step `press`, in the order it is painted.
pub(super) fn grip(press: usize) -> Vec<RimPixel> {
	rim(press)
		.into_iter()
		.map(|(x, y)| {
			let (fx, fy) = (f64::from(x), f64::from(y));
			RimPixel {
				x,
				y,
				close: fy.mul_add(1.1, fx + 4.0) / 44.0,
				grain: grain(i32::from(x), i32::from(y)),
				shade: ramp_index(diagonal(fx, fy)) as u8,
			}
		})
		.collect()
}

/// The empty pixels touching the arrow at press step `press`, as offsets from
/// the contact: where Grip lights its rim.
fn rim(press: usize) -> Vec<(i16, i16)> {
	let (blade, ..) = sprite::blade(press);
	let cell = |x: i16, y: i16| {
		(0..20).contains(&x) && (0..24).contains(&y) && blade[y as usize][x as usize]
	};
	// The outline covers every pixel next to an interior cell.
	let solid = |x: i16, y: i16| (-1..=1).any(|j| (-1..=1).any(|i| cell(x + i, y + j)));
	let mut rim = Vec::new();
	for y in -1..=24 {
		for x in -1..=20 {
			if !solid(x, y) && (-1..=1).any(|j| (-1..=1).any(|i| solid(x + i, y + j))) {
				rim.push((x - 1, y - 1));
			}
		}
	}
	rim
}

/// A trail mark before it is placed: absolute point, color, opacity.
#[derive(Clone, Copy, Debug)]
pub(super) struct Lit {
	x:     i32,
	y:     i32,
	rgb:   u32,
	alpha: f64,
}

/// A path corner as the walk reads it, newest first: distance travelled, and
/// its age in milliseconds where a segment ends at it and where one leaves it.
#[derive(Clone, Copy)]
struct Sample {
	x:       f64,
	y:       f64,
	s:       f64,
	arrived: f64,
	left:    f64,
}

/// A point on the path, pinned to the distance travelled when it was laid.
struct Station {
	k:   i64,
	x:   f64,
	y:   f64,
	tx:  f64,
	ty:  f64,
	age: f64,
	/// How far back it lies: 0 at the sprite, 1 at [`REACH`].
	far: f64,
}

/// Stations every `pitch` points from the newest back. Corners may be far
/// apart (backends send a drag as a few jumps); the path between two is the
/// straight line. `visit` returns false to stop.
#[allow(
	clippy::suboptimal_flops,
	reason = "the relay's port does the same operations in the same order"
)]
fn walk(trail: &[Sample], at: Point, pitch: f64, mut visit: impl FnMut(&Station) -> bool) {
	let Some(head) = trail.first().map(|h| h.s) else {
		return;
	};
	for pair in trail.windows(2) {
		let (newer, older) = (pair[0], pair[1]);
		let run = newer.s - older.s;
		let (dx, dy) = (newer.x - older.x, newer.y - older.y);
		let chord = length(dx, dy);
		if run <= 0.0 || chord == 0.0 {
			continue;
		}
		let (tx, ty) = (dx / chord, dy / chord);
		// Stations strictly after the older corner, up to the newer one.
		let first = (older.s / pitch).floor() as i64 + 1;
		for k in (first..=(newer.s / pitch).floor() as i64).rev() {
			let back = head - k as f64 * pitch;
			if back > REACH {
				return;
			}
			let u = (k as f64 * pitch - older.s) / run;
			let (x, y) = (older.x + dx * u, older.y + dy * u);
			let far = back.max(length(x - at.0, y - at.1)) / REACH;
			let age = older.left + (newer.arrived - older.left) * u;
			if !visit(&Station { k, x, y, tx, ty, age, far }) {
				return;
			}
		}
	}
}

/// The length of `(dx, dy)`. A correctly rounded square root, unlike
/// `hypot`, gives the relay's port the same bits.
#[allow(
	clippy::suboptimal_flops,
	clippy::imprecise_flops,
	reason = "the relay's port does the same operations in the same order"
)]
fn length(dx: f64, dy: f64) -> f64 {
	(dx * dx + dy * dy).sqrt()
}

/// Rounds halves up, as the canvas places a dot.
fn place(v: f64) -> i32 {
	(v + 0.5).floor() as i32
}

fn hash(a: i64, b: u32) -> f64 {
	let h = ((a as u32) ^ 0x9e37_79b9).wrapping_mul(0x85eb_ca6b)
		^ b.wrapping_add(0x1656_67b1).wrapping_mul(0xc2b2_ae35);
	let h = (h ^ (h >> 15)).wrapping_mul(0x2c1b_3c6d);
	f64::from(h ^ (h >> 12)) / 4_294_967_296.0
}

fn ease(u: f64) -> f64 {
	1.0 - (1.0 - u.clamp(0.0, 1.0)).powi(3)
}

/// Whole milliseconds stay exact, as the page's clock reports them.
fn ms(d: Duration) -> f64 {
	d.as_nanos() as f64 / 1_000_000.0
}

/// Scripted drags and the comet each shows, for the relay's port of the
/// trail: moves as `[ms, x, y]` from the press, then the marks at each query
/// time, in palette `palette`.
pub(super) fn comet_fixture() -> serde_json::Value {
	const PALETTE: u8 = 3;
	// Fractional points, a move shorter than half a pixel, a sparse jump, a
	// reversal and a pause long enough for the head to go out.
	const MOVES: [(u64, f64, f64); 11] = [
		(0, 100.25, 200.5),
		(16, 104.0, 201.0),
		(32, 111.5, 203.25),
		(48, 123.0, 207.0),
		(64, 123.2, 207.1),
		(80, 140.0, 215.5),
		(96, 180.0, 240.0),
		(112, 150.5, 236.75),
		(128, 149.0, 236.0),
		(600, 152.0, 236.0),
		(616, 190.0, 180.0),
	];
	const QUERIES: [u64; 8] = [40, 100, 120, 200, 400, 620, 700, 1000];
	let tones = Tones::new(palette::palette(PALETTE));
	let t0 = Instant::now();
	let at = |t: u64| t0 + Duration::from_millis(t);
	let queries: Vec<serde_json::Value> = QUERIES
		.iter()
		.map(|&query| {
			let (_, x, y) = MOVES[0];
			let mut drag = Drag::new((x, y), at(0));
			let mut head = (x, y);
			for &(t, x, y) in MOVES.iter().skip(1).take_while(|(t, ..)| *t <= query) {
				drag.travel(head, (x, y), at(t), at(t));
				head = (x, y);
			}
			serde_json::json!({ "t": query, "marks": drag.comet(head, at(query), &tones) })
		})
		.collect();
	let moves: Vec<[f64; 3]> = MOVES.iter().map(|&(t, x, y)| [t as f64, x, y]).collect();
	serde_json::json!({ "palette": PALETTE, "moves": moves, "queries": queries })
}

/// Specks shed on the path. Each drifts off the line as it ages and goes out
/// on its own clock, held back until a fifth of its life is spent so the
/// ribbon owns the contact.
#[allow(
	clippy::suboptimal_flops,
	reason = "the relay's port does the same operations in the same order"
)]
fn wake(trail: &[Sample], at: Point, tones: &Tones, lit: &mut Vec<Lit>) {
	const AFTER: f64 = 0.22;
	let life = ms(LIFE);
	walk(trail, at, 2.0 * PITCH, |p| {
		let left = 1.0 - p.far - p.age / (life * (0.5 * hash(p.k, 1) + 0.5));
		if left <= 0.0 || left > 1.0 - AFTER || hash(p.k, 2) > 0.4 + left {
			return true;
		}
		let side = 2.0 * hash(p.k, 3) - 1.0;
		let drift = side * (5.0 * side.abs() + 1.0) * (1.25 - 0.45 * left);
		let x = place(p.x - p.ty * drift);
		let y = place(p.y + p.tx * drift);
		let tint = hash(p.k, 4);
		let rgb = if tint < 0.25 {
			HIGHLIGHT
		} else if tint < 0.65 {
			tones.hot.at(hash(p.k, 5))
		} else {
			tones.deep.at(hash(p.k, 5))
		};
		let alpha = (0.35 + left).min(1.0);
		lit.push(Lit { x, y, rgb, alpha });
		if hash(p.k, 6) > 0.86 && left > 0.5 {
			for (i, j) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
				lit.push(Lit { x: x + i, y: y + j, rgb, alpha });
			}
		}
		true
	});
}

/// The fill dithered out along the path: whole at the contact, thinning as it
/// is spent, over the fresh half of a mark's life.
fn ribbon(trail: &[Sample], at: Point, tones: &Tones, lit: &mut Vec<Lit>) {
	const SPAN: f64 = 0.5;
	let life = ms(LIFE);
	walk(trail, at, PITCH, |p| {
		let left = 1.0 - (p.far + p.age / life) / SPAN;
		if left <= 0.0 {
			return false;
		}
		let steep = p.ty.abs() > p.tx.abs();
		let (x, y) = (place(p.x), place(p.y));
		let rgb = tones.cool.at(1.0 - left);
		let body = 1.12 * left.powf(1.2);
		for v in -2..=2 {
			let (x, y) = if steep { (x + v, y) } else { (x, y + v) };
			if grain(x, y) < body * (1.0 - f64::from(v.abs()) / 3.3) {
				lit.push(Lit { x, y, rgb, alpha: 1.0 });
			}
		}
		true
	});
}

/// A corner of the path the contact took while the button was down.
#[derive(Clone, Copy, Debug)]
struct Corner {
	x:       f64,
	y:       f64,
	/// Distance travelled when the contact reached it.
	s:       f64,
	arrived: Instant,
	/// When the contact left it; the next corner's arrival when it jumped.
	left:    Instant,
}

/// One press of the button, from where it went down.
#[derive(Debug)]
pub(super) struct Drag {
	origin:     Point,
	recognized: Option<Instant>,
	released:   Option<Instant>,
	path:       VecDeque<Corner>,
}

/// What a frame shows of a drag: where the sprite is, its press, reduced
/// motion, the time and the session's palette.
pub(super) struct Scene {
	pub at:      Point,
	pub press:   f32,
	pub reduced: bool,
	pub now:     Instant,
	pub palette: u8,
}

impl Drag {
	pub(super) fn new((x, y): Point, now: Instant) -> Self {
		let mut path = VecDeque::new();
		path.push_back(Corner { x, y, s: 0.0, arrived: now, left: now });
		Self { origin: (x, y), recognized: None, released: None, path }
	}

	fn push(&mut self, corner: Corner) {
		if self.path.len() == CORNERS {
			self.path.pop_front();
		} else if self.path.len() == 1 {
			self.path.reserve_exact(CORNERS - 1);
		}
		self.path.push_back(corner);
	}

	/// Replace a corner the contact has not reached with where it is.
	fn cut(&mut self, (x, y): Point, now: Instant) {
		if self.path.len() > 1 && self.path.back().is_some_and(|c| c.arrived > now) {
			self.path.pop_back();
			let last = self.path.back_mut().expect("path keeps its first corner");
			let run = length(x - last.x, y - last.y);
			if run < 0.5 {
				last.left = now;
				return;
			}
			let s = last.s + run;
			self.push(Corner { x, y, s, arrived: now, left: now });
		}
	}

	/// The held contact leaves `from`, where the sprite is, for `to`, arriving
	/// at `until`: at once for a jump, later for a glide.
	pub(super) fn travel(&mut self, from: Point, to: Point, now: Instant, until: Instant) {
		if self.released.is_some() {
			return;
		}
		self.cut(from, now);
		let last = self.path.back_mut().expect("path keeps its first corner");
		// Accumulate subpixel moves from the last retained corner.
		let gap = length(from.0 - last.x, from.1 - last.y);
		let start = if gap < 0.5 { (last.x, last.y) } else { from };
		let run = length(to.0 - start.0, to.1 - start.1);
		if run < 0.5 {
			return;
		}
		last.left = now;
		let mut s = last.s;
		if gap >= 0.5 {
			s += gap;
			self.push(Corner { x: from.0, y: from.1, s, arrived: now, left: now });
		}
		self.push(Corner {
			x:       to.0,
			y:       to.1,
			s:       s + run,
			arrived: until,
			left:    until,
		});
		if self.recognized.is_none() && length(to.0 - self.origin.0, to.1 - self.origin.1) > SLOP {
			self.recognized = Some(now);
		}
	}

	/// A gesture can finish before its last submitted move has finished
	/// gliding. Keep that destination: the sprite is still headed there.
	pub(super) fn release(&mut self, now: Instant) {
		self.released.get_or_insert(now);
	}

	/// When the marks stop changing by themselves; `None` while they never
	/// will (not a drag yet, or reduced motion).
	pub(super) fn settles_at(&self, reduced: bool) -> Option<Instant> {
		let recognized = self.recognized?;
		if reduced {
			return None;
		}
		let moved = self.path.back()?.arrived;
		let mut at = (recognized + GRIP_CLOSE).max(moved + LIFE);
		if let Some(released) = self.released {
			at = at.max(released + PRESS_OUT);
		}
		Some(at)
	}

	/// Released and nothing left to show.
	pub(super) fn finished(&self, now: Instant, reduced: bool) -> bool {
		self.released.is_some() && self.settles_at(reduced).is_none_or(|at| now >= at)
	}

	/// Drop corners whose whole segment lies past the trail's reach or life.
	fn prune(&mut self, head: f64, now: Instant, reach: f64) {
		while let Some(next) = self.path.get(1)
			&& next.arrived <= now
			&& (now - next.arrived > LIFE || head - next.s > reach)
		{
			self.path.pop_front();
		}
	}

	/// Fill `marks` with Comet and Grip as `scene` shows them.
	pub(super) fn paint(&mut self, scene: &Scene, marks: &mut Marks) {
		marks.clear();
		let Some(recognized) = self.recognized else {
			return;
		};
		let now = scene.now;
		if marks
			.tones
			.as_ref()
			.is_none_or(|(index, _)| *index != scene.palette)
		{
			marks.tones = Some((scene.palette, Tones::new(palette::palette(scene.palette))));
		}
		let scale = marks.input_scale;
		let Marks { dots, extent, tones, rims, lit, trail, .. } = marks;
		let tones = &tones.as_ref().expect("tones set above").1;
		let at = (scene.at.0 / scale, scene.at.1 / scale);
		let (hx, hy) = (at.0.round() as i32, at.1.round() as i32);
		let mut put = |x: i32, y: i32, rgb: u32, alpha: f64| {
			let (x, y) = (x - hx, y - hy);
			let alpha = (alpha.clamp(0.0, 1.0) * 255.0).round() as u32;
			if dots.len() < MAX_MARKS && x.abs() <= BOUND && y.abs() <= BOUND && alpha > 0 {
				dots.push(Mark { x: x as i16, y: y as i16, argb: alpha << 24 | rgb });
			}
		};

		if !scene.reduced {
			self.trail(scene, trail);
			if let Some(head) = trail.first() {
				self.prune(head.s, now, REACH * scale);
			}
			// Store the path in desktop coordinates. Project the whole visible
			// stretch at this frame's DPI, even across a monitor boundary.
			if scale != 1.0 {
				for point in &mut *trail {
					point.x /= scale;
					point.y /= scale;
					point.s /= scale;
				}
			}
			lit.clear();
			wake(trail, at, tones, lit);
			ribbon(trail, at, tones, lit);
			for m in lit.iter() {
				put(m.x + 1, m.y + 1, INK, EDGE * m.alpha);
			}
			for m in lit.iter() {
				put(m.x, m.y, m.rgb, m.alpha);
			}
		}

		let live = match self.released {
			None => 1.0,
			Some(_) if scene.reduced => 0.0,
			Some(released) => 1.0 - ease(ms(now.saturating_duration_since(released)) / ms(PRESS_OUT)),
		};
		if live > 0.0 {
			let closed = if scene.reduced {
				1.0
			} else {
				ms(now.saturating_duration_since(recognized)) / ms(GRIP_CLOSE)
			};
			let pose = (scene.press.clamp(0.0, 1.0) * 4.0).round() as usize;
			if rims[pose].is_empty() {
				rims[pose] = grip(pose);
			}
			for p in &rims[pose] {
				if p.close > closed || p.grain >= live {
					continue;
				}
				put(i32::from(p.x) + hx, i32::from(p.y) + hy, tones.mid.0[usize::from(p.shade)], 1.0);
			}
		}
		*extent = Extent::around(dots);
	}

	/// The comet's marks at `now` for a contact that jumped straight to each
	/// point, as the relay's port sees it: offsets from the rounded contact,
	/// packed color and opacity out of 255, wake before ribbon.
	fn comet(&self, at: Point, now: Instant, tones: &Tones) -> Vec<[i64; 4]> {
		let scene = Scene { at, press: 1.0, reduced: false, now, palette: 0 };
		let mut trail = Vec::new();
		self.trail(&scene, &mut trail);
		let mut lit = Vec::new();
		wake(&trail, at, tones, &mut lit);
		ribbon(&trail, at, tones, &mut lit);
		let (hx, hy) = (at.0.round() as i32, at.1.round() as i32);
		lit.iter()
			.map(|m| {
				let alpha = (m.alpha.clamp(0.0, 1.0) * 255.0).round() as i64;
				[i64::from(m.x - hx), i64::from(m.y - hy), i64::from(m.rgb), alpha]
			})
			.collect()
	}

	/// The path newest first, ending where the contact is now.
	fn trail(&self, scene: &Scene, out: &mut Vec<Sample>) {
		out.clear();
		let age = |t: Instant| ms(scene.now.saturating_duration_since(t));
		let mut corners = self.path.iter().rev().peekable();
		if let Some(head) = corners.next_if(|c| c.arrived > scene.now) {
			// Mid-glide: the sprite is on its way from the previous corner.
			let (x, y) = scene.at;
			let s = corners
				.peek()
				.map_or(head.s, |p| p.s + length(x - p.x, y - p.y));
			out.push(Sample { x, y, s, arrived: 0.0, left: 0.0 });
		}
		out.extend(corners.map(|c| Sample {
			x:       c.x,
			y:       c.y,
			s:       c.s,
			arrived: age(c.arrived),
			left:    age(c.left),
		}));
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn ms(n: u64) -> Duration {
		Duration::from_millis(n)
	}

	fn scene(at: Point, now: Instant) -> Scene {
		Scene { at, press: 1.0, reduced: false, now, palette: 0 }
	}

	/// Furthest mark from the hotspot, in points.
	fn spread(marks: &Marks) -> f64 {
		marks
			.dots()
			.iter()
			.map(|m| f64::from(m.x).hypot(f64::from(m.y)))
			.fold(0.0, f64::max)
	}

	/// Marks other than Grip's rim (which hugs the 20×24 sprite).
	fn trail_marks(marks: &Marks) -> usize {
		marks
			.dots()
			.iter()
			.filter(|m| !(-2..=21).contains(&m.x) || !(-2..=24).contains(&m.y))
			.count()
	}

	#[test]
	fn a_press_that_never_leaves_its_slop_adds_nothing() {
		let t0 = Instant::now();
		let mut drag = Drag::new((100.0, 100.0), t0);
		drag.travel((100.0, 100.0), (102.0, 101.0), t0 + ms(16), t0 + ms(16));
		let mut marks = Marks::default();
		drag.paint(&scene((102.0, 101.0), t0 + ms(20)), &mut marks);
		assert!(marks.dots().is_empty());
		assert_eq!(marks.extent(), Extent::BASE);
		assert_eq!(drag.settles_at(false), None, "nothing to animate");
		drag.release(t0 + ms(70));
		assert!(drag.finished(t0 + ms(70), false));
	}

	#[test]
	fn one_jump_released_at_once_leaves_a_trail_that_dies_on_its_own_clock() {
		// The macOS backend's two-point drag: press, one jump 16 ms later,
		// release 50 ms after it.
		let t0 = Instant::now();
		let jump = t0 + ms(16);
		let up = jump + ms(50);
		let mut drag = Drag::new((100.0, 100.0), t0);
		drag.travel((100.0, 100.0), (200.0, 100.0), jump, jump);
		drag.release(up);
		let at = (200.0, 100.0);
		let mut marks = Marks::default();
		drag.paint(&scene(at, up + ms(40)), &mut marks);
		assert!(trail_marks(&marks) > 20, "a streak into the drop point");
		assert!(marks.dots().iter().all(|m| m.x <= 21), "nothing ahead of the contact");
		assert!(marks.extent().left < Extent::BASE.left, "the overlay grows behind the sprite");
		let before = trail_marks(&marks);
		drag.paint(&scene(at, jump + ms(400)), &mut marks);
		assert!(trail_marks(&marks) < before, "the trail thins after the drop");
		let gone = jump + LIFE;
		assert_eq!(drag.settles_at(false), Some(gone));
		drag.paint(&scene(at, gone), &mut marks);
		assert!(marks.dots().is_empty(), "trail and grip are both gone");
		assert!(drag.finished(gone, false));
	}

	#[test]
	fn grip_closes_holds_while_still_and_lets_go_after_release() {
		let t0 = Instant::now();
		let mut drag = Drag::new((50.0, 50.0), t0);
		drag.travel((50.0, 50.0), (50.0, 90.0), t0, t0);
		// Seen from a sprite beyond reach of the path, so only Grip draws.
		let at = (5000.0, 90.0);
		let mut marks = Marks::default();
		let count = |drag: &mut Drag, marks: &mut Marks, now| {
			drag.paint(&scene(at, now), marks);
			assert_eq!(trail_marks(marks), 0);
			marks.dots().len()
		};
		let opening = count(&mut drag, &mut marks, t0 + ms(20));
		let closed = count(&mut drag, &mut marks, t0 + ms(70));
		assert!(opening > 0 && opening < closed, "{opening} then {closed}");
		// Held still long after the trail died: Grip alone, unchanging.
		let still = t0 + ms(5000);
		let grip = marks.dots().to_vec();
		drag.paint(&scene(at, still), &mut marks);
		assert_eq!(marks.dots(), grip.as_slice());
		assert!(drag.settles_at(false).is_some_and(|at| at < still), "no frames while held still");
		drag.release(still);
		let letting_go = count(&mut drag, &mut marks, still + ms(60));
		assert!(letting_go > 0 && letting_go < closed);
		assert_eq!(count(&mut drag, &mut marks, still + PRESS_OUT), 0);
	}

	#[test]
	fn a_long_winding_drag_stays_within_reach_and_bounded_memory() {
		let t0 = Instant::now();
		let mut drag = Drag::new((0.0, 0.0), t0);
		let mut marks = Marks::default();
		let mut at = (0.0, 0.0);
		for i in 1..=600u32 {
			let now = t0 + ms(16 * u64::from(i));
			// Zig-zag with full reversals every few steps.
			let to = (f64::from(i) * 9.0, if i % 6 < 3 { 0.0 } else { 60.0 });
			drag.travel(at, to, now, now);
			at = to;
			drag.paint(&scene(at, now + ms(8)), &mut marks);
			assert!(drag.path.len() <= CORNERS);
			assert!(spread(&marks) <= REACH + 12.0, "{} at step {i}", spread(&marks));
		}
		assert!(drag.path.len() < 20, "corners past reach are dropped: {}", drag.path.len());
		// Points far denser than any backend sends still keep a bounded path.
		let dense = t0 + ms(20_000);
		for i in 1..=400u32 {
			let to = (f64::from(i).mul_add(0.6, at.0), at.1);
			let now = dense + Duration::from_micros(500 * u64::from(i));
			let from = drag.path.back().map(|c| (c.x, c.y)).unwrap();
			drag.travel(from, to, now, now);
			assert!(drag.path.len() <= CORNERS);
		}
		let e = marks.extent();
		assert!(e.right - e.left <= 2 * (BOUND + GROWTH) && e.bottom - e.top <= 2 * (BOUND + GROWTH));
	}

	#[test]
	fn reversing_onto_the_old_path_draws_only_the_recent_stretch() {
		let t0 = Instant::now();
		let mut drag = Drag::new((0.0, 0.0), t0);
		drag.travel((0.0, 0.0), (300.0, 0.0), t0 + ms(16), t0 + ms(16));
		drag.travel((300.0, 0.0), (250.0, 0.0), t0 + ms(32), t0 + ms(32));
		let mut marks = Marks::default();
		drag.paint(&scene((250.0, 0.0), t0 + ms(40)), &mut marks);
		// Fifty points back to the turn leaves at most 78 of the first
		// leg, plus room for spark drift. Grip alone cannot reach the turn.
		assert!(marks.dots().iter().all(|m| m.x >= -40));
		assert!(marks.dots().iter().any(|m| m.x > 35), "the reversal's own stretch");
	}

	#[test]
	fn a_glide_draws_only_the_stretch_already_covered() {
		let t0 = Instant::now();
		let mut drag = Drag::new((0.0, 0.0), t0);
		// A gesture step glides 200 points over 48 ms.
		drag.travel((0.0, 0.0), (200.0, 0.0), t0, t0 + ms(48));
		let mut marks = Marks::default();
		drag.paint(&scene((80.0, 0.0), t0 + ms(10)), &mut marks);
		assert!(marks.dots().iter().all(|m| m.x <= 21), "nothing ahead of the sprite");
		assert!(trail_marks(&marks) > 0);
		// Turned mid-glide: the unreached corner gives way to where it turned.
		drag.travel((80.0, 0.0), (80.0, 100.0), t0 + ms(10), t0 + ms(58));
		assert!(drag.path.iter().all(|c| c.x <= 80.0));
	}

	#[test]
	fn grip_wears_the_agents_fill() {
		let t0 = Instant::now();
		let mut drag = Drag::new((0.0, 0.0), t0);
		drag.travel((0.0, 0.0), (0.0, 50.0), t0, t0);
		let mut pass = Marks::default();
		drag.paint(&scene((0.0, 50.0), t0 + ms(5000)), &mut pass);
		let mut tinted = Marks::default();
		drag.paint(&Scene { palette: 4, ..scene((0.0, 50.0), t0 + ms(5000)) }, &mut tinted);
		let red = |m: &Mark| (m.argb >> 16) & 0xff;
		let blue = |m: &Mark| m.argb & 0xff;
		assert!(pass.dots().iter().all(|m| red(m) > blue(m)));
		assert!(tinted.dots().iter().all(|m| blue(m) > red(m)));
	}

	#[test]
	fn a_trail_grows_the_overlay_without_moving_the_sprite() {
		use super::super::{
			Appearance,
			motion::Frame,
			sprite::{Layout, Sprite},
		};
		let f = Frame {
			x:       0.0,
			y:       0.0,
			opacity: 1.0,
			press:   1.0,
			ripples: [Some(0.3), None, None],
		};
		let dots = vec![
			Mark { x: -100, y: -60, argb: 0xff00_ff00 },
			// Under the arrow's blade, so the face covers it.
			Mark { x: 2, y: 4, argb: 0xffff_0000 },
		];
		let trail = Marks { extent: Extent::around(&dots), dots, ..Marks::default() };
		for scale in [1.0, 1.25, 1.5, 1.75, 2.0] {
			let mut sprite = Sprite::default();
			sprite.render(&f, &Marks::default(), scale, Appearance::default());
			let plain = sprite.pixels.clone();
			let base = Layout::new(Extent::BASE, scale);
			assert!(sprite.render(&f, &trail, scale, Appearance::default()));
			let grown = Layout::new(trail.extent(), scale);
			assert!(grown.width > base.width && grown.height > base.height);
			assert_eq!(sprite.pixels.len(), (grown.width * grown.height * 4) as usize);
			let (hx, hy) = grown.hotspot(scale);
			let (bx, by) = base.hotspot(scale);
			let at = |pixels: &[u8], width: u32, col: i32, row: i32| {
				let i = ((row as u32 * width + col as u32) * 4) as usize;
				[pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]]
			};
			// Every pixel of the sprite's cell, ripple included, keeps its place
			// relative to the hotspot.
			for row in 0..base.height as i32 {
				for col in 0..base.width as i32 {
					assert_eq!(
						at(&sprite.pixels, grown.width, col - bx + hx, row - by + hy),
						at(&plain, base.width, col, row),
						"scale {scale} at {col},{row}"
					);
				}
			}
			let cell =
				|p: f64| ((HOTSPOT + p) * scale).round() as i32 - (HOTSPOT * scale).round() as i32;
			let mark = at(&sprite.pixels, grown.width, hx + cell(-100.0), hy + cell(-60.0));
			assert_eq!(mark, [0, 255, 0, 255], "scale {scale}");
		}
	}

	#[test]
	fn scaled_trail_stays_on_the_submitted_corner_as_the_tip_advances() {
		use super::super::{
			Appearance,
			motion::Frame,
			sprite::{Layout, Sprite},
		};

		let now = Instant::now();
		let mut drag = Drag::new((100.0, 100.0), now);
		drag.travel((100.0, 100.0), (200.0, 100.0), now, now);
		let mut marks = Marks { input_scale: 2.0, ..Marks::default() };
		let mut sprite = Sprite::default();
		for y in [120, 140, 160] {
			let point = (200.0, f64::from(y));
			drag.travel((200.0, f64::from(y - 20)), point, now, now);
			drag.paint(&scene(point, now), &mut marks);
			let frame = Frame {
				x:       point.0,
				y:       point.1,
				opacity: 1.0,
				press:   1.0,
				ripples: [None; 3],
			};
			sprite.render(&frame, &marks, marks.input_scale, Appearance::default());
			let layout = Layout::new(marks.extent(), marks.input_scale);
			let (x0, y0) = layout.hotspot(marks.input_scale);
			let row = |sy: i32| {
				let start = ((y0 + sy - y) as u32 * layout.width + (x0 - 20) as u32) as usize * 4;
				sprite.pixels[start..start + 16 * 4]
					.as_chunks::<4>()
					.0
					.iter()
					.any(|p| p[3] != 0)
			};
			assert!((98..=102).any(row), "horizontal leg stays at desktop y=100");
		}
	}
}
