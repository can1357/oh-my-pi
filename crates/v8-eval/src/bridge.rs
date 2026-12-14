//! Prelude bootstrap/synchronization, host value-reply settlement, and all
//! native `cb_*` V8 callbacks bound onto the private bootstrap bridge.

use std::borrow::Cow;

use serde::Deserialize;

use crate::{
	bridge_web::bind_web_callbacks,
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
		script_origin, strip_terminal_escapes, throw_type_error, try_catch_message,
		v8_error_from_payload,
	},
};

const PRELUDE_JS: &str = include_str!("prelude.js");
const PRELUDE_WEB_JS: &str = include_str!("prelude_web.js");
const PRELUDE_STREAMS_JS: &str = include_str!("prelude_streams.js");
const NODE_BUILTINS_JS: &str = include_str!("node_builtins.js");
const MAX_STATUS_OP_BYTES: usize = 64;
const MAX_STATUS_TEXT_BYTES: usize = 64 * 1024;
const MAX_TOOL_NAME_BYTES: usize = 256;
const MAX_READ_PATH_BYTES: usize = 64 * 1024;
const MAX_CONSOLE_ARGS: usize = 10_000;
const WRITE_PAYLOAD_LIMIT_MSG: &str = "write() payload exceeds 15 MiB V8 protocol limit";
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
	bind_web_callbacks(scope, bridge)?;

	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	let hooks_val = eval_bootstrap_fn(&tc, PRELUDE_JS, "[omp-v8-prelude]", &[bridge.into()])?;
	let hooks_obj = v8::Local::<v8::Object>::try_from(hooks_val)
		.map_err(|_| "V8 prelude did not return a hooks object".to_string())?;
	let sync_key =
		v8::String::new(&tc, "syncPreludes").ok_or("Failed to allocate syncPreludes key")?;
	let sync_val = hooks_obj
		.get(&tc, sync_key.into())
		.ok_or("V8 prelude missing syncPreludes hook")?;
	let sync_fn = v8::Local::<v8::Function>::try_from(sync_val)
		.map_err(|_| "V8 prelude syncPreludes hook is not a function".to_string())?;
	let shared_key = v8::String::new(&tc, "shared").ok_or("Failed to allocate shared key")?;
	let shared_val = hooks_obj
		.get(&tc, shared_key.into())
		.ok_or("V8 prelude missing shared context")?;
	let shared_obj = v8::Local::<v8::Object>::try_from(shared_val)
		.map_err(|_| "V8 prelude shared context is not an object".to_string())?;

	let pair = [bridge.into(), shared_obj.into()];
	eval_bootstrap_fn(&tc, PRELUDE_WEB_JS, "[omp-v8-prelude-web]", &pair)?;
	eval_bootstrap_fn(&tc, PRELUDE_STREAMS_JS, "[omp-v8-prelude-streams]", &pair)?;

	let sync_global = v8::Global::new(&tc, sync_fn);
	let bridge_global = v8::Global::new(&tc, bridge);
	let shared_global = v8::Global::new(&tc, shared_obj);
	let state = bridge_state_mut(&mut tc);
	state.set_sync_preludes(sync_global);
	state.set_builtin_context(bridge_global, shared_global);
	Ok(())
}

/// Lazily compile `node_builtins.js` on the first `import("node:*")` and return
/// the cached `resolveBuiltin(canonicalKey)` function.
pub fn ensure_resolve_builtin<'s>(
	scope: &mut v8::PinScope<'s, '_>,
) -> Result<v8::Local<'s, v8::Function>, String> {
	if let Some(existing) = bridge_state(scope)
		.resolve_builtin()
		.map(|g| v8::Local::new(&*scope, g))
	{
		return Ok(existing);
	}
	let (bridge_global, shared_global) = bridge_state(scope)
		.builtin_context()
		.ok_or("Virtual module bootstrap context unavailable")?;
	let bridge = v8::Local::new(scope, &bridge_global);
	let shared = v8::Local::new(scope, &shared_global);
	let tc = std::pin::pin!(v8::TryCatch::new(scope));
	let mut tc = tc.init();
	let resolve_val = eval_bootstrap_fn(&tc, NODE_BUILTINS_JS, "[omp-v8-node-builtins]", &[
		bridge.into(),
		shared.into(),
	])?;
	let resolve_fn = v8::Local::<v8::Function>::try_from(resolve_val)
		.map_err(|_| "V8 node_builtins did not return a resolver function".to_string())?;
	let resolve_global = v8::Global::new(&tc, resolve_fn);
	let state = bridge_state_mut(&mut tc);
	state.set_resolve_builtin(resolve_global);
	state.clear_builtin_context();
	Ok(resolve_fn)
}

fn eval_bootstrap_fn<'s>(
	tc: &v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	source: &str,
	script_name: &str,
	args: &[v8::Local<'s, v8::Value>],
) -> Result<v8::Local<'s, v8::Value>, String> {
	let src =
		v8::String::new(tc, source).ok_or_else(|| format!("Failed to allocate {script_name}"))?;
	let name = v8::String::new(tc, script_name)
		.ok_or_else(|| format!("Failed to allocate {script_name}"))?;
	let origin = script_origin(tc, name, false);
	let script = v8::Script::compile(tc, src, Some(&origin))
		.ok_or_else(|| try_catch_message(tc, &format!("Failed to compile {script_name}")))?;
	let boot_val = script
		.run(tc)
		.ok_or_else(|| try_catch_message(tc, &format!("Failed to evaluate {script_name}")))?;
	let boot_fn = v8::Local::<v8::Function>::try_from(boot_val)
		.map_err(|_| format!("{script_name} did not return a bootstrap function"))?;
	let global = tc.get_current_context().global(tc);
	boot_fn
		.call(tc, global.into(), args)
		.ok_or_else(|| try_catch_message(tc, &format!("Failed to initialize {script_name}")))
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
	if let Some(sync_fn) = bridge_state(tc)
		.sync_preludes()
		.map(|g| v8::Local::new(&*tc, g))
	{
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
	value_json: Option<&str>,
) {
	let Some(raw) = value_json else {
		resolver.resolve(tc, v8::null(tc).into());
		return;
	};
	match json_to_v8(tc, raw) {
		Ok(val) => {
			resolver.resolve(tc, val);
		},
		Err(err_msg) => {
			if !tc.has_terminated() && !tc.is_execution_terminating() {
				let err_val = v8_error_from_payload(tc, &V8ErrorPayload::named("TypeError", err_msg));
				resolver.reject(tc, err_val);
			}
		},
	}
}

// ─── Internal Helpers ────────────────────────────────────────────────────────

pub(crate) fn bind_fn(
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
	let _suspend = crate::allocator::suspend_clone_alloc_guard();
	let promise = match build(scope) {
		Ok(op) => dispatch_bridge_promise(scope, PendingBridgeKind::Value, op),
		Err(BridgeArgError::RejectRange(msg)) => {
			reject_promise_with_error(scope, &V8ErrorPayload::named("RangeError", msg.into_owned()))
		},
		Err(BridgeArgError::ThrowType(msg)) => {
			throw_type_error(scope, &msg);
			return;
		},
		Err(BridgeArgError::PropagateV8) => return,
	};
	if let Some(promise) = promise {
		rv.set(promise.into());
	} else {
		throw_type_error(scope, "Failed to allocate PromiseResolver");
	}
}

// ─── Native Bridge Callbacks (`cb_*`) ────────────────────────────────────────

fn cb_console_log(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let _suspend = crate::allocator::suspend_clone_alloc_guard();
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
	let _suspend = crate::allocator::suspend_clone_alloc_guard();
	let columns = (args.length() > 1 && !args.get(1).is_undefined()).then(|| args.get(1));
	emit_table(scope, args.get(0), columns);
}

fn cb_status(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	let _suspend = crate::allocator::suspend_clone_alloc_guard();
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
		#[derive(Deserialize)]
		struct PreludeName<'a> {
			#[serde(borrow)]
			name: Option<Cow<'a, str>>,
		}
		let tool_args = parse_json_object_arg(scope, args.get(1))?;
		if name == "__prelude__"
			&& let Ok(PreludeName { name: Some(prelude_name) }) =
				serde_json::from_str::<PreludeName<'_>>(tool_args.as_str())
			&& contains_terminal_control(&prelude_name)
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
	let _suspend = crate::allocator::suspend_clone_alloc_guard();
	let global_val = v8::Global::new(scope, args.get(0));
	bridge_state_mut(scope).set_final_expr(global_val);
}
