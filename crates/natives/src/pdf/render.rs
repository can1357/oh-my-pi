//! PDF page rasterization backed by `hayro`, a pure-Rust renderer, so page
//! images need no `pdftoppm`, `mutool` or browser on the host.

use hayro::{
	RenderCache, RenderSettings,
	hayro_interpret::{InterpreterSettings, util::TransformExt},
	hayro_syntax::{LoadPdfError, Pdf},
	kurbo::Affine,
	render_into,
	vello_cpu::{
		Pixmap, RasterizerSettings, RenderContext, Resources, TargetInit, color::palette::css::WHITE,
	},
};
use napi::{
	Env, JsValue,
	bindgen_prelude::{JsObjectValue, Uint8Array},
};
use napi_derive::napi;

use crate::task;

/// Longest accepted output side; bounds the render surface at 8192² pixels.
const MAX_LONG_SIDE_PX: u32 = 8192;

/// One rendered PDF page.
#[napi(object)]
pub struct PdfPageImage {
	/// PNG-encoded page image on an opaque white background.
	pub png:        Uint8Array,
	/// Image width in pixels.
	pub width:      u32,
	/// Image height in pixels.
	pub height:     u32,
	/// Number of pages in the document.
	pub page_count: u32,
}

/// Why a page could not be rendered; `code` becomes the JS error's `code`.
#[derive(Debug)]
pub struct RenderError {
	code:    &'static str,
	message: String,
}

/// The requested page does not exist in the document.
const ERR_PDF_PAGE_RANGE: &str = "ERR_PDF_PAGE_RANGE";
/// The file could not be read, parsed or decrypted.
const ERR_PDF_LOAD: &str = "ERR_PDF_LOAD";
/// The page loaded but could not be rendered or encoded.
const ERR_PDF_RENDER: &str = "ERR_PDF_RENDER";

impl RenderError {
	fn new(code: &'static str, message: impl Into<String>) -> Self {
		Self { code, message: message.into() }
	}
}

fn reject(env: Env, error: RenderError) -> napi::Error {
	let built: napi::Result<napi::Error> = (|| {
		let mut object = env.create_error(napi::Error::from_reason(error.message.as_str()))?;
		object.set_named_property("code", error.code)?;
		Ok(napi::Error::from(object.to_unknown()))
	})();
	built.unwrap_or_else(|_| napi::Error::from_reason(error.message))
}

fn canceled(_env: Env, _reason: task::AbortReason) -> napi::Error {
	napi::Error::from_reason("PDF page rendering was canceled")
}

/// [`task::MappedPromise`] rejecting with a coded [`RenderError`]; named
/// `Promise` so the generated typings read `Promise<PdfPageImage>`.
type Promise<T> = task::MappedPromise<T, RenderError>;

/// Render one page of the PDF at `path` to a PNG whose longer side is
/// `long_side_px` pixels, keeping the page's aspect ratio and rotation.
///
/// `page` is one-indexed. Rejections carry a `code`: `ERR_PDF_PAGE_RANGE`
/// when the page is past the end of the document (the message names the page
/// count), `ERR_PDF_LOAD` when the file cannot be read, parsed or decrypted,
/// and `ERR_PDF_RENDER` when the page cannot be rendered or encoded.
#[napi(js_name = "renderPdfPage")]
pub fn render_pdf_page(path: String, page: u32, long_side_px: u32) -> Promise<PdfPageImage> {
	task::blocking_mapped("pdf.render_page", (), reject, canceled, move |_| {
		let data = std::fs::read(&path)
			.map_err(|error| RenderError::new(ERR_PDF_LOAD, format!("Cannot read {path}: {error}")))?;
		render_page(data, page, long_side_px)
	})
}

fn render_page(data: Vec<u8>, page: u32, long_side_px: u32) -> Result<PdfPageImage, RenderError> {
	if !(1..=MAX_LONG_SIDE_PX).contains(&long_side_px) {
		return Err(RenderError::new(
			ERR_PDF_RENDER,
			format!("PDF page long side must be between 1 and {MAX_LONG_SIDE_PX} pixels"),
		));
	}
	let pdf = Pdf::new(data).map_err(|error| {
		RenderError::new(ERR_PDF_LOAD, match error {
			LoadPdfError::Decryption(_) => "Cannot decrypt the PDF",
			LoadPdfError::Invalid => "Cannot parse the PDF",
		})
	})?;
	let pages = pdf.pages();
	let page_count = u32::try_from(pages.len()).unwrap_or(u32::MAX);
	let Some(target) = page
		.checked_sub(1)
		.and_then(|index| pages.get(index as usize))
	else {
		return Err(RenderError::new(
			ERR_PDF_PAGE_RANGE,
			format!(
				"PDF page {page} is out of range: the document has {page_count} page{}",
				if page_count == 1 { "" } else { "s" }
			),
		));
	};

	let (page_width, page_height) = target.render_dimensions();
	let long_side = page_width.max(page_height);
	if !(page_width > 0.0 && page_height > 0.0 && long_side.is_finite()) {
		return Err(RenderError::new(
			ERR_PDF_RENDER,
			format!("PDF page {page} has no drawable area"),
		));
	}
	let scale = long_side_px as f32 / long_side;
	// `long_side_px` ≤ 8192 keeps both sides within u16.
	let width = ((page_width * scale).round() as u16).max(1);
	let height = ((page_height * scale).round() as u16).max(1);

	let mut ctx = RenderContext::new(width, height);
	let transform = Affine::scale_non_uniform(
		f64::from(width) / f64::from(page_width),
		f64::from(height) / f64::from(page_height),
	) * target.initial_transform(true).to_kurbo();
	render_into(
		target,
		&RenderCache::new(),
		&InterpreterSettings::default(),
		&RenderSettings::default(),
		&mut ctx,
		transform,
	);
	ctx.flush();
	let mut pixmap = Pixmap::new(width, height);
	ctx.render_with(&mut pixmap, &mut Resources::default(), RasterizerSettings {
		target_init: TargetInit::Clear(WHITE),
		..Default::default()
	});
	let png = pixmap.into_png().map_err(|error| {
		RenderError::new(ERR_PDF_RENDER, format!("Cannot encode PDF page {page} as PNG: {error}"))
	})?;
	Ok(PdfPageImage {
		png: Uint8Array::from(png),
		width: u32::from(width),
		height: u32::from(height),
		page_count,
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::pdf::tests::pdf_fixture;

	fn decode(png: &[u8]) -> image::RgbaImage {
		image::load_from_memory_with_format(png, image::ImageFormat::Png)
			.expect("renderer should emit a valid PNG")
			.to_rgba8()
	}

	#[test]
	fn renders_requested_page_at_long_side_with_its_content() {
		// Page 2 is a black square covering the middle half of each side; page 1
		// is blank.
		let pdf = pdf_fixture(&["", "0 g 153 198 306 396 re f"], None);

		let rendered = render_page(pdf, 2, 874).expect("page 2 should render");

		assert_eq!(rendered.page_count, 2);
		assert_eq!((rendered.width, rendered.height), (675, 874));
		let image = decode(&rendered.png);
		assert_eq!(image.dimensions(), (675, 874));
		let dark = image.pixels().filter(|pixel| pixel.0[0] < 16).count();
		let fraction = dark as f64 / f64::from(675 * 874);
		assert!((fraction - 0.25).abs() < 0.01, "dark fraction {fraction}");
		assert_eq!(image.get_pixel(5, 5).0, [255, 255, 255, 255], "paper should be opaque white");
	}

	#[test]
	fn renders_standard_font_text() {
		let pdf = pdf_fixture(&["BT /F1 72 Tf 72 360 Td (Hello) Tj ET"], None);

		let image = decode(
			&render_page(pdf, 1, 874)
				.expect("text page should render")
				.png,
		);

		assert!(image.pixels().any(|pixel| pixel.0[0] < 64), "text should paint dark pixels");
	}

	#[test]
	fn rejects_pages_past_the_end_with_the_page_count() {
		let pdf = pdf_fixture(&["", ""], None);

		for page in [0, 3] {
			let error = render_page(pdf.clone(), page, 874)
				.err()
				.expect("out-of-range page should fail");
			assert_eq!(error.code, ERR_PDF_PAGE_RANGE);
			assert!(error.message.contains("has 2 pages"), "{}", error.message);
		}
	}

	#[test]
	fn rejects_unparsable_input_as_a_load_error() {
		let error = render_page(b"not a PDF".to_vec(), 1, 874)
			.err()
			.expect("garbage should fail");

		assert_eq!(error.code, ERR_PDF_LOAD);
	}
}
