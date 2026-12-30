//! Native clipboard bindings. Selection ownership, format negotiation and
//! bitmap decoding live in `stencil-clipboard`; only data conversion and
//! scheduling belong at the JavaScript boundary.

use std::io;

use napi::{JsString, bindgen_prelude::*};
use napi_derive::napi;
use stencil_clipboard::PictureAs;

use crate::{js, task};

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
	write_text(|| stencil_clipboard::set_text(&text))
}

/// Run a clipboard write on the JS thread, reporting a panic as a failed
/// write. `AppKit` returns a NULL general pasteboard when the pasteboard server
/// is unreachable (a sandbox, for one), and objc2 panics on it.
fn write_text(write: impl FnOnce() -> io::Result<()>) -> Result<()> {
	task::catch_worker_panic("clipboard.write_text", write)?
		.map_err(|error| Error::from_reason(format!("Failed to write clipboard text: {error}")))
}

/// Read plain text off the JS thread. No text is distinct from a failed read.
#[napi]
pub fn read_text_from_clipboard() -> task::Promise<Option<String>> {
	task::blocking("clipboard.read_text", (), move |_| {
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
		let image = stencil_clipboard::image(representation)
			.map_err(|error| Error::from_reason(format!("Failed to read clipboard image: {error}")))?;
		Ok(image.map(|(kind, bytes)| ClipboardImage {
			data:      Uint8Array::from(bytes),
			mime_type: kind.mime().to_owned(),
		}))
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::testing::SilenceHook;

	#[test]
	fn panicking_write_is_a_failed_copy() {
		let _silence = SilenceHook::new();
		let error = write_text(|| panic!("unexpected NULL pasteboard")).unwrap_err();
		assert!(error.reason.contains("unexpected NULL pasteboard"), "reason = {}", error.reason);
	}
}
