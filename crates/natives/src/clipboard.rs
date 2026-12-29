//! Native clipboard bindings.
//!
//! Selection ownership, format negotiation and bitmap decoding live in
//! `stencil-clipboard`; only data conversion and scheduling belong at the
//! JavaScript boundary. Windows pictures are the exception: see the `win32`
//! module.

use napi::{JsString, bindgen_prelude::*};
use napi_derive::napi;
use stencil_clipboard::PictureAs;

use crate::{js, task};

/// Picture reads that accept a bitmap offered together with files.
///
/// Win+Shift+S puts the screenshot's bitmap and its temporary file on the
/// clipboard. `stencil_clipboard::image` reports no picture whenever files
/// (`CF_HDROP`) are offered, and the temporary file may already be gone.
#[cfg(any(windows, test))]
mod win32 {
	use std::io;

	use stencil_image::{Format, Limits};

	const CF_BITMAP: u32 = 2;
	const CF_DIB: u32 = 8;
	const CF_DIBV5: u32 = 17;

	const MAX_BYTES: usize = 512 << 20;
	const LIMITS: Limits = Limits { pixels: (MAX_BYTES / 4) as u64, ..Limits::NONE };

	/// Serializes every clipboard operation in this process: overlapping reads
	/// on two threads corrupt the text. `stencil-clipboard` has its own lock,
	/// but opening the clipboard directly bypasses it.
	#[cfg(windows)]
	pub static ACCESS: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

	/// Reads the clipboard picture as PNG. The caller holds [`ACCESS`].
	#[cfg(windows)]
	pub fn image_png() -> io::Result<Option<Vec<u8>>> {
		use stencil_clipboard::windows::{FORMATS, Open};

		let open = Open::read()?;
		let offered: Vec<u32> = open.formats().collect();
		first_picture(&offered, FORMATS.png, |format| {
			open.bytes(format, |bytes| to_png(format, bytes))?
		})
	}

	/// Converts the first readable picture in `offered`, preferring the
	/// registered `png` format (zero if unregistered) to packed DIBs.
	///
	/// # Errors
	/// Fails if pictures are offered but none can be read, so the caller can
	/// try another API. Offering no picture is `None`.
	fn first_picture(
		offered: &[u32],
		png: u32,
		mut read: impl FnMut(u32) -> io::Result<Vec<u8>>,
	) -> io::Result<Option<Vec<u8>>> {
		let mut failure = None;
		for format in [png, CF_DIBV5, CF_DIB] {
			if format != 0 && offered.contains(&format) {
				match read(format) {
					Ok(picture) => return Ok(Some(picture)),
					Err(error) => failure = Some(error),
				}
			}
		}
		// Windows normally synthesizes a DIB from CF_BITMAP.
		if failure.is_none() && offered.contains(&CF_BITMAP) {
			failure = Some(io::Error::new(io::ErrorKind::InvalidData, "unreadable clipboard bitmap"));
		}
		failure.map_or(Ok(None), Err)
	}

	/// Validates PNG data, or converts a packed DIB to PNG.
	fn to_png(format: u32, bytes: &[u8]) -> io::Result<Vec<u8>> {
		if bytes.len() > MAX_BYTES {
			return Err(io::Error::new(io::ErrorKind::InvalidData, "oversized clipboard image"));
		}
		if !matches!(format, CF_DIB | CF_DIBV5) {
			stencil_image::decode(Format::Png, bytes, LIMITS).map_err(io::Error::other)?;
			return Ok(bytes.to_vec());
		}
		let bitmap = stencil_image::decode_dib(bytes, LIMITS).map_err(io::Error::other)?;
		let mut png = Vec::new();
		stencil_image::encode_png(bitmap.width, bitmap.height, &bitmap.pixels, &mut png)?;
		Ok(png)
	}

	#[cfg(test)]
	mod tests {
		use super::*;

		const CF_HDROP: u32 = 15;
		const PNG: u32 = 0xc0de;

		/// A 1x1 32-bit `BI_RGB` DIB holding one red pixel.
		fn red_dib() -> Vec<u8> {
			let mut dib = Vec::new();
			for field in [40u32, 1, 1, 1 | (32 << 16), 0, 4, 0, 0, 0, 0] {
				dib.extend_from_slice(&field.to_le_bytes());
			}
			dib.extend_from_slice(&[0, 0, 0xff, 0]);
			dib
		}

		fn read(offered: &[u32]) -> io::Result<Option<Vec<u8>>> {
			first_picture(offered, PNG, |format| match format {
				CF_DIB => to_png(format, &red_dib()),
				_ => to_png(format, b"damaged"),
			})
		}

		#[test]
		fn screenshot_offered_with_its_file_is_a_picture() {
			let png = read(&[CF_HDROP, CF_BITMAP, CF_DIB]).unwrap().unwrap();
			let bitmap = stencil_image::decode(Format::Png, &png, Limits::NONE).unwrap();
			assert_eq!((bitmap.width, bitmap.height), (1, 1));
			assert_eq!(bytemuck::cast_slice::<_, u8>(&bitmap.pixels), [0xff, 0, 0, 0xff]);
		}

		#[test]
		fn damaged_flavors_fall_through_to_the_plain_dib() {
			assert!(read(&[PNG, CF_DIBV5, CF_DIB]).unwrap().is_some());
		}

		#[test]
		fn unreadable_picture_is_distinct_from_no_picture() {
			assert!(read(&[CF_HDROP]).unwrap().is_none());
			assert!(read(&[PNG]).is_err());
			assert!(read(&[CF_BITMAP]).is_err());
		}
	}
}

/// Encoded clipboard picture and the MIME type of its bytes.
#[napi(object)]
pub struct ClipboardImage {
	/// Encoded picture data.
	pub data:      Uint8Array,
	/// Image MIME type, PNG unless the caller requests the original encoding.
	pub mime_type: String,
}

/// Controls whether clipboard reads can return the copied encoding.
#[napi(object)]
pub struct ClipboardImageOptions {
	/// Keep a supported original image, including animations, instead of
	/// flattening to PNG.
	pub preserve_encoding: bool,
}

/// Copy plain text synchronously so writes stay in invocation order.
///
/// # Errors
/// Returns a native error when the clipboard is unavailable or rejects the
/// write.
#[napi]
pub fn copy_to_clipboard(text: JsString) -> Result<()> {
	let text = js::utf8(text)?;
	#[cfg(windows)]
	let _access = win32::ACCESS.lock();
	stencil_clipboard::set_text(&text)
		.map_err(|error| Error::from_reason(format!("Failed to write clipboard text: {error}")))
}

/// Read plain text off the JS thread. No text is distinct from a failed read.
#[napi]
pub fn read_text_from_clipboard() -> task::Promise<Option<String>> {
	task::blocking("clipboard.read_text", (), move |_| {
		#[cfg(windows)]
		let _access = win32::ACCESS.lock();
		stencil_clipboard::text()
			.map_err(|error| Error::from_reason(format!("Failed to read clipboard text: {error}")))
	})
}

/// Read POSIX paths from macOS file-URL pasteboard items, in selection order.
/// Other systems have no Finder selection.
#[napi]
pub fn read_mac_file_urls_from_clipboard() -> task::Promise<Vec<String>> {
	task::blocking("clipboard.read_files", (), move |_| {
		#[cfg(target_os = "macos")]
		let files = stencil_clipboard::mac::files();
		#[cfg(not(target_os = "macos"))]
		let files = Vec::new();
		Ok(files)
	})
}

/// Read a clipboard picture as PNG by default. A missing picture resolves
/// empty; a failed transfer or undecodable bitmap rejects the promise.
#[napi]
pub fn read_image_from_clipboard(
	options: Option<ClipboardImageOptions>,
) -> task::Promise<Option<ClipboardImage>> {
	let representation = if options.is_some_and(|options| options.preserve_encoding) {
		PictureAs::Copied
	} else {
		PictureAs::Png
	};
	task::blocking("clipboard.read_image", (), move |_| {
		#[cfg(windows)]
		let image = {
			// Windows always converts to PNG.
			let _ = representation;
			let _access = win32::ACCESS.lock();
			win32::image_png().map(|png| png.map(|bytes| ("image/png", bytes)))
		};
		#[cfg(not(windows))]
		let image = stencil_clipboard::image(representation)
			.map(|picture| picture.map(|(kind, bytes)| (kind.mime(), bytes)));
		let image = image
			.map_err(|error| Error::from_reason(format!("Failed to read clipboard image: {error}")))?;
		Ok(image.map(|(mime, bytes)| ClipboardImage {
			data:      Uint8Array::from(bytes),
			mime_type: mime.to_owned(),
		}))
	})
}
