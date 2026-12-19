//! The Windows and X11 cursor bitmap. Keep the pixel grid and colors
//! in sync with the standalone macOS cursor in helper.m.

use std::sync::LazyLock;

use super::motion::Frame;

/// Overlay side and hotspot offset from its top-left corner, in points. The
/// arrow and the widest ripple both fit inside.
pub(super) const SIDE: f64 = 56.0;
pub(super) const HOTSPOT: f64 = 24.0;

/// Overlay side in device pixels at `scale` (pixels per point).
pub(super) fn side(scale: f64) -> u32 {
	(SIDE * scale).round().max(1.0) as u32
}

type Pixel = [u8; 4]; // Premultiplied BGRA
type Face = [[Pixel; 20]; 24];
static FACES: LazyLock<[Face; 5]> = LazyLock::new(|| std::array::from_fn(face));

fn mix(a: u32, b: u32, t: f64) -> Pixel {
	let from = (a | 0xff000000).to_le_bytes();
	let to = (b | 0xff000000).to_le_bytes();
	std::array::from_fn(|i| {
		let start = f64::from(from[i]);
		(f64::from(to[i]) - start).mul_add(t, start).round() as u8
	})
}

fn face(press: usize) -> Face {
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
	const ORDER: [u8; 16] = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
	let mut pixels = [[[0; 4]; 20]; 24];
	let shrink = 1.0 - 0.13 * press as f64 / 4.0;
	let last_x = (18.0 * shrink).round() - 1.0;
	let last_y = (22.0 * shrink).round() - 1.0;
	for (source_y, row) in ROWS.iter().enumerate() {
		for (source_x, cell) in row.bytes().enumerate() {
			if cell != b'#' {
				continue;
			}
			let x = (source_x as f64 * last_x / 17.0).round() as usize;
			let y = (source_y as f64 * last_y / 21.0).round() as usize;
			// Outline after compression so no edge drops out at 1x.
			for line in &mut pixels[y..y + 3] {
				for p in &mut line[x..x + 3] {
					if p[3] == 0 {
						*p = 0xff110d18u32.to_le_bytes();
					}
				}
			}
			// Move the fill up the uncompressed blade, keeping the dither
			// anchored to the screen grid as the silhouette shrinks.
			let u = 17.0 * x as f64 / last_x;
			let v = 21.0 * y as f64 / last_y;
			let curve = (-0.018 * u).mul_add(u, 0.71f64.mul_add(u, v));
			let front = 1.2f64.mul_add(press as f64, curve - 16.55);
			let grain = (f64::from(ORDER[(y % 4) * 4 + x % 4]) + 0.5) / 16.0;
			let shade = ((0.214f64.mul_add(v, u) - 3.4) / 14.6).clamp(0.0, 1.0);
			pixels[y + 1][x + 1] = if (0.5 - grain).mul_add(8.0, front) < 0.0 {
				0xfffffaf2u32.to_le_bytes()
			} else if shade < 0.52 {
				mix(0xffb46e, 0xff929c, shade / 0.52)
			} else {
				mix(0xff929c, 0xff7bef, (shade - 0.52) / 0.48)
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

fn corona(out: &mut [Pixel], scale: f64, stride: usize, progress: f32) {
	let alpha = 1.0 - progress;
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
			let d = (x.hypot(y) - glow_radius) / 3.0;
			if d.abs() < 1.0 {
				let glow = if d < 0.0 {
					mix(0xff7659, 0xff852c, -d)
				} else {
					mix(0xff7659, 0xff76b9, d)
				};
				over(
					&mut out[row * stride + col],
					glow,
					alpha * (1.0 - d.abs() as f32) * (131.0 / 255.0),
				);
			}
		}
	}
	let mut dot = |x: i32, y: i32, rgb: u32| {
		for row in edge(y)..edge(y + 1) {
			for col in edge(x)..edge(x + 1) {
				over(&mut out[row * stride + col], (rgb | 0xff000000).to_le_bytes(), alpha);
			}
		}
	};
	const ORBIT: [u32; 6] = [0xf1a461, 0xed8b67, 0xed797c, 0xed7199, 0xed6ab1, 0xdf68cc];
	let radius = glow_radius.round() as i32;
	for i in 0..36 {
		if i % 9 == 0 || (i % 2 == 1 && f64::from(i) / 37.0 < t) {
			continue;
		}
		let (sin, cos) = (f64::from(i) * std::f64::consts::PI / 18.0).sin_cos();
		let d = f64::from(radius + i32::from(i % 3 == 1));
		let x = cos.mul_add(d, 0.5).floor() as i32;
		let y = sin.mul_add(d, 0.5).floor() as i32;
		let band = (f64::from(y + 5).mul_add(0.18, f64::from(x + 9)) * 5.0 / 19.0).round();
		let color = ORBIT[band.clamp(0.0, 5.0) as usize];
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
				[0xc65a32, 0xb73c62, 0xb83e8d]
			} else if step == length - 1 && t < 0.52 {
				[0xfff3d6; 3]
			} else {
				[0xffbd71, 0xff78bd, 0xff79e6]
			};
			marks(outer - step, colors);
		}
	}
}

/// Render the overlay as premultiplied BGRA rows of [`side`] pixels at `scale`.
pub(super) fn render(frame: &Frame, scale: f64, out: &mut Vec<u8>) {
	let stride = side(scale) as usize;
	out.clear();
	out.resize(stride * stride * 4, 0);
	let pixels = out.as_chunks_mut::<4>().0;
	for &progress in frame.ripples.iter().flatten() {
		corona(pixels, scale, stride, progress);
	}
	// Snap shared cell edges, not widths, so fractional DPI leaves no seams.
	// Cell (1,1) starts at the same rounded hotspot as the overlay.
	let edges: [usize; 25] =
		std::array::from_fn(|i| ((HOTSPOT - 1.0 + i as f64) * scale).round() as usize);
	let face = &FACES[(frame.press * 4.0).round() as usize];
	for (y, line) in face.iter().enumerate() {
		for (x, &color) in line.iter().enumerate() {
			if color[3] != 0 {
				for row in edges[y]..edges[y + 1] {
					let start = row * stride;
					pixels[start + edges[x]..start + edges[x + 1]].fill(color);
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
		let mut out = Vec::new();
		let mut warm = 0;
		for step in 0..=4 {
			render(&frame(step as f32 / 4.0, [None; 3]), 1.25, &mut out);
			assert_eq!(out.len(), 70 * 70 * 4);
			let tip = pixel(&out, 1.25, (0.0, 0.0));
			assert!(tip[..3].iter().all(|&c| c > 230) && tip[3] == 255, "light tip: {tip:?}");
			let rim = pixel(&out, 1.25, (-0.5, 0.0));
			assert!(rim[..3].iter().all(|&c| c < 40) && rim[3] == 255, "dark rim: {rim:?}");
			assert_eq!(pixel(&out, 1.25, (-2.0, 0.0)), [0; 4]);
			if step == 0 {
				assert_eq!(pixel(&out, 1.25, (8.5, 20.5))[3], 255, "tail at 1.25×");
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
		let mut rest = Vec::new();
		let mut pressed = Vec::new();
		render(&frame(0.0, [None; 3]), 1.0, &mut rest);
		render(&frame(1.0, [Some(0.0), None, None]), 1.0, &mut pressed);
		let tail = (8.5, 20.5);
		assert_eq!(pixel(&rest, 1.0, tail)[3], 255);
		assert_eq!(pixel(&pressed, 1.0, tail)[3], 0, "tail pulled in while pressed");
		// A fresh ripple sits at its starting radius left of the tip.
		assert!(pixel(&pressed, 1.0, (-4.0, 0.0))[3] > 100);
		assert_eq!(pixel(&rest, 1.0, (-4.0, 0.0))[3], 0);
	}

	#[test]
	fn fading_tick_caps_have_the_same_coverage_as_the_middle() {
		let mut out = Vec::new();
		render(&frame(1.0, [Some(0.5), None, None]), 1.0, &mut out);
		// Half opacity over a glow of at most 0.5 × 131/255. A second
		// application of the tick would take the alpha to at least 191.
		for y in -15..=-13 {
			let alpha = pixel(&out, 1.0, (0.0, f64::from(y)))[3];
			assert!((127..=161).contains(&alpha), "tick at {y}: {alpha}");
		}
	}

	#[test]
	fn opacity_scales_premultiplied_channels() {
		let mut full = Vec::new();
		let mut half = Vec::new();
		render(&frame(0.0, [None; 3]), 1.0, &mut full);
		let mut f = frame(0.0, [None; 3]);
		f.opacity = 0.5;
		render(&f, 1.0, &mut half);
		let (a, b) = (pixel(&full, 1.0, (3.0, 9.0)), pixel(&half, 1.0, (3.0, 9.0)));
		assert_eq!(b[3], 128);
		assert!(b.iter().zip(a).all(|(h, f)| *h <= f), "{b:?} vs {a:?}");
	}
}
