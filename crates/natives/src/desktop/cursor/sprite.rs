//! Software rendering of the cursor for overlays that take a bitmap (Windows
//! layered windows, X11 ARGB windows): a white arrow with a cyan heel and
//! click ripples, matching `CursorView` in `helper.m`.

use super::motion::Frame;

/// Overlay side and hotspot offset from its top-left corner, in points. The
/// arrow and the widest ripple both fit inside.
pub(super) const SIDE: f64 = 56.0;
pub(super) const HOTSPOT: f64 = 24.0;
/// The arrow outline, tip at the hotspot, in points.
const ARROW: [(f64, f64); 7] =
	[(0.0, 0.0), (17.0, 13.0), (10.0, 13.0), (14.5, 22.0), (9.0, 22.0), (5.5, 15.0), (0.0, 20.0)];
const RIM: f64 = 1.3;
const BODY: [f32; 3] = [252.0 / 255.0, 252.0 / 255.0, 1.0];
const KEYLINE: [f32; 3] = [17.0 / 255.0, 19.0 / 255.0, 27.0 / 255.0];
const ACCENT: [f32; 3] = [102.0 / 255.0, 221.0 / 255.0, 217.0 / 255.0];
const PRESS_SHRINK: f64 = 0.13;
const RIPPLE_RADIUS: f64 = 15.0;
const RIPPLE_FROM: f64 = 0.45;
const RIPPLE_WIDTH: f64 = 1.7;
const RIPPLE_OUTLINE: f64 = 3.5;
const RIPPLE_EDGE: [f32; 3] = [17.0 / 255.0, 18.0 / 255.0, 26.0 / 255.0];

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

fn mix(base: [f32; 3], accent: [f32; 3], amount: f32) -> [f32; 3] {
	std::array::from_fn(|i| (accent[i] - base[i]).mul_add(amount, base[i]))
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
	let press = f64::from(frame.press);
	let shrink = PRESS_SHRINK.mul_add(-press, 1.0);
	let heel_top = 3.0f64.mul_add(-press, 19.0) * shrink;
	let rings = frame.ripples.map(|progress| {
		progress.map(|t| ((1.0 - RIPPLE_FROM).mul_add(f64::from(t), RIPPLE_FROM), 1.0 - t))
	});
	let opacity = frame.opacity.clamp(0.0, 1.0);
	let half_pixel = 0.5 / scale;
	let coverage = |outside: f64| ((half_pixel - outside) * scale).clamp(0.0, 1.0) as f32;
	let margin = RIM.mul_add(shrink, half_pixel);
	let arrow_x = -margin..=17.0f64.mul_add(shrink, margin);
	let arrow_y = -margin..=22.0f64.mul_add(shrink, margin);
	let has_rings = rings.iter().any(Option::is_some);
	for row in 0..pixels {
		for column in 0..pixels {
			let point =
				((f64::from(column) + 0.5) / scale - HOTSPOT, (f64::from(row) + 0.5) / scale - HOTSPOT);
			let mut color = [0.0f32; 4];
			if has_rings {
				let radius = point.0.hypot(point.1);
				for &(size, fade) in rings.iter().flatten() {
					let distance = RIPPLE_RADIUS.mul_add(-size, radius).abs();
					let edge = coverage((RIPPLE_OUTLINE / 2.0).mul_add(-size, distance));
					if edge == 0.0 {
						continue;
					}
					let cyan = coverage((RIPPLE_WIDTH / 2.0).mul_add(-size, distance));
					// Fade both strokes as one layer.
					over(&mut color, mix(RIPPLE_EDGE, ACCENT, cyan), edge * fade);
				}
			}
			if arrow_x.contains(&point.0) && arrow_y.contains(&point.1) {
				let outside = arrow_distance(point, shrink);
				over(&mut color, KEYLINE, coverage(RIM.mul_add(-shrink, outside)));
				// Apply coverage once to avoid a white fringe on the heel.
				let fill = if point.0 >= 6.0 * shrink {
					mix(BODY, ACCENT, coverage(heel_top - point.1))
				} else {
					BODY
				};
				over(&mut color, fill, coverage(outside));
			}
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
	fn white_arrow_has_a_dark_keyline_and_a_flush_cyan_heel() {
		let mut out = Vec::new();
		render(&frame(0.0, [None; 3]), 2.0, &mut out);
		assert_eq!(out.len(), 112 * 112 * 4);
		let inside = pixel(&out, 2.0, (3.0, 9.0));
		assert!(inside.iter().all(|&c| c > 245), "white body: {inside:?}");
		let rim = pixel(&out, 2.0, (-1.0, 9.0));
		assert!(rim[..3].iter().all(|&c| c < 40) && rim[3] == 255, "dark keyline: {rim:?}");
		for x in [9.5, 13.0] {
			let [b, g, r, a] = pixel(&out, 2.0, (x, 21.5));
			assert!(b > 200 && g > 200 && r < 130 && a == 255, "cyan to the flat edge at {x}");
			assert_eq!(pixel(&out, 2.0, (x, 22.5)), rim);
		}
		assert_eq!(pixel(&out, 2.0, (-15.0, -15.0)), [0; 4]);
	}

	#[test]
	fn pressing_shrinks_the_arrow_toward_its_tip_and_ripples_ring_the_hotspot() {
		let mut rest = Vec::new();
		let mut pressed = Vec::new();
		render(&frame(0.0, [None; 3]), 1.0, &mut rest);
		render(&frame(1.0, [Some(0.5), None, None]), 1.0, &mut pressed);
		let tail = (10.5, 21.5);
		assert_eq!(pixel(&rest, 1.0, tail)[3], 255);
		assert_eq!(pixel(&pressed, 1.0, tail)[3], 0, "tail pulled in while pressed");
		let shaft = (9.5, 16.5);
		assert!(pixel(&rest, 1.0, shaft)[2] > 240);
		assert!(pixel(&pressed, 1.0, shaft)[2] < 130, "cyan rises up the shaft");
		assert_eq!(pixel(&rest, 1.0, (0.0, 0.0)), pixel(&pressed, 1.0, (0.0, 0.0)));
		// The pressed heel covers only 14% of this row at 1×.
		let [b, g, r, a] = pixel(&pressed, 1.0, (10.5, 19.5));
		assert!(r < 35 && g > 40 && b > 45 && a == 255, "cyan over the keyline, no white fringe");
		let [b, g, r, a] = pixel(&pressed, 1.0, (-10.5, 2.5));
		assert!(b > 100 && g > 100 && r < 65 && a == 128, "half-faded cyan core");
		let [b, g, r, a] = pixel(&pressed, 1.0, (-11.5, 3.5));
		assert!(b < 15 && g < 15 && r < 15 && a > 60, "dark ripple outline");
		assert_eq!(pixel(&rest, 1.0, (-10.5, 2.5))[3], 0);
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
