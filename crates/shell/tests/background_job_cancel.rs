//! Cancelling a run reaches the in-process background jobs it started, so a
//! run cancelled while it `wait`s on one ends at once and reports why (its
//! result says it timed out; like bash killed by a signal, the shell prints
//! nothing).
#![cfg(unix)]

use omp_shell::{
	ShellRunOptions,
	cancel::CancelToken,
	testkit::wait::{FIXTURE_LIFETIME, LONG_GRACE, shell_with_cancel_grace, within},
};

/// Each `&` job had a token of its own that the run's token did not reach, so
/// the cancelled run sat in `wait` until the host's grace aborted it.
///
/// The shell's cancel graces are widened past `WAIT_BOUND` (`LONG_GRACE`), so
/// a run that still waits out the grace trips `WAIT_BOUND` cleanly by name,
/// while a working cancel passes regardless of host CPU load.
#[tokio::test(flavor = "multi_thread")]
async fn cancelled_run_stops_waiting_on_its_background_job() {
	let secs = FIXTURE_LIFETIME.as_secs();
	for script in [
		format!("sleep {secs} & wait; echo after"),
		format!("{{ sleep {secs}; }} & wait %1; echo after"),
	] {
		let (tx, rx) = flume::unbounded::<String>();
		let shell = shell_with_cancel_grace(None, LONG_GRACE);
		let result = within(
			&format!("cancelled run `{script}` did not stop waiting on its background job"),
			shell.run(
				ShellRunOptions { command: script.clone(), ..Default::default() },
				Some(tx),
				CancelToken::new(Some(300)),
			),
		)
		.await
		.expect("run");
		let output: String = rx.drain().collect();

		assert!(!output.contains("after"), "`{script}` kept running: {output:?}");
		assert_eq!((result.exit_code, result.timed_out), (None, true), "`{script}`");
	}
}
