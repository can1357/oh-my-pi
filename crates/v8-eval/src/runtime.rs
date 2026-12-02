//! Persistent V8 isolate lifecycle, near-heap-limit / Wasm callbacks, and
//! per-cell script/promise execution loop.

use std::{
	ffi::c_void,
	io,
	sync::{Arc, Once, mpsc::Receiver},
};

use crate::{
	allocator::{ArrayBufferBudget, bounded_allocator},
	bridge::{install_prelude, settle_value_reply, sync_preludes},
	format::{ConsoleLevel, emit_console_args},
	modules::{host_import_module_dynamically, settle_module_reply},
	protocol::{RunRequest, V8ErrorPayload, V8Inbound, V8Outbound},
	state::{BridgeState, PendingBridgeKind, RunControl, bridge_state, bridge_state_mut},
	v8_util::{
		extract_try_catch_error, format_js_value_error, script_origin, v8_error_from_payload,
	},
};

const NEAR_HEAP_HEADROOM_BYTES: usize = 16 * 1024 * 1024;
pub const MIN_HEAP_MB: u64 = 16;
pub const MAX_HEAP_MB: u64 = 2048;
static V8_INIT: Once = Once::new();

pub fn init_v8_platform() {
	V8_INIT.call_once(|| {
		// V8 152 rejects `--no-expose-wasm`; Wasm is disabled via
		// `disallow_wasm_codegen` and `delete globalThis.WebAssembly` in
		// `prelude.js`.
		v8::V8::set_flags_from_string(
			"--nominor_gc_task --single_threaded_gc --noconcurrent_recompilation \
			 --nolazy_compile_dispatcher --noparallel_reclaim_unmodified_wrappers",
		);
		let platform = v8::new_default_platform(1, false).make_shared();
		v8::V8::initialize_platform(platform);
		v8::V8::initialize();
	});
}

// SAFETY: `v8::NearHeapLimitCallback` is typed by the `v8` crate as an
// `unsafe extern "C" fn` taking a raw `*mut c_void` context pointer (no safe
// closure API exists).
unsafe extern "C" fn on_near_heap_limit(
	data: *mut c_void,
	current_heap_limit: usize,
	_initial_heap_limit: usize,
) -> usize {
	if !data.is_null() {
		// SAFETY: Cannot avoid `unsafe`: `data` is the raw `*mut c_void` context
		// passed to `Isolate::add_near_heap_limit_callback` from
		// `Arc::as_ptr(&control)`. Sound because `V8SandboxRuntime::drop` calls
		// `remove_near_heap_limit_callback` before `isolate` and `control` drop,
		// and `RunControl` uses atomic/mutex interior mutability (`Sync`).
		let control = unsafe { &*data.cast::<RunControl>() };
		if control.record_near_heap_limit() {
			return current_heap_limit;
		}
	}
	current_heap_limit.saturating_add(NEAR_HEAP_HEADROOM_BYTES)
}

// SAFETY: `v8::AllowWasmCodeGenerationCallback` is typed by the `v8` crate as
// `unsafe extern "C" fn(Local<Context>, Local<String>) -> bool`; the body is
// pure safe code returning `false`.
const unsafe extern "C" fn disallow_wasm_codegen(
	_context: v8::Local<v8::Context>,
	_source: v8::Local<v8::String>,
) -> bool {
	false
}

pub struct V8SandboxRuntime {
	// Drop order matters: `context` before `isolate`, `isolate` before
	// `control`.
	context:     v8::Global<v8::Context>,
	isolate:     v8::OwnedIsolate,
	control:     Arc<RunControl>,
	max_heap_mb: u64,
}

impl Drop for V8SandboxRuntime {
	fn drop(&mut self) {
		self
			.isolate
			.remove_near_heap_limit_callback(on_near_heap_limit, 0);
	}
}

impl V8SandboxRuntime {
	pub fn new(
		max_heap_mb: u64,
		emit: Box<dyn FnMut(V8Outbound) -> io::Result<()>>,
	) -> Result<Self, String> {
		init_v8_platform();
		let clamped_mb = max_heap_mb.clamp(MIN_HEAP_MB, MAX_HEAP_MB);
		let max_bytes = (clamped_mb as usize) * 1024 * 1024;
		let ab_budget = Arc::new(ArrayBufferBudget::new(max_bytes));
		let params = v8::CreateParams::default()
			.heap_limits(0, max_bytes)
			.array_buffer_allocator(bounded_allocator(Arc::clone(&ab_budget)))
			.allow_atomics_wait(false);
		let mut isolate = v8::Isolate::new(params);
		isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
		isolate.set_host_import_module_dynamically_callback(host_import_module_dynamically);
		isolate.set_allow_wasm_code_generation_callback(disallow_wasm_codegen);

		let control = Arc::new(RunControl::new(isolate.thread_safe_handle()));
		isolate.set_slot(BridgeState::new(ab_budget, max_bytes, Arc::clone(&control), emit));

		let context = {
			v8::scope!(let scope, &mut isolate);
			let context = v8::Context::new(scope, Default::default());
			let mut ctx_scope = v8::ContextScope::new(scope, context);
			install_prelude(&mut ctx_scope)?;
			v8::Global::new(&ctx_scope, context)
		};

		isolate
			.add_near_heap_limit_callback(on_near_heap_limit, Arc::as_ptr(&control).cast_mut().cast());
		Ok(Self { context, isolate, control, max_heap_mb: clamped_mb })
	}

	pub fn tracker(&self) -> Arc<RunControl> {
		Arc::clone(&self.control)
	}

	pub fn emit_outbound(&mut self, msg: V8Outbound) {
		bridge_state_mut(&mut self.isolate).emit(msg);
	}

	/// Execute a cell and emit its outbound `Result` frame. Returns `true` when
	/// the isolate must close.
	pub fn run_cell(&mut self, req: &RunRequest, rx: &Receiver<V8Inbound>) -> bool {
		self.control.begin_run(&req.run_id, &self.isolate);
		bridge_state_mut(&mut self.isolate).begin_active_run(&req.run_id, &req.filename);

		let outcome = self.run_cell_inner(req, rx);
		let was_cancelled = self.control.end_run();
		let mut should_close = bridge_state(&self.isolate).should_close();
		let outcome = if self.control.take_heap_limit_exceeded() {
			should_close = true;
			Err(V8ErrorPayload::named(
				"RangeError",
				format!("V8 isolate heap limit exceeded ({} MiB)", self.max_heap_mb),
			))
		} else if outcome.is_ok() && was_cancelled {
			Err(V8ErrorPayload::abort("Execution aborted"))
		} else {
			outcome
		};

		let result_msg = match outcome {
			Ok(()) => V8Outbound::Result { run_id: req.run_id.clone(), ok: true, error: None },
			Err(err) => {
				V8Outbound::Result { run_id: req.run_id.clone(), ok: false, error: Some(err) }
			},
		};
		// Emit Closed BEFORE Result on retirement so the host evicts the dying
		// session before the caller's promise resolves and submits the next cell.
		if should_close {
			self.emit_outbound(V8Outbound::Closed);
		}
		self.emit_outbound(result_msg);
		should_close
	}

	fn run_cell_inner(
		&mut self,
		req: &RunRequest,
		rx: &Receiver<V8Inbound>,
	) -> Result<(), V8ErrorPayload> {
		v8::scope!(let scope, &mut self.isolate);
		let context = v8::Local::new(scope, &self.context);
		let mut ctx_scope = v8::ContextScope::new(scope, context);

		let res = execute_in_context(&mut ctx_scope, context, req, rx);
		let retiring = self.control.is_heap_limit_exceeded();
		finish_active_run(&mut ctx_scope, self.control.is_cancelled(), retiring);
		res
	}
}

// ─── Cell Execution & Promise Pumping ────────────────────────────────────────

fn tc_err(tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>) -> V8ErrorPayload {
	let cancelled = bridge_state(tc).control().is_cancelled();
	extract_try_catch_error(tc, cancelled)
}

fn execute_in_context(
	ctx_scope: &mut v8::ContextScope<'_, '_, v8::HandleScope<'_>>,
	context: v8::Local<'_, v8::Context>,
	req: &RunRequest,
	rx: &Receiver<V8Inbound>,
) -> Result<(), V8ErrorPayload> {
	let tc = std::pin::pin!(v8::TryCatch::new(ctx_scope));
	let mut tc = tc.init();

	if let Some(preludes) = &req.preludes {
		sync_preludes(&mut tc, context, preludes.as_str())?;
	}

	let source = v8::String::new(&tc, &req.code)
		.ok_or_else(|| V8ErrorPayload::new("Failed to allocate V8 source string"))?;
	let filename = v8::String::new(&tc, &req.filename)
		.ok_or_else(|| V8ErrorPayload::new("Failed to allocate V8 filename string"))?;
	let origin = script_origin(&tc, filename, false);

	let script = v8::Script::compile(&tc, source, Some(&origin)).ok_or_else(|| tc_err(&mut tc))?;
	let result_val = script.run(&tc).ok_or_else(|| tc_err(&mut tc))?;

	checkpoint_microtasks(&mut tc)?;

	let root_settled_val = if let Ok(promise) = v8::Local::<v8::Promise>::try_from(result_val) {
		drive_promise(&mut tc, promise, &req.run_id, rx)?
	} else {
		result_val
	};

	emit_final_value(&mut tc, req, root_settled_val, rx)?;
	drain_pending_resolvers(&mut tc, &req.run_id, rx)
}

fn emit_final_value<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	req: &RunRequest,
	root_settled_val: v8::Local<'s, v8::Value>,
	rx: &Receiver<V8Inbound>,
) -> Result<(), V8ErrorPayload> {
	let final_expr = bridge_state_mut(tc).take_final_expr();
	let value_to_emit = if req.suppress_final_expr {
		None
	} else if let Some(val_global) = final_expr {
		let val = v8::Local::new(tc, &val_global);
		if let Ok(promise) = v8::Local::<v8::Promise>::try_from(val) {
			Some(drive_promise(tc, promise, &req.run_id, rx)?)
		} else {
			Some(val)
		}
	} else if req.emit_completion_value {
		Some(root_settled_val)
	} else {
		None
	};

	if let Some(val) = value_to_emit
		&& !val.is_undefined()
	{
		emit_console_args(tc, ConsoleLevel::Log, &[val]);
		if tc.has_caught() || tc.has_terminated() {
			return Err(tc_err(tc));
		}
	}
	Ok(())
}

/// Settle any floated bridge calls started by the cell so promises stored in
/// persistent globals resolve cleanly inside the active run (matching the
/// host's `heldResult` drain).
fn drain_pending_resolvers(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	run_id: &str,
	rx: &Receiver<V8Inbound>,
) -> Result<(), V8ErrorPayload> {
	loop {
		checkpoint_microtasks(tc)?;
		if !bridge_state(tc).has_pending_resolvers() {
			return Ok(());
		}
		handle_pending_inbound(tc, run_id, rx)?;
	}
}

/// Pump bridge replies and microtasks until `promise` settles, fails, or is
/// cancelled.
fn drive_promise<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	promise: v8::Local<'s, v8::Promise>,
	run_id: &str,
	rx: &Receiver<V8Inbound>,
) -> Result<v8::Local<'s, v8::Value>, V8ErrorPayload> {
	loop {
		checkpoint_microtasks(tc)?;
		match promise.state() {
			v8::PromiseState::Fulfilled => return Ok(promise.result(tc)),
			v8::PromiseState::Rejected => {
				let reason = promise.result(tc);
				return Err(format_js_value_error(tc, reason, None));
			},
			v8::PromiseState::Pending => {
				if !bridge_state(tc).has_pending_resolvers() {
					return Err(V8ErrorPayload::new(
						"Top-level Promise settled neither resolved nor rejected (no pending host \
						 operations)",
					));
				}
				handle_pending_inbound(tc, run_id, rx)?;
			},
		}
	}
}

fn handle_pending_inbound(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	run_id: &str,
	rx: &Receiver<V8Inbound>,
) -> Result<(), V8ErrorPayload> {
	match rx.recv() {
		Ok(V8Inbound::ToolReply { id, ok, value, error }) => {
			settle_tool_reply(
				tc,
				&id,
				ok,
				value.as_ref().map(crate::protocol::RawJson::as_str),
				error,
			);
			Ok(())
		},
		Ok(V8Inbound::Run(busy)) => {
			bridge_state_mut(tc).emit(V8Outbound::Result {
				run_id: busy.run_id,
				ok:     false,
				error:  Some(V8ErrorPayload::new("V8 isolate is busy executing another cell")),
			});
			Ok(())
		},
		Ok(V8Inbound::Cancel { run_id: cancel_id }) => {
			if cancel_id == run_id {
				tc.cancel_terminate_execution();
				return Err(V8ErrorPayload::abort("Execution aborted"));
			}
			Ok(())
		},
		Ok(V8Inbound::Close) | Err(_) => {
			tc.cancel_terminate_execution();
			bridge_state_mut(tc).mark_should_close();
			Err(V8ErrorPayload::abort("V8 runtime closed"))
		},
	}
}

fn checkpoint_microtasks(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
) -> Result<(), V8ErrorPayload> {
	tc.perform_microtask_checkpoint();
	if tc.has_caught() || tc.has_terminated() {
		return Err(tc_err(tc));
	}
	Ok(())
}

fn settle_tool_reply(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	id: &str,
	ok: bool,
	value_json: Option<&str>,
	error: Option<V8ErrorPayload>,
) {
	let Some((resolver_global, kind)) = bridge_state_mut(tc).remove_pending_resolver(id) else {
		return;
	};
	let resolver = v8::Local::new(tc, &resolver_global);
	match kind {
		PendingBridgeKind::Value => settle_value_reply(tc, resolver, ok, value_json, error),
		PendingBridgeKind::Module => settle_module_reply(tc, resolver, ok, value_json, error),
	}
}

/// Clear `active_run` and, if the cell aborted or threw early while host calls
/// were still pending (and the isolate is staying alive), reject those orphaned
/// resolvers and flush their `.catch` reactions inside `TryCatch` so microtasks
/// never leak into the next cell.
fn finish_active_run(
	ctx_scope: &mut v8::ContextScope<'_, '_, v8::HandleScope<'_>>,
	is_abort: bool,
	retiring: bool,
) {
	let (should_close, orphaned) = bridge_state_mut(ctx_scope).take_active_run_orphans();
	if should_close || retiring || orphaned.is_empty() {
		return;
	}
	let tc = std::pin::pin!(v8::TryCatch::new(ctx_scope));
	let mut tc = tc.init();
	let payload = if is_abort {
		V8ErrorPayload::abort("Execution aborted")
	} else {
		V8ErrorPayload::new("V8 cell failed before host call settled")
	};
	let err_val = v8_error_from_payload(&tc, &payload);
	for resolver_global in orphaned {
		let resolver = v8::Local::new(&tc, &resolver_global);
		resolver.reject(&tc, err_val);
	}
	tc.perform_microtask_checkpoint();
	if tc.has_terminated() {
		tc.cancel_terminate_execution();
	}
}
