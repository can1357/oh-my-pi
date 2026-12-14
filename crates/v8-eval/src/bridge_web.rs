//! Local (non-IPC) Web Platform, codec, crypto, zlib, YAML, timer, and V8
//! introspection callbacks bound onto the private bootstrap bridge.

use std::borrow::Cow;

use url::Url;

use crate::{
	allocator::{CloneAllocGuard, suspend_clone_alloc_guard},
	bridge::bind_fn,
	crypto::{HashAlg, StreamHasher, ZlibError, ZlibStream, fill_os_random, timing_safe_equal},
	format::inspect_v8_value,
	protocol::BoundedWriter,
	state::{MAX_TIMER_DELAY_MS, NativeHandle, bridge_state, bridge_state_mut},
	v8_util::{set_str_prop, throw_range_error, throw_type_error},
	web_api::{
		decode_chunk_with_decoder, file_url_to_path, mutate_url, new_text_decoder, parse_url,
		path_to_file_url, resolve_encoding,
	},
};

const MIN_YAML_BYTES: usize = 512 * 1024;
const MAX_YAML_BYTES: usize = 4 * 1024 * 1024;
const MIN_UTF8_CODEC_BYTES: usize = 2 * 1024 * 1024;
const MAX_UTF8_CODEC_BYTES: usize = 16 * 1024 * 1024;
const MAX_RANDOM_BYTES: usize = 65_536;
const MAX_TRANSFER_LIST_LEN: usize = 1024;
const MAX_URL_INPUT_BYTES: usize = 256 * 1024;
const MAX_SHORT_ARG_BYTES: usize = 256;

/// Bind all local Web/Node native callbacks onto the private bridge object.
pub(crate) fn bind_web_callbacks(
	scope: &mut v8::PinScope<'_, '_>,
	bridge: v8::Local<'_, v8::Object>,
) -> Result<(), String> {
	bind_fn(scope, bridge, "utf8Encode", cb_utf8_encode)?;
	bind_fn(scope, bridge, "utf8EncodeInto", cb_utf8_encode_into)?;
	bind_fn(scope, bridge, "latin1Decode", cb_latin1_decode)?;
	bind_fn(scope, bridge, "textEncodingName", cb_text_encoding_name)?;
	bind_fn(scope, bridge, "textDecode", cb_text_decode)?;
	bind_fn(scope, bridge, "yamlParse", cb_yaml_parse)?;
	bind_fn(scope, bridge, "yamlStringify", cb_yaml_stringify)?;
	bind_fn(scope, bridge, "queueMicrotask", cb_queue_microtask)?;
	bind_fn(scope, bridge, "structuredClone", cb_structured_clone)?;
	bind_fn(scope, bridge, "performanceNow", cb_performance_now)?;
	bind_fn(scope, bridge, "randomBytes", cb_random_bytes)?;
	bind_fn(scope, bridge, "setTimer", cb_set_timer)?;
	bind_fn(scope, bridge, "clearTimer", cb_clear_timer)?;
	bind_fn(scope, bridge, "parseUrl", cb_parse_url)?;
	bind_fn(scope, bridge, "mutateUrl", cb_mutate_url)?;
	bind_fn(scope, bridge, "fileUrlToPath", cb_file_url_to_path)?;
	bind_fn(scope, bridge, "pathToFileUrl", cb_path_to_file_url)?;
	bind_fn(scope, bridge, "zlibStreamStep", cb_zlib_stream_step)?;
	bind_fn(scope, bridge, "inspectValue", cb_inspect_value)?;
	bind_fn(scope, bridge, "v8TypeCheck", cb_v8_type_check)?;
	bind_fn(scope, bridge, "hashCreate", cb_hash_create)?;
	bind_fn(scope, bridge, "hashUpdate", cb_hash_update)?;
	bind_fn(scope, bridge, "hashDigest", cb_hash_digest)?;
	bind_fn(scope, bridge, "timingSafeEqual", cb_timing_safe_equal)?;
	bind_fn(scope, bridge, "releaseHandle", cb_release_handle)?;
	Ok(())
}

enum WebErr {
	Type(Cow<'static, str>),
	Range(Cow<'static, str>),
	Syntax(String),
	DataClone(&'static str),
	Propagate,
}

impl WebErr {
	fn type_err(msg: impl Into<Cow<'static, str>>) -> Self {
		Self::Type(msg.into())
	}

	fn range_err(msg: impl Into<Cow<'static, str>>) -> Self {
		Self::Range(msg.into())
	}
}

impl From<ZlibError> for WebErr {
	fn from(err: ZlibError) -> Self {
		match err {
			ZlibError::Range(msg) => Self::Range(Cow::Borrowed(msg)),
			ZlibError::Type(msg) => Self::Type(Cow::Owned(msg)),
		}
	}
}

fn run_web_cb<'s, 'i>(
	scope: &mut v8::PinScope<'s, 'i>,
	f: impl FnOnce(&mut v8::PinScope<'s, 'i>) -> Result<(), WebErr>,
) {
	let _suspend = suspend_clone_alloc_guard();
	if let Err(err) = f(scope) {
		match err {
			WebErr::Type(msg) => throw_type_error(scope, &msg),
			WebErr::Range(msg) => throw_range_error(scope, &msg),
			WebErr::Syntax(msg) => {
				if let Some(s) = v8::String::new(scope, &msg) {
					let exc = v8::Exception::syntax_error(scope, s);
					scope.throw_exception(exc);
				}
			},
			WebErr::DataClone(msg) => {
				if let Some(s) = v8::String::new(scope, msg) {
					throw_data_clone_exception(scope, s);
				}
			},
			WebErr::Propagate => {},
		}
	}
}

fn stream_step_result<'s>(
	scope: &v8::PinScope<'s, '_>,
	output: v8::Local<'_, v8::Value>,
	next_id: u32,
) -> v8::Local<'s, v8::Array> {
	let out = v8::Array::new(scope, 2);
	out.set_index(scope, 0, output);
	let id_val = v8::Integer::new_from_unsigned(scope, next_id);
	out.set_index(scope, 1, id_val.into());
	out
}

fn utf8_codec_limit(scope: &v8::PinScope<'_, '_>) -> usize {
	(bridge_state(scope).max_heap_bytes() / 8).clamp(MIN_UTF8_CODEC_BYTES, MAX_UTF8_CODEC_BYTES)
}

fn read_limited_web_string(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_bytes: usize,
	label: &str,
) -> Result<String, WebErr> {
	let s = val.to_string(scope).ok_or(WebErr::Propagate)?;
	if s.utf8_length(scope) > max_bytes {
		return Err(WebErr::range_err(format!("{label} exceeds {max_bytes} byte V8 memory limit")));
	}
	Ok(s.to_rust_string_lossy(scope))
}

fn bytes_to_array_buffer<'s>(
	scope: &v8::PinScope<'s, '_>,
	bytes: &[u8],
) -> Result<v8::Local<'s, v8::ArrayBuffer>, WebErr> {
	if bytes.len() > bridge_state(scope).ab_remaining() {
		return Err(WebErr::range_err("Output exceeds V8 ArrayBuffer memory limit"));
	}
	let ab = v8::ArrayBuffer::new(scope, bytes.len());
	if !bytes.is_empty() {
		let bs = ab.get_backing_store();
		for (slot, &b) in bs.iter().zip(bytes) {
			slot.set(b);
		}
	}
	Ok(ab)
}

fn read_view_bytes(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	label: &str,
) -> Result<Vec<u8>, WebErr> {
	let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(val) else {
		return Err(WebErr::type_err(format!("{label} expects an ArrayBuffer or ArrayBufferView")));
	};
	let byte_len = view.byte_length();
	if byte_len > utf8_codec_limit(scope) {
		return Err(WebErr::range_err(format!("{label} input exceeds V8 memory limit")));
	}
	let mut buf = vec![0u8; byte_len];
	view.copy_contents(&mut buf);
	Ok(buf)
}

fn write_view_bytes(
	scope: &v8::PinScope<'_, '_>,
	view: v8::Local<'_, v8::ArrayBufferView>,
	bytes: &[u8],
	label: &str,
) -> Result<(), WebErr> {
	if bytes.is_empty() {
		return Ok(());
	}
	let Some(ab) = view.buffer(scope) else {
		return Err(WebErr::type_err(format!("{label} buffer is detached")));
	};
	let offset = view.byte_offset();
	let bs = ab.get_backing_store();
	if offset.saturating_add(bytes.len()) > bs.len() {
		return Err(WebErr::type_err(format!("{label} out of bounds")));
	}
	for (slot, &b) in bs[offset..offset + bytes.len()].iter().zip(bytes) {
		slot.set(b);
	}
	Ok(())
}

// ─── UTF-8 / Latin-1 / TextDecoder ───────────────────────────────────────────

fn cb_utf8_encode(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let s = args.get(0).to_string(scope).ok_or(WebErr::Propagate)?;
		let utf8_len = s.utf8_length(scope);
		if utf8_len > utf8_codec_limit(scope) || utf8_len > bridge_state(scope).ab_remaining() {
			return Err(WebErr::range_err("TextEncoder.encode() exceeds V8 ArrayBuffer memory limit"));
		}
		let mut buf = vec![0u8; utf8_len];
		let written = if utf8_len > 0 {
			s.write_utf8_v2(scope, &mut buf, v8::WriteFlags::kReplaceInvalidUtf8, None)
		} else {
			0
		};
		let ab = bytes_to_array_buffer(scope, &buf[..written])?;
		let arr = v8::Uint8Array::new(scope, ab, 0, written)
			.ok_or_else(|| WebErr::type_err("Failed to allocate Uint8Array"))?;
		rv.set(arr.into());
		Ok(())
	});
}

fn cb_utf8_encode_into(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let s = args.get(0).to_string(scope).ok_or(WebErr::Propagate)?;
		if s.utf8_length(scope) > utf8_codec_limit(scope) {
			return Err(WebErr::range_err("TextEncoder.encodeInto() input exceeds V8 memory limit"));
		}
		let Ok(view) = v8::Local::<v8::Uint8Array>::try_from(args.get(1)) else {
			return Err(WebErr::type_err("TextEncoder.encodeInto() destination must be a Uint8Array"));
		};
		let dest_len = view.byte_length();
		let mut read = 0usize;
		let written = if dest_len == 0 || s.length() == 0 {
			0
		} else {
			let Some(ab) = view.buffer(scope) else {
				return Err(WebErr::type_err(
					"TextEncoder.encodeInto() destination buffer is detached",
				));
			};
			let offset = view.byte_offset();
			let bs = ab.get_backing_store();
			if offset
				.checked_add(dest_len)
				.is_none_or(|end| end > bs.byte_length())
			{
				return Err(WebErr::type_err("TextEncoder.encodeInto() destination out of bounds"));
			}
			let Some(data) = bs.data() else {
				return Err(WebErr::type_err("TextEncoder.encodeInto() destination out of bounds"));
			};
			// SAFETY: Cannot avoid `unsafe`: `v8::BackingStore` exposes only raw
			// `data()` / `&[Cell<u8>]`, whereas `v8::String::write_utf8_v2` writes
			// into `&mut [u8]`. Sound because `bs` keeps the off-heap backing
			// store alive across the call, `offset + dest_len <= bs.byte_length()`
			// is verified above, no other reference to `bs` exists in this
			// single-threaded isolate, and `write_utf8_v2` never executes JS or
			// detaches/resizes `ab`.
			let dst = unsafe {
				std::slice::from_raw_parts_mut(data.as_ptr().cast::<u8>().add(offset), dest_len)
			};
			s.write_utf8_v2(scope, dst, v8::WriteFlags::kReplaceInvalidUtf8, Some(&mut read))
		};
		let out = v8::Object::new(scope);
		if let Some(k) = v8::String::new(scope, "read") {
			let v = v8::Number::new(scope, read as f64);
			out.set(scope, k.into(), v.into());
		}
		if let Some(k) = v8::String::new(scope, "written") {
			let v = v8::Number::new(scope, written as f64);
			out.set(scope, k.into(), v.into());
		}
		rv.set(out.into());
		Ok(())
	});
}

fn cb_latin1_decode(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let bytes = read_view_bytes(scope, args.get(0), "latin1Decode()")?;
		if let Some(s) = v8::String::new_from_one_byte(scope, &bytes, v8::NewStringType::Normal) {
			rv.set(s.into());
		}
		Ok(())
	});
}

fn resolve_encoding_arg(
	scope: &v8::PinScope<'_, '_>,
	arg: v8::Local<'_, v8::Value>,
) -> Result<&'static encoding_rs::Encoding, WebErr> {
	let label = read_limited_web_string(scope, arg, MAX_SHORT_ARG_BYTES, "Encoding label")?;
	resolve_encoding(&label).ok_or_else(|| {
		WebErr::range_err(format!("The encoding label provided ('{label}') is invalid."))
	})
}

fn cb_text_encoding_name(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let enc = resolve_encoding_arg(scope, args.get(0))?;
		if let Some(s) = v8::String::new(scope, &enc.name().to_ascii_lowercase()) {
			rv.set(s.into());
		}
		Ok(())
	});
}

fn cb_text_decode(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let bytes = read_view_bytes(scope, args.get(0), "TextDecoder.decode()")?;
		let fatal = args.get(2).boolean_value(scope);
		let ignore_bom = args.get(3).boolean_value(scope);
		let stream = args.get(4).boolean_value(scope);
		let existing_id = args.get(5).uint32_value(scope).unwrap_or(0);

		let (decoded, new_decoder, used_existing) = if let Some(NativeHandle::Decoder(decoder)) =
			bridge_state_mut(scope).get_handle_mut(existing_id)
		{
			let decoded =
				decode_chunk_with_decoder(decoder, &bytes, fatal, !stream).map_err(WebErr::type_err)?;
			(decoded, None, true)
		} else {
			let enc = resolve_encoding_arg(scope, args.get(1))?;
			let mut decoder = new_text_decoder(enc, ignore_bom);
			let decoded = decode_chunk_with_decoder(&mut decoder, &bytes, fatal, !stream)
				.map_err(WebErr::type_err)?;
			(decoded, stream.then_some(decoder), false)
		};

		let decoded_v8 = v8::String::new(scope, &decoded)
			.ok_or_else(|| WebErr::range_err("TextDecoder output exceeds V8 string limit"))?;
		let next_id = if stream {
			match new_decoder {
				Some(decoder) => bridge_state_mut(scope)
					.insert_handle(NativeHandle::Decoder(decoder))
					.map_err(WebErr::range_err)?,
				None => existing_id,
			}
		} else {
			if used_existing {
				let _ = bridge_state_mut(scope).take_handle(existing_id);
			}
			0
		};
		let out = stream_step_result(scope, decoded_v8.into(), next_id);
		rv.set(out.into());
		Ok(())
	});
}

// ─── YAML ────────────────────────────────────────────────────────────────────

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

fn finish_bounded_v8_string<'s, E: std::fmt::Display>(
	scope: &v8::PinScope<'s, '_>,
	max_bytes: usize,
	label: &str,
	write: impl FnOnce(&mut BoundedWriter<Vec<u8>>) -> Result<(), E>,
) -> Result<v8::Local<'s, v8::String>, WebErr> {
	let mut writer = BoundedWriter::new(Vec::new(), max_bytes);
	if let Err(err) = write(&mut writer) {
		return Err(if writer.is_exceeded() {
			WebErr::range_err(format!("{label} output exceeds V8 memory limit"))
		} else {
			WebErr::type_err(format!("{label} failed: {err}"))
		});
	}
	let text = String::from_utf8(writer.into_inner())
		.map_err(|_| WebErr::type_err(format!("{label} produced invalid UTF-8")))?;
	v8::String::new(scope, &text)
		.ok_or_else(|| WebErr::range_err(format!("{label} output exceeds V8 string limit")))
}

fn cb_yaml_parse(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let s = args.get(0).to_string(scope).ok_or(WebErr::Propagate)?;
		let (max_bytes, max_nodes) = yaml_limits(scope);
		if s.utf8_length(scope) > max_bytes {
			return Err(WebErr::range_err("YAML.parse() input exceeds V8 memory limit"));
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
		let value: serde_json::Value = serde_saphyr::from_str_with_options(&text, options)
			.map_err(|err| WebErr::Syntax(format!("YAML.parse failed: {err}")))?;
		let json_str = finish_bounded_v8_string(scope, max_bytes, "YAML.parse()", |w| {
			serde_json::to_writer(w, &value)
		})?;
		let parsed = v8::json::parse(scope, json_str).ok_or(WebErr::Propagate)?;
		rv.set(parsed);
		Ok(())
	});
}

fn cb_yaml_stringify(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let json_str = v8::json::stringify(scope, args.get(0))
			.ok_or_else(|| WebErr::type_err("YAML.stringify() value could not be serialized"))?;
		let (max_bytes, max_nodes) = yaml_limits(scope);
		if json_str.utf8_length(scope) > max_bytes {
			return Err(WebErr::range_err("YAML.stringify() input exceeds V8 memory limit"));
		}
		let json = json_str.to_rust_string_lossy(scope);
		let value: serde_json::Value = serde_json::from_str(&json)
			.map_err(|err| WebErr::type_err(format!("YAML.stringify() failed: {err}")))?;
		if !json_value_within_node_limit(&value, max_nodes) {
			return Err(WebErr::range_err("YAML.stringify() value exceeds V8 node limit"));
		}
		let out = finish_bounded_v8_string(scope, max_bytes, "YAML.stringify()", |w| {
			serde_saphyr::to_io_writer(w, &value)
		})?;
		rv.set(out.into());
		Ok(())
	});
}

// ─── Microtasks, Timers, Performance & structuredClone ───────────────────────

fn cb_queue_microtask(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let Ok(func) = v8::Local::<v8::Function>::try_from(args.get(0)) else {
			return Err(WebErr::type_err("queueMicrotask() expects a function"));
		};
		scope.enqueue_microtask(func);
		Ok(())
	});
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

	run_web_cb(scope, |scope| {
		let value = args.get(0);
		let context = scope.get_current_context();

		let mut transferred: Vec<v8::Local<'_, v8::ArrayBuffer>> = Vec::new();
		if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(1)) {
			let len = arr.length();
			if len as usize > MAX_TRANSFER_LIST_LEN {
				return Err(WebErr::range_err(
					"structuredClone() transfer list exceeds maximum length",
				));
			}
			transferred.reserve((len as usize).min(64));
			for i in 0..len {
				if scope.is_execution_terminating() {
					return Err(WebErr::Propagate);
				}
				let item = arr.get_index(scope, i).ok_or(WebErr::Propagate)?;
				let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(item) else {
					return Err(WebErr::DataClone(
						"Transfer list items must be detachable ArrayBuffers",
					));
				};
				if ab.was_detached() || !ab.is_detachable() {
					return Err(WebErr::DataClone("ArrayBuffer in transfer list cannot be detached"));
				}
				if transferred
					.iter()
					.any(|existing| existing.same_value(ab.into()))
				{
					return Err(WebErr::DataClone("Duplicate ArrayBuffer in transfer list"));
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

		let max_bytes = utf8_codec_limit(scope);
		let clone_alloc_cap = max_bytes.saturating_mul(2).saturating_add(64 * 1024);
		let write_result = {
			let _alloc_guard = CloneAllocGuard::enter(clone_alloc_cap);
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
			let ok = serializer.write_value(context, value) == Some(true);
			let bytes = ok.then(|| serializer.release());
			drop(serializer);
			bytes
		};
		let Some(bytes) = write_result else {
			return Err(WebErr::Propagate);
		};
		if bytes.len() > max_bytes {
			return Err(WebErr::range_err("structuredClone() payload exceeds V8 memory limit"));
		}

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
			return Err(WebErr::type_err("structuredClone() failed to read serialized header"));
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
		Ok(())
	});
}

fn cb_set_timer(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let Ok(func) = v8::Local::<v8::Function>::try_from(args.get(0)) else {
			return Err(WebErr::type_err("Timer callback must be a function"));
		};
		let raw_delay = args.get(1).number_value(scope).unwrap_or(0.0);
		let delay_ms = if raw_delay.is_finite() && raw_delay > 0.0 {
			raw_delay.floor().min(MAX_TIMER_DELAY_MS as f64) as u64
		} else {
			0
		};
		let repeat = args.get(2).boolean_value(scope);
		let mut cb_args = Vec::new();
		if let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(3)) {
			let len = arr.length().min(64);
			cb_args.reserve(len as usize);
			for i in 0..len {
				if scope.is_execution_terminating() {
					return Err(WebErr::Propagate);
				}
				if let Some(val) = arr.get_index(scope, i) {
					cb_args.push(v8::Global::new(scope, val));
				}
			}
		}
		let cb_global = v8::Global::new(scope, func);
		let id = bridge_state_mut(scope)
			.schedule_timer(cb_global, cb_args, delay_ms, repeat)
			.map_err(WebErr::range_err)?;
		rv.set_uint32(id);
		Ok(())
	});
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

// ─── URL ─────────────────────────────────────────────────────────────────────

fn url_to_v8_obj<'s>(scope: &v8::PinScope<'s, '_>, url: &Url) -> v8::Local<'s, v8::Object> {
	let obj = v8::Object::new(scope);
	let hostname = url.host_str().unwrap_or("");
	set_str_prop(scope, obj, "href", url.as_str());
	set_str_prop(scope, obj, "origin", &url.origin().ascii_serialization());
	set_str_prop(scope, obj, "protocol", &format!("{}:", url.scheme()));
	set_str_prop(scope, obj, "username", url.username());
	set_str_prop(scope, obj, "password", url.password().unwrap_or(""));
	set_str_prop(scope, obj, "hostname", hostname);
	if let Some(p) = url.port() {
		let port = p.to_string();
		set_str_prop(scope, obj, "host", &format!("{hostname}:{port}"));
		set_str_prop(scope, obj, "port", &port);
	} else {
		set_str_prop(scope, obj, "host", hostname);
		set_str_prop(scope, obj, "port", "");
	}
	set_str_prop(scope, obj, "pathname", url.path());
	if let Some(q) = url.query().filter(|q| !q.is_empty()) {
		set_str_prop(scope, obj, "search", &format!("?{q}"));
	} else {
		set_str_prop(scope, obj, "search", "");
	}
	if let Some(f) = url.fragment().filter(|f| !f.is_empty()) {
		set_str_prop(scope, obj, "hash", &format!("#{f}"));
	} else {
		set_str_prop(scope, obj, "hash", "");
	}
	obj
}

fn cb_parse_url(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let input = read_limited_web_string(scope, args.get(0), MAX_URL_INPUT_BYTES, "URL input")?;
		let base_val = args.get(1);
		let base = if base_val.is_undefined() || base_val.is_null() {
			None
		} else {
			Some(read_limited_web_string(scope, base_val, MAX_URL_INPUT_BYTES, "URL base")?)
		};
		let parsed = parse_url(&input, base.as_deref()).map_err(WebErr::type_err)?;
		let obj = url_to_v8_obj(scope, &parsed);
		rv.set(obj.into());
		Ok(())
	});
}

fn cb_mutate_url(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let href = read_limited_web_string(scope, args.get(0), MAX_URL_INPUT_BYTES, "URL href")?;
		let field = read_limited_web_string(scope, args.get(1), MAX_SHORT_ARG_BYTES, "URL field")?;
		let value = read_limited_web_string(scope, args.get(2), MAX_URL_INPUT_BYTES, "URL value")?;
		let parsed = mutate_url(&href, &field, &value).map_err(WebErr::type_err)?;
		let obj = url_to_v8_obj(scope, &parsed);
		rv.set(obj.into());
		Ok(())
	});
}

fn run_str_transform_cb(
	scope: &mut v8::PinScope<'_, '_>,
	args: &v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
	f: impl FnOnce(&str) -> Result<String, String>,
) {
	run_web_cb(scope, |scope| {
		let input = read_limited_web_string(scope, args.get(0), MAX_URL_INPUT_BYTES, "URL/path")?;
		let out = f(&input).map_err(WebErr::type_err)?;
		if let Some(s) = v8::String::new(scope, &out) {
			rv.set(s.into());
		}
		Ok(())
	});
}

fn cb_file_url_to_path(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	rv: v8::ReturnValue,
) {
	run_str_transform_cb(scope, &args, rv, file_url_to_path);
}

fn cb_path_to_file_url(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	rv: v8::ReturnValue,
) {
	run_str_transform_cb(scope, &args, rv, path_to_file_url);
}

// ─── Zlib, Crypto, Introspection & Handle Cleanup ────────────────────────────

fn cb_zlib_stream_step(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let compress = args.get(1).boolean_value(scope);
		let chunk_arg = args.get(2);
		let finish = args.get(3).boolean_value(scope);
		let existing_id = args.get(4).uint32_value(scope).unwrap_or(0);
		let input = (!chunk_arg.is_null() && !chunk_arg.is_undefined())
			.then(|| read_view_bytes(scope, chunk_arg, "Compression/DecompressionStream"))
			.transpose()?;
		let new_zlib = |scope: &v8::PinScope<'_, '_>| -> Result<ZlibStream, WebErr> {
			let format =
				read_limited_web_string(scope, args.get(0), MAX_SHORT_ARG_BYTES, "Compression format")?;
			let max_out = utf8_codec_limit(scope).min(bridge_state(scope).ab_remaining());
			Ok(ZlibStream::new(&format, compress, max_out)?)
		};

		let (out_bytes, new_stream) = if finish {
			let taken = bridge_state_mut(scope).take_handle(existing_id);
			let mut stream = match taken {
				Some(NativeHandle::Zlib(s)) => *s,
				_ => new_zlib(scope)?,
			};
			if let Some(bytes) = &input {
				stream.write(bytes)?;
			}
			(stream.finish()?, None)
		} else if let Some(NativeHandle::Zlib(stream)) =
			bridge_state_mut(scope).get_handle_mut(existing_id)
		{
			if let Some(bytes) = &input {
				stream.write(bytes)?;
			}
			(stream.take_output(), None)
		} else {
			let mut stream = new_zlib(scope)?;
			if let Some(bytes) = &input {
				stream.write(bytes)?;
			}
			let bytes = stream.take_output();
			(bytes, Some(stream))
		};

		let ab = bytes_to_array_buffer(scope, &out_bytes)?;
		let next_id = if finish {
			0
		} else if let Some(stream) = new_stream {
			bridge_state_mut(scope)
				.insert_handle(NativeHandle::Zlib(Box::new(stream)))
				.map_err(WebErr::range_err)?
		} else {
			existing_id
		};
		let out = stream_step_result(scope, ab.into(), next_id);
		rv.set(out.into());
		Ok(())
	});
}

fn cb_random_bytes(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(args.get(0)) else {
			return Err(WebErr::type_err("crypto.getRandomValues() expects an integer TypedArray"));
		};
		let byte_len = view.byte_length();
		if byte_len > MAX_RANDOM_BYTES {
			return Err(WebErr::range_err(
				"crypto.getRandomValues() quota exceeded (max 65536 bytes)",
			));
		}
		if byte_len > 0 {
			let mut buf = vec![0u8; byte_len];
			fill_os_random(&mut buf).map_err(WebErr::type_err)?;
			write_view_bytes(scope, view, &buf, "crypto.getRandomValues() view")?;
		}
		rv.set(view.into());
		Ok(())
	});
}

fn cb_hash_create(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let alg_name =
			read_limited_web_string(scope, args.get(0), MAX_SHORT_ARG_BYTES, "Hash algorithm")?;
		let key_arg = args.get(1);
		let is_hmac = !key_arg.is_undefined() && !key_arg.is_null();
		let Some(alg) = HashAlg::parse(&alg_name) else {
			let label = if is_hmac { "HMAC" } else { "digest" };
			return Err(WebErr::type_err(format!("Unsupported {label} algorithm: {alg_name}")));
		};
		let key = if is_hmac {
			Some(read_view_bytes(scope, key_arg, "createHmac()")?)
		} else {
			None
		};
		let hasher = StreamHasher::new(alg, key.as_deref());
		let id = bridge_state_mut(scope)
			.insert_handle(NativeHandle::Hasher(hasher))
			.map_err(WebErr::range_err)?;
		rv.set(v8::Integer::new_from_unsigned(scope, id).into());
		Ok(())
	});
}

fn cb_hash_update(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let id = args.get(0).uint32_value(scope).unwrap_or(0);
		let data = read_view_bytes(scope, args.get(1), "Hash.update()")?;
		let Some(NativeHandle::Hasher(hasher)) = bridge_state_mut(scope).get_handle_mut(id) else {
			return Err(WebErr::type_err("Digest already called"));
		};
		hasher.update(&data);
		Ok(())
	});
}

fn cb_hash_digest(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let id = args.get(0).uint32_value(scope).unwrap_or(0);
		let Some(NativeHandle::Hasher(hasher)) = bridge_state_mut(scope).take_handle(id) else {
			return Err(WebErr::type_err("Digest already called"));
		};
		let digest = hasher.finalize();
		let ab = bytes_to_array_buffer(scope, &digest)?;
		rv.set(ab.into());
		Ok(())
	});
}

fn cb_timing_safe_equal(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	run_web_cb(scope, |scope| {
		let a = read_view_bytes(scope, args.get(0), "timingSafeEqual()")?;
		let b = read_view_bytes(scope, args.get(1), "timingSafeEqual()")?;
		if a.len() != b.len() {
			return Err(WebErr::range_err("Input buffers must have the same byte length"));
		}
		rv.set(v8::Boolean::new(scope, timing_safe_equal(&a, &b)).into());
		Ok(())
	});
}

fn cb_inspect_value<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	args: v8::FunctionCallbackArguments<'s>,
	mut rv: v8::ReturnValue,
) {
	let _suspend = suspend_clone_alloc_guard();
	let formatted = inspect_v8_value(scope, args.get(0));
	if let Some(s) = v8::String::new(scope, &formatted) {
		rv.set(s.into());
	}
}

fn cb_v8_type_check(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	mut rv: v8::ReturnValue,
) {
	let Some(op) = args.get(0).uint32_value(scope) else {
		rv.set(v8::Boolean::new(scope, false).into());
		return;
	};
	let val = args.get(1);
	let matched = match op {
		0 => val.is_date(),
		1 => val.is_reg_exp(),
		2 => val.is_map(),
		3 => val.is_set(),
		4 => val.is_promise(),
		5 => val.is_proxy(),
		6 => val.is_uint8_array(),
		7 => val.is_array_buffer(),
		8 => val.is_shared_array_buffer(),
		9 => val.is_array_buffer() || val.is_shared_array_buffer(),
		10 => val.is_typed_array(),
		11 => val.is_data_view(),
		12 => val.is_async_function(),
		13 => val.is_generator_function(),
		14 => val.is_weak_map(),
		15 => val.is_weak_set(),
		16 => {
			val.is_boolean_object()
				|| val.is_number_object()
				|| val.is_string_object()
				|| val.is_symbol_object()
				|| val.is_big_int_object()
		},
		_ => false,
	};
	rv.set(v8::Boolean::new(scope, matched).into());
}

fn cb_release_handle(
	scope: &mut v8::PinScope<'_, '_>,
	args: v8::FunctionCallbackArguments,
	_rv: v8::ReturnValue,
) {
	if let Some(id) = args.get(0).uint32_value(scope) {
		let _ = bridge_state_mut(scope).take_handle(id);
	}
}
