//! Native clipboard bindings. Selection ownership, format negotiation and
//! bitmap decoding live in `stencil-clipboard`; only data conversion and
//! scheduling belong at the JavaScript boundary.

use napi::{JsString, bindgen_prelude::*};
use napi_derive::napi;
use stencil_clipboard::PictureAs;

use crate::{js, task};

// The macOS pasteboard's type cache can crash if two threads access it at once,
// and a paste reads text, image and files in parallel. `stencil-clipboard`
// serializes its operations only on Windows, so macOS is serialized here.
#[cfg(target_os = "macos")]
static CLIPBOARD_ACCESS: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

fn with_clipboard_access<T>(operation: impl FnOnce() -> T) -> T {
	#[cfg(target_os = "macos")]
	let _guard = CLIPBOARD_ACCESS.lock();
	operation()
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
	with_clipboard_access(|| stencil_clipboard::set_text(&text))
		.map_err(|error| Error::from_reason(format!("Failed to write clipboard text: {error}")))
}

/// Read plain text off the JS thread. No text is distinct from a failed read.
#[napi]
pub fn read_text_from_clipboard() -> task::Promise<Option<String>> {
	task::blocking("clipboard.read_text", (), move |_| {
		with_clipboard_access(stencil_clipboard::text)
			.map_err(|error| Error::from_reason(format!("Failed to read clipboard text: {error}")))
	})
}

/// Read POSIX paths from macOS file-URL pasteboard items, in selection order.
/// Other systems have no Finder selection.
#[napi]
pub fn read_mac_file_urls_from_clipboard() -> task::Promise<Vec<String>> {
	task::blocking("clipboard.read_files", (), move |_| {
		#[cfg(target_os = "macos")]
		let files = with_clipboard_access(stencil_clipboard::mac::files);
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
		let image = with_clipboard_access(|| stencil_clipboard::image(representation))
			.map_err(|error| Error::from_reason(format!("Failed to read clipboard image: {error}")))?;
		Ok(image.map(|(kind, bytes)| ClipboardImage {
			data:      Uint8Array::from(bytes),
			mime_type: kind.mime().to_owned(),
		}))
	})
}
