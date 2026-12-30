use std::{
	sync::{
		Arc, Mutex, Weak,
		atomic::{AtomicU8, Ordering},
	},
	time::{Duration, Instant},
};

use anyhow::{Error, Result};
use tokio::sync::Notify;

#[derive(Debug, Clone, Copy)]
#[repr(u8)]
pub enum AbortReason {
	Unknown = 1,
	Timeout = 2,
	Signal  = 3,
	User    = 4,
}

impl TryFrom<u8> for AbortReason {
	type Error = ();

	fn try_from(value: u8) -> std::result::Result<Self, ()> {
		match value {
			0 => Err(()),
			2 => Ok(Self::Timeout),
			3 => Ok(Self::Signal),
			4 => Ok(Self::User),
			_ => Ok(Self::Unknown),
		}
	}
}

#[derive(Debug, Default)]
struct Flag {
	reason:   AtomicU8,
	notifier: Notify,
}

impl Flag {
	fn cause(&self) -> Option<AbortReason> {
		self.reason.load(Ordering::Relaxed).try_into().ok()
	}

	async fn wait(&self) -> AbortReason {
		if let Some(reason) = self.cause() {
			return reason;
		}
		let notifier = self.notifier.notified();
		if let Some(reason) = self.cause() {
			return reason;
		}
		notifier.await;
		self.cause().unwrap_or(AbortReason::Unknown)
	}

	fn abort(&self, reason: AbortReason) {
		let old = self.reason.swap(reason as u8, Ordering::SeqCst);
		if old == 0 {
			self.notifier.notify_waiters();
		}
	}
}

/// A run deadline that a wait on the user can suspend.
///
/// Time spent while it is paused does not count, and a resume continues with
/// the time that was left. Pauses nest; the deadline runs again when the last
/// one resumes.
#[derive(Debug)]
pub struct Deadline {
	state:   Mutex<DeadlineState>,
	changed: Notify,
}

#[derive(Debug)]
struct DeadlineState {
	/// When the deadline elapses; `None` while paused.
	expires:   Option<Instant>,
	/// Time left at the first of the open pauses.
	remaining: Duration,
	pauses:    u32,
}

impl Deadline {
	#[must_use]
	pub fn new(timeout: Duration) -> Self {
		Self {
			state:   Mutex::new(DeadlineState {
				expires:   Some(Instant::now() + timeout),
				remaining: timeout,
				pauses:    0,
			}),
			changed: Notify::new(),
		}
	}

	fn state(&self) -> std::sync::MutexGuard<'_, DeadlineState> {
		self
			.state
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner)
	}

	/// Stop the clock until the matching [`Self::resume`].
	pub fn pause(&self) {
		let mut state = self.state();
		state.pauses += 1;
		if state.pauses > 1 {
			return;
		}
		if let Some(expires) = state.expires.take() {
			state.remaining = expires.saturating_duration_since(Instant::now());
		}
		drop(state);
		self.changed.notify_waiters();
	}

	/// End one [`Self::pause`]; the last one restarts the clock with the time
	/// that was left.
	pub fn resume(&self) {
		let mut state = self.state();
		if state.pauses == 0 {
			return;
		}
		state.pauses -= 1;
		if state.pauses > 0 {
			return;
		}
		state.expires = Some(Instant::now() + state.remaining);
		drop(state);
		self.changed.notify_waiters();
	}

	/// Time left before the deadline elapses; `None` while paused.
	#[must_use]
	pub fn remaining(&self) -> Option<Duration> {
		self
			.state()
			.expires
			.map(|expires| expires.saturating_duration_since(Instant::now()))
	}

	fn elapsed(&self) -> bool {
		self.remaining().is_some_and(|left| left.is_zero())
	}

	async fn wait(&self) {
		loop {
			// Registered before reading the state, so a pause or resume between
			// the read and the wait still wakes it.
			let changed = self.changed.notified();
			tokio::pin!(changed);
			changed.as_mut().enable();
			let expires = self.state().expires;
			match expires {
				Some(expires) => tokio::select! {
					() = tokio::time::sleep_until(expires.into()) => if self.elapsed() { return },
					() = &mut changed => {},
				},
				None => changed.await,
			}
		}
	}
}

#[derive(Clone, Debug, Default)]
pub struct CancelToken {
	deadline: Option<Arc<Deadline>>,
	flag:     Option<Arc<Flag>>,
}

impl From<()> for CancelToken {
	fn from((): ()) -> Self {
		Self::default()
	}
}

impl CancelToken {
	#[must_use]
	pub fn new(timeout_ms: Option<u32>) -> Self {
		Self::with_timeout(timeout_ms.map(|ms| Duration::from_millis(u64::from(ms))))
	}

	#[must_use]
	pub fn with_timeout(timeout: Option<Duration>) -> Self {
		Self::with_deadline(timeout.map(|duration| Arc::new(Deadline::new(duration))))
	}

	/// A token bounded by `deadline`, which its owner may pause and resume.
	#[must_use]
	pub const fn with_deadline(deadline: Option<Arc<Deadline>>) -> Self {
		Self { deadline, flag: None }
	}

	pub fn heartbeat(&self) -> Result<()> {
		if let Some(flag) = &self.flag
			&& let Some(reason) = flag.cause()
		{
			return Err(Error::msg(format!("Aborted: {reason:?}")));
		}
		if self
			.deadline
			.as_ref()
			.is_some_and(|deadline| deadline.elapsed())
		{
			return Err(Error::msg("Aborted: Timeout"));
		}
		Ok(())
	}

	/// Return the explicit abort flag reason, excluding an elapsed deadline.
	///
	/// Completion callbacks use this to distinguish an `AbortSignal` from a
	/// timeout that elapsed only while the JavaScript thread was busy settling
	/// a result that had already completed within budget.
	pub fn abort_reason(&self) -> Option<AbortReason> {
		self.flag.as_ref().and_then(|flag| flag.cause())
	}

	pub async fn wait(&self) -> AbortReason {
		if let Some(flag) = self.flag.as_ref().and_then(|flag| flag.cause()) {
			return flag;
		}

		let by_flag = async {
			let Some(flag) = self.flag.as_ref() else {
				return std::future::pending().await;
			};
			flag.wait().await
		};

		let by_timeout = async {
			let Some(deadline) = self.deadline.as_ref() else {
				return std::future::pending().await;
			};
			deadline.wait().await;
			AbortReason::Timeout
		};

		tokio::select! {
			reason = by_flag => reason,
			reason = by_timeout => reason,
		}
	}

	pub fn abort_token(&self) -> AbortToken {
		AbortToken(self.flag.as_ref().map(Arc::downgrade))
	}

	pub fn emplace_abort_token(&mut self) -> AbortToken {
		AbortToken(Some(Arc::downgrade(self.flag.get_or_insert_default())))
	}

	#[must_use]
	pub fn aborted(&self) -> bool {
		if let Some(flag) = &self.flag
			&& flag.cause().is_some()
		{
			return true;
		}
		self
			.deadline
			.as_ref()
			.is_some_and(|deadline| deadline.elapsed())
	}
}

#[derive(Clone, Default)]
pub struct AbortToken(Option<Weak<Flag>>);

impl AbortToken {
	pub fn abort(&self, reason: AbortReason) {
		if let Some(flag) = &self.0
			&& let Some(flag) = flag.upgrade()
		{
			flag.abort(reason);
		}
	}
}

#[cfg(test)]
mod tests {
	use std::{
		sync::Arc,
		time::{Duration, Instant},
	};

	use super::{AbortReason, CancelToken, Deadline};

	#[test]
	fn abort_reason_ignores_an_elapsed_deadline_but_reports_an_explicit_abort() {
		let expired = CancelToken::with_timeout(Some(Duration::ZERO));
		assert!(expired.heartbeat().is_err());
		assert!(expired.abort_reason().is_none());

		let mut signaled = CancelToken::default();
		signaled.emplace_abort_token().abort(AbortReason::Signal);
		assert!(matches!(signaled.abort_reason(), Some(AbortReason::Signal)));
	}

	#[tokio::test]
	async fn a_paused_deadline_does_not_elapse_and_resumes_with_the_time_left() {
		let deadline = Arc::new(Deadline::new(Duration::from_millis(400)));
		let token = CancelToken::with_deadline(Some(Arc::clone(&deadline)));
		let waiting = tokio::spawn({
			let token = token.clone();
			async move { token.wait().await }
		});
		tokio::time::sleep(Duration::from_millis(100)).await;
		deadline.pause();
		deadline.pause();
		assert!(deadline.remaining().is_none());
		tokio::time::sleep(Duration::from_millis(600)).await;
		assert!(!token.aborted(), "a paused deadline elapsed");
		deadline.resume();
		tokio::time::sleep(Duration::from_millis(400)).await;
		assert!(!token.aborted(), "one of two pauses resumed the clock");
		assert!(!waiting.is_finished());
		let resumed = Instant::now();
		deadline.resume();
		let reason = tokio::time::timeout(Duration::from_secs(5), waiting)
			.await
			.unwrap()
			.unwrap();
		assert!(matches!(reason, AbortReason::Timeout));
		// About 300 ms were left at the pause; none of the paused time counted.
		assert!(
			resumed.elapsed() >= Duration::from_millis(250),
			"resumed after {:?}",
			resumed.elapsed()
		);
		assert!(token.aborted());
	}
}
