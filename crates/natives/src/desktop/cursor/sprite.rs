//! Software rendering of the cursor for overlays that take a bitmap (Windows
//! layered windows, X11 ARGB windows): an accent arrow with a white rim and
//! click ripples, antialiased from signed distances.

use super::motion::Frame;

/// Overlay side and hotspot offset from its top-left corner, in points. The
/// arrow and the widest ripple both fit inside.
pub(super) const SIDE: f64 = 56.0;
pub(super) const HOTSPOT: f64 = 24.0;
/// The arrow outline, tip at the hotspot, in points.
const ARROW: [(f64, f64); 7] =
	[(0.0, 0.0), (0.0, 19.2), (4.3, 15.1), (7.7, 22.8), (11.0, 21.4), (7.8, 13.9), (13.7, 13.9)];
const RIM: f64 = 1.6;
/// Accent (straight RGB) of the agent's arrow and ripples.
pub(super) const ACCENT: [f32; 3] = [0.23, 0.51, 0.96];
const PRESS_SHRINK: f64 = 0.2;
const RIPPLE_FROM: f64 = 5.0;
const RIPPLE_GROWTH: f64 = 17.0;
const RIPPLE_WIDTH: f64 = 2.2;

/// Overlay side in device pixels at `scale` (pixels per point).
pub(super) fn side(scale: f64) -> u32 {
	(SIDE * scale).round().max(1.0) as u32
}

/// Signed distance in points from `point` to the arrow (negative inside).
fn arrow_distance(point: (f64, f64), shrink: f64) -> f64 {
	let mut distance = f64::INFINITY;
	let mut inside = false;
	let previous = ARROW.iter().cycle().skip(ARROW.len() - 1);
	for (&(from_x, from_y), &(to_x, to_y)) in previous.zip(&ARROW) {
		let (ax, ay) = (from_x * shrink, from_y * shrink);
		let (ex, ey) = (to_x.mul_add(shrink, -ax), to_y.mul_add(shrink, -ay));
		let (dx, dy) = (point.0 - ax, point.1 - ay);
		let along = (dx.mul_add(ex, dy * ey) / ex.mul_add(ex, ey * ey)).clamp(0.0, 1.0);
		distance = distance.min(ex.mul_add(-along, dx).hypot(ey.mul_add(-along, dy)));
		// Even-odd crossing of a ray toward +x.
		if (ay > point.1) != (ay + ey > point.1) && point.0 < dy.mul_add(ex / ey, ax) {
			inside = !inside;
		}
	}
	if inside { -distance } else { distance }
}

/// Premultiplied source-over of a straight color with coverage `alpha`.
fn over(dst: &mut [f32; 4], rgb: [f32; 3], alpha: f32) {
	if alpha <= 0.0 {
		return;
	}
	let keep = 1.0 - alpha;
	for (channel, color) in dst.iter_mut().zip(rgb) {
		*channel = color.mul_add(alpha, *channel * keep);
	}
	dst[3] = dst[3].mul_add(keep, alpha);
}

/// Render `frame` (its press, ripples and opacity; not its position) into
/// `out` as premultiplied BGRA rows of [`side`] pixels at `scale`.
pub(super) fn render(frame: &Frame, scale: f64, out: &mut Vec<u8>) {
	let pixels = side(scale);
	out.clear();
	out.reserve(pixels as usize * pixels as usize * 4);
	let shrink = PRESS_SHRINK.mul_add(-f64::from(frame.press), 1.0);
	let opacity = frame.opacity.clamp(0.0, 1.0);
	let half_pixel = 0.5 / scale;
	for row in 0..pixels {
		for column in 0..pixels {
			let point =
				((f64::from(column) + 0.5) / scale - HOTSPOT, (f64::from(row) + 0.5) / scale - HOTSPOT);
			let mut color = [0.0f32; 4];
			let radius = point.0.hypot(point.1);
			for progress in frame.ripples.iter().flatten() {
				let grown = f64::from(*progress);
				let width = RIPPLE_WIDTH * 0.5f64.mul_add(-grown, 1.0);
				let off_ring = (radius - RIPPLE_GROWTH.mul_add(grown, RIPPLE_FROM)).abs() - width / 2.0;
				let coverage = ((half_pixel - off_ring) * scale).clamp(0.0, 1.0) as f32;
				over(&mut color, ACCENT, coverage * 0.85 * (1.0 - *progress));
			}
			let outside = arrow_distance(point, shrink);
			let rim = ((half_pixel - (outside - RIM)) * scale).clamp(0.0, 1.0) as f32;
			over(&mut color, [1.0, 1.0, 1.0], rim);
			let fill = ((half_pixel - outside) * scale).clamp(0.0, 1.0) as f32;
			over(&mut color, ACCENT, fill);
			let [red, green, blue, alpha] =
				color.map(|channel| (channel * opacity).mul_add(255.0, 0.5) as u8);
			out.extend_from_slice(&[blue, green, red, alpha]);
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
	fn arrow_is_accent_inside_white_on_the_rim_and_clear_elsewhere() {
		let mut out = Vec::new();
		render(&frame(0.0, [None; 3]), 2.0, &mut out);
		assert_eq!(out.len(), 112 * 112 * 4);
		let inside = pixel(&out, 2.0, (3.0, 9.0));
		assert_eq!(inside[3], 255);
		assert!(inside[0] > inside[2], "accent is blue: {inside:?}");
		let rim = pixel(&out, 2.0, (-1.0, 9.0));
		assert!(rim[..3].iter().all(|&c| c > 200) && rim[3] > 200, "white rim: {rim:?}");
		assert_eq!(pixel(&out, 2.0, (-15.0, -15.0)), [0; 4]);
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
		assert!(pixel(&pressed, 1.0, (-RIPPLE_FROM, 0.0))[3] > 100);
		assert_eq!(pixel(&rest, 1.0, (-RIPPLE_FROM, 0.0))[3], 0);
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
