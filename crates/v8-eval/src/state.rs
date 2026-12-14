//! Isolate-scoped shared state (`BridgeState`, `ActiveRun`, `RunControl`) and
//! outbound frame/promise dispatch helpers consumed by `bridge`, `modules`,
//! `format`, and `runtime`.

use std::{
	collections::{HashMap, HashSet},
	io,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use parking_lot::Mutex;

use crate::{
	allocator::ArrayBufferBudget,
	protocol::{
		BridgeOp, MAX_OUTBOUND_FRAME_BYTES, V8ErrorPayload, V8Inbound, V8Outbound,
		outbound_frame_within_limit,
	},
	v8_util::v8_error_from_payload,
};

const MAX_PENDING_BRIDGE_CALLS: usize = 64;
const MAX_PENDING_CANCELS: usize = 64;
const MAX_ACTIVE_TIMERS: usize = 1024;
pub(crate) const MAX_TIMER_DELAY_MS: u64 = 86_400_000;
const MAX_ACTIVE_HANDLES: usize = 256;

pub(crate) enum NativeHandle {
	Decoder(encoding_rs::Decoder),
	Zlib(Box<crate::crypto::ZlibStream>),
	Hasher(crate::crypto::StreamHasher),
}

pub(crate) struct TimerEntry {
	id:       u32,
	callback: v8::Global<v8::Function>,
	args:     Vec<v8::Global<v8::Value>>,
	deadline: Instant,
	interval: Option<Duration>,
}

#[derive(Default)]
struct RunControlState {
	active_run_id:   Option<String>,
	pending_cancels: HashSet<String>,
	closed:          bool,
}

/// Shared cancellation and OOM state accessed concurrently by the stdin reader
/// thread and V8 isolate callbacks.
pub struct RunControl {
	state:               Mutex<RunControlState>,
	cancel_flag:         AtomicBool,
	heap_limit_exceeded: AtomicBool,
	isolate_handle:      v8::IsolateHandle,
}

impl RunControl {
	pub(crate) fn new(isolate_handle: v8::IsolateHandle) -> Self {
		Self {
			state: Mutex::new(RunControlState::default()),
			cancel_flag: AtomicBool::new(false),
			heap_limit_exceeded: AtomicBool::new(false),
			isolate_handle,
		}
	}

	pub(crate) fn begin_run(&self, run_id: &str, isolate: &v8::Isolate) -> bool {
		let mut guard = self.state.lock();
		self.heap_limit_exceeded.store(false, Ordering::Release);
		guard.active_run_id = Some(run_id.to_string());
		if guard.closed || guard.pending_cancels.remove(run_id) {
			self.cancel_flag.store(true, Ordering::Release);
			isolate.terminate_execution();
		} else {
			self.cancel_flag.store(false, Ordering::Release);
			isolate.cancel_terminate_execution();
		}
		guard.closed
	}

	pub(crate) fn end_run(&self) -> bool {
		let mut guard = self.state.lock();
		guard.active_run_id = None;
		self.cancel_flag.swap(guard.closed, Ordering::AcqRel)
	}

	pub(crate) fn is_closed(&self) -> bool {
		self.state.lock().closed
	}

	/// Mark heap limit exceeded and request execution termination. Returns
	/// `true` if the heap limit had already been tripped during this run.
	pub(crate) fn record_near_heap_limit(&self) -> bool {
		let already_exceeded = self.heap_limit_exceeded.swap(true, Ordering::AcqRel);
		self.isolate_handle.terminate_execution();
		already_exceeded
	}

	pub(crate) fn take_heap_limit_exceeded(&self) -> bool {
		self.heap_limit_exceeded.swap(false, Ordering::AcqRel)
	}

	pub fn handle_async_inbound(&self, msg: &V8Inbound) {
		match msg {
			V8Inbound::Cancel { run_id } => {
				// Hold the state lock across `cancel_flag` + `terminate_execution`
				// so a late `Cancel` for a finishing cell can never preempt into
				// and abort the subsequent cell, while an early `Cancel` that
				// arrives before `begin_run` is queued and applied immediately on
				// `begin_run`.
				let mut guard = self.state.lock();
				if guard.active_run_id.as_deref() == Some(run_id.as_str()) {
					self.cancel_flag.store(true, Ordering::Release);
					self.isolate_handle.terminate_execution();
				} else {
					if guard.pending_cancels.len() >= MAX_PENDING_CANCELS {
						guard.pending_cancels.clear();
					}
					guard.pending_cancels.insert(run_id.clone());
				}
			},
			V8Inbound::Close => self.terminate_on_eof(),
			V8Inbound::Run(_) | V8Inbound::ToolReply { .. } => {},
		}
	}

	pub fn terminate_on_eof(&self) {
		let mut guard = self.state.lock();
		guard.closed = true;
		self.cancel_flag.store(true, Ordering::Release);
		self.isolate_handle.terminate_execution();
	}

	pub fn is_cancelled(&self) -> bool {
		self.cancel_flag.load(Ordering::Acquire)
	}

	pub fn is_heap_limit_exceeded(&self) -> bool {
		self.heap_limit_exceeded.load(Ordering::Acquire)
	}
}

pub(crate) enum PendingBridgeKind {
	Value,
	Module,
}

struct ActiveRun {
	run_id:            String,
	filename:          String,
	pending_resolvers: HashMap<String, (v8::Global<v8::PromiseResolver>, PendingBridgeKind)>,
	final_expr:        Option<v8::Global<v8::Value>>,
}

impl ActiveRun {
	fn new(run_id: &str, filename: &str) -> Self {
		Self {
			run_id:            run_id.to_string(),
			filename:          filename.to_string(),
			pending_resolvers: HashMap::new(),
			final_expr:        None,
		}
	}
}

/// Isolate-scoped slot holding active run state, module cache, and outbound
/// emitter. Installed unconditionally on isolate creation and never removed.
pub(crate) struct BridgeState {
	active_run: Option<ActiveRun>,
	pub(crate) module_cache: HashMap<String, v8::Global<v8::Module>>,
	pub(crate) module_eval_promises: HashMap<String, (v8::Global<v8::Promise>, Vec<String>)>,
	pub(crate) synthetic_modules: Vec<(v8::Global<v8::Module>, v8::Global<v8::Object>)>,
	sync_preludes: Option<v8::Global<v8::Function>>,
	resolve_builtin: Option<v8::Global<v8::Function>>,
	builtin_context: Option<(v8::Global<v8::Object>, v8::Global<v8::Object>)>,
	ab_budget: Arc<ArrayBufferBudget>,
	formatting_active: bool,
	next_call_seq: u64,
	next_timer_id: u32,
	timers: Vec<TimerEntry>,
	next_handle_id: u32,
	handles: HashMap<u32, NativeHandle>,
	started_at: Instant,
	should_close: bool,
	control: Arc<RunControl>,
	emit: Box<dyn FnMut(V8Outbound) -> io::Result<()>>,
}
pub(crate) fn bridge_state(isolate: &v8::Isolate) -> &BridgeState {
	isolate
		.get_slot::<BridgeState>()
		.expect("BridgeState initialized on isolate")
}

pub(crate) fn bridge_state_mut(isolate: &mut v8::Isolate) -> &mut BridgeState {
	isolate
		.get_slot_mut::<BridgeState>()
		.expect("BridgeState initialized on isolate")
}

impl BridgeState {
	pub(crate) fn new(
		ab_budget: Arc<ArrayBufferBudget>,
		control: Arc<RunControl>,
		emit: Box<dyn FnMut(V8Outbound) -> io::Result<()>>,
	) -> Self {
		Self {
			active_run: None,
			module_cache: HashMap::new(),
			module_eval_promises: HashMap::new(),
			synthetic_modules: Vec::new(),
			sync_preludes: None,
			resolve_builtin: None,
			builtin_context: None,
			ab_budget,
			formatting_active: false,
			next_call_seq: 0,
			next_timer_id: 1,
			timers: Vec::new(),
			next_handle_id: 1,
			handles: HashMap::new(),
			started_at: Instant::now(),
			should_close: false,
			control,
			emit,
		}
	}

	pub(crate) fn elapsed_ms(&self) -> f64 {
		self.started_at.elapsed().as_secs_f64() * 1000.0
	}

	pub(crate) fn schedule_timer(
		&mut self,
		callback: v8::Global<v8::Function>,
		args: Vec<v8::Global<v8::Value>>,
		delay_ms: u64,
		repeat: bool,
	) -> Result<u32, &'static str> {
		if self.timers.len() >= MAX_ACTIVE_TIMERS {
			return Err("Too many concurrent timers in V8 sandbox");
		}
		let id = self.next_timer_id;
		self.next_timer_id = self.next_timer_id.wrapping_add(1).max(1);
		let clamped_ms = delay_ms.min(MAX_TIMER_DELAY_MS);
		let delay = Duration::from_millis(clamped_ms);
		let interval = repeat.then(|| Duration::from_millis(clamped_ms.max(1)));
		self.timers.push(TimerEntry {
			id,
			callback,
			args,
			deadline: Instant::now() + delay,
			interval,
		});
		Ok(id)
	}

	pub(crate) fn cancel_timer(&mut self, id: u32) {
		self.timers.retain(|t| t.id != id);
	}

	pub(crate) fn next_timer_deadline(&self) -> Option<Instant> {
		self.timers.iter().map(|t| t.deadline).min()
	}

	pub(crate) fn pop_due_timer(
		&mut self,
		now: Instant,
	) -> Option<(v8::Global<v8::Function>, Vec<v8::Global<v8::Value>>)> {
		let due_idx = self
			.timers
			.iter()
			.enumerate()
			.filter(|(_, t)| t.deadline <= now)
			.min_by_key(|(_, t)| t.deadline)
			.map(|(idx, _)| idx)?;
		if let Some(interval) = self.timers[due_idx].interval {
			let entry = &mut self.timers[due_idx];
			entry.deadline = now + interval;
			Some((entry.callback.clone(), entry.args.clone()))
		} else {
			let entry = self.timers.swap_remove(due_idx);
			Some((entry.callback, entry.args))
		}
	}

	pub(crate) fn clear_all_timers(&mut self) {
		self.timers.clear();
	}

	pub(crate) fn control(&self) -> Arc<RunControl> {
		Arc::clone(&self.control)
	}

	pub(crate) fn control_ref(&self) -> &RunControl {
		&self.control
	}

	pub(crate) fn ab_allocated(&self) -> usize {
		self.ab_budget.allocated()
	}

	pub(crate) fn ab_remaining(&self) -> usize {
		self.ab_budget.remaining()
	}

	pub(crate) fn max_heap_bytes(&self) -> usize {
		self.ab_budget.limit()
	}

	pub(crate) const fn sync_preludes(&self) -> Option<&v8::Global<v8::Function>> {
		self.sync_preludes.as_ref()
	}

	pub(crate) fn set_sync_preludes(&mut self, func: v8::Global<v8::Function>) {
		self.sync_preludes = Some(func);
	}

	pub(crate) const fn resolve_builtin(&self) -> Option<&v8::Global<v8::Function>> {
		self.resolve_builtin.as_ref()
	}

	pub(crate) fn set_resolve_builtin(&mut self, func: v8::Global<v8::Function>) {
		self.resolve_builtin = Some(func);
	}

	pub(crate) fn set_builtin_context(
		&mut self,
		bridge: v8::Global<v8::Object>,
		shared: v8::Global<v8::Object>,
	) {
		self.builtin_context = Some((bridge, shared));
	}

	pub(crate) fn builtin_context(
		&self,
	) -> Option<(v8::Global<v8::Object>, v8::Global<v8::Object>)> {
		self
			.builtin_context
			.as_ref()
			.map(|(bridge, shared)| (bridge.clone(), shared.clone()))
	}

	pub(crate) fn clear_builtin_context(&mut self) {
		self.builtin_context = None;
	}

	pub(crate) fn insert_handle(&mut self, handle: NativeHandle) -> Result<u32, &'static str> {
		if self.handles.len() >= MAX_ACTIVE_HANDLES {
			return Err("Too many active native handles in V8 isolate");
		}
		let id = self.next_handle_id;
		self.next_handle_id = self.next_handle_id.wrapping_add(1).max(1);
		self.handles.insert(id, handle);
		Ok(id)
	}

	pub(crate) fn take_handle(&mut self, id: u32) -> Option<NativeHandle> {
		if id == 0 {
			return None;
		}
		self.handles.remove(&id)
	}

	pub(crate) fn get_handle_mut(&mut self, id: u32) -> Option<&mut NativeHandle> {
		if id == 0 {
			return None;
		}
		self.handles.get_mut(&id)
	}

	pub(crate) fn begin_active_run(&mut self, run_id: &str, filename: &str) {
		self.active_run = Some(ActiveRun::new(run_id, filename));
		self.should_close = false;
	}

	pub(crate) const fn should_close(&self) -> bool {
		self.should_close
	}

	pub(crate) const fn mark_should_close(&mut self) {
		self.should_close = true;
	}

	pub(crate) fn is_trusted_referrer(&self, candidate: &str) -> bool {
		!candidate.is_empty()
			&& (self.module_cache.contains_key(candidate)
				|| self
					.active_run
					.as_ref()
					.is_some_and(|run| run.filename == candidate))
	}

	pub(crate) fn emit(&mut self, msg: V8Outbound) {
		if (self.emit)(msg).is_err() {
			self.should_close = true;
			self.control.terminate_on_eof();
		}
	}

	pub(crate) fn set_final_expr(&mut self, val: v8::Global<v8::Value>) {
		if let Some(run) = self.active_run.as_mut() {
			run.final_expr = Some(val);
		}
	}

	pub(crate) fn take_final_expr(&mut self) -> Option<v8::Global<v8::Value>> {
		self
			.active_run
			.as_mut()
			.and_then(|run| run.final_expr.take())
	}

	pub(crate) fn has_pending_resolvers(&self) -> bool {
		self
			.active_run
			.as_ref()
			.is_some_and(|run| !run.pending_resolvers.is_empty())
	}

	pub(crate) fn remove_pending_resolver(
		&mut self,
		id: &str,
	) -> Option<(v8::Global<v8::PromiseResolver>, PendingBridgeKind)> {
		self
			.active_run
			.as_mut()
			.and_then(|run| run.pending_resolvers.remove(id))
	}

	pub(crate) fn take_active_run_orphans(
		&mut self,
	) -> (bool, Vec<v8::Global<v8::PromiseResolver>>) {
		let orphaned = self.active_run.take().map_or_default(|run| {
			run.pending_resolvers
				.into_values()
				.map(|(r, _)| r)
				.collect()
		});
		(self.should_close, orphaned)
	}

	/// Register a pending bridge promise and emit the outbound request only
	/// after verifying active run, pending count, and serialized frame size.
	fn dispatch_bridge(
		&mut self,
		resolver: v8::Global<v8::PromiseResolver>,
		kind: PendingBridgeKind,
		op: BridgeOp,
	) -> Result<(), V8ErrorPayload> {
		let Some(run) = self.active_run.as_mut() else {
			return Err(V8ErrorPayload::new("Host operation outside active V8 run"));
		};
		if run.pending_resolvers.len() >= MAX_PENDING_BRIDGE_CALLS {
			return Err(V8ErrorPayload::named("RangeError", "Too many concurrent V8 bridge calls"));
		}
		let next_seq = self.next_call_seq.saturating_add(1);
		let id = format!("call-{next_seq}");
		let msg = V8Outbound::BridgeCall { id: id.clone(), run_id: run.run_id.clone(), op };
		if !outbound_frame_within_limit(&msg, MAX_OUTBOUND_FRAME_BYTES) {
			return Err(V8ErrorPayload::named(
				"RangeError",
				format!("Bridge request exceeds {MAX_OUTBOUND_FRAME_BYTES} byte V8 protocol limit"),
			));
		}
		self.next_call_seq = next_seq;
		run.pending_resolvers.insert(id, (resolver, kind));
		self.emit(msg);
		Ok(())
	}
}

/// Allocate a JS `Promise`, register its resolver with the active cell's bridge
/// table (or reject immediately on limit/teardown error), and return it.
pub(crate) fn dispatch_bridge_promise<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	kind: PendingBridgeKind,
	op: BridgeOp,
) -> Option<v8::Local<'s, v8::Promise>> {
	let resolver = v8::PromiseResolver::new(scope)?;
	let promise = resolver.get_promise(scope);
	let global_resolver = v8::Global::new(scope, resolver);
	if let Err(payload) = bridge_state_mut(scope).dispatch_bridge(global_resolver, kind, op) {
		let err = v8_error_from_payload(scope, &payload);
		resolver.reject(scope, err);
	}
	Some(promise)
}

pub(crate) fn emit_active_outbound(
	scope: &mut v8::PinScope<'_, '_>,
	make: impl FnOnce(String) -> V8Outbound,
) {
	let state = bridge_state_mut(scope);
	if let Some(run_id) = state.active_run.as_ref().map(|r| r.run_id.clone()) {
		state.emit(make(run_id));
	}
}

/// Execute `f` only if no console/table formatting pass is already active on
/// this isolate, preventing guest `toJSON()` or property getters from stacking
/// nested `InspectBudget` allocations.
pub(crate) fn with_formatting_guard<'s, 'i, R>(
	scope: &mut v8::PinScope<'s, 'i>,
	f: impl FnOnce(&mut v8::PinScope<'s, 'i>) -> R,
) -> Option<R> {
	{
		let state = bridge_state_mut(scope);
		if state.formatting_active {
			return None;
		}
		state.formatting_active = true;
	}
	let out = f(scope);
	bridge_state_mut(scope).formatting_active = false;
	Some(out)
}
