//! Cancelling a run reaches the in-process background jobs it started, so a
//! run cancelled while it `wait`s on one ends at once and reports why (its
//! result says it timed out; like bash killed by a signal, the shell prints
//! nothing).
#![cfg(unix)]

use std::{sync::Arc, time::Duration};

use omp_shell::{
	ShellRunOptions,
	bash::trace::{RunTrace, history::HistoryData},
	cancel::{AbortReason, CancelToken},
	testkit::wait::{FIXTURE_LIFETIME, LONG_GRACE, shell_with_cancel_grace, until_some, within},
};

/// Whether `trace` shows a simple command named `name` expanded: it runs.
fn started(trace: &RunTrace, name: &[u8]) -> bool {
	trace.snapshot().history.iter().any(|entry| {
		matches!(&entry.data, HistoryData::CmdExpanded { argv, .. }
			if argv.first().is_some_and(|arg| arg.as_slice() == name))
	})
}

/// Each `&` job had a token of its own that the run's token did not reach, so
/// the cancelled run sat in `wait` until the host's grace aborted it.
///
/// The limit comes once the run's trace shows the job's `sleep` and the
/// foreground's `wait` started, so it reaches a run that waits on a job in
/// flight. The shell's cancel graces are widened past `WAIT_BOUND`
/// (`LONG_GRACE`), so a run that still waits out the grace trips `WAIT_BOUND`
/// cleanly by name, while a working cancel passes regardless of host CPU
/// load.
#[tokio::test(flavor = "multi_thread")]
async fn cancelled_run_stops_waiting_on_its_background_job() {
	let secs = FIXTURE_LIFETIME.as_secs();
	for script in [
		format!("sleep {secs} & wait; echo after"),
		format!("{{ sleep {secs}; }} & wait %1; echo after"),
	] {
		let (tx, rx) = flume::unbounded::<String>();
		let shell = shell_with_cancel_grace(None, LONG_GRACE);
		let trace = Arc::new(RunTrace::new(script.as_str()));
		let mut cancel = CancelToken::default();
		let abort = cancel.emplace_abort_token();
		let limit = async {
			until_some(
				&format!("`{script}` never waited on its running job"),
				Duration::from_millis(10),
				|| (started(&trace, b"sleep") && started(&trace, b"wait")).then_some(()),
			)
			.await;
			abort.abort(AbortReason::Timeout);
		};
		let (result, ()) = within(
			&format!("cancelled run `{script}` did not stop waiting on its background job"),
			async {
				tokio::join!(
					shell.run(
						ShellRunOptions {
							command: script.clone(),
							trace: Some(Arc::clone(&trace)),
							..Default::default()
						},
						Some(tx),
						cancel,
					),
					limit
				)
			},
		)
		.await;
		let result = result.expect("run");
		let output: String = rx.drain().collect();

		assert!(!output.contains("after"), "`{script}` kept running: {output:?}");
		assert_eq!((result.exit_code, result.timed_out), (None, true), "`{script}`");
	}
}
