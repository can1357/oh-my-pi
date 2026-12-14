//! Shared V8 value conversion, bounded string extraction, error formatting,
//! and termination-aware `TryCatch` helpers.

use crate::protocol::{MAX_BRIDGE_PAYLOAD_BYTES, RawJson, V8ErrorPayload};

pub fn script_origin<'s>(
	scope: &v8::PinScope<'s, '_>,
	name: v8::Local<'s, v8::String>,
	is_module: bool,
) -> v8::ScriptOrigin<'s> {
	v8::ScriptOrigin::new(scope, name.into(), 0, 0, false, -1, None, false, false, is_module, None)
}

pub fn throw_type_error(scope: &v8::PinScope<'_, '_>, message: &str) {
	if let Some(msg) = v8::String::new(scope, message) {
		let err = v8::Exception::type_error(scope, msg);
		scope.throw_exception(err);
	}
}

pub fn throw_range_error(scope: &v8::PinScope<'_, '_>, message: &str) {
	if let Some(msg) = v8::String::new(scope, message) {
		let err = v8::Exception::range_error(scope, msg);
		scope.throw_exception(err);
	}
}

pub fn reject_promise_with_error<'s>(
	scope: &v8::PinScope<'s, '_>,
	payload: &V8ErrorPayload,
) -> Option<v8::Local<'s, v8::Promise>> {
	let resolver = v8::PromiseResolver::new(scope)?;
	let promise = resolver.get_promise(scope);
	let err = v8_error_from_payload(scope, payload);
	resolver.reject(scope, err);
	Some(promise)
}

/// Decode a short V8 string (at most `N` UTF-8 bytes) into a stack buffer.
/// Returns `None` if conversion fails or the string exceeds `N` UTF-8 bytes.
pub fn read_short_v8_utf8<'a, const N: usize>(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	buf: &'a mut [u8; N],
) -> Option<&'a [u8]> {
	let s = val.to_string(scope)?;
	if s.utf8_length(scope) > N {
		return None;
	}
	let n = s.write_utf8_v2(scope, buf, v8::WriteFlags::kReplaceInvalidUtf8, None);
	Some(&buf[..n])
}

pub fn try_catch_message(
	tc: &v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	fallback: &str,
) -> String {
	let Some(exception) = tc.exception() else {
		return fallback.to_string();
	};
	let msg = read_bounded_v8_string(tc, exception, MAX_ERROR_MESSAGE_BYTES);
	if msg.is_empty() {
		fallback.to_string()
	} else {
		msg
	}
}

/// Returns `true` if `s` contains any ASCII C0 control (`0x00..=0x1F`), DEL
/// (`0x7F`), or Unicode C1 control (`U+0080..=U+009F`).
pub fn contains_terminal_control(s: &str) -> bool {
	s.chars().any(char::is_control)
}

/// Strip ANSI CSI, OSC, DCS/APC/PM/SOS, 2-byte ESC sequences, and C0/C1
/// control characters from text before it crosses into host display channels.
pub fn strip_terminal_escapes(s: &str, allow_multiline: bool) -> String {
	let is_disallowed =
		|c: char| c.is_control() && !(allow_multiline && matches!(c, '\n' | '\r' | '\t'));
	if !s.chars().any(is_disallowed) {
		return s.to_string();
	}
	let mut out = String::with_capacity(s.len());
	let mut chars = s.chars().peekable();
	while let Some(c) = chars.next() {
		if c == '\x1b' {
			match chars.peek().copied() {
				Some('[') => {
					chars.next();
					for next in chars.by_ref() {
						if ('@'..='~').contains(&next) {
							break;
						}
					}
				},
				Some(']' | 'P' | '_' | '^' | 'X') => {
					chars.next();
					while let Some(next) = chars.next() {
						if next == '\x07' {
							break;
						}
						if next == '\x1b' && chars.peek() == Some(&'\\') {
							chars.next();
							break;
						}
					}
				},
				Some(_) => {
					chars.next();
				},
				None => {},
			}
			continue;
		}
		if !is_disallowed(c) {
			out.push(c);
		}
	}
	out
}

/// Returns `true` if a JSON payload contains raw C0/C1 control characters or
/// `\u00XX` escapes for terminal control code points (`0x00..=0x1F`,
/// `0x7F..=0x9F`) that would decode back into terminal escapes on the host.
pub fn json_has_control_chars(raw_json: &str) -> bool {
	let bytes = raw_json.as_bytes();
	let mut i = 0;
	while i < bytes.len() {
		let b = bytes[i];
		if b == b'\\' && i + 1 < bytes.len() {
			if bytes[i + 1] == b'u' && i + 6 <= bytes.len() {
				if let Ok(hex) = std::str::from_utf8(&bytes[i + 2..i + 6])
					&& let Ok(code) = u16::from_str_radix(hex, 16)
					&& (code <= 0x1f || (0x7f..=0x9f).contains(&code))
				{
					return true;
				}
				i += 6;
				continue;
			}
			i += 2;
			continue;
		}
		if b < 0x20 || b == 0x7f {
			if !matches!(b, b'\n' | b'\r' | b'\t') {
				return true;
			}
			i += 1;
			continue;
		}
		if b == 0xc2 && i + 1 < bytes.len() && (0x80..=0x9f).contains(&bytes[i + 1]) {
			return true;
		}
		i += 1;
	}
	false
}

pub fn extract_try_catch_error(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	is_cancelled: bool,
) -> V8ErrorPayload {
	if tc.has_terminated() || (is_cancelled && !tc.has_caught()) {
		tc.cancel_terminate_execution();
		if is_cancelled {
			return V8ErrorPayload::abort("Execution aborted");
		}
		return V8ErrorPayload::new("V8 execution terminated");
	}
	let msg = tc.message();
	if let Some(exception) = tc.exception() {
		return format_js_value_error(tc, exception, msg);
	}
	V8ErrorPayload::new("Unknown V8 execution error")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessError {
	Thrown,
	Terminated,
}

pub fn try_v8<'s, 'i, T>(
	scope: &mut v8::PinScope<'s, 'i>,
	f: impl FnOnce(&v8::PinScope<'s, 'i>) -> Option<T>,
) -> Result<T, AccessError> {
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	let out = f(&tc);
	if tc.has_terminated() {
		tc.rethrow();
		return Err(AccessError::Terminated);
	}
	if tc.has_caught() {
		return Err(AccessError::Thrown);
	}
	out.ok_or(AccessError::Thrown)
}

pub fn safe_get<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	obj: v8::Local<'_, v8::Object>,
	key: v8::Local<'_, v8::Value>,
) -> Result<v8::Local<'s, v8::Value>, AccessError> {
	try_v8(scope, |tc| obj.get(tc, key))
}

pub fn safe_get_key<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	obj: v8::Local<'_, v8::Object>,
	key: &str,
) -> Result<v8::Local<'s, v8::Value>, AccessError> {
	let key_v8 = v8::String::new(scope, key).ok_or(AccessError::Thrown)?;
	safe_get(scope, obj, key_v8.into())
}

pub fn try_stringify_bounded(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_bytes: usize,
) -> Option<String> {
	try_v8(scope, |tc| {
		let json_str = v8::json::stringify(tc, val)?;
		(json_str.utf8_length(tc) <= max_bytes).then(|| json_str.to_rust_string_lossy(tc))
	})
	.ok()
}
pub fn read_bounded_v8_string(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_bytes: usize,
) -> String {
	let Some(s) = val.to_string(scope) else {
		return String::new();
	};
	if s.utf8_length(scope) <= max_bytes {
		return s.to_rust_string_lossy(scope);
	}
	const SUFFIX: &str = "...[truncated]";
	let mut buf = Vec::with_capacity(max_bytes.saturating_add(SUFFIX.len()));
	buf.resize(max_bytes, 0);
	let nbytes = s.write_utf8_v2(scope, &mut buf, v8::WriteFlags::kReplaceInvalidUtf8, None);
	buf.truncate(nbytes);
	let mut text =
		String::from_utf8(buf).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
	text.push_str(SUFFIX);
	text
}

#[derive(Debug)]
pub enum V8JsonError {
	TooLarge(String),
	Invalid(String),
	Terminated,
}

/// Serialize a JS argument as a JSON object (`{}` for `null`/`undefined`).
pub fn parse_json_object_arg(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
) -> Result<RawJson, V8JsonError> {
	if val.is_undefined() || val.is_null() {
		return Ok(RawJson::empty_object());
	}
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	let Some(json_str) = v8::json::stringify(&tc, val) else {
		if tc.has_terminated() {
			tc.rethrow();
			return Err(V8JsonError::Terminated);
		}
		return Err(V8JsonError::Invalid(try_catch_message(
			&tc,
			"Value cannot be JSON-serialized across the V8 sandbox boundary",
		)));
	};
	if tc.has_terminated() {
		tc.rethrow();
		return Err(V8JsonError::Terminated);
	}
	if json_str.utf8_length(&tc) > MAX_BRIDGE_PAYLOAD_BYTES {
		return Err(V8JsonError::TooLarge(format!(
			"Bridge payload exceeds {MAX_BRIDGE_PAYLOAD_BYTES} byte V8 protocol limit"
		)));
	}
	RawJson::from_string(json_str.to_rust_string_lossy(&tc)).map_err(V8JsonError::Invalid)
}

pub fn json_to_v8<'s>(
	scope: &v8::PinScope<'s, '_>,
	text: &str,
) -> Result<v8::Local<'s, v8::Value>, String> {
	if text == "null" {
		return Ok(v8::null(scope).into());
	}
	let json_str = v8::String::new(scope, text).ok_or("Failed to allocate JSON string")?;
	v8::json::parse(scope, json_str).ok_or_else(|| "Failed to parse JSON into V8 value".to_string())
}

pub fn v8_error_from_payload<'s>(
	scope: &v8::PinScope<'s, '_>,
	payload: &V8ErrorPayload,
) -> v8::Local<'s, v8::Value> {
	let msg = v8::String::new(scope, &payload.message).unwrap_or_else(|| v8::String::empty(scope));
	let err_val = match payload.name.as_deref() {
		Some("TypeError") => v8::Exception::type_error(scope, msg),
		Some("RangeError") => v8::Exception::range_error(scope, msg),
		Some("ReferenceError") => v8::Exception::reference_error(scope, msg),
		Some("SyntaxError") => v8::Exception::syntax_error(scope, msg),
		_ => v8::Exception::error(scope, msg),
	};
	let Ok(obj) = v8::Local::<v8::Object>::try_from(err_val) else {
		return err_val;
	};
	if let Some(name) = &payload.name {
		set_str_prop(scope, obj, "name", name);
	}
	if let Some(stack) = &payload.stack {
		set_str_prop(scope, obj, "stack", stack);
	}
	if matches!(payload.name.as_deref(), Some("AbortError" | "ToolAbortError")) {
		set_bool_prop(scope, obj, "isAbort", true);
	}
	if payload.name.as_deref() == Some("ToolError") {
		set_bool_prop(scope, obj, "isToolError", true);
	}
	err_val
}

const MAX_ERROR_NAME_BYTES: usize = 256;
const MAX_ERROR_MESSAGE_BYTES: usize = 16 * 1024;
const MAX_ERROR_STACK_BYTES: usize = 32 * 1024;

pub fn format_js_value_error(
	scope: &mut v8::PinScope<'_, '_>,
	value: v8::Local<'_, v8::Value>,
	v8_msg: Option<v8::Local<'_, v8::Message>>,
) -> V8ErrorPayload {
	let Ok(obj) = v8::Local::<v8::Object>::try_from(value) else {
		return V8ErrorPayload::new(safe_bounded_string(scope, value, MAX_ERROR_MESSAGE_BYTES));
	};
	let name = get_opt_str_prop(scope, obj, "name", MAX_ERROR_NAME_BYTES);
	let message = get_opt_str_prop(scope, obj, "message", MAX_ERROR_MESSAGE_BYTES)
		.unwrap_or_else(|| safe_bounded_string(scope, value, MAX_ERROR_MESSAGE_BYTES));
	let mut stack = get_opt_str_prop(scope, obj, "stack", MAX_ERROR_STACK_BYTES);
	if stack.is_none()
		&& !scope.is_execution_terminating()
		&& let Some(m) = v8_msg
	{
		let line = m.get_line_number(scope).unwrap_or(0);
		let col = m.get_start_column().saturating_add(1);
		let resource = m
			.get_script_resource_name(scope)
			.map_or_else(|| "<eval>".to_string(), |r| safe_bounded_string(scope, r, 1024));
		stack = Some(match &name {
			Some(n) => format!("{n}: {message}\n    at {resource}:{line}:{col}"),
			None => format!("{message}\n    at {resource}:{line}:{col}"),
		});
	}
	V8ErrorPayload { name, message, stack }
}

fn safe_bounded_string(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_bytes: usize,
) -> String {
	try_v8(scope, |tc| Some(read_bounded_v8_string(tc, val, max_bytes))).unwrap_or_default()
}

fn get_opt_str_prop(
	scope: &mut v8::PinScope<'_, '_>,
	obj: v8::Local<'_, v8::Object>,
	key: &str,
	max_bytes: usize,
) -> Option<String> {
	let val = safe_get_key(scope, obj, key).ok()?;
	if val.is_undefined() || val.is_null() {
		return None;
	}
	try_v8(scope, |tc| Some(read_bounded_v8_string(tc, val, max_bytes))).ok()
}

pub(crate) fn set_str_prop(
	scope: &v8::PinScope<'_, '_>,
	obj: v8::Local<'_, v8::Object>,
	k: &str,
	v: &str,
) {
	if let Some(key) = v8::String::new(scope, k)
		&& let Some(val) = v8::String::new(scope, v)
	{
		obj.set(scope, key.into(), val.into());
	}
}

fn set_bool_prop(scope: &v8::PinScope<'_, '_>, obj: v8::Local<'_, v8::Object>, k: &str, v: bool) {
	if let Some(key) = v8::String::new(scope, k) {
		let val = v8::Boolean::new(scope, v);
		obj.set(scope, key.into(), val.into());
	}
}
