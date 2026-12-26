//! Safe SVG rasterization for terminal image previews.
//!
//! SVGs are parsed without loading file-backed image resources, capped to a
//! caller-provided canvas, and encoded as PNG for terminal graphics protocols.

use std::sync::{Arc, LazyLock};

use napi::{Result, bindgen_prelude::Uint8Array};
use napi_derive::napi;
use resvg::{
	tiny_skia,
	usvg::{
		self,
		fontdb::{Database, FaceInfo, Family, Query},
	},
};

use crate::task;

const MAX_RENDER_PIXELS: u64 = 16 * 1024 * 1024;

pub(crate) fn system_font_db() -> &'static Arc<Database> {
	static FONT_DB: LazyLock<Arc<Database>> = LazyLock::new(|| {
		let mut database = Database::new();
		database.load_system_fonts();
		prepare_font_db(&mut database);
		Arc::new(database)
	});
	&FONT_DB
}

fn prepare_font_db(database: &mut Database) {
	// LastResort claims entire Unicode blocks. On a single missing character
	// usvg can replace the whole run with its placeholder outlines.
	let placeholders: Vec<_> = database
		.faces()
		.filter(|face| is_last_resort(face))
		.map(|face| face.id)
		.collect();
	for id in placeholders {
		database.remove_face(id);
	}
	repoint_dangling_generic_families(database);
}

fn is_last_resort(face: &FaceInfo) -> bool {
	let is_placeholder = |name: &str| {
		let name = name.trim_start_matches('.');
		["LastResort", "Last Resort"].iter().any(|prefix| {
			name
				.get(..prefix.len())
				.is_some_and(|start| start.eq_ignore_ascii_case(prefix))
		})
	};
	is_placeholder(&face.post_script_name)
		|| face.families.iter().any(|(name, _)| is_placeholder(name))
}

/// Common families to stand in for a dangling generic, best match first.
const SERIF_FAMILIES: &[&str] =
	&["DejaVu Serif", "Noto Serif", "Liberation Serif", "FreeSerif", "Tinos", "Times New Roman"];
const SANS_FAMILIES: &[&str] =
	&["DejaVu Sans", "Noto Sans", "Liberation Sans", "FreeSans", "Arimo", "Arial"];
const MONO_FAMILIES: &[&str] =
	&["DejaVu Sans Mono", "Noto Sans Mono", "Liberation Mono", "FreeMono", "Cousine", "Courier New"];

/// Point each generic family that names no installed font at one that exists.
///
/// fontdb copies these names from the first `<prefer>` entry of fontconfig's
/// aliases, or from Windows defaults, without checking that the font is
/// installed. usvg's only last resort for a missing `font-family` is the serif
/// generic, so one dangling name drops every such `<text>` even on a system
/// with plenty of other fonts. Cursive and fantasy need no entry: they fall
/// through to serif.
fn repoint_dangling_generic_families(database: &mut Database) {
	if let Some(family) = substitute_family(database, Family::Serif, SERIF_FAMILIES, false) {
		database.set_serif_family(family);
	}
	if let Some(family) = substitute_family(database, Family::SansSerif, SANS_FAMILIES, false) {
		database.set_sans_serif_family(family);
	}
	if let Some(family) = substitute_family(database, Family::Monospace, MONO_FAMILIES, true) {
		database.set_monospace_family(family);
	}
}

fn is_installed(database: &Database, family: Family) -> bool {
	database
		.query(&Query { families: &[family], ..Query::default() })
		.is_some()
}

/// A stand-in for `generic` when the family it names is not installed: the
/// first installed `preferred` family, else the alphabetically first installed
/// family, favouring faces with the requested spacing.
fn substitute_family(
	database: &Database,
	generic: Family,
	preferred: &[&str],
	monospace: bool,
) -> Option<String> {
	if is_installed(database, generic) {
		return None;
	}
	if let Some(name) = preferred
		.iter()
		.find(|name| is_installed(database, Family::Name(name)))
	{
		return Some((*name).to_owned());
	}
	database
		.faces()
		.filter_map(|face| Some((face.monospaced != monospace, face.families.first()?.0.as_str())))
		.min()
		.map(|(_, name)| name.to_owned())
}

/// Terminal cell size in device pixels, for [`rasterize_svg`] canvases a
/// terminal shows over whole cells.
#[napi(object)]
#[derive(Clone, Copy, Debug)]
pub struct SvgCell {
	pub width_px:  u32,
	pub height_px: u32,
}

/// Rasterize SVG/SVGZ bytes into a bounded PNG without resolving local files.
///
/// The image is drawn at `scale` times the SVG's intrinsic size (default 1;
/// above 1 renders vector content crisply at display resolution), then shrunk
/// as needed to fit `max_width_px` x `max_height_px` with its aspect ratio
/// kept. Conversion runs on the native blocking pool so parsing and rendering
/// do not stall the JavaScript event loop.
///
/// With `cell`, the limits round down to whole cells and the canvas pads with
/// transparency, right and bottom, to whole cells: a terminal placing the PNG
/// over `width / cell.width_px` columns and `height / cell.height_px` rows
/// shows it 1:1 instead of resampling it.
///
/// # Errors
/// Returns an error for invalid SVG data, zero/oversized limits, a zero cell
/// size, a scale that is not finite and positive, allocation failure, or PNG
/// encoding failure.
#[napi(js_name = "rasterizeSvg")]
pub fn rasterize_svg(
	input: Uint8Array,
	max_width_px: u32,
	max_height_px: u32,
	scale: Option<f64>,
	cell: Option<SvgCell>,
) -> task::Promise<Uint8Array> {
	let input = input.to_vec();
	task::blocking("svg.rasterize", (), move |_| {
		rasterize_svg_sync(&input, max_width_px, max_height_px, scale.unwrap_or(1.0), cell)
			.map(Uint8Array::from)
	})
}

fn rasterize_svg_sync(
	input: &[u8],
	max_width_px: u32,
	max_height_px: u32,
	scale: f64,
	cell: Option<SvgCell>,
) -> Result<Vec<u8>> {
	if max_width_px == 0 || max_height_px == 0 {
		return Err(napi::Error::from_reason("SVG render limits must be greater than zero"));
	}
	if !scale.is_finite() || scale <= 0.0 {
		return Err(napi::Error::from_reason("SVG render scale must be finite and positive"));
	}
	let (max_width_px, max_height_px) = match cell {
		Some(cell) if cell.width_px == 0 || cell.height_px == 0 => {
			return Err(napi::Error::from_reason("SVG cell size must be greater than zero"));
		},
		Some(cell) => (
			(max_width_px / cell.width_px).max(1) * cell.width_px,
			(max_height_px / cell.height_px).max(1) * cell.height_px,
		),
		None => (max_width_px, max_height_px),
	};
	if u64::from(max_width_px) * u64::from(max_height_px) > MAX_RENDER_PIXELS {
		return Err(napi::Error::from_reason(format!(
			"SVG render limits exceed the {MAX_RENDER_PIXELS}-pixel safety cap"
		)));
	}

	let mut options =
		usvg::Options { fontdb: Arc::clone(system_font_db()), ..usvg::Options::default() };
	// Repository-controlled SVGs must not read arbitrary host files through an
	// <image href="…"> reference. Embedded data URLs retain the default
	// resolver.
	options.image_href_resolver.resolve_string = Box::new(|_, _| None);
	let tree = usvg::Tree::from_data(input, &options)
		.map_err(|error| napi::Error::from_reason(format!("Failed to parse SVG: {error}")))?;
	let source = tree.size();
	let fit = (max_width_px as f32 / source.width())
		.min(max_height_px as f32 / source.height())
		.min(scale as f32);
	let mut width = (source.width() * fit).ceil().max(1.0) as u32;
	let mut height = (source.height() * fit).ceil().max(1.0) as u32;
	if let Some(cell) = cell {
		// The limits are whole cells, so padding stays within them; the clamp
		// only absorbs a float-rounded extra pixel.
		width = width.next_multiple_of(cell.width_px).min(max_width_px);
		height = height.next_multiple_of(cell.height_px).min(max_height_px);
	}
	let mut pixmap = tiny_skia::Pixmap::new(width, height)
		.ok_or_else(|| napi::Error::from_reason("Failed to allocate SVG render surface"))?;
	resvg::render(&tree, tiny_skia::Transform::from_scale(fit, fit), &mut pixmap.as_mut());
	pixmap
		.encode_png()
		.map_err(|error| napi::Error::from_reason(format!("Failed to encode SVG preview: {error}")))
}

#[cfg(test)]
mod tests {
	use resvg::usvg::fontdb::{ID, Language, Source, Stretch, Style, Weight};

	use super::*;

	fn face(name: &str, monospaced: bool) -> FaceInfo {
		FaceInfo {
			id: ID::dummy(),
			source: Source::Binary(Arc::new(Vec::<u8>::new())),
			index: 0,
			families: vec![(name.to_owned(), Language::English_UnitedStates)],
			post_script_name: name.to_owned(),
			style: Style::Normal,
			weight: Weight::NORMAL,
			stretch: Stretch::Normal,
			monospaced,
		}
	}

	#[test]
	fn text_survives_a_generic_family_naming_a_missing_font() {
		// `serif`, not usvg's default family: hosts with Times New Roman
		// installed would otherwise render the text without any generic.
		let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><text y="15" font-family="serif">label</text></svg>"#;
		// A text node can survive parsing and still paint nothing; the
		// consumer sees the rendered PNG, so count the pixels it inks.
		let draws_text = |database: Database| {
			let options = usvg::Options { fontdb: Arc::new(database), ..usvg::Options::default() };
			let tree = usvg::Tree::from_data(svg, &options).expect("SVG should parse");
			let mut pixmap = tiny_skia::Pixmap::new(80, 20).expect("pixmap should allocate");
			resvg::render(&tree, tiny_skia::Transform::identity(), &mut pixmap.as_mut());
			pixmap.pixels().iter().any(|pixel| pixel.alpha() > 0)
		};
		let mut database = system_font_db().as_ref().clone();
		if database.faces().next().is_none() {
			return; // Headless machines may have no installed outlines.
		}
		database.set_serif_family("Not Installed");
		assert!(!draws_text(database.clone()), "usvg drops text whose fallback font is missing");

		repoint_dangling_generic_families(&mut database);
		assert!(draws_text(database));
	}

	#[test]
	fn repoints_only_dangling_generics_to_the_closest_installed_family() {
		let mut database = Database::new();
		for (name, monospaced) in
			[("Aardvark", false), ("Courier Prime", true), ("DejaVu Serif", false)]
		{
			database.push_face_info(face(name, monospaced));
		}
		database.set_serif_family("Not Installed");
		database.set_sans_serif_family("Aardvark");
		database.set_monospace_family("Not Installed Mono");

		repoint_dangling_generic_families(&mut database);

		// A known family beats the alphabetically first installed one.
		assert_eq!(database.family_name(&Family::Serif), "DejaVu Serif");
		// A generic that already resolves is left alone.
		assert_eq!(database.family_name(&Family::SansSerif), "Aardvark");
		// With no known family installed, spacing picks the substitute.
		assert_eq!(database.family_name(&Family::Monospace), "Courier Prime");
	}

	#[test]
	fn subscript_fallback_paints_both_glyphs_without_last_resort() {
		// The primary face has only A. LastResort offers a box for both
		// characters before the real fallback offers a small dot for ₕ.
		let mut database = Database::new();
		let mut add = |name, glyphs: &[(char, u32)]| {
			let mut info = face(name, false);
			info.source = Source::Binary(Arc::new(crate::snapcompact::tests::glyph_font(glyphs)));
			database.push_face_info(info);
		};
		add("Primary", &[('A', 2)]);
		add(".LastResort", &[('A', 2), ('ₕ', 2)]);
		add("Fallback", &[('ₕ', 1)]);
		prepare_font_db(&mut database);

		let options = usvg::Options { fontdb: Arc::new(database), ..usvg::Options::default() };
		let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="20"><text y="16" font-family="Primary" font-size="20">Aₕ</text></svg>"#;
		let tree = usvg::Tree::from_str(svg, &options).unwrap();
		let mut pixmap = tiny_skia::Pixmap::new(24, 20).unwrap();
		resvg::render(&tree, tiny_skia::Transform::identity(), &mut pixmap.as_mut());
		// At 20px the fixture advances 12px per glyph.
		let mut ink = [0, 0];
		for (i, pixel) in pixmap.pixels().iter().enumerate() {
			if pixel.alpha() > 0 {
				ink[i % 24 / 12] += 1;
			}
		}
		assert!(ink[0] > 100 && (1..=16).contains(&ink[1]), "expected a box and a dot, got {ink:?}");
	}

	#[test]
	fn rasterizes_svg_at_intrinsic_size() {
		let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="12" height="7"><rect width="12" height="7" fill="red"/></svg>"#;
		let png = rasterize_svg_sync(svg, 100, 100, 1.0, None).expect("SVG should rasterize");
		let image = image::load_from_memory(&png).expect("result should be PNG");
		assert_eq!((image.width(), image.height()), (12, 7));
	}

	#[test]
	fn scales_past_intrinsic_size_within_limits() {
		let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 10"><rect width="40" height="10"/></svg>"#;
		let scaled = rasterize_svg_sync(svg, 1000, 1000, 2.5, None).expect("SVG should rasterize");
		let image = image::load_from_memory(&scaled).expect("result should be PNG");
		assert_eq!((image.width(), image.height()), (100, 25));
		// The limits still win over the requested scale, aspect ratio kept.
		let capped = rasterize_svg_sync(svg, 60, 1000, 2.5, None).expect("SVG should rasterize");
		let image = image::load_from_memory(&capped).expect("result should be PNG");
		assert_eq!((image.width(), image.height()), (60, 15));
	}

	#[test]
	fn pads_canvas_to_whole_cells() {
		let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 10"><rect width="40" height="10"/></svg>"#;
		let cell = SvgCell { width_px: 8, height_px: 18 };
		// A 100x25 drawing pads to 13x2 cells, transparent past the drawing.
		let png = rasterize_svg_sync(svg, 1000, 1000, 2.5, Some(cell)).expect("SVG should rasterize");
		let image = image::load_from_memory(&png)
			.expect("result should be PNG")
			.to_rgba8();
		assert_eq!(image.dimensions(), (104, 36));
		assert_eq!(image.get_pixel(99, 24)[3], 255);
		assert_eq!(image.get_pixel(100, 0)[3], 0);
		assert_eq!(image.get_pixel(0, 25)[3], 0);
		// The limits round down to whole cells: 60px holds 7 cells, so the
		// drawing shrinks to 56x14 rather than overflowing into an eighth.
		let capped =
			rasterize_svg_sync(svg, 60, 1000, 2.5, Some(cell)).expect("SVG should rasterize");
		let image = image::load_from_memory(&capped).expect("result should be PNG");
		assert_eq!((image.width(), image.height()), (56, 18));
	}

	#[test]
	fn rejects_unbounded_render_surface() {
		let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#;
		let error =
			rasterize_svg_sync(svg, 8192, 8192, 1.0, None).expect_err("oversized canvas should fail");
		assert!(error.reason.contains("safety cap"));
	}
}
