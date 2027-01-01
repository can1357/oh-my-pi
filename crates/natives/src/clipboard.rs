//! Native clipboard bindings. Selection ownership, format negotiation and
//! bitmap decoding live in `stencil-clipboard`; only data conversion and
//! scheduling belong at the JavaScript boundary.

use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;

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

#[cfg(not(target_os = "android"))]
mod desktop_impl {
	use napi::{JsString, bindgen_prelude::*};
	use napi_derive::napi;
	use stencil_clipboard::PictureAs;

	use super::{ClipboardImage, ClipboardImageOptions};
	use crate::{js, task};

	/// Copy plain text synchronously so writes stay in invocation order.
	///
	/// # Errors
	/// Returns a native error when the clipboard is unavailable or rejects the
	/// write.
	#[napi]
	pub fn copy_to_clipboard(text: JsString) -> Result<()> {
		stencil_clipboard::set_text(&js::utf8(text)?)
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
}
#[cfg(not(target_os = "android"))]
pub use desktop_impl::*;

#[cfg(target_os = "android")]
mod android_impl {
	use napi::{JsString, bindgen_prelude::*};
	use napi_derive::napi;

	use super::{ClipboardImage, ClipboardImageOptions};
	use crate::task;

	/// Copy plain text to the system clipboard.
	///
	/// On Android/Termux, clipboard writes are handled asynchronously with a
	/// timeout via `termux-clipboard-set` in `packages/coding-agent/src/utils/clipboard.ts`.
	/// Returning an immediate error prevents retrying the same helper
	/// synchronously without a deadline on the JS thread when it times out.
	#[napi]
	pub fn copy_to_clipboard(_text: JsString) -> Result<()> {
		Err(Error::from_reason(
			"Native clipboard is unavailable on Android; use termux-clipboard-set via termux-api",
		))
	}

	/// Read plain text from the system clipboard.
	///
	/// On Android/Termux, text reads are handled asynchronously via
	/// `termux-clipboard-get` in `packages/coding-agent/src/utils/clipboard.ts`.
	#[napi]
	pub fn read_text_from_clipboard() -> task::Promise<Option<String>> {
		task::blocking("clipboard.read_text", (), move |_| -> Result<Option<String>> {
			Err(Error::from_reason(
				"Native clipboard is unavailable on Android; use termux-clipboard-get via termux-api",
			))
		})
	}

	/// Read POSIX paths from macOS file-URL pasteboard items.
	/// Android has no Finder selection.
	#[napi]
	pub fn read_mac_file_urls_from_clipboard() -> task::Promise<Vec<String>> {
		task::blocking("clipboard.read_files", (), move |_| Ok(Vec::new()))
	}

	/// Read an image from the system clipboard.
	///
	/// Returns `Ok(None)` on Android (no native image clipboard support).
	#[napi]
	pub fn read_image_from_clipboard(
		_options: Option<ClipboardImageOptions>,
	) -> task::Promise<Option<ClipboardImage>> {
		task::blocking("clipboard.read_image", (), move |_| Ok(None))
	}
}
#[cfg(target_os = "android")]
pub use android_impl::*;
