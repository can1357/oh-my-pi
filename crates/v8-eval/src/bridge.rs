//! Prelude bootstrap/synchronization, host value-reply settlement, and all
//! native `cb_*` V8 callbacks bound onto the private bootstrap bridge.

use std::{borrow::Cow, io};

use crate::{
	crypto::{
		HashAlg, ZlibError, fill_os_random, hash_digest, hmac_digest, zlib_compress, zlib_decompress,
	},
	format::{ConsoleLevel, emit_console_args, emit_table},
	protocol::{
		BridgeOp, MAX_BRIDGE_PAYLOAD_BYTES, ReadOptions, V8ErrorPayload, V8Outbound, WriteEncoding,
	},
	state::{
		PendingBridgeKind, bridge_state, bridge_state_mut, dispatch_bridge_promise,
		emit_active_outbound,
	},
	v8_util::{
		V8JsonError, contains_terminal_control, extract_try_catch_error, json_to_v8,
		parse_json_object_arg, read_bounded_v8_string, read_short_v8_utf8, reject_promise_with_error,
		script_origin, strip_terminal_escapes, throw_range_error, throw_type_error,
		try_catch_message, v8_error_from_payload,
	},
};

const PRELUDE_JS: &str = include_str!("prelude.js");
const MAX_STATUS_OP_BYTES: usize = 64;
const MAX_STATUS_TEXT_BYTES: usize = 64 * 1024;
const MAX_TOOL_NAME_BYTES: usize = 256;
const MAX_READ_PATH_BYTES: usize = 64 * 1024;
const MAX_CONSOLE_ARGS: usize = 10_000;
const WRITE_PAYLOAD_LIMIT_MSG: &str = "write() payload exceeds 15 MiB V8 protocol limit";
const MIN_YAML_BYTES: usize = 512 * 1024;
const MAX_YAML_BYTES: usize = 4 * 1024 * 1024;
const MIN_UTF8_CODEC_BYTES: usize = 2 * 1024 * 1024;
const MAX_UTF8_CODEC_BYTES: usize = 16 * 1024 * 1024;
// ─── Prelude Bootstrap, Sync & Value Reply Settlement ────────────────────────

/// Bind native callbacks onto a private bridge object and bootstrap
/// `prelude.js`.
pub fn install_prelude(scope: &mut v8::PinScope<'_, '_>) -> Result<(), String> {
	let bridge = v8::Object::new(scope);
	bind_fn(scope, bridge, "consoleLog", cb_console_log)?;
	bind_fn(scope, bridge, "consoleTable", cb_console_table)?;
	bind_fn(scope, bridge, "status", cb_status)?;
	bind_fn(scope, bridge, "callTool", cb_call_tool)?;
	bind_fn(scope, bridge, "urlRead", cb_url_read)?;
	bind_fn(scope, bridge, "urlWrite", cb_url_write)?;
	bind_fn(scope, bridge, "setFinalExpr", cb_set_final_expr)?;
	bind_fn(scope, bridge, "utf8Encode", cb_utf8_encode)?;
	bind_fn(scope, bridge, "utf8Decode", cb_utf8_decode)?;
	bind_fn(scope, bridge, "yamlParse", cb_yaml_parse)?;
	bind_fn(scope, bridge, "yamlStringify", cb_yaml_stringify)?;
	bind_fn(scope, bridge, "queueMicrotask", cb_queue_microtask)?;
	bind_fn(scope, bridge, "structuredClone", cb_structured_clone)?;
	bind_fn(scope, bridge, "performanceNow", cb_performance_now)?;
	bind_fn(scope, bridge, "randomBytes", cb_random_bytes)?;
	bind_fn(scope, bridge, "hash", cb_hash)?;
	bind_fn(scope, bridge, "hmac", cb_hmac)?;
	bind_fn(scope, bridge, "zlibCompress", cb_zlib_compress)?;
	bind_fn(scope, bridge, "zlibDecompress", cb_zlib_decompress)?;
	bind_fn(scope, bridge, "setTimer", cb_set_timer)?;
	bind_fn(scope, bridge, "clearTimer", cb_clear_timer)?;

	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	let src = v8::String::new(&tc, PRELUDE_JS).ok_or("Failed to allocate prelude string")?;
	let name = v8::String::new(&tc, "[omp-v8-prelude]").ok_or("Failed to allocate prelude name")?;
	let origin = script_origin(&tc, name, false);
	let script =
		v8::Script::compile(&tc, src, Some(&origin)).ok_or("Failed to compile V8 prelude")?;
	let boot_val = script
		.run(&tc)
		.ok_or_else(|| try_catch_message(&tc, "Unknown prelude initialization error"))?;
	let boot_fn = v8::Local::<v8::Function>::try_from(boot_val)
		.map_err(|_| "V8 prelude did not return a bootstrap function".to_string())?;
	let global = tc.get_current_context().global(&tc);
	let sync_val = boot_fn
		.call(&tc, global.into(), &[bridge.into()])
		.ok_or_else(|| try_catch_message(&tc, "Unknown prelude initialization error"))?;
	let sync_fn = v8::Local::<v8::Function>::try_from(sync_val)
		.map_err(|_| "V8 prelude did not return a syncPreludes function".to_string())?;
	let sync_global = v8::Global::new(&tc, sync_fn);
	bridge_state_mut(&mut tc).set_sync_preludes(sync_global);
	Ok(())
}

/// Synchronize host-enabled eval prelude namespaces into the V8 global scope.
pub fn sync_preludes(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	context: v8::Local<'_, v8::Context>,
	preludes_json: &str,
) -> Result<(), V8ErrorPayload> {
	let control = bridge_state(tc).control();
	let json_str = v8::String::new(tc, preludes_json)
		.ok_or_else(|| V8ErrorPayload::new("Failed to allocate prelude JSON string"))?;
	let parsed = v8::json::parse(tc, json_str)
		.ok_or_else(|| extract_try_catch_error(tc, control.is_cancelled()))?;
	if let Some(sync_global) = bridge_state(tc).sync_preludes() {
		let sync_fn = v8::Local::new(tc, &sync_global);
		let global = context.global(tc);
		sync_fn
			.call(tc, global.into(), &[parsed])
			.ok_or_else(|| extract_try_catch_error(tc, control.is_cancelled()))?;
		tc.perform_microtask_checkpoint();
		if tc.has_caught() || tc.has_terminated() {
			return Err(extract_try_catch_error(tc, control.is_cancelled()));
		}
	}
	Ok(())
}

/// Settle a `PendingBridgeKind::Value` promise (`tool.*`, `read`, `write`) from
/// an inbound host `ToolReply`.
pub fn settle_value_reply(
	tc: &v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	resolver: v8::Local<'_, v8::PromiseResolver>,
	ok: bool,
	value_json: Option<&str>,
	error: Option<V8ErrorPayload>,
) {
	match decode_value_reply(tc, ok, value_json, error) {
		Ok(val) => {
			resolver.resolve(tc, val);
		},
		Err(Some(err_payload)) => {
			let err_val = v8_error_from_payload(tc, &err_payload);
			resolver.reject(tc, err_val);
		},
		Err(None) => {},
	}
}

// ─── Internal Helpers ────────────────────────────────────────────────────────

fn decode_value_reply<'s>(
	tc: &v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	ok: bool,
	value_json: Option<&str>,
	error: Option<V8ErrorPayload>,
) -> Result<v8::Local<'s, v8::Value>, Option<V8ErrorPayload>> {
	if !ok {
		return Err(Some(error.unwrap_or_else(|| V8ErrorPayload::new("Tool call failed"))));
	}
	let Some(raw) = value_json else {
		return Ok(v8::null(tc).into());
	};
	json_to_v8(tc, raw).map_err(|err_msg| {
		(!tc.has_terminated() && !tc.is_execution_terminating())
			.then(|| V8ErrorPayload::named("TypeError", err_msg))
	})
}

fn bind_fn(
	scope: &mut v8::PinScope<'_, '_>,
	target: v8::Local<'_, v8::Object>,
	name: &str,
	callback: impl v8::MapFnTo<v8::FunctionCallback>,
) -> Result<(), String> {
	let key =
		v8::String::new(scope, name).ok_or_else(|| format!("Failed to allocate key {name}"))?;
	let func = v8::Function::new(scope, callback)
		.ok_or_else(|| format!("Failed to create function {name}"))?;
	target.set(scope, key.into(), func.into());
	Ok(())
}

enum BridgeArgError {
	ThrowType(Cow<'static, str>),
	RejectRange(Cow<'static, str>),
	/// V8 has already scheduled an exception or execution termination on
	/// `scope`.
	PropagateV8,
}

impl From<V8JsonError> for BridgeArgError {
	fn from(err: V8JsonError) -> Self {
		match err {
			V8JsonError::TooLarge(msg) => Self::RejectRange(Cow::Owned(msg)),
			V8JsonError::Invalid(msg) => Self::ThrowType(Cow::Owned(msg)),
			V8JsonError::Terminated => Self::PropagateV8,
		}
	}
}

fn reject_range_error_promise(
	scope: &v8::PinScope<'_, '_>,
	mut rv: v8::ReturnValue,
	message: impl Into<String>,
) {
	let Some(promise) =
		reject_promise_with_error(scope, &V8ErrorPayload::named("RangeError", message))
	else {
		throw_type_error(scope, "Failed to allocate PromiseResolver");
		return;
	};
	rv.set(promise.into());
}

fn read_limited_v8_string(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_bytes: usize,
	limit_msg: impl Into<Cow<'static, str>>,
) -> Result<String, BridgeArgError> {
	let s = val.to_string(scope).ok_or(BridgeArgError::PropagateV8)?;
	if s.utf8_length(scope) > max_bytes {
		return Err(BridgeArgError::RejectRange(limit_msg.into()));
	}
	Ok(s.to_rust_string_lossy(scope))
}

fn parse_optional_u64(
	scope: &v8::PinScope<'_, '_>,
	arg: v8::Local<'_, v8::Value>,
	min: u64,
) -> Result<Option<u64>, BridgeArgError> {
	const ERR: &str = "read() options offset (>= 1) and limit (>= 0) must be integers";
	if arg.is_undefined() || arg.is_null() {
		return Ok(None);
	}
	if !arg.is_number() {
		return Err(BridgeArgError::ThrowType(Cow::Borrowed(ERR)));
	}
	let n = arg
		.number_value(scope)
		.ok_or(BridgeArgError::ThrowType(Cow::Borrowed(ERR)))?;
	const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
	if !n.is_finite() || n.fract() != 0.0 || n < min as f64 || n > MAX_SAFE_INTEGER {
		return Err(BridgeArgError::ThrowType(Cow::Borrowed(ERR)));
	}
	Ok(Some(n as u64))
}

fn run_bridge_op(
	scope: &mut v8::PinScope<'_, '_>,
	mut rv: v8::ReturnValue,
	build: impl FnOnce(&mut v8::PinScope<'_, '_>) -> Result<BridgeOp, BridgeArgError>,
) {
	match build(scope) {
		Ok(op) => {
			if let Some(promise) = dispatch_bridge_promise(scope, PendingBridgeKind::Value, op) {
				rv.set(promise.into());
			} else {
				throw_type_error(scope, "Failed to allocate PromiseResolver");
			}
		},
		Err(BridgeArgError::ThrowType(msg)) => throw_type_error(scope, &msg),
		Err(BridgeArgError::RejectRange(msg)) => {
			reject_range_error_promise(scope, rv, msg.into_owned());
		},
		Err(BridgeArgError::PropagateV8) => {},
	}
}

// ─── Native Bridge Callbacks (`cb_*`) ────────────────────────────────────────

fn cb_console_log(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let level = ConsoleLevel::from_v8(scope, args.get(0));
	let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(1)) else {
		return;
	};
	let len = (arr.length() as usize).min(MAX_CONSOLE_ARGS);
	let mut values = Vec::with_capacity(len.min(64));
	for i in 0..len {
		if scope.is_execution_terminating() {
			return;
		}
		if let Some(v) = arr.get_index(scope, i as u32) {
			values.push(v);
		}
	}
	emit_console_args(scope, level, &values);
}

fn cb_console_table<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	args: v8::FunctionCallbackArguments<'s>,
	_rv: v8::ReturnValue,
) {
	let columns = (args.length() > 1 && !args.get(1).is_undefined()).then(|| args.get(1));
	emit_table(scope, args.get(0), columns);
}

fn cb_status(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let op = read_bounded_v8_string(scope, args.get(0), MAX_STATUS_OP_BYTES);
	if op != "log" && op != "phase" {
		return;
	}
	let raw_text = read_bounded_v8_string(scope, args.get(1), MAX_STATUS_TEXT_BYTES);
	let text = strip_terminal_escapes(&raw_text, false);
	emit_active_outbound(scope, |run_id| V8Outbound::Status { run_id, op, text });
}

fn cb_call_tool(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	rv: v8::ReturnValue,
) {
	run_bridge_op(scope, rv, |scope| {
		let name = read_limited_v8_string(
			scope,
			args.get(0),
			MAX_TOOL_NAME_BYTES,
			"Tool name exceeds 256 byte V8 protocol limit",
		)?;
		if contains_terminal_control(&name) {
			return Err(BridgeArgError::ThrowType(Cow::Borrowed(
				"Tool name must not contain control characters",
			)));
		}
		let tool_args = parse_json_object_arg(scope, args.get(1))?;
		if name == "__prelude__"
			&& let Ok(parsed) = serde_json::from_str::<serde_json::Value>(tool_args.as_str())
			&& let Some(prelude_name) = parsed.get("name").and_then(serde_json::Value::as_str)
			&& contains_terminal_control(prelude_name)
		{
			return Err(BridgeArgError::ThrowType(Cow::Borrowed(
				"Prelude name must not contain control characters",
			)));
		}
		Ok(BridgeOp::Tool { name, args: tool_args })
	});
}

fn cb_url_read(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	rv: v8::ReturnValue,
) {
	run_bridge_op(scope, rv, |scope| {
		let path = read_limited_v8_string(
			scope,
			args.get(0),
			MAX_READ_PATH_BYTES,
			"read() path exceeds 64 KiB V8 protocol limit",
		)?;
		if contains_terminal_control(&path) {
			return Err(BridgeArgError::ThrowType(Cow::Borrowed(
				"read() path must not contain control characters",
			)));
		}
		let offset = parse_optional_u64(scope, args.get(1), 1)?;
		let limit = parse_optional_u64(scope, args.get(2), 0)?;
		let options = (offset.is_some() || limit.is_some()).then_some(ReadOptions { offset, limit });
		Ok(BridgeOp::Read { path, options })
	});
}

fn cb_url_write(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	rv: v8::ReturnValue,
) {
	run_bridge_op(scope, rv, |scope| {
		// Coerce and length-check all V8 arguments BEFORE copying any bytes onto
		// the Rust heap so re-entrant `toString()` hooks cannot pin large Rust
		// strings on the call stack across nested frames.
		let path_v8 = args
			.get(0)
			.to_string(scope)
			.ok_or(BridgeArgError::PropagateV8)?;
		let path_len = path_v8.utf8_length(scope);
		if path_len > MAX_READ_PATH_BYTES {
			return Err(BridgeArgError::RejectRange(Cow::Borrowed(
				"write() path exceeds 64 KiB V8 protocol limit",
			)));
		}
		let data_v8 = args
			.get(1)
			.to_string(scope)
			.ok_or(BridgeArgError::PropagateV8)?;
		let data_len = data_v8.utf8_length(scope);
		if data_len > MAX_BRIDGE_PAYLOAD_BYTES.saturating_sub(path_len) {
			return Err(BridgeArgError::RejectRange(Cow::Borrowed(WRITE_PAYLOAD_LIMIT_MSG)));
		}
		let mut enc_buf = [0u8; 8];
		let is_base64 = read_short_v8_utf8(scope, args.get(2), &mut enc_buf) == Some(b"base64");
		let encoding = if is_base64 {
			WriteEncoding::Base64
		} else {
			WriteEncoding::Utf8
		};

		let path = path_v8.to_rust_string_lossy(scope);
		if contains_terminal_control(&path) {
			return Err(BridgeArgError::ThrowType(Cow::Borrowed(
				"write() path must not contain control characters",
			)));
		}
		let raw_data = data_v8.to_rust_string_lossy(scope);
		let data = if encoding == WriteEncoding::Utf8
			&& path.trim_start().to_ascii_lowercase().starts_with("out:")
		{
			strip_terminal_escapes(&raw_data, true)
		} else {
			raw_data
		};
		Ok(BridgeOp::Write { path, data, encoding })
	});
}

fn cb_set_final_expr(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let global_val = v8::Global::new(scope, args.get(0));
	bridge_state_mut(scope).set_final_expr(global_val);
}

fn utf8_codec_limit(scope: &v8::PinScope<'_, '_>) -> usize {
	(bridge_state(scope).max_heap_bytes() / 8).clamp(MIN_UTF8_CODEC_BYTES, MAX_UTF8_CODEC_BYTES)
}

fn cb_utf8_encode(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Some(s) = args.get(0).to_string(scope) else {
		return;
	};
	let utf8_len = s.utf8_length(scope);
	let max_bytes = utf8_codec_limit(scope);
	let remaining = bridge_state(scope).ab_remaining();
	if utf8_len > remaining || utf8_len > max_bytes {
		throw_range_error(scope, "TextEncoder.encode() exceeds V8 ArrayBuffer memory limit");
		return;
	}
	let ab = v8::ArrayBuffer::new(scope, utf8_len);
	if utf8_len > 0 {
		let mut buf = vec![0u8; utf8_len];
		let written = s.write_utf8_v2(scope, &mut buf, v8::WriteFlags::kReplaceInvalidUtf8, None);
		let bs = ab.get_backing_store();
		for (slot, &b) in bs.iter().zip(&buf[..written]) {
			slot.set(b);
		}
	}
	let Some(arr) = v8::Uint8Array::new(scope, ab, 0, utf8_len) else {
		throw_type_error(scope, "Failed to allocate Uint8Array");
		return;
	};
	rv.set(arr.into());
}

fn cb_utf8_decode(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(args.get(0)) else {
		throw_type_error(scope, "TextDecoder.decode() expects an ArrayBuffer or ArrayBufferView");
		return;
	};
	let byte_len = view.byte_length();
	let max_bytes = utf8_codec_limit(scope);
	if byte_len > max_bytes {
		throw_range_error(scope, "TextDecoder.decode() input exceeds V8 memory limit");
		return;
	}
	let fatal = args.get(1).boolean_value(scope);
	let ignore_bom = args.get(2).boolean_value(scope);
	let mut buf = vec![0u8; byte_len];
	view.copy_contents(&mut buf);
	let slice = buf
		.strip_prefix(&[0xef, 0xbb, 0xbf])
		.filter(|_| !ignore_bom)
		.unwrap_or(&buf);
	let decoded = if fatal {
		let Ok(s) = std::str::from_utf8(slice) else {
			throw_type_error(scope, "The encoded data was not valid.");
			return;
		};
		Cow::Borrowed(s)
	} else {
		String::from_utf8_lossy(slice)
	};
	let Some(out) = v8::String::new(scope, &decoded) else {
		throw_type_error(scope, "Failed to allocate decoded string");
		return;
	};
	rv.set(out.into());
}

struct BoundedVecWriter {
	buf:   Vec<u8>,
	limit: usize,
}

impl BoundedVecWriter {
	const fn new(limit: usize) -> Self {
		Self { buf: Vec::new(), limit }
	}
}

impl io::Write for BoundedVecWriter {
	fn write(&mut self, data: &[u8]) -> io::Result<usize> {
		let next = self.buf.len().saturating_add(data.len());
		if next > self.limit {
			return Err(io::Error::new(io::ErrorKind::InvalidData, "output exceeds limit"));
		}
		self.buf.extend_from_slice(data);
		Ok(data.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

fn yaml_limits(scope: &v8::PinScope<'_, '_>) -> (usize, usize) {
	let max_bytes = (bridge_state(scope).max_heap_bytes() / 8).clamp(MIN_YAML_BYTES, MAX_YAML_BYTES);
	let max_nodes = (max_bytes / 64).clamp(4_096, 65_536);
	(max_bytes, max_nodes)
}

fn json_value_within_node_limit(root: &serde_json::Value, max_nodes: usize) -> bool {
	let mut stack = vec![root];
	let mut count = 0usize;
	while let Some(node) = stack.pop() {
		count += 1;
		if count > max_nodes {
			return false;
		}
		match node {
			serde_json::Value::Array(items) => {
				if count.saturating_add(items.len()) > max_nodes {
					return false;
				}
				stack.extend(items.iter());
			},
			serde_json::Value::Object(map) => {
				if count.saturating_add(map.len()) > max_nodes {
					return false;
				}
				stack.extend(map.values());
			},
			_ => {},
		}
	}
	true
}

fn cb_yaml_parse(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Some(s) = args.get(0).to_string(scope) else {
		return;
	};
	let (max_bytes, max_nodes) = yaml_limits(scope);
	if s.utf8_length(scope) > max_bytes {
		throw_range_error(scope, "YAML.parse() input exceeds V8 memory limit");
		return;
	}
	let text = s.to_rust_string_lossy(scope);
	let mut budget = serde_saphyr::Budget::default();
	budget.max_depth = 64;
	budget.flow_nesting_limit = 64;
	budget.max_documents = 1;
	budget.max_nodes = max_nodes;
	budget.max_events = max_nodes.saturating_mul(4);
	budget.max_aliases = 2_048;
	budget.max_anchors = 2_048;
	budget.max_total_scalar_bytes = max_bytes;
	budget.max_recorded_anchor_bytes = max_bytes;
	budget.max_recorded_anchor_events = max_nodes.saturating_mul(4);
	let mut options = serde_saphyr::Options::default();
	options.budget = Some(budget);
	let value: serde_json::Value = match serde_saphyr::from_str_with_options(&text, options) {
		Ok(v) => v,
		Err(err) => {
			let msg = format!("YAML.parse failed: {err}");
			if let Some(s) = v8::String::new(scope, &msg) {
				let err_val = v8::Exception::syntax_error(scope, s);
				scope.throw_exception(err_val);
			}
			return;
		},
	};
	let mut writer = BoundedVecWriter::new(max_bytes);
	if serde_json::to_writer(&mut writer, &value).is_err() {
		throw_range_error(scope, "YAML.parse() output exceeds V8 memory limit");
		return;
	}
	let Ok(json) = String::from_utf8(writer.buf) else {
		throw_type_error(scope, "YAML.parse() failed to encode parsed value");
		return;
	};
	let Some(json_str) = v8::String::new(scope, &json) else {
		throw_range_error(scope, "YAML.parse() output exceeds V8 string limit");
		return;
	};
	let Some(parsed) = v8::json::parse(scope, json_str) else {
		return;
	};
	rv.set(parsed);
}

fn cb_yaml_stringify(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Some(json_str) = v8::json::stringify(scope, args.get(0)) else {
		throw_type_error(scope, "YAML.stringify() value could not be serialized");
		return;
	};
	let (max_bytes, max_nodes) = yaml_limits(scope);
	if json_str.utf8_length(scope) > max_bytes {
		throw_range_error(scope, "YAML.stringify() input exceeds V8 memory limit");
		return;
	}
	let json = json_str.to_rust_string_lossy(scope);
	let value: serde_json::Value = match serde_json::from_str(&json) {
		Ok(v) => v,
		Err(err) => {
			throw_type_error(scope, &format!("YAML.stringify() failed: {err}"));
			return;
		},
	};
	if !json_value_within_node_limit(&value, max_nodes) {
		throw_range_error(scope, "YAML.stringify() value exceeds V8 node limit");
		return;
	}
	let mut writer = BoundedVecWriter::new(max_bytes);
	if let Err(err) = serde_saphyr::to_io_writer(&mut writer, &value) {
		let msg = format!("YAML.stringify() failed: {err}");
		if msg.contains("output exceeds limit") {
			throw_range_error(scope, "YAML.stringify() output exceeds V8 memory limit");
		} else {
			throw_type_error(scope, &msg);
		}
		return;
	}
	let Ok(yaml) = String::from_utf8(writer.buf) else {
		throw_type_error(scope, "YAML.stringify() produced invalid UTF-8");
		return;
	};
	let Some(out) = v8::String::new(scope, &yaml) else {
		throw_range_error(scope, "YAML.stringify() output exceeds V8 string limit");
		return;
	};
	rv.set(out.into());
}

// ─── Web Platform & Timer Native Callbacks ───────────────────────────────────

const MAX_RANDOM_BYTES: usize = 65_536;

fn cb_queue_microtask(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let Ok(func) = v8::Local::<v8::Function>::try_from(args.get(0)) else {
		throw_type_error(scope, "queueMicrotask() expects a function");
		return;
	};
	scope.enqueue_microtask(func);
}

fn cb_performance_now(
	scope: &mut v8::PinScope<'_, '_>,
	_args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let ms = bridge_state(scope).elapsed_ms();
	rv.set_double(ms);
}

struct CloneDeserializer {
	shared_buffers: Vec<v8::Global<v8::SharedArrayBuffer>>,
}

impl v8::ValueDeserializerImpl for CloneDeserializer {
	fn get_shared_array_buffer_from_id<'s>(
		&self,
		scope: &mut v8::PinScope<'s, '_>,
		transfer_id: u32,
	) -> Option<v8::Local<'s, v8::SharedArrayBuffer>> {
		self
			.shared_buffers
			.get(transfer_id as usize)
			.map(|g| v8::Local::new(scope, g))
	}
}

fn throw_data_clone_exception<'s>(
	scope: &v8::PinScope<'s, '_>,
	message: v8::Local<'s, v8::String>,
) {
	let global = scope.get_current_context().global(scope);
	if let Some(key) = v8::String::new(scope, "DOMException")
		&& let Some(ctor_val) = global.get(scope, key.into())
		&& let Ok(ctor) = v8::Local::<v8::Function>::try_from(ctor_val)
		&& let Some(name_str) = v8::String::new(scope, "DataCloneError")
		&& let Some(dom_exc) = ctor.new_instance(scope, &[message.into(), name_str.into()])
	{
		scope.throw_exception(dom_exc.into());
		return;
	}
	let err = v8::Exception::error(scope, message);
	scope.throw_exception(err);
}

fn cb_structured_clone(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	use v8::{ValueDeserializerHelper, ValueSerializerHelper};

	let value = args.get(0);
	let context = scope.get_current_context();

	// Collect optional ArrayBuffer transfer list.
	let mut transferred: Vec<v8::Local<'_, v8::ArrayBuffer>> = Vec::new();
	if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(1)) {
		let len = arr.length();
		transferred.reserve(len as usize);
		for i in 0..len {
			let Some(item) = arr.get_index(scope, i) else {
				return;
			};
			let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(item) else {
				if let Some(msg) =
					v8::String::new(scope, "Transfer list items must be detachable ArrayBuffers")
				{
					throw_data_clone_exception(scope, msg);
				}
				return;
			};
			if ab.was_detached() || !ab.is_detachable() {
				if let Some(msg) =
					v8::String::new(scope, "ArrayBuffer in transfer list cannot be detached")
				{
					throw_data_clone_exception(scope, msg);
				}
				return;
			}
			if transferred
				.iter()
				.any(|existing| existing.same_value(ab.into()))
			{
				if let Some(msg) = v8::String::new(scope, "Duplicate ArrayBuffer in transfer list") {
					throw_data_clone_exception(scope, msg);
				}
				return;
			}
			transferred.push(ab);
		}
	}

	let shared_cell = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
	struct RcCloneSerializer(
		std::rc::Rc<std::cell::RefCell<Vec<v8::Global<v8::SharedArrayBuffer>>>>,
	);
	impl v8::ValueSerializerImpl for RcCloneSerializer {
		fn throw_data_clone_error<'s>(
			&self,
			scope: &mut v8::PinScope<'s, '_>,
			message: v8::Local<'s, v8::String>,
		) {
			throw_data_clone_exception(scope, message);
		}

		fn get_shared_array_buffer_id<'s>(
			&self,
			scope: &mut v8::PinScope<'s, '_>,
			shared_array_buffer: v8::Local<'s, v8::SharedArrayBuffer>,
		) -> Option<u32> {
			let mut list = self.0.borrow_mut();
			let id = u32::try_from(list.len()).ok()?;
			list.push(v8::Global::new(scope, shared_array_buffer));
			Some(id)
		}
	}

	let serializer = v8::ValueSerializer::new(
		scope,
		Box::new(RcCloneSerializer(std::rc::Rc::clone(&shared_cell))),
	);
	serializer.write_header();
	for (idx, &ab) in transferred.iter().enumerate() {
		if let Ok(id) = u32::try_from(idx) {
			serializer.transfer_array_buffer(id, ab);
		}
	}
	if serializer.write_value(context, value) != Some(true) {
		return;
	}
	let bytes = serializer.release();
	drop(serializer);
	let max_bytes = utf8_codec_limit(scope);
	if bytes.len() > max_bytes {
		throw_range_error(scope, "structuredClone() payload exceeds V8 memory limit");
		return;
	}

	// Move BackingStores from transferred ArrayBuffers and detach the originals.
	let mut transferred_stores = Vec::with_capacity(transferred.len());
	for ab in transferred {
		let store = ab.get_backing_store();
		let _ = ab.detach(None);
		transferred_stores.push(store);
	}

	let shared_buffers = std::mem::take(&mut *shared_cell.borrow_mut());
	let deserializer =
		v8::ValueDeserializer::new(scope, Box::new(CloneDeserializer { shared_buffers }), &bytes);
	if deserializer.read_header(context) != Some(true) {
		throw_type_error(scope, "structuredClone() failed to read serialized header");
		return;
	}
	for (idx, store) in transferred_stores.into_iter().enumerate() {
		if let Ok(id) = u32::try_from(idx) {
			let new_ab = v8::ArrayBuffer::with_backing_store(scope, &store);
			deserializer.transfer_array_buffer(id, new_ab);
		}
	}
	if let Some(cloned) = deserializer.read_value(context) {
		rv.set(cloned);
	}
}

fn cb_random_bytes(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(args.get(0)) else {
		throw_type_error(scope, "crypto.getRandomValues() expects an integer TypedArray");
		return;
	};
	let byte_len = view.byte_length();
	if byte_len > MAX_RANDOM_BYTES {
		throw_range_error(scope, "crypto.getRandomValues() quota exceeded (max 65536 bytes)");
		return;
	}
	if byte_len > 0 {
		let mut buf = vec![0u8; byte_len];
		if let Err(msg) = fill_os_random(&mut buf) {
			throw_type_error(scope, msg);
			return;
		}
		let Some(ab) = view.buffer(scope) else {
			throw_type_error(scope, "crypto.getRandomValues() buffer is detached");
			return;
		};
		let offset = view.byte_offset();
		let bs = ab.get_backing_store();
		if offset.saturating_add(byte_len) > bs.len() {
			throw_type_error(scope, "crypto.getRandomValues() view out of bounds");
			return;
		}
		for (slot, &b) in bs[offset..offset + byte_len].iter().zip(&buf) {
			slot.set(b);
		}
	}
	rv.set(view.into());
}

fn bytes_to_array_buffer<'s>(
	scope: &v8::PinScope<'s, '_>,
	bytes: &[u8],
) -> Option<v8::Local<'s, v8::ArrayBuffer>> {
	if bytes.len() > bridge_state(scope).ab_remaining() {
		throw_range_error(scope, "Output exceeds V8 ArrayBuffer memory limit");
		return None;
	}
	let ab = v8::ArrayBuffer::new(scope, bytes.len());
	if !bytes.is_empty() {
		let bs = ab.get_backing_store();
		for (slot, &b) in bs.iter().zip(bytes) {
			slot.set(b);
		}
	}
	Some(ab)
}

fn read_view_bytes(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	label: &str,
) -> Option<Vec<u8>> {
	let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(val) else {
		throw_type_error(scope, &format!("{label} expects an ArrayBuffer or ArrayBufferView"));
		return None;
	};
	let byte_len = view.byte_length();
	if byte_len > utf8_codec_limit(scope) {
		throw_range_error(scope, &format!("{label} input exceeds V8 memory limit"));
		return None;
	}
	let mut buf = vec![0u8; byte_len];
	view.copy_contents(&mut buf);
	Some(buf)
}

fn cb_hash(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let mut alg_buf = [0u8; 32];
	let Some(alg_bytes) = read_short_v8_utf8(scope, args.get(0), &mut alg_buf) else {
		throw_type_error(scope, "Unsupported hash algorithm");
		return;
	};
	let Ok(alg_str) = std::str::from_utf8(alg_bytes) else {
		throw_type_error(scope, "Unsupported hash algorithm");
		return;
	};
	let Some(alg) = HashAlg::parse(alg_str) else {
		throw_type_error(scope, &format!("Unsupported hash algorithm: {alg_str}"));
		return;
	};
	let Some(buf) = read_view_bytes(scope, args.get(1), "hash()") else {
		return;
	};
	let digest = hash_digest(alg, &buf);
	if let Some(ab) = bytes_to_array_buffer(scope, &digest) {
		rv.set(ab.into());
	}
}

fn cb_hmac(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let mut alg_buf = [0u8; 32];
	let Some(alg_bytes) = read_short_v8_utf8(scope, args.get(0), &mut alg_buf) else {
		throw_type_error(scope, "Unsupported HMAC hash algorithm");
		return;
	};
	let Ok(alg_str) = std::str::from_utf8(alg_bytes) else {
		throw_type_error(scope, "Unsupported HMAC hash algorithm");
		return;
	};
	let Some(alg) = HashAlg::parse(alg_str) else {
		throw_type_error(scope, &format!("Unsupported HMAC hash algorithm: {alg_str}"));
		return;
	};
	let Some(key) = read_view_bytes(scope, args.get(1), "hmac() key") else {
		return;
	};
	let Some(data) = read_view_bytes(scope, args.get(2), "hmac() data") else {
		return;
	};
	let mac = hmac_digest(alg, &key, &data);
	if let Some(ab) = bytes_to_array_buffer(scope, &mac) {
		rv.set(ab.into());
	}
}

fn cb_zlib_compress(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let mut fmt_buf = [0u8; 32];
	let Some(fmt_bytes) = read_short_v8_utf8(scope, args.get(0), &mut fmt_buf) else {
		throw_type_error(scope, "Unsupported compression format");
		return;
	};
	let Ok(fmt) = std::str::from_utf8(fmt_bytes) else {
		throw_type_error(scope, "Unsupported compression format");
		return;
	};
	let Some(data) = read_view_bytes(scope, args.get(1), "zlibCompress()") else {
		return;
	};
	let max_out = utf8_codec_limit(scope).min(bridge_state(scope).ab_remaining());
	match zlib_compress(fmt, &data, max_out) {
		Ok(out) => {
			if let Some(ab) = bytes_to_array_buffer(scope, &out) {
				rv.set(ab.into());
			}
		},
		Err(ZlibError::Range(msg)) => throw_range_error(scope, msg),
		Err(ZlibError::Type(msg)) => throw_type_error(scope, &msg),
	}
}

fn cb_zlib_decompress(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let mut fmt_buf = [0u8; 32];
	let Some(fmt_bytes) = read_short_v8_utf8(scope, args.get(0), &mut fmt_buf) else {
		throw_type_error(scope, "Unsupported decompression format");
		return;
	};
	let Ok(fmt) = std::str::from_utf8(fmt_bytes) else {
		throw_type_error(scope, "Unsupported decompression format");
		return;
	};
	let Some(data) = read_view_bytes(scope, args.get(1), "zlibDecompress()") else {
		return;
	};
	let max_out = utf8_codec_limit(scope).min(bridge_state(scope).ab_remaining());
	match zlib_decompress(fmt, &data, max_out) {
		Ok(out) => {
			if let Some(ab) = bytes_to_array_buffer(scope, &out) {
				rv.set(ab.into());
			}
		},
		Err(ZlibError::Range(msg)) => throw_range_error(scope, msg),
		Err(ZlibError::Type(msg)) => throw_type_error(scope, &msg),
	}
}

fn cb_set_timer(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Ok(func) = v8::Local::<v8::Function>::try_from(args.get(0)) else {
		throw_type_error(scope, "Timer callback must be a function");
		return;
	};
	let raw_delay = args.get(1).number_value(scope).unwrap_or(0.0);
	let delay_ms = if raw_delay.is_finite() && raw_delay > 0.0 {
		#[allow(
			clippy::cast_possible_truncation,
			clippy::cast_sign_loss,
			reason = "clamped to finite non-negative integer range 0..=86_400_000"
		)]
		{
			raw_delay.floor().min(86_400_000.0) as u64
		}
	} else {
		0
	};
	let repeat = args.get(2).boolean_value(scope);
	let mut cb_args = Vec::new();
	if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(3)) {
		let len = arr.length().min(64);
		cb_args.reserve(len as usize);
		for i in 0..len {
			if let Some(val) = arr.get_index(scope, i) {
				cb_args.push(v8::Global::new(scope, val));
			}
		}
	}
	let cb_global = v8::Global::new(scope, func);
	match bridge_state_mut(scope).schedule_timer(cb_global, cb_args, delay_ms, repeat) {
		Ok(id) => rv.set_uint32(id),
		Err(msg) => throw_range_error(scope, msg),
	}
}

fn cb_clear_timer(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	if let Some(id) = args.get(0).uint32_value(scope) {
		bridge_state_mut(scope).cancel_timer(id);
	}
}
