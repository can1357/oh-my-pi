//! Exports the cursor's art for the renderers that cannot run this crate: the
//! Chrome relay's page overlay and the host's agent-color matching. The
//! generated files are checked against this export by this module's tests,
//! so the palettes, sheets and trail tables have one source.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::{Value, json};

use super::{
	Appearance,
	drag::{self, EDGE, GRIP_CLOSE, LIFE, PITCH, REACH, SLOP, Tones},
	motion::PRESS_OUT,
	palette::{self, COUNT},
	sprite::{self, ARROW_STRIDE, HIGHLIGHT, INK, OUTLINE_RGB, PAPER_RGB, RING_CELL, RING_FRAMES},
};

/// The agent cursor's art, one JSON document per generated file.
#[napi(object)]
pub struct AgentCursorArt {
	/// The page overlay's sheets, ramps and constants:
	/// `packages/browser-relay/extension/overlay/cursor-art.generated.json`.
	pub relay:    String,
	/// Scripted drags and the comet each shows, for the relay's trail port:
	/// `packages/browser-relay/test/fixtures/cursor-trail.generated.json`.
	pub trail:    String,
	/// Each palette's three stops, for matching subagents to theme colors:
	/// `packages/coding-agent/src/tools/cursor-palettes.generated.json`.
	pub palettes: String,
}

/// A sheet as a base64 PNG: indexed, with every color's alpha, when it has at
/// most 256 colors (the arrow and ring sheets do), else RGBA. Both are
/// lossless; indexed keeps the relay's bundle small.
fn png((width, height, rgba): (u32, u32, Vec<u8>)) -> Result<String> {
	let mut colors: Vec<[u8; 4]> = Vec::new();
	let mut indices = Vec::with_capacity(rgba.len() / 4);
	for pixel in rgba.as_chunks::<4>().0 {
		let index = colors.iter().position(|c| c == pixel).unwrap_or_else(|| {
			colors.push(*pixel);
			colors.len() - 1
		});
		indices.push(index);
	}
	let mut out = Vec::new();
	let mut encoder = png::Encoder::new(&mut out, width, height);
	encoder.set_depth(png::BitDepth::Eight);
	encoder.set_compression(png::Compression::High);
	let indexed = colors.len() <= 256;
	if indexed {
		encoder.set_color(png::ColorType::Indexed);
		encoder.set_palette(
			colors
				.iter()
				.flat_map(|c| [c[0], c[1], c[2]])
				.collect::<Vec<_>>(),
		);
		encoder.set_trns(colors.iter().map(|c| c[3]).collect::<Vec<_>>());
	} else {
		encoder.set_color(png::ColorType::Rgba);
	}
	let fail = |err: png::EncodingError| Error::from_reason(format!("cursor art PNG: {err}"));
	let mut writer = encoder.write_header().map_err(fail)?;
	if indexed {
		writer
			.write_image_data(&indices.iter().map(|&i| i as u8).collect::<Vec<_>>())
			.map_err(fail)?;
	} else {
		writer.write_image_data(&rgba).map_err(fail)?;
	}
	writer.finish().map_err(fail)?;
	Ok(STANDARD.encode(out))
}

const fn ms(d: std::time::Duration) -> u64 {
	d.as_millis() as u64
}

fn relay() -> Result<Value> {
	let mut palettes = Vec::with_capacity(COUNT);
	for index in 0..COUNT as u8 {
		let tones = Tones::new(palette::palette(index));
		palettes.push(json!({
			"arrow": {
				"light": png(sprite::arrow_sheet(Appearance { dark: false, palette: index }))?,
				"dark": png(sprite::arrow_sheet(Appearance { dark: true, palette: index }))?,
			},
			"ring": png(sprite::ring_sheet(index))?,
			"hot": tones.hot.0,
			"mid": tones.mid.0,
			"deep": tones.deep.0,
			"cool": tones.cool.0,
		}));
	}
	let grip: Vec<Value> = (0..5)
		.map(|press| {
			json!(
				drag::grip(press)
					.iter()
					.map(|p| json!([p.x, p.y, p.close, p.grain, p.shade]))
					.collect::<Vec<_>>()
			)
		})
		.collect();
	Ok(json!({
		"paper": PAPER_RGB,
		"outline": OUTLINE_RGB,
		"ink": INK,
		"highlight": HIGHLIGHT,
		"grain": sprite::grain_tile(),
		"arrowStride": ARROW_STRIDE,
		"ringCell": RING_CELL,
		"ringFrames": RING_FRAMES,
		"reach": REACH,
		"slop": SLOP,
		"pitch": PITCH,
		"edge": EDGE,
		"lifeMs": ms(LIFE),
		"gripCloseMs": ms(GRIP_CLOSE),
		"releaseMs": ms(PRESS_OUT),
		"grip": grip,
		"palettes": palettes,
	}))
}

/// The agent cursor's art for the generated files. Written by
/// `bun run gen:cursor-art`.
#[napi]
pub fn agent_cursor_art() -> Result<AgentCursorArt> {
	let text = |value: &Value| {
		serde_json::to_string(value).map_err(|err| Error::from_reason(err.to_string()))
	};
	let stops: Vec<[u32; 3]> = (0..COUNT as u8)
		.map(|i| palette::palette(i).stops)
		.collect();
	Ok(AgentCursorArt {
		relay:    text(&relay()?)?,
		trail:    text(&drag::comet_fixture())?,
		palettes: text(&json!(stops))?,
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::desktop::cursor::{
		drag::Marks,
		motion::Frame,
		sprite::{HOTSPOT, Sprite},
	};

	const SHEETS: [&str; 3] = ["/arrow/light", "/arrow/dark", "/ring"];

	/// The committed relay art, trail fixture and palettes, as the generator
	/// wrote them. build.rs names them for cargo (`bun run test:rs`); Bazel
	/// keeps `packages/` out of its sandbox, so there this is `None`.
	fn committed() -> Option<[String; 3]> {
		let read = |path: &str| std::fs::read_to_string(path).unwrap();
		Some([
			read(option_env!("OMP_CURSOR_ART_RELAY_JSON")?),
			read(option_env!("OMP_CURSOR_ART_TRAIL_JSON")?),
			read(option_env!("OMP_CURSOR_ART_PALETTES_JSON")?),
		])
	}

	fn decode(sheet: &Value) -> (usize, Vec<u8>) {
		let bytes = STANDARD.decode(sheet.as_str().unwrap()).unwrap();
		let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
		decoder.set_transformations(png::Transformations::EXPAND);
		let mut reader = decoder.read_info().unwrap();
		let mut rgba = vec![0; reader.output_buffer_size().unwrap()];
		let info = reader.next_frame(&mut rgba).unwrap();
		(info.width as usize, rgba)
	}

	#[test]
	fn the_generated_files_hold_what_the_renderer_exports() {
		const STALE: &str = "stale generated cursor art: run `bun run gen:cursor-art`";
		let Some([relay, trail, palettes]) = committed() else {
			return;
		};
		let art = agent_cursor_art().unwrap();
		let parse = |text: &str| serde_json::from_str::<Value>(text).unwrap();
		assert_eq!(parse(&art.trail), parse(&trail), "{STALE}");
		assert_eq!(parse(&art.palettes), parse(&palettes), "{STALE}");
		// Sheets compare by pixels: another PNG encoder may write other bytes.
		let (mut fresh, mut committed) = (parse(&art.relay), parse(&relay));
		for index in 0..COUNT {
			for sheet in SHEETS {
				let at = format!("/palettes/{index}{sheet}");
				let (fresh, committed) =
					(fresh.pointer_mut(&at).unwrap().take(), committed.pointer_mut(&at).unwrap().take());
				assert_eq!(decode(&fresh), decode(&committed), "{STALE}: {at}");
			}
		}
		assert_eq!(fresh, committed, "{STALE}");
	}

	/// The desktop's premultiplied BGRA pixel and the relay's straight RGBA
	/// one show the same color, give or take the unpremultiply rounding.
	fn same(desktop: &[u8], relay: &[u8]) -> bool {
		let a = u32::from(relay[3]);
		let premultiplied = [2, 1, 0].map(|i| (u32::from(relay[i]) * a + 127) / 255);
		desktop[3] == relay[3]
			&& (0..3).all(|i| premultiplied[i].abs_diff(u32::from(desktop[i])) <= 1)
	}

	#[test]
	fn the_relay_sheets_show_what_the_desktop_overlay_draws() {
		let relay = relay().unwrap();
		let side = sprite::side(1.0) as usize;
		let hotspot = HOTSPOT as usize;
		let inset = hotspot - RING_CELL / 2;
		let mut sprite = Sprite::default();
		for index in 0..COUNT as u8 {
			let sheets = &relay["palettes"][usize::from(index)];
			for (face, dark) in [("light", false), ("dark", true)] {
				let (width, arrow) = decode(&sheets["arrow"][face]);
				for press in 0..5 {
					let frame = Frame {
						x:       0.0,
						y:       0.0,
						opacity: 1.0,
						press:   press as f32 / 4.0,
						ripples: [None; 3],
					};
					sprite.render(&frame, &Marks::default(), 1.0, Appearance { dark, palette: index });
					for y in 0..24 {
						for x in 0..20 {
							let at = ((hotspot - 1 + y) * side + hotspot - 1 + x) * 4;
							let cell = ((press * ARROW_STRIDE + y) * width + x) * 4;
							assert!(
								same(&sprite.pixels[at..at + 4], &arrow[cell..cell + 4]),
								"palette {index} {face} pose {press} at {x},{y}"
							);
						}
					}
				}
			}
			// The ring left of the arrow's cell, where the face never covers it.
			// The desktop fades it as it goes; the page fades the sheet instead,
			// so later frames must cover the same pixels.
			let (width, ring) = decode(&sheets["ring"]);
			for frame in [0, RING_FRAMES / 2, RING_FRAMES - 2] {
				let progress = frame as f32 / (RING_FRAMES - 1) as f32;
				let shown = Frame {
					x:       0.0,
					y:       0.0,
					opacity: 1.0,
					press:   0.0,
					ripples: [Some(progress), None, None],
				};
				sprite.render(&shown, &Marks::default(), 1.0, Appearance {
					dark:    false,
					palette: index,
				});
				for y in 0..RING_CELL {
					for x in 0..RING_CELL / 2 - 1 {
						let desktop = &sprite.pixels[((inset + y) * side + inset + x) * 4..][..4];
						let sheet = &ring[((frame * RING_CELL + y) * width + x) * 4..][..4];
						let at = format!("palette {index} ring frame {frame} at {x},{y}");
						if frame == 0 {
							assert!(same(desktop, sheet), "{at}");
						} else {
							// Faint glow may round away on the desktop, nothing more.
							assert!(sheet[3] <= 8 || desktop[3] > 0, "{at}: missing on the desktop");
							assert!(desktop[3] == 0 || sheet[3] > 0, "{at}: missing from the sheet");
						}
					}
				}
			}
		}
	}
}
