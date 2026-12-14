//! Structured image and JSON-view detection for guest console arguments.

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};

use crate::{
	protocol::RawJson,
	v8_util::{
		json_has_control_chars, read_bounded_v8_string, read_short_v8_utf8, safe_get_key,
		try_stringify_bounded, try_v8,
	},
};
const JSON_VIEW_MIN_CHARS: usize = 80;
const MAX_JSON_VIEW_BYTES: usize = 256 * 1024;
const JSON_TEXT_VIEW_MAX_CHARS: usize = 32 * 1024;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAGE_BASE64_BYTES: usize = (MAX_IMAGE_BYTES * 4).div_ceil(3) + 4;

pub(super) enum PendingDisplay {
	Image { data: String, mime_type: String },
	JsonView { text: String, value: RawJson },
}

fn is_plain_structure(scope: &mut v8::PinScope<'_, '_>, obj: v8::Local<'_, v8::Object>) -> bool {
	if obj.is_array() {
		return true;
	}
	let Ok(proto) = try_v8(scope, |tc| obj.get_prototype(tc)) else {
		return false;
	};
	if proto.is_null() {
		return true;
	}
	let empty = v8::Object::new(scope);
	empty
		.get_prototype(scope)
		.is_some_and(|obj_proto| proto.same_value(obj_proto))
}

pub(super) fn try_json_text_view(text: &str) -> Option<RawJson> {
	if text.len() <= JSON_VIEW_MIN_CHARS && !text.contains('\n') {
		return None;
	}
	if text.len() > JSON_TEXT_VIEW_MAX_CHARS || json_has_control_chars(text) {
		return None;
	}
	let trimmed = text.trim_start();
	if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
		return None;
	}
	let parsed: serde_json::Value = serde_json::from_str(text).ok()?;
	let compacted = serde_json::to_string(&parsed).ok()?;
	RawJson::from_string(compacted).ok()
}

pub(super) fn try_v8_json_view(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	text: &str,
) -> Option<RawJson> {
	if text.len() > MAX_JSON_VIEW_BYTES
		|| (text.len() <= JSON_VIEW_MIN_CHARS && !text.contains('\n'))
	{
		return None;
	}
	let obj = v8::Local::<v8::Object>::try_from(val).ok()?;
	if !is_plain_structure(scope, obj) {
		return None;
	}
	let raw = try_stringify_bounded(scope, val, MAX_JSON_VIEW_BYTES)?;
	if json_has_control_chars(&raw) {
		return None;
	}
	RawJson::from_string(raw).ok()
}

pub(super) fn try_extract_image(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_base64_bytes: usize,
) -> Option<(String, String)> {
	if !val.is_object() || val.is_array() || val.is_function() {
		return None;
	}
	let obj = v8::Local::<v8::Object>::try_from(val).ok()?;
	let type_val = safe_get_key(scope, obj, "type").ok()?;
	let mut type_buf = [0u8; 8];
	if !type_val.is_string() || read_short_v8_utf8(scope, type_val, &mut type_buf) != Some(b"image")
	{
		return None;
	}
	let mime_val = safe_get_key(scope, obj, "mimeType").ok()?;
	if !mime_val.is_string() {
		return None;
	}
	let mime_type = read_bounded_v8_string(scope, mime_val, 128);
	if mime_type.is_empty() || mime_type.ends_with("...[truncated]") {
		return None;
	}
	let data_val = safe_get_key(scope, obj, "data").ok()?;
	let data = extract_image_base64(scope, data_val, max_base64_bytes)?;
	Some((mime_type, data))
}

fn extract_image_base64(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_base64_bytes: usize,
) -> Option<String> {
	let max_b64 = max_base64_bytes.min(MAX_IMAGE_BASE64_BYTES);
	let max_raw = ((max_b64 / 4) * 3).min(MAX_IMAGE_BYTES);
	if max_b64 == 0 || max_raw == 0 {
		return None;
	}
	if let Ok(s) = v8::Local::<v8::String>::try_from(val) {
		if s.utf8_length(scope) > max_b64 {
			return None;
		}
		let raw = s.to_rust_string_lossy(scope);
		let trimmed = raw.trim();
		if trimmed.is_empty() || trimmed.len() > max_b64 {
			return None;
		}
		return Some(if trimmed.len() == raw.len() {
			raw
		} else {
			trimmed.to_string()
		});
	}
	if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(val) {
		let len = view.byte_length();
		if len == 0 || len > max_raw {
			return None;
		}
		let mut buf = vec![0u8; len];
		view.copy_contents(&mut buf);
		return Some(BASE64_STANDARD.encode(&buf));
	}
	if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(val) {
		let len = ab.byte_length();
		if len == 0 || len > max_raw {
			return None;
		}
		let bs = ab.get_backing_store();
		if bs.len() < len {
			return None;
		}
		let buf: Vec<u8> = bs[..len].iter().map(std::cell::Cell::get).collect();
		return Some(BASE64_STANDARD.encode(&buf));
	}
	if let Ok(arr) = v8::Local::<v8::Array>::try_from(val) {
		let len = arr.length() as usize;
		if len == 0 || len > max_raw {
			return None;
		}
		return try_v8(scope, |tc| {
			let mut buf = Vec::with_capacity(len.min(4096));
			for i in 0..arr.length() {
				if tc.is_execution_terminating() {
					return None;
				}
				let item = arr.get_index(tc, i)?;
				let n = item.is_number().then(|| item.number_value(tc)).flatten()?;
				if !n.is_finite() || n.fract() != 0.0 || !(0.0..=255.0).contains(&n) {
					return None;
				}
				buf.push(n as u8);
			}
			Some(BASE64_STANDARD.encode(&buf))
		})
		.ok();
	}
	None
}
