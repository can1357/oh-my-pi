//! JavaScript bindings for Tern's SIXEL codec.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use stencil_sixel as sixel;

use crate::task;

fn sixel_error(error: sixel::Error) -> Error {
	Error::from_reason(error.to_string())
}

/// Decode one complete SIXEL control string into a PNG on the calling thread.
///
/// Raster declarations, repeats, and row advances are bounded before allocating
/// the decoded RGBA buffer.
#[napi]
pub fn decode_sixel_to_png(bytes: Uint8Array) -> Result<Uint8Array> {
	sixel::decode_to_png(bytes.as_ref())
		.map(Uint8Array::from)
		.map_err(sixel_error)
}

/// Same result as [`decode_sixel_to_png`], but the decode runs on the native
/// blocking pool instead of the JS thread.
#[napi]
pub fn decode_sixel_to_png_async(bytes: Uint8Array) -> task::Promise<Uint8Array> {
	// Reject oversized inputs before copying them off the JS heap.
	let bytes = (bytes.len() <= sixel::MAX_SIXEL_BYTES)
		.then(|| bytes.to_vec())
		.ok_or(sixel::Error::PayloadLimit);
	task::blocking("sixel.decode", (), move |_| {
		bytes
			.and_then(|bytes| sixel::decode_to_png(&bytes))
			.map(Uint8Array::from)
			.map_err(sixel_error)
	})
}

/// Encode image bytes into a SIXEL escape sequence for terminal rendering, on
/// the calling thread.
///
/// The input image is decoded and resized to the requested pixel dimensions
/// (not resampled when it already has them), then partial alpha is composited
/// against `background_rgb` (packed `0xRRGGBB`). Fully transparent pixels
/// remain transparent. Encoding uses whole 6-pixel bands: a partial last band
/// is dropped unless the entire image is shorter than one band. Prefer
/// [`encode_sixel_async`] unless the caller cannot wait: the decode, resize
/// and dither block the JS thread.
///
/// # Errors
/// Returns an error if decoding, resizing, or SIXEL encoding fails.
#[napi]
pub fn encode_sixel(
	bytes: Uint8Array,
	target_width_px: u32,
	target_height_px: u32,
	background_rgb: u32,
) -> Result<String> {
	sixel::encode(bytes.as_ref(), target_width_px, target_height_px, background_rgb)
		.map_err(sixel_error)
}

/// Same result as [`encode_sixel`], but the decode, resize and dither run on
/// the native blocking pool, so they never stall the JavaScript event loop.
///
/// # Errors
/// Rejects if decoding, resizing, or SIXEL encoding fails.
#[napi]
pub fn encode_sixel_async(
	bytes: Uint8Array,
	target_width_px: u32,
	target_height_px: u32,
	background_rgb: u32,
) -> task::Promise<String> {
	let bytes = (bytes.len() <= sixel::MAX_IMAGE_BYTES)
		.then(|| bytes.to_vec())
		.ok_or(sixel::Error::ImageLimit);
	task::blocking("sixel.encode", (), move |_| {
		bytes
			.and_then(|bytes| sixel::encode(&bytes, target_width_px, target_height_px, background_rgb))
			.map_err(sixel_error)
	})
}
