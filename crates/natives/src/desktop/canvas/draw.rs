use std::{
	f32::consts::{FRAC_PI_2, PI, TAU},
	fmt::Write as _,
	sync::Arc,
};

use serde::Deserialize;
use stencil_path::Seg;
use stencil_svg::{Group, Node, Tree};
use tiny_skia::{
	FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, PathSegment, Pixmap, PixmapPaint,
	Point as SkPoint, Rect, Stroke, StrokeDash, Transform,
};

use super::{CoreResult, DesktopError, invalid};

pub(super) type Point = [f32; 2];
type Color = [u8; 4];
const PRIMARY: Color = [255, 80, 36, 255];
const MARKER: Color = [255, 209, 0, 96];
const PLATTER: Color = [22, 24, 28, 220];
const COORD_LIMIT: f32 = 32768.0;
const MAX_PATH_POINTS: usize = 2048;

pub(super) fn point(p: Point) -> CoreResult<()> {
	if p
		.into_iter()
		.all(|v| v.is_finite() && v.abs() <= COORD_LIMIT)
	{
		Ok(())
	} else {
		Err(invalid("canvas coordinates must be finite and within ±32768 pixels"))
	}
}

fn stroke(value: Option<f32>, default: f32) -> CoreResult<f32> {
	let v = value.unwrap_or(default);
	if !(0.25..=256.0).contains(&v) {
		return Err(invalid(
			"strokeWidth must be in [0.25, 256] px; rect, box and circle also take 0 for no outline",
		));
	}
	Ok(v)
}

/// A closed shape: `strokeWidth: 0` drops the outline and leaves its fill.
fn closed(path: Path, fill: Option<Color>, width: Option<f32>, color: Color) -> CoreResult<Ink> {
	let outline = if width == Some(0.) {
		None
	} else {
		Some((stroke(width, 2.)?, color))
	};
	if fill.is_none() && outline.is_none() {
		return Err(invalid("strokeWidth 0 needs a fillColor"));
	}
	Ok(Ink::vector(path, fill, outline))
}

/// Outline points of every path in a shaped label.
fn outline_points(group: &Group) -> usize {
	group
		.children
		.iter()
		.map(|node| match node {
			Node::Group(group) => outline_points(group),
			Node::Path(path) => path
				.data
				.segs()
				.iter()
				.map(|seg| match seg {
					Seg::Move(_) | Seg::Line(_) => 1usize,
					Seg::Quad(..) => 2,
					Seg::Cubic(..) => 3,
					Seg::Close => 0,
				})
				.sum(),
			Node::Text(text) => outline_points(&text.flattened),
			Node::Image(_) => 0,
		})
		.sum()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Rectangle {
	x:            f32,
	y:            f32,
	width:        f32,
	height:       f32,
	color:        Option<Color>,
	fill_color:   Option<Color>,
	stroke_width: Option<f32>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Line {
	points:       Vec<Point>,
	color:        Option<Color>,
	stroke_width: Option<f32>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Circle {
	center:       Point,
	radius:       f32,
	color:        Option<Color>,
	fill_color:   Option<Color>,
	stroke_width: Option<f32>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ArcMark {
	center:       Point,
	radius:       f32,
	start:        f32,
	sweep:        f32,
	color:        Option<Color>,
	stroke_width: Option<f32>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Label {
	at:         Point,
	text:       String,
	size:       Option<f32>,
	bold:       Option<bool>,
	italic:     Option<bool>,
	color:      Option<Color>,
	background: Option<Color>,
	padding:    Option<f32>,
}

/// Only fixed, typed primitives can enter a scene. In particular, labels
/// are text, not user-supplied SVG; no markup/URLs, filters or external
/// resources can be introduced by the scene protocol.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum Mark {
	Rect(Rectangle),
	Box(Rectangle),
	Fill(Rectangle),
	Line(Line),
	Polyline(Line),
	Freehand(Line),
	Marker(Line),
	Angle(Line),
	Circle(Circle),
	Arc(ArcMark),
	Label(Label),
	Platter(Label),
	Text(Label),
}

struct Vector {
	path:   Path,
	fill:   Option<Color>,
	stroke: Option<(f32, Color)>,
	/// Stroked path length in canvas pixels; 0 without a stroke.
	length: f32,
}
/// A live prefix and the complete label use the same font and style.
struct Typing {
	head: String,
	text: Vec<char>,
}

impl Typing {
	fn shape(&self, count: usize) -> CoreResult<Arc<Tree>> {
		const END: &str = "</text></svg>";
		let mut svg = String::with_capacity(self.head.len() + count + END.len());
		svg.push_str(&self.head);
		for &ch in &self.text[..count] {
			match ch {
				'<' => svg.push_str("&lt;"),
				'>' => svg.push_str("&gt;"),
				'&' => svg.push_str("&amp;"),
				_ => svg.push(ch),
			}
		}
		svg.push_str(END);
		stencil_raster::parse_svg(svg.as_bytes())
			.map(|doc| Arc::clone(doc.tree()))
			.map_err(|e| invalid(format!("cannot shape canvas label: {e}")))
	}
}
enum Content {
	Vector(Vector),
	Text {
		tree:    Arc<Tree>,
		origin:  Point,
		platter: Option<(Rect, Color)>,
		typing:  Typing,
		/// Glyph outline points, counted once when shaped.
		points:  usize,
	},
}

pub(super) struct Ink {
	content: Content,
	// Inclusive bound expanded for AA coverage (and stroke width if present).
	bounds:  [f32; 4],
}

/// How much of a mark a live presentation shows. Fractions are in `[0, 1]`:
/// `drawn` trims a stroke to that share of its length, `fill` scales fill
/// and platter alpha, `opacity` the whole mark, and `prefix` replaces label
/// glyphs with a shorter shaped prefix while it types in.
#[derive(Clone, Copy)]
pub(super) struct Look<'a> {
	pub drawn:   f32,
	pub fill:    f32,
	pub opacity: f32,
	pub prefix:  Option<&'a Tree>,
}
impl Look<'_> {
	pub(super) const FULL: Look<'static> =
		Look { drawn: 1., fill: 1., opacity: 1., prefix: None };
}

fn paint_color(c: Color, alpha: f32) -> Paint<'static> {
	let mut paint = Paint::default();
	paint.set_color_rgba8(c[0], c[1], c[2], (f32::from(c[3]) * alpha.clamp(0., 1.)).round() as u8);
	paint
}

/// Flattened length of every contour; curves are sampled, which is ample
/// for pacing an animation.
fn path_length(path: &Path) -> f32 {
	let mut total = 0.;
	let (mut start, mut at) = (SkPoint::zero(), SkPoint::zero());
	for segment in path.segments() {
		let end = match segment {
			PathSegment::MoveTo(to) => {
				start = to;
				to
			},
			PathSegment::LineTo(to) => {
				total += at.distance(to);
				to
			},
			PathSegment::QuadTo(control, to) => {
				total += curve_length(&[at, control, to]);
				to
			},
			PathSegment::CubicTo(first, second, to) => {
				total += curve_length(&[at, first, second, to]);
				to
			},
			PathSegment::Close => {
				total += at.distance(start);
				start
			},
		};
		at = end;
	}
	total
}

fn lerp(from: SkPoint, to: SkPoint, share: f32) -> SkPoint {
	SkPoint::from_xy((to.x - from.x).mul_add(share, from.x), (to.y - from.y).mul_add(share, from.y))
}

/// Length through 16 samples of the Bézier curve with these control points
/// (at most four), each found by de Casteljau subdivision.
fn curve_length(controls: &[SkPoint]) -> f32 {
	const SAMPLES: u8 = 16;
	let mut previous = controls[0];
	let mut sum = 0.;
	for sample in 1..=SAMPLES {
		let share = f32::from(sample) / f32::from(SAMPLES);
		let mut points = [SkPoint::zero(); 4];
		points[..controls.len()].copy_from_slice(controls);
		for level in (1..controls.len()).rev() {
			for index in 0..level {
				points[index] = lerp(points[index], points[index + 1], share);
			}
		}
		sum += previous.distance(points[0]);
		previous = points[0];
	}
	sum
}

impl Ink {
	fn vector(path: Path, fill: Option<Color>, stroke: Option<(f32, Color)>) -> Self {
		let b = path.bounds();
		let pad = stroke.map_or(1., |(w, _)| w / 2. + 1.);
		let length = if stroke.is_some() {
			path_length(&path)
		} else {
			0.
		};
		Self {
			bounds:  [b.left() - pad, b.top() - pad, b.right() + pad, b.bottom() + pad],
			content: Content::Vector(Vector { path, fill, stroke, length }),
		}
	}

	/// Paint bounds in canvas pixels, before translation.
	pub(super) const fn bounds(&self) -> [f32; 4] {
		self.bounds
	}

	/// Stroke length a presentation draws on; 0 for fills and text.
	pub(super) const fn length(&self) -> f32 {
		match &self.content {
			Content::Vector(v) => v.length,
			Content::Text { .. } => 0.,
		}
	}

	/// Characters a label types in; 0 for vector marks.
	pub(super) const fn chars(&self) -> usize {
		match &self.content {
			Content::Vector(_) => 0,
			Content::Text { typing, .. } => typing.text.len(),
		}
	}

	/// Path points this mark retains, a label's glyph outlines included; the
	/// unit of a canvas's point budget.
	pub(super) fn points(&self) -> usize {
		match &self.content {
			Content::Vector(v) => v.path.points().len(),
			Content::Text { points, .. } => *points,
		}
	}

	/// Whether this mark has a platter or fill that fades in.
	pub(super) const fn has_fill(&self) -> bool {
		match &self.content {
			Content::Vector(v) => v.fill.is_some(),
			Content::Text { platter, .. } => platter.is_some(),
		}
	}

	/// Shape the first `count` characters of a label with its own style;
	/// `None` for vector marks, an empty prefix or a complete label.
	pub(super) fn prefix(&self, count: usize) -> Option<Arc<Tree>> {
		let Content::Text { typing, .. } = &self.content else {
			return None;
		};
		if count == 0 || count >= typing.text.len() {
			return None;
		}
		typing.shape(count).ok()
	}

	/// Area of the paint bounds intersecting the raster. Bounds are used for
	/// culling/work accounting only: tiny-skia clips actual covered samples.
	pub(super) fn area(&self, dx: f32, dy: f32, (width, height): (u32, u32)) -> u64 {
		let [left, top, right, bottom] = self.bounds;
		let axis = |lo: f32, hi: f32, extent: u32| {
			(hi.ceil().min(extent as f32) - lo.floor().max(0.)).max(0.) as u64
		};
		axis(left + dx, right + dx, width) * axis(top + dy, bottom + dy, height)
	}

	/// Paint with `ts` mapping canvas pixels (already offset by the mark's
	/// translation) onto `pixels`.
	pub(super) fn paint(
		&self,
		pixels: &mut Pixmap,
		ts: Transform,
		look: Look<'_>,
	) -> CoreResult<()> {
		let (drawn, opacity) = (look.drawn.clamp(0., 1.), look.opacity.clamp(0., 1.));
		if opacity <= 0. {
			return Ok(());
		}
		match &self.content {
			Content::Vector(v) => {
				if let Some(fill) = v.fill
					&& look.fill > 0.
				{
					let paint = paint_color(fill, look.fill * opacity);
					pixels.fill_path(&v.path, &paint, FillRule::Winding, ts, None);
				}
				if let Some((w, c)) = v.stroke
					&& drawn > 0.
				{
					// A dash longer than the path trims it to its drawn prefix,
					// like animating a shape layer's strokeEnd.
					let dash = (drawn < 1.)
						.then(|| StrokeDash::new(vec![drawn * v.length, v.length + w + 1.], 0.))
						.flatten();
					let style = Stroke {
						width: w,
						line_cap: LineCap::Round,
						line_join: LineJoin::Round,
						dash,
						..Stroke::default()
					};
					pixels.stroke_path(&v.path, &paint_color(c, opacity), &style, ts, None);
				}
			},
			Content::Text { tree, origin, platter, .. } => {
				let ts = ts.pre_translate(origin[0], origin[1]);
				if let Some((rect, color)) = platter
					&& look.fill > 0.
				{
					pixels.fill_rect(*rect, &paint_color(*color, look.fill * opacity), ts, None);
				}
				let glyphs = if drawn >= 1. {
					Some(look.prefix.unwrap_or(tree))
				} else {
					look.prefix
				};
				let Some(glyphs) = glyphs else {
					return Ok(());
				};
				let render = |target: &mut Pixmap| {
					stencil_raster::svg::render(glyphs, ts, target)
						.map_err(|e| DesktopError::internal(format!("cannot render canvas label: {e}")))
				};
				if opacity >= 1. {
					render(pixels)?;
				} else {
					let mut layer = Pixmap::new(pixels.width(), pixels.height())
						.ok_or_else(|| DesktopError::internal("cannot allocate canvas label layer"))?;
					render(&mut layer)?;
					pixels.draw_pixmap(
						0,
						0,
						layer.as_ref(),
						&PixmapPaint { opacity, ..PixmapPaint::default() },
						Transform::identity(),
						None,
					);
				}
			},
		}
		Ok(())
	}
}

fn rect(x: f32, y: f32, w: f32, h: f32) -> CoreResult<Rect> {
	point([x, y])?;
	point([x + w, y + h])?;
	Rect::from_xywh(x, y, w, h)
		.filter(|_| w > 0. && h > 0.)
		.ok_or_else(|| invalid("invalid rectangle dimensions"))
}

fn radial(center: Point, radius: f32) -> CoreResult<()> {
	if !radius.is_finite() || radius <= 0. {
		return Err(invalid("radius must be finite and positive"));
	}
	point([center[0] - radius, center[1] - radius])?;
	point([center[0] + radius, center[1] + radius])
}

/// Circular arc as at most four cubic segments; unlike polygon sampling this
/// remains smooth as radius grows, without an input-dependent iteration bound.
#[allow(
	clippy::suboptimal_flops,
	reason = "the textbook control-point formulas are clearer than nested mul_add"
)]
fn arc(path: &mut PathBuilder, [cx, cy]: Point, r: f32, start: f32, sweep: f32) {
	let steps = (sweep.abs() / FRAC_PI_2).ceil().clamp(1., 4.) as usize;
	let step = sweep / steps as f32;
	let k = 4. / 3. * (step / 4.).tan();
	let (mut sin, mut cos) = start.sin_cos();
	path.move_to(cx + r * cos, cy + r * sin);
	for i in 1..=steps {
		let (end_sin, end_cos) = (start + step * i as f32).sin_cos();
		path.cubic_to(
			cx + r * (cos - k * sin),
			cy + r * (sin + k * cos),
			cx + r * (end_cos + k * end_sin),
			cy + r * (end_sin - k * end_cos),
			cx + r * end_cos,
			cy + r * end_sin,
		);
		(sin, cos) = (end_sin, end_cos);
	}
}

impl Mark {
	pub(super) fn compile(&self) -> CoreResult<Ink> {
		match self {
			Self::Rect(s) | Self::Box(s) | Self::Fill(s) => {
				let path = PathBuilder::from_rect(rect(s.x, s.y, s.width, s.height)?);
				let color = s.color.unwrap_or(PRIMARY);
				if matches!(self, Self::Fill(_)) {
					Ok(Ink::vector(path, Some(s.fill_color.unwrap_or(color)), None))
				} else {
					closed(path, s.fill_color, s.stroke_width, color)
				}
			},
			Self::Circle(s) => {
				radial(s.center, s.radius)?;
				let path = PathBuilder::from_circle(s.center[0], s.center[1], s.radius)
					.ok_or_else(|| invalid("invalid circle"))?;
				closed(path, s.fill_color, s.stroke_width, s.color.unwrap_or(PRIMARY))
			},
			Self::Arc(s) => {
				radial(s.center, s.radius)?;
				if !s.start.is_finite() || !s.sweep.is_finite() || s.sweep == 0. || s.sweep.abs() > 360.
				{
					return Err(invalid("arc needs finite start and nonzero sweep within ±360 degrees"));
				}
				let mut path = PathBuilder::new();
				arc(
					&mut path,
					s.center,
					s.radius,
					s.start.rem_euclid(360.).to_radians(),
					s.sweep.to_radians(),
				);
				Ok(Ink::vector(
					path.finish().ok_or_else(|| invalid("empty arc"))?,
					None,
					Some((stroke(s.stroke_width, 2.)?, s.color.unwrap_or(PRIMARY))),
				))
			},
			Self::Line(line)
			| Self::Polyline(line)
			| Self::Freehand(line)
			| Self::Marker(line)
			| Self::Angle(line) => {
				let count = line.points.len();
				let valid_count = match self {
					Self::Line(_) => count == 2,
					Self::Angle(_) => count == 3,
					Self::Marker(_) | Self::Freehand(_) => (1..=MAX_PATH_POINTS).contains(&count),
					_ => (2..=MAX_PATH_POINTS).contains(&count),
				};
				if !valid_count {
					return Err(invalid(format!(
						"invalid point count for canvas path ({count}); paths take at most \
						 {MAX_PATH_POINTS} points and angle requires exactly three"
					)));
				}
				for &p in &line.points {
					point(p)?;
				}
				let marker = matches!(self, Self::Marker(_));
				let width = stroke(line.stroke_width, if marker { 12. } else { 2. })?;
				let color = line.color.unwrap_or(if marker { MARKER } else { PRIMARY });
				let first @ [x0, y0] = line.points[0];
				if line.points.iter().all(|p| *p == first) {
					if matches!(self, Self::Freehand(_) | Self::Marker(_)) {
						return Ok(Ink::vector(
							PathBuilder::from_circle(x0, y0, width / 2.)
								.ok_or_else(|| invalid("invalid dab"))?,
							Some(color),
							None,
						));
					}
					return Err(invalid("path has no length"));
				}
				let mut path = PathBuilder::new();
				path.move_to(x0, y0);
				for &[x, y] in &line.points[1..] {
					path.line_to(x, y);
				}
				if matches!(self, Self::Angle(_)) {
					let [cx, cy] = line.points[1];
					let [ex, ey] = line.points[2];
					let radius = (x0 - cx).hypot(y0 - cy).min((ex - cx).hypot(ey - cy)) * 0.25;
					if radius == 0. {
						return Err(invalid("angle needs two nonzero legs"));
					}
					let start = (y0 - cy).atan2(x0 - cx);
					let sweep = ((ey - cy).atan2(ex - cx) - start + PI).rem_euclid(TAU) - PI;
					if sweep != 0. {
						arc(&mut path, [cx, cy], radius.min(32.), start, sweep);
					}
				}
				Ok(Ink::vector(
					path.finish().ok_or_else(|| invalid("empty path"))?,
					None,
					Some((width, color)),
				))
			},
			Self::Label(s) | Self::Platter(s) | Self::Text(s) => {
				s.compile(matches!(self, Self::Platter(_)))
			},
		}
	}
}

impl Label {
	fn compile(&self, platter: bool) -> CoreResult<Ink> {
		point(self.at)?;
		if self.text.trim().is_empty()
			|| self.text.chars().count() > 128
			|| self.text.chars().any(char::is_control)
		{
			return Err(invalid("label requires 1–128 printable characters on one line"));
		}
		let size = self.size.unwrap_or(16.);
		let pad = self.padding.unwrap_or(4.);
		if !(4.0..=128.0).contains(&size) || !(0.0..=64.0).contains(&pad) {
			return Err(invalid("label size or padding exceeds limits"));
		}
		let [red, green, blue, alpha] =
			self
				.color
				.unwrap_or(if platter { [255; 4] } else { PRIMARY });
		let weight = if self.bold == Some(true) {
			"bold"
		} else {
			"normal"
		};
		let style = if self.italic == Some(true) {
			"italic"
		} else {
			"normal"
		};
		let mut head = String::new();
		write!(head,r##"<svg xmlns="http://www.w3.org/2000/svg" width="32768" height="512"><text xml:space="preserve" x="0" y="{size}" font-size="{size}" font-family="sans-serif" font-weight="{weight}" font-style="{style}" fill="#{red:02x}{green:02x}{blue:02x}" fill-opacity="{}">"##, f32::from(alpha)/255.).expect("String write");
		let typing = Typing { head, text: self.text.chars().collect() };
		let tree = typing.shape(typing.text.len())?;
		let bbox = tree.root().abs_bounding_box;
		if bbox.is_empty() {
			return Err(DesktopError::unsupported("no renderable glyphs for canvas label"));
		}
		let background = self
			.background
			.or(if platter { Some(PLATTER) } else { None });
		let pad = if background.is_some() { pad } else { 0. };
		let left = bbox.x - pad;
		let top = bbox.y - pad;
		let right = bbox.right() + pad;
		let bottom = bbox.bottom() + pad;
		let [x, y] = self.at;
		point([x + left, y + top])?;
		point([x + right, y + bottom])?;
		let backdrop = background
			.map(|color| rect(left, top, right - left, bottom - top).map(|box_| (box_, color)))
			.transpose()?;
		Ok(Ink {
			bounds:  [x + left - 1., y + top - 1., x + right + 1., y + bottom + 1.],
			content: Content::Text {
				points: outline_points(tree.root()),
				tree,
				origin: self.at,
				platter: backdrop,
				typing,
			},
		})
	}
}
