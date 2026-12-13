//! Persistent V8 isolate lifecycle, near-heap-limit / Wasm callbacks, and
//! per-cell script/promise execution loop.

use std::{
	collections::{BTreeMap, HashMap, VecDeque},
	ffi::c_void,
	io,
	sync::{
		Arc, LazyLock, Once,
		atomic::{AtomicBool, AtomicUsize, Ordering},
		mpsc::{Receiver, RecvTimeoutError, TryRecvError},
	},
	time::{Duration, Instant},
};

use parking_lot::{Condvar, Mutex};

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
const PAGE_COMMIT_HEADROOM_BYTES: usize = 16 * 1024 * 1024;
const BG_TASK_POLL_INTERVAL: Duration = Duration::from_millis(5);
const MAX_DELAYED_TASK_SECS: f64 = 86_400.0;
static V8_INIT: Once = Once::new();

#[derive(Debug, Clone, Copy)]
struct PageRegion {
	length:    usize,
	committed: usize,
}

#[derive(Debug, Clone, Copy)]
pub struct PageMemoryStats {
	#[cfg(test)]
	pub allocated_calls: usize,
	pub reserved_bytes:  usize,
	pub committed_bytes: usize,
	#[cfg(test)]
	pub committed_limit: usize,
}

struct PageBudgetState {
	regions:         BTreeMap<usize, PageRegion>,
	reserved_bytes:  usize,
	committed_bytes: usize,
	/// Sum of active isolates' per-isolate committed budgets (`0` = ungated
	/// during platform/isolate startup).
	active_budget:   usize,
	/// Baseline committed bytes captured when the first isolate arms gating.
	baseline_bytes:  usize,
}

impl PageBudgetState {
	const fn new() -> Self {
		Self {
			regions:         BTreeMap::new(),
			reserved_bytes:  0,
			committed_bytes: 0,
			active_budget:   0,
			baseline_bytes:  0,
		}
	}

	const fn committed_limit(&self) -> usize {
		if self.active_budget == 0 {
			usize::MAX
		} else {
			self.baseline_bytes.saturating_add(self.active_budget)
		}
	}
}

struct PageBudgetTracker {
	state:           Mutex<PageBudgetState>,
	allocated_calls: AtomicUsize,
	reserved_bytes:  AtomicUsize,
	committed_bytes: AtomicUsize,
	committed_limit: AtomicUsize,
}

impl PageBudgetTracker {
	const fn new() -> Self {
		Self {
			state:           Mutex::new(PageBudgetState::new()),
			allocated_calls: AtomicUsize::new(0),
			reserved_bytes:  AtomicUsize::new(0),
			committed_bytes: AtomicUsize::new(0),
			committed_limit: AtomicUsize::new(usize::MAX),
		}
	}

	fn sync_atomics(&self, st: &PageBudgetState) {
		self
			.reserved_bytes
			.store(st.reserved_bytes, Ordering::Relaxed);
		self
			.committed_bytes
			.store(st.committed_bytes, Ordering::Relaxed);
		self
			.committed_limit
			.store(st.committed_limit(), Ordering::Relaxed);
	}

	fn arm_isolate(&self, budget_bytes: usize) {
		let mut st = self.state.lock();
		if st.active_budget == 0 {
			st.baseline_bytes = st.committed_bytes;
		}
		st.active_budget = st.active_budget.saturating_add(budget_bytes);
		self.sync_atomics(&st);
	}

	fn disarm_isolate(&self, budget_bytes: usize) {
		let mut st = self.state.lock();
		st.active_budget = st.active_budget.saturating_sub(budget_bytes);
		if st.active_budget == 0 {
			st.baseline_bytes = 0;
		}
		self.sync_atomics(&st);
	}

	fn stats(&self) -> PageMemoryStats {
		PageMemoryStats {
			#[cfg(test)]
			allocated_calls:              self.allocated_calls.load(Ordering::Relaxed),
			reserved_bytes:               self.reserved_bytes.load(Ordering::Relaxed),
			committed_bytes:              self.committed_bytes.load(Ordering::Relaxed),
			#[cfg(test)]
			committed_limit:              self.committed_limit.load(Ordering::Relaxed),
		}
	}

	const fn is_committed(permissions: v8::PagePermission) -> bool {
		!matches!(
			permissions,
			v8::PagePermission::NoAccess | v8::PagePermission::NoAccessWillJitLater
		)
	}

	fn can_allocate(&self, length: usize, permissions: v8::PagePermission) -> bool {
		if !Self::is_committed(permissions) {
			return true;
		}
		let st = self.state.lock();
		st.committed_bytes.saturating_add(length) <= st.committed_limit()
	}

	fn on_allocated(&self, address: *mut c_void, length: usize, permissions: v8::PagePermission) {
		if address.is_null() {
			return;
		}
		self.allocated_calls.fetch_add(1, Ordering::Relaxed);
		let committed = if Self::is_committed(permissions) {
			length
		} else {
			0
		};
		let mut st = self.state.lock();
		st.regions
			.insert(address as usize, PageRegion { length, committed });
		st.reserved_bytes = st.reserved_bytes.saturating_add(length);
		st.committed_bytes = st.committed_bytes.saturating_add(committed);
		self.sync_atomics(&st);
	}

	fn on_free(&self, address: *mut c_void, length: usize) {
		if address.is_null() {
			return;
		}
		let mut st = self.state.lock();
		if let Some(region) = st.regions.remove(&(address as usize)) {
			st.reserved_bytes = st.reserved_bytes.saturating_sub(region.length);
			st.committed_bytes = st.committed_bytes.saturating_sub(region.committed);
		} else {
			st.reserved_bytes = st.reserved_bytes.saturating_sub(length);
		}
		self.sync_atomics(&st);
	}

	fn on_release(&self, address: *mut c_void, length: usize, new_length: usize) {
		if address.is_null() {
			return;
		}
		let freed = length.saturating_sub(new_length);
		let mut st = self.state.lock();
		let (actual_freed, excess) = if let Some(region) = st.regions.get_mut(&(address as usize)) {
			let actual_freed = freed.min(region.length);
			region.length = region.length.saturating_sub(actual_freed);
			let excess = region.committed.saturating_sub(region.length);
			if excess > 0 {
				region.committed = region.length;
			}
			(actual_freed, excess)
		} else {
			(freed, 0)
		};
		st.reserved_bytes = st.reserved_bytes.saturating_sub(actual_freed);
		st.committed_bytes = st.committed_bytes.saturating_sub(excess);
		self.sync_atomics(&st);
	}

	fn on_permissions_change(
		&self,
		address: *mut c_void,
		length: usize,
		permissions: v8::PagePermission,
	) -> bool {
		if address.is_null() || length == 0 {
			return true;
		}
		let addr = address as usize;
		let mut st = self.state.lock();
		let region_key = st
			.regions
			.range(..=addr)
			.next_back()
			.and_then(|(&base, reg)| (addr < base.saturating_add(reg.length)).then_some(base));

		if Self::is_committed(permissions) {
			let delta = if let Some(base) = region_key {
				let reg = &st.regions[&base];
				length.min(reg.length.saturating_sub(reg.committed))
			} else {
				length
			};
			if st.committed_bytes.saturating_add(delta) > st.committed_limit() {
				return false;
			}
			if let Some(base) = region_key
				&& let Some(reg) = st.regions.get_mut(&base)
			{
				reg.committed = reg.committed.saturating_add(delta);
			}
			st.committed_bytes = st.committed_bytes.saturating_add(delta);
			self.sync_atomics(&st);
		} else if let Some(base) = region_key
			&& let Some(reg) = st.regions.get_mut(&base)
		{
			let released = length.min(reg.committed);
			reg.committed = reg.committed.saturating_sub(released);
			st.committed_bytes = st.committed_bytes.saturating_sub(released);
			self.sync_atomics(&st);
		}
		true
	}

	fn on_decommit(&self, address: *mut c_void, length: usize) {
		let _ = self.on_permissions_change(address, length, v8::PagePermission::NoAccess);
	}
}

static PAGE_BUDGET: LazyLock<PageBudgetTracker> = LazyLock::new(PageBudgetTracker::new);

pub fn page_memory_stats() -> PageMemoryStats {
	PAGE_BUDGET.stats()
}

struct TaskQueueInner {
	immediate: VecDeque<v8::Task>,
	delayed:   Vec<(Instant, v8::Task)>,
	closed:    bool,
}

struct IsolateTaskQueue {
	inner:    Mutex<TaskQueueInner>,
	ready:    Condvar,
	draining: AtomicBool,
}

impl IsolateTaskQueue {
	const fn new() -> Self {
		Self {
			inner:    Mutex::new(TaskQueueInner {
				immediate: VecDeque::new(),
				delayed:   Vec::new(),
				closed:    false,
			}),
			ready:    Condvar::new(),
			draining: AtomicBool::new(false),
		}
	}

	fn push_immediate(&self, task: v8::Task) {
		let mut inner = self.inner.lock();
		if inner.closed {
			drop(inner);
			drop(task);
			return;
		}
		inner.immediate.push_back(task);
		self.ready.notify_one();
	}

	fn push_delayed(&self, task: v8::Task, delay_in_seconds: f64) {
		if !delay_in_seconds.is_finite() || delay_in_seconds <= 0.0 {
			self.push_immediate(task);
			return;
		}
		let delay = Duration::from_secs_f64(delay_in_seconds.min(MAX_DELAYED_TASK_SECS));
		let deadline = Instant::now() + delay;
		let mut inner = self.inner.lock();
		if inner.closed {
			drop(inner);
			drop(task);
			return;
		}
		inner.delayed.push((deadline, task));
		self.ready.notify_one();
	}

	fn has_ready_tasks(&self) -> bool {
		let inner = self.inner.lock();
		if !inner.immediate.is_empty() {
			return true;
		}
		if inner.delayed.is_empty() {
			return false;
		}
		let now = Instant::now();
		inner.delayed.iter().any(|(deadline, _)| *deadline <= now)
	}

	fn pop_ready(&self) -> Option<v8::Task> {
		let mut inner = self.inner.lock();
		if let Some(task) = inner.immediate.pop_front() {
			return Some(task);
		}
		if inner.delayed.is_empty() {
			return None;
		}
		let now = Instant::now();
		let due_idx = inner
			.delayed
			.iter()
			.enumerate()
			.filter(|(_, (deadline, _))| *deadline <= now)
			.min_by_key(|(_, (deadline, _))| *deadline)
			.map(|(idx, _)| idx)?;
		Some(inner.delayed.swap_remove(due_idx).1)
	}

	fn wait_for_ready(&self, timeout: Duration) {
		let mut inner = self.inner.lock();
		if inner.closed || !inner.immediate.is_empty() {
			return;
		}
		let now = Instant::now();
		let mut wait_dur = timeout;
		for (deadline, _) in &inner.delayed {
			if *deadline <= now {
				return;
			}
			let rem = deadline.saturating_duration_since(now);
			if rem < wait_dur {
				wait_dur = rem;
			}
		}
		let _ = self.ready.wait_for(&mut inner, wait_dur);
	}

	fn close_and_clear(&self) {
		let (imm, del) = {
			let mut inner = self.inner.lock();
			inner.closed = true;
			let imm = std::mem::take(&mut inner.immediate);
			let del = std::mem::take(&mut inner.delayed);
			self.ready.notify_all();
			(imm, del)
		};
		drop(imm);
		drop(del);
	}
}

struct ForegroundTaskRegistry {
	queues: Mutex<HashMap<usize, Arc<IsolateTaskQueue>>>,
}

impl ForegroundTaskRegistry {
	fn new() -> Self {
		Self { queues: Mutex::new(HashMap::new()) }
	}

	fn register(&self, key: usize) -> Arc<IsolateTaskQueue> {
		let queue = Arc::new(IsolateTaskQueue::new());
		self.queues.lock().insert(key, Arc::clone(&queue));
		queue
	}

	fn unregister(&self, key: usize) {
		let removed = self.queues.lock().remove(&key);
		if let Some(queue) = removed {
			queue.close_and_clear();
		}
	}

	fn queue_for(&self, isolate_ptr: *mut c_void) -> Option<Arc<IsolateTaskQueue>> {
		self.queues.lock().get(&(isolate_ptr as usize)).cloned()
	}

	fn post_immediate(&self, isolate_ptr: *mut c_void, task: v8::Task) {
		if let Some(queue) = self.queue_for(isolate_ptr) {
			queue.push_immediate(task);
		}
	}

	fn post_delayed(&self, isolate_ptr: *mut c_void, task: v8::Task, delay_in_seconds: f64) {
		if let Some(queue) = self.queue_for(isolate_ptr) {
			queue.push_delayed(task, delay_in_seconds);
		}
	}
}

static FOREGROUND_TASKS: LazyLock<ForegroundTaskRegistry> =
	LazyLock::new(ForegroundTaskRegistry::new);

fn isolate_key(isolate: &v8::Isolate) -> usize {
	// SAFETY: `v8::Isolate::as_raw_isolate_ptr` returns `UnsafeRawIsolatePtr`,
	// which is `#[repr(transparent)]` around `*mut RealIsolate` — the exact
	// `v8::Isolate*` pointer passed as `*mut c_void` to `PlatformImpl`.
	let raw = unsafe { isolate.as_raw_isolate_ptr() };
	// SAFETY: `UnsafeRawIsolatePtr` has transparent pointer ABI matching
	// `*const c_void`.
	let ptr: *const c_void = unsafe { *std::ptr::from_ref(&raw).cast::<*const c_void>() };
	ptr as usize
}

struct SandboxPlatform;

impl v8::PlatformImpl for SandboxPlatform {
	fn post_task(&self, isolate_ptr: *mut c_void, task: v8::Task) {
		FOREGROUND_TASKS.post_immediate(isolate_ptr, task);
	}

	fn post_non_nestable_task(&self, isolate_ptr: *mut c_void, task: v8::Task) {
		FOREGROUND_TASKS.post_immediate(isolate_ptr, task);
	}

	fn post_delayed_task(&self, isolate_ptr: *mut c_void, task: v8::Task, delay_in_seconds: f64) {
		FOREGROUND_TASKS.post_delayed(isolate_ptr, task, delay_in_seconds);
	}

	fn post_non_nestable_delayed_task(
		&self,
		isolate_ptr: *mut c_void,
		task: v8::Task,
		delay_in_seconds: f64,
	) {
		FOREGROUND_TASKS.post_delayed(isolate_ptr, task, delay_in_seconds);
	}

	fn post_idle_task(&self, _isolate_ptr: *mut c_void, _task: v8::IdleTask) {}

	fn wrap_page_allocator(&self) -> bool {
		true
	}

	fn on_allocate_pages(
		&self,
		length: usize,
		_alignment: usize,
		permissions: v8::PagePermission,
	) -> bool {
		PAGE_BUDGET.can_allocate(length, permissions)
	}

	fn on_pages_allocated(
		&self,
		address: *mut c_void,
		length: usize,
		permissions: v8::PagePermission,
	) {
		PAGE_BUDGET.on_allocated(address, length, permissions);
	}

	fn on_free_pages(&self, address: *mut c_void, length: usize) {
		PAGE_BUDGET.on_free(address, length);
	}

	fn on_release_pages(&self, address: *mut c_void, length: usize, new_length: usize) {
		PAGE_BUDGET.on_release(address, length, new_length);
	}

	fn on_set_permissions(
		&self,
		address: *mut c_void,
		length: usize,
		permissions: v8::PagePermission,
	) -> bool {
		PAGE_BUDGET.on_permissions_change(address, length, permissions)
	}

	fn on_recommit_pages(
		&self,
		address: *mut c_void,
		length: usize,
		permissions: v8::PagePermission,
	) -> bool {
		PAGE_BUDGET.on_permissions_change(address, length, permissions)
	}

	fn on_decommit_pages(&self, address: *mut c_void, length: usize) {
		PAGE_BUDGET.on_decommit(address, length);
	}
}

pub fn init_v8_platform() {
	V8_INIT.call_once(|| {
		v8::V8::set_flags_from_string(
			"--nominor_gc_task --single_threaded_gc --noconcurrent_recompilation \
			 --nolazy_compile_dispatcher --noparallel_reclaim_unmodified_wrappers",
		);
		let platform = v8::new_custom_platform(1, false, false, SandboxPlatform).make_shared();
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

pub struct V8SandboxRuntime {
	// Drop order matters: `context` before `isolate`, `isolate` before
	// `control`.
	context:           v8::Global<v8::Context>,
	isolate:           v8::OwnedIsolate,
	control:           Arc<RunControl>,
	ab_budget:         Arc<ArrayBufferBudget>,
	task_queue:        Arc<IsolateTaskQueue>,
	isolate_key:       usize,
	max_heap_mb:       u64,
	page_budget_bytes: usize,
}

impl Drop for V8SandboxRuntime {
	fn drop(&mut self) {
		self
			.isolate
			.remove_near_heap_limit_callback(on_near_heap_limit, 0);
		FOREGROUND_TASKS.unregister(self.isolate_key);
		PAGE_BUDGET.disarm_isolate(self.page_budget_bytes);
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
		let key = isolate_key(&isolate);
		let task_queue = FOREGROUND_TASKS.register(key);
		isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
		isolate.set_host_import_module_dynamically_callback(host_import_module_dynamically);

		let control = Arc::new(RunControl::new(isolate.thread_safe_handle()));
		isolate.set_slot(BridgeState::new(
			Arc::clone(&ab_budget),
			max_bytes,
			Arc::clone(&control),
			emit,
		));

		let context = {
			v8::scope!(let scope, &mut isolate);
			let context = v8::Context::new(scope, Default::default());
			let mut ctx_scope = v8::ContextScope::new(scope, context);
			if let Err(err) = install_prelude(&mut ctx_scope) {
				FOREGROUND_TASKS.unregister(key);
				return Err(err);
			}
			v8::Global::new(&ctx_scope, context)
		};

		isolate
			.add_near_heap_limit_callback(on_near_heap_limit, Arc::as_ptr(&control).cast_mut().cast());
		let page_budget_bytes = max_bytes.saturating_add(PAGE_COMMIT_HEADROOM_BYTES);
		PAGE_BUDGET.arm_isolate(page_budget_bytes);
		Ok(Self {
			context,
			isolate,
			control,
			ab_budget,
			task_queue,
			isolate_key: key,
			max_heap_mb: clamped_mb,
			page_budget_bytes,
		})
	}

	#[cfg(test)]
	pub fn force_gc(&mut self) {
		self.isolate.low_memory_notification();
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
			let stats = page_memory_stats();
			Err(V8ErrorPayload::named(
				"RangeError",
				format!(
					"V8 isolate heap limit exceeded ({} MiB; committed {} MiB, reserved {} MiB, \
					 arrayBuffers {} MiB)",
					self.max_heap_mb,
					stats.committed_bytes / (1024 * 1024),
					stats.reserved_bytes / (1024 * 1024),
					self.ab_budget.allocated() / (1024 * 1024),
				),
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
		let task_queue = Arc::clone(&self.task_queue);
		v8::scope!(let scope, &mut self.isolate);
		let context = v8::Local::new(scope, &self.context);
		let mut ctx_scope = v8::ContextScope::new(scope, context);

		let res = execute_in_context(&mut ctx_scope, context, req, rx, &task_queue);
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
	task_queue: &IsolateTaskQueue,
) -> Result<(), V8ErrorPayload> {
	let tc = std::pin::pin!(v8::TryCatch::new(ctx_scope));
	let mut tc = tc.init();

	if let Some(preludes) = &req.preludes {
		sync_preludes(&mut tc, context, preludes.as_str())?;
	}

	pump_tasks_and_microtasks(&mut tc, task_queue)?;

	let source = v8::String::new(&tc, &req.code)
		.ok_or_else(|| V8ErrorPayload::new("Failed to allocate V8 source string"))?;
	let filename = v8::String::new(&tc, &req.filename)
		.ok_or_else(|| V8ErrorPayload::new("Failed to allocate V8 filename string"))?;
	let origin = script_origin(&tc, filename, false);

	let script = v8::Script::compile(&tc, source, Some(&origin)).ok_or_else(|| tc_err(&mut tc))?;
	let result_val = script.run(&tc).ok_or_else(|| tc_err(&mut tc))?;

	pump_tasks_and_microtasks(&mut tc, task_queue)?;

	let root_settled_val = if let Ok(promise) = v8::Local::<v8::Promise>::try_from(result_val) {
		drive_promise(&mut tc, promise, &req.run_id, rx, task_queue)?
	} else {
		result_val
	};

	emit_final_value(&mut tc, req, root_settled_val, rx, task_queue)?;
	bridge_state_mut(&mut tc).clear_all_timers();
	drain_pending_resolvers(&mut tc, &req.run_id, rx, task_queue)
}

fn emit_final_value<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	req: &RunRequest,
	root_settled_val: v8::Local<'s, v8::Value>,
	rx: &Receiver<V8Inbound>,
	task_queue: &IsolateTaskQueue,
) -> Result<(), V8ErrorPayload> {
	let final_expr = bridge_state_mut(tc).take_final_expr();
	let value_to_emit = if req.suppress_final_expr {
		None
	} else if let Some(val_global) = final_expr {
		let val = v8::Local::new(tc, &val_global);
		if let Ok(promise) = v8::Local::<v8::Promise>::try_from(val) {
			Some(drive_promise(tc, promise, &req.run_id, rx, task_queue)?)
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

/// Settle any floated bridge calls or background V8 jobs started by the cell
/// so promises stored in persistent globals resolve cleanly inside the active
/// run (matching the host's `heldResult` drain).
fn drain_pending_resolvers(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	run_id: &str,
	rx: &Receiver<V8Inbound>,
	task_queue: &IsolateTaskQueue,
) -> Result<(), V8ErrorPayload> {
	loop {
		pump_tasks_and_microtasks(tc, task_queue)?;
		let has_bridge = bridge_state(tc).has_pending_resolvers();
		let has_bg = tc.has_pending_background_tasks();
		if task_queue.has_ready_tasks() {
			continue;
		}
		if !has_bridge && !has_bg {
			return Ok(());
		}
		wait_for_inbound_or_task(tc, run_id, rx, task_queue, has_bridge, has_bg, None)?;
	}
}

/// Pump bridge replies, V8 foreground tasks, and microtasks until `promise`
/// settles, fails, or is cancelled.
fn drive_promise<'s>(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
	promise: v8::Local<'s, v8::Promise>,
	run_id: &str,
	rx: &Receiver<V8Inbound>,
	task_queue: &IsolateTaskQueue,
) -> Result<v8::Local<'s, v8::Value>, V8ErrorPayload> {
	loop {
		pump_tasks_and_microtasks(tc, task_queue)?;
		match promise.state() {
			v8::PromiseState::Fulfilled => return Ok(promise.result(tc)),
			v8::PromiseState::Rejected => {
				let reason = promise.result(tc);
				return Err(format_js_value_error(tc, reason, None));
			},
			v8::PromiseState::Pending => {
				let has_bridge = bridge_state(tc).has_pending_resolvers();
				let has_bg = tc.has_pending_background_tasks();
				let next_timer = bridge_state(tc).next_timer_deadline();
				let has_timers = next_timer.is_some();
				if task_queue.has_ready_tasks()
					|| next_timer.is_some_and(|deadline| deadline <= Instant::now())
				{
					continue;
				}
				if !has_bridge && !has_bg && !has_timers {
					return Err(V8ErrorPayload::new(
						"Top-level Promise settled neither resolved nor rejected (no pending host \
						 operations)",
					));
				}
				wait_for_inbound_or_task(tc, run_id, rx, task_queue, has_bridge, has_bg, next_timer)?;
			},
		}
	}
}

fn wait_for_inbound_or_task(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	run_id: &str,
	rx: &Receiver<V8Inbound>,
	task_queue: &IsolateTaskQueue,
	has_bridge: bool,
	has_bg: bool,
	next_timer: Option<Instant>,
) -> Result<(), V8ErrorPayload> {
	let timer_wait = next_timer.map(|d| d.saturating_duration_since(Instant::now()));
	let poll_wait = match (has_bg, timer_wait) {
		(true, Some(tw)) => Some(tw.min(BG_TASK_POLL_INTERVAL)),
		(true, None) => Some(BG_TASK_POLL_INTERVAL),
		(false, Some(tw)) => Some(tw.min(BG_TASK_POLL_INTERVAL)),
		(false, None) => None,
	};
	match (has_bridge, poll_wait) {
		(true, None) => handle_inbound_msg(tc, run_id, rx.recv().ok()),
		(true, Some(dur)) => match rx.recv_timeout(dur) {
			Ok(msg) => handle_inbound_msg(tc, run_id, Some(msg)),
			Err(RecvTimeoutError::Timeout) => Ok(()),
			Err(RecvTimeoutError::Disconnected) => handle_inbound_msg(tc, run_id, None),
		},
		(false, Some(dur)) => {
			match rx.try_recv() {
				Ok(msg) => return handle_inbound_msg(tc, run_id, Some(msg)),
				Err(TryRecvError::Disconnected) => return handle_inbound_msg(tc, run_id, None),
				Err(TryRecvError::Empty) => {},
			}
			if bridge_state(tc).control().is_cancelled() {
				tc.cancel_terminate_execution();
				return Err(V8ErrorPayload::abort("Execution aborted"));
			}
			task_queue.wait_for_ready(dur);
			Ok(())
		},
		(false, None) => Ok(()),
	}
}

fn handle_inbound_msg(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	run_id: &str,
	msg: Option<V8Inbound>,
) -> Result<(), V8ErrorPayload> {
	match msg {
		Some(V8Inbound::ToolReply { id, ok, value, error }) => {
			settle_tool_reply(
				tc,
				&id,
				ok,
				value.as_ref().map(crate::protocol::RawJson::as_str),
				error,
			);
			Ok(())
		},
		Some(V8Inbound::Run(busy)) => {
			bridge_state_mut(tc).emit(V8Outbound::Result {
				run_id: busy.run_id,
				ok:     false,
				error:  Some(V8ErrorPayload::new("V8 isolate is busy executing another cell")),
			});
			Ok(())
		},
		Some(V8Inbound::Cancel { run_id: cancel_id }) => {
			if cancel_id == run_id {
				tc.cancel_terminate_execution();
				return Err(V8ErrorPayload::abort("Execution aborted"));
			}
			Ok(())
		},
		Some(V8Inbound::Close) | None => {
			tc.cancel_terminate_execution();
			bridge_state_mut(tc).mark_should_close();
			Err(V8ErrorPayload::abort("V8 runtime closed"))
		},
	}
}

struct DrainGuard<'a>(&'a AtomicBool);

impl Drop for DrainGuard<'_> {
	fn drop(&mut self) {
		self.0.store(false, Ordering::Release);
	}
}

fn pump_tasks_and_microtasks(
	tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, '_, v8::HandleScope<'_>>>,
	task_queue: &IsolateTaskQueue,
) -> Result<(), V8ErrorPayload> {
	loop {
		tc.perform_microtask_checkpoint();
		if tc.has_caught() || tc.has_terminated() {
			return Err(tc_err(tc));
		}
		if task_queue.draining.swap(true, Ordering::AcqRel) {
			return Ok(());
		}
		let guard = DrainGuard(&task_queue.draining);
		let mut ran_any = false;
		while let Some(task) = task_queue.pop_ready() {
			let control = bridge_state(tc).control();
			if control.is_cancelled() || control.is_heap_limit_exceeded() || tc.has_terminated() {
				drop(task);
				return Err(tc_err(tc));
			}
			task.run();
			ran_any = true;
			if tc.has_caught() || tc.has_terminated() {
				return Err(tc_err(tc));
			}
		}
		while let Some((cb_global, arg_globals)) = bridge_state_mut(tc).pop_due_timer(Instant::now())
		{
			let control = bridge_state(tc).control();
			if control.is_cancelled() || control.is_heap_limit_exceeded() || tc.has_terminated() {
				return Err(tc_err(tc));
			}
			let cb = v8::Local::new(tc, &cb_global);
			let recv = tc.get_current_context().global(tc);
			let local_args: Vec<v8::Local<'_, v8::Value>> =
				arg_globals.iter().map(|g| v8::Local::new(tc, g)).collect();
			let _ = cb.call(tc, recv.into(), &local_args);
			ran_any = true;
			if tc.has_caught() || tc.has_terminated() {
				return Err(tc_err(tc));
			}
		}
		drop(guard);
		if !ran_any {
			return Ok(());
		}
	}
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
	bridge_state_mut(ctx_scope).clear_all_timers();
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
