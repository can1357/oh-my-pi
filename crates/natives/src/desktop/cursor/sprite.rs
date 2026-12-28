//! The native cursor bitmap rendered on every platform, and the arrow's shape
//! Grip traces.

use super::{
	Appearance,
	drag::{Extent, Mark, Marks},
	motion::Frame,
	palette::{Palette, palette},
};

/// Side of the sprite's cell and the hotspot's offset from its top-left
/// corner, in points. The arrow and the widest ripple both fit inside.
pub(super) const SIDE: f64 = 56.0;
pub(super) const HOTSPOT: f64 = 24.0;

/// Overlay side in device pixels at `scale` (pixels per point).
pub(super) fn side(scale: f64) -> u32 {
	(SIDE * scale).round().max(1.0) as u32
}

/// Device-pixel geometry of an overlay showing `extent` at `scale`: its size
/// and where the sprite's cell starts inside it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Layout {
	pub width:  u32,
	pub height: u32,
	pub left:   u32,
	pub top:    u32,
}

impl Layout {
	pub(super) fn new(extent: Extent, scale: f64) -> Self {
		let px = |points: i32| (f64::from(points) * scale).round() as u32;
		let base = Extent::BASE;
		let (left, top) = (px(base.left - extent.left), px(base.top - extent.top));
		let side = side(scale);
		Self {
			width: left + side + px(extent.right - base.right),
			height: top + side + px(extent.bottom - base.bottom),
			left,
			top,
		}
	}

	/// The hotspot pixel, from the overlay's top-left corner. Growing the
	/// overlay never moves the sprite relative to it.
	#[cfg(any(test, windows, target_os = "linux"))]
	pub(super) fn hotspot(self, scale: f64) -> (i32, i32) {
		let offset = (HOTSPOT * scale).round() as u32;
		((self.left + offset) as i32, (self.top + offset) as i32)
	}
}

type Pixel = [u8; 4]; // Premultiplied BGRA
type Face = [[Pixel; 20]; 24];
/// The arrow's interior on the face grid: blade cell `(x, y)` is
/// `[y + 1][x + 1]`, and the outline covers every pixel next to one.
pub(super) type Blade = [[bool; 20]; 24];
pub(super) const PAPER_RGB: u32 = 0xfffaf2;
pub(super) const OUTLINE_RGB: u32 = 0x110d18;
const PAPER: Pixel = (0xff000000 | PAPER_RGB).to_le_bytes();
const OUTLINE: Pixel = (0xff000000 | OUTLINE_RGB).to_le_bytes();
pub(super) const INK: u32 = 0x1c1523;
pub(super) const HIGHLIGHT: u32 = 0xfff3d6;
const ORDER: [u8; 16] = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/// The ordered-dither threshold of each cell of the 4×4 tile, row by row.
pub(super) fn grain_tile() -> [f64; 16] {
	ORDER.map(|n| (f64::from(n) + 0.5) / 16.0)
}

/// Ordered dither, fixed to the pixel grid so a moving mark never swims.
pub(super) fn grain(x: i32, y: i32) -> f64 {
	(f64::from(ORDER[((x & 3) + (y & 3) * 4) as usize]) + 0.5) / 16.0
}

/// How far along the fill's gradient a point of the arrow lies, 0 to 1.
pub(super) fn diagonal(u: f64, v: f64) -> f64 {
	((0.214f64.mul_add(v, u) - 3.4) / 14.6).clamp(0.0, 1.0)
}

/// `a` blended `t` of the way to `b`, as packed sRGB.
pub(super) fn blend(a: u32, b: u32, t: f64) -> u32 {
	u32::from_le_bytes(mix(a, b, t)) & 0x00ff_ffff
}

/// `color` 40% toward ink, as packed sRGB: an agent's caps, and its dark
/// face's step from gradient to ink.
pub(super) fn darken(color: u32) -> u32 {
	blend(color, INK, 0.4)
}

/// Only the current session palette and its five press steps stay resident.
#[derive(Default)]
pub(super) struct Sprite {
	appearance: Appearance,
	faces:      [Option<Face>; 5],
	drawn:      Option<(Frame, f64)>,
	marks:      Vec<Mark>,
	pub pixels: Vec<u8>,
}

impl Sprite {
	#[cfg(any(test, windows, target_os = "linux"))]
	pub(super) const fn invalidate(&mut self) {
		self.drawn = None;
	}

	/// Return whether the overlay needs to upload new pixels, laid out as
	/// [`Layout::new`] gives for the marks' extent. Position and sub-step
	/// press changes do not affect the bitmap.
	pub(super) fn render(
		&mut self,
		frame: &Frame,
		marks: &Marks,
		scale: f64,
		appearance: Appearance,
	) -> bool {
		let step = (frame.press * 4.0).round();
		let key = (Frame { x: 0.0, y: 0.0, press: step * 0.25, ..*frame }, scale);
		if self.appearance != appearance {
			self.appearance = appearance;
			self.faces = [None; 5];
		} else if self.drawn == Some(key) && self.marks == marks.dots() {
			return false;
		}
		let index = step as usize;
		let face = self.faces[index].get_or_insert_with(|| face(index, appearance));
		let layout = Layout::new(marks.extent(), scale);
		draw(frame, marks.dots(), layout, scale, face, palette(appearance.palette), &mut self.pixels);
		self.drawn = Some(key);
		self.marks.clear();
		self.marks.extend_from_slice(marks.dots());
		true
	}
}

/// The overlay's pixels, addressed from the top-left of the sprite's cell.
struct Canvas<'a> {
	pixels: &'a mut [Pixel],
	stride: usize,
	left:   usize,
	top:    usize,
}

impl Canvas<'_> {
	const fn at(&mut self, col: usize, row: usize) -> &mut Pixel {
		&mut self.pixels[(row + self.top) * self.stride + col + self.left]
	}
}

pub(super) fn mix(a: u32, b: u32, t: f64) -> Pixel {
	let from = (a | 0xff000000).to_le_bytes();
	let to = (b | 0xff000000).to_le_bytes();
	std::array::from_fn(|i| {
		let start = f64::from(from[i]);
		(f64::from(to[i]) - start).mul_add(t, start).round() as u8
	})
}

fn luminance([b, g, r, _]: Pixel) -> f64 {
	static LINEAR: std::sync::LazyLock<[f64; 256]> = std::sync::LazyLock::new(|| {
		std::array::from_fn(|i| {
			let c = i as f64 / 255.0;
			if c <= 0.04045 {
				c / 12.92
			} else {
				((c + 0.055) / 1.055).powf(2.4)
			}
		})
	});
	let linear = &*LINEAR;
	0.2126f64.mul_add(
		linear[r as usize],
		0.7152f64.mul_add(linear[g as usize], 0.0722 * linear[b as usize]),
	)
}

/// Lift only the dark rim to 7:1 against the #110d18 outline. As on the
/// canvas, take the first of 32 steps toward paper, rounding ties to even.
fn guard_rim(fill: Pixel) -> Pixel {
	let mut pixel = fill;
	for step in 1..=32 {
		if luminance(pixel) >= 0.333_107_640_364_640_8 {
			break;
		}
		for i in 0..3 {
			let from = f64::from(fill[i]);
			pixel[i] = (f64::from(PAPER[i]) - from)
				.mul_add(f64::from(step) / 32.0, from)
				.round_ties_even() as u8;
		}
	}
	pixel
}

/// The blade's interior at press step `press` (0 to 4), and its last interior
/// column and row.
pub(super) fn blade(press: usize) -> (Blade, f64, f64) {
	const ROWS: [&str; 22] = [
		"##",
		"###",
		"####",
		"######",
		"#######",
		"########",
		"##########",
		"###########",
		"############",
		"##############",
		"###############",
		"################",
		"##################",
		"##########",
		"##########",
		"#####.#####",
		"####..#####",
		"###....#####",
		"#......#####",
		"........#####",
		"........#####",
		".........#####",
	];
	let mut mask = [[false; 20]; 24];
	let shrink = 1.0 - 0.13 * press as f64 / 4.0;
	let last_x = (18.0 * shrink).round() - 1.0;
	let last_y = (22.0 * shrink).round() - 1.0;
	for (source_y, row) in ROWS.iter().enumerate() {
		for (source_x, cell) in row.bytes().enumerate() {
			if cell == b'#' {
				let x = (source_x as f64 * last_x / 17.0).round() as usize;
				let y = (source_y as f64 * last_y / 21.0).round() as usize;
				mask[y + 1][x + 1] = true;
			}
		}
	}
	(mask, last_x, last_y)
}

fn face(press: usize, appearance: Appearance) -> Face {
	let (mask, last_x, last_y) = blade(press);
	let mut pixels = [[[0; 4]; 20]; 24];
	// Outline after compression so no edge drops out at 1x.
	for (y, row) in mask.iter().enumerate() {
		for (x, _) in row.iter().enumerate().filter(|(_, interior)| **interior) {
			for line in &mut pixels[y - 1..=y + 1] {
				line[x - 1..=x + 1].fill(OUTLINE);
			}
		}
	}
	let colors = palette(appearance.palette);
	let [left, mid, right] = colors.stops;
	for y in 0..=last_y as usize {
		for x in 0..=last_x as usize {
			if !mask[y + 1][x + 1] {
				continue;
			}
			// Move the fill up the uncompressed blade, keeping the dither
			// anchored to the screen grid as the silhouette shrinks.
			let u = 17.0 * x as f64 / last_x;
			let v = 21.0 * y as f64 / last_y;
			let curve = (-0.018 * u).mul_add(u, 0.71f64.mul_add(u, v));
			let front = 1.2f64.mul_add(press as f64, curve - 16.55);
			let shade = diagonal(u, v);
			let distance = (0.5 - grain(x as i32, y as i32)).mul_add(8.0, front);
			let pixel = &mut pixels[y + 1][x + 1];
			let paper = if appearance.dark {
				// On the 20×24 grid the first interior cell is (1,1).
				0.58f64.mul_add((x + 1) as f64, (y + 1) as f64) <= 7.5
			} else {
				distance < 0.0
			};
			if paper {
				*pixel = PAPER;
				continue;
			}
			let fill = if shade < 0.52 {
				mix(left, mid, shade / 0.52)
			} else {
				mix(mid, right, (shade - 0.52) / 0.48)
			};
			let rim = appearance.dark
				&& mask[y..y + 3]
					.iter()
					.any(|row| row[x..x + 3].contains(&false));
			*pixel = if rim {
				if v < 7.0 {
					(0xff000000 | HIGHLIGHT).to_le_bytes()
				} else {
					guard_rim(fill)
				}
			} else if !appearance.dark || distance >= 3.5 {
				fill
			} else if distance <= -0.6 {
				(0xff000000 | INK).to_le_bytes()
			} else {
				(0xff000000 | colors.dusk(u, u32::from_le_bytes(fill) & 0x00ff_ffff)).to_le_bytes()
			};
		}
	}
	pixels
}

/// Source-over of an opaque pixel at partial coverage.
fn over(dst: &mut Pixel, src: Pixel, alpha: f32) {
	for (channel, color) in dst.iter_mut().zip(src) {
		let old = f32::from(*channel);
		*channel = (f32::from(color) - old).mul_add(alpha, old).round() as u8;
	}
}

/// One click ring `progress` of the way out, at opacity `alpha`.
fn corona(out: &mut Canvas, scale: f64, progress: f32, alpha: f32, colors: &Palette) {
	let [inner, middle, outer] = colors.halo;
	let t = f64::from(progress);
	let glow_radius = (-10.0f64).mul_add((1.0 - t).powi(3), 14.0);
	// Sample the glow in device pixels. Only the marks and face snap to the
	// grid.
	let edge = |p: i32| ((HOTSPOT + f64::from(p)) * scale).round() as usize;
	let span = edge(-17)..edge(17);
	for row in span.clone() {
		let y = (row as f64 + 0.5) / scale - HOTSPOT;
		for col in span.clone() {
			let x = (col as f64 + 0.5) / scale - HOTSPOT;
			// 32 steps each side of the ring are smooth at any scale, and keep
			// the relay's sheets to a palette PNG.
			let d = ((x.hypot(y) - glow_radius) / 3.0 * 32.0).round() / 32.0;
			if d.abs() < 1.0 {
				let glow = if d < 0.0 {
					mix(middle, inner, -d)
				} else {
					mix(middle, outer, d)
				};
				over(out.at(col, row), glow, alpha * (1.0 - d.abs() as f32) * (131.0 / 255.0));
			}
		}
	}
	let mut dot = |x: i32, y: i32, rgb: u32| {
		for row in edge(y)..edge(y + 1) {
			for col in edge(x)..edge(x + 1) {
				over(out.at(col, row), (rgb | 0xff000000).to_le_bytes(), alpha);
			}
		}
	};
	let orbit = &colors.orbit;
	let radius = glow_radius.round() as i32;
	for i in 0..36 {
		if i % 9 == 0 || (i % 2 == 1 && f64::from(i) / 37.0 < t) {
			continue;
		}
		let (sin, cos) = (f64::from(i) * std::f64::consts::PI / 18.0).sin_cos();
		let d = f64::from(radius + i32::from(i % 3 == 1));
		let x = cos.mul_add(d, 0.5).floor() as i32;
		let y = sin.mul_add(d, 0.5).floor() as i32;
		let band = (f64::from(y + 5).mul_add(0.18, f64::from(x + 9)) / 19.0).clamp(0.0, 1.0);
		let color = orbit[(band * (orbit.len() - 1) as f64).round() as usize];
		dot(x, y, color);
		if i % 3 == 1 {
			dot(
				cos.mul_add(d + 2.0, 0.5).floor() as i32,
				sin.mul_add(d + 2.0, 0.5).floor() as i32,
				color,
			);
		}
	}
	// Left, top and right marks straddle the ring. Shade just their ends.
	let ticks = colors.ticks;
	let shadows = [colors.caps[0], colors.caps[1], colors.caps[2]];
	let length = (3.0 * (1.0 - t)).round() as i32 + 1;
	let outer = radius + (length + 1) / 2;
	for offset in -1..=0 {
		let mut marks = |at: i32, [left, top, right]: [u32; 3]| {
			dot(-at, offset, left);
			dot(offset, -at, top);
			dot(at - 1, offset, right);
		};
		// Paint each cell once: overlaying a cap would apply the fade twice.
		for step in 0..length {
			let colors = if step == 0 {
				shadows
			} else if step == length - 1 && t < 0.52 {
				[HIGHLIGHT; 3]
			} else {
				ticks
			};
			marks(outer - step, colors);
		}
	}
}

/// Render the overlay as premultiplied BGRA rows at `scale`: ripples, then the
/// drag's marks in order, then the face.
fn draw(
	frame: &Frame,
	marks: &[Mark],
	layout: Layout,
	scale: f64,
	face: &Face,
	colors: &Palette,
	out: &mut Vec<u8>,
) {
	let stride = layout.width as usize;
	out.clear();
	out.resize(stride * layout.height as usize * 4, 0);
	let pixels = out.as_chunks_mut::<4>().0;
	let mut canvas = Canvas { pixels, stride, left: layout.left as usize, top: layout.top as usize };
	for &progress in frame.ripples.iter().flatten() {
		corona(&mut canvas, scale, progress, 1.0 - progress, colors);
	}
	// Snap shared cell edges, not widths, so fractional DPI leaves no seams.
	// Point p from the hotspot spans these pixels of the overlay.
	let span = |p: i16, origin: u32, limit: u32| {
		let edge = |p: f64| {
			(((HOTSPOT + p) * scale).round() as i64 + i64::from(origin)).clamp(0, i64::from(limit))
				as usize
		};
		edge(f64::from(p))..edge(f64::from(p) + 1.0)
	};
	for m in marks {
		let [b, g, r, a] = m.argb.to_le_bytes();
		let alpha = f32::from(a) / 255.0;
		for row in span(m.y, layout.top, layout.height) {
			for col in span(m.x, layout.left, layout.width) {
				over(&mut canvas.pixels[row * stride + col], [b, g, r, 255], alpha);
			}
		}
	}
	// Cell (1,1) starts at the same rounded hotspot as the overlay.
	let edges: [usize; 25] =
		std::array::from_fn(|i| ((HOTSPOT - 1.0 + i as f64) * scale).round() as usize);
	for (y, line) in face.iter().enumerate() {
		for (x, &color) in line.iter().enumerate() {
			if color[3] != 0 {
				for row in edges[y]..edges[y + 1] {
					let start = (row + canvas.top) * stride + canvas.left;
					canvas.pixels[start + edges[x]..start + edges[x + 1]].fill(color);
				}
			}
		}
	}
	if frame.opacity < 1.0 {
		for byte in out {
			*byte = (f32::from(*byte) * frame.opacity).round() as u8;
		}
	}
}

/// Straight-alpha RGBA rows from premultiplied BGRA ones.
fn straight_rgba(pixels: &[Pixel]) -> Vec<u8> {
	let mut out = Vec::with_capacity(pixels.len() * 4);
	for &[b, g, r, a] in pixels {
		let unmultiply = |c: u8| {
			if a == 0 {
				0
			} else {
				((u32::from(c) * 255 + u32::from(a) / 2) / u32::from(a)).min(255) as u8
			}
		};
		out.extend_from_slice(&[unmultiply(r), unmultiply(g), unmultiply(b), a]);
	}
	out
}

/// Rows between the relay's arrow poses; two clear rows keep Chrome from
/// sampling the next tip at fractional zoom.
pub(super) const ARROW_STRIDE: usize = 26;
/// Side of one relay click-ring cell, centered on the contact.
pub(super) const RING_CELL: usize = 36;
/// Relay click-ring frames, from the press to the last step out.
pub(super) const RING_FRAMES: usize = 25;

/// The relay's arrow sheet: the five press poses at 1x, 20 wide and
/// [`ARROW_STRIDE`] apart, tip at (1, 1), as straight RGBA rows.
pub(super) fn arrow_sheet(appearance: Appearance) -> (u32, u32, Vec<u8>) {
	let height = 24 + 4 * ARROW_STRIDE;
	let mut pixels = vec![[0u8; 4]; 20 * height];
	for press in 0..5 {
		for (y, line) in face(press, appearance).iter().enumerate() {
			let row = press * ARROW_STRIDE + y;
			pixels[row * 20..(row + 1) * 20].copy_from_slice(line);
		}
	}
	(20, height as u32, straight_rgba(&pixels))
}

/// The relay's click-ring sheet: [`RING_FRAMES`] cells of [`RING_CELL`]
/// square stacked top to bottom, at full opacity; the page fades the ring as
/// it steps through them.
pub(super) fn ring_sheet(index: u8) -> (u32, u32, Vec<u8>) {
	let side = side(1.0) as usize;
	let inset = HOTSPOT as usize - RING_CELL / 2;
	let mut cell = vec![[0u8; 4]; side * side];
	let mut pixels = vec![[0u8; 4]; RING_CELL * RING_CELL * RING_FRAMES];
	for frame in 0..RING_FRAMES {
		cell.fill([0; 4]);
		let mut canvas = Canvas { pixels: &mut cell, stride: side, left: 0, top: 0 };
		corona(&mut canvas, 1.0, frame as f32 / (RING_FRAMES - 1) as f32, 1.0, palette(index));
		for y in 0..RING_CELL {
			let from = (y + inset) * side + inset;
			let to = (frame * RING_CELL + y) * RING_CELL;
			pixels[to..to + RING_CELL].copy_from_slice(&cell[from..from + RING_CELL]);
		}
	}
	(RING_CELL as u32, (RING_CELL * RING_FRAMES) as u32, straight_rgba(&pixels))
}

#[cfg(test)]
mod tests {
	use super::*;

	fn frame(press: f32, ripples: [Option<f32>; 3]) -> Frame {
		Frame { x: 0.0, y: 0.0, opacity: 1.0, press, ripples }
	}

	fn pixel(out: &[u8], scale: f64, (x, y): (f64, f64)) -> [u8; 4] {
		let n = side(scale) as usize;
		let column = ((x + HOTSPOT) * scale) as usize;
		let row = ((y + HOTSPOT) * scale) as usize;
		let i = (row * n + column) * 4;
		[out[i], out[i + 1], out[i + 2], out[i + 3]]
	}

	#[test]
	fn pressing_fills_toward_a_fixed_tip_even_at_fractional_scale() {
		let mut sprite = Sprite::default();
		let mut warm = 0;
		for step in 0..=4 {
			sprite.render(
				&frame(step as f32 / 4.0, [None; 3]),
				&Marks::default(),
				1.25,
				Appearance::default(),
			);
			let out = &sprite.pixels;
			assert_eq!(out.len(), 70 * 70 * 4);
			let tip = pixel(out, 1.25, (0.0, 0.0));
			assert!(tip[..3].iter().all(|&c| c > 230) && tip[3] == 255, "light tip: {tip:?}");
			let rim = pixel(out, 1.25, (-0.5, 0.0));
			assert!(rim[..3].iter().all(|&c| c < 40) && rim[3] == 255, "dark rim: {rim:?}");
			assert_eq!(pixel(out, 1.25, (-2.0, 0.0)), [0; 4]);
			if step == 0 {
				assert_eq!(pixel(out, 1.25, (8.5, 20.5))[3], 255, "tail at 1.25×");
			}
			// Count only the upper blade (first 12 points below the tip);
			// the heel loses pixels as the entire arrow contracts.
			let filled = out
				.as_chunks::<4>()
				.0
				.iter()
				.take(45 * 70)
				.filter(|p| p[2] > 240 && p[1] < 200)
				.count();
			assert!(filled > warm, "press should advance the fill: {filled} vs {warm}");
			warm = filled;
		}
	}

	#[test]
	fn pressing_shrinks_the_arrow_toward_its_tip_and_ripples_ring_the_hotspot() {
		let mut sprite = Sprite::default();
		sprite.render(&frame(0.0, [None; 3]), &Marks::default(), 1.0, Appearance::default());
		let rest = sprite.pixels.clone();
		sprite.render(
			&frame(1.0, [Some(0.0), None, None]),
			&Marks::default(),
			1.0,
			Appearance::default(),
		);
		let pressed = sprite.pixels;
		let tail = (8.5, 20.5);
		assert_eq!(pixel(&rest, 1.0, tail)[3], 255);
		assert_eq!(pixel(&pressed, 1.0, tail)[3], 0, "tail pulled in while pressed");
		// A fresh ripple sits at its starting radius left of the tip.
		assert!(pixel(&pressed, 1.0, (-4.0, 0.0))[3] > 100);
		assert_eq!(pixel(&rest, 1.0, (-4.0, 0.0))[3], 0);
	}

	#[test]
	fn switching_appearance_repaints_a_stationary_cursor_and_its_ripple() {
		let mut sprite = Sprite::default();
		let f = frame(0.0, [Some(0.0), None, None]);
		let dark = Appearance { dark: true, palette: 0 };
		assert!(sprite.render(&f, &Marks::default(), 1.0, dark));
		let pass = sprite.pixels.clone();
		assert_eq!(pixel(&pass, 1.0, (1.0, 5.0)), PAPER);
		assert_eq!(pixel(&pass, 1.0, (3.0, 6.0)), (0xff000000 | INK).to_le_bytes());
		assert_eq!(pixel(&pass, 1.0, (0.0, 6.0)), (0xff000000 | HIGHLIGHT).to_le_bytes());
		let blue = Appearance { palette: 4, ..dark };
		assert!(sprite.render(&f, &Marks::default(), 1.0, blue));
		assert_eq!(pixel(&sprite.pixels, 1.0, (-5.0, 0.0)), [255, 227, 138, 255]);
		let corner = pixel(&sprite.pixels, 1.0, (17.0, 12.0));
		assert!((luminance(corner) + 0.05) / (luminance(OUTLINE) + 0.05) >= 7.0);
		assert!(!sprite.render(&Frame { x: 30.0, ..f }, &Marks::default(), 1.0, blue));
		sprite.invalidate();
		assert!(sprite.render(&f, &Marks::default(), 1.0, blue), "upload again after remapping");
		assert!(sprite.render(&f, &Marks::default(), 1.0, Appearance { dark: false, ..blue }));
		assert_eq!(pixel(&sprite.pixels, 1.0, (3.0, 6.0)), PAPER);
		assert!(sprite.render(&f, &Marks::default(), 1.0, dark));
		assert_eq!(sprite.pixels, pass);
	}

	#[test]
	fn fading_tick_caps_have_the_same_coverage_as_the_middle() {
		let mut sprite = Sprite::default();
		sprite.render(
			&frame(1.0, [Some(0.5), None, None]),
			&Marks::default(),
			1.0,
			Appearance::default(),
		);
		// Half opacity over a glow of at most 0.5 × 131/255. A second
		// application of the tick would take the alpha to at least 191.
		for y in -15..=-13 {
			let alpha = pixel(&sprite.pixels, 1.0, (0.0, f64::from(y)))[3];
			assert!((127..=161).contains(&alpha), "tick at {y}: {alpha}");
		}
	}

	#[test]
	fn opacity_scales_premultiplied_channels() {
		let mut sprite = Sprite::default();
		let mut f = frame(0.0, [None; 3]);
		sprite.render(&f, &Marks::default(), 1.0, Appearance::default());
		let full = sprite.pixels.clone();
		f.opacity = 0.5;
		sprite.render(&f, &Marks::default(), 1.0, Appearance::default());
		let half = sprite.pixels;
		let (a, b) = (pixel(&full, 1.0, (3.0, 9.0)), pixel(&half, 1.0, (3.0, 9.0)));
		assert_eq!(b[3], 128);
		assert!(b.iter().zip(a).all(|(h, f)| *h <= f), "{b:?} vs {a:?}");
	}
}
