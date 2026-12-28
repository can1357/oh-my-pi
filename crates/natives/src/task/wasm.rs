//! WebAssembly implementation of the blocking task interface.
//!
//! Keeps the same public surface as the native build (`CancelToken`,
//! `AbortReason`, `Promise<T>`, `blocking`, `blocking_mapped`) without pulling
//! in `omp-shell`, `omp-vfs`, Tokio, or the native profiler.

use std::{
	panic::{AssertUnwindSafe, catch_unwind},
	sync::{
		Arc, Weak,
		atomic::{AtomicU8, Ordering},
	},
	time::{Duration, Instant},
};

use napi::{Env, Error, Result, Status, Task, bindgen_prelude::*};

/// Why an operation was cancelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum AbortReason {
	/// Cancelled for a reason the caller did not classify.
	Unknown = 1,
	/// The operation timed out.
	Timeout = 2,
	/// A JavaScript `AbortSignal` fired.
	Signal  = 3,
	/// Cancelled by user action.
	User    = 4,
}

impl TryFrom<u8> for AbortReason {
	type Error = ();

	fn try_from(value: u8) -> std::result::Result<Self, Self::Error> {
		match value {
			1 => Ok(Self::Unknown),
			2 => Ok(Self::Timeout),
			3 => Ok(Self::Signal),
			4 => Ok(Self::User),
			_ => Err(()),
		}
	}
}

impl std::fmt::Display for AbortReason {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::Unknown => f.write_str("Unknown"),
			Self::Timeout => f.write_str("Timeout"),
			Self::Signal => f.write_str("Signal"),
			Self::User => f.write_str("User"),
		}
	}
}

#[derive(Default)]
struct Flag {
	reason: AtomicU8,
}

impl Flag {
	fn cause(&self) -> Option<AbortReason> {
		AbortReason::try_from(self.reason.load(Ordering::Acquire)).ok()
	}

	fn abort(&self, reason: AbortReason) {
		let _ = self
			.reason
			.compare_exchange(0, reason as u8, Ordering::AcqRel, Ordering::Acquire);
	}
}

/// A shared handle that can abort a [`CancelToken`].
#[derive(Clone, Default)]
pub struct AbortToken(Option<Weak<Flag>>);

impl AbortToken {
	/// Abort the linked token if it has not already been aborted.
	pub fn abort(&self, reason: AbortReason) {
		if let Some(flag) = &self.0
			&& let Some(flag) = flag.upgrade()
		{
			flag.abort(reason);
		}
	}
}

/// Token for cooperative cancellation of blocking work.
///
/// Call `heartbeat()` periodically inside long-running work to check for
/// cancellation requests from timeouts or abort signals.
#[derive(Clone, Default)]
pub struct CancelToken {
	deadline: Option<Arc<Instant>>,
	flag:     Option<Arc<Flag>>,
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
		let mut result = Self {
			deadline: timeout_ms
				.map(|ms| Arc::new(Instant::now() + Duration::from_millis(u64::from(ms)))),
			flag:     None,
		};
		if let Some(raw_signal) = signal {
			// Do not wrap an already-aborted signal: the wrapper replaces its
			// `onabort` handler.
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
		if let Some(reason) = self.abort_reason() {
			return Err(Error::from_reason(format!("Aborted: {reason:?}")));
		}
		if self.deadline_expired() {
			return Err(Error::from_reason("Aborted: Timeout"));
		}
		Ok(())
	}

	/// Get an abort token for external cancellation.
	pub fn abort_token(&self) -> AbortToken {
		AbortToken(self.flag.as_ref().map(Arc::downgrade))
	}

	/// Emplaces a cancel token if there is none, returns the abort token.
	pub fn emplace_abort_token(&mut self) -> AbortToken {
		AbortToken(Some(Arc::downgrade(self.flag.get_or_insert_with(Arc::default))))
	}

	/// Check if already aborted (non-blocking).
	pub fn aborted(&self) -> bool {
		self.abort_reason().is_some() || self.deadline_expired()
	}

	/// Return explicit abort-flag state, without treating an elapsed deadline
	/// as an abort.
	pub fn abort_reason(&self) -> Option<AbortReason> {
		self.flag.as_ref().and_then(|flag| flag.cause())
	}

	fn deadline_expired(&self) -> bool {
		self
			.deadline
			.as_ref()
			.is_some_and(|deadline| Instant::now() >= **deadline)
	}
}

/// Construct the same named rejection napi uses when an `AbortSignal` cancels
/// async work.
pub fn abort_error(env: Env, reason: AbortReason) -> Error {
	let message = format!("Aborted: {reason:?}");
	let built: Result<Error> = (|| {
		let mut error = env.create_error(Error::new(Status::Cancelled, message.clone()))?;
		error.set_named_property("name", "AbortError")?;
		Ok(Error::from(error.to_unknown()))
	})();
	built.unwrap_or_else(|_| Error::new(Status::Cancelled, message))
}

/// Task that runs blocking work through napi's async-task machinery.
pub struct Blocking<T>
where
	T: Send + 'static,
{
	tag:          &'static str,
	cancel_token: CancelToken,
	work:         Option<Box<dyn FnOnce(CancelToken) -> Result<T> + Send>>,
}

impl<T> Task for Blocking<T>
where
	T: ToNapiValue + Send + 'static + TypeName,
{
	type JsValue = T;
	type Output = T;

	fn compute(&mut self) -> Result<Self::Output> {
		let work = self.work.take().ok_or_else(|| {
			Error::from_reason(format!("BlockingTask `{}`: work already consumed", self.tag))
		})?;
		let cancel_token = self.cancel_token.clone();
		catch_unwind(AssertUnwindSafe(|| work(cancel_token))).unwrap_or_else(|payload| {
			let message = payload
				.downcast_ref::<&str>()
				.map(|message| (*message).to_owned())
				.or_else(|| payload.downcast_ref::<String>().cloned())
				.unwrap_or_else(|| "non-string panic payload".to_owned());
			Err(Error::new(
				Status::GenericFailure,
				format!("native task `{}` panicked: {message}", self.tag),
			))
		})
	}

	fn resolve(&mut self, env: Env, output: Self::Output) -> Result<Self::JsValue> {
		if let Some(reason) = self.cancel_token.abort_reason() {
			return Err(abort_error(env, reason));
		}
		Ok(output)
	}
}

/// Promise type produced by [`blocking`].
pub type Promise<T> = AsyncTask<Blocking<T>>;

/// Create an `AsyncTask` that runs blocking work through napi.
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

/// Like [`Blocking`], but the work closure fails with a typed domain error
/// that a reject hook converts on the JS thread.
pub struct BlockingMapped<T, E>
where
	T: Send + 'static,
	E: Send + 'static,
{
	tag:          &'static str,
	cancel_token: CancelToken,
	work:         Option<Box<dyn FnOnce(CancelToken) -> std::result::Result<T, E> + Send>>,
	error:        Option<E>,
	reject_hook:  fn(Env, E) -> Error,
	cancel_hook:  fn(Env, AbortReason) -> Error,
}

impl<T, E> Task for BlockingMapped<T, E>
where
	T: ToNapiValue + Send + 'static + TypeName,
	E: Send + 'static,
{
	type JsValue = T;
	type Output = T;

	fn compute(&mut self) -> Result<Self::Output> {
		let work = self.work.take().ok_or_else(|| {
			Error::from_reason(format!("BlockingMapped `{}`: work already consumed", self.tag))
		})?;
		let cancel_token = self.cancel_token.clone();
		match catch_unwind(AssertUnwindSafe(|| work(cancel_token))) {
			Ok(Ok(value)) => Ok(value),
			Ok(Err(domain)) => {
				self.error = Some(domain);
				Err(Error::from_reason("BlockingMapped: pending domain error"))
			},
			Err(payload) => {
				let message = payload
					.downcast_ref::<&str>()
					.map(|message| (*message).to_owned())
					.or_else(|| payload.downcast_ref::<String>().cloned())
					.unwrap_or_else(|| "non-string panic payload".to_owned());
				Err(Error::new(
					Status::GenericFailure,
					format!("native task `{}` panicked: {message}", self.tag),
				))
			},
		}
	}

	fn reject(&mut self, env: Env, err: Error) -> Result<Self::JsValue> {
		match self.error.take() {
			Some(domain) => Err((self.reject_hook)(env, domain)),
			None => Err(err),
		}
	}

	fn resolve(&mut self, env: Env, output: Self::Output) -> Result<Self::JsValue> {
		if let Some(reason) = self.cancel_token.abort_reason() {
			return Err((self.cancel_hook)(env, reason));
		}
		Ok(output)
	}
}

/// Promise type produced by [`blocking_mapped`].
pub type MappedPromise<T, E> = AsyncTask<BlockingMapped<T, E>>;

/// Like [`blocking`], but the closure fails with a typed domain error and
/// `reject_hook` converts it into the JS error on the JS thread.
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
