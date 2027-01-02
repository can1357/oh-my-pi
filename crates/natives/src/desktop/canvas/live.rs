//! A presented canvas as a retained, animated stage. Each edit is diffed
//! against what is on screen: new marks draw on along their stroke, fills and
//! platters fade in, labels type in, erased marks fade out, moved marks glide
//! and a growing preview continues from what was already drawn. Frames carry
//! only damaged raster rectangles, premultiplied RGBA, never the whole window
//! unless the damage covers it.

use std::{
	collections::HashMap,
	sync::Arc,
	time::{Duration, Instant},
};

use stencil_svg::Tree;
use tiny_skia::{
	IntRect, LineCap, LineJoin, Paint, PathBuilder, Pixmap, Rect, Stroke, StrokeDash, Transform,
};

use super::{
	Placed, Scene,
	draw::{Ink, Look},
};

/// Canvas pixels per second a new stroke draws on.
const DRAW_SPEED: f32 = 1600.;
const DRAW_MIN: f32 = 0.18;
const DRAW_MAX: f32 = 0.9;
/// A growing preview only draws its new tail.
const CONTINUE_MIN: f32 = 0.04;
const CONTINUE_MAX: f32 = 0.45;
const FADE: f32 = 0.22;
const PLATTER: f32 = 0.15;
const TYPE_PER_CHAR: f32 = 0.028;
const TYPE_MAX: f32 = 1.4;
const EXIT: f32 = 0.18;
const MOVE: f32 = 0.18;
const HALO: f32 = 0.12;
/// Marks that appear together (a first presentation, an `addMany` batch)
/// reveal one after another, this far apart, closer when the last would
/// start after `STAGGER_MAX`.
const STAGGER: f32 = 0.06;
const STAGGER_MAX: f32 = 0.9;
const HALO_PAD: f32 = 4.;
const HALO_COLOR: [u8; 4] = [64, 156, 255, 230];
/// More separate damage rectangles than this are merged into their union.
const MAX_PATCHES: usize = 8;
/// Upload budget: a frame waits until its bytes fit at this rate.
const BYTES_PER_SECOND: f64 = 64. * 1024. * 1024.;
const MIN_FRAME: Duration = Duration::from_micros(16_667);
/// Longer than any transition, including the initial stagger.
const SETTLED: Duration = Duration::from_secs(60);

/// What a presentation shows of one canvas: committed marks back-to-front,
/// the uncommitted preview (when presented with previews) and the selection.
pub(in crate::desktop) struct Snapshot {
	marks:    Vec<Placed>,
	preview:  Option<Arc<Ink>>,
	selected: Vec<u32>,
}

impl Scene {
	pub(super) fn snapshot(&self, preview: bool) -> Snapshot {
		Snapshot {
			marks:    self.marks.clone(),
			preview:  self.preview.clone().filter(|_| preview),
			selected: self.selected.clone(),
		}
	}
}

impl Snapshot {
	/// Nothing on screen: the stage fades out what it shows.
	pub(in crate::desktop) const fn empty() -> Self {
		Self { marks: Vec::new(), preview: None, selected: Vec::new() }
	}
}

/// A damaged rectangle in raster pixels, wholly inside the raster.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::desktop) struct Damage {
	pub x:      u32,
	pub y:      u32,
	pub width:  u32,
	pub height: u32,
}

/// Replacement pixels for one damaged rectangle: tightly packed, top-down,
/// premultiplied RGBA8.
pub(in crate::desktop) struct Patch {
	pub rect:   Damage,
	pub pixels: Vec<u8>,
}

/// Damage since the previous frame, in the order frames are produced.
pub(in crate::desktop) struct Frame {
	pub patches: Vec<Patch>,
}

impl Frame {
	pub(in crate::desktop) fn bytes(&self) -> usize {
		self.patches.iter().map(|p| p.pixels.len()).sum()
	}

	pub(in crate::desktop) fn damage(&self) -> impl Iterator<Item = Damage> + '_ {
		self.patches.iter().map(|p| p.rect)
	}
}

/// Delay before the frame after one of `bytes`: at most 60 fps, and never
/// more than [`BYTES_PER_SECOND`] of uploads.
pub(in crate::desktop) fn frame_interval(bytes: usize) -> Duration {
	MIN_FRAME.max(Duration::from_secs_f64(bytes as f64 / BYTES_PER_SECOND))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Key {
	Mark(u32),
	Preview,
}

/// What an item looks like at one instant; a changed state is damage.
#[derive(Clone, Copy, PartialEq, Debug)]
struct State {
	offset:  [f32; 2],
	drawn:   f32,
	fill:    f32,
	opacity: f32,
	chars:   usize,
	halo:    f32,
}

struct Item {
	key:       Key,
	ink:       Arc<Ink>,
	offset:    [f32; 2],
	/// Glide start: offset at the time of the move.
	moved:     Option<(Instant, [f32; 2])>,
	born:      Instant,
	/// Fraction already drawn when this item entered (a continued preview).
	from:      f32,
	exiting:   Option<Instant>,
	selected:  bool,
	/// Halo transition start and the halo level at that time.
	selection: Option<(Instant, f32)>,
	shown:     Option<(State, Option<IntRect>)>,
	typed:     Option<(usize, Arc<Tree>)>,
}

fn ease_out(t: f32) -> f32 {
	1. - (1. - t).powi(3)
}

fn ease_in_out(t: f32) -> f32 {
	if t < 0.5 {
		4. * t * t * t
	} else {
		1. - (2. * (1. - t)).powi(3) / 2.
	}
}

/// Delay between consecutive marks of `count` entering together.
fn stagger(count: usize) -> Duration {
	Duration::from_secs_f32(STAGGER.min(STAGGER_MAX / count.max(1) as f32))
}

fn progress(now: Instant, start: Instant, seconds: f32) -> f32 {
	if seconds <= 0. {
		return 1.;
	}
	(now.saturating_duration_since(start).as_secs_f32() / seconds).clamp(0., 1.)
}

impl Item {
	const fn enter(key: Key, ink: Arc<Ink>, offset: [f32; 2], born: Instant, from: f32) -> Self {
		Self {
			key,
			ink,
			offset,
			moved: None,
			born,
			from: from.clamp(0., 1.),
			exiting: None,
			selected: false,
			selection: None,
			shown: None,
			typed: None,
		}
	}

	fn draw_seconds(&self) -> f32 {
		let length = self.ink.length();
		if length <= 0. {
			return 0.;
		}
		let rest = length * (1. - self.from) / DRAW_SPEED;
		if self.from > 0. {
			rest.clamp(CONTINUE_MIN, CONTINUE_MAX)
		} else {
			rest.clamp(DRAW_MIN, DRAW_MAX)
		}
	}

	fn type_seconds(&self) -> f32 {
		let chars = self.ink.chars() as f32;
		(chars * (1. - self.from) * TYPE_PER_CHAR).min(TYPE_MAX)
	}

	fn halo(&self, now: Instant) -> f32 {
		let target = if self.selected { 1. } else { 0. };
		match self.selection {
			Some((start, level)) => {
				(target - level).mul_add(ease_out(progress(now, start, HALO)), level)
			},
			None => target,
		}
	}

	fn state(&self, now: Instant) -> State {
		let offset = match self.moved {
			Some((start, [x, y])) => {
				let t = ease_out(progress(now, start, MOVE));
				[(self.offset[0] - x).mul_add(t, x), (self.offset[1] - y).mul_add(t, y)]
			},
			None => self.offset,
		};
		let opacity = self
			.exiting
			.map_or(1., |start| 1. - ease_out(progress(now, start, EXIT)));
		let chars = self.ink.chars();
		let (drawn, fill, typed) = if chars > 0 {
			let fill = ease_out(progress(now, self.born, PLATTER));
			let t = progress(now, self.born, self.type_seconds());
			let typed = ((1. - self.from).mul_add(t, self.from) * chars as f32).ceil() as usize;
			let typed = typed.min(chars);
			(if typed == chars { 1. } else { 0. }, fill, typed)
		} else {
			let t = progress(now, self.born, self.draw_seconds());
			let drawn = (1. - self.from).mul_add(ease_in_out(t), self.from);
			let fill = if self.ink.has_fill() {
				ease_out(progress(now, self.born, FADE))
			} else {
				0.
			};
			(drawn, fill, 0)
		};
		// A complete text mark keeps no partial glyph state.
		State { offset, drawn, fill, opacity, chars: typed, halo: self.halo(now) }
	}

	fn finished(&self, now: Instant) -> bool {
		self
			.exiting
			.is_some_and(|start| progress(now, start, EXIT) >= 1.)
	}

	/// Drawn fraction at `now`, for a replacing preview to continue from.
	fn shown_fraction(&self, now: Instant) -> f32 {
		let state = self.state(now);
		if self.ink.chars() > 0 {
			state.chars as f32 / self.ink.chars() as f32
		} else {
			state.drawn
		}
	}
}

/// Map from canvas pixels to raster pixels and the raster's extent.
#[derive(Clone, Copy)]
struct Grid {
	sx:     f32,
	sy:     f32,
	width:  u32,
	height: u32,
}

impl Grid {
	/// Rounded-out raster rectangle of canvas `[l, t, r, b]`, clipped.
	fn rect(&self, [l, t, r, b]: [f32; 4]) -> Option<IntRect> {
		let x0 = ((l * self.sx).floor() - 1.).max(0.);
		let y0 = ((t * self.sy).floor() - 1.).max(0.);
		let x1 = ((r * self.sx).ceil() + 1.).min(self.width as f32);
		let y1 = ((b * self.sy).ceil() + 1.).min(self.height as f32);
		if !(x1 > x0 && y1 > y0) {
			return None;
		}
		IntRect::from_ltrb(x0 as i32, y0 as i32, x1 as i32, y1 as i32)
	}
}

fn union(a: IntRect, b: IntRect) -> IntRect {
	IntRect::from_ltrb(
		a.left().min(b.left()),
		a.top().min(b.top()),
		a.right().max(b.right()),
		a.bottom().max(b.bottom()),
	)
	.expect("union of nonempty rectangles")
}

fn touches(a: IntRect, b: IntRect) -> bool {
	a.left() <= b.right() && b.left() <= a.right() && a.top() <= b.bottom() && b.top() <= a.bottom()
}

/// Merge touching rectangles until disjoint; beyond [`MAX_PATCHES`] use the
/// union of all of them.
fn coalesce(mut rects: Vec<IntRect>) -> Vec<IntRect> {
	let mut merged = true;
	while merged {
		merged = false;
		'outer: for i in 0..rects.len() {
			for j in i + 1..rects.len() {
				if touches(rects[i], rects[j]) {
					let other = rects.swap_remove(j);
					rects[i] = union(rects[i], other);
					merged = true;
					break 'outer;
				}
			}
		}
	}
	if rects.len() > MAX_PATCHES {
		let all = rects.iter().copied().reduce(union).expect("nonempty");
		return vec![all];
	}
	rects
}

/// One presented canvas, animated on a monotonic clock.
pub(in crate::desktop) struct Stage {
	grid:    Grid,
	items:   Vec<Item>,
	/// Damage that must be redrawn regardless of item state: removed items
	/// and frames the surface could not accept.
	pending: Vec<IntRect>,
	clock:   Instant,
}

impl Stage {
	/// `canvas` is the canvas grid, `raster` the native surface in pixels.
	/// The surface starts transparent; existing marks reveal in order.
	pub(in crate::desktop) fn new(
		snapshot: Snapshot,
		canvas: (u32, u32),
		raster: (u32, u32),
		now: Instant,
	) -> Self {
		let grid = Grid {
			sx:     raster.0 as f32 / canvas.0.max(1) as f32,
			sy:     raster.1 as f32 / canvas.1.max(1) as f32,
			width:  raster.0,
			height: raster.1,
		};
		let mut stage = Self { grid, items: Vec::new(), pending: Vec::new(), clock: now };
		let Snapshot { marks, preview, selected } = snapshot;
		let step = stagger(marks.len());
		for (i, m) in (0u32..).zip(marks) {
			let mut item = Item::enter(Key::Mark(m.id), m.ink, [m.dx, m.dy], now + step * i, 0.);
			item.selected = selected.binary_search(&m.id).is_ok();
			stage.items.push(item);
		}
		if let Some(ink) = preview {
			stage
				.items
				.push(Item::enter(Key::Preview, ink, [0., 0.], now, 0.));
		}
		stage
	}

	fn tick(&mut self, now: Instant) -> Instant {
		self.clock = self.clock.max(now);
		self.clock
	}

	fn forget(&mut self, item: &Item) {
		if let Some((_, Some(rect))) = item.shown {
			self.pending.push(rect);
		}
	}

	/// Reconcile the stage with the canvas after an edit.
	pub(in crate::desktop) fn sync(&mut self, snapshot: Snapshot, now: Instant) {
		let now = self.tick(now);
		let Snapshot { marks, preview, selected } = snapshot;
		let items = std::mem::take(&mut self.items);
		// Shown marks by ID (an exiting one never returns); previews are few.
		let mut shown = HashMap::with_capacity(items.len());
		let mut previews = Vec::new();
		for (i, it) in items.iter().enumerate() {
			match it.key {
				Key::Mark(id) if it.exiting.is_none() => {
					shown.entry(id).or_insert(i);
				},
				Key::Mark(_) => {},
				Key::Preview => previews.push(i),
			}
		}
		let mut old: Vec<_> = items.into_iter().map(Some).collect();
		let step = stagger(marks.iter().filter(|m| !shown.contains_key(&m.id)).count());
		let mut entered = 0u32;
		let mut next = Vec::with_capacity(marks.len() + 1);
		for m in marks {
			let offset = [m.dx, m.dy];
			let found = shown
				.get(&m.id)
				.copied()
				.or_else(|| {
					// A commit promotes the shown preview without redrawing it.
					previews.iter().copied().find(|&i| {
						old[i]
							.as_ref()
							.is_some_and(|it| Arc::ptr_eq(&it.ink, &m.ink))
					})
				})
				.and_then(|i| old[i].take());
			let mut item = if let Some(mut item) = found {
				item.key = Key::Mark(m.id);
				if item.offset != offset {
					item.moved = Some((now, item.state(now).offset));
					item.offset = offset;
				}
				item
			} else {
				let born = now + step * entered;
				entered += 1;
				Item::enter(Key::Mark(m.id), m.ink, offset, born, 0.)
			};
			let chosen = selected.binary_search(&m.id).is_ok();
			if chosen != item.selected {
				item.selection = Some((now, item.halo(now)));
				item.selected = chosen;
			}
			next.push(item);
		}
		let preview = preview.map(|ink| {
			let same = previews
				.iter()
				.copied()
				.find(|&i| old[i].as_ref().is_some_and(|it| Arc::ptr_eq(&it.ink, &ink)));
			if let Some(item) = same.and_then(|i| old[i].take()) {
				return item;
			}
			let from = previews
				.iter()
				.find_map(|&i| old[i].take())
				.map_or(0., |prev| {
					let from = continuation(&prev, &ink, now);
					self.forget(&prev);
					from
				});
			Item::enter(Key::Preview, ink, [0., 0.], now, from)
		});
		for mut item in old.into_iter().flatten() {
			match item.key {
				// Cancelled: the preview disappears at once.
				Key::Preview => self.forget(&item),
				Key::Mark(_) => {
					if item.exiting.is_none() {
						item.exiting = Some(now);
						if item.selected {
							item.selection = Some((now, item.halo(now)));
							item.selected = false;
						}
					}
					next.push(item);
				},
			}
		}
		next.extend(preview);
		self.items = next;
	}

	/// Whether anything is still changing or waiting to be drawn.
	pub(in crate::desktop) fn animating(&self, now: Instant) -> bool {
		let now = self.clock.max(now);
		!self.pending.is_empty()
			|| self.items.iter().any(|it| {
				let state = it.state(now);
				// Far beyond every transition: the state it settles in.
				it.exiting.is_some()
					|| it.shown.is_none_or(|(shown, _)| shown != state)
					|| state != it.state(now + SETTLED)
			})
	}

	/// Nothing is shown and nothing remains to draw.
	pub(in crate::desktop) const fn is_clear(&self) -> bool {
		self.items.is_empty() && self.pending.is_empty()
	}

	/// Re-damage a frame the surface did not accept.
	pub(in crate::desktop) fn retry(&mut self, frame: &Frame) {
		for d in frame.damage() {
			if let Some(rect) = IntRect::from_xywh(d.x as i32, d.y as i32, d.width, d.height) {
				self.pending.push(rect);
			}
		}
	}

	fn raster_rect(&self, item: &Item, state: &State) -> Option<IntRect> {
		if state.opacity <= 0. || (state.drawn <= 0. && state.fill <= 0. && state.chars == 0) {
			return None;
		}
		let [l, t, r, b] = item.ink.bounds();
		let [dx, dy] = state.offset;
		let pad = if state.halo > 0. { HALO_PAD + 2. } else { 0. };
		self
			.grid
			.rect([l + dx - pad, t + dy - pad, r + dx + pad, b + dy + pad])
	}

	/// Damage since the previous frame, rendered; `None` when nothing changed.
	pub(in crate::desktop) fn frame(&mut self, now: Instant) -> Option<Frame> {
		let now = self.tick(now);
		let mut rects = std::mem::take(&mut self.pending);
		let mut items = std::mem::take(&mut self.items);
		items.retain(|item| {
			if item.finished(now) {
				if let Some((_, Some(rect))) = item.shown {
					rects.push(rect);
				}
				false
			} else {
				true
			}
		});
		for item in &mut items {
			let state = item.state(now);
			if item.shown.is_some_and(|(shown, _)| shown == state) {
				continue;
			}
			let rect = self.raster_rect(item, &state);
			if let Some((_, Some(old))) = item.shown {
				rects.push(old);
			}
			rects.extend(rect);
			item.shown = Some((state, rect));
			if state.chars > 0 && state.chars < item.ink.chars() {
				if item.typed.as_ref().is_none_or(|(n, _)| *n != state.chars) {
					item.typed = item.ink.prefix(state.chars).map(|tree| (state.chars, tree));
				}
			} else {
				item.typed = None;
			}
		}
		self.items = items;
		if rects.is_empty() {
			return None;
		}
		let patches = coalesce(rects)
			.into_iter()
			.filter_map(|rect| self.render(rect))
			.collect();
		Some(Frame { patches })
	}

	fn render(&self, rect: IntRect) -> Option<Patch> {
		let (width, height) = (rect.width(), rect.height());
		let mut pixmap = Pixmap::new(width, height)?;
		let Grid { sx, sy, .. } = self.grid;
		let base = Transform::from_row(sx, 0., 0., sy, -rect.left() as f32, -rect.top() as f32);
		for item in &self.items {
			let Some((state, Some(drawn))) = item.shown else {
				continue;
			};
			if !touches(drawn, rect) {
				continue;
			}
			let ts = base.pre_translate(state.offset[0], state.offset[1]);
			let prefix = item
				.typed
				.as_ref()
				.filter(|(n, _)| *n == state.chars)
				.map(|(_, tree)| tree.as_ref());
			item
				.ink
				.paint(&mut pixmap, ts, Look {
					drawn: state.drawn,
					fill: state.fill,
					opacity: state.opacity,
					prefix,
				})
				.ok()?;
			if state.halo > 0. {
				halo(&mut pixmap, ts, item.ink.bounds(), state.halo * state.opacity);
			}
		}
		Some(Patch {
			rect:   Damage { x: rect.left() as u32, y: rect.top() as u32, width, height },
			pixels: pixmap.take(),
		})
	}
}

/// Where a replacing preview resumes: what was visibly drawn, as a share of
/// the new mark, when the new mark extends the old one.
fn continuation(prev: &Item, ink: &Ink, now: Instant) -> f32 {
	let shown = prev.shown_fraction(now);
	if ink.chars() > 0 && prev.ink.chars() > 0 {
		let typed = shown * prev.ink.chars() as f32;
		return (typed / ink.chars() as f32).min(1.);
	}
	let (old, new) = (prev.ink.length(), ink.length());
	if old <= 0. || new <= 0. {
		return 0.;
	}
	(shown * old / new).min(1.)
}

/// Dashed selection outline around a mark's paint bounds.
fn halo(pixmap: &mut Pixmap, ts: Transform, [l, t, r, b]: [f32; 4], alpha: f32) {
	let Some(rect) = Rect::from_ltrb(l - HALO_PAD, t - HALO_PAD, r + HALO_PAD, b + HALO_PAD) else {
		return;
	};
	let path = PathBuilder::from_rect(rect);
	let mut paint = Paint::default();
	let [cr, cg, cb, ca] = HALO_COLOR;
	paint.set_color_rgba8(cr, cg, cb, (f32::from(ca) * alpha.clamp(0., 1.)).round() as u8);
	let stroke = Stroke {
		width: 1.5,
		line_cap: LineCap::Butt,
		line_join: LineJoin::Miter,
		dash: StrokeDash::new(vec![6., 4.], 0.),
		..Stroke::default()
	};
	pixmap.stroke_path(&path, &paint, &stroke, ts, None);
}

#[cfg(test)]
mod tests {
	use serde_json::{Value, json};

	use super::{super::CanvasStore, *};
	use crate::desktop::Target;

	const SIZE: (u32, u32) = (64, 32);

	struct Fixture {
		store:  CanvasStore,
		target: Target,
		canvas: u32,
	}

	impl Fixture {
		fn new() -> Self {
			let mut f = Self {
				store:  CanvasStore::default(),
				target: Target::Display("display:1".into()),
				canvas: 0,
			};
			f.canvas = f.apply(json!({"op":"create"}))[0];
			f
		}

		fn apply(&mut self, mut command: Value) -> Vec<u32> {
			if self.canvas != 0 {
				command["canvas"] = json!(self.canvas);
			}
			self
				.store
				.apply(&self.target, "generation-1", SIZE, &serde_json::from_value(command).unwrap())
				.unwrap()
				.ids
		}

		fn snapshot(&self) -> Snapshot {
			self.store.snapshot(self.canvas, true).unwrap()
		}

		fn line(&mut self, op: &str, points: Value) -> Vec<u32> {
			self.apply(json!({"op":op,"mark":{"kind":"polyline","points":points,"strokeWidth":4}}))
		}

		/// Static straight-alpha render of the canvas, alpha channel only.
		fn alpha(&self) -> Vec<u8> {
			let scene = &self.store.scenes[&self.canvas];
			scene
				.paint(true)
				.unwrap()
				.pixels()
				.map(|p| p.0[3])
				.collect()
		}
	}

	/// The surface a native presenter keeps, updated only by patches.
	struct Screen {
		width:  u32,
		height: u32,
		pixels: Vec<u8>,
	}

	impl Screen {
		fn new((width, height): (u32, u32)) -> Self {
			Self { width, height, pixels: vec![0; (width * height * 4) as usize] }
		}

		fn show(&mut self, frame: Frame) -> Vec<Damage> {
			assert!(!frame.patches.is_empty(), "a frame carries damage");
			assert!(frame.patches.len() <= MAX_PATCHES);
			for p in &frame.patches {
				let r = p.rect;
				assert!(r.width > 0 && r.height > 0);
				assert!(r.x + r.width <= self.width && r.y + r.height <= self.height, "{r:?}");
				assert_eq!(p.pixels.len(), (r.width * r.height * 4) as usize);
				for row in 0..r.height {
					let at = (((r.y + row) * self.width + r.x) * 4) as usize;
					let from = (row * r.width * 4) as usize;
					self.pixels[at..at + (r.width * 4) as usize]
						.copy_from_slice(&p.pixels[from..from + (r.width * 4) as usize]);
				}
			}
			frame.damage().collect()
		}

		fn alpha(&self) -> Vec<u8> {
			self
				.pixels
				.as_chunks::<4>()
				.0
				.iter()
				.map(|p| p[3])
				.collect()
		}

		fn at(&self, x: u32, y: u32) -> u8 {
			self.pixels[((y * self.width + x) * 4 + 3) as usize]
		}

		fn inked(&self) -> usize {
			self.alpha().iter().filter(|a| **a != 0).count()
		}
	}

	fn ms(t0: Instant, ms: u64) -> Instant {
		t0 + Duration::from_millis(ms)
	}

	fn settle(stage: &mut Stage, screen: &mut Screen, at: Instant) {
		while let Some(frame) = stage.frame(at) {
			screen.show(frame);
		}
		assert!(!stage.animating(at));
	}

	#[test]
	fn a_new_stroke_draws_on_and_settles_on_the_static_render() {
		let mut f = Fixture::new();
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		assert!(stage.frame(t0).is_none(), "an empty canvas sends nothing");
		f.line("add", json!([[4, 16], [60, 16]]));
		stage.sync(f.snapshot(), t0);
		let mut inked = Vec::new();
		for t in [0, 60, 120, 180, 240, 2_000] {
			if let Some(frame) = stage.frame(ms(t0, t)) {
				for d in screen.show(frame) {
					// Only the stroke's neighborhood is ever damaged.
					assert!(d.y + d.height <= 21 && d.y >= 11, "{d:?}");
				}
			}
			inked.push(screen.inked());
		}
		assert!(inked.windows(2).all(|w| w[0] <= w[1]), "{inked:?}");
		assert!(inked[1] > 0 && inked[1] < inked[5], "drawn progressively: {inked:?}");
		assert!(screen.at(6, 16) > 0 && screen.at(58, 16) > 0);
		assert_eq!(screen.alpha(), f.alpha());
		assert!(stage.frame(ms(t0, 3_000)).is_none());
		assert!(!stage.animating(ms(t0, 3_000)));
	}

	#[test]
	fn cancel_mid_animation_removes_the_preview_at_once() {
		let mut f = Fixture::new();
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		f.line("preview", json!([[4, 4], [60, 28]]));
		stage.sync(f.snapshot(), t0);
		screen.show(stage.frame(ms(t0, 80)).unwrap());
		assert!(screen.inked() > 0);
		assert!(stage.animating(ms(t0, 80)));
		f.apply(json!({"op":"cancel"}));
		stage.sync(f.snapshot(), ms(t0, 90));
		screen.show(stage.frame(ms(t0, 90)).unwrap());
		assert_eq!(screen.inked(), 0);
		assert!(stage.is_clear());
		assert!(!stage.animating(ms(t0, 90)));
		assert!(stage.frame(ms(t0, 2_000)).is_none());
	}

	#[test]
	fn a_growing_preview_continues_and_its_commit_is_not_redrawn() {
		let mut f = Fixture::new();
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		f.line("preview", json!([[4, 8], [60, 8]]));
		stage.sync(f.snapshot(), t0);
		settle(&mut stage, &mut screen, ms(t0, 1_000));
		f.line("preview", json!([[4, 8], [60, 8], [60, 28]]));
		stage.sync(f.snapshot(), ms(t0, 1_000));
		screen.show(stage.frame(ms(t0, 1_001)).unwrap());
		// The first segment stays drawn while only the new tail grows.
		assert!(screen.at(30, 8) > 0 && screen.at(58, 8) > 0);
		assert_eq!(screen.at(60, 26), 0);
		settle(&mut stage, &mut screen, ms(t0, 2_000));
		assert!(screen.at(60, 26) > 0);
		let committed = f.apply(json!({"op":"commit"}));
		assert_eq!(committed.len(), 1);
		stage.sync(f.snapshot(), ms(t0, 2_000));
		assert!(stage.frame(ms(t0, 2_010)).is_none(), "commit keeps the drawn preview as is");
		assert_eq!(screen.alpha(), f.alpha());
	}

	#[test]
	fn erased_marks_fade_out_then_leave_nothing() {
		let mut f = Fixture::new();
		let id = f.apply(json!({"op":"add","mark":{
			"kind":"fill","x":8,"y":8,"width":16,"height":16,"color":[0,0,255,255]
		}}))[0];
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		settle(&mut stage, &mut screen, ms(t0, 1_000));
		assert_eq!(screen.at(16, 16), 255);
		f.apply(json!({"op":"erase","ids":[id]}));
		stage.sync(f.snapshot(), ms(t0, 1_000));
		screen.show(stage.frame(ms(t0, 1_060)).unwrap());
		let fading = screen.at(16, 16);
		assert!(fading > 0 && fading < 255, "{fading}");
		settle(&mut stage, &mut screen, ms(t0, 2_000));
		assert_eq!(screen.inked(), 0);
		assert!(stage.is_clear());
	}

	#[test]
	fn moved_marks_glide_and_selection_shows_a_halo() {
		let mut f = Fixture::new();
		let id = f.apply(json!({"op":"add","mark":{
			"kind":"fill","x":4,"y":4,"width":8,"height":8,"color":[0,0,255,255]
		}}))[0];
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		settle(&mut stage, &mut screen, ms(t0, 1_000));
		f.apply(json!({"op":"select","ids":[id]}));
		stage.sync(f.snapshot(), ms(t0, 1_000));
		settle(&mut stage, &mut screen, ms(t0, 1_500));
		// The dashed halo sits HALO_PAD outside the mark's paint bounds.
		assert!((0..20).any(|y| screen.at(16, y) > 0 || screen.at(17, y) > 0));
		assert_eq!(screen.at(20, 8), 0);
		f.apply(json!({"op":"move","dx":40,"dy":0}));
		stage.sync(f.snapshot(), ms(t0, 1_500));
		screen.show(stage.frame(ms(t0, 1_560)).unwrap());
		let between = (14..44).any(|x| screen.at(x, 8) == 255);
		assert!(between, "midway through the glide");
		settle(&mut stage, &mut screen, ms(t0, 3_000));
		assert_eq!(screen.at(8, 8), 0);
		assert_eq!(screen.at(48, 8), 255);
	}

	#[test]
	fn damage_maps_to_a_scaled_raster_and_stays_inside_it() {
		let mut f = Fixture::new();
		f.apply(json!({"op":"add","mark":{
			"kind":"fill","x":50,"y":-10,"width":40,"height":30,"color":[255,0,0,255]
		}}));
		f.line("add", json!([[2, 2], [10, 30]]));
		let raster = (SIZE.0 * 2, SIZE.1 * 2);
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, raster, t0);
		let mut screen = Screen::new(raster);
		let mut bytes = 0;
		for t in (0..2_000).step_by(16) {
			if let Some(frame) = stage.frame(ms(t0, t)) {
				bytes = bytes.max(frame.bytes());
				screen.show(frame);
			}
		}
		assert!(bytes < (raster.0 * raster.1 * 4) as usize, "never the whole surface");
		assert_eq!(screen.at(127, 0), 255);
		assert_eq!(screen.at(101, 39), 255);
		assert_eq!(screen.at(101, 40), 0);
		assert_eq!(screen.at(99, 39), 0);
		assert_eq!(frame_interval(16), MIN_FRAME);
		let whole = 3840 * 2160 * 4;
		assert!(frame_interval(whole) >= Duration::from_secs_f64(whole as f64 / BYTES_PER_SECOND));
	}

	#[test]
	fn the_timeline_never_runs_backwards() {
		let mut f = Fixture::new();
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		f.line("add", json!([[4, 16], [60, 16]]));
		stage.sync(f.snapshot(), t0);
		screen.show(stage.frame(ms(t0, 200)).unwrap());
		let later = screen.inked();
		assert!(stage.frame(ms(t0, 50)).is_none(), "an earlier instant changes nothing");
		assert_eq!(screen.inked(), later);
	}

	#[test]
	fn a_batch_reveals_in_order_and_every_mark_begins_within_the_stagger_bound() {
		let marks: Vec<_> = (0..30)
			.map(|y| {
				let y = y as f32 + 0.5;
				json!({"kind":"line","points":[[4., y], [60., y]],"strokeWidth":1})
			})
			.collect();
		for presented_first in [false, true] {
			let mut f = Fixture::new();
			let t0 = Instant::now();
			let early = presented_first.then(|| Stage::new(f.snapshot(), SIZE, SIZE, t0));
			f.apply(json!({"op":"addMany","marks":marks}));
			let mut stage = match early {
				Some(mut stage) => {
					stage.sync(f.snapshot(), t0);
					stage
				},
				None => Stage::new(f.snapshot(), SIZE, SIZE, t0),
			};
			let mut screen = Screen::new(SIZE);
			// 30 marks share the 0.9 s bound: one begins every 30 ms.
			screen.show(stage.frame(ms(t0, 550)).unwrap());
			assert!(screen.at(5, 16) > 0, "mark 16 has begun");
			assert_eq!(screen.at(5, 20), 0, "mark 20 waits its turn");
			settle(&mut stage, &mut screen, ms(t0, 3_000));
			assert_eq!(screen.alpha(), f.alpha());
		}
	}

	#[test]
	fn existing_marks_reveal_in_order_when_presented() {
		let mut f = Fixture::new();
		f.line("add", json!([[4, 4], [60, 4]]));
		f.line("add", json!([[4, 28], [60, 28]]));
		let t0 = Instant::now();
		let mut stage = Stage::new(f.snapshot(), SIZE, SIZE, t0);
		let mut screen = Screen::new(SIZE);
		assert!(stage.animating(t0));
		screen.show(stage.frame(ms(t0, 40)).unwrap());
		assert!(screen.at(5, 4) > 0, "first mark has begun");
		assert_eq!(screen.at(10, 28), 0, "second mark waits its turn");
		settle(&mut stage, &mut screen, ms(t0, 3_000));
		assert_eq!(screen.alpha(), f.alpha());
	}
}
