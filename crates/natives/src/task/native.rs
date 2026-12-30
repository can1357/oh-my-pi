//! Blocking work scheduling for N-API exports.
//!
//! # Overview
//! Runs CPU-bound or blocking Rust work on libuv's thread pool via napi's
//! `Task` trait, with profiling and cancellation support.
//!
//! # Cancellation
//! Pass a `CancelToken` to blocking tasks. Work must check
//! `CancelToken::heartbeat()` periodically to respect cancellation.
//!
//! # Profiling
//! Samples are always collected into a circular buffer. Call
//! `get_work_profile()` to retrieve the last N seconds of data.
//!
//! # Usage
//! ```ignore
//! use crate::work::{blocking_task, CancelToken};
//!
//! #[napi]
//! fn my_heavy_work(signal: Option<AbortSignal>) -> AsyncTask<impl Task<...>> {
//!     let ct = CancelToken::new(None, signal);
//!     blocking_task("my_work", ct, |ct| {
//!         ct.heartbeat()?;
//!         // ... heavy computation ...
//!         Ok(result)
//!     })
//! }
//! ```

use std::{
	future::{self, Future},
	panic::{AssertUnwindSafe, catch_unwind},
	pin::pin,
	sync::{Arc, LazyLock},
};

use futures::FutureExt;
use napi::{Env, Error, Result, Status, Task, bindgen_prelude::*};
use omp_shell::cancel as core_cancel;
pub use omp_shell::cancel::{AbortReason, AbortToken};
use omp_vfs::{BlockingFs, Fs};
use tokio::task::JoinHandle;
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

use crate::{
	memory::{Settled, native_work},
	prof::profile_region,
};

// ─────────────────────────────────────────────────────────────────────────────
// Cancellation
// ─────────────────────────────────────────────────────────────────────────────

/// Token for cooperative cancellation of blocking work.
///
/// Call `heartbeat()` periodically inside long-running work to check for
/// cancellation requests from timeouts or abort signals.
#[derive(Clone, Default)]
pub struct CancelToken {
	core: core_cancel::CancelToken,
}

impl From<()> for CancelToken {
	fn from((): ()) -> Self {
		Self::default()
	}
}

/// Returns whether a JavaScript abort signal has already been aborted.
///
/// Invalid values are tolerated so optional cancellation never rejects an
/// otherwise valid native operation.
pub fn signal_aborted(signal: &Unknown) -> bool {
	signal
		.coerce_to_object()
		.and_then(|object| object.get_named_property::<bool>("aborted"))
		.unwrap_or(false)
}

impl CancelToken {
	/// Create a new cancel token from optional timeout and abort signal.
	pub fn new(timeout_ms: Option<u32>, signal: Option<Unknown>) -> Self {
		Self::with_core(core_cancel::CancelToken::new(timeout_ms), signal)
	}

	/// A cancel token bounded by a deadline its owner may pause, and an optional
	/// abort signal.
	pub fn with_deadline(
		deadline: Option<Arc<core_cancel::Deadline>>,
		signal: Option<Unknown>,
	) -> Self {
		Self::with_core(core_cancel::CancelToken::with_deadline(deadline), signal)
	}

	fn with_core(core: core_cancel::CancelToken, signal: Option<Unknown>) -> Self {
		let mut result = Self { core };
		if let Some(raw_signal) = signal {
			// `on_abort` only fires for a future JS `abort` event. Do not wrap an
			// already-aborted signal: napi's wrapper replaces its `onabort`
			// handler.
			if signal_aborted(&raw_signal) {
				result.emplace_abort_token().abort(AbortReason::Signal);
			} else if let Ok(signal) = AbortSignal::from_unknown(raw_signal) {
				let abort_token = result.emplace_abort_token();
				signal.on_abort(move || abort_token.abort(AbortReason::Signal));
			}
		}
		result
	}

	/// Check if cancellation has been requested.
	///
	/// Returns `Ok(())` if work should continue, or an error if cancelled.
	/// Call this periodically in long-running loops.
	pub fn heartbeat(&self) -> Result<()> {
		self
			.core
			.heartbeat()
			.map_err(|err| Error::from_reason(err.to_string()))
	}

	/// Wait for the cancel token to be aborted.
	pub async fn wait(&self) -> AbortReason {
		self.core.wait().await
	}

	/// A token cancelled once this one aborts or times out (for sync
	/// `walk::tree` callers); the waiter ends with the returned guard.
	pub fn cancellation(&self) -> Cancellation {
		let token = CancellationToken::new();
		let waiter = {
			let this = self.clone();
			let token = token.clone();
			napi::bindgen_prelude::spawn(async move {
				this.wait().await;
				token.cancel();
			})
		};
		Cancellation { token, waiter }
	}

	/// Get an abort token for external cancellation.
	pub fn abort_token(&self) -> AbortToken {
		self.core.abort_token()
	}

	/// Emplaces a cancel token if there is none, returns the abort token.
	pub fn emplace_abort_token(&mut self) -> AbortToken {
		self.core.emplace_abort_token()
	}

	/// Check if already aborted (non-blocking).
	pub fn aborted(&self) -> bool {
		self.core.aborted()
	}

	/// Return explicit abort-flag state, without treating an elapsed deadline
	/// as an abort. Result settlement can be delayed by a busy JS thread after
	/// work already completed within its time budget.
	pub fn abort_reason(&self) -> Option<AbortReason> {
		self.core.abort_reason()
	}

	pub fn into_core(self) -> core_cancel::CancelToken {
		self.core
	}
}

/// The N-API error for a omp-xfs walk whose root could not be read.
pub fn walk_failure(err: omp_xfs::walk::WalkError) -> Error {
	let omp_xfs::walk::WalkError::Root { path, error } = err;
	Error::from_reason(format!("Native directory scan failed for {}: {error}", path.display()))
}

/// A [`CancellationToken`] fired by a [`CancelToken`]; aborts its waiter task
/// on drop.
pub struct Cancellation {
	token:  CancellationToken,
	waiter: JoinHandle<()>,
}

impl Cancellation {
	/// The token cancelled when the originating [`CancelToken`] aborts or times
	/// out.
	pub const fn token(&self) -> &CancellationToken {
		&self.token
	}
}

impl Drop for Cancellation {
	fn drop(&mut self) {
		self.waiter.abort();
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Blocking Task - libuv thread pool integration
// ─────────────────────────────────────────────────────────────────────────────

/// Task that runs blocking work on libuv's thread pool with profiling.
///
/// This implements napi's `Task` trait, running `compute()` on a libuv worker
/// thread and `resolve()` on the main JS thread.
pub struct Blocking<T>
where
	T: Send + 'static,
{
	tag:          &'static str,
	cancel_token: CancelToken,
	work:         Option<Box<dyn FnOnce(CancelToken) -> Result<T> + Send>>,
}

/// Contain panics before they escape N-API or Tokio workers. Synchronous
/// exports that call panicking platform code use it on the JS thread, where an
/// escaping unwind aborts the host.
///
/// The recovery scope keeps the crash report on disk instead of writing to
/// stderr while a TUI is active; caught payloads may also panic during drop.
pub(crate) fn catch_worker_panic<T>(tag: &'static str, work: impl FnOnce() -> T) -> Result<T> {
	match catch_unwind(AssertUnwindSafe(|| crate::crash_handler::blocking_task_panic_scope(work))) {
		Ok(result) => Ok(result),
		Err(payload) => Err(panic_error(tag, payload)),
	}
}

/// Convert a caught worker panic payload into the task's rejection error.
fn panic_error(tag: &'static str, payload: Box<dyn std::any::Any + Send>) -> Error {
	let message = crate::crash_handler::panic_payload(&*payload);
	dispose_panic_payload(payload);
	Error::new(Status::GenericFailure, format!("native task `{tag}` panicked: {message}"))
}

impl<T> Task for Blocking<T>
where
	T: ToNapiValue + Send + 'static + TypeName,
{
	type JsValue = T;
	type Output = Settled<T>;

	fn compute(&mut self) -> Result<Self::Output> {
		let _guard = profile_region(self.tag);
		let _work = native_work();
		let work = self
			.work
			.take()
			.ok_or_else(|| Error::from_reason("BlockingTask: work already consumed"))?;
		let cancel_token = self.cancel_token.clone();
		let tag = self.tag;
		// N-API's execute callback is not `extern "C-unwind"`; never let a
		// worker panic escape into its FFI frame.
		catch_worker_panic(tag, move || work(cancel_token))?.map(Settled::new)
	}

	fn resolve(&mut self, env: Env, output: Self::Output) -> Result<Self::JsValue> {
		if let Some(reason) = self.cancel_token.abort_reason() {
			return Err(abort_error(env, reason));
		}
		Ok(output.into_inner())
	}
}

/// Starts `work` on Tokio's blocking pool inside the worker panic boundary.
///
/// For async exports that fan work out: a panic rejects with an error instead
/// of reaching stderr. The work starts at the call, so several run at once
/// before any is awaited; call it on the runtime (inside [`future`]).
///
/// # Errors
/// When `work` panics or the runtime drops it.
pub fn spawn_blocking<T, F>(
	tag: &'static str,
	work: F,
) -> impl Future<Output = Result<T>> + Send + 'static
where
	F: FnOnce() -> T + Send + 'static,
	T: Send + 'static,
{
	let handle = tokio::task::spawn_blocking(move || {
		let _guard = profile_region(tag);
		let _work = native_work();
		catch_worker_panic(tag, work)
	});
	async move {
		handle
			.await
			.map_err(|err| Error::from_reason(format!("native task `{tag}` failed: {err}")))?
	}
}

/// Construct the same named rejection napi uses when an `AbortSignal` cancels
/// async work. This path handles cancellation observed after `compute` has
/// already returned successfully.
pub fn abort_error(env: Env, reason: AbortReason) -> Error {
	let message = format!("Aborted: {reason:?}");
	let built: Result<Error> = (|| {
		let mut error = env.create_error(Error::new(Status::Cancelled, message.clone()))?;
		error.set_named_property("name", "AbortError")?;
		Ok(Error::from(error.to_unknown()))
	})();
	built.unwrap_or_else(|_| Error::new(Status::Cancelled, message))
}

/// Dispose of a caught panic payload without any possibility of a second
/// unwind escaping this frame.
///
/// A [`std::panic::panic_any`] payload is an arbitrary user type whose `Drop`
/// impl may itself panic. [`Blocking::compute`] runs inside napi's async-work
/// `extern "C"` frame, so a panic escaping the payload's destructor would
/// cross the same non-`C-unwind` FFI edge the surrounding [`catch_unwind`]
/// exists to guard — force-aborting the host and defeating the recovery. The
/// drop is therefore attempted under its own [`catch_unwind`], inside a
/// crash-handler scope so the global hook records at most a disk-only crash
/// log for a panic we are about to swallow.
///
/// Leak rationale: if the destructor panics, the *secondary* payload is
/// [`std::mem::forget`]-ten instead of dropped — dropping it could panic
/// again, unwinding out of this frame after the guard already fired once.
/// Leaking one payload on this pathological path is a bounded, acceptable
/// cost; aborting the whole host process is not. `forget` on a
/// `Box<dyn Any + Send>` is always memory-safe (it only skips the destructor
/// and leaks the allocation).
pub(crate) fn dispose_panic_payload(payload: Box<dyn std::any::Any + Send>) {
	if let Err(secondary) = catch_unwind(AssertUnwindSafe(|| {
		crate::crash_handler::blocking_task_panic_scope(|| drop(payload));
	})) {
		std::mem::forget(secondary);
	}
}

pub type Promise<T> = AsyncTask<Blocking<T>>;
/// Like [`Blocking`], but the work closure fails with a typed domain error
/// that a reject hook converts on the JS thread.
///
/// The hook runs with `Env` access, so rejections can carry a real error
/// object (name/code/custom properties) instead of a bare message string.
pub struct BlockingMapped<T, E>
where
	T: Send + 'static,
	E: Send + 'static,
{
	tag:          &'static str,
	cancel_token: CancelToken,
	work:         Option<MappedWork<T, E>>,
	/// Domain error stashed by `compute` for `reject` to convert with `Env`;
	/// it can own large captured output, so it settles like a result.
	error:        Option<Settled<E>>,
	reject_hook:  fn(Env, E) -> Error,
	cancel_hook:  fn(Env, AbortReason) -> Error,
}
/// Boxed work closure for [`BlockingMapped`].
type MappedWork<T, E> = Box<dyn FnOnce(CancelToken) -> std::result::Result<T, E> + Send>;

impl<T, E> Task for BlockingMapped<T, E>
where
	T: ToNapiValue + Send + 'static + TypeName,
	E: Send + 'static,
{
	type JsValue = T;
	type Output = Settled<T>;

	fn compute(&mut self) -> Result<Self::Output> {
		let _guard = profile_region(self.tag);
		let _work = native_work();
		let work = self
			.work
			.take()
			.ok_or_else(|| Error::from_reason("BlockingMapped: work already consumed"))?;
		let cancel_token = self.cancel_token.clone();
		let tag = self.tag;
		match catch_worker_panic(tag, move || work(cancel_token)) {
			Ok(Ok(value)) => Ok(Settled::new(value)),
			Ok(Err(domain)) => {
				// Stash the typed error; the placeholder reason is replaced in
				// `reject`, which has the `Env` needed to build the rich error.
				self.error = Some(Settled::new(domain));
				Err(Error::from_reason("BlockingMapped: pending domain error"))
			},
			Err(error) => Err(error),
		}
	}

	fn reject(&mut self, env: Env, err: Error) -> Result<Self::JsValue> {
		match self.error.take() {
			Some(domain) => Err((self.reject_hook)(env, domain.into_inner())),
			None => Err(err),
		}
	}

	fn resolve(&mut self, env: Env, output: Self::Output) -> Result<Self::JsValue> {
		if let Some(reason) = self.cancel_token.abort_reason() {
			return Err((self.cancel_hook)(env, reason));
		}
		Ok(output.into_inner())
	}
}

/// Promise type produced by [`blocking_mapped`].
pub type MappedPromise<T, E> = AsyncTask<BlockingMapped<T, E>>;

/// Like [`blocking`], but the closure fails with a typed domain error and
/// `reject_hook` converts it into the JS error on the JS thread (with `Env`),
/// allowing rejections to carry structured properties.
pub fn blocking_mapped<T, E, F>(
	tag: &'static str,
	cancel_token: impl Into<CancelToken>,
	reject_hook: fn(Env, E) -> Error,
	cancel_hook: fn(Env, AbortReason) -> Error,
	work: F,
) -> MappedPromise<T, E>
where
	F: FnOnce(CancelToken) -> std::result::Result<T, E> + Send + 'static,
	T: ToNapiValue + TypeName + Send + 'static,
	E: Send + 'static,
{
	AsyncTask::new(BlockingMapped {
		tag,
		cancel_token: cancel_token.into(),
		work: Some(Box::new(work)),
		error: None,
		reject_hook,
		cancel_hook,
	})
}

/// Create an `AsyncTask` that runs blocking work on libuv's thread pool.
///
/// Returns `AsyncTask<BlockingTask<T>>` which can be returned directly from
/// `#[napi]` functions - it becomes `Promise<T>` on the JS side.
///
/// # Arguments
/// - `tag`: Profiling tag for this work (appears in flamegraphs)
/// - `cancel_token`: Token for cooperative cancellation
/// - `work`: Closure that performs the blocking work
///
/// # Example
/// ```ignore
/// #[napi]
/// fn heavy_computation(signal: Option<AbortSignal>) -> AsyncTask<impl Task<...>> {
///     let ct = CancelToken::new(None, signal);
///     blocking_task("heavy_computation", ct, |ct| {
///         for i in 0..1000 {
///             ct.heartbeat()?; // Check for cancellation
///             // ... do work ...
///         }
///         Ok(result)
///     })
/// }
/// ```
pub fn blocking<T, F>(
	tag: &'static str,
	cancel_token: impl Into<CancelToken>,
	work: F,
) -> AsyncTask<Blocking<T>>
where
	F: FnOnce(CancelToken) -> Result<T> + Send + 'static,
	T: ToNapiValue + TypeName + Send + 'static,
{
	AsyncTask::new(Blocking { tag, cancel_token: cancel_token.into(), work: Some(Box::new(work)) })
}

/// Run synchronous filesystem work without occupying libuv's pool.
///
/// Provider callbacks may need that pool for async I/O; cancellation interrupts
/// pending provider requests and releases the worker.
pub fn filesystem<'env, T, F>(
	env: &'env Env,
	tag: &'static str,
	cancel_token: CancelToken,
	fs: BlockingFs,
	work: F,
) -> Result<PromiseRaw<'env, T>>
where
	F: FnOnce(BlockingFs, CancelToken) -> Result<T> + Send + 'static,
	T: ToNapiValue + Send + 'static,
{
	let settlement_token = cancel_token.clone();
	let promise = env.spawn_future_with_callback(
		async move { Ok(run_filesystem_worker(tag, cancel_token, fs, work).await) },
		move |env, result| {
			if let Some(reason) = settlement_token.abort_reason() {
				return Err(match reason {
					AbortReason::Timeout => Error::from_reason("Aborted: Timeout"),
					_ => abort_error(*env, reason),
				});
			}
			// An elapsed deadline has no explicit abort flag. The worker was
			// already cancelled, so the provider cannot hold up this Promise.
			result.unwrap_or_else(|| Err(Error::from_reason("Aborted: Timeout")))
		},
	)?;
	// `Settled` only adds settlement reporting; the Promise still resolves to
	// `T`.
	Ok(PromiseRaw::new(env.raw(), promise.raw()))
}

/// Async twin of [`filesystem`]: runs `work(fs)` on Tokio.
///
/// The provider fs carries a cancellation that fires with `cancel_token`; on
/// abort/timeout the work future is dropped (cancelling walker tasks) and the
/// Promise rejects exactly as `filesystem` does.
pub fn filesystem_future<'env, T, F, Fut>(
	env: &'env Env,
	tag: &'static str,
	cancel_token: CancelToken,
	fs: Fs,
	work: F,
) -> Result<PromiseRaw<'env, T>>
where
	F: FnOnce(Fs) -> Fut + Send + 'static,
	Fut: Future<Output = Result<T>> + Send + 'static,
	T: ToNapiValue + Send + 'static,
{
	let settlement_token = cancel_token.clone();
	let promise = env.spawn_future_with_callback(
		async move { Ok(run_filesystem_future(tag, cancel_token, fs, work).await) },
		move |env, result| {
			if let Some(reason) = settlement_token.abort_reason() {
				return Err(match reason {
					AbortReason::Timeout => Error::from_reason("Aborted: Timeout"),
					_ => abort_error(*env, reason),
				});
			}
			result.unwrap_or_else(|| Err(Error::from_reason("Aborted: Timeout")))
		},
	)?;
	Ok(PromiseRaw::new(env.raw(), promise.raw()))
}

/// The runtime every filesystem walk runs on, and the shell's in-process
/// utilities with it ([`filesystem_runtime`]).
///
/// Separate from the addon's scheduler pool on purpose, and the separation has
/// to be a *runtime* rather than a thread: the walkers spawn their own tasks
/// for directory work (`omp_xfs`'s root scan and per-directory workers,
/// grep's executor and feeder), and a spawned task runs on the runtime it was
/// spawned from. Driving the parent elsewhere — on a blocking thread, say —
/// moves nothing, because `Handle::current()` inside it is still the host
/// runtime and every child lands back on the host's workers. Spawning the
/// parent here makes the whole descendant tree inherit this runtime.
///
/// Never dropped: dropping a runtime from inside another one panics, and this
/// lives as long as the addon.
static FS_RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
	tokio::runtime::Builder::new_multi_thread()
		// A distinct name so these threads are tellable apart from the
		// scheduler's in `/proc/<pid>/task/*/comm` when a stall is diagnosed.
		.thread_name("pi-fs-worker")
		.enable_all()
		.build()
		.expect("filesystem runtime")
});

/// [`FS_RUNTIME`]'s handle, where a shell runs its in-process utilities: they
/// walk and read files like the callers below, and on the scheduler pool a
/// long `fd` or `grep` would leave no worker for the shell's own timers and
/// every other native call.
pub(crate) fn filesystem_runtime() -> tokio::runtime::Handle {
	FS_RUNTIME.handle().clone()
}

/// Drive the work future until it settles or its caller cancels.
///
/// The work and everything it spawns run on [`FS_RUNTIME`], not on the
/// addon's scheduler pool. The filesystem callers that reach here (`glob`,
/// `grep`, `fuzzy_find`, `ast_grep`, `ast_edit`) end in synchronous syscalls —
/// `getdents64` for a directory listing, `statx` for an entry — and an
/// uncached inode parks the calling thread in uninterruptible IO for as long
/// as the device takes. The scheduler pool has one worker per CPU and is
/// shared with `shell.run`, so enough simultaneous walks there leave no worker
/// to poll anything else and every native call in the process stops.
async fn run_filesystem_future<T, F, Fut>(
	tag: &'static str,
	cancel_token: CancelToken,
	fs: Fs,
	work: F,
) -> Option<Result<Settled<T>>>
where
	F: FnOnce(Fs) -> Fut + Send + 'static,
	Fut: Future<Output = Result<T>> + Send + 'static,
	T: Send + 'static,
{
	let cancellation = CancellationToken::new();
	let _cancel_on_exit = cancellation.clone().drop_guard();
	let fs = fs.with_cancellation(cancellation.clone());
	// Set from this frame, on the caller's runtime, when it returns or is
	// dropped. The aborts below land only when an `FS_RUNTIME` worker next
	// polls the aborted task, which workers blocked in slow listings may not
	// do for long, so the walks ran on after their callers had timed out.
	// Every walk the work starts reads this flag at its next directory
	// instead.
	let stop = omp_xfs::walk::Stop::new();
	let _stop_on_exit = stop.clone().on_drop();
	let spawned = FS_RUNTIME.spawn(async move {
		let _guard = profile_region(tag);
		let _work = native_work();
		let mut work = pin!(stop.scope(work(fs)));
		let scoped = future::poll_fn(|cx| {
			crate::crash_handler::blocking_task_panic_scope(|| work.as_mut().poll(cx))
		});
		AssertUnwindSafe(scoped).catch_unwind().await
	});
	// Dropping this future must stop the walk, which is what base did when the
	// work was polled inline. A bare `JoinHandle` *detaches* on drop, so the
	// walk ran on after its caller was gone — a host-side drop (the napi
	// promise going away, env teardown) stopped nothing.
	let mut worker = AbortOnDropHandle::new(spawned);
	tokio::select! {
		biased;
		joined = &mut worker => Some(match joined {
			Ok(Ok(result)) => result.map(Settled::new),
			Ok(Err(payload)) => Err(panic_error(tag, payload)),
			Err(err) => Err(Error::from_reason(format!("native task `{tag}` failed: {err}"))),
		}),
		_ = cancel_token.wait() => {
			// Stop the walk three ways: the scope stop (set as this returns)
			// halts the walkers, the provider's cancellation ends the work in
			// flight, and aborting the task drops the future at its next yield
			// so nothing runs on unobserved.
			cancellation.cancel();
			worker.abort();
			None
		},
	}
}

/// Run `work`, and everything it spawns, on [`FS_RUNTIME`] rather than on the
/// runtime that polls the caller.
///
/// For a filesystem walk that is not a `#[napi]` promise of its own, and so
/// carries no [`CancelToken`]: today the edit tool's missing-path recovery,
/// bounded by its own deadline and stopped by its caller dropping the future
/// this returns. A walk that does own a promise goes through
/// [`run_filesystem_future`] instead.
///
/// `None` when the work panicked or was aborted; a panic is logged, since
/// there is no promise here to reject with it.
pub(crate) async fn on_filesystem_runtime<T, Fut>(tag: &'static str, work: Fut) -> Option<T>
where
	Fut: Future<Output = T> + Send + 'static,
	T: Send + 'static,
{
	let spawned = FS_RUNTIME.spawn(async move {
		let _guard = profile_region(tag);
		let _work = native_work();
		let mut work = pin!(work);
		let scoped = future::poll_fn(|cx| {
			crate::crash_handler::blocking_task_panic_scope(|| work.as_mut().poll(cx))
		});
		AssertUnwindSafe(scoped).catch_unwind().await
	});
	// A bare `JoinHandle` detaches on drop, which would leave the walk running
	// after its caller (a closed preview pump, a dropped apply) is gone.
	match AbortOnDropHandle::new(spawned).await {
		Ok(Ok(value)) => Some(value),
		Ok(Err(payload)) => {
			log::error!("{}", panic_error(tag, payload).reason);
			None
		},
		Err(_) => None,
	}
}

/// Stop waiting for a queued or running worker when its caller cancels.
async fn run_filesystem_worker<T, F>(
	tag: &'static str,
	cancel_token: CancelToken,
	fs: BlockingFs,
	work: F,
) -> Option<Result<Settled<T>>>
where
	F: FnOnce(BlockingFs, CancelToken) -> Result<T> + Send + 'static,
	T: Send + 'static,
{
	let cancellation = CancellationToken::new();
	let fs = fs.with_cancellation(cancellation.clone());
	let worker_token = cancel_token.clone();
	let mut worker = tokio::task::spawn_blocking(move || {
		let _guard = profile_region(tag);
		let _work = native_work();
		catch_worker_panic(tag, move || work(fs, worker_token))?.map(Settled::new)
	});
	tokio::select! {
		biased;
		result = &mut worker => Some(result.unwrap_or_else(|err| {
			Err(Error::from_reason(format!("native task `{tag}` failed: {err}")))
		})),
		_ = cancel_token.wait() => {
			cancellation.cancel();
			worker.abort();
			None
		},
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Async Task - Tokio runtime integration
// ─────────────────────────────────────────────────────────────────────────────

/// Run an async task on Tokio's runtime with profiling.
///
/// Use this for operations that need to `.await` (async I/O, `select!`, etc.).
/// For CPU-bound blocking work, use [`blocking_task`] instead.
///
/// # Arguments
/// - `env`: N-API environment (needed for `spawn_future`)
/// - `tag`: Profiling tag for this work
/// - `work`: Async closure that performs the work
///
/// # Example
/// ```ignore
/// #[napi]
/// fn run_async_io<'e>(env: &'e Env) -> Result<PromiseRaw<'e, String>> {
///     async_task(env, "async_io", async move {
///         let data = fetch_data().await?;
///         Ok(data)
///     })
/// }
/// ```
pub fn future<'env, T, Fut>(
	env: &'env Env,
	tag: &'static str,
	work: Fut,
) -> Result<PromiseRaw<'env, T>>
where
	Fut: Future<Output = Result<T>> + Send + 'static,
	T: ToNapiValue + Send + 'static,
{
	env.spawn_future(async move {
		let _guard = profile_region(tag);
		work.await
	})
}

#[cfg(test)]
mod tests {
	//! Regression coverage for the FFI-boundary panic guard in
	//! [`Blocking::compute`]. These exercise the trait method directly on the
	//! caller thread — libuv's async-work queue isn't running under
	//! `cargo test`, but the guard sits inside `compute`, so calling it
	//! synchronously proves the invariant: a panicking closure MUST NOT unwind
	//! past this method.

	use super::*;
	use crate::testing::SilenceHook;

	fn blocking_task<T, F>(tag: &'static str, work: F) -> Blocking<T>
	where
		T: Send + 'static,
		F: FnOnce(CancelToken) -> Result<T> + Send + 'static,
	{
		Blocking { tag, cancel_token: CancelToken::default(), work: Some(Box::new(work)) }
	}

	#[test]
	fn compute_forwards_ok_result() {
		let mut task = blocking_task("t_ok", |_| Ok(42_u32));
		assert_eq!(task.compute().unwrap().into_inner(), 42);
	}

	#[test]
	fn compute_forwards_err_result() {
		let mut task = blocking_task::<u32, _>("t_err", |_| Err(Error::from_reason("boom")));
		let err = task.compute().unwrap_err();
		assert_eq!(err.status, Status::GenericFailure);
		assert_eq!(err.reason, "boom");
	}

	#[test]
	fn compute_catches_str_literal_panic() {
		let _silence = SilenceHook::new();
		let mut task = blocking_task::<u32, _>("t_panic_str", |_| panic!("kaboom"));
		let err = task.compute().unwrap_err();
		assert_eq!(err.status, Status::GenericFailure);
		assert!(err.reason.contains("t_panic_str"), "reason = {}", err.reason);
		assert!(err.reason.contains("kaboom"), "reason = {}", err.reason);
	}

	/// The walk and everything it spawns stay off the host scheduler pool:
	/// the walkers spawn their directory work, so the syscalls that park a
	/// thread run in children, not in the future this module drives.
	#[test]
	fn filesystem_work_and_its_children_stay_off_the_host_scheduler() {
		use std::{
			sync::{Arc, Mutex},
			thread::ThreadId,
			time::Duration,
		};

		let host = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		// The host's only scheduler worker: whatever an ordinary task runs on.
		let host_worker = host
			.block_on(host.spawn(async { std::thread::current().id() }))
			.unwrap();

		let parent: Arc<Mutex<Option<ThreadId>>> = Arc::new(Mutex::new(None));
		let child: Arc<Mutex<Option<ThreadId>>> = Arc::new(Mutex::new(None));
		let parent_probe = Arc::clone(&parent);
		let child_probe = Arc::clone(&child);
		let walk = host.spawn(run_filesystem_future(
			"placement",
			CancelToken::new(None, None),
			Fs::native(),
			move |_fs| async move {
				*parent_probe.lock().unwrap() = Some(std::thread::current().id());
				// Exactly what the walkers do: spawn the directory work rather
				// than run it inline.
				let spawned = tokio::spawn(async {
					// Stands in for the syscall that parks the thread.
					std::thread::sleep(Duration::from_millis(50));
					std::thread::current().id()
				});
				*child_probe.lock().unwrap() = Some(spawned.await.unwrap());
				Ok(1_u32)
			},
		));
		assert!(matches!(host.block_on(walk).unwrap(), Some(Ok(_))));

		let parent_thread = parent.lock().unwrap().expect("the walk never ran");
		let child_thread = child.lock().unwrap().expect("the walk spawned no child");
		assert_ne!(
			parent_thread, host_worker,
			"filesystem work ran on the host scheduler worker, where it can starve every other \
			 native call"
		);
		assert_ne!(
			child_thread, host_worker,
			"filesystem work spawned a child onto the host scheduler worker, which is where the \
			 syscalls that park a thread actually run"
		);
	}

	/// Dropping the caller's future stops the walk: the work runs on another
	/// runtime, and a bare `JoinHandle` would detach on drop. Covers a walk
	/// that yields between directories; one parked in a stalled syscall is
	/// bounded by the device.
	///
	/// The start is a handshake rather than a sleep, so a slow scheduler
	/// cannot fail it; only the span between the drop and the walk's own
	/// completion is a wait, and it is generous.
	#[test]
	fn dropping_the_caller_stops_the_walk() {
		use std::{
			sync::{
				Arc,
				atomic::{AtomicBool, Ordering},
			},
			time::Duration,
		};

		let host = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		let (started_tx, started_rx) = flume::bounded::<()>(1);
		let ran_on = Arc::new(AtomicBool::new(false));
		let ran_on_probe = Arc::clone(&ran_on);

		host.block_on(async move {
			let walk = Box::pin(run_filesystem_future(
				"dropped",
				CancelToken::new(None, None),
				Fs::native(),
				move |_fs| async move {
					let _ = started_tx.send(());
					// The yield point a walker has between directories.
					tokio::time::sleep(Duration::from_secs(2)).await;
					ran_on_probe.store(true, Ordering::SeqCst);
					Ok(1_u32)
				},
			));
			let mut walk = Some(walk);
			// Let go the moment the walk is in flight.
			tokio::select! {
				_ = walk.as_mut().unwrap() => panic!("the walk finished before it was dropped"),
				started = started_rx.recv_async() => started.expect("the walk never started"),
			}
			drop(walk.take());

			tokio::time::sleep(Duration::from_secs(3)).await;
			assert!(
				!ran_on.load(Ordering::SeqCst),
				"the walk ran on after its caller was dropped, so a torn-down host leaves filesystem \
				 work running"
			);
		});
	}

	/// Dropping the caller stops work placed on the filesystem runtime. A bare
	/// `JoinHandle` detaches on drop, so without the abort guard a recovery
	/// walk would run on after the session that asked for it closed.
	///
	/// The start is a handshake rather than a sleep, so a slow scheduler
	/// cannot fail it; only the span between the drop and the work's own
	/// completion is a wait, and it is generous.
	#[test]
	fn dropping_the_caller_stops_work_on_the_filesystem_runtime() {
		use std::{
			sync::{
				Arc,
				atomic::{AtomicBool, Ordering},
			},
			time::Duration,
		};

		let host = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.unwrap();
		let (started_tx, started_rx) = flume::bounded::<()>(1);
		let ran_on = Arc::new(AtomicBool::new(false));
		let ran_on_probe = Arc::clone(&ran_on);

		host.block_on(async move {
			let work = Box::pin(on_filesystem_runtime("dropped", async move {
				let _ = started_tx.send(());
				// The yield point a walker has between directories.
				tokio::time::sleep(Duration::from_secs(2)).await;
				ran_on_probe.store(true, Ordering::SeqCst);
			}));
			let mut work = Some(work);
			// Let go the moment the work is in flight.
			tokio::select! {
				_ = work.as_mut().unwrap() => panic!("the work finished before it was dropped"),
				started = started_rx.recv_async() => started.expect("the work never started"),
			}
			drop(work.take());

			tokio::time::sleep(Duration::from_secs(3)).await;
			assert!(
				!ran_on.load(Ordering::SeqCst),
				"the work ran on after its caller was dropped, so a closed session leaves filesystem \
				 work running"
			);
		});
	}

	#[test]
	fn queued_filesystem_workers_settle_on_abort_and_timeout() {
		use std::{
			sync::{
				Arc,
				atomic::{AtomicBool, Ordering},
				mpsc,
			},
			task::Poll,
			time::Duration,
		};

		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.max_blocking_threads(1)
			.enable_all()
			.build()
			.unwrap();
		let (entered_tx, entered_rx) = mpsc::channel();
		let (release_tx, release_rx) = mpsc::channel::<()>();
		let occupied = runtime.spawn_blocking(move || {
			let _ = entered_tx.send(());
			let _ = release_rx.recv();
		});
		entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();

		let ran = Arc::new(AtomicBool::new(false));
		let mut token = CancelToken::new(None, None);
		let abort = token.emplace_abort_token();
		let ran_on_abort = Arc::clone(&ran);
		let aborted = runtime.block_on(async {
			let mut pending =
				Box::pin(run_filesystem_worker("queued", token, BlockingFs::native(), move |_, _| {
					ran_on_abort.store(true, Ordering::SeqCst);
					Ok(1_u32)
				}));
			std::future::poll_fn(|cx| {
				assert!(pending.as_mut().poll(cx).is_pending());
				Poll::Ready(())
			})
			.await;
			abort.abort(AbortReason::Signal);
			tokio::time::timeout(Duration::from_secs(1), pending).await
		});

		let ran_on_timeout = Arc::clone(&ran);
		let timed_out = runtime.block_on(async {
			tokio::time::timeout(
				Duration::from_secs(1),
				run_filesystem_worker(
					"queued",
					CancelToken::new(Some(0), None),
					BlockingFs::native(),
					move |_, _| {
						ran_on_timeout.store(true, Ordering::SeqCst);
						Ok(2_u32)
					},
				),
			)
			.await
		});

		release_tx.send(()).unwrap();
		runtime.block_on(occupied).unwrap();
		drop(runtime);
		assert!(matches!(aborted, Ok(None)), "abort waited for a busy worker");
		assert!(matches!(timed_out, Ok(None)), "deadline waited for a busy worker");
		assert!(!ran.load(Ordering::SeqCst), "cancelled queued work executed");
	}

	#[tokio::test]
	async fn filesystem_worker_panic_rejects_without_unwinding_tokio_task() {
		let _silence = SilenceHook::new();
		let result = tokio::task::spawn_blocking(|| {
			catch_worker_panic("filesystem", || -> u32 { panic!("provider worker failed") })
		})
		.await
		.expect("worker should join normally");
		let error = result.unwrap_err();
		assert_eq!(error.status, Status::GenericFailure);
		assert!(
			error
				.reason
				.contains("native task `filesystem` panicked: provider worker failed")
		);
	}

	#[test]
	fn compute_catches_formatted_panic() {
		let _silence = SilenceHook::new();
		let mut task = blocking_task::<u32, _>("t_panic_fmt", |_| {
			let n = 7;
			panic!("fmt {n}");
		});
		let err = task.compute().unwrap_err();
		assert!(err.reason.contains("fmt 7"), "reason = {}", err.reason);
	}

	#[test]
	fn compute_catches_non_string_panic() {
		let _silence = SilenceHook::new();
		let mut task = blocking_task::<u32, _>("t_panic_any", |_| {
			std::panic::panic_any(0xdead_beef_u32);
		});
		let err = task.compute().unwrap_err();
		assert!(err.reason.contains("<non-string panic payload>"), "reason = {}", err.reason);
	}

	/// Payload whose destructor itself panics — the pathological
	/// `panic_any` shape that used to double-unwind out of `compute` and
	/// abort the host across the napi `extern "C"` boundary.
	///
	/// `drop` records that it ran via `dropped`, then detonates. The
	/// [`std::thread::panicking`] guard keeps the detonation out of any
	/// *unrelated* unwind (e.g. a failing test assertion dropping the bomb),
	/// where a second panic would abort the whole test binary instead of
	/// failing one test; on the recovery path under test the thread is no
	/// longer panicking, so the bomb always fires there.
	struct DropBomb {
		dropped: &'static std::sync::atomic::AtomicBool,
	}

	impl Drop for DropBomb {
		fn drop(&mut self) {
			self
				.dropped
				.store(true, std::sync::atomic::Ordering::SeqCst);
			assert!(std::thread::panicking(), "DropBomb detonated in drop");
		}
	}

	#[test]
	fn compute_survives_payload_whose_drop_panics() {
		static DROPPED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
		let _silence = SilenceHook::new();
		let mut task = blocking_task::<u32, _>("t_drop_bomb", |_| {
			std::panic::panic_any(DropBomb { dropped: &DROPPED });
		});
		// Before the fix this aborted the process: the payload's Drop panicked
		// while `compute` returned, unwinding across napi's `extern "C"` frame.
		let err = task.compute().unwrap_err();
		assert_eq!(err.status, Status::GenericFailure);
		assert!(err.reason.contains("t_drop_bomb"), "reason = {}", err.reason);
		assert!(err.reason.contains("<non-string panic payload>"), "reason = {}", err.reason);
		assert!(
			DROPPED.load(std::sync::atomic::Ordering::SeqCst),
			"payload destructor must have run (and panicked) through the recovery path"
		);
	}

	#[test]
	fn dispose_panic_payload_swallows_drop_panic() {
		static DROPPED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
		let _silence = SilenceHook::new();
		let payload = catch_unwind(AssertUnwindSafe(|| {
			std::panic::panic_any(DropBomb { dropped: &DROPPED });
		}))
		.unwrap_err();
		assert!(!DROPPED.load(std::sync::atomic::Ordering::SeqCst), "bomb must still be armed");
		// Must return normally despite the payload's Drop panicking.
		dispose_panic_payload(payload);
		assert!(DROPPED.load(std::sync::atomic::Ordering::SeqCst), "destructor ran");
	}

	#[test]
	fn compute_rejects_second_call() {
		let mut task = blocking_task("t_double", |_| Ok(1_u32));
		assert_eq!(task.compute().unwrap().into_inner(), 1);
		let err = task.compute().unwrap_err();
		assert!(err.reason.contains("work already consumed"), "reason = {}", err.reason);
	}
}
