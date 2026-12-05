//! Shared test wait bounds and per-shell cancel grace seam.
//!
//! Tests in `omp-shell` wait on events with [`WAIT_BOUND`] rather than tight
//! 100 ms–5 s deadlines that fail under host CPU load, while still ending
//! promptly with a clear panic message under plain `cargo test` (without
//! nextest). Tests of cancellation behavior widen only their own [`Shell`]'s
//! cancel graces via [`shell_with_cancel_grace`] (to [`LONG_GRACE`], strictly
//! past [`WAIT_BOUND`]) so they never race production's 1 s / 1.25 s / 2 s
//! graces or interfere with concurrent tests in the same process.

use std::{path::Path, time::Duration};

use crate::{Shell, ShellOptions};

/// Per-wait upper bound for event waits in `omp-shell` tests.
///
/// Generous enough that healthy tests under heavy CPU load do not hit it,
/// while still failing a genuinely hung test cleanly by name under plain
/// `cargo test` (well inside `.config/nextest.toml`'s 240 s limit).
pub const WAIT_BOUND: Duration = Duration::from_secs(60);

/// Cancel grace for tests that verify behavior inside a cancel grace or early
/// return on child exit.
///
/// Strictly greater than [`WAIT_BOUND`], so a regression that waits out the
/// grace instead of returning early trips [`WAIT_BOUND`] and fails by name.
pub const LONG_GRACE: Duration = Duration::from_secs(120);

/// Lifetime for fixture processes that must not exit on their own before the
/// test ends or cancels them (past `.config/nextest.toml`'s 240 s bound).
pub const FIXTURE_LIFETIME: Duration = Duration::from_secs(600);

/// A [`Shell`] whose cancel graces (`TERM_GRACE`, `CANCEL_READER_GRACE`, and
/// `CANCEL_RUN_GRACE`) are all set to `grace`, scoped strictly to this shell
/// instance.
#[must_use]
pub fn shell_with_cancel_grace(options: Option<ShellOptions>, grace: Duration) -> Shell {
	Shell::with_cancel_grace(options, grace)
}

/// Awaits `future` within [`WAIT_BOUND`], panicking with `what` and the bound
/// if it does not finish in time.
pub async fn within<F: Future>(what: &str, future: F) -> F::Output {
	tokio::time::timeout(WAIT_BOUND, future)
		.await
		.unwrap_or_else(|_| panic!("{what} (waited {}s)", WAIT_BOUND.as_secs()))
}

/// Polls `cond` every `poll` until it returns `Some(value)` within
/// [`WAIT_BOUND`].
pub async fn until_some<T>(what: &str, poll: Duration, mut cond: impl FnMut() -> Option<T>) -> T {
	within(what, async move {
		loop {
			if let Some(value) = cond() {
				return value;
			}
			tokio::time::sleep(poll).await;
		}
	})
	.await
}

/// Waits until `path` exists within [`WAIT_BOUND`].
pub async fn until_exists(what: &str, path: &Path) {
	until_some(what, Duration::from_millis(10), || path.exists().then_some(())).await;
}
